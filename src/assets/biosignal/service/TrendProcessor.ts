/**
 * Trend processor — in-worker computation engine for biosignal trends.
 *
 * Follows the composition pattern: `_inputCache` and `_outputMutex` are properties,
 * not parent classes, so the same class works with SharedArrayBuffer (SAB) or a
 * plain `BiosignalCache` fallback without any structural difference.
 *
 * @package    epicurrents/core
 * @copyright  2026 Sampsa Lohi
 * @license    Apache-2.0
 */

import { computeAmplitudeIntegratedEpoch, resolveTrendEpochStep, trendEpochRange } from '#util/signal'
import { butterHighpass, FFT, SOSFilter } from '#util/dsp'
import { Log } from 'scoped-event-log'
import BiosignalMutex from './BiosignalMutex'
import type {
    BiosignalTrendEpoch,
    BiosignalTrendEpochQuality,
    BiosignalTrendFunction,
    BiosignalTrendProperties,
    CommonBiosignalSettings,
    SignalCacheMutex,
    SignalDataCache,
    SignalInterruptionMap,
    SignalPart,
} from '#types'
import { IOMutex, type BufferRangeMove, type MutexExportProperties } from 'asymmetric-io-mutex'

const SCOPE = 'TrendProcessor'

/** Volts → microvolts. EDF signals are decoded to V; aEEG math is defined in µV. */
const V_TO_UV = 1e6

/**
 * Shortest run of signal, in seconds, a frequency-domain epoch overlapping an interruption is computed from. The
 * spectrogram's bins are 1 Hz wide, and a shorter run cannot resolve them.
 */
const MIN_PARTIAL_EPOCH_SEC = 1
/** Yield to the event loop every this many epochs so the UI stays responsive. */
const YIELD_EVERY = 5
/**
 * Returned for an epoch whose signal cannot be read yet: not committed to the cache, or the reader was writing the
 * window while it was read. Unlike a gap epoch, which has no signal to compute, this one is computed later, so the
 * computation stops at it instead of passing over it.
 */
const EPOCH_UNAVAILABLE = Symbol('epoch-unavailable')

/**
 * FFT resources of one frequency-domain trend (spectrogram, ratio, pdbsi), created once in `setupTrend` and reused
 * across its epochs.
 */
type TrendFftResources = {
    /** Spectrogram output bin count, one per Hz up to `maxFreqHz`. Unused by ratio and pdbsi. */
    bins: number
    /** Reused channel-slice scratch for pdbsi, sized to one epoch at `inputSr`. */
    epochBuf: Float32Array
    fft: FFT
    /** Reused FFT output buffer of interleaved real and imaginary parts. */
    fftOut: Float64Array
    /** Input sampling rate the FFT is sized for. */
    inputSr: number
    /** Reused zero-padded FFT input buffer, sized to `fft.size`. */
    padded: Float32Array
    /** 0.5 Hz zero-phase highpass applied before the FFT to remove reference-electrode drift. */
    preFilter: SOSFilter
    /**
     * Hann window over the first `windowLength` samples and zero beyond, sized to `fft.size`. The window has to span
     * the samples of the epoch and not the padded buffer: an epoch that ends where the window is still open is cut
     * off at a step, and the step leaks into every bin.
     */
    window: Float64Array
    /** Number of samples `window` currently spans. */
    windowLength: number
}

export default class TrendProcessor {
    /** Names of trends whose computation has been cancelled between epochs. */
    protected _cancelledTrends = new Set<string>()
    /**
     * Pre-allocated CAR scratch buffers, one per trend that uses `averageReference`.
     * Sized for a full epoch at setup time; reused across every epoch to avoid
     * per-epoch Float32Array allocations.  The last (partial) epoch writes into a
     * subarray so unused tail bytes are never read.
     */
    protected _carBuffers = new Map<string, Float32Array>()
    /**
     * Per-trend FFT resources for frequency-domain trends (spectrogram, ratio, pdbsi).
     * Created once in `setupTrend` and reused across all epochs to avoid repeated
     * twiddle-factor allocation. Every type reads the raw FFT bins by frequency, using
     * `Hz → bin = round(Hz × fftSize / fs)`.
     */
    protected _fftCache = new Map<string, TrendFftResources>()
    /**
     * Input side: the EDF reader's output SAB viewed as a read-only input, or a plain
     * `BiosignalCache` when SharedArrayBuffer is not available.
     */
    protected _inputCache: SignalCacheMutex | SignalDataCache | null = null
    /** Per-channel sampling rates read from the SAB header at setup time.
     *  Used to convert committed sample counts to seconds so _combineChannels
     *  gets a correct cacheDuration during progressive caching. */
    protected _inputChannelSamplingRates: number[] = []
    protected _interruptions: SignalInterruptionMap = new Map()
    /**
     * Output side: the trend's own SAB region where computed epoch values are stored.
     * `null` in no-SAB environments — epochs are forwarded via `_postMessage` only.
     */
    protected _outputMutex: BiosignalMutex | null = null
    /**
     * Outbound message sender — `postMessage` in a real worker, injected callback in
     * `TrendWorkerSubstitute` so per-epoch updates reach the service the same way.
     */
    protected _postMessage: (message: unknown) => void
    protected _settings: CommonBiosignalSettings
    /**
     * Per-channel modality strings (e.g. `'eeg'`, `'ekg'`, `'annotation'`), passed at
     * setup time. Used by `_averageReferenceInto` to restrict CAR to like-modality
     * channels — a single non-EEG channel can have voltages thousands of times larger
     * than EEG and would otherwise dominate the average. Empty array means the caller
     * did not provide modalities, in which case CAR falls back to averaging every
     * non-empty channel (legacy behaviour).
     */
    protected _signalModalities: string[] = []
    protected _totalDataLength = 0
    protected _totalRecordingLength = 0
    /** Registered trends, keyed by name. */
    protected _trends = new Map<string, BiosignalTrendProperties>()
    /**
     * Monotonically increasing session counter per trend name. Each call to
     * `computeTrend` increments the session for that name. The running loop
     * checks its own session on every yield; if a newer computation has started,
     * the old loop exits immediately — closing the race between the cancel message
     * arriving and the old loop checking `_cancelledTrends`.
     */
    protected _trendSessions = new Map<string, number>()

    constructor (
        settings: CommonBiosignalSettings,
        postMessageFn?: (message: unknown) => void
    ) {
        this._settings = settings
        this._postMessage = postMessageFn ?? ((msg) => {
            if (typeof postMessage === 'function') {
                ;(postMessage as (m: unknown) => void)(msg)
            }
        })
    }

    set settings (value: CommonBiosignalSettings) {
        this._settings = value
    }

    /**
     * Compute the Common Average Reference for the given time window and write the
     * result into `out`.  Returns a subarray view of `out` sized to the actual
     * number of samples written (may be shorter than `out` for the last epoch),
     * or `null` if no signal data was available.
     *
     * Writing directly into the caller-supplied buffer avoids a Float32Array
     * allocation on every epoch.
     */
    protected _averageReferenceInto (
        allSignals: Float32Array[],
        cacheStart: number,
        cacheEnd: number,
        dataStart: number,
        dataEnd: number,
        out: Float32Array
    ): Float32Array | null {
        const cacheDuration = cacheEnd - cacheStart
        if (cacheDuration <= 0 || !allSignals.length) {
            return null
        }
        // Restrict CAR to EEG-modality channels when modality metadata was provided.
        // A single non-EEG channel (EKG, photic, status) can have voltages thousands of
        // times larger than EEG and would otherwise dominate the mean — turning derived
        // signals into essentially −CAR for every electrode and collapsing per-channel
        // spectral asymmetry to nothing.
        const hasModalityInfo = this._signalModalities.length === allSignals.length
        const contributes = (index: number) => (
            (!hasModalityInfo || this._signalModalities[index] === 'eeg') && allSignals[index].length > 0
        )
        // The rate is taken from the first channel that actually contributes rather than from
        // channel zero, which is empty whenever the recording leads with an annotation or status
        // channel — and an empty channel there yields a rate of zero and no average at all.
        let sr = 0
        for (let ci = 0; ci < allSignals.length; ci++) {
            if (contributes(ci)) {
                sr = allSignals[ci].length / cacheDuration
                break
            }
        }
        if (!sr) {
            return null
        }
        const startSample = Math.round((dataStart - cacheStart) * sr)
        const length = Math.min(
            Math.round((dataEnd - dataStart) * sr),
            out.length
        )
        if (length <= 0) {
            return null
        }
        const view = out.subarray(0, length)
        view.fill(0)
        let channelCount = 0
        for (let ci = 0; ci < allSignals.length; ci++) {
            if (!contributes(ci)) {
                continue
            }
            const sig = allSignals[ci]
            // Summing a channel of a different rate sample-for-sample averages values that drift
            // progressively further apart in time — by the end of an epoch, seconds apart. Such a
            // channel is left out rather than silently misaligned; resampling it is out of scope
            // for an average reference.
            const channelSr = sig.length / cacheDuration
            if (Math.abs(channelSr - sr) > 1e-6) {
                Log.warn(
                    `Channel ${ci} is sampled at ${channelSr} Hz where the average reference is ` +
                    `computed at ${sr} Hz; excluding it from the average.`,
                    SCOPE
                )
                continue
            }
            const s0 = Math.max(0, startSample)
            const s1 = Math.min(sig.length, startSample + length)
            if (s0 >= sig.length || s1 <= 0) {
                continue
            }
            const offset = s0 - startSample
            for (let i = 0, n = s1 - s0; i < n; i++) {
                view[offset + i] += sig[s0 + i]
            }
            channelCount++
        }
        if (!channelCount) {
            return null
        }
        for (let i = 0; i < length; i++) {
            view[i] /= channelCount
        }
        return view
    }

    /**
     * Extract and combine a set of channels from the full input-signal arrays,
     * sliced to the requested time window.
     */
    protected _combineChannels (
        allSignals: Float32Array[],
        cacheStartSeconds: number,
        cacheEndSeconds: number,
        channelIndices: number[],
        fn: BiosignalTrendFunction = 'average',
        startTime: number,
        endTime: number
    ): Float32Array | null {
        const parts: SignalPart[] = []
        const cacheDuration = cacheEndSeconds - cacheStartSeconds
        for (const idx of channelIndices) {
            const sig = allSignals[idx]
            if (!sig?.length || cacheDuration <= 0) {
                continue
            }
            // sr = committed samples / committed duration. With the corrected cacheEnd
            // (committed end, not allocated end) this now equals the true channel sr.
            const sr = sig.length / cacheDuration
            const startSample = Math.round((startTime - cacheStartSeconds) * sr)
            const endSample = Math.round((endTime - cacheStartSeconds) * sr)
            if (startSample >= sig.length || endSample <= 0) {
                continue
            }
            parts.push({
                data: sig.subarray(
                    Math.max(0, startSample),
                    Math.min(sig.length, endSample)
                ),
                samplingRate: sr,
            })
        }
        return this._combineSignalParts(parts, fn)
    }

    protected _combineSignalParts (
        parts: SignalPart[],
        fn: BiosignalTrendFunction = 'average'
    ): Float32Array | null {
        if (!parts.length) {
            return null
        }
        const length = parts[0].data.length
        if (parts.length === 1) {
            return new Float32Array(parts[0].data)
        }
        const result = new Float32Array(length)
        for (let i = 0; i < length; i++) {
            let value = parts[0].data[i] || 0
            for (let j = 1; j < parts.length; j++) {
                const sample = parts[j].data[i] || 0
                if (fn === 'difference') {
                    value -= sample
                } else {
                    value += sample
                }
            }
            if (fn === 'average') {
                value /= parts.length
            }
            result[i] = value
        }
        return result
    }

    /**
     * Compute a single epoch with its qualifications: null when the epoch has no values, as a gap epoch has none, and
     * {@link EPOCH_UNAVAILABLE} when its signal cannot be read yet.
     * @param name - Name of the trend registered with `setupTrend`.
     * @param epochIndex - Absolute index of the epoch within the trend.
     */
    protected async _computeEpoch (
        name: string,
        epochIndex: number,
    ): Promise<BiosignalTrendEpoch | null | typeof EPOCH_UNAVAILABLE> {
        const quality: BiosignalTrendEpochQuality = {}
        const signal = await this._computeTrendEpochValues(name, epochIndex, quality)
        if (signal === null || signal === EPOCH_UNAVAILABLE) {
            return signal
        }
        return { epochIndex, quality, signal, totalEpochs: 0 }
    }

    /**
     * Compute one pdBSI epoch:
     *   pdBSI = mean over pairs of |P_R − P_L| / (P_R + P_L)
     * where P is total power in the configured band for one electrode of the pair.
     *
     * Each pair entry in `derivation.pairs` is `[leftIndex, rightIndex]` into the raw
     * input-signal arrays. Optional Common Average Reference is applied to every channel
     * uniformly before the FFT.
     */
    protected async _computePdbsiEpoch (
        name: string,
        trendProps: BiosignalTrendProperties,
        allSignals: Float32Array[],
        cacheStart: number,
        cacheEnd: number,
        dataStart: number,
        dataEnd: number,
    ): Promise<number[] | null> {
        const fftRes = this._fftCache.get(name)
        if (!fftRes) {
            Log.warn(`Trend '${name}': FFT not initialised for pdbsi.`, SCOPE)
            return null
        }
        const pairs = trendProps.derivation.pairs
        if (!pairs?.length) {
            return null
        }
        const cacheDuration = cacheEnd - cacheStart
        if (cacheDuration <= 0) {
            return null
        }
        const band = trendProps.band ?? [1, 4]
        const inputSr = fftRes.inputSr
        // Use the configured channel-0 sampling rate when available — `allSignals[0]` may
        // be an annotation channel with length 0, in which case `length / cacheDuration`
        // would be 0 even though every actual signal channel has data.
        const sr = this._inputChannelSamplingRates[0]
            || (allSignals[0]?.length ? allSignals[0].length / cacheDuration : 0)
        if (!sr) {
            return null
        }
        const startSample = Math.round((dataStart - cacheStart) * sr)
        const sliceLen = Math.round((dataEnd - dataStart) * sr)
        if (sliceLen <= 0) {
            return null
        }
        // Optional CAR: compute once across all input channels for this epoch, reused
        // across every electrode in every pair.
        let carSlice: Float32Array | null = null
        if (trendProps.derivation.averageReference) {
            let buf = this._carBuffers.get(name)
            if (!buf || buf.length < sliceLen) {
                buf = new Float32Array(Math.max(sliceLen, Math.round(trendProps.epochLength * inputSr)))
                this._carBuffers.set(name, buf)
            }
            carSlice = this._averageReferenceInto(
                allSignals, cacheStart, cacheEnd, dataStart, dataEnd, buf
            )
        }
        let total = 0
        let nPairs = 0
        for (const [leftIdx, rightIdx] of pairs) {
            const pL = this._pdbsiBandPower(allSignals, leftIdx, startSample, sliceLen, carSlice, fftRes, band)
            const pR = this._pdbsiBandPower(allSignals, rightIdx, startSample, sliceLen, carSlice, fftRes, band)
            if (pL === null || pR === null) {
                continue
            }
            const denom = pR + pL
            if (denom <= 0) {
                continue
            }
            total += Math.abs(pR - pL) / denom
            nPairs++
        }
        if (!nPairs) {
            return null
        }
        return [total / nPairs]
    }

    /**
     * Compute a single epoch and return its result array, or null on failure.
     * For `'amplitude'` trends: returns `[min, max]` in semi-log-compressed µV.
     *
     * `quality` is filled in as the epoch is computed; the caller reads it back to qualify the
     * values. Passed in rather than returned so that the per-type result paths below stay a plain
     * value, and so a new qualification can be recorded from wherever it becomes known without
     * changing any of them.
     */
    protected async _computeTrendEpochValues (
        name: string,
        epochIndex: number,
        quality: BiosignalTrendEpochQuality,
    ): Promise<number[] | null | typeof EPOCH_UNAVAILABLE> {
        if (!this._inputCache) {
            Log.error(`Cannot compute trend '${name}' epoch ${epochIndex}: no input cache.`, SCOPE)
            return null
        }
        const trendProps = this._trends.get(name)
        if (!trendProps) {
            return null
        }
        const epochLength = trendProps.epochLength
        // Epochs start a step apart and each covers a full epoch length, so with a step shorter than the
        // epoch they overlap. Neighbouring epochs then read the same signal, which is the point.
        const step = resolveTrendEpochStep(epochLength, trendProps.epochStep)
        const startTime = Math.max(0, epochIndex * step)
        const endTime = Math.min(startTime + epochLength, this._totalRecordingLength)
        if (endTime - startTime <= 0) {
            return null
        }
        // The part of the epoch read: all of it, or for an epoch overlapping an interruption the longest run of
        // signal it holds. A gap epoch returns null, so the epoch is not posted and its signal positions stay empty;
        // a positional sentinel such as [NaN, NaN] would be spliced at the wrong offset for a type whose epochs are
        // not two values long. An amplitude epoch overlapping a gap is always one, since the aEEG band-pass is
        // unreliable on part of an epoch. A frequency-domain epoch is computed from its longest run, the spectrum of
        // a run being what the rest of the epoch would have shown, and its coverage says how much of the epoch that
        // was. A run spanning the gap is never read, as the jump across it would spread over every frequency.
        let readStart = startTime
        let readEnd = endTime
        if (this._interruptions.size > 0 && this._epochOverlapsGap(startTime, endTime)) {
            if (trendProps.derivation.type === 'amplitude') {
                return null
            }
            const run = this._longestSignalRun(startTime, endTime)
            if (!run || run[1] - run[0] < Math.min(MIN_PARTIAL_EPOCH_SEC, endTime - startTime)) {
                return null
            }
            [readStart, readEnd] = run
        }
        // Convert recording-time epoch boundaries to data time (gap-exclusive) before
        // indexing into the SAB. Without this, epochs after any gap would sample the
        // wrong region of the SAB (which stores signal in gap-exclusive data time).
        const dataStart = this._interruptions.size > 0
            ? readStart - this._getInterruptionTimeBefore(readStart)
            : readStart
        const dataEnd = this._interruptions.size > 0
            ? readEnd - this._getInterruptionTimeBefore(readEnd)
            : readEnd
        // Read signal arrays. Mutex (SAB) path: read via input views.
        // Plain-cache (no-SAB) path: read from the cache's own output.
        let allSignals: Float32Array[]
        let cacheStart: number
        let cacheEnd: number
        /** Window epoch at read time on the SAB path; null on the plain-cache path. */
        let epochAtEntry: number | null = null
        /** Seqlock of the buffer at read time on the SAB path; null where there is none. */
        let layoutAtEntry: number | null = null
        const mutexCache = this._inputCache instanceof BiosignalMutex ? this._inputCache : null
        if (mutexCache) {
            // Optimistic, lock-free read (mirrors the montage processor): read the window epoch,
            // consume the live views, and re-check the epoch after the last consumer below. No
            // lock is taken — holding the reader-preference read lock across a derivation would
            // starve the reader's block-load writes.
            // The buffer seqlock brackets the read as well: it is odd while the memory manager rearranges the buffer
            // and differs after it has, and the views consumed below are the ones from before.
            layoutAtEntry = mutexCache.seqlockValue(IOMutex.MUTEX_SCOPE.INPUT)
            epochAtEntry = mutexCache.windowEpochSync(IOMutex.MUTEX_SCOPE.INPUT)
            const rangeStart = mutexCache.inputRangeStartSync()
            const signals = mutexCache.inputSignalsSync()
            if (
                epochAtEntry === null || epochAtEntry % 2 !== 0 || IOMutex.isSeqlockHeld(layoutAtEntry) ||
                rangeStart === null || !signals
            ) {
                // Window metadata is mid-mutation (or not bound yet), or the buffer is being rearranged; the
                // epoch is computed once it settles.
                return EPOCH_UNAVAILABLE
            }
            allSignals = signals
            cacheStart = rangeStart
            // inputRangeEnd returns the ALLOCATED total (constant = totalDataDuration).
            // During progressive caching allSignals[i] is only the committed subarray,
            // so sr = sig.length / totalDataDuration would be far too low. Derive the
            // actual committed end from the committed sample count and the true channel sr.
            const sr0 = this._inputChannelSamplingRates[0]
            cacheEnd = (sr0 && allSignals[0]?.length)
                ? cacheStart + allSignals[0].length / sr0
                : (mutexCache.inputRangeEndSync() ?? this._totalDataLength)
        } else {
            const part  = (this._inputCache as SignalDataCache).asCachePart()
            allSignals  = part.signals.map(s => s.data)
            cacheStart  = (this._inputCache as SignalDataCache).outputRangeStart
            cacheEnd    = (this._inputCache as SignalDataCache).outputRangeEnd
        }
        if (!allSignals.length) {
            Log.warn(`Trend '${name}' epoch ${epochIndex}: no input signals available.`, SCOPE)
            return null
        }
        // The status the caller extends by can run ahead of the samples committed to this side's views. An epoch
        // reaching past them would be computed from a clipped slice and never revisited, so it waits for them.
        const sampleTime = this._inputChannelSamplingRates[0] ? 1/this._inputChannelSamplingRates[0] : 0
        if (dataEnd > cacheEnd + sampleTime && cacheEnd < this._totalDataLength - sampleTime) {
            return EPOCH_UNAVAILABLE
        }
        // Likewise an epoch starting before the samples the window holds: before the window, or before the run of
        // signal the reader has written into it, where the buffer holds no data of this window. Read there, the epoch
        // would be computed from nothing or from stale samples and posted as though it were valid.
        if (dataStart < cacheStart + this._firstSampleTime(mutexCache) - sampleTime) {
            return EPOCH_UNAVAILABLE
        }
        if (trendProps.derivation.type === 'pdbsi') {
            const result = await this._computePdbsiEpoch(
                name, trendProps, allSignals, cacheStart, cacheEnd, dataStart, dataEnd
            )
            if (mutexCache && this._inputMovedSince(mutexCache, epochAtEntry, layoutAtEntry)) {
                // The reader mutated the window mid-derivation, or the buffer was rearranged; discard rather
                // than post values computed from torn samples.
                return EPOCH_UNAVAILABLE
            }
            return result
        }
        // Derive source and reference signals using data-time positions.
        const sourceSignal = this._combineChannels(
            allSignals, cacheStart, cacheEnd,
            trendProps.derivation.sourceChannels,
            trendProps.derivation.sourceFunction,
            dataStart, dataEnd
        )
        if (!sourceSignal) {
            return null
        }
        let referenceSignal: Float32Array | null = null
        if (trendProps.derivation.averageReference) {
            // Common Average Reference: mean of all available input channels.
            // Averages out electrode-specific noise so a single bad reference
            // electrode doesn't contaminate all derivations.
            let buf = this._carBuffers.get(name)
            if (!buf) {
                // Cache path: SR wasn't known at setupTrend time — allocate now
                // from the first epoch's actual sample count.
                buf = new Float32Array(sourceSignal.length)
                this._carBuffers.set(name, buf)
            }
            referenceSignal = this._averageReferenceInto(
                allSignals, cacheStart, cacheEnd, dataStart, dataEnd, buf
            )
        } else if (trendProps.derivation.referenceChannels.length) {
            referenceSignal = this._combineChannels(
                allSignals, cacheStart, cacheEnd,
                trendProps.derivation.referenceChannels,
                trendProps.derivation.referenceFunction,
                dataStart, dataEnd
            )
        }
        // The last consumer of the live signal views is above — validate the optimistic read
        // before trusting anything derived from them. A mismatch means the reader mutated the
        // window mid-derivation, or the buffer was rearranged under the views; discard and compute
        // the epoch again once the window settles.
        if (mutexCache && this._inputMovedSince(mutexCache, epochAtEntry, layoutAtEntry)) {
            return EPOCH_UNAVAILABLE
        }
        // Taken from the input channel rather than inferred from the slice length. `_combineChannels`
        // clamps its read to the samples actually present, so a partially cached epoch at the
        // caching frontier, or the final epoch clamped at the end of the recording, yields a short
        // slice — and dividing that by the full epoch length gives a proportionally low rate. That
        // rate is the design frequency for the aEEG band-pass below, so the epoch would be filtered
        // in the wrong band and its result posted as though it were valid.
        const sourceChannel = trendProps.derivation.sourceChannels[0]
        const samplingRate = this._inputChannelSamplingRates[sourceChannel]
                             ?? this._inputChannelSamplingRates[0]
                             ?? sourceSignal.length/epochLength
        // How much of the epoch's span the slice actually covered. `_combineChannels` clamps its
        // read to the samples present, so an epoch at the caching frontier or one clipped by the
        // end of the recording is computed from less data than it spans.
        const expectedSamples = Math.round((endTime - startTime)*samplingRate)
        quality.coverage = expectedSamples > 0
                           ? Math.min(1, sourceSignal.length/expectedSamples)
                           : 0
        // EDF signals are in volts; aEEG math is defined in µV.
        const derived = new Float32Array(sourceSignal.length)
        for (let i = 0; i < derived.length; i++) {
            derived[i] = (sourceSignal[i] - (referenceSignal?.[i] ?? 0)) * V_TO_UV
        }
        if (trendProps.derivation.type === 'amplitude') {
            const opts = this._settings.trends?.amplitude
            const [min, max] = computeAmplitudeIntegratedEpoch(derived, samplingRate, {
                bandHighpass: opts?.bandHighpass ?? 2,
                bandLowpass: opts?.bandLowpass ?? 15,
                envelopeMethod: opts?.envelopeMethod ?? 'minmax',
                scaleCompression: opts?.scaleCompression ?? 'semilog',
            })
            return [min, max]
        }
        if (trendProps.derivation.type === 'spectrogram') {
            const fftRes = this._fftCache.get(name)
            if (!fftRes) {
                Log.warn(`Trend '${name}': FFT not initialised for spectrogram.`, SCOPE)
                return null
            }
            const { fft, fftOut, bins, inputSr } = fftRes
            this._transformEpoch(derived, fftRes)
            // Output bin k is the mean power of the raw FFT bins from k to k + 1 Hz. The raw bins are picked by
            // frequency and not by a fixed count per output bin, because the FFT size is a power of two and so
            // seldom holds a whole number of raw bins per Hz: a fixed count stretches or squeezes the frequency axis.
            const half = fft.size >>> 1
            const rawBinsPerHz = fft.size/inputSr
            const power = new Array<number>(bins)
            for (let k = 0; k < bins; k++) {
                const first = Math.round(k*rawBinsPerHz)
                const end = Math.min(half, Math.max(first + 1, Math.round((k + 1)*rawBinsPerHz)))
                let sum = 0
                for (let j = first; j < end; j++) {
                    const idx = j*2
                    sum += fftOut[idx]*fftOut[idx] + fftOut[idx + 1]*fftOut[idx + 1]
                }
                // A bin above the Nyquist frequency holds no raw bins and no power.
                power[k] = end > first ? sum/(end - first) : 0
            }
            return power
        }
        if (trendProps.derivation.type === 'ratio') {
            const fftRes = this._fftCache.get(name)
            if (!fftRes) {
                Log.warn(`Trend '${name}': FFT not initialised for ratio.`, SCOPE)
                return null
            }
            const { fft, fftOut, inputSr } = fftRes
            // Defaults match TAR (theta / alpha), which is what the EEG-module threshold
            // default (0.26 per van Stigt 2023) is calibrated for.
            const numBand = trendProps.numeratorBand ?? [4, 8]
            const denBand = trendProps.denominatorBand ?? [8, 13]
            this._transformEpoch(derived, fftRes)
            const pNum = this._integrateBandPower(fftOut, fft.size, inputSr, numBand)
            const pDen = this._integrateBandPower(fftOut, fft.size, inputSr, denBand)
            const total = pNum + pDen
            if (total <= 0) {
                return null
            }
            // Normalised form (P_num − P_den) / (P_num + P_den) yields a value on
            // [−1, +1] so a single threshold setting covers both extremes regardless
            // of which band convention (TAR, DAR, …) is configured.
            return [(pNum - pDen) / total]
        }
        Log.error(`Unsupported trend type '${trendProps.derivation.type}' for trend '${name}'.`, SCOPE)
        return null
    }

    /**
     * Returns true when the epoch `[startRec, endRec]` (both in recording time) overlaps
     * any interruption.
     */
    protected _epochOverlapsGap (startRec: number, endRec: number): boolean {
        let priorGapTotal = 0
        for (const [dataStart, duration] of this._interruptions) {
            const gapStartRec = dataStart + priorGapTotal
            const gapEndRec = gapStartRec + duration
            if (gapStartRec >= endRec) {
                break
            }
            if (startRec < gapEndRec) {
                return true
            }
            priorGapTotal += duration
        }
        return false
    }

    /**
     * Seconds from the window start to the first sample of the window's data, the latest over the input channels; 0
     * without a mutex, where the cache holds its data from its start. Read inside the epoch-validated section, like
     * the signals it qualifies.
     * @param mutex - The input mutex, or null on the plain-cache path.
     */
    protected _firstSampleTime (mutex: BiosignalMutex | null) {
        const firsts = mutex?.inputSignalUpdatedStartsSync()
        if (!firsts) {
            return 0
        }
        let latest = 0
        for (let i=0; i<firsts.length; i++) {
            const samplingRate = this._inputChannelSamplingRates[i]
            if (samplingRate) {
                latest = Math.max(latest, firsts[i]/samplingRate)
            }
        }
        return latest
    }

    /**
     * Total interruption time (seconds) that falls strictly before `recordingTime`.
     * Used to convert a recording-time position to its data-time equivalent.
     * Returns 0 when there are no interruptions.
     */
    protected _getInterruptionTimeBefore (recordingTime: number): number {
        let total = 0
        for (const [dataStart, duration] of this._interruptions) {
            const gapStartRec = dataStart + total
            if (recordingTime <= gapStartRec) {
                break
            }
            if (recordingTime < gapStartRec + duration) {
                break  // inside the gap — don't count it as completed
            }
            total += duration
        }
        return total
    }

    /**
     * Whether the input an optimistic read consumed may have changed under it: the reader mutated the window, or
     * the memory manager rearranged the buffer, since the two values were read.
     * @param mutex - The input mutex.
     * @param epoch - Window epoch read before the input.
     * @param layout - Buffer seqlock value read before the input.
     */
    protected _inputMovedSince (mutex: BiosignalMutex, epoch: number | null, layout: number | null) {
        return mutex.windowEpochSync(IOMutex.MUTEX_SCOPE.INPUT) !== epoch
               || mutex.seqlockValue(IOMutex.MUTEX_SCOPE.INPUT) !== layout
    }

    /**
     * The longest run of signal within `[startRec, endRec]`, in recording time, between the interruptions overlapping
     * it, or null when interruptions cover all of it. Of runs equally long, the first.
     * @param startRec - Start of the span in recording time.
     * @param endRec - End of the span in recording time.
     */
    protected _longestSignalRun (startRec: number, endRec: number): [number, number] | null {
        let best: [number, number] | null = null
        let runStart = startRec
        let priorGapTotal = 0
        const consider = (start: number, end: number) => {
            if (end > start && (!best || end - start > best[1] - best[0])) {
                best = [start, end]
            }
        }
        for (const [dataStart, duration] of this._interruptions) {
            const gapStartRec = dataStart + priorGapTotal
            const gapEndRec = gapStartRec + duration
            priorGapTotal += duration
            if (gapEndRec <= runStart) {
                continue
            }
            if (gapStartRec >= endRec) {
                break
            }
            consider(runStart, Math.min(gapStartRec, endRec))
            runStart = gapEndRec
        }
        consider(runStart, endRec)
        return best
    }

    /**
     * Integrate raw FFT power across `[band[0]..band[1])` Hz. The output range is in the
     * same units as `fftOut[k]² + fftOut[k+1]²` — adequate for ratio formulas where the
     * absolute scale cancels.
     */
    protected _integrateBandPower (
        fftOut: Float64Array,
        fftSize: number,
        inputSr: number,
        band: [number, number],
    ): number {
        const half = fftSize >>> 1
        const k0 = Math.max(0, Math.min(half, Math.round(band[0] * fftSize / inputSr)))
        const k1 = Math.max(k0 + 1, Math.min(half, Math.round(band[1] * fftSize / inputSr)))
        let p = 0
        for (let k = k0; k < k1; k++) {
            const idx = k * 2
            p += fftOut[idx] * fftOut[idx] + fftOut[idx + 1] * fftOut[idx + 1]
        }
        return p
    }

    /**
     * Total power in `band` for one channel's epoch slice. Applies the pre-filter and
     * (optional) CAR subtraction, runs the cached FFT, and integrates raw bin power
     * across the band. Returns `null` when the slice is empty.
     */
    protected _pdbsiBandPower (
        allSignals: Float32Array[],
        channelIdx: number,
        startSample: number,
        sliceLen: number,
        carSlice: Float32Array | null,
        fftRes: TrendFftResources,
        band: [number, number],
    ): number | null {
        const sig = allSignals[channelIdx]
        if (!sig?.length) {
            return null
        }
        const s0 = Math.max(0, startSample)
        const s1 = Math.min(sig.length, startSample + sliceLen)
        if (s0 >= sig.length || s1 <= 0) {
            return null
        }
        const span = s1 - s0
        const view = fftRes.epochBuf.subarray(0, span)
        if (carSlice && carSlice.length === sliceLen) {
            const offset = s0 - startSample
            for (let i = 0; i < span; i++) {
                view[i] = sig[s0 + i] - carSlice[offset + i]
            }
        } else {
            for (let i = 0; i < span; i++) {
                view[i] = sig[s0 + i]
            }
        }
        // The transform subtracts the channel's own epoch mean, which an average reference leaves in place: it
        // removes only the offset the channels share.
        this._transformEpoch(view, fftRes)
        return this._integrateBandPower(fftRes.fftOut, fftRes.fft.size, fftRes.inputSr, band)
    }

    /**
     * Transform one epoch's samples into `fftRes.fftOut`: subtract the epoch mean, apply the pre-filter, window the
     * samples and run the FFT on them zero-padded to its size.
     *
     * The mean is subtracted because the 0.5 Hz pre-filter cannot settle a large DC offset within one epoch. What it
     * leaves leaks through the window's side-lobes into the lowest bins, where it outweighs the signal: a spectrogram
     * epoch then holds most of its power there, and a band-power ratio or asymmetry comes out near-constant.
     * @param samples - The epoch's samples; the mean is subtracted in place.
     * @param fftRes - The trend's FFT resources.
     */
    protected _transformEpoch (samples: Float32Array, fftRes: TrendFftResources) {
        const { fft, fftOut, padded, preFilter, window } = fftRes
        let sum = 0
        for (let i = 0; i < samples.length; i++) {
            sum += samples[i]
        }
        const mean = samples.length ? sum/samples.length : 0
        for (let i = 0; i < samples.length; i++) {
            samples[i] -= mean
        }
        // filtfilt is zero-phase, so it does not shift spectral peaks within the epoch.
        const filtered = preFilter.filtfilt(samples)
        const length = Math.min(filtered.length, fft.size)
        if (length !== fftRes.windowLength) {
            // An epoch clipped by the end of the recording or by the caching frontier is shorter than the rest.
            const scale = length > 1 ? 2*Math.PI/(length - 1) : 0
            for (let i = 0; i < length; i++) {
                window[i] = length > 1 ? 0.5*(1 - Math.cos(scale*i)) : 1
            }
            window.fill(0, length)
            fftRes.windowLength = length
        }
        padded.fill(0)
        for (let i = 0; i < length; i++) {
            padded[i] = filtered[i]
        }
        fft.forward(padded, fftOut, window)
    }

    /** Set the cancellation flag; the loop exits before the next epoch starts. */
    cancelTrendComputation (name: string) {
        if (this._trends.has(name)) {
            this._cancelledTrends.add(name)
        }
    }

    /**
     * Run the full computation loop for the given trend, posting a `'trend-epoch'`
     * message for each completed epoch and a `'trend-complete'` message when done.
     * Cancellation is cooperative: check between epochs via `cancelTrendComputation`.
     *
     * An epoch whose signal cannot be read yet ends the loop there: `'trend-complete'` then carries
     * `computedUpTo`, the end in seconds of the last epoch before it, for the caller to resume from.
     * Passing over it instead would leave a hole the caller has no way to tell from a computed epoch.
     *
     * @param name - Trend name registered with {@link setupTrend}.
     * @param range - Optional `[start, end]` in seconds; defaults to the full recording.
     */
    async computeTrend (name: string, range?: number[]): Promise<boolean> {
        const trendProps = this._trends.get(name)
        if (!trendProps) {
            Log.error(`Cannot compute trend '${name}': not registered.`, SCOPE)
            this._postMessage({ action: 'trend-error', name, error: 'Trend has not been set up.' })
            return false
        }
        // Assign a monotonically increasing session ID to this computation. Any running
        // loop for the same trend name will see a newer session on its next yield and exit
        // without posting further results — closing the race where cancel is processed
        // *after* the old loop has already resumed from its yield point and cleared the
        // cancel flag itself.
        const mySession = (this._trendSessions.get(name) ?? 0) + 1
        this._trendSessions.set(name, mySession)
        this._cancelledTrends.delete(name)
        const epochLength = trendProps.epochLength
        const step = resolveTrendEpochStep(epochLength, trendProps.epochStep)
        const rangeStart = Math.max(0, range?.[0] ?? 0)
        const rangeEnd = Math.min(range?.[1] ?? this._totalRecordingLength, this._totalRecordingLength)
        const [firstEpoch, endEpoch] = trendEpochRange(
            [rangeStart, rangeEnd], this._totalRecordingLength, epochLength, step
        )
        const totalEpochs = endEpoch - firstEpoch

        const yieldToEventLoop = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

        let workDone = 0  // count only non-gap epochs for yield throttling
        for (let i = 0; i < totalEpochs; i++) {
            if (this._cancelledTrends.has(name)) {
                Log.debug(`Trend '${name}' cancelled at epoch ${i}/${totalEpochs}.`, SCOPE)
                this._cancelledTrends.delete(name)
                this._postMessage({ action: 'trend-cancelled', name })
                return false
            }
            // Session check: a newer computeTrend call has started for this trend.
            // Exit silently — the new computation is now the authoritative one.
            if (this._trendSessions.get(name) !== mySession) {
                Log.debug(`Trend '${name}' session ${mySession} superseded at epoch ${i}/${totalEpochs}.`, SCOPE)
                return false
            }
            const epochIndex = firstEpoch + i
            const epoch = await this._computeEpoch(name, epochIndex)
            if (epoch === EPOCH_UNAVAILABLE) {
                if (this._trendSessions.get(name) !== mySession) {
                    return false
                }
                // Everything before this epoch is computed; the caller resumes here once more signal is cached.
                const computedUpTo = (epochIndex - 1) * step + epochLength
                Log.debug(`Trend '${name}' stopped at epoch ${epochIndex}: its signal is not readable yet.`, SCOPE)
                this._postMessage({ action: 'trend-complete', name, totalEpochs, computedUpTo })
                return true
            }
            if (epoch !== null) {
                this._postMessage({
                    action: 'trend-epoch',
                    name,
                    epoch: { ...epoch, totalEpochs },
                })
                // Yield only after actual computation work — gap epochs (null) are
                // skipped cheaply and must not inflate the yield counter, otherwise
                // a large recording gap causes thousands of unnecessary async yields
                // that pause the trend for seconds.
                workDone++
                if (workDone % YIELD_EVERY === 0) {
                    await yieldToEventLoop()
                }
            }
        }
        // Final session guard: the loop finished but a new computation started on the
        // last iteration's yield. Don't post trend-complete for a superseded run.
        if (this._trendSessions.get(name) !== mySession) {
            Log.debug(`Trend '${name}' session ${mySession} superseded after loop completion.`, SCOPE)
            return false
        }
        this._postMessage({ action: 'trend-complete', name, totalEpochs })
        return true
    }

    /**
     * Compute a single epoch together with the qualifications that apply to it, or null when the
     * epoch produced no values.
     * @param name - Name of the trend registered with `setupTrend`.
     * @param epochIndex - Absolute index of the epoch within the trend.
     */
    async computeTrendEpoch (name: string, epochIndex: number): Promise<BiosignalTrendEpoch | null> {
        const epoch = await this._computeEpoch(name, epochIndex)
        return epoch === EPOCH_UNAVAILABLE ? null : epoch
    }

    async destroy () {
        this._trends.clear()
        this._cancelledTrends.clear()
        this._carBuffers.clear()
        this._fftCache.clear()
        this._inputCache = null
        this._outputMutex = null
    }

    /**
     * Reposition input views after the memory manager has rearranged the shared buffer. The
     * trend processor holds no allocation of its own — only the input views coupled to the
     * reader's region can move, so `range` is ignored. On the fallback cache path there are no
     * buffer views and the call is a no-op success.
     * @param range - Own allocated index range (unused; the trend processor has no own region).
     * @param moves - All region moves performed in the rearrange.
     */
    setBufferRange (_range?: number[], moves?: BufferRangeMove[]): boolean {
        if (moves?.length && this._inputCache && 'shiftInputPositions' in this._inputCache) {
            return (this._inputCache as SignalCacheMutex).shiftInputPositions(moves)
        }
        return true
    }

    setInterruptions (interruptions: SignalInterruptionMap) {
        this._interruptions = interruptions
    }

    /**
     * Register a named trend. Must be called before `computeTrend`.
     * Returns false if a trend with the same name already exists.
     */
    setupTrend (name: string, props: BiosignalTrendProperties): boolean {
        if (this._trends.has(name)) {
            // Re-setup is a normal part of the activate / change-montage cycle — the EEG module
            // tears trends down and rebuilds them. Demote to debug so it doesn't surface as a
            // user-visible callout via the Log.warn → addCallout bridge.
            Log.debug(`Trend '${name}' is already registered; overwriting.`, SCOPE)
        }
        this._trends.set(name, props)
        // Pre-allocate a CAR scratch buffer sized for one full epoch.  A single
        // reusable allocation replaces one new Float32Array per epoch per trend.
        // The SR is known here only on the SAB path (setupWithInputMutex has run);
        // on the cache path the buffer is allocated lazily on the first epoch.
        if (props.derivation.averageReference) {
            const inputSr = this._inputChannelSamplingRates[0] ?? 0
            if (inputSr > 0) {
                const epochSamples = Math.round(props.epochLength * inputSr)
                this._carBuffers.set(name, new Float32Array(epochSamples))
                Log.debug(`Trend '${name}' CAR buffer: ${epochSamples} samples.`, SCOPE)
            }
        }
        // Pre-build FFT resources for frequency-domain trends so twiddle factors are
        // computed once and reused across every epoch in the loop.
        const type = props.derivation.type
        if (type === 'spectrogram' || type === 'ratio' || type === 'pdbsi') {
            const inputSr = this._inputChannelSamplingRates[0] ?? 0
            if (inputSr > 0) {
                const epochSamples = Math.round(props.epochLength * inputSr)
                const fftSize = 1 << Math.ceil(Math.log2(epochSamples))
                const fft = new FFT(fftSize)
                // 2nd-order Butterworth highpass at 0.5 Hz. Removes slow reference-
                // electrode drift (movement, impedance change) that would otherwise
                // inflate the delta bin and mask genuine sleep/wake differences.
                const preFilter = new SOSFilter(butterHighpass(2, 0.5, inputSr))
                this._fftCache.set(name, {
                    bins: props.maxFreqHz ?? 30,
                    epochBuf: new Float32Array(epochSamples),
                    fft,
                    fftOut: new Float64Array(fftSize*2),
                    inputSr,
                    padded: new Float32Array(fftSize),
                    preFilter,
                    // Built for the first epoch transformed.
                    window: new Float64Array(fftSize),
                    windowLength: 0,
                })
                Log.debug(`Trend '${name}' FFT: type=${type} size=${fftSize}, inputSr=${inputSr}.`, SCOPE)
            }
        }
        Log.debug(`Trend '${name}' registered (type=${props.derivation.type}, epochLength=${props.epochLength}s).`, SCOPE)
        return true
    }

    /**
     * Connect the processor to a plain `BiosignalCache` (no-SAB path).
     * Called by `TrendWorkerSubstitute` when SharedArrayBuffer is unavailable.
     */
    setupWithCache (cache: SignalDataCache, dataDuration: number, recordingDuration: number) {
        this._totalDataLength = dataDuration
        this._totalRecordingLength = recordingDuration
        this._inputCache = cache
        Log.debug(`TrendProcessor connected to cache (dataDuration=${dataDuration}s).`, SCOPE)
    }

    /**
     * Connect the processor to the EDF reader's output SAB as an input-only reader.
     * Must be called before `setupTrend` or `computeTrend`.
     */
    async setupWithInputMutex (
        input: MutexExportProperties,
        dataDuration: number,
        recordingDuration: number,
        signalModalities?: string[],
    ): Promise<boolean> {
        if (!input.buffer) {
            Log.error(`Cannot set up TrendProcessor without an input buffer.`, SCOPE)
            return false
        }
        this._totalDataLength = dataDuration
        this._totalRecordingLength = recordingDuration
        this._inputCache = new BiosignalMutex({ coupledProps: input, inputOnly: true })
        // Read per-channel sampling rates from the SAB header once. These are constant
        // and needed to compute the committed data end during progressive caching
        // (inputRangeEnd returns the allocated total, not the written-to position).
        this._inputChannelSamplingRates = await Promise.all(
            (this._inputCache as BiosignalMutex).inputSignalSamplingRates
        )
        this._signalModalities = signalModalities ?? []
        Log.debug(`TrendProcessor connected to input SAB (dataDuration=${dataDuration}s, channels=${this._inputChannelSamplingRates.length}, modalities=${this._signalModalities.length ? this._signalModalities.join(',') : 'unspecified'}).`, SCOPE)
        return true
    }
}
