/**
 * Epicurrents signal file reader. This class can be used inside a worker or the main thread.
 * @package    epicurrents/core
 * @copyright  2024 Sampsa Lohi
 * @license    Apache-2.0
 */

import {
    awaitThenSleep,
    combineSignalParts,
    MB_BYTES,
    networkBreakers,
    NUMERIC_ERROR_VALUE,
    partsNotCached,
    resilientFetch,
    sleep,
} from '#util'
import type {
    AppSettings,
    BiosignalCacheDerivationSlot,
    ConfigChannelFilter,
    DerivedChannelProperties,
    ReadDirection,
    SignalCachePart,
    SignalCacheProcess,
    SignalDataDecoder,
    SignalDataReader,
    SignalDecodeResult,
    SignalFilePart,
    SignalRequest,
    TypedNumberArrayConstructor,
} from '#types'
import { Log } from 'scoped-event-log'
import GenericSignalProcessor from './GenericSignalProcessor'
import SignalReaderOpQueue, { type ReaderOp } from './SignalReaderOpQueue'
import SETTINGS from '#config/Settings'
import BiosignalCache from '#assets/biosignal/service/BiosignalCache'
import BiosignalMutex from '#assets/biosignal/service/BiosignalMutex'
import { type MutexExportProperties } from 'asymmetric-io-mutex'

const SCOPE = 'GenericSignalFileReader'

/**
 * Number of data blocks held simultaneously by the rolling-window cache: the centre block the view
 * sits in, plus one block of lookahead on each side. The mutex buffer, the resource's memory budget
 * request, and the adaptive block-duration sizing are all derived from this single constant — they
 * must never diverge, or the cache window and the allocated buffer disagree.
 */
const ROLLING_WINDOW_BLOCKS = 3
/**
 * Length in seconds of the first part a slide reads at the view when the caller names only a position: enough for a
 * page of signal at any usual page length, and short enough to land before the rest of the window is read.
 */
const ROLLING_SEED_SECONDS = 60

export default abstract class GenericSignalReader extends GenericSignalProcessor implements SignalDataReader {

    /** Timeout in milliseconds to wait for awaited data to load before rejecting the promise. */
    static AWAIT_DATA_TIMEOUT = 5000
    /**
     * Timeout in milliseconds for reading one part of a rolling-window block. Sized for a part of
     * several megabytes on a slow connection: generous, because expiry fails the block load and
     * settles the dependent requests with an error. Its purpose is to keep a hung fetch from
     * wedging the operation queue, not to police ordinary slowness. It applies to each part rather
     * than to the whole block, since a block of a dense recording can take minutes to read.
     */
    static LOAD_BLOCK_TIMEOUT = 30000
    /** Alternate read direction between following and preceding parts. */
    static readonly READ_DIRECTION_ALTERNATING: ReadDirection = 'alternate'
    /** Read direction for loading data backward. */
    static readonly READ_DIRECTION_BACKWARD: ReadDirection = 'backward'
    /** Read direction for loading data forward. */
    static readonly READ_DIRECTION_FORWARD: ReadDirection = 'forward'

    /** Authorization header to include in requests. */
    protected _authHeader?: string
    /**
     * Callers waiting for the caching loop to cover a range they asked for, one entry per in-flight
     * read.
     *
     * A list rather than a single slot: `getSignals` can be in flight more than once at a time, and
     * with one slot the later call overwrote the earlier one's resolver. The earlier call could then
     * only settle by its own timeout, and on doing so it cleared whatever the slot then held — the
     * later call's timeout — leaving that one with neither a resolver anything could reach nor a
     * timeout to fall back on. Its commission never settled.
     */
    protected _awaitData = [] as {
        range: number[],
        resolve: () => void,
        timedOut: boolean,
        timeout: unknown,
    }[]
    /**
     * The actual block duration in seconds chosen for the rolling cache, computed adaptively
     * from the channel sample rates and `maxLoadCacheSize` budget. Used by {@link setupMutex}
     * to size the mutex's signal buffers at `samplingRate × 3 × _blockDuration` per channel.
     * Set by {@link _buildDataBlocks}; 0 before that runs.
     */
    protected _blockDuration = 0
    /** Ongoing cache process. */
    protected _cacheProcesses = [] as SignalCacheProcess[]
    /** Number of data units to load as a chunk. */
    protected _chunkLoadSize = 0
    /** Number of data units to load as a single chunk. */
    protected _chunkUnitCount = 0
    /** Recording data block structure in data chunks. */
    protected _dataBlocks = [] as {
        /** Record index this block starts at. */
        startRecord: number
        /** Record index this block ends at (excluded). */
        endRecord: number
        /** Recording time (in seconds) at start of this block. */
        startTime: number
        /** Recording time (in seconds) at end of this block. */
        endTime: number
        /** File byte position this block starts at. */
        startBytePos: number
        /** File byte position this block ends at. */
        endBytePos: number
        /** Data contained in this block if loaded, null if not (informational only). */
        data: SignalFilePart | null
        /** Whether this block's samples are currently present in the rolling cache window. */
        loaded: boolean
    }[]
    /** Byte position of the first data unit (= header size in bytes). */
    protected _dataOffset = 0
    /** Decoder used to extract signal data from the file. */
    protected _decoder: SignalDataDecoder | null = null
    /**
     * Setup-declared derivation slots that follow source signals in the signal cache.
     * Empty when the resource declares no setup-level derivations. Populated by
     * `setupCache` / `setupMutex` and used by the materialisation pipeline (TODO) to
     * compute and write derived samples after every raw-decode batch.
     */
    protected _derivationSlots: BiosignalCacheDerivationSlot[] = []
    /** The file to load. */
    protected _file = null as SignalFilePart | null
    /** Index of next data data unit to load. */
    protected _filePos = 0
    /** Is the mutex fully setup and ready. */
    protected _isMutexReady = false
    /**
     * The parts the full-load path has written into the cache, in cache time, sorted and with touching parts merged.
     * The mutex's updated range is the span of everything written, so after a part written ahead of the sequential
     * fill it also spans the gap between the two; this list is what tells a loaded range from a spanned one. The
     * rolling window keeps its residency in {@link _dataBlocks} instead and leaves this empty.
     */
    protected _loadedParts = [] as [number, number][]
    /**
     * Maximum number of contiguous data blocks that the signal cache can hold at once.
     *
     * Set during {@link _buildDataBlocks} based on the per-channel sample rate, the configured
     * {@link AppSettings.app.dataBlockDuration}, and the available memory budget. When this is
     * greater than or equal to {@link _dataBlocks}`.length` the entire recording fits in the
     * cache and the rolling-window path is bypassed (see {@link _useRolling}).
     *
     * The rolling cache needs to hold at minimum three blocks (one for the current view plus one
     * on each side); deployments where the memory budget cannot accommodate three full blocks
     * for the recording's channels must fall back to either a smaller block duration or refuse
     * to open the recording.
     */
    protected _maxDataBlocks = 0
    /**
     * FIFO queue serialising every rolling-window mutation (invalidate, per-block load) and
     * coordinated read, so a read never observes a half-invalidated window and only one op
     * touches the window at a time. See {@link requestSignals} and {@link _slideToBlock}.
     */
    protected _opQueue = new SignalReaderOpQueue()
    /**
     * The slide whose ops are on the queue, until it settles. A slide to the same window joins it
     * instead of superseding it: a block load reports every part it reads, each report brings the
     * viewer back to ask for the same window, and superseding would abort the load and start the
     * block again from its first part.
     */
    protected _pendingSlide: {
        firstIdx: number
        secondIdx: number
        /** Resolves true once the window is in place or a newer slide took over, false on a failed load. */
        done: Promise<boolean>
        /** Indices of the blocks that failed to load, complete once `done` resolves. */
        failures: number[]
        /** True once the slide's invalidate has run, so the cache holds this window's data and no other's. */
        invalidated: boolean
        /** Called when the invalidate runs, when a part of a block lands and when the slide settles. */
        listeners: Set<() => void>
        /**
         * The range, in recording time, the slide reads first when the cache holds nothing of its window once the
         * invalidate has run; null when it grows the run the cache already holds instead. Set by the invalidate.
         */
        seeded: number[] | null
        /** True once `done` has resolved; read synchronously, so a waiter cannot miss the settling. */
        settled: boolean
        /** True when a newer slide or a release took over before this one finished. */
        superseded: boolean
    } | null = null
    /** Loading process start time (for debugging). */
    protected _startTime = 0
    /** A method to pass update messages to the main thread. */
    protected _updateCallback = null as ((update: { [prop: string]: unknown }) => void) | null
    /** File data url. */
    protected _url = ''
    /**
     * True when the recording is large enough that the rolling-window cache must be used (i.e.
     * the full recording cannot fit in memory at the configured cache size). Set by
     * {@link _buildDataBlocks}. The full-cache path is used when this is false.
     */
    protected _useRolling = false
    /**
     * The view position, in recording time, that {@link cacheSignals} was last called with. The full-load path
     * reports the loaded run around it as its cache range.
     */
    protected _viewAnchor = 0
    /**
     * Abort controller of the direct read serving the newest view request, if one is in flight. A newer view request
     * aborts it, since only the newest view is worth reading.
     */
    protected _viewDirectRead: AbortController | null = null
    /**
     * Generation counter for view-stream {@link requestSignals} calls. Each call increments it;
     * a call that observes a newer generation after any await returns `superseded` instead of
     * enqueueing further work, so two racing view requests can never interleave their ops.
     */
    protected _viewRequestGen = 0

    /** Settings must be kept up-to-date with the main application. */
    SETTINGS: AppSettings

    constructor (dataEncoding: TypedNumberArrayConstructor, settings?: AppSettings) {
        super(dataEncoding)
        this.SETTINGS = settings || SETTINGS
    }

    get url () {
        return this._url
    }
    set url (url: string) {
        this._url = url
    }

    /**
     * Record a part the full-load path has written, merging it with the parts it overlaps or touches.
     * @param start - Start of the part in cache time.
     * @param end - End of the part in cache time.
     */
    protected _addLoadedPart (start: number, end: number) {
        if (!(end > start)) {
            return
        }
        // Part bounds are products of record indices and the unit duration, so two parts that meet can disagree in
        // the last bits.
        const tolerance = 1e-6
        const merged = [] as [number, number][]
        let part: [number, number] = [start, end]
        for (const loaded of this._loadedParts) {
            if (loaded[1] < part[0] - tolerance || loaded[0] > part[1] + tolerance) {
                merged.push(loaded)
            } else {
                part = [Math.min(part[0], loaded[0]), Math.max(part[1], loaded[1])]
            }
        }
        merged.push(part)
        merged.sort((a, b) => a[0] - b[0])
        this._loadedParts = merged
    }

    /**
     * Negate the samples of every signal that the recording header marks as stored with an
     * inverted phase.
     *
     * Correcting the freshly decoded samples is what keeps the rest of the application ignorant of
     * the inversion: they are corrected before they enter the cache, so raw display, montage
     * derivations, trends and measurements all read the corrected signal. `signals` is indexed in
     * step with the header's signals, which holds at the one place this is called from.
     */
    protected _applyPolarityCorrection (signals: SignalCachePart['signals']) {
        if (!this._header) {
            return
        }
        for (let i=0; i<signals.length; i++) {
            if (!this._header.signals[i]?.invertPolarity) {
                continue
            }
            const data = signals[i].data
            for (let j=0; j<data.length; j++) {
                data[j] = -data[j]
            }
        }
    }

    /**
     * Resolve once `range` is in the cache for `slide`'s window, or once the slide has settled,
     * whichever comes first. The part of a block holding the range is enough; the rest of the
     * window is not waited for.
     * @param slide - The slide that puts the range's window in place.
     * @param range - The range to wait for, in recording time.
     */
    protected async _awaitSlideCoverage (slide: NonNullable<GenericSignalReader['_pendingSlide']>, range: number[]) {
        while (!slide.settled) {
            if (slide.invalidated && await this._isRangeCached(range)) {
                return
            }
            if (slide.settled) {
                // Settled while the coverage test awaited; its notification has already gone out.
                return
            }
            await new Promise<void>((resolve) => {
                const listener = () => {
                    slide.listeners.delete(listener)
                    resolve()
                }
                slide.listeners.add(listener)
            })
        }
    }

    /**
     * Resolve once `slide`'s invalidate has run or the slide has settled, whichever comes first.
     * @param slide - The slide to wait for.
     */
    protected async _awaitSlideInvalidation (slide: NonNullable<GenericSignalReader['_pendingSlide']>) {
        while (!slide.invalidated && !slide.settled) {
            await new Promise<void>((resolve) => {
                const listener = () => {
                    slide.listeners.delete(listener)
                    resolve()
                }
                slide.listeners.add(listener)
            })
        }
    }

    /**
     * Partition the recording into fixed-duration data blocks and decide whether the rolling-window
     * cache strategy applies. Idempotent: re-running with the same recording dimensions produces the
     * same table.
     *
     * After this method runs:
     * - {@link _dataBlocks} contains one entry per block of `dataBlockDuration` seconds, in data-time
     *   (gap-exclusive). The final block may be shorter if the recording length is not a multiple of
     *   the block duration. Each entry has `data = null` initially.
     * - {@link _maxDataBlocks} is the maximum number of blocks that can be held in memory at once,
     *   given the configured `maxLoadCacheSize` and the per-second byte rate of the recording.
     * - {@link _useRolling} is `true` only when the full recording cannot fit in the cache. When
     *   `false` the existing full-load path is used and the block table is informational only.
     *
     * Block sizing is in data-time, not wall-clock time, so EDF+D interruptions do not shrink or
     * stretch blocks. The four-case dispatch in `cacheSignals` uses these block bounds to decide
     * which block(s) to load or evict as the active view crosses boundaries.
     */
    protected _buildDataBlocks () {
        this._dataBlocks.length = 0
        if (!this._header || !this._dataUnitDuration || !this._dataUnitCount || !this._dataUnitSize) {
            // Recording dimensions not yet known; nothing to partition.
            this._maxDataBlocks = 0
            this._useRolling = false
            return
        }
        const blockDurationCap = this.SETTINGS.app.dataBlockDuration || 3600
        const maxCacheBytes = this.SETTINGS.app.maxLoadCacheSize || 0
        const conversionFactor = 4 / this._dataEncoding.BYTES_PER_ELEMENT
        const totalSignalDataSize = this._dataUnitSize * this._dataUnitCount * conversionFactor
        // Compute the adaptive block duration. Goal: 3 blocks of `blockDuration` seconds must fit in
        // ~95 % of `maxLoadCacheSize` worth of channel sample bytes, then clamp to a usable range.
        // The 5 % margin covers the per-channel and per-mutex metadata overhead so the SAB never
        // exactly fills, which can fail `setDataArrays` on integer rounding.
        const bytesPerSecond = this._header.signals.reduce(
            (total, sig) => total + (sig.modality === 'annotation' ? 0 : sig.samplingRate * 4),
            0
        )
        const idealBlockDuration = bytesPerSecond > 0
            ? Math.floor(maxCacheBytes * 0.95 / (3 * bytesPerSecond))
            : blockDurationCap
        // Hard floor of 60 s — going lower makes block transitions fire too frequently to be useful.
        // Soft ceiling at `dataBlockDuration` setting (default 60 min) — blocks much larger than the
        // user's view page don't help and just delay individual block loads.
        const ROLLING_BLOCK_FLOOR = 60
        const blockDuration = Math.max(ROLLING_BLOCK_FLOOR, Math.min(blockDurationCap, idealBlockDuration))
        // Round block size up to the next whole number of data records so block boundaries align
        // with record boundaries — that's what `Range:` requests can address atomically.
        const recordsPerBlock = Math.max(1, Math.ceil(blockDuration / this._dataUnitDuration))
        const blockSeconds = recordsPerBlock * this._dataUnitDuration
        const blockBytes = recordsPerBlock * this._dataUnitSize
        this._blockDuration = blockSeconds
        const totalBlocks = Math.ceil(this._dataUnitCount / recordsPerBlock)
        for (let i = 0; i < totalBlocks; i++) {
            const startRecord = i * recordsPerBlock
            const endRecord = Math.min(startRecord + recordsPerBlock, this._dataUnitCount)
            this._dataBlocks.push({
                startRecord,
                endRecord,
                startTime: startRecord * this._dataUnitDuration,
                endTime: endRecord * this._dataUnitDuration,
                startBytePos: this._dataOffset + startRecord * this._dataUnitSize,
                endBytePos: this._dataOffset + endRecord * this._dataUnitSize,
                data: null,
                loaded: false,
            })
        }
        const blockSignalDataSize = blockBytes * conversionFactor
        if (maxCacheBytes >= totalSignalDataSize) {
            // Full-load path: pretend the cache can hold every block.
            this._maxDataBlocks = totalBlocks
            this._useRolling = false
        } else {
            // Rolling path. The window is a fixed THREE blocks — the same count the mutex buffer is
            // sized for (`_blockDuration * 3` in setupMutex) and that the resource's memory budget
            // requests from the manager (`3 * blockDuration` per channel). `_maxDataBlocks` MUST
            // match that allocation, otherwise `_slideToBlock` builds a window narrower than the
            // buffer and the shrink logic pushes the centre block to the window edge — the cache
            // then loads ahead of (or behind) the view. `blockDuration` was already chosen so three
            // blocks fit in ~95 % of the budget, so three always fit; deriving the count from a
            // second `floor(maxCacheBytes / blockSignalDataSize)` formula (rounded-up block size vs.
            // full budget) is what previously produced a stray 2 on some recordings.
            this._maxDataBlocks = Math.min(ROLLING_WINDOW_BLOCKS, totalBlocks)
            this._useRolling = true
            // Diagnostic only: how many blocks the raw budget would hold. If this drops below the
            // window size the adaptive block duration hit its 60 s floor and the budget is genuinely
            // too small — a misconfiguration the failsafe elsewhere should have refused.
            const budgetBlocks = Math.max(0, Math.floor(maxCacheBytes / blockSignalDataSize))
            if (budgetBlocks < ROLLING_WINDOW_BLOCKS) {
                Log.warn(
                    `Cache size ${maxCacheBytes} bytes fits only ${budgetBlocks} block(s) of ` +
                    `${blockSeconds.toFixed(1)} s each for this recording; the rolling window needs ` +
                    `${ROLLING_WINDOW_BLOCKS}.`,
                    SCOPE
                )
            }
        }
        // TODO: Remove once rolling window cache is implemented.
        Log.info(
            `Partitioned recording into ${totalBlocks} block(s) of ${recordsPerBlock} record(s) ` +
            `(${blockSeconds.toFixed(1)} s each, ideal=${idealBlockDuration}s cap=${blockDurationCap}s); ` +
            `max ${this._maxDataBlocks} concurrent in cache, rolling=${this._useRolling}.`,
            SCOPE
        )
    }

    /**
     * Build the queue ops that move the rolling window to `win`: one `invalidate` op (mutex
     * range update + block-table eviction; a same-range update short-circuits inside
     * {@link BiosignalMutex.setSignalRange}) followed by one abortable `load` op per target block
     * that is not resident. Load failures push the block index onto `failures`; an abort
     * (supersession) pushes nothing. The ops are built, not enqueued — the caller enqueues them
     * together with whatever completion op it needs.
     *
     * The blocks load in the order the view is likely to need them: the centre block, which holds
     * the view, then the blocks after it and last the blocks before it. Each load grows the one run
     * of signal the cache holds (see {@link _loadBlock}), so a block next to the run is always the
     * next to load and the run stays contiguous.
     * @param win - The window to put in place, as {@link _windowForCenter} gives it.
     * @param stream - Stream of the ops, for supersession.
     * @param settleSuperseded - Called when a newer op supersedes these.
     * @param failures - Receives the index of each block that fails to load.
     * @param seed - Range in data time to read first when the cache holds nothing of the window.
     */
    protected _buildSlideOps (
        win: { centerIdx: number, firstIdx: number, secondIdx: number, rangeStart: number, rangeEnd: number },
        stream: string,
        settleSuperseded: () => void,
        failures: number[],
        seed?: number[],
    ): ReaderOp[] {
        const ops: ReaderOp[] = [{
            kind: 'invalidate',
            stream,
            settleSuperseded,
            run: async () => {
                // For a forward slide (rangeStart > oldStart) the mutex shifts in-window data
                // down to position 0; for a backward slide (rangeEnd < oldEnd) it shifts data up.
                await this._mutex?.setSignalRange(win.rangeStart, win.rangeEnd)
                for (let i = 0; i < this._dataBlocks.length; i++) {
                    if (i < win.firstIdx || i > win.secondIdx) {
                        this._evictBlock(i)
                    }
                }
                // The window keeps what it shares with the previous one, which can include part of a
                // block whose load was cut short. A block the kept run covers needs no load.
                await this._markResidentBlocks(win.firstIdx, win.secondIdx)
            },
        }]
        const order = [] as number[]
        for (let i = win.centerIdx; i <= win.secondIdx; i++) {
            order.push(i)
        }
        for (let i = win.centerIdx - 1; i >= win.firstIdx; i--) {
            order.push(i)
        }
        for (const idx of order) {
            if (this._dataBlocks[idx].loaded) {
                continue
            }
            ops.push({
                kind: 'load',
                stream,
                settleSuperseded,
                run: async (signal) => {
                    const ok = await this._loadBlock(idx, signal, idx === win.centerIdx ? seed : undefined)
                    if (!ok && !signal.aborted) {
                        failures.push(idx)
                    }
                },
            })
        }
        return ops
    }

    /**
     * The range the cache holds, in recording time. The updated range is read in cache time relative to the cache's
     * own range and offset by that range's start, which is 0 on the full-cache path, before the one conversion to
     * recording time. Offsetting or converting a range already in recording time would add its gaps a second time.
     */
    protected async _cachedRecordingRange (): Promise<[number, number]> {
        const updated = await this._getSignalUpdatedCacheRange()
        const cacheRange = await this._getSignalCacheRange()
        // Progress reports in recording time — see `_cacheRangeToRecordingRange` for why.
        return this._cacheRangeToRecordingRange(cacheRange.start + updated.start, cacheRange.start + updated.end)
    }

    /**
     * Convert a cache-time (gap-exclusive) range to recording time for progress reporting.
     * `signalCacheStatus` consumers — the navigator's cache display, view-coverage checks —
     * compare against recording-time view positions; on a discontinuous file the raw cache-time
     * range lags recording time by the accumulated interruption total, which shows up as the
     * cache display "falling behind" the actually covered span. Values are clamped to the data
     * length before conversion; a failed conversion falls back to the raw value.
     */
    protected _cacheRangeToRecordingRange (start: number, end: number): [number, number] {
        const convert = (time: number) => {
            const clamped = Math.max(0, Math.min(time, this._totalDataLength))
            const converted = this._cacheTimeToRecordingTime(clamped)
            return converted === NUMERIC_ERROR_VALUE ? time : converted
        }
        return [convert(start), convert(end)]
    }

    /**
     * Cancel an ongoing file loading process.
     */
    protected _cancelLoading () {
        const loadTime = ((Date.now() - this._startTime)/1000).toFixed(2)
        Log.info(`File loading canceled, managed to load ${this._filePos} bytes in ${loadTime} seconds.`, SCOPE)
        this._chunkLoadSize = 0
        this._file = null
        this._filePos = 0
    }

    /**
     * Enqueue a coordinated read of `range` on the operation queue and resolve with its result:
     * the read part, null on a read failure, or the string 'superseded' when a newer same-stream
     * request dropped the op before it ran.
     */
    protected _enqueueRead (
        range: number[],
        config: ConfigChannelFilter | undefined,
        stream: string,
    ): Promise<SignalCachePart | null | 'superseded'> {
        return new Promise((resolve) => {
            let settled = false
            const settle = (value: SignalCachePart | null | 'superseded') => {
                if (!settled) {
                    settled = true
                    resolve(value)
                }
            }
            this._opQueue.enqueue({
                kind: 'read',
                stream,
                settleSuperseded: () => settle('superseded'),
                run: async (signal) => {
                    if (signal.aborted) {
                        settle('superseded')
                        return
                    }
                    try {
                        settle(await this.getSignals(range, config))
                    } catch (e: unknown) {
                        Log.error(`Coordinated read failed: ${(e as Error).message}.`, SCOPE, e as Error)
                        settle(null)
                    }
                },
            })
        })
    }

    /**
     * Mark a block as no longer present in the cache window. The SAB-side eviction is performed
     * by {@link BiosignalMutex.setSignalRange} inside {@link _slideToBlock}; this method just
     * clears the block-table entry so `_loadBlock` knows the data needs to be fetched again
     * if the window slides back over it.
     */
    protected _evictBlock (idx: number): void {
        if (idx >= 0 && idx < this._dataBlocks.length) {
            this._dataBlocks[idx].loaded = false
        }
    }

    /**
     * Apply the corrections that every signal part must carry, whichever reader decoded it.
     *
     * A format that needs its own decode overrides {@link _readSignalPart}, so anything placed
     * inside that method reaches only the formats that do not override it. This runs at the call
     * sites instead, where every part passes regardless of which class produced it.
     *
     * Derivation slots are recomputed rather than corrected, because a sign flip does not carry
     * through a derivation: a `magnitude` derivation is invariant under it, and a `linear` one
     * flips only when every input it reads did. Recomputing from the corrected sources is the same
     * work the decode already did, and it is what makes the slots agree with them.
     */
    protected _finaliseSignalPart (part: SignalCachePart) {
        if (!this._header) {
            // Without the header there is no source count, and a derivation slot would be written
            // over a source signal rather than after them.
            return
        }
        this._applyPolarityCorrection(part.signals)
        const sourceCount = this._header.signals.length
        for (let i=0; i<this._derivationSlots.length; i++) {
            const slot = this._derivationSlots[i]
            const target = part.signals[sourceCount + i]
            if (!target) {
                continue
            }
            target.data = this._materialiseDerivation(slot, part.signals)
        }
    }

    /**
     * Wrap up after file loading has finished.
     */
    protected _finishLoading () {
        // Log message
        const loadTime = ((Date.now() - this._startTime)/1000).toFixed(2)
        Log.debug(`File loading complete, ${this._filePos} bytes loaded in ${loadTime} seconds.`, SCOPE)
        this._chunkLoadSize = 0
        this._file = null
        this._filePos = 0
    }

    /**
     * Whether the cache holds `range` (recording time) whole; a range running past the end of the
     * recording counts as held when the cache reaches the end.
     * @param range - The range to test.
     */
    protected async _isRangeCached (range: number[]) {
        const [start, end] = await this._cachedRecordingRange()
        if (start === NUMERIC_ERROR_VALUE || end === NUMERIC_ERROR_VALUE || end <= start) {
            return false
        }
        return range[0] >= start && (range[1] <= end || end >= this._totalRecordingLength)
    }

    /**
     * Whether the full-load path has loaded `range` (recording time) whole; a range running past the end of the data
     * counts as loaded when a loaded run reaches the end.
     * @param range - The range to test.
     */
    protected _isRangeLoaded (range: number[]) {
        // The conversion refuses a time outside the recording, which a view can extend past at either edge.
        const clamp = (time: number) => Math.max(0, Math.min(time, this._totalRecordingLength))
        const start = this._recordingTimeToCacheTime(clamp(range[0]))
        const end = this._recordingTimeToCacheTime(clamp(range[1]))
        if (start === NUMERIC_ERROR_VALUE || end === NUMERIC_ERROR_VALUE) {
            return false
        }
        const tolerance = 1e-6
        return this._loadedParts.some(([runStart, runEnd]) =>
            runStart <= start + tolerance && (runEnd >= end - tolerance || runEnd >= this._totalDataLength - tolerance)
        )
    }

    /**
     * Whether `slide` reads `range` (recording time) first: the slide started its run at its seed and the seed holds
     * the start of the range. A range the seed holds only partly is drawn as the run grows past the seed's end.
     * @param slide - The slide to test.
     * @param range - The range to test.
     */
    protected _isSeededWith (slide: NonNullable<GenericSignalReader['_pendingSlide']>, range: number[]) {
        return !!slide.seeded && range[0] >= slide.seeded[0] && range[0] < slide.seeded[1]
    }

    /**
     * Load one data block's worth of raw signal into the cache, a part of `dataBlockChunkDuration`
     * at a time through {@link _loadBlockPart}: each part is fetched via the existing
     * {@link _readSignalPart} path (HTTP `Range:` or `File.slice()` plus decoder + interruption
     * handling), inserted into the cache via {@link insertSignals} and announced before the next is
     * read. The mutex side handles cache-relative addressing — each insert is keyed by the part's
     * absolute data-time start, and the mutex writes to the correct offset inside its current
     * `RANGE_START`/`RANGE_END` window.
     *
     * The cache records one updated range per signal, the span of everything written, so it can
     * only tell what it holds while what it holds is one contiguous run. Every part therefore
     * extends that run at one of its ends, as {@link _nextBlockPart} chooses: forward first, the
     * direction a viewer reads in, then backward. Only a cache holding nothing of the window starts
     * a run anywhere, at `seed` when it lies in the block and at the block start otherwise.
     *
     * Each part read has its own {@link LOAD_BLOCK_TIMEOUT}, merged with `signal`. An abort via
     * `signal` (supersession) returns false without logging an error and leaves `loaded` false;
     * the next load of the block continues the run from wherever it reached.
     * @param idx - Index of the block to load.
     * @param signal - Abort signal of the load op.
     * @param seed - Range in data time to read first when the cache holds nothing, `[start, end]`.
     */
    protected async _loadBlock (idx: number, signal?: AbortSignal, seed?: number[]): Promise<boolean> {
        if (idx < 0 || idx >= this._dataBlocks.length) {
            Log.warn(`Block index ${idx} is out of range [0, ${this._dataBlocks.length}).`, SCOPE)
            return false
        }
        const block = this._dataBlocks[idx]
        if (block.loaded) {
            // Already loaded for the current window.
            return true
        }
        if (!this._cache) {
            Log.error(`Cannot load block ${idx}, cache has not been initialized.`, SCOPE)
            return false
        }
        try {
            // The block is read in parts of `dataBlockChunkDuration`, each inserted and announced as
            // it lands, so a viewer waiting on the view's range can draw it as soon as the part
            // holding it is in. Read whole, an hour-long block of a dense recording keeps the plot
            // empty for the entire read, though the view needs minutes of it at most.
            const unitsPerPart = Math.max(
                1,
                Math.floor((this.SETTINGS.app.dataBlockChunkDuration || 0)/this._dataUnitDuration)
            )
            const partSeconds = this.SETTINGS.app.dataBlockChunkDuration > 0
                                ? unitsPerPart*this._dataUnitDuration
                                : block.endTime - block.startTime
            const yieldMs = this.SETTINGS.app.signalLoadingYieldMs ?? 50
            let previous: number[] | null = null
            while (true) {
                if (signal?.aborted) {
                    Log.debug(`Block ${idx} load was aborted.`, SCOPE)
                    return false
                }
                const part = await this._nextBlockPart(block, partSeconds, seed)
                if (!part) {
                    break
                }
                if (previous && part[0] === previous[0] && part[1] === previous[1]) {
                    // The last read did not move the run, and reading the same part again would not either.
                    Log.error(`Loading block ${idx} stalled at part ${part[0]} - ${part[1]}.`, SCOPE)
                    return false
                }
                if (previous && yieldMs > 0) {
                    // The same breathing room the full-cache fill gives the consumer between chunks.
                    await sleep(yieldMs)
                }
                previous = part
                const timed = new AbortController()
                const onAbort = () => timed.abort()
                signal?.addEventListener('abort', onAbort)
                const timeout = setTimeout(onAbort, GenericSignalReader.LOAD_BLOCK_TIMEOUT)
                try {
                    if (!await this._loadBlockPart(idx, part[0], part[1], timed.signal)) {
                        return false
                    }
                } finally {
                    clearTimeout(timeout as unknown as number)
                    signal?.removeEventListener('abort', onAbort)
                }
            }
            // Mark as loaded. The actual samples live in the SAB-backed mutex; the `loaded`
            // flag just tracks "this block has data in the current window" to avoid redundant
            // re-loads on subsequent `_slideToBlock` calls that don't change the window.
            block.loaded = true
            return true
        } catch (e: unknown) {
            if (signal?.aborted) {
                Log.debug(`Block ${idx} load was aborted.`, SCOPE)
                return false
            }
            Log.error(`Failed to load block ${idx}: ${(e as Error).message}.`, SCOPE, e as Error)
            return false
        }
    }

    /**
     * Read the part of block `idx` between `startTime` and `endTime` (data time), insert it into the
     * cache and announce it with a `cache-signals` update. Returns false when the read yields
     * nothing; a throw, including an abort, reaches {@link _loadBlock}.
     * @param idx - Index of the block the part belongs to, for messages.
     * @param startTime - Start of the part in data time (gap-exclusive seconds).
     * @param endTime - End of the part in data time.
     * @param signal - Abort signal of the block load.
     */
    protected async _loadBlockPart (idx: number, startTime: number, endTime: number, signal?: AbortSignal) {
        // Part bounds are data-time (gap-exclusive) but `_readSignalPart` takes recording
        // time — it subtracts prior interruption time itself, and the mutex insert converts
        // the result back to cache time. Passing data-time bounds directly would subtract
        // the gaps twice, fetching file positions earlier than this part for every part
        // past the first interruption. The conversion uses the known gap table, which is
        // exact for blocks within (or adjacent to) the explored span — the only blocks a
        // clamped slide can target.
        const readStart = this._cacheTimeToRecordingTime(startTime)
        const readEnd = endTime >= this._totalDataLength
                        ? this._totalRecordingLength
                        : this._cacheTimeToRecordingTime(endTime)
        if (readStart === NUMERIC_ERROR_VALUE || readEnd === NUMERIC_ERROR_VALUE) {
            Log.error(`Cannot load block ${idx}, block bounds failed recording-time conversion.`, SCOPE)
            return false
        }
        const newSignals = await this._readSignalPart(readStart, readEnd, true, false, signal)
        if (!newSignals || !newSignals.signals.length) {
            Log.warn(`Block ${idx} read returned no signals.`, SCOPE)
            return false
        }
        this._finaliseSignalPart(newSignals)
        if (this.discontinuous) {
            newSignals.start = this._recordingTimeToCacheTime(newSignals.start)
            newSignals.end = this._recordingTimeToCacheTime(newSignals.end)
        }
        if (!this._cache) {
            // Released while the part was being read; there is nowhere to put it.
            return false
        }
        await this._cache.insertSignals(newSignals)
        // Notify the main thread that new data has been loaded. The viewer watches
        // `signalCacheStatus` property changes that are driven by these `cache-signals`
        // updates to decide when to render; without this dispatch the renderer would never
        // know the rolling cache has fresh samples and would show blank channels even though
        // the SAB-backed mutex holds the data.
        const [progressStart, progressEnd] = await this._cachedRecordingRange()
        if (this._updateCallback) {
            this._updateCallback({
                action: 'cache-signals',
                events: this.getEvents([readStart, readEnd]),
                exploredEnd: this._exploredRecordingEnd(),
                interruptions: this.getInterruptions(undefined, true),
                range: [progressStart, progressEnd],
                success: true,
            })
        }
        this._notifyDataWaiters(progressStart, progressEnd)
        for (const listener of [...this._pendingSlide?.listeners ?? []]) {
            listener()
        }
        return true
    }

    /**
     * Load the next part from the cached file.
     */
    protected _loadNextPart () {
        if (!this._file) {
            return
        }
        const partEnd = this._file.length > this._filePos + this._chunkLoadSize
                        ? this._filePos + this._chunkLoadSize
                        : this._file.length
        if (
            this._file.start > this._filePos ||
            (this._file.length - this._file.start + this._filePos) < partEnd
        ) {
            Log.error(`Requested file part has not been cached.`, SCOPE)
        }
        this._filePos = partEnd
    }

    /**
     * Mark each block from `firstIdx` to `secondIdx` loaded when the run the cache holds covers it, and not loaded
     * otherwise.
     * @param firstIdx - Index of the first block to mark.
     * @param secondIdx - Index of the last block to mark (included).
     */
    protected async _markResidentBlocks (firstIdx: number, secondIdx: number) {
        const run = await this._residentRange()
        const tolerance = this._dataUnitDuration/1000
        for (let i = firstIdx; i <= secondIdx; i++) {
            const block = this._dataBlocks[i]
            if (!block) {
                continue
            }
            const blockEnd = Math.min(block.endTime, this._totalDataLength)
            block.loaded = !!run && run[0] <= block.startTime + tolerance && run[1] >= blockEnd - tolerance
        }
    }

    /**
     * Compute one derivation's samples from already-decoded source signals.
     *
     * Dispatches on `slot.operation`:
     * - `'linear'`: weighted sum of `active` minus the weighted mean of `reference`, sample by sample.
     *   Matches the inline weighted-combination math that `MontageProcessor` already runs for
     *   `MontageChannel.active` / `.reference` — declaring the same combination at setup level
     *   buys cascade-reach and trend-reach for free.
     * - `'magnitude'`: pointwise `sqrt(Σᵢ (activeᵢ × weightᵢ)²)`. `reference` is unused.
     *
     * All inputs must share the slot's sampling rate (which is itself inferred from the first
     * active input's rate, or supplied explicitly on the derivation). The output buffer matches
     * the length of `sourceSignals[input].data` for whichever input is referenced — caller is
     * responsible for that being consistent across the active set.
     */
    protected _materialiseDerivation (
        slot: BiosignalCacheDerivationSlot,
        sourceSignals: SignalCachePart["signals"],
    ): Float32Array {
        const toEntries = (active: number | DerivedChannelProperties): Array<[number, number]> => {
            // Normalise to a list of `[index, weight]` tuples, defaulting weight to 1.
            if (typeof active === 'number') {
                return [[active, 1]]
            }
            return active.map(entry =>
                Array.isArray(entry)
                    ? [entry[0], (entry[1] as number | undefined) ?? 1]
                    : [entry, 1]
            )
        }
        const actives = toEntries(slot.active)
        if (!actives.length) {
            return new Float32Array(0)
        }
        const firstSrc = sourceSignals[actives[0][0]]?.data
        if (!firstSrc) {
            return new Float32Array(0)
        }
        const length = firstSrc.length
        const out = new Float32Array(length)
        if (slot.operation === 'magnitude') {
            for (let i = 0; i < length; i++) {
                let sumSq = 0
                for (const [idx, weight] of actives) {
                    const v = (sourceSignals[idx]?.data[i] ?? 0)*weight
                    sumSq += v*v
                }
                out[i] = Math.sqrt(sumSq)
            }
            return out
        }
        // Default: linear (active − reference), matching the inline derivation in MontageProcessor.
        const refs = toEntries(slot.reference)
        // The reference is the weighted mean of its signals.
        const refWeightSum = refs.reduce((sum, [, weight]) => sum + weight, 0)
        for (let i = 0; i < length; i++) {
            let act = 0
            for (const [idx, weight] of actives) {
                act += (sourceSignals[idx]?.data[i] ?? 0)*weight
            }
            if (actives.length > 1) {
                act /= actives.length
            }
            let ref = 0
            for (const [idx, weight] of refs) {
                ref += (sourceSignals[idx]?.data[i] ?? 0)*weight
            }
            if (refWeightSum) {
                ref /= refWeightSum
            }
            out[i] = act - ref
        }
        return out
    }

    /**
     * The next part, in data time, to read for `block`, or null once the run the cache holds covers it. The part
     * extends the run at its end while the run ends short of the block's end, and at its start after that, so the
     * run grows forward from the view first. With nothing in the cache the run starts at `seed` when it lies in the
     * block, and at the block start otherwise. Part bounds fall on data units.
     * @param block - The block to cover.
     * @param partSeconds - Length of a part in seconds.
     * @param seed - Range in data time to read first when the cache holds nothing, `[start, end]`.
     */
    protected async _nextBlockPart (
        block: { startTime: number, endTime: number },
        partSeconds: number,
        seed?: number[],
    ): Promise<[number, number] | null> {
        const unit = this._dataUnitDuration
        const tolerance = unit/1000
        const blockEnd = Math.min(block.endTime, this._totalDataLength)
        // The run's bounds are sample positions divided by a sampling rate, so they land on the data-unit grid only
        // to within rounding.
        const snap = (time: number) => Math.round(time/unit)*unit
        // The recording's own end need not fall on the grid, and snapping a run that reaches it would move it back.
        const snapEnd = (time: number) => time >= this._totalDataLength - tolerance ? this._totalDataLength : snap(time)
        const run = await this._residentRange()
        if (!run) {
            if (seed && seed[0] >= block.startTime - tolerance && seed[0] < blockEnd - tolerance) {
                // Counted in data units, with slack for a bound that lands on a unit boundary only to within rounding.
                const start = Math.max(block.startTime, Math.floor(seed[0]/unit + 1e-6)*unit)
                const end = Math.min(Math.max(Math.ceil(seed[1]/unit - 1e-6)*unit, start + unit), blockEnd)
                return [start, end]
            }
            return [block.startTime, Math.min(block.startTime + partSeconds, blockEnd)]
        }
        const runStart = snap(run[0])
        const runEnd = Math.min(snapEnd(run[1]), this._totalDataLength)
        if (runEnd < blockEnd - tolerance) {
            return [runEnd, Math.min(runEnd + partSeconds, blockEnd)]
        }
        if (runStart > block.startTime + tolerance) {
            return [Math.max(runStart - partSeconds, block.startTime), runStart]
        }
        return null
    }

    /**
     * Resolve every waiting read whose requested range the caching loop has now covered, and drop
     * it from the list. Each waiter also removes its own entry once it resumes, so an entry settled
     * here is merely gone sooner; removing it immediately keeps a long-lived loop from re-resolving
     * an already-settled promise on every progress report.
     * @param progressStart - Start of the newly covered range, in cache time.
     * @param progressEnd - End of the newly covered range, in cache time.
     */
    protected _notifyDataWaiters (progressStart: number, progressEnd: number) {
        if (!this._awaitData.length) {
            return
        }
        for (let i=this._awaitData.length-1; i>=0; i--) {
            const waiter = this._awaitData[i]
            if (waiter.range[0] >= progressStart && waiter.range[1] <= progressEnd) {
                Log.debug(`Awaited data loaded, resolving.`, SCOPE)
                this._awaitData.splice(i, 1)
                clearTimeout(waiter.timeout as number)
                waiter.resolve()
            }
        }
    }

    /**
     * Read the next signal part starting from the given record index and cache it.
     * @param start - Data record to start from (inclusive).
     * @param process - Optional cache process to continue with this part.
     * @returns Index of the next data record to load or NUMERIC_ERROR_VALUE if an error occurred.
     */
    protected async _readAndCachePart (start: number, process?: SignalCacheProcess): Promise<number> {
        // Check that cache and all required parameters are set.
        if (
            !this._dataUnitDuration || !this._dataUnitCount || !this._dataUnitSize || !this._totalRecordingLength ||
            !this._cache
        ) {
            Log.warn(`Could not load and cache part, recording or cache was not set up.`, SCOPE)
            return NUMERIC_ERROR_VALUE
        }
        if (start < 0 || start*this._dataUnitDuration >= this._totalRecordingLength) {
            Log.warn(`Could not load and cache part, start position was out of range.`, SCOPE)
            return NUMERIC_ERROR_VALUE
        }
        const dataChunkRecords = Math.max(
            Math.floor(this.SETTINGS.app.dataChunkSize/this._dataUnitSize),
            1 // Always load at least one record at a time.
        )
        const startRecord = start // this.timeToDataRecordIndex(start)
        const finalRecord = process ? process.target.end/this._dataUnitDuration
                                    : this._dataUnitCount
        let nextRecord = Math.min(
            startRecord + dataChunkRecords,
            finalRecord
        )
        if (nextRecord === startRecord) {
            Log.debug(`Loading complete at record index ${nextRecord}.`, SCOPE)
            // End of the line.
            return nextRecord
        }
        try {
            const startTime = this._dataUnitIndexToTime(startRecord)
            const endTime = this._dataUnitIndexToTime(nextRecord)
            const newSignals = await this._readSignalPart(startTime, endTime)
            if (newSignals) {
                this._finaliseSignalPart(newSignals)
            }
            // Check that some signals were loaded and that the process has not been cancelled/cache released while
            // waiting for the signal data.
            if (newSignals?.signals.length && (!process || process.continue) && this._cache) {
                if (this.discontinuous) {
                    // Convert start and end time to exclude interruptions.
                    newSignals.start = this._recordingTimeToCacheTime(newSignals.start)
                    newSignals.end = this._recordingTimeToCacheTime(newSignals.end)
                }
                await this._cache.insertSignals(newSignals)
                const updated = await this.getSignalUpdatedRange()
                if (
                    updated.start === updated.end ||
                    updated.start === NUMERIC_ERROR_VALUE ||
                    updated.end === NUMERIC_ERROR_VALUE
                ) {
                    Log.error(`Inserting new signals to cache failed.`, SCOPE)
                    return NUMERIC_ERROR_VALUE
                }
                this._addLoadedPart(newSignals.start, newSignals.end)
                // Report signal cache progress and send new event and interruption information. The range is the loaded
                // run around the view rather than the updated range, which spans any gap between parts written out of
                // order. It converts to recording time: `signalCacheStatus` consumers (the navigator's cache display,
                // view-coverage checks) compare against recording-time view positions.
                const [progressStart, progressEnd] = this._cacheRangeToRecordingRange(
                    ...this._reportedLoadedRun(newSignals.start)
                )
                if (this._updateCallback) {
                    this._updateCallback({
                        action: 'cache-signals',
                        events: this.getEvents([startTime, endTime]),
                        exploredEnd: this._exploredRecordingEnd(),
                        // Interruption information can change as the file is loaded, they must always be reset.
                        interruptions: this.getInterruptions(undefined, true),
                        range: [progressStart, progressEnd],
                        success: true,
                    })
                }
                for (const [runStart, runEnd] of this._loadedParts) {
                    this._notifyDataWaiters(...this._cacheRangeToRecordingRange(runStart, runEnd))
                }
                // A forward read continues where this chunk ended, which `nextRecord` already holds. The updated range
                // cannot say where to go instead: it spans every part written so far, so after a part written ahead of
                // this one (the view part a deep link loads before the fill reaches it) it also spans the gap between
                // the two, and continuing from its end leaves that gap unloaded for good while the cache status
                // reports it as loaded. The cost is reading the part written ahead once more when the fill reaches it.
                const forward = !process || process.direction === GenericSignalReader.READ_DIRECTION_FORWARD
                if (
                    // Either first load or loaded preceding part previously, now load the following part.
                    !forward && process.direction === GenericSignalReader.READ_DIRECTION_ALTERNATING
                    && process.start >= start
                ) {
                    nextRecord = this._timeToDataUnitEnd(updated.end)
                } else if (
                    !forward && (
                        process.direction === GenericSignalReader.READ_DIRECTION_BACKWARD ||
                        // We loaded a following part previously, so load a preceding part next.
                        (process.direction === GenericSignalReader.READ_DIRECTION_ALTERNATING && process.start < start)
                    )
                ) {
                    if (start === 0) {
                        // Start of recording was loaded.
                        return 0
                    }
                    nextRecord = Math.max(
                        this._timeToDataUnitIndex(updated.start) - dataChunkRecords,
                        0 // Don't try to load negative index records.
                    )
                }
                if (process) {
                    // Update process.
                    if (!combineSignalParts(process, newSignals)) {
                        Log.error(
                            `Failed to combine signal parts ${process.start} - ${process.end} and ` +
                            `${newSignals.start} - ${newSignals.end}.`,
                        SCOPE)
                        return NUMERIC_ERROR_VALUE
                    }
                }
                // A data unit can overflow the available cache size, so check we haven't reached cache end. A forward
                // read asks whether this chunk reached it, for the reason above.
                const cacheEnd = await this._cache.outputRangeEnd
                if (cacheEnd && (forward ? newSignals.end >= cacheEnd : updated.end === cacheEnd)) {
                    nextRecord = -1
                }
            }
            // The process stays registered: this method reads ONE chunk of it, and its owner (the
            // fill loop in `cacheSignals`) keeps calling back until the target is covered.
            // Removal belongs to whoever pushed the process.
            return nextRecord
        } catch (e: unknown) {
            Log.error(`Failed to get signals: ${(e as Error).message}.`, SCOPE, e as Error)
            return NUMERIC_ERROR_VALUE
        }
    }

    /**
     * Read `range` (recording time) from the source without entering it in the cache. The part is answered as
     * {@link getSignals} answers, or with `dataTime` as read: interruption time left out, every channel, and `start`
     * and `end` in data time.
     * @param range - Range to read in recording time.
     * @param config - Optional channel filter, applied unless `dataTime` is set.
     * @param dataTime - Answer the part in data time.
     * @param signal - Abort signal of the read.
     */
    protected async _readDirect (
        range: number[],
        config?: ConfigChannelFilter,
        dataTime = false,
        signal?: AbortSignal,
    ): Promise<SignalCachePart | null> {
        const start = Math.max(0, range[0])
        const end = Math.min(range[1], this._totalRecordingLength)
        if (!(end > start)) {
            return null
        }
        let part: SignalCachePart | null = null
        try {
            part = await this._readSignalPart(start, end, true, false, signal)
        } catch (e: unknown) {
            if (!signal?.aborted) {
                Log.error(
                    `Reading signals for range [${range[0]}, ${range[1]}] failed: ${(e as Error).message}.`,
                    SCOPE,
                    e as Error
                )
            }
            return null
        }
        if (!part || !part.signals.length) {
            return null
        }
        this._finaliseSignalPart(part)
        if (this.discontinuous) {
            part.start = this._recordingTimeToCacheTime(part.start)
            part.end = this._recordingTimeToCacheTime(part.end)
            if (part.start === NUMERIC_ERROR_VALUE || part.end === NUMERIC_ERROR_VALUE) {
                Log.error(`Signals read for range [${range[0]}, ${range[1]}] failed data-time conversion.`, SCOPE)
                return null
            }
        }
        if (dataTime) {
            return { start: part.start, end: part.end, signals: part.signals }
        }
        return this._viewAnchoredPart(part, range, config)
    }

    /**
     * Read a single part from the cached file.
     * @param startFrom - Starting point of the loading process in seconds of file duration.
     * @param dataLength - Length of the requested data in seconds.
     * @param signal - Optional AbortSignal that cancels an in-flight URL fetch (a local file slice is synchronous and unaffected).
     * @returns Promise containing the signal file part or null.
     */
    protected async _readPartFromFile (startFrom: number, dataLength: number, signal?: AbortSignal): Promise<SignalFilePart | null> {
        if (!this._file?.data && !this._url.length) {
            Log.error(`Could not load file part, there is no source file or URL to load from.`, SCOPE)
            return null
        }
        if (!this._dataUnitSize) {
            Log.error(`Could not load file part, data unit size has not been set.`, SCOPE)
            return null
        }
        // Save starting time for debugging.
        this._startTime = Date.now()
        const unitStart = Math.max(
            0,
            Math.floor(this._timeToDataUnitIndex(startFrom))
        )
        const unitEnd = Math.min(
            this._timeToDataUnitEnd(startFrom + dataLength),
            this._dataUnitCount
        )
        const dataStart = this._dataOffset + unitStart*this._dataUnitSize
        // A recording that does not end on its data-unit grid has a final unit shorter than the others, and the bytes
        // past its end belong to whatever the format stores after the samples.
        const dataEnd = Math.min(
            this._dataOffset + unitEnd*this._dataUnitSize,
            this._totalDataLength
                ? this._dataOffset + Math.round(this._totalDataLength/this._dataUnitDuration*this._dataUnitSize)
                : Infinity
        )
        const partDataLength = (dataEnd - dataStart)/this._dataUnitSize*this._dataUnitDuration
        const getBlob = this._file?.data ? async () => {
            // Slice the data directly from the file.
            return this._file?.data.slice(dataStart, dataEnd) as Blob
        } : async () => {
            // Fetch the data from the file URL through the resilient layer: it retries transient
            // failures, refuses through the origin's open circuit (so a dropped session does not
            // storm the server), and throws a typed error rather than decoding an error body.
            const headers = new Headers()
            headers.set('Range', `bytes=${dataStart}-${dataEnd - 1}`)
            headers.set('Accept-Encoding', 'identity')
            if (this._authHeader) {
                headers.set('Authorization', this._authHeader)
            }
            const response = await resilientFetch(this._url, { headers }, {
                registry: networkBreakers,
                signal,
                // The op-queue already owns cancellation (its abort signal + LOAD_BLOCK_TIMEOUT) and
                // re-requests superseded blocks, so run in breaker-only mode: no internal deadline
                // (a slow block over a throttled link must not be killed) and no internal retry.
                retries: 0,
                timeoutMs: Infinity,
            })
            const blob = await response.blob()
            if (blob instanceof File || (blob as File).lastModified) {
                // If the response is a File, it has been downloaded in full (this can happen in e.g. Firefox).
                return (blob as File).slice(dataStart, dataEnd)
            }
            return blob
        }
        const startTime = this._dataUnitIndexToTime(unitStart)
        // Less the part of the final unit the recording does not have.
        const partLength = this._dataUnitIndexToTime(unitEnd - unitStart)
                           - ((unitEnd - unitStart)*this._dataUnitDuration - partDataLength)
        let blob: Blob
        try {
            blob = await getBlob()
        } catch {
            if (signal?.aborted) {
                // Superseded / cancelled by the op-queue — propagate as an abort exactly as the
                // pre-resilientFetch fetch path did, so the caller treats it as a cancellation, not
                // a load failure (which would log a spurious error and fail the cache commission).
                throw new DOMException('Signal read aborted.', 'AbortError')
            }
            // A genuine terminal failure (auth, or an open circuit after a 401) — no data to cache.
            return null
        }
        const signalFilePart = this._blobToFile(
            blob,
            `SignalFilePart[${startTime},${startTime + partLength}]`
        )
        // Cache only the visible part.
        return {
            data: signalFilePart,
            dataLength: partDataLength,
            length: partLength,
            start: startTime,
        } as SignalFilePart
    }

    /**
     * Read part of raw recording signals. This method should only be used for data formats that support data units.
     * @param start - Start time as seconds.
     * @param end - End time as seconds.
     * @param unknownData - Is the signal data unknown, or especially, can it contain unknown interruptions. If true, final end time is corrected to contain new interruptions (default true).
     * @param raw - Return raw In16 signals instead of physical signals (default false).
     * @param signal - Optional AbortSignal that cancels an in-flight URL fetch of the underlying file part.
     * @returns Promise with signals and corrected start and end times.
     */
    protected async _readSignalPart (start: number, end: number, unknownData = true, raw = false, signal?: AbortSignal)
        : Promise<SignalCachePart & Omit<SignalDecodeResult, "signals"> | null>
    {
        // Check that all required parameters are set.
        if (
            !this._decoder ||
            !this._dataUnitDuration || !this._dataUnitSize || !this._dataUnitSize || !this._totalRecordingLength
        ) {
            Log.error(`Cannot read file part, study has not been set up yet.`, SCOPE)
            return null
        }
        if (!this._header) {
            Log.error(`Cannot read file part, study header has not been set.`, SCOPE)
            return null
        }
        if (this._mutex && !this._isMutexReady) {
            Log.error(`Cannot read file part before signal cache has been initiated.`, SCOPE)
            return null
        }
        if (start < 0 || start >= this._totalRecordingLength) {
            Log.error(`Requested signal range ${start} - ${end} was out of recording bounds.`, SCOPE)
            return null
        }
        if (start >= end) {
            Log.error(`Requested signal range ${start} - ${end} was empty or invalid.`, SCOPE)
            return null
        }
        if (end > this._totalRecordingLength) {
            end = this._totalRecordingLength
        }
        const priorGaps = start > 0 ? this._getInterruptionTimeBetween(0, start) : 0
        const innerGaps = this._getInterruptionTimeBetween(start, end)
        const fileStart = start - priorGaps
        const fileEnd = end - priorGaps - innerGaps
        // readPartFromFile performs its own interruption detection.
        const filePart = await this._readPartFromFile(start, end - start, signal)
        if (!filePart) {
            Log.error(`File loader couldn't load signal part between ${fileStart}-${fileEnd}.`, SCOPE)
            return { signals: [], start: start, end: end }
        }
        // Resolve the fetched unit range now, with the same interruption table the fetch used —
        // the decode below can add new interruptions, after which the same conversion would
        // yield different indices than the ones actually read. Mirrors `_readPartFromFile`.
        const exploredUnitStart = Math.max(0, Math.floor(this._timeToDataUnitIndex(start)))
        const exploredUnitEnd = Math.min(
            this._timeToDataUnitEnd(end),
            this._dataUnitCount
        )
        const recordsPerSecond = 1/this._dataUnitDuration
        // This block is meant to catch possible errors in the decoder and signal interpolation.
        try {
            // Slice a part of the file to process.
            const startPos = Math.round((start - filePart.start)*this._dataUnitSize*recordsPerSecond)
            const endPos = startPos + Math.round((filePart.dataLength)*this._dataUnitSize*recordsPerSecond)
            if (startPos < 0) {
                Log.error(`File starting position is smaller than zero (${startPos})!`, SCOPE)
                throw new Error()
            }
            if (startPos >= endPos) {
                Log.error(`File starting position is greater than ending position (${startPos} > ${endPos})!`, SCOPE)
                throw new Error()
            }
            if (endPos > filePart.data.size) {
                Log.warn(
                    `File ending position is greater than the file size (${endPos} > ${filePart.data.size})!`,
                SCOPE)
                filePart.dataLength = (filePart.data.size - startPos)/(this._dataUnitSize*recordsPerSecond)
            }
            const chunk = filePart.data.slice(startPos, Math.min(endPos, filePart.data.size))
            const chunkBuffer = await chunk.arrayBuffer()
            // Byte offset is always 0, as we slice the data to start from the correct position.
            // Add up all interruptions until this point.
            const sigData = this._decoder.decodeData(
                                this._fileTypeHeader,
                                chunkBuffer,
                                0,
                                (start - priorGaps)*recordsPerSecond,
                                filePart.dataLength/this._dataUnitDuration,
                                priorGaps,
                                raw
                            )
            if (!sigData?.signals) {
                return {
                    signals: [],
                    start: start,
                    end: end,
                }
            }
            // Cache possible new events.
            if (sigData.events?.length) {
                this.addNewEvents(...sigData.events)
            }
            if (sigData.timingConflict) {
                this._setTimingConflict(sigData.timingConflict)
            }
            if (sigData.interruptions?.size) {
                this.addNewInterruptions(sigData.interruptions)
                if (unknownData) {
                    // Include new interruptions to end time.
                    let total = 0
                    for (const intr of sigData.interruptions.values()) {
                        total += intr
                    }
                    end += total - innerGaps // Total minus already known interruptions.
                }
            }
            // The decoded units' timing TALs are now known; advance the exploration frontier
            // (no-op unless the range is contiguous with the already-explored span).
            this._extendExploredUnits(exploredUnitStart, exploredUnitEnd)
            // Construct a cache object to return the signal data in. A decoded Float32Array is the decoder's to
            // hand over, so it is used as it is; a plain array is converted.
            const cacheSignals = [] as SignalCachePart["signals"]
            for (let i=0; i<sigData.signals.length; i++) {
                const sigSr = this._header.signals[i].samplingRate
                const isAnnotation = this._header.signals[i].modality === 'annotation'
                                     ? true : false
                const decoded = sigData.signals[i]
                cacheSignals.push({
                    data: isAnnotation ? new Float32Array()
                          : decoded instanceof Float32Array ? decoded
                          : new Float32Array(decoded),
                    samplingRate: isAnnotation ? 0 : sigSr,
                })
            }
            // Setup-declared derivations are appended here, and again in every format that
            // overrides this method, but the values that survive are the ones
            // `_finaliseSignalPart` recomputes once the polarity correction has been applied.
            // Each derivation contributes one extra cache slot after the source ones — the indices
            // line up with the slots `setupMutex` / `setupCache` allocated. Computed against raw
            // (unfiltered) samples so display filters apply downstream in the montage processor.
            for (const slot of this._derivationSlots) {
                cacheSignals.push({
                    data: this._materialiseDerivation(slot, cacheSignals),
                    samplingRate: slot.samplingRate,
                })
            }
            return {
                signals: cacheSignals,
                start: start,
                end: end,
                events: sigData.events,
                interruptions: sigData.interruptions,
            }
        } catch (e: unknown) {
            Log.error(
                `Failed to load signal part between ${start} and ${end}: ${(e as Error).message}`,
                SCOPE,
                e as Error
            )
            return null
        }
    }

    /**
     * Convert a range in recording time to data time, or null when either end fails the conversion. The range is first
     * clamped to the recording and, on a recording whose interruptions are not all known, to the explored span, past
     * which the conversion cannot be trusted.
     * @param range - The range in recording time.
     */
    protected _recordingRangeToDataRange (range: number[]): number[] | null {
        let limit = this._totalRecordingLength
        const exploredLimit = this._exploredRecordingEnd()
        if (exploredLimit >= 0) {
            limit = Math.min(limit, exploredLimit)
        }
        const start = this._recordingTimeToCacheTime(Math.max(0, Math.min(range[0], limit)))
        const end = this._recordingTimeToCacheTime(Math.max(0, Math.min(range[1], this._totalRecordingLength)))
        if (start === NUMERIC_ERROR_VALUE || end === NUMERIC_ERROR_VALUE) {
            return null
        }
        return [start, Math.max(start, end)]
    }

    /**
     * The loaded run to report as the cache range, in cache time: the run holding the view position, or the run at
     * `latest` when the view lies in none. A view in a gap is shown the run the fill is extending, which moves with
     * every part it reads, and a view inside a run is not shown a part loaded elsewhere, which changes nothing it
     * draws.
     * @param latest - Cache-time position inside the part written last.
     */
    protected _reportedLoadedRun (latest: number): [number, number] {
        const runAt = (time: number) => this._loadedParts.find(([runStart, runEnd]) =>
            runStart <= time && (time < runEnd || runEnd >= this._totalDataLength)
        )
        const anchor = this._recordingTimeToCacheTime(
            Math.max(0, Math.min(this._viewAnchor, this._totalRecordingLength))
        )
        const run = (anchor !== NUMERIC_ERROR_VALUE && runAt(anchor)) || runAt(latest)
        return run ? [run[0], run[1]] : [latest, latest]
    }

    /**
     * The run of signal the cache holds, in data time, or null when it holds none. The run is the updated range the
     * signals share, offset by the start of the cache's own range, which is 0 on the full-cache path.
     */
    protected async _residentRange (): Promise<[number, number] | null> {
        const updated = await this._getSignalUpdatedCacheRange()
        if (
            updated.start === NUMERIC_ERROR_VALUE || updated.end === NUMERIC_ERROR_VALUE ||
            !(updated.end > updated.start)
        ) {
            return null
        }
        const cacheRange = await this._getSignalCacheRange()
        if (cacheRange.start === NUMERIC_ERROR_VALUE) {
            return null
        }
        return [cacheRange.start + updated.start, cacheRange.start + updated.end]
    }

    /**
     * Attach the local source `file` that reads are served from. Every subsequent part read slices
     * the file directly instead of issuing a ranged request against {@link _url}, which is the only
     * way to read a local recording without routing its bytes through the network stack.
     *
     * Attaching a file does not start a loading process; that remains the caller's decision. The
     * part covers the whole recording, so the length fields mirror the reader's dimensions as they
     * are known at attach time — data time when the true recording length has not been resolved yet.
     */
    protected _setSourceFile (file: File) {
        this._file = {
            data: file,
            dataLength: this._totalDataLength,
            length: this._totalRecordingLength || this._totalDataLength,
            start: 0,
        }
    }

    /**
     * Slide the rolling-window cache so that the blocks around `centerIdx` are the ones held in
     * the mutex. The slide runs on the operation queue as an invalidate op plus one load op per
     * missing block, so it is serialised against every coordinated read and any pending
     * view-stream ops for an older target are superseded first (newest target wins). Existing
     * in-window data is preserved via {@link BiosignalMutex.setSignalRange}.
     *
     * Resolves true when the window is established (or a newer slide superseded this one —
     * the newer op carries the work), false when a block load failed. Given a `position`, it
     * resolves sooner. A slide that reads the position first, because the cache held nothing of
     * its window, resolves once the data unit at the position is in: a block is read in parts,
     * and a caller positioning the cache for a view should not wait for the hours of window
     * around it. A slide that grows a run the cache already holds may take long to reach the
     * position, so it resolves as soon as its invalidate has run, and the caller reads the view
     * from the source meanwhile (see {@link getSignals}). A read that then finds the view only
     * partly cached comes back short, and the next cache update draws the rest.
     * @param centerIdx - Index of the block to center the window on.
     * @param position - Recording-time position the caller needs, usually the view start.
     */
    protected async _slideToBlock (centerIdx: number, position?: number): Promise<boolean> {
        if (!this._useRolling || !this._mutex || !this._dataBlocks.length) {
            return false
        }
        const win = this._windowForCenter(centerIdx)
        if (!win) {
            return false
        }
        const pending = this._pendingSlide
        if (!pending || pending.firstIdx !== win.firstIdx || pending.secondIdx !== win.secondIdx) {
            // Logged only for a slide that starts; a request joining one in progress queues nothing.
            const blocksToLoadCount = this._dataBlocks
                .slice(win.firstIdx, win.secondIdx + 1)
                .filter(b => !b.loaded).length
            Log.info(
                `_slideToBlock(center=${centerIdx}): window=[${win.firstIdx},${win.secondIdx}] ` +
                `range=[${win.rangeStart},${win.rangeEnd}]s blocksToLoad=${blocksToLoadCount}`,
                SCOPE
            )
        }
        if (position === undefined) {
            return await this._startSlide(win).done
        }
        const slide = this._startSlide(win, [position, position + ROLLING_SEED_SECONDS])
        const range = [position, Math.min(position + this._dataUnitDuration, this._totalRecordingLength)]
        await this._awaitSlideInvalidation(slide)
        if (slide.invalidated && !this._isSeededWith(slide, range) && !await this._isRangeCached(range)) {
            return !slide.failures.length
        }
        await this._awaitSlideCoverage(slide, range)
        if (slide.invalidated && await this._isRangeCached(range)) {
            return true
        }
        return await slide.done
    }

    /**
     * Queue the ops that put window `win` in place — an invalidate, one load per missing block and
     * a completion marker — or join the slide already queued for the same window. A slide to any
     * other window supersedes the pending view-stream ops first (newest target wins).
     *
     * Joining is what keeps a block load from restarting: the load reports each part it reads, and
     * every report brings the viewer back to ask for the window being loaded. A joining call's
     * `seed` is not used, since the slide it joins has already chosen where to start.
     * @param win - The window to put in place, as {@link _windowForCenter} gives it.
     * @param seed - Range in recording time to read first if the cache holds nothing of the window.
     */
    protected _startSlide (
        win: { centerIdx: number, firstIdx: number, secondIdx: number, rangeStart: number, rangeEnd: number },
        seed?: number[],
    ) {
        const pending = this._pendingSlide
        if (pending && pending.firstIdx === win.firstIdx && pending.secondIdx === win.secondIdx) {
            return pending
        }
        const dataSeed = seed ? this._recordingRangeToDataRange(seed) : null
        this._opQueue.supersedeStream('view')
        let settle!: (value: boolean) => void
        const done = new Promise<boolean>((resolve) => {
            let settled = false
            settle = (value: boolean) => {
                if (!settled) {
                    settled = true
                    resolve(value)
                }
            }
        })
        const failures: number[] = []
        const slide = {
            firstIdx: win.firstIdx,
            secondIdx: win.secondIdx,
            done,
            failures,
            invalidated: false,
            listeners: new Set<() => void>(),
            seeded: null as number[] | null,
            settled: false,
            superseded: false,
        }
        const notify = () => {
            for (const listener of [...slide.listeners]) {
                listener()
            }
        }
        // A superseding slide means a newer target took over; that is not a failure of the
        // window (the newer op establishes it), so callers get success.
        const settleSuperseded = () => {
            slide.superseded = true
            settle(true)
        }
        const ops = this._buildSlideOps(win, 'view', settleSuperseded, failures, dataSeed ?? undefined)
        // The first op is the invalidate. Once it has run, what the cache reports covered is this
        // window's data, which is what lets a read wait on coverage rather than on the whole slide.
        // The centre block's load runs next and starts at the seed exactly when the cache then
        // holds nothing, since no other op writes the cache in between.
        const invalidate = ops[0]
        ops[0] = {
            ...invalidate,
            run: async (signal) => {
                await invalidate.run(signal)
                slide.seeded = seed && dataSeed && !await this._residentRange() ? seed : null
                slide.invalidated = true
                notify()
            },
        }
        for (const op of ops) {
            this._opQueue.enqueue(op)
        }
        // Completion marker: runs after the last load op and reports the outcome.
        this._opQueue.enqueue({
            kind: 'load',
            stream: 'view',
            settleSuperseded,
            run: async () => {
                settle(!failures.length)
            },
        })
        this._pendingSlide = slide
        void done.finally(() => {
            slide.settled = true
            if (this._pendingSlide === slide) {
                this._pendingSlide = null
            }
            notify()
        })
        return slide
    }

    /**
     * Stop current loading process, but don't reset cached file data.
     * @remarks
     * This method doesn't seem to actually do anything?
     */
    protected _stopLoading () {
        const loadTime = ((Date.now() - this._startTime)/1000).toFixed(2)
        Log.info(`File loading stopped after loading ${this._filePos} bytes in ${loadTime} seconds.`, SCOPE)
    }

    /**
     * Shape signals for a response: the part of `source` falling in `range`, with interruption time in the range
     * filled with zeroes, so sample 0 of each signal is at the range start. Channels are narrowed by `config`.
     * @param source - Signals in data time, with `start` in data time.
     * @param range - Range of the response in recording time.
     * @param config - Optional channel filter.
     */
    protected _viewAnchoredPart (source: SignalCachePart, range: number[], config?: ConfigChannelFilter) {
        // Filter channels, if needed.
        const included = [] as number[]
        // Prioritize include -> only process those channels.
        if (config?.include?.length) {
            for (let i=0; i<source.signals.length; i++) {
                if (config.include.indexOf(i) !== -1) {
                    included.push(i)
                } else {
                    Log.debug(`Not including channel #${i} in requested signals.`, SCOPE)
                }
            }
        } else if (config?.exclude?.length) {
            for (let i=0; i<source.signals.length; i++) {
                if (config.exclude.indexOf(i) === -1) {
                    included.push(i)
                } else {
                    Log.debug(`Excluding channel #${i} from requested signals.`, SCOPE)
                }
            }
        }
        const responseSigs = {
            start: range[0],
            end: range[1],
            signals: [],
        } as SignalCachePart
        // Find amount of interruption time before and within the range.
        const interruptions = this.getInterruptions(range)
        const priorGapsTotal = range[0] > 0 ? this._getInterruptionTimeBetween(0, range[0]) : 0
        const innerGapsTotal = this._getInterruptionTimeBetween(range[0], range[1])
        const rangeStart = range[0] - priorGapsTotal
        const rangeEnd = range[1] - priorGapsTotal - innerGapsTotal
        for (let i=0; i<source.signals.length; i++) {
            if (included.length && included.indexOf(i) === -1) {
                continue
            }
            const signalSr = source.signals[i].samplingRate
            // Datapoints the response spans, interruption time included. A half-open range
            // [start, end) at rate r holds ceil((end - start)*r) datapoints — the one at `end`
            // starts the next range. Rounding instead drops the last datapoint whenever the range
            // does not land on a sample boundary: imperceptible at EEG rates, but a whole second
            // of a 1 Hz trend.
            const rangeSampleCount = Math.ceil((range[1] - range[0])*signalSr)
            const signalForRange = new Float32Array(rangeSampleCount)
            if (rangeStart === rangeEnd) {
                // The whole range is interruption time.
                responseSigs.signals.push({
                    data: signalForRange,
                    samplingRate: signalSr,
                })
                continue
            }
            // Datapoints of actual signal, i.e. the range minus its interruption time.
            const dataSampleCount = Math.min(Math.ceil((rangeEnd - rangeStart)*signalSr), rangeSampleCount)
            const startSignalIndex = Math.round((rangeStart - source.start)*signalSr)
            // Derive the slice end from the datapoint count instead of rounding the end time
            // separately. The two roundings can disagree by a datapoint, and then the slice either
            // overruns the array it is written into (`set` throws) or falls short of it, leaving a
            // zero datapoint at the end of the signal.
            const endSignalIndex = startSignalIndex + dataSampleCount
            signalForRange.set(source.signals[i].data.subarray(startSignalIndex, endSignalIndex))
            for (const intr of interruptions) {
                const startPos = Math.round((intr.start - range[0])*signalSr)
                // The two roundings can together run a datapoint past the response; the shift and the zeroing
                // below both stop at its end.
                const endPos = Math.min(
                    startPos + Math.round(intr.duration*signalSr),
                    startPos + signalForRange.length
                )
                // Move the datapoints from the gap's start upward to its end, dropping those pushed past the end.
                signalForRange.copyWithin(endPos, startPos, startPos + signalForRange.length - endPos)
                // Replace with zeroes.
                signalForRange.fill(0, startPos, endPos)
            }
            responseSigs.signals.push({
                data: signalForRange,
                samplingRate: signalSr,
            })
        }
        return responseSigs
    }

    /**
     * Locate the data block that contains the given recording-time position.
     *
     * `startFrom` arrives in recording time (the UI viewport's gap-inclusive time base), but the
     * block boundaries are in data-time (gap-exclusive) — convert before the scan. On a
     * discontinuous file the two bases diverge by the accumulated interruption time, and scanning
     * with recording time selects a block ahead of the view by exactly that amount, loading the
     * cache window ahead of what the user is looking at.
     *
     * For positions at or past the last block's `endTime` (e.g. the user navigates to the very
     * end of the recording where the position can equal totalDataLength), defaults to the last
     * block instead of falling through to 0 — sliding back to block 0 would be the opposite of
     * what the user requested.
     */
    protected _viewBlockForPosition (startFrom: number): number {
        // On a restricted recording (discontinuous without a complete interruption table) a
        // position beyond the explored span cannot be trusted — the conversion below would
        // silently ignore unseen gaps. Clamp the target to the frontier; loading blocks at the
        // frontier is what pushes it forward.
        const exploredLimit = this._exploredRecordingEnd()
        if (exploredLimit >= 0 && startFrom > exploredLimit) {
            startFrom = exploredLimit
        }
        const convertedStart = this._recordingTimeToCacheTime(
            Math.min(startFrom, this._totalRecordingLength)
        )
        const dataTimeStart = convertedStart === NUMERIC_ERROR_VALUE ? startFrom : convertedStart
        let viewBlock = this._dataBlocks.length - 1
        if (dataTimeStart < this._dataBlocks[0].startTime) {
            viewBlock = 0
        } else {
            for (let i = 0; i < this._dataBlocks.length; i++) {
                if (this._dataBlocks[i].startTime <= dataTimeStart && this._dataBlocks[i].endTime > dataTimeStart) {
                    viewBlock = i
                    break
                }
            }
        }
        return viewBlock
    }

    /**
     * Compute the rolling-window block span and data-time range for a window centred on
     * `centerIdx`. Targets exactly `min(ROLLING_WINDOW_BLOCKS, _maxDataBlocks, totalBlocks)`
     * blocks: at the leading/trailing edge of the recording, "centre" doesn't have a block to
     * its left/right — the window extends the other direction so it keeps the same width, which
     * keeps the mutex's RANGE_START / RANGE_END stable for the initial call and avoids the
     * costly contain/contract paths in {@link BiosignalMutex.setSignalRange}.
     *
     * Returns null when the reader is not in rolling mode or has no block table.
     */
    protected _windowForCenter (centerIdx: number):
        { centerIdx: number, firstIdx: number, secondIdx: number, rangeStart: number, rangeEnd: number } | null
    {
        if (!this._useRolling || !this._dataBlocks.length) {
            return null
        }
        const lastIdx = this._dataBlocks.length - 1
        const targetCount = Math.min(ROLLING_WINDOW_BLOCKS, this._maxDataBlocks, lastIdx + 1)
        let firstIdx = Math.max(0, centerIdx - 1)
        let secondIdx = Math.min(lastIdx, centerIdx + 1)
        while (secondIdx - firstIdx + 1 < targetCount) {
            if (firstIdx > 0) {
                firstIdx -= 1
            } else if (secondIdx < lastIdx) {
                secondIdx += 1
            } else {
                // Recording is shorter than the target count of blocks; use what we have.
                break
            }
        }
        // Shrink (shouldn't happen with the expansion logic above, but stay defensive).
        if (secondIdx - firstIdx + 1 > targetCount) {
            if (centerIdx - firstIdx >= secondIdx - centerIdx) {
                firstIdx = secondIdx - targetCount + 1
            } else {
                secondIdx = firstIdx + targetCount - 1
            }
        }
        const rangeStart = this._dataBlocks[firstIdx].startTime
        // Clamp the end at the recording duration — the last block may be shorter than a full
        // `dataBlockDuration` and the mutex's allocated range starts at `cacheProps.start = 0`.
        const rangeEnd = Math.min(this._dataBlocks[secondIdx].endTime, this._totalDataLength)
        return { centerIdx, firstIdx, secondIdx, rangeStart, rangeEnd }
    }

    async cacheFile (file: File, startFrom: number = 0) {
        // If there is a previous loading task in progress, we need to stop or cancel it first.
        if (this._file) {
            if (file === this._file.data) {
                // Stop loading but keep file data.
                this._stopLoading()
            } else {
                // Cancel loading and start anew.
                this._cancelLoading()
            }
        }
        // Save starting time for debugging.
        this._startTime = Date.now()
        /** The number of data units in the file to be loaded. */
        this._dataUnitCount = Math.floor((file.size - this._dataOffset)/this._dataUnitSize)
        // Signal data is converted to float32, so it may take more space than the file itself.
        const conversionFactor = 4/this._dataEncoding.BYTES_PER_ELEMENT
        if (file.size < this.SETTINGS.app.maxLoadCacheSize/conversionFactor && !startFrom) {
            Log.info(`Starting progressive loading of a file of size ${(file.size/MB_BYTES).toFixed(2)} MiB.`, SCOPE)
            // Cache the entire file.
            this._file = {
                data: file,
                dataLength: this._totalDataLength,
                length: this._totalRecordingLength,
                start: 0,
            }
            try {
                this._filePos = 0
                this._loadNextPart()
            } catch (e: unknown) {
                Log.error(`Encountered an error when loading signal file: ${(e as Error).message}.`, SCOPE, e as Error)
            }
        } else {
            Log.error(
                `Not starting from beginning of file or file size ${file.size} bytes exceeds allowed cache size, `+
                `loading file in parts is not yet implemented.`,
            SCOPE)
        }
    }

    async cacheSignals (startFrom = 0): Promise<boolean> {
        if (!this._fileTypeHeader) {
            Log.error([`Could not cache signals.`, `Study parameters have not been set.`], SCOPE)
            return false
        }
        if (!this.cacheReady) {
            Log.error([`Could not cache signals.`, `Signal cache has not been initialized.`], SCOPE)
            return false
        }
        const unitConversionFactor = 4/this._dataEncoding.BYTES_PER_ELEMENT
        const totalSignalDataSize = this._dataUnitSize*this._dataUnitCount*unitConversionFactor
        // Get an array of parts that are in the process of being cached.
        const cacheTargets = this._cacheProcesses.map(proc => proc.target)
        this._viewAnchor = startFrom
        // If we're at the start of the recording and can cache it entirely, just do that.
        if (this.SETTINGS.app.maxLoadCacheSize >= totalSignalDataSize) {
            Log.debug(`Loading the whole recording to cache.`, SCOPE)
            // A position beyond the explored span may lie past an interruption not yet known, and reading the part at
            // it would place that part's signals at the wrong time. Read from the frontier instead; the sequential
            // fill below is what moves the frontier on.
            const exploredLimit = this._exploredRecordingEnd()
            if (exploredLimit >= 0 && startFrom > exploredLimit) {
                startFrom = exploredLimit
            }
            if (startFrom) {
                // Not starting from the beginning, prioritise the part at the view so it is
                // available before the sequential fill reaches it — but only when no cache process
                // already covers it. This method runs on every cache-progress update and every view
                // change, and the "nothing left to cache" short-circuit below sits *after* this
                // read: without the guard each of those calls re-reads the same bytes, so a single
                // load may re-requeste the view's range dozens of times over.
                const startRecord = this._timeToDataUnitIndex(startFrom)
                const partStart = startRecord*this._dataUnitDuration
                const startPart = {
                    start: partStart,
                    end: partStart + this._dataUnitDuration,
                    signals: [],
                } as SignalCachePart
                if (partsNotCached(startPart, ...cacheTargets).length) {
                    await this._readAndCachePart(startRecord)
                }
            }
            const requestedPart = {
                start: 0,
                end: this._totalDataLength,
                signals: []
            } as SignalCachePart
            // Check what if any parts still need to be cached.
            const partsToCache = partsNotCached(requestedPart, ...cacheTargets)
            // No need to continue if there is nothing left to cache.
            if (!partsToCache.length) {
                Log.debug(`Signal cache already covers the recording, nothing to load.`, SCOPE)
                return true
            }
            // Otherwise, add the parts that still need caching into ongoing processes.
            const newCacheProcs = partsToCache.map(part => {
                return {
                    continue: true,
                    direction: GenericSignalReader.READ_DIRECTION_FORWARD,
                    start: part.start,
                    end: part.start,
                    inFlightRead: null,
                    signals: [],
                    target: part
                } as SignalCacheProcess
            })
            this._cacheProcesses.push(...newCacheProcs)
            // Start loading missing parts consecutively. Yield to the consumer thread for
            // `signalLoadingYieldMs` after every chunk read so listeners of the
            // `'cache-signals'` dispatch fired inside `_readAndCachePart` have a guaranteed
            // gap to process it before the next chunk arrives. Running the read and the
            // throttle in parallel (the previous pattern) doesn't give the consumer real
            // breathing room when the read is faster than the throttle.
            const yieldMs = this.SETTINGS.app.signalLoadingYieldMs ?? 50
            for (const proc of newCacheProcs) {
                let nextPart = Math.floor(proc.start/this._dataUnitDuration)
                // Check that the cache has not been released in the middle of loading data
                // and that we're not at the end of the recording.
                while (this._cache && nextPart >= 0 && nextPart*this._dataUnitDuration < proc.target.end) {
                    if (!proc.continue) {
                        proc.end = nextPart*this._dataUnitDuration
                        break
                    }
                    // Expose the in-flight chunk on the process so `releaseSignalArrays`
                    // can await it before clearing the process list — that drain is what
                    // makes the release "no stale message can land after the ack" race-free.
                    proc.inFlightRead = awaitThenSleep(
                        this._readAndCachePart(nextPart, proc),
                        yieldMs,
                    )
                    const previousPart = nextPart
                    nextPart = await proc.inFlightRead
                    proc.inFlightRead = null
                    proc.end = nextPart*this._dataUnitDuration
                    // This loop only ever reads forward, so a chunk that does not leave the index
                    // beyond the one it started at has made no progress and never will: the next
                    // pass reads the same chunk and lands here again. It happens when a reader's
                    // recording length does not fall on its own data-unit grid, because the index
                    // is derived by converting the cached end time back and that conversion floors
                    // into the unit just read. Left alone it is not a hang — each pass writes the
                    // cache, so the cost lands on readers of that cache instead, as views voided by
                    // a write they raced. Stop, and say which reader to look at.
                    if (nextPart >= 0 && nextPart <= previousPart) {
                        Log.error(
                            `Caching stalled at data unit ${previousPart} of ${this._dataUnitCount}: ` +
                            `reading it left the position at ${nextPart}. The recording length ` +
                            `(${this._totalRecordingLength}) likely does not land on the ` +
                            `${this._dataUnitDuration} s data-unit grid.`,
                            SCOPE
                        )
                        break
                    }
                }
                // Done with this part (covered, cancelled, or the cache was released). Deregister
                // it now that it can no longer claim coverage it is not going to deliver.
                const procIdx = this._cacheProcesses.indexOf(proc)
                if (procIdx !== -1) {
                    this._cacheProcesses.splice(procIdx, 1)
                }
            }
        } else {
            // Rolling cache: the recording does not fit in memory, hold three blocks at a time
            // and slide the window as the view crosses block boundaries. `_slideToBlock` does the
            // heavy lifting (mutex range update + per-block load/evict) and is idempotent — calling
            // it when the cache is already correctly positioned is a no-op via `setSignalRange`'s
            // own short-circuit on identical bounds. So we always defer to it rather than trying
            // to second-guess the cache state here.
            if (!this._dataBlocks.length) {
                Log.error(`Rolling cache requested but no data blocks have been built.`, SCOPE)
                return false
            }
            return await this._slideToBlock(this._viewBlockForPosition(startFrom), startFrom)
        }
        return true
    }

    async destroy () {
        await this.releaseCache()
        this._dataBlocks.length = 0
        this._file = null
        this._url = ''
        super.destroy()
    }

    async getSignals (range: number[], config?: ConfigChannelFilter) {
        if (!this._fileTypeHeader || !this._cache) {
            Log.error("Cannot load signals, signal cache has not been set up yet.", SCOPE)
            return null
        }
        if (this._mutex && !this._isMutexReady) {
            Log.error(`Cannot load signals before signal cache has been initiated.`, SCOPE)
            return null
        }
        if (range[0] === range[1]) {
            Log.error(`Cannot load signals from an empty range ${range[0]} - ${range[1]}.`, SCOPE)
            return null
        }
        if (config?.direct) {
            return await this._readDirect(range, config, true)
        }
        if (this._useRolling && !await this._isRangeCached(range)) {
            // The rolling cache holds one run of signal, which it can only grow at its ends, so a range outside the
            // run is read from the source and served without entering the cache.
            return await this._readDirect(range, config, false)
        }
        // Get current signal cache range.
        const cacheRange = await this._getSignalCacheRange()
        if (cacheRange.start >= cacheRange.end) {
            Log.error(`The signal cache did not return a valid range for stored signals.`, SCOPE)
            return null
        }
        // Make sure we have the requested range of signals.
        const loadedSignals = await this.getSignalUpdatedRange()
        if (loadedSignals.start === NUMERIC_ERROR_VALUE || loadedSignals.end === NUMERIC_ERROR_VALUE) {
            if (!this._cacheProcesses.length) {
                // Nothing initialised and no load running yet: the read raced ahead of the cache
                // load's start on the initial draw/resize. Transient — the caller keeps the current
                // frame and re-requests once a load lands (a genuine load failure is reported by
                // cacheSignals). Debug, not error, matching the "waiting" branch below.
                Log.debug(
                    `Signals for range [${range[0]}, ${range[1]}] not available yet; awaiting a cache load.`,
                    SCOPE
                )
                return null
            }
        }
        if (this._cacheProcesses.length && !this._isRangeLoaded(range)) {
            Log.debug(
                `Requested signals have not been loaded yet, waiting for ${
                    (GenericSignalReader.AWAIT_DATA_TIMEOUT/1000)
                } seconds.`,
                SCOPE
            )
            // Set up a promise to wait for an active data loading process to load the missing data.
            // The entry is held locally as well as in the list, so the cleanup below touches only
            // this call's own waiter however many others come and go while it waits.
            const waiter = {
                range: range,
                resolve: () => {},
                timedOut: false,
                timeout: undefined as unknown,
            }
            const dataUpdatePromise = new Promise<void>((resolve) => {
                waiter.resolve = resolve
                waiter.timeout = setTimeout(() => {
                    waiter.timedOut = true
                    resolve()
                }, GenericSignalReader.AWAIT_DATA_TIMEOUT)
            })
            this._awaitData.push(waiter)
            await dataUpdatePromise
            if (waiter.timedOut) {
                Log.debug(`Timeout reached when waiting for missing signals.`, SCOPE)
            } else {
                clearTimeout(waiter.timeout as number)
            }
            const waiterIdx = this._awaitData.indexOf(waiter)
            if (waiterIdx > -1) {
                this._awaitData.splice(waiterIdx, 1)
            }
        }
        if ('withCachePart' in this._cache) {
            // The samples are copied out of the shared buffer while the read lock is held, which keeps a rearrangement
            // of the buffer from moving the cache until the copy is complete.
            return this._cache.withCachePart(part => this._viewAnchoredPart(part, range, config))
        }
        return this._viewAnchoredPart(await this._cache.asCachePart(), range, config)
    }

    async readFileFromUrl (url?: string) {
        const headers = new Headers()
        if (this._authHeader) {
            headers.set('Authorization', this._authHeader)
        }
        try {
            const response = await resilientFetch(url || this._url, { headers }, {
                category: 'file',
                registry: networkBreakers,
            })
            const blobFile = await response.blob()
            this._file = {
                data: new File([blobFile], "recording"),
                dataLength: this._totalDataLength,
                start: 0,
                length: this._totalRecordingLength,
            }
            return true
        } catch (reason) {
            // resilientFetch threw a terminal NetworkError (or the blob read failed).
            Log.error(`Error loading file from URL '${url || this._url}':`, SCOPE, reason as Error)
            return false
        }
    }

    /**
     * Level 1 of the three-level cache lifecycle, signal-reader flavour.
     * Cancels in-flight caching processes (so async `_readAndCachePart` calls
     * that are awaiting between yields don't resume and write into the
     * about-to-be-rebound mutex), clears the process list, and hands off to
     * the mutex to release its array views while preserving layout.
     *
     * The previous behaviour folded this work into `releaseCache` (Level 2)
     * as a band-aid against the race; promoting it to its own Level keeps the
     * cleanup synchronous and pre-release, and lets callers that intend to
     * reuse the mutex shell (re-activation path) avoid the full Level 2
     * teardown.
     */
    async releaseSignalArrays () {
        // The rolling window's backing buffer is going away: supersede every queued and
        // in-flight window op so nothing touches the released buffer afterwards, and mark all
        // blocks not-resident so a later rebind reloads them instead of trusting flags from the
        // previous tenancy.
        this._opQueue.supersedeAll()
        for (const block of this._dataBlocks) {
            block.loaded = false
        }
        // A view read from the source writes nothing to the cache, but nothing is left to draw it either.
        this._viewDirectRead?.abort()
        this._viewDirectRead = null
        // Signal every running loop to exit at its next iteration.
        for (const proc of this._cacheProcesses) {
            proc.continue = false
        }
        // CRITICAL: drain any in-flight `_readAndCachePart` chunks before
        // proceeding. `proc.continue = false` only stops the loop at its NEXT
        // iteration check — the currently-running chunk will still complete and
        // post its `cache-signals` progress message. If we cleared the process
        // list and let the release ack reach the main thread before that final
        // message did, the receiver-side `signalCacheStatus = [0, 0]` reset on
        // reactivation would have to defend against a stale message arriving
        // late (the Session 2026-05-18 band-aid). Awaiting the in-flight read
        // here guarantees postMessage ordering: every progress message lands on
        // the main thread *before* the release ack, so no defensive reset is
        // needed downstream.
        await Promise.all(this._cacheProcesses.map(p => p.inFlightRead ?? Promise.resolve()))
        this._cacheProcesses.length = 0
        this._loadedParts.length = 0
        // The same guarantee for the rolling-window path, which runs through the op queue and has
        // no cache process to await. `supersedeAll` fires the in-flight op's abort signal and
        // returns immediately; the signal only reaches that op's fetch, so a load already past it
        // and inside `insertSignals` carries on writing. Releasing the views underneath it lands
        // that write on whatever occupies the region next.
        await this._opQueue.whenIdle()
        await super.releaseSignalArrays()
    }

    /**
     * Serialised, view-anchored signal read (the rolling-cache request protocol). Ensures the
     * rolling window covers `range` — sliding if needed — and resolves with the data or an
     * explicit pending/error state; see the SignalRequest type for the full contract.
     *
     * Streams: `'view'` (the default) is the only stream that may move the window, and a newer
     * view-stream call supersedes older pending view ops (newest target wins). Any other stream
     * never slides — it gets a coordinated read of whatever the current window (or, on the
     * full-load path, the cache) yields.
     *
     * A view request whose range the slide will not read first is served by a read from the
     * source (see {@link _startSlide} for where a slide starts), so navigating ahead of the fill
     * draws at once; a newer view request aborts that read.
     *
     * On the full-load (non-rolling) path this delegates to {@link getSignals}, which already
     * waits briefly for in-flight cache processes to cover the range.
     * @param range - Requested range in seconds of recording time, `[start, end)`.
     * @param config - Optional channel filter passed through to the read.
     * @param stream - Consumer stream for supersession scoping (default `'view'`).
     */
    async requestSignals (range: number[], config?: ConfigChannelFilter, stream = 'view'): Promise<SignalRequest> {
        if (!this._fileTypeHeader || !this._cache) {
            return { status: 'error', reason: 'Signal cache has not been set up yet.' }
        }
        if (this._mutex && !this._isMutexReady) {
            return { status: 'error', reason: 'Signal cache has not been initialized yet.' }
        }
        if (!range || range.length !== 2 || range[0] >= range[1]) {
            return { status: 'error', reason: `Requested range [${range?.[0]}, ${range?.[1]}] is empty or invalid.` }
        }
        if (!this._useRolling) {
            const part = await this.getSignals(range, config)
            return part ? { status: 'ready', part } : { status: 'error', reason: 'Reading signals failed.' }
        }
        if (!this._dataBlocks.length) {
            return { status: 'error', reason: 'Rolling cache requested but no data blocks have been built.' }
        }
        if (stream !== 'view') {
            // Non-view consumers never move the window; serve what the current window yields.
            const part = await this._enqueueRead(range, config, stream)
            if (part === 'superseded') {
                return { status: 'superseded' }
            }
            return part ? { status: 'ready', part } : { status: 'error', reason: 'Reading signals failed.' }
        }
        // View stream: this call becomes the newest request — older pending view ops are
        // superseded, and this call abandons itself if it observes a newer generation after
        // any await (two racing view requests must never interleave their ops).
        const gen = ++this._viewRequestGen
        this._viewDirectRead?.abort()
        this._viewDirectRead = null
        const win = this._windowForCenter(this._viewBlockForPosition(range[0]))
        if (!win) {
            return { status: 'error', reason: 'Could not resolve a rolling window for the requested range.' }
        }
        const missing = this._dataBlocks
            .slice(win.firstIdx, win.secondIdx + 1)
            .filter(b => !b.loaded).length
        if (!missing) {
            // Window already resident: a single coordinated read.
            this._opQueue.supersedeStream('view')
            const part = await this._enqueueRead(range, config, 'view')
            if (part === 'superseded' || gen !== this._viewRequestGen) {
                return { status: 'superseded' }
            }
            return part ? { status: 'ready', part } : { status: 'error', reason: 'Reading signals failed.' }
        }
        // Slide needed: start the slide, or join the one already loading this window, and return a
        // pending handle. The handle settles as soon as the range itself is in the cache, not when
        // the whole window is: a block is read in parts, and the view usually needs the first.
        // A slide that does not read the range first may take long to reach it, since it grows the
        // run the cache holds outward block by block; the range is then read from the source for
        // this request alone, and the slide carries on.
        const slide = this._startSlide(win, range)
        const ready = (async (): Promise<SignalRequest> => {
            await this._awaitSlideInvalidation(slide)
            if (gen !== this._viewRequestGen) {
                return { status: 'superseded' }
            }
            if (slide.invalidated && !this._isSeededWith(slide, range) && !await this._isRangeCached(range)) {
                const controller = new AbortController()
                this._viewDirectRead = controller
                const part = await this._readDirect(range, config, false, controller.signal)
                if (this._viewDirectRead === controller) {
                    this._viewDirectRead = null
                }
                if (gen !== this._viewRequestGen) {
                    return { status: 'superseded' }
                }
                if (part) {
                    return { status: 'ready', part }
                }
                // A failed source read leaves the request to the cache, which the slide still fills.
            }
            await this._awaitSlideCoverage(slide, range)
            const cached = slide.invalidated && await this._isRangeCached(range)
            if (gen !== this._viewRequestGen || (slide.superseded && !cached)) {
                // A newer view request carries the work.
                return { status: 'superseded' }
            }
            if (!cached && slide.failures.length) {
                return { status: 'error', reason: `Data block(s) ${slide.failures.join(', ')} failed to load.` }
            }
            try {
                const part = await this.getSignals(range, config)
                if (gen !== this._viewRequestGen) {
                    return { status: 'superseded' }
                }
                return part ? { status: 'ready', part } : { status: 'error', reason: 'Reading signals failed.' }
            } catch (e: unknown) {
                return { status: 'error', reason: (e as Error)?.message ?? 'Reading signals failed.' }
            }
        })()
        return { status: 'pending', ready }
    }

    async setSignalPolarityInverted (inverted: boolean, ...indices: number[]) {
        if (!this._header) {
            Log.error(`Cannot set signal polarity before the recording header has been set up.`, SCOPE)
            return false
        }
        this._header.setSignalPolarityInverted(inverted, ...indices)
        // The cached samples were decoded under the previous setting, so they are dropped rather
        // than negated where they lie. Negating in place would need a second implementation of the
        // correction, and — because setup-declared derivations are materialised into the same
        // cache — a re-materialisation of every derived slot: a `magnitude` derivation is invariant
        // under a sign flip of its inputs, and a `linear` one only flips when every input it reads
        // did. Dropping the cache keeps `_applyPolarityCorrection` the one place the correction
        // happens. The re-read is bounded by the cache window, since a recording large enough for
        // the cost to matter is served through the rolling window.
        await this._cache?.invalidateOutputSignals()
        if (this._useRolling) {
            // Block residency is the rolling window's own record of what is loaded and outlives the
            // invalidation above, so it has to be cleared for the window to fetch the blocks again.
            // The next view request then slides the window and reloads what it covers.
            for (const block of this._dataBlocks) {
                block.loaded = false
            }
        } else {
            // A fully cached recording has nothing that re-reads it: the progressive pass runs once
            // at load, and `requestSignals` serves whatever the cache holds — which, after the
            // invalidation above, is nothing, so every channel reads as flat. Start the pass again
            // rather than awaiting it, since it reports progress the same way the initial load does
            // and the view redraws as the corrected samples land. The pass starts from the view, and what it reports
            // as loaded starts from nothing, like the cache does.
            this._loadedParts.length = 0
            this.cacheSignals(this._viewAnchor).catch(() => {
                Log.error(`Re-caching signals after a polarity change failed.`, SCOPE)
            })
        }
        return true
    }

    setupCache (dataDuration = 0, derivationSlots: BiosignalCacheDerivationSlot[] = []) {
        if (this._fallbackCache) {
            Log.warn(`Tried to re-initialize already initialized signal data cache.`, SCOPE)
        } else {
            this._fallbackCache = new BiosignalCache(dataDuration)
            this._buildDataBlocks()
        }
        this._derivationSlots = derivationSlots
        return this._fallbackCache
    }

    setUpdateCallback (callback: ((update: { [prop: string]: unknown }) => void) | null) {
        this._updateCallback = callback
    }

    async setupMutex (
        buffer: SharedArrayBuffer,
        bufferStart: number,
        derivationSlots: BiosignalCacheDerivationSlot[] = [],
    ): Promise<MutexExportProperties|null> {
        if (this._mutex) {
            Log.warn(`Tried to re-initialize already initialized signal data cache.`, SCOPE)
            return this._mutex.propertiesForCoupling
        }
        if (!this._header) {
            Log.error([`Cannot initialize mutex cache.`, `Study parameters have not been set.`], SCOPE)
            return null
        }
        // Construct a SignalCachePart to initialize the mutex.
        const cacheProps = {
            start: 0,
            end: 0,
            signals: []
        } as SignalCachePart
        for (const sig of this._header.signals) {
            cacheProps.signals.push({
                data: new Float32Array(),
                samplingRate: sig.modality === 'annotation' ? 0 // Don't cache annotation data.
                              : sig.samplingRate
            })
        }
        // Derivation slots append after source signals. Their indices start at
        // `header.signals.length` and stay stable for the lifetime of the cache;
        // downstream code that references them (montage channels, cascade source resolver)
        // uses the same numeric index as a source channel would.
        for (const slot of derivationSlots) {
            cacheProps.signals.push({
                data: new Float32Array(),
                samplingRate: slot.samplingRate,
            })
        }
        this._derivationSlots = derivationSlots
        this._buildDataBlocks()
        this._mutex = new BiosignalMutex()
        // For rolling caches, the mutex buffer holds only the active 3-block window in data-time
        // (gap-exclusive). Initial `RANGE_START`/`RANGE_END` cover `[0, dataLength)` — the first
        // three blocks — and `setSignalRange` slides this window as the view crosses boundaries.
        // `_blockDuration` was computed adaptively in `_buildDataBlocks` from the cache budget
        // and channel sample rates. For non-rolling caches `dataLength` is the full data-time
        // length of the recording.
        const dataLength = this._useRolling
            ? Math.min(this._totalDataLength, this._blockDuration * ROLLING_WINDOW_BLOCKS)
            : this._totalDataLength
        // Await the initialisation: it takes the output write lock and seeds every metadata
        // field, and callers use the returned coupling props (and commission `cacheSignals`)
        // immediately — racing them against a half-initialised mutex produces reads of unseeded
        // fields.
        if (!await this._mutex.initSignalBuffers(cacheProps, dataLength, buffer, bufferStart)) {
            // Initialisation bails out when the buffer seqlock does not come free within its
            // timeout — the memory manager holding it through a rearrange is enough. Reporting
            // readiness anyway hands the service coupling properties for a mutex with no buffers
            // behind them, and every later read serves from it. The shell is discarded as well as
            // the flag left down, so a retry is not short-circuited by the already-initialised
            // guard at the top of this method and handed back the same unusable properties.
            Log.error(`Cannot set up signal cache, mutex buffer initialisation failed.`, SCOPE)
            this._mutex = null
            return null
        }
        // Mutex is fully set up.
        this._isMutexReady = true
        return this._mutex.propertiesForCoupling
    }
}
