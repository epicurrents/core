/**
 * Biosignal mutex.
 * @package    epicurrents/core
 * @copyright  2021 Sampsa Lohi
 * @license    Apache-2.0
 */

import { type SignalCacheMutex, type SignalCachePart } from '#types/service'
import {
    IOMutex,
    type ArrayBufferArray,
    type MutexExportProperties,
    type MutexMetaField,
    type MutexScope,
} from 'asymmetric-io-mutex'
import { concatTypedNumberArrays, floatsAreEqual } from '#util/signal'
import { Log } from 'scoped-event-log'

const SCOPE = 'BiosignalMutex'

/**
 * Options for constructing a BiosignalMutex. Exactly one input-source variant must be used;
 * the three source keys are mutually exclusive (enforced via the discriminated union).
 *
 * - No source keys → standalone output mutex (the EDF reader uses this).
 * - `coupledMutex`  → couple to an existing IOMutex on the same thread.
 * - `coupledProps`  → couple to a mutex via its exported properties (cross-worker).
 * - `inputBuffer`   → low-level: raw SAB + optional start offset.
 *
 * `inputOnly` suppresses output data-field registration so `_outputData` stays null.
 * Use this for read-only consumers (e.g. the montage worker) that derive signals from
 * the input buffer and post results back to the main thread without caching to the SAB.
 */
export type BiosignalMutexOptions =
    (
        | { coupledMutex: IOMutex;               coupledProps?: never; inputBuffer?: never; inputStart?: never }
        | { coupledProps: MutexExportProperties;  coupledMutex?: never; inputBuffer?: never; inputStart?: never }
        | { inputBuffer: SharedArrayBuffer; inputStart?: number; coupledMutex?: never; coupledProps?: never }
        | { coupledMutex?: never; coupledProps?: never; inputBuffer?: never; inputStart?: never }
    ) & {
        /** Skip output data fields — makes this a read-only consumer with _outputData = null. */
        inputOnly?: boolean
    }

export default class BiosignalMutex extends IOMutex implements SignalCacheMutex {

    /**
     * Duration of one data unit in milliseconds (Int32, always a whole number).
     * All range values (RANGE_ALLOCATED, RANGE_START, RANGE_END) are stored as data-unit counts;
     * multiply by this value ÷ 1000 to obtain seconds.
     * Default 1000 ms = 1 second preserves backward compatibility with existing biosignal data.
     */
    static readonly DATA_UNIT_DURATION_LENGTH = 1
    static readonly DATA_UNIT_DURATION_NAME = 'data_unit_duration'
    static readonly DATA_UNIT_DURATION_POS = 3
    /**
     * 32-bit position of the seqlock in a buffer shared through the memory manager. The manager's worker holds
     * the seqlock while it rearranges the buffer, and every mutex in the buffer waits it out before taking a lock of
     * its own; see `setSeqlockPosition` of the base class.
     */
    static readonly SEQLOCK_POS = 0
    /** Timeout (in ms) for waiting the buffer seqlock to be released. */
    static readonly SEQLOCK_TIMEOUT = 5000

    // Mutex meta fields
    /** Length of the signal range allocation value. */
    static readonly RANGE_ALLOCATED_LENGTH = 1
    /** Name of the signal range allocation field. */
    static readonly RANGE_ALLOCATED_NAME = 'allocated'
    /** Array index of the signal range allocation value. */
    static readonly RANGE_ALLOCATED_POS = 0
    /** Length of the signal range end value. */
    static readonly RANGE_END_LENGTH = 1
    /** Name of the signal range end field. */
    static readonly RANGE_END_NAME = 'end'
    /** Array index of the signal range end value. */
    static readonly RANGE_END_POS = 2
    /** Length of the signal range start value. */
    static readonly RANGE_START_LENGTH = 1
    /** Name of the signal range start field. */
    static readonly RANGE_START_NAME = 'start'
    /** Array index of the signal range start value. */
    static readonly RANGE_START_POS = 1

    // Signal meta fields
    /** Name of the signal data field. */
    static readonly SIGNAL_DATA_NAME = 'data'
    /** Array index of the (first) signal data value. */
    static readonly SIGNAL_DATA_POS = 3
    /** Length of the signal sampling rate value. */
    static readonly SIGNAL_SAMPLING_RATE_LENGTH = 1
    /**
     * Samples per data unit. When the data unit is 1 second (the default) this equals Hz;
     * for other data units (e.g. epochs) it equals samples per epoch.
     */
    static readonly SIGNAL_SAMPLING_RATE_NAME = 'sampling_rate'
    /** Array index of the signal sampling rate value. */
    static readonly SIGNAL_SAMPLING_RATE_POS = 0
    /** Length of the signal updated range end value. */
    static readonly SIGNAL_UPDATED_END_LENGTH = 1
    /** Name of the signal updated range end field. */
    static readonly SIGNAL_UPDATED_END_NAME = 'updated_end'
    /** Array index of the signal updated range end value. */
    static readonly SIGNAL_UPDATED_END_POS = 2
    /** Length of the signal updated range start value. */
    static readonly SIGNAL_UPDATED_START_LENGTH = 1
    /** Name of the signal updated range start field. */
    static readonly SIGNAL_UPDATED_START_NAME = 'updated_start'
    /** Array index of the signal updated range start value. */
    static readonly SIGNAL_UPDATED_START_POS = 1
    /**
     * Window-epoch seqlock counter (Int32). The writer increments it immediately before the first
     * and immediately after the last write of every window-metadata mutation, so an odd value means
     * "mid-mutation" and an even value means "stable". Consumers in other threads validate a
     * lock-free snapshot by reading the epoch (must be even), reading the window metadata and
     * signal data, and re-reading the epoch (must be unchanged). Comparison is equality-only, so
     * Int32 wraparound is harmless. Note that the pre-initialisation meta seed (`EMPTY_FIELD`) is
     * an odd value, so an uninitialised epoch cell reads as mid-mutation — fail-safe by default.
     */
    static readonly WINDOW_EPOCH_LENGTH = 1
    static readonly WINDOW_EPOCH_NAME = 'window_epoch'
    static readonly WINDOW_EPOCH_POS = 4

    static convertPropertiesForCoupling (props: MutexExportProperties) {
        // Convert typed array constructors into strings.
        if (props.data) {
            for (const array of props.data.arrays) {
                if (typeof array.constructor !== 'string') {
                    // @_ts-expect-error: We need to resort to this hack to transfer the properties between threads.
                    array.constructor = array.constructor.name
                }
            }
            for (const field of props.data.fields) {
                if (typeof field.constructor !== 'string') {
                    // @_ts-expect-error: Transfer property between threads.
                    field.constructor = field.constructor.name
                }
            }
        }
        for (const field of props.meta.fields) {
            if (typeof field.constructor !== 'string') {
                // @_ts-expect-error: Transfer property between threads.
                field.constructor = field.constructor.name
            }
        }
        return props
    }

    /**
     * Length the buffers of a mutex holding `dataLength` of signal data cover: the whole data units that contain it.
     *
     * The range meta fields are Int32, so a range end that is not a whole number of data units cannot be stored and
     * would be cut back to the last whole one, taking every sample past it with it. The buffers cover the whole final
     * unit instead; the samples past the data stay zero, and the updated range of each signal, which is stored as a
     * float, still ends where the data does. Memory for a mutex must be requested for this length, because the buffers
     * are laid out from their starting index with nothing to stop them at the end of the allocation.
     * @param dataLength - Length of the signal data in seconds.
     * @param dataUnitDuration - Duration of one data unit in seconds (default 1).
     * @returns Covered length in seconds.
     */
    static coveredLength (dataLength: number, dataUnitDuration = 1) {
        // The tolerance keeps a length a float rounding error past a whole unit on that unit.
        return Math.ceil(dataLength/dataUnitDuration - 1e-6)*dataUnitDuration
    }

    /** Seqlock cell of the buffer holding this mutex. */
    protected _bufferLock = null as Int32Array | null

    /**
     * Instantiate a shared memory mutex for biosignal data. All parameters are immutable after initialiation.
     * An output mutex should usually be initialized without any optional parameters, and input mutexes
     * should be initialized with the output mutex as a reference. Optionally, separate buffers for each
     * shared data type may be provided; these will be ignored, if a reference mutex is also passed.
     * @param coupledMutex - Mutex to use as reference for shared buffers (optional).
     * @param coupledProps - Coupling properties from a referenec mutex (optional, ignored if coupledMutex is provided).
     * @param inputBuffer - SharedArrayBuffer to use as input buffer (optional, ignored if coupledMutex or coupledProps are provided).
     * @param inputStart - Starting index (32-bit) of the input mutex data within its buffer (optional, default 0).
     */
    constructor ({
        coupledMutex,
        coupledProps,
        inputBuffer,
        inputStart,
        inputOnly = false,
    }: BiosignalMutexOptions = {}) {
        // Per-signal data fields. Always passed to super() so IOMutex calls setDataFields and
        // sets _outputDataFieldsLen = 3 — required for _getSignals(INPUT) to correctly skip the
        // 3-element field header (sampling_rate, updated_start, updated_end) at the start of each
        // input data view. For inputOnly mutexes _outputData is then nulled out after super() so
        // that all output-side guards (!this._outputData) fire correctly.
        const dataFields = [{
            constructor: Float32Array,
            name: BiosignalMutex.SIGNAL_SAMPLING_RATE_NAME,
            length: BiosignalMutex.SIGNAL_SAMPLING_RATE_LENGTH,
            position: BiosignalMutex.SIGNAL_SAMPLING_RATE_POS,
        },{
            constructor: Float32Array,
            name: BiosignalMutex.SIGNAL_UPDATED_START_NAME,
            length: BiosignalMutex.SIGNAL_UPDATED_START_LENGTH,
            position: BiosignalMutex.SIGNAL_UPDATED_START_POS,
        },{
            constructor: Float32Array,
            name: BiosignalMutex.SIGNAL_UPDATED_END_NAME,
            length: BiosignalMutex.SIGNAL_UPDATED_END_LENGTH,
            position: BiosignalMutex.SIGNAL_UPDATED_END_POS,
        }]
        const metaFields = [{
            constructor: Int32Array,
            name: BiosignalMutex.RANGE_ALLOCATED_NAME,
            length: BiosignalMutex.RANGE_ALLOCATED_LENGTH,
            position: BiosignalMutex.RANGE_ALLOCATED_POS,
        },{
            constructor: Int32Array,
            name: BiosignalMutex.RANGE_END_NAME,
            length: BiosignalMutex.RANGE_END_LENGTH,
            position: BiosignalMutex.RANGE_END_POS,
        },{
            constructor: Int32Array,
            name: BiosignalMutex.RANGE_START_NAME,
            length: BiosignalMutex.RANGE_START_LENGTH,
            position: BiosignalMutex.RANGE_START_POS,
        },{
            constructor: Int32Array,
            name: BiosignalMutex.DATA_UNIT_DURATION_NAME,
            length: BiosignalMutex.DATA_UNIT_DURATION_LENGTH,
            position: BiosignalMutex.DATA_UNIT_DURATION_POS,
        },{
            constructor: Int32Array,
            name: BiosignalMutex.WINDOW_EPOCH_NAME,
            length: BiosignalMutex.WINDOW_EPOCH_LENGTH,
            position: BiosignalMutex.WINDOW_EPOCH_POS,
        }]
        if (coupledProps) {
            const nameToConstr = (name: string) => {
                if (typeof name !== 'string') {
                    return name
                }
                switch (name) {
                    case 'Float32Array': return Float32Array
                    default:            return Int32Array
                }
            }
            // Reverse the constructor→string conversion applied by convertPropertiesForCoupling.
            if (coupledProps.data) {
                for (const array of coupledProps.data.arrays) {
                    // @_ts-expect-error: Transfer property between threads.
                    array.constructor = nameToConstr(array.constructor)
                }
                for (const field of coupledProps.data.fields) {
                    // @_ts-expect-error: Transfer property between threads.
                    field.constructor = nameToConstr(field.constructor)
                }
            }
            for (const field of coupledProps.meta.fields) {
                // @_ts-expect-error: Transfer property between threads.
                field.constructor = nameToConstr(field.constructor)
            }
        }
        super(
            metaFields,
            dataFields,
            coupledMutex ? coupledMutex.propertiesForCoupling
            : coupledProps ? coupledProps
            : inputBuffer ? {
                buffer: inputBuffer,
                bufferStart: inputStart ?? 0,
                data: {
                    arrays: [],
                    buffer: null,
                    fields: dataFields,
                    length: 3,
                    position: IOMutex.UNASSIGNED_VALUE,
                },
                meta: {
                    buffer: null,
                    fields: metaFields,
                    length: 5,
                    position: IOMutex.UNASSIGNED_VALUE,
                    view: null,
                },
            } : undefined
        )
        if (inputOnly) {
            // _outputDataFieldsLen was set to 3 by setDataFields above (needed so _getSignals
            // correctly skips the 3-element field header in input data views). Null _outputData
            // now to activate all output-side guards — this mutex never writes to the SAB.
            this._outputData = null
        }
    }

    /**
     * Duration of one data unit in milliseconds, as stored in the SAB.
     * Returns null when no output buffer has been initialised.
     * Divide by 1000 to obtain seconds. Default 1000 means one data unit = one second.
     */
    get dataUnitDurationMs (): Promise<number | null> {
        if (!this._outputData) {
            return Promise.resolve(null)
        }
        return this._getMetaFieldValue(IOMutex.MUTEX_SCOPE.OUTPUT, BiosignalMutex.DATA_UNIT_DURATION_NAME)
            .then((result) => result ? (result as Int32Array)[0] : null)
    }

    /** True when this mutex has an output buffer (i.e. was not constructed with `inputOnly`). */
    get hasOutputBuffer (): boolean {
        return this._outputData != null
    }

    // Most of the public getters are just aliases for the protected output functions.

    get inputRangeAllocated (): Promise<number | null> {
        return this._getRangeAllocated(IOMutex.MUTEX_SCOPE.INPUT).then((result) => {
            return result ? (result.data as Float32Array)[0] : result
        })
    }

    get inputRangeEnd (): Promise<number | null> {
        return this._getRangeEnd(IOMutex.MUTEX_SCOPE.INPUT).then((result) => {
            return result ? (result.data as Float32Array)[0] : result
        })
    }

    get inputRangeStart (): Promise<number | null> {
        return this._getRangeStart(IOMutex.MUTEX_SCOPE.INPUT).then((result) => {
            return result ? (result.data as Float32Array)[0] : result
        })
    }

    get inputSignalProperties (): Promise<{ [field: string]: number }[] | null> {
        return this._getSignalProperties(IOMutex.MUTEX_SCOPE.INPUT).then((result) => {
            if (!result) {
                return result
            }
            const props = [] as { [field: string]: number }[]
            for (const prop of result) {
                if (!prop.data) {
                    continue
                }
                props.push({
                    [prop.name]: prop.data[0]
                })
            }
            return props
        })
    }

    // Some getters as shorthands for functions that require value checks etc.

    /**
     * Signal range allocated to the input, or null if not set.
     */
    protected get _inputSignalRangeAllocated (): Promise<number|null> {
        return this._getMetaFieldValue(
            IOMutex.MUTEX_SCOPE.INPUT,
            BiosignalMutex.RANGE_ALLOCATED_NAME
        ).then((rangeAllocated) => {
            const allocatedValue = rangeAllocated && rangeAllocated.length ? rangeAllocated[0] : null
            return allocatedValue
        })
    }

    /**
     * Signal range end of the input, or null if not set.
     */
    protected get _inputSignalRangeEnd (): Promise<number|null> {
        return this._getMetaFieldValue(
            IOMutex.MUTEX_SCOPE.INPUT,
            BiosignalMutex.RANGE_END_NAME
        ).then((rangeEnd) => {
            const endValue = rangeEnd && rangeEnd.length ? rangeEnd[0] : null
            return endValue
        })
    }

    /**
     * Signal range start of the input, or null if not set.
     */
    protected get _inputSignalRangeStart (): Promise<number|null> {
        return this._getMetaFieldValue(
            IOMutex.MUTEX_SCOPE.INPUT,
            BiosignalMutex.RANGE_START_NAME
        ).then((rangeStart) => {
            const startValue = rangeStart && rangeStart.length ? rangeStart[0] : null
            return startValue
        })
    }

    get inputSignals (): Promise<Float32Array[]> {
        return this._getSignals(IOMutex.MUTEX_SCOPE.INPUT)
    }

    get inputSignalSamplingRates (): Promise<number>[] {
        const rates = [] as Promise<number>[]
        for (let i=0; i<this._inputDataViews.length; i++) {
            rates.push(this._signalSamplingRate(i, IOMutex.MUTEX_SCOPE.INPUT))
        }
        return rates
    }

    /**
     * Per-channel `{ start, end }` sample positions of the contiguous loaded subrange inside the
     * input cache's current `[inputRangeStart, inputRangeEnd]` window. Mirrors
     * {@link outputSignalUpdatedRanges} but reads from the INPUT scope, which on a montage-side
     * mutex is the EDF worker's SAB writes. Used by `MontageProcessor` to detect cache misses
     * non-invasively — a single read per `getSignals` request, not a polling loop.
     */
    get inputSignalUpdatedRanges (): Promise<{ start: number, end: number }>[] {
        const ranges = [] as Promise<{ start: number, end: number }>[]
        for (let i=0; i<this._inputDataViews.length; i++) {
            ranges.push(
                this._signalUpdatedRange(i, IOMutex.MUTEX_SCOPE.INPUT).then(async (range) => {
                    return {
                        start: range[0][0],
                        end: range[1][0],
                    }
                })
            )
        }
        return ranges
    }

    get inputSignalViews (): Promise<Float32Array[]| null> {
        return this._getSingalViews(IOMutex.MUTEX_SCOPE.INPUT)
    }

    get outputRangeAllocated (): Promise<number | null> {
        if (!this._outputData) {
            return Promise.resolve(null)
        }
        return this._getRangeAllocated(IOMutex.MUTEX_SCOPE.OUTPUT).then((result) => {
            return result ? (result.data as Float32Array)[0] : result
        })
    }

    get outputRangeEnd (): Promise<number | null> {
        if (!this._outputData) {
            return Promise.resolve(null)
        }
        return this._getRangeEnd(IOMutex.MUTEX_SCOPE.OUTPUT).then((result) => {
            return result ? (result.data as Float32Array)[0] : result
        })
    }

    get outputRangeStart (): Promise<number | null> {
        if (!this._outputData) {
            return Promise.resolve(null)
        }
        return this._getRangeStart(IOMutex.MUTEX_SCOPE.OUTPUT).then((result) => {
            return result ? (result.data as Float32Array)[0] : result
        })
    }

    get outputSignalArrays (): ArrayBufferArray[] {
        return this._outputData?.arrays || []
    }

    get outputSignalProperties (): Promise<{ [field: string]: number }[] | null> {
        return this._getSignalProperties(IOMutex.MUTEX_SCOPE.OUTPUT).then((result) => {
            if (!result) {
                return result
            }
            const props = [] as { [field: string]: number }[]
            for (const prop of result) {
                if (!prop.data) {
                    continue
                }
                props.push({
                    [prop.name]: prop.data[0] as number
                })
            }
            return props
        })
    }

    /**
     * Signal range allocated to the output, or null if not set.
     */
    protected get _outputSignalRangeAllocated (): Promise<number|null> {
        return this._getMetaFieldValue(
            IOMutex.MUTEX_SCOPE.OUTPUT,
            BiosignalMutex.RANGE_ALLOCATED_NAME
        ).then((rangeAllocated) => {
            const allocatedValue = rangeAllocated && rangeAllocated.length ? rangeAllocated[0] : null
            return allocatedValue
        })
    }

    /**
     * Signal range end of the output, or null if not set.
     */
    protected get _outputSignalRangeEnd (): Promise<number|null> {
        return this._getMetaFieldValue(
            IOMutex.MUTEX_SCOPE.OUTPUT,
            BiosignalMutex.RANGE_END_NAME
        ).then((rangeEnd) => {
            const endValue = rangeEnd && rangeEnd.length ? rangeEnd[0] : null
            return endValue
        })
    }

    /**
     * Signal range start of the output, or null if not set.
     */
    protected get _outputSignalRangeStart (): Promise<number|null> {
        return this._getMetaFieldValue(
            IOMutex.MUTEX_SCOPE.OUTPUT,
            BiosignalMutex.RANGE_START_NAME
        ).then((rangeStart) => {
            const startValue = rangeStart && rangeStart.length ? rangeStart[0] : null
            return startValue
        })
    }

    get outputSignals (): Promise<Float32Array[]> {
        return this._getSignals(IOMutex.MUTEX_SCOPE.OUTPUT)
    }

    get outputSignalSamplingRates (): Promise<number>[] {
        const rates = [] as Promise<number>[]
        for (let i=0; i<this.outputDataViews.length; i++) {
            rates.push(this._signalSamplingRate(i, IOMutex.MUTEX_SCOPE.OUTPUT))
        }
        return rates
    }

    get outputSignalUpdatedRanges (): Promise<{ start: number, end: number }>[] {
        const ranges = [] as Promise<{ start: number, end: number }>[]
        for (let i=0; i<this.outputDataViews.length; i++) {
            ranges.push(
                this._signalUpdatedRange(i, IOMutex.MUTEX_SCOPE.OUTPUT).then(async (range) => {
                    return {
                        start: range[0][0],
                        end: range[1][0],
                    }
                })
            )
        }
        return ranges
    }

    get outputSingalViews (): Promise<Float32Array[] | null> {
        return this._getSingalViews(IOMutex.MUTEX_SCOPE.OUTPUT)
    }

    get propertiesForCoupling (): MutexExportProperties {
        return BiosignalMutex.convertPropertiesForCoupling(super.propertiesForCoupling)
    }

    /////////////////////////////////////////////////////////////////////////
    //////                      INTERNAL METHODS                      ///////
    /////////////////////////////////////////////////////////////////////////

    /**
     * Wait for the buffer seqlock to be released.
     * @returns true once the buffer is available, false if timed out.
     */
    protected _awaitBufferLock () {
        if (!this._bufferLock) {
            return true
        }
        const deadline = Date.now() + BiosignalMutex.SEQLOCK_TIMEOUT
        let value = Atomics.load(this._bufferLock, 0)
        while (IOMutex.isSeqlockHeld(value)) {
            const remaining = deadline - Date.now()
            if (remaining <= 0) {
                Log.warn(`Buffer seqlock timed out.`, SCOPE)
                return false
            }
            Atomics.wait(this._bufferLock, 0, value, remaining)
            value = Atomics.load(this._bufferLock, 0)
        }
        return true
    }

    /**
     * Increment the window-epoch counter by one. Never called bare from mutation code — always
     * through {@link _withWindowEpochBracket}, which guarantees the increments come in pairs
     * even when the mutation throws. An unpaired increment inverts the counter's parity
     * permanently (odd stays odd through every later pair), which reads as "mid-mutation
     * forever" to every consumer.
     */
    protected _bumpWindowEpoch () {
        // The meta view is always constructed as an Int32Array; its declared type is the
        // wider TypedNumberArray union, which Atomics operations reject.
        const view = this._outputMeta.view as Int32Array | null
        if (!view) {
            return
        }
        Atomics.add(view, BiosignalMutex.WINDOW_EPOCH_POS, 1)
        Atomics.notify(view, BiosignalMutex.WINDOW_EPOCH_POS)
    }

    /**
     * Get the amount of memory (in seconds of signal range) allocated to the signal data.
     * @param scope - Optional scope of the signals (INPUT or OUTPUT - default OUTPUT).
     */
    protected async _getRangeAllocated (scope: MutexScope = IOMutex.MUTEX_SCOPE.OUTPUT):
    Promise<MutexMetaField | null> {
        // The callback is synchronous: the lock is released when it returns, not when a promise it returned settles.
        const range = await this.executeWithLock(scope, IOMutex.OPERATION_MODE.READ, () => {
            const range = this._getMetaFieldProperties(scope, BiosignalMutex.RANGE_ALLOCATED_NAME)
            if (range) {
                range.data = this._metaFieldData(scope, range)
            }
            return range
        })
        return range
    }

    /**
     * Get a meta field object holding the range end (in seconds) reserved to the signals.
     * @param scope - Optional scope of the signals (INPUT or OUTPUT - default OUTPUT).
     */
    protected async _getRangeEnd (scope: MutexScope = IOMutex.MUTEX_SCOPE.OUTPUT):
    Promise<MutexMetaField | null> {
        // The callback is synchronous: the lock is released when it returns, not when a promise it returned settles.
        const range = await this.executeWithLock(scope, IOMutex.OPERATION_MODE.READ, () => {
            const range = this._getMetaFieldProperties(scope, BiosignalMutex.RANGE_END_NAME)
            if (range) {
                range.data = this._metaFieldData(scope, range)
            }
            return range
        })
        return range
    }

    /**
     * Get the range start (in seconds) reserved to the signals.
     * @param scope - Optional scope of the signals (INPUT or OUTPUT - default OUTPUT).
     */
    protected async _getRangeStart (scope: MutexScope = IOMutex.MUTEX_SCOPE.OUTPUT):
    Promise<MutexMetaField | null> {
        // The callback is synchronous: the lock is released when it returns, not when a promise it returned settles.
        const range = await this.executeWithLock(scope, IOMutex.OPERATION_MODE.READ, () => {
            const range = this._getMetaFieldProperties(scope, BiosignalMutex.RANGE_START_NAME)
            if (range) {
                range.data = this._metaFieldData(scope, range)
            }
            return range
        })
        return range
    }

    /**
     * Get the properties of the signal data arrays.
     * @param scope - Optional scope of the signals (INPUT or OUTPUT - default OUTPUT).
     */
    protected async _getSignalProperties (scope: MutexScope = IOMutex.MUTEX_SCOPE.OUTPUT):
    Promise<MutexMetaField[] | null> {
        let dataFields: typeof this._inputDataFields | null = null
        await this.executeWithLock(scope, IOMutex.OPERATION_MODE.READ, () => {
            dataFields = scope === IOMutex.MUTEX_SCOPE.INPUT
                                   ? this._inputDataFields
                                   : this._outputData?.fields || []
        })
        return dataFields
    }

    /**
     * Get up-to-date signal data, anchored at the window start (see {@link _windowAnchoredSamples}).
     * @param scope - Optional scope of the signals (INPUT or OUTPUT - default OUTPUT).
     */
    protected async _getSignals (scope: MutexScope = IOMutex.MUTEX_SCOPE.OUTPUT) {
        const sigs = [] as Float32Array[]
        // Every channel is read inside one synchronous callback, so the channels are those of a single state of the
        // window. The lock is released when the callback returns, and an await in it would leave the rest of the
        // channels to be read after that.
        await this.executeWithLock(scope, IOMutex.OPERATION_MODE.READ, () => {
            const dataViews = scope === IOMutex.MUTEX_SCOPE.INPUT
                              ? this._inputDataViews
                              : (this._outputData?.arrays || []).map(a => a.view)
            for (const dataView of dataViews) {
                const view = dataView as Float32Array
                sigs.push(this._windowAnchoredSamples(view, view[BiosignalMutex.SIGNAL_UPDATED_END_POS]))
            }
        })
        return sigs
    }

    /**
     * Get the entire data arrays holding both signal properties and data.
     * @param scope - Optional scope of the signals (INPUT or OUTPUT - default OUTPUT).
     */
    protected async _getSingalViews (scope: MutexScope = IOMutex.MUTEX_SCOPE.OUTPUT) {
        let dataViews: Float32Array[] | null = null
        await this.executeWithLock(scope, IOMutex.OPERATION_MODE.READ, () => {
            dataViews = scope === IOMutex.MUTEX_SCOPE.INPUT
                                  ? this._inputDataViews as Float32Array[]
                                  : (this._outputData?.arrays || []).map(a => a.view as Float32Array)
        })
        return dataViews
    }

    /**
     * Read the value of a meta `field` from the views as they are, without taking a lock. For use inside a callback
     * given to `executeWithLock`, which must not await.
     * @param scope - Scope the field belongs to.
     * @param field - Properties of the field, as `_getMetaFieldProperties` returns them.
     * @returns View into the field's values, or undefined if the meta buffer of the scope is not bound.
     */
    protected _metaFieldData (scope: MutexScope, field: MutexMetaField) {
        const metaView = scope === IOMutex.MUTEX_SCOPE.INPUT ? this._inputMetaView : this._outputMeta.view
        if (!metaView) {
            return undefined
        }
        const value = metaView.subarray(field.position, field.position + field.length)
        if (field.constructor.name === 'Int32Array') {
            return value
        }
        return new field.constructor(value.buffer, value.byteOffset, value.byteLength/4)
    }

    /**
     * Build the cache part of the output signals from the views as they are, without taking a lock. For use inside a
     * callback given to `executeWithLock`, which must not await.
     * @returns The part, its signals as live views into the buffer.
     */
    protected _outputCachePart () {
        const cachePart = {
            start: 0,
            end: 0,
            signals: [],
        } as SignalCachePart
        const rangeValue = (name: string) => {
            const field = this._getMetaFieldProperties(IOMutex.MUTEX_SCOPE.OUTPUT, name)
            const data = field ? this._metaFieldData(IOMutex.MUTEX_SCOPE.OUTPUT, field) : undefined
            return data?.[0] || 0
        }
        cachePart.start = rangeValue(BiosignalMutex.RANGE_START_NAME)
        cachePart.end = rangeValue(BiosignalMutex.RANGE_END_NAME)
        for (const array of this._outputData?.arrays || []) {
            const view = array.view as Float32Array
            const updatedEnd = view[BiosignalMutex.SIGNAL_UPDATED_END_POS]
            cachePart.signals.push({
                data: this._windowAnchoredSamples(view, updatedEnd),
                samplingRate: view[BiosignalMutex.SIGNAL_SAMPLING_RATE_POS],
                start: view[BiosignalMutex.SIGNAL_UPDATED_START_POS],
                end: updatedEnd,
            })
        }
        return cachePart
    }

    /**
     * Record the run of samples a channel keeps after its window moved, as `[start, end)` sample positions from the
     * new window start. A run left with no samples is recorded empty and the whole buffer is zeroed; otherwise the
     * buffer before the kept run is zeroed, so neither the fields nor the buffer present samples of the previous window
     * as this one's.
     * Runs inside the caller's write lock and window-epoch bracket.
     * @param index - Index of the channel.
     * @param signalData - The channel's sample buffer.
     * @param start - Start of the kept run.
     * @param end - End of the kept run (excluded).
     */
    protected _setPreservedRun (
        index: number,
        signalData: Float32Array | Int32Array | Uint32Array,
        start: number,
        end: number,
    ) {
        if (!(end > start)) {
            this._setOutputDataFieldValue(index, BiosignalMutex.SIGNAL_UPDATED_START_NAME, BiosignalMutex.EMPTY_FIELD)
            this._setOutputDataFieldValue(index, BiosignalMutex.SIGNAL_UPDATED_END_NAME, BiosignalMutex.EMPTY_FIELD)
            signalData.fill(0)
            return
        }
        if (start > 0) {
            signalData.fill(0, 0, start)
        }
        this._setOutputDataFieldValue(index, BiosignalMutex.SIGNAL_UPDATED_START_NAME, start)
        this._setOutputDataFieldValue(index, BiosignalMutex.SIGNAL_UPDATED_END_NAME, end)
    }

    /**
     * Get the sampling rate for a buffered signal.
     * @param index - Index of the signal in signalViews.
     * @param scope - Optional scope of the signals (INPUT or OUTPUT - default OUTPUT).
     * @returns Sampling rate or 0 on error.
     */
    protected async _signalSamplingRate (index: number, scope: MutexScope = IOMutex.MUTEX_SCOPE.OUTPUT): Promise<number> {
        const samplingRate = await this.executeWithLock(scope, IOMutex.OPERATION_MODE.READ, () => {
            const signalViews = scope === IOMutex.MUTEX_SCOPE.INPUT
                                          ? this._inputDataViews
                                          : (this._outputData?.arrays || []).map(a => a.view as Float32Array)
            if (index < 0 || index >= signalViews.length) {
                Log.error(`Cannot read signal sampling rate with an out of bound index ${index} ` +
                          `(${signalViews.length} signals buffered).`, SCOPE)
                return 0
            }
            return signalViews[index][BiosignalMutex.SIGNAL_SAMPLING_RATE_POS]
        })
        return samplingRate
    }
    /**
     * Get the range of updated values for a buffered signal.
     * @param index - Index of the signal in signalViews.
     * @param scope - Optional scope of the signals (INPUT or OUTPUT - default OUTPUT).
     * @returns Range as [start, end] or empty array on error.
     */
    protected async _signalUpdatedRange (index: number, scope: MutexScope = IOMutex.MUTEX_SCOPE.OUTPUT): Promise<Float32Array[]> {
        const range = [] as Float32Array[]
        await this.executeWithLock(scope, IOMutex.OPERATION_MODE.READ, () => {
            const signalViews = scope === IOMutex.MUTEX_SCOPE.INPUT
                                        ? this._inputDataViews as Float32Array[]
                                        : (this._outputData?.arrays || []).map(a => a.view as Float32Array)
            if (index < 0 || index >= signalViews.length) {
                Log.error(`Cannot read updated signal range with an out of bound index ${index} ` +
                          `(${signalViews.length} signals buffered).`, SCOPE)
                return
            }
            range.push(signalViews[index].subarray(
                BiosignalMutex.SIGNAL_UPDATED_START_POS,
                BiosignalMutex.SIGNAL_UPDATED_START_POS + BiosignalMutex.SIGNAL_UPDATED_START_LENGTH
            ))
            range.push(signalViews[index].subarray(
                BiosignalMutex.SIGNAL_UPDATED_END_POS,
                BiosignalMutex.SIGNAL_UPDATED_END_POS + BiosignalMutex.SIGNAL_UPDATED_END_LENGTH
            ))
        })
        return range
    }

    /**
     * The samples of one channel view a reader may index, from the window start up to the updated range end. Index 0
     * is always the first sample of the window, which is how every consumer positions a time in the returned array;
     * samples before the updated range start have not been written and read as zero. Starting the array at the
     * updated range start instead shifts every read by that start whenever a part was written ahead of the window's
     * beginning, as a view part loaded before the fill reaches it is.
     * @param view - A channel's data view, its meta fields included.
     * @param updatedEnd - The channel's updated range end, in samples from the window start.
     */
    protected _windowAnchoredSamples (view: Float32Array, updatedEnd: number) {
        // The empty sentinel and the error value are both negative, and neither has any samples to read.
        return view.subarray(this._outputDataFieldsLen, this._outputDataFieldsLen + Math.max(updatedEnd, 0))
    }

    /**
     * Run a window-metadata mutation inside a window-epoch bracket: the epoch is bumped to odd
     * before `f` runs and back to even when it settles — **including when `f` throws** — so a
     * failed mutation can never leave the counter permanently odd. The closing bump also runs
     * when the mutation half-completed and errored: the epoch's contract is "a mutation is in
     * progress", not "the contents are good" — a failed mutation is done mutating, and its
     * caller reports the failure through its own channel.
     *
     * If the epoch is already odd at open (a prior bracket died without its closing bump —
     * a bug in a mutation path, not a normal state), parity is repaired first and a warning
     * logged, so a single historical flip cannot blind every consumer for the rest of the
     * session. Runs while the caller holds the output write lock; mutating calls are
     * serialised by the write lock, so brackets never nest.
     */
    protected async _withWindowEpochBracket<T> (f: () => Promise<T> | T): Promise<T> {
        const view = this._outputMeta.view as Int32Array | null
        if (view) {
            const current = Atomics.load(view, BiosignalMutex.WINDOW_EPOCH_POS)
            if (current % 2 !== 0) {
                Log.warn(
                    `Window epoch was odd (${current}) at bracket open; repairing parity. ` +
                    `A previous mutation must have failed to close its bracket.`,
                    SCOPE
                )
                this._bumpWindowEpoch()
            }
        }
        this._bumpWindowEpoch()
        try {
            return await f()
        } finally {
            this._bumpWindowEpoch()
        }
    }

    /////////////////////////////////////////////////////////////////////////
    //////                       PUBLIC METHODS                       ///////
    /////////////////////////////////////////////////////////////////////////

    async asCachePart () {
        const cachePart = await this.withCachePart(part => part)
        return cachePart || { start: 0, end: 0, signals: [] } as SignalCachePart
    }

    async clearSignals () {
        await this.executeWithLock(IOMutex.MUTEX_SCOPE.OUTPUT, IOMutex.OPERATION_MODE.WRITE, () => {
            for (
                const sig of IOMutex.OPERATION_MODE.WRITE === IOMutex.OPERATION_MODE.READ
                    ? this._inputDataViews as Float32Array[]
                    : (this._outputData?.arrays || []).map(a => a.view as Float32Array)
            ) {
                sig?.fill(0.0)
            }
        })
    }

    destroy () {
        this.releaseBuffers()
    }

    async initSignalBuffers (
        cacheProps: SignalCachePart,
        dataLength: number,
        buffer: SharedArrayBuffer,
        bufferStart = 0,
        dataUnitDurationMs = 1000,
        overwrite = false,
    ) {
        // Check that signals haven't already been initialized — unless the caller
        // explicitly asked to overwrite, in which case the existing data array
        // layout is preserved and only the buffer-backed views are rebuilt.
        if (this._outputData?.buffer && !overwrite) {
            Log.error(`Attempted to initialize signal buffers that had already been initialized!`, SCOPE)
            return false
        }
        // The memory manager keeps the buffer seqlock in the first element of its buffer and allocates from the second
        // on. A mutex starting on the first element has its own lock there, in a buffer of its own.
        const hasSeqlock = bufferStart > BiosignalMutex.SEQLOCK_POS
        this.setSeqlockPosition(hasSeqlock ? BiosignalMutex.SEQLOCK_POS : null)
        this._bufferLock = hasSeqlock ? new Int32Array(buffer, BiosignalMutex.SEQLOCK_POS*4, 1) : null
        if (!this._awaitBufferLock()) {
            Log.error(`Cannot initialize mutex buffers, master buffer did not become available.`, SCOPE)
            return false
        }
        dataLength = BiosignalMutex.coveredLength(dataLength, dataUnitDurationMs/1000)
        // Initialize the buffer. On the overwrite path the IOMutex re-binds its
        // lock + meta views to the new buffer; data array views need a separate
        // pass via `rebuildDataArrayViews` because they sit outside the meta region.
        this.initialize(buffer, bufferStart, overwrite)
        if (overwrite) {
            Log.debug(`Rebinding ${this._outputData?.arrays.length ?? 0} signal buffer views over a new buffer.`, SCOPE)
            this.rebuildDataArrayViews()
        } else {
            Log.debug(`Initializing signal buffers for ${cacheProps.signals.length} signals.`, SCOPE)
            this.setDataArrays(
                cacheProps.signals.map(s => {
                    return { constructor: Float32Array, length: Math.floor(s.samplingRate*dataLength) }
                })
            )
        }
        await this.executeWithLock(IOMutex.MUTEX_SCOPE.OUTPUT, IOMutex.OPERATION_MODE.WRITE, () => {
            // Set meta values (we can use the same write lock to reduce operations).
            this._setOutputMetaFieldValue(BiosignalMutex.RANGE_ALLOCATED_NAME, dataLength)
            // Set initial range start and end according to given parameters.
            this._setOutputMetaFieldValue(BiosignalMutex.RANGE_START_NAME, cacheProps.start)
            this._setOutputMetaFieldValue(BiosignalMutex.RANGE_END_NAME, cacheProps.start + dataLength)
            // Data-unit duration in milliseconds — allows range values to be interpreted correctly
            // without external context. Default 1000 ms = 1 second preserves existing behaviour.
            this._setOutputMetaFieldValue(BiosignalMutex.DATA_UNIT_DURATION_NAME, dataUnitDurationMs)
            // Window-epoch counter starts at 0 (even = stable). `initialize` pre-seeds every meta
            // cell to EMPTY_FIELD (odd = mid-mutation), so consumers coupled before this write
            // treat the window as not-yet-readable rather than tearing.
            this._setOutputMetaFieldValue(BiosignalMutex.WINDOW_EPOCH_NAME, 0)
            /*
            // Determine the amount of memory available for cached signals
            let totalBytesForSecond = 0
            for (const sig of cacheProps.signals) {
                totalBytesForSecond += sig.samplingRate*Float32Array.BYTES_PER_ELEMENT
            }
            if (totalBytesForSecond<=0) {
                Log.error(`Total bytes per second of signal data is invalid (${totalBytesForSecond}).`, SCOPE)
                return
            }
            // Record length may not be full seconds, so also save the maximum buffer length as float
            const maxBufferSeconds = Math.floor(SETTINGS.app.maxLoadCacheSize/totalBytesForSecond)
            Log.debug(`Maximum buffered seconds for the recording is ${maxBufferSeconds}.`, SCOPE)
            if (dataLength > maxBufferSeconds) {
                Log.error(`Data length ${dataLength} exceeded maximum buffer length ${maxBufferSeconds}.`, SCOPE)
                return
            }
            */
            // Initialize buffers for each signal in the recording
            for (let i=0; i<cacheProps.signals.length; i++) {
                const sig = cacheProps.signals[i]
                // TODO: This will throw "RangeError: Array buffer allocation failed" if
                //       the browser runs out of memory. Catch and handle this somehow?
                // Construct buffer views, setting sampling rates and up-to-date data ranges.
                this.setDataFieldValue(BiosignalMutex.SIGNAL_SAMPLING_RATE_NAME, sig.samplingRate, [i])
                this.setDataFieldValue(BiosignalMutex.SIGNAL_UPDATED_START_NAME, BiosignalMutex.EMPTY_FIELD, [i])
                this.setDataFieldValue(BiosignalMutex.SIGNAL_UPDATED_END_NAME, BiosignalMutex.EMPTY_FIELD, [i])
            }
        })
        Log.debug(`Mutex initialization complete.`, SCOPE)
        return true
    }

    /**
     * Lock-free synchronous read of the INPUT-scope signal range end (in data units). For use in
     * epoch-validated read sections, where the async getter's own locking would both defeat the
     * lock-free design and stall the section at an await. Returns null when no input meta view
     * is bound or the field is unset.
     */
    inputRangeEndSync (): number | null {
        const view = this._inputMetaView as unknown as Int32Array | null
        if (!view) {
            return null
        }
        const value = Atomics.load(view, BiosignalMutex.RANGE_END_POS)
        return value === this._EMPTY_FIELD ? null : value
    }

    /**
     * Lock-free synchronous read of the INPUT-scope signal range start (in data units). For use
     * in epoch-validated read sections; see {@link inputRangeEndSync}.
     */
    inputRangeStartSync (): number | null {
        const view = this._inputMetaView as unknown as Int32Array | null
        if (!view) {
            return null
        }
        const value = Atomics.load(view, BiosignalMutex.RANGE_START_POS)
        return value === this._EMPTY_FIELD ? null : value
    }

    /**
     * Lock-free synchronous version of the `inputSignals` getter for epoch-validated read
     * sections: returns each input channel's window-anchored samples (see {@link _windowAnchoredSamples}) without
     * taking the lock. The returned arrays are live views into the shared buffer — anything computed from them is
     * only trustworthy if the window epoch reads unchanged across the whole computation.
     */
    inputSignalsSync (): Float32Array[] | null {
        if (!this._inputDataViews.length) {
            return null
        }
        const sigs = [] as Float32Array[]
        for (let i=0; i<this._inputDataViews.length; i++) {
            const view = this._inputDataViews[i] as unknown as Float32Array
            sigs.push(this._windowAnchoredSamples(view, view[BiosignalMutex.SIGNAL_UPDATED_END_POS]))
        }
        return sigs
    }

    /**
     * Lock-free synchronous read of where each input channel's updated range starts, as a sample index from the window
     * start; 0 for a channel with nothing written. The samples {@link inputSignalsSync} returns before this index are
     * not this window's data: they are what the buffer held before the window's run reached them. Like that method,
     * for epoch-validated read sections only.
     */
    inputSignalUpdatedStartsSync (): number[] | null {
        if (!this._inputDataViews.length) {
            return null
        }
        return this._inputDataViews.map((view) => {
            return Math.max(0, (view as unknown as Float32Array)[BiosignalMutex.SIGNAL_UPDATED_START_POS])
        })
    }

    /**
     * Lock-free synchronous version of the `inputSignalViews` getter: each input channel's whole array, metadata
     * header included, as a live view into the shared buffer. The views are those of the buffer's current layout, so
     * they can be read while the buffer seqlock is held, which is when no lock can be taken.
     */
    inputSignalViewsSync (): Float32Array[] | null {
        if (!this._inputDataViews.length) {
            return null
        }
        return this._inputDataViews.map(view => view as unknown as Float32Array)
    }

    async insertSignals (signalPart: SignalCachePart) {
        if (!this._outputData) {
            return
        }
        if (signalPart.signals.length !== this._outputData?.arrays.length) {
            // Number of signals don't match.
            Log.error(`Number of inserted signals doesn't match number of buffered signals ` +
                      `(${signalPart.signals.length} vs ${this._outputData?.arrays.length})`, SCOPE)
            return
        }
        const rangeStart = await this.outputRangeStart
        const rangeEnd = await this.outputRangeEnd
        if (rangeStart === null || rangeEnd === null) {
            // Meta fields have not been initialized correctly.
            Log.error(`Output meta fields have not been initialized correctly.`, SCOPE)
            return
        }
        if (signalPart.start < rangeStart || signalPart.end > rangeEnd) {
            // The offered part is out of signal buffer bounds.
            Log.warn(`Tried to insert signals with range ${signalPart.start} - ${signalPart.end} ` +
                     `when buffer range is ${rangeStart} - ${rangeEnd}!`, SCOPE)
            const minStart = Math.max(signalPart.start, rangeStart)
            const maxEnd = Math.min(signalPart.end, rangeEnd)
            for (const sig of signalPart.signals) {
                // Crop signal to cache bounds.
                sig.data = sig.data.subarray(
                    Math.round((minStart - signalPart.start)*sig.samplingRate),
                    Math.round((maxEnd - signalPart.start)*sig.samplingRate)
                )
                sig.start = minStart
                sig.end = maxEnd
            }
            signalPart.start = minStart
            signalPart.end = maxEnd
        }
        await this.executeWithLock(IOMutex.MUTEX_SCOPE.OUTPUT, IOMutex.OPERATION_MODE.WRITE, () => {
            return this._withWindowEpochBracket(() => {
                for (let i=0; i<(this._outputData?.arrays || []).length; i++) {
                    // This is an empty or disabled signal, skip.
                    if (!signalPart.signals[i].samplingRate) {
                        continue
                    }
                    // Check that we have the required view.
                    const dataView = this._outputData?.arrays[i]?.view
                    if (!dataView) {
                        Log.error(`Output data view for index ${i} is falsy (${dataView}).`, SCOPE)
                        continue
                    }
                    const dataPartLen = dataView.length - this._outputDataFieldsLen
                    // Check that sampling rates match (direct access to avoid array read lock).
                    const samplingRate = dataView[BiosignalMutex.SIGNAL_SAMPLING_RATE_POS]
                    if (!floatsAreEqual(samplingRate, signalPart.signals[i].samplingRate, 32)) {
                        Log.error(`Sampling rates of existing and new signals at index ${i} don't match ` +
                                  `(${samplingRate} vs ${signalPart.signals[i].samplingRate}).`, SCOPE)
                        // Fill the buffer with zeroes so the error won't go unnoticed.
                        this.setData(i, new Float32Array(dataPartLen))
                        continue
                    }
                    // Check that new signals can fit the buffer.
                    const startPos = Math.round((signalPart.start - rangeStart)*samplingRate)
                    const endPos = Math.round((signalPart.end - rangeStart)*samplingRate)
                    // New signals before or at the end of current buffer.
                    if (endPos <= dataPartLen) {
                        this.setData(i, signalPart.signals[i].data, startPos)
                    } else {
                        // Truncate to the remaining buffer space (between `startPos` and
                        // `dataPartLen`). The buffer-size mismatch typically comes from
                        // floating-point round-off — `Math.floor(samplingRate × dataLength)`
                        // (the allocation) and `Math.round(end × samplingRate)` (here) can
                        // differ by one sample whenever `samplingRate × dataLength` has a
                        // fractional part ≥ 0.5.
                        const fittedLen = Math.max(0, dataPartLen - startPos)
                        Log.warn(`New signal data exceeded available buffer by ${endPos - dataPartLen} values `+
                                 `and had to be truncated to ${fittedLen} samples.`, SCOPE)
                        this.setData(i, signalPart.signals[i].data.subarray(0, fittedLen), startPos)
                    }
                    // Clamp the stored end position to the actual buffer size — without this
                    // the read-back via `outputSignalUpdatedRanges → range.end / samplingRate`
                    // exceeds `_totalDataLength` and trips `_cacheTimeToRecordingTime`'s
                    // bounds check on the consumer side, even though the underlying sample
                    // data was correctly truncated above.
                    const updatedRangeStart = dataView[BiosignalMutex.SIGNAL_UPDATED_START_POS]
                    const updatedRangeEnd = dataView[BiosignalMutex.SIGNAL_UPDATED_END_POS]
                    const clampedEnd = Math.min(endPos, dataPartLen)
                    if (updatedRangeStart === BiosignalMutex.EMPTY_FIELD || updatedRangeStart > startPos) {
                        this.setDataFieldValue(BiosignalMutex.SIGNAL_UPDATED_START_NAME, startPos, [i])
                    }
                    if (updatedRangeEnd === BiosignalMutex.EMPTY_FIELD || updatedRangeEnd < clampedEnd) {
                        this.setDataFieldValue(BiosignalMutex.SIGNAL_UPDATED_END_NAME, clampedEnd, [i])
                    }
                    Log.debug(
                        `Inserted new signal data for signal ${i} into the buffer, `
                        + `new data range is ${dataView[BiosignalMutex.SIGNAL_UPDATED_START_POS]} - `
                        + `${dataView[BiosignalMutex.SIGNAL_UPDATED_END_POS]}.`,
                        SCOPE
                    )
                }
            })
        })
    }

    async invalidateOutputSignals (channels?: number[]) {
        if (!this._outputData) {
            return
        }
        await this.executeWithLock(IOMutex.MUTEX_SCOPE.OUTPUT, BiosignalMutex.OPERATION_MODE.WRITE, () => {
            // Iterated over the signal arrays, one per channel. `fields` is the three-entry
            // per-signal field descriptor, so using its length invalidates only the first three
            // channels and indexes out of bounds on a montage with fewer than three.
            for (let i=0; i<(this._outputData?.arrays || []).length; i++) {
                if (channels && channels.indexOf(i) === -1) {
                    continue
                }
                this._setOutputDataFieldValue(i, BiosignalMutex.SIGNAL_UPDATED_START_NAME, 0)
                this._setOutputDataFieldValue(i, BiosignalMutex.SIGNAL_UPDATED_END_NAME, 0)
            }
        })
    }

    async readSignals () {
        const sigs = [] as Float32Array[]
        await this.executeWithLock(IOMutex.MUTEX_SCOPE.OUTPUT, BiosignalMutex.OPERATION_MODE.READ, () => {
            if (this._outputData) {
                for (const dataArr of this._outputData.arrays) {
                    if (dataArr.view) {
                        sigs.push((dataArr.view as Float32Array).subarray(this._outputDataFieldsLen))
                    }
                }
            }
        })
        return sigs
    }

    /**
     * Release the signal arrays' backing views and unbind the buffer, while
     * preserving the output data array layout and meta field definitions so the
     * mutex can be cheaply rebound to a fresh buffer via
     * `initSignalBuffers(..., overwrite=true)`. Level 1 of the three-level cache
     * lifecycle.
     *
     * Does not touch input-side state — the caller is responsible for
     * re-coupling input-side mutexes (in other workers) when this mutex's
     * buffer is replaced. Use {@link releaseBuffers} (Level 2) when the mutex
     * should be torn down completely.
     */
    releaseSignalArrays () {
        this.releaseOutputBufferViews()
        // _bufferLock is a private view into the buffer seqlock region of the old
        // buffer; null it so the next `initSignalBuffers` re-derives it from the
        // newly bound buffer.
        this._bufferLock = null as unknown as Int32Array
    }

    async setSignalRange (rangeStart: number, rangeEnd: number) {
        // Check that signal buffer has been initialized.
        if (this._outputMeta.view === null) {
            Log.error(`Cannot set signal range in an uninitialized mutex.`, SCOPE)
            return
        }
        const allocatedRange = this._outputMeta.view[BiosignalMutex.RANGE_ALLOCATED_POS]
        // Truncate range if it is too long for allocated memory.
        if (rangeEnd - rangeStart > allocatedRange) {
            rangeEnd = rangeStart + allocatedRange
            Log.warn(`Cannot set signal range that exceeded allocated range; the excess range was truncated.`, SCOPE)
        }
        const oldStart = this._outputMeta.view[BiosignalMutex.RANGE_START_POS]
        const oldEnd = this._outputMeta.view[BiosignalMutex.RANGE_END_POS]
        if (oldStart !== rangeStart || oldEnd !== rangeEnd) {
            await this.executeWithLock(IOMutex.MUTEX_SCOPE.OUTPUT, BiosignalMutex.OPERATION_MODE.WRITE, () => {
                if (!this._outputData?.arrays) {
                    Log.error(`Cannot set signal data in an uninitialized mutex.`, SCOPE)
                    return
                }
                return this._withWindowEpochBracket(() => {
                    for (let i=0; i<this._outputData!.arrays.length; i++) {
                        const dataView = this._outputData!.arrays[i].view
                        if (!dataView) {
                            continue
                        }
                        // The run of written samples need not start at the window start: a reader may write a part
                        // ahead of the window start first and grow the run back from it. An empty field is negative.
                        const updatedStart = Math.max(0, dataView[BiosignalMutex.SIGNAL_UPDATED_START_POS])
                        const updatedEnd = dataView[BiosignalMutex.SIGNAL_UPDATED_END_POS]
                        const samplingRate = dataView[BiosignalMutex.SIGNAL_SAMPLING_RATE_POS]
                        // Retrieve a reference to signal data so we can adjust the buffered data to the new range.
                        // `signalData` must span the channel's actual sample buffer (size
                        // `samplingRate * RANGE_ALLOCATED`), not just `RANGE_ALLOCATED` (which is in
                        // seconds). Using `dataView.subarray(headerLen)` gives the data portion of
                        // the array regardless of unit confusion — everything after the per-channel
                        // header is data.
                        const signalData = dataView.subarray(this._outputDataFieldsLen)
                        // Check if we can discard all old signals.
                        if (oldStart > rangeEnd || oldEnd < rangeStart) {
                            this._setOutputDataFieldValue(
                                i, BiosignalMutex.SIGNAL_UPDATED_START_NAME, BiosignalMutex.EMPTY_FIELD
                            )
                            this._setOutputDataFieldValue(
                                i, BiosignalMutex.SIGNAL_UPDATED_END_NAME, BiosignalMutex.EMPTY_FIELD
                            )
                            signalData.fill(0)
                        } else if (rangeStart > oldStart) {
                            // Forward slide: range moves later, samples shift down (towards index 0).
                            // Old `updatedEnd` is the END POSITION of valid data in the old layout.
                            // After shifting down by `shiftBy`, samples at old `[shiftBy, updatedEnd]`
                            // become new `[0, updatedEnd - shiftBy]` — i.e. the preserved length is
                            // `max(updatedEnd - shiftBy, 0)`. The vacated tail at the end is zeroed
                            // and `updated_end` is set to where the preserved data ends.
                            const shiftBy = Math.round((rangeStart - oldStart)*samplingRate)
                            const preservedLen = Math.max(updatedEnd - shiftBy, 0)
                            if (preservedLen > 0) {
                                // Read source samples from [shiftBy, shiftBy + preservedLen] in the old
                                // layout and write them to [0, preservedLen] in the new one. The source
                                // end is `shiftBy + preservedLen`, which equals the old `updatedEnd`
                                // when no truncation is needed.
                                signalData.set(signalData.subarray(shiftBy, shiftBy + preservedLen), 0)
                            }
                            // Zero out the trailing region where new data will eventually be loaded.
                            const trailingZeros = signalData.length - preservedLen
                            if (trailingZeros > 0) {
                                signalData.set(new Float32Array(trailingZeros).fill(0), preservedLen)
                            }
                            // The run keeps its own start, less the shift; samples before it are no data of the window.
                            const preservedStart = Math.max(updatedStart - shiftBy, 0)
                            this._setPreservedRun(i, signalData, preservedStart, preservedLen)
                        } else if (rangeEnd < oldEnd) {
                            // Backward slide: range moves earlier, samples shift up (towards higher
                            // indices). Old `updatedEnd` is the END POSITION of valid data in the old
                            // layout. After shifting up by `shiftBy`, samples at old `[0, updatedEnd]`
                            // become new `[shiftBy, shiftBy + updatedEnd]` — but the array can hold at
                            // most `signalData.length` samples, so `preservedLen = min(updatedEnd,
                            // signalData.length - shiftBy)` and the new end position is
                            // `shiftBy + preservedLen`. Vacated leading region is zeroed.
                            const shiftBy = Math.round((oldEnd - rangeEnd)*samplingRate)
                            const preservedLen = Math.max(0, Math.min(updatedEnd, signalData.length - shiftBy))
                            if (preservedLen > 0) {
                                signalData.set(signalData.subarray(0, preservedLen), shiftBy)
                            }
                            if (shiftBy > 0) {
                                signalData.set(new Float32Array(shiftBy).fill(0), 0)
                            }
                            const preservedStart = Math.min(shiftBy + updatedStart, signalData.length)
                            this._setPreservedRun(i, signalData, preservedStart, shiftBy + preservedLen)
                        } else {
                            // Signals have not been set up yet
                            this._setOutputDataFieldValue(
                                i, BiosignalMutex.SIGNAL_UPDATED_START_NAME, BiosignalMutex.EMPTY_FIELD
                            )
                            this._setOutputDataFieldValue(
                                i, BiosignalMutex.SIGNAL_UPDATED_END_NAME, BiosignalMutex.EMPTY_FIELD
                            )
                            signalData.fill(0)
                        }
                    }
                    // The meta view will not be unset after it has been initialized, so this is safe.
                    this._setOutputMetaFieldValue(BiosignalMutex.RANGE_START_NAME, rangeStart)
                    this._setOutputMetaFieldValue(BiosignalMutex.RANGE_END_NAME, rangeEnd)
                })
            })
        }
    }

    /**
     * Lock-free read of the window-epoch counter (see {@link WINDOW_EPOCH_NAME}). An odd value
     * means window metadata is mid-mutation and a snapshot must not be trusted; consumers retry
     * until two consecutive reads bracketing their data reads return the same even value.
     * Returns null when the requested scope has no meta view (OUTPUT on an input-only mutex,
     * or before initialisation / after release).
     * @param scope - Mutex scope to read from (INPUT or OUTPUT - default OUTPUT).
     */
    windowEpochSync (scope: MutexScope = IOMutex.MUTEX_SCOPE.OUTPUT): number | null {
        // Both meta views are constructed as Int32Arrays at runtime: the input view's
        // ReadonlyTypedArray type and the output view's TypedNumberArray union are compile-time
        // guards that Atomics operations reject. Atomics.load does not mutate, so the casts are
        // sound.
        const view = scope === IOMutex.MUTEX_SCOPE.INPUT
                     ? this._inputMetaView as unknown as Int32Array | null
                     : this._outputMeta.view as Int32Array | null
        if (!view) {
            return null
        }
        return Atomics.load(view, BiosignalMutex.WINDOW_EPOCH_POS)
    }

    async withCachePart<T> (reader: (part: SignalCachePart) => T): Promise<T | null> {
        let result = null as T | null
        await this.executeWithLock(IOMutex.MUTEX_SCOPE.OUTPUT, IOMutex.OPERATION_MODE.READ, () => {
            result = reader(this._outputCachePart())
        })
        return result
    }

    /**
     * Replace the buffered signals with new signal arrays. Both the number of signals and
     * the length of individual signal arrays must match those of the existing signals.
     * @param signals - New signals as Float32Arrays.
     * @returns Success of the operation as true/false.
     */
    async writeSignals (signals: Float32Array[]) {
        // Check that signal counts and lengths match.
        if (signals.length !== this._outputData?.arrays.length) {
            Log.error(`Cannot output mismatched number of signals (output ${signals.length} signals to ` +
                      `${this._outputData?.arrays.length} buffers).`, SCOPE)
            return false
        }
        for (let i=0; i<signals.length; i++) {
            const dataView = this._outputData.arrays[i].view
            if (!dataView) {
                continue
            }
            if (signals[i].length !== dataView.length) {
                if (signals[i].length > dataView.length) {
                    // Truncate signals.
                    signals[i] = signals[i].subarray(0, dataView.length)
                } else {
                    signals[i] = concatTypedNumberArrays(
                        signals[i],
                        // Fill the missing part with zeroes.
                        new Float32Array(dataView.length - signals[i].length).fill(0)
                    )
                }
                Log.warn(`Provided a signal of wrong length for index ${i} (${signals[i].length} values to ` +
                         `a buffer of ${dataView.length}).`, SCOPE)
            }
        }
        // Assign signals.
        await this.executeWithLock(IOMutex.MUTEX_SCOPE.OUTPUT, BiosignalMutex.OPERATION_MODE.WRITE, () => {
            for (let i=0; i<signals.length; i++) {
                this._outputData?.arrays[i].view?.set(signals[i], this._outputDataFieldsLen)
            }
        })
        return true
    }
}
