/**
 * Default biosignal montage computer.
 * @package    epicurrents/core
 * @copyright  2024 Sampsa Lohi
 * @license    Apache-2.0
 */

import BiosignalCache from './BiosignalCache'
import BiosignalMutex from '#assets/biosignal/service/BiosignalMutex'
import GenericBiosignalSetup from '#assets/biosignal/components/GenericBiosignalSetup'
import {
    concatTypedNumberArrays,
    filterSignal,
    getChannelFilters,
    getFilterPadding,
    mapMontageChannels,
    shouldDisplayChannel,
    shouldFilterSignal,
} from '#util/signal'
import { NUMERIC_ERROR_VALUE } from '#util/constants'
import SharedWorkerCache from '#assets/biosignal/service/SharedWorkerCache'
import { GenericSignalReader } from '#assets/reader'
import type {
    BiosignalFilters,
    BiosignalSetup,
    DerivedChannelProperties,
    MontageChannel,
    SetupChannel,
    SignalDataCache,
    SignalInterruption,
    SignalPart,
} from '#types/biosignal'
import type {
    CommonBiosignalSettings,
    ConfigChannelFilter,
    ConfigMapChannels,
} from '#types/config'
import type { SignalDataReader } from '#types/reader'
import type { SignalCachePart } from '#types/service'

import { Log } from 'scoped-event-log'
import { IOMutex, type MutexExportProperties } from 'asymmetric-io-mutex'

const SCOPE = "MontageProcessor"

/**
 * The input samples a derivation reads. `signals[i]` holds input signal `i` from window sample `offsets[i]` on, so
 * window sample `n` of the signal is `signals[i][n - offsets[i]]`, and `lengths[i]` is the signal's length in the
 * window, where reads are clamped.
 */
type DerivationInput = {
    /**
     * Index of each signal's first sample of the window's data, counted like `lengths`. Reads before it, filter
     * padding included, repeat that sample as they repeat the first at the window start. Absent means 0 for all.
     */
    firsts?: number[]
    lengths: number[]
    offsets: number[]
    signals: Float32Array[]
}

export default class MontageProcessor extends GenericSignalReader implements SignalDataReader {
    /**
     * Most samples, summed over the input signals, that a shared-memory read copies into the scratch buffer the
     * processor keeps: 128 MB of floats, which holds a 30 second view of 500 channels at 2048 Hz. A read needing more
     * copies each signal into a buffer of its own that is released with the read, so the kept one never holds more
     * than this and no single allocation spans the whole read.
     */
    static INPUT_SCRATCH_MAX_SAMPLES = 1 << 25

    protected _channels = [] as MontageChannel[]
    protected _filters = {
        highpass: 0,
        lowpass: 0,
        notch: 0,
    } as BiosignalFilters
    /**
     * The buffer a shared-memory read copies its input samples into before deriving from them, each input signal
     * taking a stretch of it. It grows to the largest read so far, up to
     * {@link MontageProcessor.INPUT_SCRATCH_MAX_SAMPLES}, and is reused by every later read, so reads leave no garbage
     * behind; {@link releaseScratch} drops it. A read copies and derives without yielding, which is what lets every
     * read share it.
     */
    protected _inputScratch = new Float32Array(0)
    /**
     * Outbound message sender. In a real worker this is the global `postMessage`, which routes
     * straight to the parent thread. When the processor is constructed inside a worker substitute
     * (main thread), the substitute injects its own `returnMessage` callback so per-epoch updates
     * and cache-status messages reach the service the same way as commission replies.
     */
    protected _postMessage: (message: any) => void
    protected _settings: CommonBiosignalSettings
    protected _setup = null as BiosignalSetup | null

    constructor (
        settings: CommonBiosignalSettings,
        postMessageFn?: (message: any) => void
    ) {
        super(Float32Array)
        this._settings = settings
        // Set some parent class properties to avoid errors.
        this._dataUnitDuration = 1
        // Default: forward to the worker's global `postMessage` (the worker scope provides one).
        // In a main-thread substitute the global is `window.postMessage`, which has a different
        // signature, so callers MUST inject a callback in that case.
        this._postMessage = postMessageFn ?? ((msg) => {
            if (typeof postMessage === 'function') {
                ;(postMessage as (m: any) => void)(msg)
            }
        })
    }

    get channels () {
        return this._channels
    }
    set channels (value: MontageChannel[]) {
        this._channels = value
    }

    get filters () {
        return this._filters
    }

    get settings () {
        return this._settings
    }
    set settings (value: CommonBiosignalSettings) {
        this._settings = value
    }

    /**
     * Index of the input signal a channel's samples are counted from: its first active signal.
     * @param chan - The montage channel.
     */
    protected _activeIndex (chan: MontageChannel) {
        return Array.isArray(chan.active)
            ? Array.isArray(chan.active[0])
                ? chan.active[0][0]
                : chan.active[0]
            : chan.active
    }

    /**
     * Copy the input samples a derivation of the part will read into the scratch buffer. Only the samples within the
     * filter-padded part of each displayed channel are copied, for its active and reference signals; nothing else is
     * read. Synchronous, so the window epoch can bracket the copy alone and the derivation then runs on the copy
     * however long it takes.
     * @param start - Part start in seconds of recording time (included).
     * @param end - Part end in seconds of recording time (excluded).
     * @param inputRangeStart - Input window range start (in data units) read with the same entry epoch as `signals`.
     * @param inputRangeEnd - Input window range end (in data units) read with the same entry epoch as `signals`.
     * @param signals - Per-signal live window views read with the same entry epoch.
     * @param config - Additional configuration (optional).
     * @param firsts - Index of each signal's first sample of the window's data, read with the same entry epoch.
     */
    protected _copyInput (
        start: number,
        end: number,
        inputRangeStart: number,
        inputRangeEnd: number,
        signals: Float32Array[],
        config?: ConfigChannelFilter,
        firsts?: number[],
    ): DerivationInput {
        const lengths = signals.map(sig => sig.length)
        const offsets = new Array<number>(signals.length).fill(0)
        const copies = new Array<Float32Array>(signals.length).fill(new Float32Array())
        const span = this._partSpan(start, end, inputRangeStart, inputRangeEnd)
        if (!span) {
            return { firsts, lengths, offsets, signals: copies }
        }
        const spanStarts = new Array<number>(signals.length).fill(Infinity)
        const spanEnds = new Array<number>(signals.length).fill(0)
        for (const chan of this._requestedChannels(config)) {
            if (!shouldDisplayChannel(chan, false, this._settings)) {
                continue
            }
            const activeLen = lengths[this._activeIndex(chan)] || 0
            if (!activeLen) {
                continue
            }
            const { filterStart, filterEnd } = getFilterPadding(
                [span[0] - inputRangeStart, span[1] - inputRangeStart],
                activeLen,
                chan,
                this._settings,
                this._filters
            )
            // The derivation reads within the padded part and clamps each read to the active signal's samples, so the
            // first and last of them stand in for any padding past the window edges or before the window's data.
            const first = Math.min(firsts?.[this._activeIndex(chan)] ?? 0, activeLen - 1)
            const readStart = Math.min(Math.max(filterStart, first), activeLen - 1)
            const readEnd = Math.max(Math.min(filterEnd, activeLen), readStart + 1)
            const inputs = [
                ...(Array.isArray(chan.active) ? chan.active : [chan.active]),
                ...chan.reference,
            ].map(sig => (Array.isArray(sig) ? sig[0] : sig))
            for (const i of inputs) {
                // A missing signal is named by an index outside the window, and the derivation reads nothing for it.
                if (!(i >= 0 && i < signals.length)) {
                    continue
                }
                spanStarts[i] = Math.min(spanStarts[i], readStart, lengths[i])
                spanEnds[i] = Math.max(spanEnds[i], Math.min(readEnd, lengths[i]))
            }
        }
        let total = 0
        for (let i=0; i<signals.length; i++) {
            total += Math.max(spanEnds[i] - spanStarts[i], 0)
        }
        const kept = total <= MontageProcessor.INPUT_SCRATCH_MAX_SAMPLES
        if (kept && this._inputScratch.length < total) {
            this._inputScratch = new Float32Array(total)
        }
        let position = 0
        for (let i=0; i<signals.length; i++) {
            const size = spanEnds[i] - spanStarts[i]
            if (!(size > 0)) {
                continue
            }
            offsets[i] = spanStarts[i]
            if (!kept) {
                copies[i] = signals[i].slice(spanStarts[i], spanEnds[i])
                continue
            }
            this._inputScratch.set(signals[i].subarray(spanStarts[i], spanEnds[i]), position)
            copies[i] = this._inputScratch.subarray(position, position + size)
            position += size
        }
        return { firsts, lengths, offsets, signals: copies }
    }

    /**
     * Derive montage signals for the given part from input samples that cannot change under it: copies the caller
     * validated against the window epoch, or a cache no other thread writes. Synchronous, because the copies live in
     * the shared scratch buffer and another read may refill it as soon as this one yields.
     * @param start - Part start in seconds of recording time (included).
     * @param end - Part end in seconds of recording time (excluded).
     * @param inputRangeStart - Input window range start (in data units) the input was read with.
     * @param inputRangeEnd - Input window range end (in data units) the input was read with.
     * @param input - The input samples, positioned in the window by their offsets.
     * @param config - Additional configuration (optional).
     * @returns The derived part, or a view-anchored empty part when the range is outside the window.
     */
    protected _derivePartFromInput (
        start: number,
        end: number,
        inputRangeStart: number,
        inputRangeEnd: number,
        input: DerivationInput,
        config?: ConfigChannelFilter,
    ): SignalCachePart {
        const span = this._partSpan(start, end, inputRangeStart, inputRangeEnd)
        if (!span) {
            return this._emptyPartFor(start, end)
        }
        const [cacheStart, cacheEnd] = span
        const { firsts: FIRSTS, lengths: LENGTHS, offsets: OFFSETS, signals: SIGNALS } = input
        const relStart = cacheStart - inputRangeStart
        const relEnd = cacheEnd - inputRangeStart
        /** This holds the derived signals. */
        const derived = {
            start: cacheStart,
            end: cacheEnd,
            signals: [] as SignalPart[],
        } as SignalCachePart
        // Only calculate averages once. Keyed by source-sample index and scoped to the reference
        // set the entries were computed from, so it can be shared across channels: keying it by a
        // channel's own output position instead made two averaged channels share entries standing
        // for different samples whenever their padding, rate or interruption adjustment differed.
        const avgMap = [] as number[]
        let avgMapRefs = ''
        const channels = this._requestedChannels(config)
        const padding = this._settings.filterPaddingSeconds || 0
        // Check for possible interruptions in this range.
        const filterRangeStart = Math.max(cacheStart - padding, 0)
        const filterRangeEnd = Math.min(cacheEnd + padding, this._totalDataLength)
        const interruptions = this.getInterruptions([filterRangeStart, filterRangeEnd], true)
        channel_loop:
        for (let i=0; i<channels.length; i++) {
            const chan = channels[i]
            const sigProps = {
                // @ts-ignore Prepare for TypeScript 5.7+.
                data: new Float32Array() as Float32Array<ArrayBufferLike>,
                samplingRate: chan.samplingRate
            }
            // Remove missing and inactive channels.
            if (!shouldDisplayChannel(chan, false, this._settings)) {
                derived.signals.push(sigProps)
                continue
            }
            // Check if whole range is just interruption time.
            for (const intr of interruptions) {
                const intrStartRecTime = this._cacheTimeToRecordingTime(intr.start)
                if (intrStartRecTime <= start && intrStartRecTime + intr.duration >= end) {
                    derived.signals.push(sigProps)
                    continue channel_loop
                }
            }
            // The same resolution `shouldFilterSignal` decides by, so the filters applied are the ones that made it
            // decide to filter: a recording default reaches a channel only for the types configured to take it.
            const { highpass, lowpass, notch } = getChannelFilters(chan, this._filters, this._settings)
            const activeLen = LENGTHS[this._activeIndex(chan)] || 0
            const firstSample = Math.max(0, Math.min(FIRSTS?.[this._activeIndex(chan)] ?? 0, activeLen - 1))
            // Get filter padding for the channel ignoring possible interruptions.
            const {
                filterLen,
                filterStart, filterEnd,
                //paddingStart, paddingEnd,
                rangeStart, rangeEnd,
                //signalStart, signalEnd,
            } = getFilterPadding(
                [relStart, relEnd],
                activeLen,
                chan,
                this._settings,
                this._filters
            )
            const filterRange = filterEnd - filterStart
            let dataStart = filterStart
            let dataEnd = filterEnd
            // Calculate signal indices (relative to the retrieved data part) for interruptions.
            const intrIndices = [] as number[][]
            for (const intr of interruptions) {
                // `intr.start` is absolute cache time, but `filterStart` is an index into the
                // window, derived from `relStart = cacheStart - inputRangeStart`. The interruption
                // has to be moved into the same window-relative space before the two are combined,
                // or every gap is displaced by the window offset once the rolling cache has slid
                // away from the start of the recording.
                const intrStart = Math.round((intr.start - inputRangeStart)*chan.samplingRate) - filterStart
                const intrLen = Math.round(intr.duration*chan.samplingRate)
                if (intrStart >= filterRange) {
                    break
                } else if (intrStart + intrLen <= 0) {
                    continue
                }
                // Apply a maximum of filter padding length of interruption.
                const startPos = Math.max(intrStart, 0)
                const endPos = Math.min(intrStart + intrLen, filterRange)
                if (filterLen) {
                    // Adjust data (=padding) starting and ending positions, if the interruption is withing filter
                    // padding range.
                    if (startPos >= 0 && startPos < filterLen) {
                        dataStart += Math.min(endPos, filterLen) - startPos
                    } else if (this._cacheTimeToRecordingTime(intr.start) < start) {
                        // If an interruption crosses or is adjacent to the requested range start, we cannot determine
                        // its position by cache coordinates; we need to compare the actual interruption and range
                        // start times. Both sides are in recording time here: `start` is a recording-time bound,
                        // while `intr.start` comes from the cache and has to be converted to match it.
                        const intrStartRecTime = this._cacheTimeToRecordingTime(intr.start)
                        const relStart = Math.max(intrStartRecTime - start, -padding)
                        const maxDur = Math.min(intr.duration, padding)
                        if (relStart <= 0 && maxDur >= -relStart) {
                            dataStart += Math.round(-relStart*chan.samplingRate)
                        }
                    } else if (startPos >= rangeEnd - filterStart && startPos < filterRange) {
                        dataEnd -= Math.min(endPos, filterRange) - startPos
                    }
                }
                intrIndices.push([startPos, endPos])
            }
            // Need to calculate signal relative to reference(s), one datapoint at a time.
            // Check that active signal and all reference signals have the same length.
            const refs = [] as DerivedChannelProperties
            for (const ref of chan.reference) {
                const refLen = LENGTHS[Array.isArray(ref) ? ref[0] : ref] || 0
                if (activeLen === refLen) {
                    refs.push(ref)
                }
            }
            const refsKey = refs.map(ref => Array.isArray(ref) ? `${ref[0]}:${ref[1]}` : `${ref}`).join(',')
            const refWeightSum = refs.reduce((sum: number, ref) => sum + (Array.isArray(ref) ? ref[1] : 1), 0)
            if (refsKey !== avgMapRefs) {
                avgMap.length = 0
                avgMapRefs = refsKey
            }
            // Set up a signal array with length of the actual data.
            const data = new Float32Array(dataEnd - dataStart).fill(0)
            let j = 0
            for (let n=dataStart; n<dataEnd; n++) {
                let refAvg = 0
                // Nothing to read from an empty channel.
                if (!activeLen) {
                    j++
                    continue
                }
                // Clamp reads to the signal edges so out-of-range filter padding repeats the edge value (a constant
                // DC) instead of zero. A high-pass on a zero-padded, DC-offset signal — e.g. accelerometry sitting on
                // its ~1 g gravity baseline — would otherwise ring down from the offset across the first seconds.
                // The first sample of the window's data is an edge too, since the buffer before it holds no data of
                // this window.
                const sn = n < firstSample ? firstSample : (n >= activeLen ? activeLen - 1 : n)
                // Check if the average for this particular datapoint has already been calculated.
                if (chan.averaged && avgMap[sn] !== undefined) {
                    refAvg = avgMap[sn]
                } else if (refs.length) {
                    // The reference is the weighted mean of its signals, so a single reference electrode is taken
                    // as it is whatever its weight, and weights only set the electrodes' shares of an average.
                    for (const ref of refs) {
                        refAvg += Array.isArray(ref)
                                  ? SIGNALS[ref[0]][sn - OFFSETS[ref[0]]]*ref[1]
                                  : SIGNALS[ref][sn - OFFSETS[ref]]
                    }
                    refAvg = refWeightSum ? refAvg/refWeightSum : 0
                    if (refs.length > 1) {
                        avgMap[sn] = refAvg
                    }
                }
                let actAvg = Array.isArray(chan.active) ? 0 : SIGNALS[chan.active][sn - OFFSETS[chan.active]]
                if (Array.isArray(chan.active)) {
                    // Calculate the average of all active signals.
                    for (const act of chan.active) {
                        const actWeight = Array.isArray(act) ? act[1] : 1
                        const actIndex = Array.isArray(act) ? act[0] : act
                        actAvg += SIGNALS[actIndex][sn - OFFSETS[actIndex]]*actWeight
                    }
                    actAvg /= chan.active.length
                }
                data[j] = actAvg - refAvg
                j++
            }
            if (!config?.skipFilters && shouldFilterSignal(chan, this._filters, this._settings)) {
                // Add possible interruptions.
                // @ts-ignore Prepare for TypeScript 5.7+.
                const continuous = data as Float32Array<ArrayBufferLike>
                // Zero-filled gaps are spliced into the gap-free signal so the filter sees the
                // interruptions the recording actually has, and so the indices in `intrIndices`
                // address the same samples on the way back out below.
                //
                // Each part is taken from the source exactly once. Accumulating the parts across
                // iterations and re-concatenating the whole list per interruption duplicates every
                // earlier part, and slicing the growing array at indices derived from the original
                // one reads from the wrong offset once the first gap has shifted everything after it.
                const sigParts = [] as Float32Array[]
                let readPos = 0
                let writePos = 0
                for (const intr of intrIndices) {
                    const leadLength = intr[0] - writePos
                    if (leadLength > 0) {
                        sigParts.push(continuous.slice(readPos, readPos + leadLength))
                        readPos += leadLength
                        writePos += leadLength
                    }
                    sigParts.push(new Float32Array(intr[1] - intr[0]))
                    writePos = intr[1]
                }
                sigParts.push(continuous.slice(readPos))
                const interrupted = concatTypedNumberArrays(...sigParts)
                sigProps.data = filterSignal(
                    interrupted,
                    chan.samplingRate,
                    highpass,
                    lowpass,
                    notch,
                )
                // Remove the interruption parts in reverse order.
                for (const intr of intrIndices.reverse()) {
                    sigProps.data = concatTypedNumberArrays(
                        sigProps.data.slice(0, intr[0]),
                        sigProps.data.slice(intr[1])
                    )
                }
                // Remove the part of signal data that was used for filtering.
                const trimStart = rangeStart - dataStart
                const trimEnd = rangeEnd - rangeStart + trimStart
                sigProps.data = sigProps.data.slice(trimStart, trimEnd)
            } else {
                // No filtering: still trim off the filter-padding samples so the caller gets
                // only the requested range. `data` was sized for the padded extent.
                const trimStart = rangeStart - dataStart
                const trimEnd = rangeEnd - rangeStart + trimStart
                sigProps.data = (trimStart > 0 || trimEnd < data.length)
                    ? data.slice(trimStart, trimEnd)
                    : data
            }
            derived.signals.push(sigProps)
        }
        return derived
    }

    /**
     * View-anchored empty part: the montage's honest answer when the requested range is not
     * (consistently) readable — outside the resident window, or the input snapshot could not be
     * validated. Channel count and sampling rates match a real part so consumers can render a
     * loading state without special-casing.
     */
    protected _emptyPartFor (start: number, end: number): SignalCachePart {
        return {
            start: start,
            end: end,
            signals: this._channels.map(chan => ({
                data: new Float32Array(),
                samplingRate: chan?.samplingRate || 0,
            })),
        }
    }

    /**
     * The part clamped to the input window, as `[start, end]` in cache time, or `null` when no part of it is resident.
     * @param start - Part start in seconds of recording time (included).
     * @param end - Part end in seconds of recording time (excluded).
     * @param inputRangeStart - Input window range start (in data units).
     * @param inputRangeEnd - Input window range end (in data units).
     */
    protected _partSpan (start: number, end: number, inputRangeStart: number, inputRangeEnd: number) {
        const cacheStart = Math.max(
            0,
            inputRangeStart,
            this._recordingTimeToCacheTime(start)
        )
        const cacheEnd = Math.min(
            this._recordingTimeToCacheTime(
                Math.min(end, this._totalRecordingLength)
            ),
            inputRangeEnd
        )
        // When the requested view lies outside the currently cached window, the two clamps above
        // cross over: `cacheStart` is pulled UP to `inputRangeStart` while `cacheEnd` is pulled
        // DOWN to the view's converted end (which is below `inputRangeStart`), so cacheStart >
        // cacheEnd. Feeding that inverted range to `getInterruptions` logs a hard error and the
        // whole part fails, so it reads as nothing resident — the cache window has moved off the
        // view and the correct data is simply not there yet. This is normal transiently during a
        // slide; a persistent occurrence means the window is mis-centred (see the rolling-window
        // sizing invariant in GenericSignalReader).
        if (cacheEnd <= cacheStart) {
            return null
        }
        return [cacheStart, cacheEnd] as [number, number]
    }

    /**
     * Whether a part reads samples outside the run of signal the reader has written into the window, for a channel the
     * request reads: it starts before the run starts, or ends after the run ends short of the end of the recording.
     * Derived there, a part would repeat the run's edge sample over the samples the run does not hold. The part is
     * first clamped to the window, as {@link _partSpan} clamps it, so only data missing inside the window counts.
     * @param start - Part start in seconds of recording time.
     * @param end - Part end in seconds of recording time.
     * @param inputRangeStart - Input window range start (in data units).
     * @param inputRangeEnd - Input window range end (in data units).
     * @param signals - The window-anchored input signals, each ending where its run ends.
     * @param firsts - Index of each input signal's first sample of the window's data; none means the window start.
     * @param config - Additional configuration (optional).
     */
    protected _readsOutsideData (
        start: number,
        end: number,
        inputRangeStart: number,
        inputRangeEnd: number,
        signals: Float32Array[],
        firsts: number[] | undefined,
        config?: ConfigChannelFilter,
    ) {
        const clamp = (time: number) => Math.max(0, Math.min(time, this._totalRecordingLength))
        const convertedStart = this._recordingTimeToCacheTime(clamp(start))
        const convertedEnd = this._recordingTimeToCacheTime(clamp(end))
        if (convertedStart === NUMERIC_ERROR_VALUE || convertedEnd === NUMERIC_ERROR_VALUE) {
            return false
        }
        const relStart = Math.max(convertedStart, inputRangeStart, 0) - inputRangeStart
        const relEnd = Math.min(convertedEnd, inputRangeEnd) - inputRangeStart
        for (const chan of this._requestedChannels(config)) {
            if (!chan || !chan.samplingRate || !shouldDisplayChannel(chan, false, this._settings)) {
                continue
            }
            const index = this._activeIndex(chan)
            const first = firsts?.[index] ?? 0
            const length = signals[index]?.length ?? 0
            // Half a sample of slack: the part bounds and the run bounds are rounded to samples separately.
            if (relStart*chan.samplingRate < first - 0.5) {
                return true
            }
            const runEnd = inputRangeStart + length/chan.samplingRate
            const runEndsShort = runEnd < this._totalDataLength - 1/chan.samplingRate
            if (relEnd*chan.samplingRate > length + 0.5 && runEndsShort) {
                return true
            }
        }
        return false
    }

    /**
     * The montage channels a request asks for, in request order. An include list names the whole result; without one,
     * an exclude list removes channels from the montage's.
     * @param config - Additional configuration (optional).
     */
    protected _requestedChannels (config?: ConfigChannelFilter) {
        if (config?.include?.length) {
            return config.include.map(c => this._channels[c])
        }
        if (config?.exclude?.length) {
            return this._channels.filter((_chan, i) => config.exclude!.indexOf(i) === -1)
        }
        return this._channels
    }

    /**
     * Get montage signals for the given part.
     * @param start - Part start (in seconds, included).
     * @param end - Part end (in seconds, excluded).
     * @param cachePart - Should the caculated signals be cached (default true).
     * @param config - Additional configuration (optional).
     * @returns False if an error occurred and depending on the value of parameter `cachePart`:
     *          - If true, returns true if caching was successful.
     *          - If false, calculated signals as SignalCachePart.
     */
    async calculateSignalsForPart (
        start: number,
        end: number,
        cachePart = true,
        config?: ConfigChannelFilter
    ) {
        // Check that cache is ready.
        if (!this._cache) {
            Log.error("Cannot return signal part, signal cache has not been set up yet.", SCOPE)
            return false
        }
        let derived: SignalCachePart | null = null
        const mutex = this._mutex instanceof BiosignalMutex ? this._mutex : null
        if (mutex) {
            // Optimistic, lock-free read (seqlock): read the epoch, copy the samples the part needs
            // out of the live views, re-read the epoch. The reader mutates window metadata and
            // samples only between paired epoch bumps, so an unchanged even epoch proves the copy
            // came from a stable window; on a mismatch the copy is discarded — never derived or
            // drawn — and the next view change or covering cache update retries. Only the copy is
            // bracketed, not the derivation: the reader writes the cache every few tens of
            // milliseconds while it fills, and a derivation over many channels takes longer than
            // that, so one bracketing the derivation would lose to a write every time and nothing
            // would draw until the fill ended. Deliberately NO lock is taken: the RW lock is
            // reader-preference, and holding the input read lock across a read starves the
            // reader's write lock during block loads (surfacing as `Maximum retries of locking
            // operation reached` aborts mid-slide when reads arrive back to back).
            // The buffer seqlock brackets the copy the same way: it is odd while the memory manager
            // rearranges the buffer and differs after it has, and the views read here are the ones from before.
            const layoutAtEntry = mutex.seqlockValue(IOMutex.MUTEX_SCOPE.INPUT)
            const epochAtEntry = mutex.windowEpochSync(IOMutex.MUTEX_SCOPE.INPUT)
            const inputRangeStart = mutex.inputRangeStartSync()
            const inputRangeEnd = mutex.inputRangeEndSync()
            const signals = mutex.inputSignalsSync()
            const firsts = mutex.inputSignalUpdatedStartsSync() ?? undefined
            if (
                epochAtEntry === null || epochAtEntry % 2 !== 0 || IOMutex.isSeqlockHeld(layoutAtEntry) ||
                inputRangeStart === null || inputRangeEnd === null || !signals ||
                this._readsOutsideData(start, end, inputRangeStart, inputRangeEnd, signals, firsts, config)
            ) {
                // A part reaching outside the window's data would be derived from samples the run does not hold.
                derived = this._emptyPartFor(start, end)
            } else {
                const input = this._copyInput(start, end, inputRangeStart, inputRangeEnd, signals, config, firsts)
                const stable = mutex.windowEpochSync(IOMutex.MUTEX_SCOPE.INPUT) === epochAtEntry
                               && mutex.seqlockValue(IOMutex.MUTEX_SCOPE.INPUT) === layoutAtEntry
                derived = stable
                          ? this._derivePartFromInput(start, end, inputRangeStart, inputRangeEnd, input, config)
                          : this._emptyPartFor(start, end)
            }
        } else {
            // Main-thread cache fallback: single-threaded access, no locking or epoch discipline
            // needed — the async getters cannot race anything.
            const inputRangeStart = await this._cache.inputRangeStart
            const inputRangeEnd = await this._cache.inputRangeEnd
            if (inputRangeStart === null || inputRangeEnd === null) {
                Log.error("Cannot return signal part, requested raw signals have not been loaded yet.", SCOPE)
                return false
            }
            const signals = await this._cache.inputSignals
            const input = {
                lengths: signals.map(sig => sig.length),
                offsets: signals.map(() => 0),
                signals,
            }
            derived = this._derivePartFromInput(start, end, inputRangeStart, inputRangeEnd, input, config)
        }
        if (cachePart) {
            // Finally, assign the signals to out montage mutex.
            await this._cache.insertSignals(derived)
            const updated = await this.getSignalUpdatedRange()
            this._postMessage({
                action: 'cache-signals',
                range: [updated.start, updated.end]
            })
            return true
        } else {
            return derived
        }
    }

    async destroy () {
        this._channels.length = 0
        this.releaseScratch()
        this._interruptions.clear()
        this._mutex = null
        this._setup = null
        await super.destroy()
    }

    /**
     * Get signals for the given part.
     * @param range - Range in seconds as [start (included), end (excluded)].
     * @param config - Optional configuration.
     * @returns SignalCachePart or null, if an error occurred.
     */
    async getSignals (range: number[], config?: ConfigChannelFilter) {
        if (!this._channels) {
            Log.error("Cannot load signals, channels have not been set up yet.", SCOPE)
            return null
        }
        if (!this._cache) {
            Log.error("Cannot load signals, signal cache has not been set up yet.", SCOPE)
            return null
        }
        let requestedSigs: SignalCachePart | null = null
        // If pre-caching is enabled, check whether the requested range is already in the cache.
        const updated = !config?.input && this._settings.precacheMontages && await this.getSignalUpdatedRange()
        if (config?.input) {
            // Raw signals read from the source for this request, since the cache does not hold the range.
            const input = config.input
            requestedSigs = this._derivePartFromInput(
                range[0],
                range[1],
                input.start,
                input.end,
                {
                    lengths: input.signals.map(sig => sig.data.length),
                    offsets: input.signals.map(() => 0),
                    signals: input.signals.map(sig => sig.data),
                },
                config
            )
        } else if (
            !updated || updated.start === NUMERIC_ERROR_VALUE ||  updated.start > range[0] || updated.end < range[1]
        ) {
            // Retrieve missing signals (result channels will be filtered according to include/exclude).
            requestedSigs = (await this.calculateSignalsForPart(range[0], range[1], false, config)) as SignalCachePart
            if (!requestedSigs) {
                Log.error(`Could not cache requested signal range ${range[0]} - ${range[1]}.`, SCOPE)
                return null
            }
        } else {
            // Use cached signals — only reached when precacheMontages is enabled.
            const cacheStart = await this._cache.outputRangeStart
            const cacheEnd = await this._cache.outputRangeEnd
            if (cacheStart === null || cacheEnd === null) {
                Log.error(`Loading signals for range [${range[0]}, ${range[1]}] failed.`, SCOPE)
                return null
            }
            requestedSigs = (await this._cache.asCachePart()) as SignalCachePart
            // Filter channels, if needed.
            if (config?.include?.length || config?.exclude?.length) {
                const filtered = [] as typeof requestedSigs.signals
                // Prioritize include -> only process those channels.
                if (config?.include?.length) {
                    for (const c of config.include) {
                        filtered.push(requestedSigs.signals[c])
                    }
                } else if (config?.exclude?.length) {
                    for (let i=0; i<this._channels.length; i++) {
                        if (config.exclude.indexOf(i) === -1) {
                            filtered.push(requestedSigs.signals[i])
                        }
                    }
                }
                requestedSigs.signals = filtered
            }
        }
        // Find amount of interruption time before and within the range.
        const interruptions = this.getInterruptions(range)
        if (!interruptions.length) {
            return requestedSigs
        }
        const priorGapsTotal = range[0] > 0 ? this._getInterruptionTimeBetween(0, range[0]) : 0
        const intrTotal = this._getInterruptionTimeBetween(0, range[1])
        const rangeStart = range[0] - priorGapsTotal
        const rangeEnd = range[1] - intrTotal
        //const responseSigs = [] as SignalCachePart['signals']
        for (let i=0; i<requestedSigs.signals.length; i++) {
            const signalForRange = new Float32Array(
                                            Math.round((range[1] - range[0])*requestedSigs.signals[i].samplingRate)
                                        ).fill(0.0)
            if (rangeStart === rangeEnd) {
                // The whole range is interruption time.
                requestedSigs.signals[i].data = signalForRange
                continue
            }
            const startSignalIndex = Math.round((rangeStart - requestedSigs.start)*requestedSigs?.signals[i].samplingRate)
            const endSignalIndex = Math.round((rangeEnd - requestedSigs.start)*requestedSigs.signals[i].samplingRate)
            signalForRange.set(requestedSigs.signals[i].data.slice(startSignalIndex, endSignalIndex))
            for (const intr of interruptions) {
                const startPos = Math.round((intr.start - range[0])*requestedSigs.signals[i].samplingRate)
                const endPos = Math.min(
                    startPos + Math.round(intr.duration*requestedSigs.signals[i].samplingRate),
                    startPos + signalForRange.length
                )
                // Move the existing array members upward.
                const remainder = signalForRange.slice(
                    startPos,
                    startPos + signalForRange.length - endPos
                )
                if (endPos < signalForRange.length) {
                    signalForRange.set(remainder, endPos)
                }
                // Replace with zeroes.
                signalForRange.set(
                    new Float32Array(endPos - startPos).fill(0.0),
                    startPos
                )
            }
            requestedSigs.signals[i].data = signalForRange
        }
        return requestedSigs
    }

    /**
     * Remove all channels from this montage.
     *
    const resetChannels = () => {
        this._channels = []
    }
    */
    /**
     * Invalidate the cached output signals for all channels. Public entry point for batch-update
     * paths (e.g. the worker `set-filters` handler) that want to flip the cache to "stale" once
     * after a sequence of filter writes rather than per filter write.
     */
    async invalidateOutputCache (): Promise<void> {
        await this._cache?.invalidateOutputSignals()
    }

    /**
     * Map the derived channels in this montage to the signal channels of the given setup.
     * @param config - Either string code of a default config or a config object.
     */
    mapChannels (config: ConfigMapChannels) {
        // Check that we have a valid setup.
        if (!this._setup) {
            Log.error(`Cannot map channels for montage; missing an electrode setup!`, SCOPE)
            return
        }
        // Reset channels for the new mapping.
        const channelConfig = Object.assign({}, this._settings, config)
        this._channels = mapMontageChannels(this._setup, channelConfig)
    }

    /**
     * Drop the buffer that reads copy their input into. The next read allocates one again, so this is for a montage
     * that will not be read for a while.
     */
    releaseScratch () {
        this._inputScratch = new Float32Array(0)
    }

    async releaseSignalArrays () {
        this.releaseScratch()
        await super.releaseSignalArrays()
    }

    /**
     * Set high-pass filter value for given channel. Pass undefined to unset individual filter value.
     * @param target - Channel index or type (applies too all channels of the given type).
     * @param value - Frequency value or undefined.
     * @param skipInvalidate - Skip the per-call output-cache invalidation. Used by the bulk
     *                        `set-filters` handler to batch one invalidation at the end instead
     *                        of firing one per filter type × channel, which would dispatch up to
     *                        `(channels + 1) * 3` concurrent `invalidateOutputSignals` calls all
     *                        contending for the OUTPUT write lock — manifesting as `Maximum
     *                        retries of locking operation reached` errors.
     */
    setHighpassFilter (value: number, target?: string | number, skipInvalidate = false) {
        if (typeof target === 'number') {
            this._channels[target].highpassFilter = value
        } else {
            this._filters.highpass = value
        }
        if (!skipInvalidate) {
            this._cache?.invalidateOutputSignals()
        }
    }

    /**
     * Set low-pass filter value for given channel. Pass undefined to unset individual filter value.
     * @param target - Channel index or type (applies too all channels of the given type).
     * @param value - Frequency value or undefined.
     * @param skipInvalidate - See {@link setHighpassFilter}.
     */
    setLowpassFilter (value: number, target?: string | number, skipInvalidate = false) {
        if (typeof target === 'number') {
            this._channels[target].lowpassFilter = value
        } else {
            this._filters.lowpass = value
        }
        if (!skipInvalidate) {
            this._cache?.invalidateOutputSignals()
        }
    }

    /**
     * Set notch filter value for given channel. Pass undefined to unset individual filter value.
     * @param target - Channel index or type (applies too all channels of the given type).
     * @param value - Frequency value or undefined.
     * @param skipInvalidate - See {@link setHighpassFilter}.
     */
    setNotchFilter (value: number, target?: string | number, skipInvalidate = false) {
        if (typeof target === 'number') {
            this._channels[target].notchFilter = value
        } else {
            this._filters.notch = value
        }
        if (!skipInvalidate) {
            this._cache?.invalidateOutputSignals()
        }
    }

    /**
     * Set up a simple signal cache as the data source for this montage.
     * @param cache - The data cache to use.
     * @param dataDuration - Duration of actual signal data in seconds.
     * @param recordingDuration - Total duration of the recording (including interruptions) in seconds.
     * @param interruptions - Possible interruptions in the recording.
     */
    setupCacheWithInput (
        cache: SignalDataCache,
        dataDuration: number,
        recordingDuration: number,
        interruptions = [] as SignalInterruption[]
    ) {
        if (this._cache) {
            Log.error(`Montage cache is already set up.`, SCOPE)
            return false
        }
        Log.debug(`Setting up basic cache.`, SCOPE)
        this._totalDataLength = dataDuration
        // Some calculations require data unit count, consider each second as a data unit in montages.
        this._dataUnitCount = dataDuration
        this._totalRecordingLength = recordingDuration
        if (recordingDuration > dataDuration) {
            this._discontinuous = true
        } else {
            this._discontinuous =  false
        }
        for (const intr of interruptions) {
            this._interruptions.set(intr.start, intr.duration)
        }
        this._fallbackCache = new BiosignalCache(dataDuration, cache)
        Log.debug(`Basic cache setup complete.`, SCOPE)
        return true
    }

    /**
     * Set up montage channels.
     * @param montage - Montage name.
     * @param config - Montage configuration.
     * @param setupChannels - Channel configuration of the montage setup.
     */
    setupChannels (montage: string, config: ConfigMapChannels, setupChannels: SetupChannel[]) {
        this._setup = new GenericBiosignalSetup(montage) as BiosignalSetup
        this._setup.channels = setupChannels
        this.mapChannels(config)
    }

    /**
     * Set up input mutex as the source for signal data loading. This will format the shared array buffer for storing
     * the signal data and can only be done once.
     * @param input - Properties of the input data mutex.
     * @param bufferStart - Starting index of the montage mutex array in the buffer.
     * @param dataDuration - Duration of actual signal data in seconds.
     * @param recordingDuration - Total duration of the recording (including interruptions) in seconds.
     * @param interruptions - Possible interruptions in the recording.
     */
    async setupMutexWithInput (
        input: MutexExportProperties,
        bufferStart: number,
        dataDuration: number,
        recordingDuration: number,
        interruptions = [] as SignalInterruption[]
    ) {
        if (!input.buffer) {
            return null
        }
        Log.debug(`Setting up mutex cache with input mutex.`, SCOPE)
        // Construct a SignalCachePart to initialize the mutex.
        const cacheProps = {
            start: 0,
            end: 0,
            signals: []
        } as SignalCachePart
        for (const chan of this._channels) {
            const samplingRate =  chan?.samplingRate || 0
            cacheProps.signals.push({
                data: new Float32Array(),
                samplingRate: samplingRate
            })
        }
        this._totalDataLength = dataDuration
        this._dataUnitCount = dataDuration
        this._totalRecordingLength = recordingDuration
        if (recordingDuration > dataDuration) {
            this._discontinuous = true
        } else {
            this._discontinuous =  false
        }
        for (const intr of interruptions) {
            this._interruptions.set(intr.start, intr.duration)
        }
        // Use input mutex properties as read buffers.
        // When precacheMontages is disabled the mutex runs in input-only mode: no output data
        // fields are registered (inputOnly=true keeps _outputData null) so all output-side
        // operations short-circuit at the !_outputData guard without touching the SAB.
        const inputOnly = !this._settings.precacheMontages
        this._mutex = new BiosignalMutex({ coupledProps: input, inputOnly })
        if (!inputOnly) {
            const initialised = await this._mutex.initSignalBuffers(
                cacheProps,
                dataDuration,
                input.buffer,
                bufferStart
            )
            if (!initialised) {
                // The output buffers are absent, so reporting readiness would have every later
                // derivation write into views that were never bound. Discard the shell too, so a
                // retry is not refused by the already-initialised guard.
                Log.error(`Cannot set up montage cache, mutex buffer initialisation failed.`, SCOPE)
                this._mutex = null
                return null
            }
        }
        this._isMutexReady = true
        Log.debug(`Mutex cache setup complete.`, SCOPE)
        return this._mutex.propertiesForCoupling
    }

    async setupSharedWorkerWithInput (
        input: MessagePort,
        dataDuration: number,
        recordingDuration: number,
        interruptions = [] as SignalInterruption[]
    ) {
        Log.debug(`Setting up shared worker cache.`, SCOPE)
        // Construct a SignalCachePart to initialize the mutex.
        const cacheProps = {
            start: 0,
            end: 0,
            signals: []
        } as SignalCachePart
        for (const chan of this._channels) {
            const samplingRate =  chan?.samplingRate || 0
            cacheProps.signals.push({
                data: new Float32Array(),
                samplingRate: samplingRate
            })
        }
        this._totalDataLength = dataDuration
        this._dataUnitCount = dataDuration
        this._totalRecordingLength = recordingDuration
        if (recordingDuration > dataDuration) {
            this._discontinuous = true
        } else {
            this._discontinuous =  false
        }
        for (const intr of interruptions) {
            this._interruptions.set(intr.start, intr.duration)
        }
        this._fallbackCache = new SharedWorkerCache(input, postMessage)
        Log.debug(`Shared worker cache setup complete.`, SCOPE)
        return true
    }
}
