/**
 * Signal utilities.
 * @package    epicurrents/core
 * @copyright  2021 Sampsa Lohi
 * @license    Apache-2.0
 */

import type {
    DerivedChannelProperties,
    BiosignalChannel,
    BiosignalChannelProperties,
    BiosignalFilters,
    BiosignalSetup,
    FftAnalysisResult,
    MontageChannel,
    SetupChannel,
    AmplitudeEnvelopeElement,
} from '#types/biosignal'
import { CommonBiosignalSettings, type ConfigChannelLayout, type TrendEpochScaling } from '../types/config'
import { type SignalCachePart } from '#types/service'
import { type TypedNumberArray, type TypedNumberArrayConstructor } from '#types/util'
import { Log } from 'scoped-event-log'
//import { BiosignalMutex } from '#assets/biosignal'
import { LTTB } from 'downsample'
import { FLOAT16_EPS, FLOAT32_EPS, FLOAT64_EPS, NUMERIC_ERROR_VALUE } from './constants'
import { deepClone } from './general'

import {
    FFT,
    SOSFilter,
    butterHighpass,
    butterLowpass,
    butterBandstop,
} from './dsp'

const SCOPE = 'util:signal'

/** Slack for epoch arithmetic, so a boundary that lands on an exact multiple within float error counts as one. */
const TREND_EPSILON = 1e-9

// Filter cache: SOSFilter instances are stateless between calls so the same object can be
// reused for every signal segment with the same (fs, hp, lp, nf) parameters. In a montage
// with N channels all filtered at the same settings, this avoids N redundant Butterworth
// coefficient computations and N redundant SOSFilter constructions per frame.
const _filterCache = new Map<string, SOSFilter>()

function _cachedFilter (key: string, build: () => SOSFilter): SOSFilter {
    let f = _filterCache.get(key)
    if (!f) {
        f = build()
        _filterCache.set(key, f)
    }
    return f
}

/**
 * Get the list of active channels from raw source channels.
 * @param source - Source mutex.
 * @param sourceChannels - Raw source recording channels.
 * @param start - Range start in seconds.
 * @param end - Range end in seconds.
 * @param config - Possible configuration.
 * @remarks
 * This used to be a helper method in a removed feature. It is kept here in case the feature
 * in question or a similar feature is added.

const calculateReferencedSignals = async (
    source: BiosignalMutex,
    sourceChannels: BiosignalChannel[],
    start: number,
    end: number,
    config: {
        filterPaddingSeconds: number
        exclude?: number[]
        include?: number[]
    }
) => {
    // Check that cache has the part that we need
    const inputRangeStart = await source.inputRangeStart
    const inputRangeEnd = await source.inputRangeEnd
    if (
        inputRangeStart === null || start < inputRangeStart ||
        inputRangeEnd === null || end > inputRangeEnd
    ) {
        // TODO: Signal that the required part must be loaded by the file loader first
        Log.error("Cannot return signal part, requested raw signals have not been loaded yet.", SCOPE)
        return
    }
    const relStart = start - inputRangeStart
    const relEnd = end - inputRangeStart
    // Only calculate avera once
    const avgMap = null as null | Float32Array
    // Filter channels, if needed
    const channels = (config?.include?.length || config?.exclude?.length)
                     ? [] as MontageChannel[] : sourceChannels
    // Prioritize include -> only process those channels
    if (config?.include?.length) {
        for (const c of config.include) {
            if (sourceChannels[c].active !== NUMERIC_ERROR_VALUE) {
                channels.push(sourceChannels[c])
            }
        }
    } else if (config?.exclude?.length) {
        for (let i=0; i<sourceChannels.length; i++) {
            if (config.exclude.indexOf(i) === -1 && sourceChannels[i].active !== NUMERIC_ERROR_VALUE) {
                channels.push(sourceChannels[i])
            }
        }
    }
    for (const chan of channels) {
        const activeSig = (await source.inputSignals)[chan.active]
        const {
            filterLen, filterStart, filterEnd,
            paddingStart, paddingEnd,
            rangeStart, rangeEnd,
            signalStart, signalEnd,
        } = getFilterPadding([relStart, relEnd] || [], activeSig.length, chan, config)
        const activeRange = activeSig.subarray(signalStart, signalEnd)
        // Need to calculate signal relative to reference(s), one datapoint at a time.
        // Check that active signal and all reference signals have the same length.
        const refSignals = [] as Float32Array[]
        for (const ref of chan.reference) {
            const refSig = (await source.inputSignals)[chan.active]
            if (activeSig.length === refSig.length) {
                refSignals.push(refSig.subarray(signalStart, signalEnd))
            }
        }
        // We must preserve space for padding on both ends of the signal array.
        const derivSig = new Float32Array(filterEnd - filterStart)
        let j = 0
        for (let n=filterStart; n<filterEnd; n++) {
            // Just add zero if we are outside tha actual signal range
            if (n < 0 || n >= activeRange.length) {
                derivSig.set([0], j)
                j++
                continue
            }
            // Check if the average for this particular datapoint has already been calculated
            if (!avgMap) {
                const avgMap = new Float32Array(derivSig.length).fill(0.0)
                for (const ref of refSignals) {
                    if (refSignals.length > 1) {
                        // Calculate average reference and cache it
                        for (let i=0; i<ref.length; i++) {
                            avgMap[i] += ref[i]/refSignals.length
                        }
                    } else if (refSignals.length === 1) {
                        avgMap.set(ref)
                    }
                }
            }
            j++
        }
        chan.signal = new Float32Array(activeRange.map((val: number, idx: number) => {
            return val - (avgMap ? avgMap[idx] : 0)
        }))
    }
}
*/

/**
 * Compute one amplitude-integrated trend epoch from a derived bipolar signal.
 *
 * The aEEG algorithm tracks the **amplitude envelope** of the band-passed signal — i.e. how
 * peak-to-peak amplitude varies over time within the epoch — and reports its minimum and
 * maximum envelope value over the epoch. Those two numbers become the bottom and top of the
 * per-epoch vertical line in the aEEG strip.
 *
 * Pipeline:
 *  1. Band-pass filter (sequential highpass + lowpass via {@link filterSignal}).
 *  2. Split the filtered signal into ~500 ms windows (one cycle of the slowest band-pass
 *     component at 2 Hz) and call {@link calculateAmplitudeEnvelope}. For each window it
 *     returns the lowest local minimum and highest local maximum — points on the lower and
 *     upper envelopes respectively. The window's peak-to-peak amplitude is `max − min`.
 *     We use the **raw** band-passed signal (not its absolute value): the upper and lower
 *     envelopes of an oscillating signal are already captured by tracking sign-preserved
 *     local extrema, so rectifying would just throw away information.
 *  3. Reduce the per-window peak-to-peak samples to a single `[min, max]` pair using the
 *     configured method (`'minmax'`: literal extremes — the conventional Hellström-Westas
 *     reading; `'percentile5_95'`: percentile-based, suppresses transient artefacts).
 *  4. Optionally apply semi-logarithmic compression (linear 0-10 µV, log 10+ µV) so very low
 *     and very high amplitudes are both readable on the same axis.
 *
 * @param signal - Derived bipolar signal (raw amplitude in physical units, typically µV).
 * @param samplingRate - Sampling rate of `signal` in Hz.
 * @param options - Filter / envelope / compression options.
 * @returns A two-element array `[min, max]` of envelope amplitudes in the same unit as `signal`
 *          (or compressed units when `scaleCompression === 'semilog'`).
 */
export const computeAmplitudeIntegratedEpoch = (
    signal: Float32Array,
    samplingRate: number,
    options: {
        bandHighpass: number
        bandLowpass: number
        envelopeMethod: 'minmax' | 'percentile5_95'
        scaleCompression: 'semilog' | 'linear'
    }
): [number, number] => {
    if (!signal.length || !samplingRate) {
        return [0, 0]
    }
    // Subtract the signal mean before bandpass filtering. Without this, a non-zero DC level
    // is seen by the filter as a step function at sample 0, producing large initialization
    // ringing that can dwarf the actual AC amplitude — especially on epoch 0.
    let sum = 0
    for (let i = 0; i < signal.length; i++) sum += signal[i]
    const mean = sum / signal.length
    const demeaned = new Float32Array(signal.length)
    for (let i = 0; i < signal.length; i++) demeaned[i] = signal[i] - mean
    const filtered = filterSignal(demeaned, samplingRate, options.bandHighpass, options.bandLowpass, 0)
    // Per-window envelope detection. ~500 ms windows guarantee that even the slowest band-pass
    // component (2 Hz → 500 ms period) contributes a full peak + trough to each window's local
    // extrema, so `max − min` is a reliable peak-to-peak measurement for that window. For a
    // 15-s epoch at 250 Hz we get ~30 envelope samples, which is enough resolution to read
    // amplitude transitions inside the epoch without dragging the per-epoch cost up.
    const windowSamples = Math.max(2, Math.round(samplingRate*0.5))
    const envelope = calculateAmplitudeEnvelope(filtered, windowSamples)
    if (!envelope.length) {
        return [0, 0]
    }
    const peakToPeak = envelope.map(e => e.max.value - e.min.value)
    // Reduce the envelope to a single [min, max] pair for this epoch.
    let min = 0
    let max = 0
    if (options.envelopeMethod === 'percentile5_95') {
        const sorted = peakToPeak.slice().sort((a, b) => a - b)
        min = sorted[Math.floor(0.05*(sorted.length - 1))]
        max = sorted[Math.floor(0.95*(sorted.length - 1))]
    } else {
        min = Infinity
        max = -Infinity
        for (let i = 0; i < peakToPeak.length; i++) {
            const v = peakToPeak[i]
            if (v < min) {
                min = v
            }
            if (v > max) {
                max = v
            }
        }
        if (!isFinite(min)) {
            min = 0
        }
        if (!isFinite(max)) {
            max = 0
        }
    }
    if (options.scaleCompression === 'semilog') {
        min = compressAmplitudeValue(min)
        max = compressAmplitudeValue(max)
    }
    return [min, max]
}

/**
 * Apply the Hellström-Westas semi-logarithmic amplitude compression used in conventional aEEG
 * displays: linear 0-10 µV, log 10+ µV. Negative inputs are clamped to 0.
 *
 *     value  ≤ 10  → value
 *     value  > 10  → 10 * (1 + log10(value / 10))
 *
 * @param value - Amplitude in µV.
 * @returns The compressed amplitude (same unit, but on the semi-log scale).
 */
export const compressAmplitudeValue = (value: number): number => {
    if (value <= 0) {
        return 0
    }
    if (value <= 10) {
        return value
    }
    return 10*(1 + Math.log10(value/10))
}

/**
 * Get amplitude envelope for the give `signal`, divided in windows of given size.
 * @param signal - Signal data as number array or Float32Array.
 * @param windowSize - Size of the sliding window. A single min/max pair will be extracted for each window.
 * @returns Amplitude envelope as an array of min/max value pairs and their indices.
 */
export const calculateAmplitudeEnvelope = (
    signal: number[] | Float32Array,
    windowSize: number
): AmplitudeEnvelopeElement[] => {
    // Get global min and max values in sliding window.
    const envelope = [] as AmplitudeEnvelopeElement[]
    for (let i=0; i<Math.ceil(signal.length/windowSize); i++) {
        const window = signal instanceof Float32Array
                     ? signal.subarray(i*windowSize, Math.min((i + 1)*windowSize, signal.length))
                     : signal.slice(i*windowSize, Math.min((i + 1)*windowSize, signal.length))
        envelope[i] = getAmplitudeBoundaries(window)
        // Correct indices to be relative to the entire signal.
        envelope[i].min.index += i*windowSize
        envelope[i].max.index += i*windowSize
    }
    return envelope
}

/**
 * Calculate and update signal offsets (from trace baseline) for given channels using the given layout configuration.
 * Will place each channel an equal distance from each other if configuration is omitted.
 * @param config - Optional layout configuration in the form of
 *
 *               ```
 *               {
 *                  channelSpacing: number,
 *                  groupHeights: number[],
 *                  groupSpacing: number,
 *                  layout: number[],
 *                  yPadding: number,
 *               }
 *               ```
 *
 *               `channelSpacing` and `groupSpacing` values are used to calculate padding between individual channels
 *                 and logical channel groups. The values of these two parameters are normalized, so only their
 *                 relative difference matters.\
 *               `yPadding` is the extra amount of padding (relative to channelSpacing) to add above the first channel
 *                 and below the last channel.\
 *               `layout` is an array of logical channel group sizes. The number of channels in each element are
 *                 considered a part of the same group.\
 *               `groupHeights` is an optional array of relative channel heights, one per `layout` group. Each channel
 *                 of a group with height 2 takes twice the room of a channel with height 1; a missing, zero or
 *                 negative entry is 1. The weight is per channel, so a group missing some of its channels shrinks
 *                 instead of spreading the rest over its share.
 *
 * @example
 * calculateSignalOffsets({
 *      channelSpacing: 1,
 *      groupSpacing: 2,
 *      yPadding: 1,
 *      layout: [ 4, 4, 4, 4, 2]
 * })
 * // will produce five logical groups, the first four containing four channels and the last two channels,
 * // with each group separated by 2 times the amount of spacing of the individual channels inside each group.
 * @example
 * calculateSignalOffsets({
 *      layout: [ 6, 2, 1, 1, 3, 1 ],
 *      groupHeights: [ 2, 1.5, 1.5, 1, 0.5, 1 ],
 * })
 * // gives each channel of the first group twice the room of a channel in the fourth, and each channel of the fifth
 * // group half of it.
 */
export const calculateSignalOffsets = (
    channels: (BiosignalChannelProperties | MontageChannel)[],
    config?: ConfigChannelLayout,
) => {
    // Check if this is an 'as recorded' montage. A config whose layout is absent or
    // not an array (it can arrive as a not-yet-populated or proxied value from the
    // host store, since this runs on the main thread outside the worker-commission
    // proxy guard) falls back to the raw 'as recorded' spacing rather than throwing.
    if (!config || config?.isRaw || !Array.isArray(config.layout)) {
        // A kept variant shares the slot of the channel it is a variant of.
        const displayed = channels.filter(chan => shouldDisplayChannel(chan, true))
        const layoutChannels = displayed.filter(chan => !chan.variantOf)
        const variantChannels = displayed.filter(chan => chan.variantOf)
        const layoutH = layoutChannels.length + 1
        // Single channel can take up all the space but multiple channels cannot cannot without overlapping
        // (if they are placed at equidistantly from each other and viewport top/bottom).
        const chanHeight = 1/(layoutChannels.length > 1 ? layoutH : 1)
        let i = 0
        for (const chan of layoutChannels) {
            const baseline = 1.0 - ((i + 1)/layoutH)
            chan.offset = {
                baseline: baseline,
                bottom: baseline - 0.5*chanHeight,
                top: baseline + 0.5*chanHeight
            }
            i++
        }
        for (const variant of variantChannels) {
            const primary = layoutChannels.find(c => c.name === variant.variantOf)
            if (primary?.offset && typeof primary.offset === 'object') {
                variant.offset = { ...primary.offset }
            }
        }
        return
    }
    const requiredConfig = Object.assign(
        {
            channelSpacing: 1,
            groupHeights: [],
            groupSpacing: 1,
            isRaw: false, // We checked for this above.
            layout: [],
            yPadding: 1,
        } as Required<typeof config>,
        config
    )
    // Calculate channel offsets from the provided config.
    let nChannels = 0
    let nChanTotal = 0
    // Copy to a plain array — reaching here guarantees an array (the guard above),
    // but it may be a reactive proxy from the host store, and the offset maths below
    // index and iterate it directly on the main thread.
    const configLayout = [...requiredConfig.layout]
    for (const group of configLayout) {
        // Remove missing and hidden channels and kept variants from the layout count.
        for (let i=nChanTotal; i<nChanTotal+group; i++) {
            if (shouldDisplayChannel(channels[i], false) && !channels[i]?.variantOf) {
                nChannels++
            }
        }
        nChanTotal += group
    }
    // Check if the number of non-meta channels matches the constructed layout.
    const nSignalChannels = channels.filter(
        (chan) => { return (chan.modality && chan.modality !== 'meta' && chan.active !== -1 && !chan.variantOf) }
    ).length
    if (nChannels !== nSignalChannels) {
        Log.warn(`The number of channels does not match config layout.`, SCOPE)
    }
    // Group heights are indexed by layout group, empty groups included, so a montage's weights stay with their groups
    // when a recording lacks some of the channels.
    const configHeights = Array.isArray(requiredConfig.groupHeights) ? [...requiredConfig.groupHeights] : []
    if (configHeights.length && configHeights.length !== configLayout.length) {
        Log.warn(
            `Config has ${configHeights.length} group heights for ${configLayout.length} layout groups; ` +
            `groups without a height use 1.`,
        SCOPE)
    }
    const groupHeight = (group: number) => {
        const height = configHeights[group]
        return typeof height === 'number' && height > 0 ? height : 1
    }
    // Collect the displayed channels with the height of their group, then place them top-down. Distances are in units
    // of the config spacings and normalized to the trace height once the total is known. A channel takes its group's
    // height times channelSpacing; the gap between groups and the padding at the ends grow with the channels next to
    // them, so that with every height 1 the layout is the same as before group heights existed.
    const placed = [] as { chan: typeof channels[number], group: number, height: number }[]
    let chanIdx = 0
    for (let i=0; i<configLayout.length; i++) {
        for (let j=0; j<configLayout[i]; j++) {
            const chan = channels[chanIdx]
            // Check that number of layout channels hasn't exceeded number of actual channels.
            if (chan === undefined) {
                Log.warn(
                    `Number of layout channels (${chanIdx + 1}) exceeds the number of channels in the EEG record ` +
                    `(${channels.length}).`,
                SCOPE)
                continue
            }
            chanIdx++
            if (!shouldDisplayChannel(chan, false) || chan.variantOf) {
                continue
            }
            placed.push({ chan, group: i, height: groupHeight(i) })
        }
    }
    const { channelSpacing, groupSpacing, yPadding } = requiredConfig
    const positions = [] as number[]
    let pos = 0
    for (let k=0; k<placed.length; k++) {
        const { group, height } = placed[k]
        if (!k) {
            pos = yPadding + 0.5*(height - 1)*channelSpacing
        } else {
            const prev = placed[k - 1]
            pos += 0.5*(prev.height + height)*channelSpacing
            if (prev.group !== group) {
                pos += groupSpacing - channelSpacing
            }
        }
        positions.push(pos)
    }
    const last = placed[placed.length - 1]
    const layoutH = last ? pos + yPadding + 0.5*(last.height - 1)*channelSpacing : 0
    for (let k=0; k<placed.length; k++) {
        const { chan, height } = placed[k]
        const baseline = 1.0 - positions[k]/layoutH
        const chanHeight = height*channelSpacing/layoutH
        chan.offset = {
            baseline,
            bottom: baseline - 0.5*chanHeight,
            top: baseline + 0.5*chanHeight,
        }
        // Check if a meta channel has slipped into the visible layout.
        if (chan.modality === 'meta') {
            Log.warn(`Metadata channel ${chan.label} has been included into visbile layout.`, SCOPE)
        }
    }
    // A kept variant takes the offset of the channel it is a variant of.
    for (const chan of channels) {
        if (!chan.variantOf) {
            continue
        }
        const primary = channels.find(c => !c.variantOf && c.name === chan.variantOf)
        if (primary?.offset && typeof primary.offset === 'object') {
            chan.offset = { ...primary.offset }
        }
    }
}

/**
 * Combine the given signal parts into as few as possible parts, in any input order. This method will prioritize
 * combining the parts and will invalidate data on channels that have incompatible sampling rates. When two parts
 * overlap, the one later in the list supplies the overlapping samples.
 * @param signalParts - A list of any compatible signal parts.
 * @returns combined parts as an array
 */
export const combineAllSignalParts = (...signalParts: SignalCachePart[]): SignalCachePart[] => {
    // A part that grows by absorbing a later one can come to meet a part the pass has already compared it with, so
    // pass again until nothing combines. Each combination removes a part, which bounds the number of passes.
    let combined = true
    while (combined) {
        combined = false
        for (let i=0; i<signalParts.length; i++) {
            for (let j=i+1; j<signalParts.length; j++) {
                if (combineSignalParts(signalParts[i], signalParts[j], 'shape')) {
                    // Remove the combined part.
                    signalParts.splice(j, 1)
                    j--
                    combined = true
                }
            }
        }
    }
    return signalParts
}

/**
 * See if two signal parts can be combined into one and combine them if so. The latter part has priority on overlapping
 * samples (will replace samples from first part).
 *
 * This method has two modes of operation that can be set with the `prioritize` parameter:
 * - `data`: The two parts will only be combined if they are consecutive and all signals have the same sampling rates.
 *           In this mode the user can be confident that no signal data is lost.
 * - `shape`: The two parts will be combined if they are consecutive, even if some or all of the signals have different
 *            sampling rates. In this case, the signal will be set to an empty array. In this mode the user can be
 *            confident that the combined part always have the expected shape (e.g. for displaying).
 * @param partA First part to compare against.
 * @param partB New part to combine into the first part.
 * @returns True if combined, false if not.
 */
export const combineSignalParts = (
    partA: SignalCachePart,
    partB: SignalCachePart,
    prioritize = 'data' as 'data' | 'shape'
) => {
    // Check that parts are consecutive or overlapping.
    if (
        (partA.start < partB.start && partA.end < partB.start) ||
        (partA.start > partB.start && partA.start > partB.end )
    ) {
        Log.debug(`Cannot combine non-consecutive signal parts.`, SCOPE)
        return false
    }
    // Check if one of the ranges is empty.
    if (partA.start === partA.end && partB.start !== partB.end) {
        partA.start = partB.start
        partA.end = partB.end
        partA.signals = partB.signals
        return true
    } else if (partB.start === partB.end) {
        return true
    }
    // Check that the two parts have the same number of signals.
    if (partA.signals.length !== partB.signals.length) {
        Log.debug(
            `Cannot combine signal parts with different number of signals ` +
            `(${partA.signals.length} != ${partB.signals.length}).`,
        SCOPE)
        return false
    }
    // If mode is data, check that signals within the parts have the same sampling rates.
    if (prioritize === 'data' &&
        partA.signals.some((signal, idx) => signal.samplingRate !== partB.signals[idx].samplingRate)
    ) {
        Log.debug(
            `Cannot combine signal parts with different sampling rates ` +
            `(${partA.signals.map((s) => s.samplingRate).join(', ')} != ` +
            `${partB.signals.map((s) => s.samplingRate).join(', ')}).`,
        SCOPE)
        return false
    }
    // Simple cases of one part containing the other.
    if (partB.start >= partA.start && partB.end <= partA.end) {
        // partA contains partB: replace partA samples with partB samples.
        for (let i=0; i<partA.signals.length; i++) {
            partA.signals[i].data.set(
                partB.signals[i].data,
                Math.round((partB.start - partA.start)*partA.signals[i].samplingRate)
            )
        }
        return true
    }
    if (partA.start >= partB.start && partA.end <= partB.end) {
        // partB contains partA: replace partA with partB.
        partA.start = partB.start
        partA.end = partB.end
        partA.signals = partB.signals
        return true
    }
    // Combine the parts.
    for (let i=0; i<partA.signals.length; i++) {
        // Signals with missing samples should be discarded in shape mode.
        if (prioritize === 'shape' && (
            !partA.signals[i].data.length && partA.signals[i].samplingRate && partA.end !== partA.start ||
            !partB.signals[i].data.length && partB.signals[i].samplingRate && partB.end !== partB.start
        )) {
            Log.debug(`Signal at index ${i} has missing data.`, SCOPE)
            partA.signals[i].data = new Float32Array()
            continue
        }
        if (partA.signals[i].samplingRate !== partB.signals[i].samplingRate) {
            Log.error(
                `Cannot combine signals with different sampling rates ` +
                `(${partB.signals[i].samplingRate} != ${partA.signals[i].samplingRate}).`,
            SCOPE)
            // Replace the signal data with an empty array, since it is no longer valid.
            // An empty signal is easier to identify visually for debugging purposes, but this could also
            // return false.
            partA.signals[i].data = new Float32Array()
            continue
        }
        if (partA.signals[i].data.length || partB.signals[i].data.length) {
            if (partA.start <= partB.start && partA.end >= partB.end) {
                // partA contains partB: insert partB.
                partA.signals[i].data.set(
                    partB.signals[i].data,
                    Math.floor((partB.start - partA.start)*partA.signals[i].samplingRate)
                )
            } else if (partB.start >= partA.start) {
                // New part extends partA at the end: keep partA up to where partB begins.
                partA.signals[i].data = concatTypedNumberArrays(
                    partA.signals[i].data.slice(
                        0,
                        Math.floor((partB.start - partA.start)*partA.signals[i].samplingRate)
                    ),
                    partB.signals[i].data
                )
            } else {
                // New part extends partA at the start: keep partA from where partB ends. The parts are consecutive
                // or overlapping here, so the overlap is never negative.
                partA.signals[i].data = concatTypedNumberArrays(
                    partB.signals[i].data,
                    partA.signals[i].data.slice(
                        Math.floor((partB.end - partA.start)*partA.signals[i].samplingRate)
                    )
                )
            }
        }
    }
    // Adjust start or end point accordingly.
    partA.start = Math.min(partA.start, partB.start)
    partA.end = Math.max(partA.end, partB.end)
    return true
}

/**
 * Concatenate a set of Float32Arrays into a single Float32Array.
 * @param parts array parts to concatenate
 * @returns concatenated Float32Array
 */
export const concatTypedNumberArrays = <T extends TypedNumberArray>(...parts: T[]): T => {
    if (parts.length < 2) {
        return parts ? parts[0] : parts
    }
    let totalLen = 0
    const TypedConstructor = Object.getPrototypeOf(parts[0]).constructor as TypedNumberArrayConstructor
    parts.map((arr) => { totalLen += arr.length })
    const finalArr = new TypedConstructor(totalLen) as T
    let curPos = 0
    // Append each part to the final array
    for (const arr of parts) {
        finalArr.set(arr, curPos)
        curPos += arr.length
    }
    return finalArr
}

/**
 * Perform an FFT analysis on the given signal sample using Welch's method.
 * @param signal - signal data as Float32Array
 * @param samplingRate - sampling rate of the signal data
 * @returns an object containing the resolution, bandwidth, frequency bins, magnitudes, phases and PSDs
 * @remarks
 * Uses Welch's method for noise reduction: the signal is read in blocks half a block apart, each under a Hann window,
 * and the blocks' magnitudes are averaged. A last block is aligned to the end of the signal where the half-block grid
 * leaves a tail, so that every sample is read. A signal shorter than a block is one block, zero-padded.
 *
 * The window always spans the samples a block holds and never the padding. Samples that end where the window is still
 * open are cut off at a step, and the step leaks into every bin: a strong slow wave then raises the floor a faster
 * rhythm is read against.
 *
 * The FFT instance is created once per call and its pre-computed twiddle factors
 * are reused across all segments, avoiding the cost of repeated initialisation.
 */
export const fftAnalysis = (signal: Float32Array, samplingRate: number): FftAnalysisResult => {
    if (!signal.length || !samplingRate) {
        return { bandwidth: 0, frequencyBins: [], magnitudes: [], phases: [], psds: [], resolution: 0 }
    }
    // Block length: next power of 2 ≥ 2 × samplingRate (≥ 0.5 Hz resolution).
    const radixBase = Math.ceil(Math.log2(2 * samplingRate))
    const blockLen = 2 ** radixBase
    const blockStarts: number[] = []
    let window: Float64Array
    // A window over fewer samples passes less of the signal's power, in proportion to its span. The magnitudes of a
    // short signal are scaled back up by this, so that its power density reads on the scale of a full block's.
    let gain = 1
    if (signal.length < blockLen) {
        window = new Float64Array(blockLen)
        if (signal.length > 1) {
            window.set(FFT.hann(signal.length))
        } else {
            window[0] = 1
        }
        gain = Math.sqrt(blockLen/signal.length)
        blockStarts.push(0)
    } else {
        window = FFT.hann(blockLen)
        const lastStart = signal.length - blockLen
        for (let start = 0; start <= lastStart; start += blockLen/2) {
            blockStarts.push(start)
        }
        if (blockStarts[blockStarts.length - 1] < lastStart) {
            blockStarts.push(lastStart)
        }
    }
    // Create FFT instance ONCE — twiddle factors pre-computed and reused across blocks.
    const fft     = new FFT(blockLen)
    const fftOut  = new Float64Array(2 * blockLen)    // reused per block
    const magnitudes = new Float64Array(blockLen)
    const phases     = new Float64Array(blockLen)
    for (const start of blockStarts) {
        // The transform reads a sample missing from a short signal's block as zero.
        fft.forward(signal.subarray(start, start + blockLen), fftOut, window)
        for (let k = 0; k < blockLen; k++) {
            const re = fftOut[k * 2], im = fftOut[k * 2 + 1]
            magnitudes[k] += gain*Math.sqrt(re * re + im * im)
            phases[k]     += Math.atan2(im, re)
        }
    }
    const n = blockStarts.length
    for (let k = 0; k < blockLen; k++) {
        magnitudes[k] /= n
        phases[k]     /= n
    }
    const resolution = samplingRate / blockLen
    const finalIndex = Math.floor(0.5 * samplingRate / resolution)
    const frequencyBins: number[] = []
    const psds: number[]          = []
    for (let i = 0; i < finalIndex; i++) {
        frequencyBins.push(i * resolution)
        psds.push((magnitudes[i] ** 2) / blockLen)
    }
    return {
        bandwidth: 2*samplingRate/Math.min(signal.length, blockLen),
        frequencyBins,
        magnitudes: Array.from(magnitudes.subarray(0, finalIndex)),
        phases:     Array.from(phases.subarray(0, finalIndex)),
        psds,
        resolution,
    }
}

/**
 * Apply bandpass/highpass/lowpass and/or notch filters to the given `signal`.
 * @param signal - The signal to filter.
 * @param fs - Sampling frequency of the signal.
 * @param hp - High-pass threshold in Hz (0 = no high-pass).
 * @param lp - Low-pass threshold in Hz (0 = no low-pass).
 * @param nf - Notch filter centre frequency in Hz (0 = no notch).
 * @returns The filtered signal as Float32Array.
 * @remarks
 * All filters are 4th-order Butterworth with zero-phase (filtfilt) application.
 * When both hp and lp are set, a single bandpass pass is used instead of two
 * sequential passes — roughly halving the compute time vs. the old approach.
 * Notch uses a 6th-order LP-prototype bandstop (Q ≈ 10).
 * The returned array never shares memory with `signal`, except when `fs` is zero or `signal` is empty.
 */
export const filterSignal = (
    signal: Float32Array,
    fs: number,
    hp: number,
    lp: number,
    nf: number
): Float32Array => {
    if (!fs || !signal.length) {
        return signal
    }
    // Every filter pass returns a new array, so the input is copied at the end only when no pass ran.
    const input = signal
    // Clamp both cutoffs to valid range (strictly inside 0 … Nyquist).
    if (lp) {
        lp = Math.min(lp, fs / 2 - 0.1)
    }
    // A high-pass at or above Nyquist is degenerate — skip it.
    if (hp && hp >= fs / 2) {
        hp = 0
    }
    if (lp && hp && lp <= hp) {
        Log.debug(`Low-pass threshold must be higher than high-pass threshold, ignoring band-pass.`, SCOPE)
    } else {
        if (hp) {
            // A high-pass removes the DC component anyway (highpass(mean) = 0), so subtracting the mean first leaves
            // the interior output unchanged while sparing the filter from settling out a large constant. Without
            // this, a big baseline — e.g. accelerometry's ~1 g gravity offset — makes the filter ring down from that
            // level across the first seconds: a visible edge transient no padding removes, because the filter's own
            // initial-condition approximation, not padding length, governs it.
            let sum = 0
            for (let i = 0; i < signal.length; i++) {
                sum += signal[i]
            }
            const mean = sum/signal.length
            if (mean) {
                const centered = new Float32Array(signal.length)
                for (let i = 0; i < signal.length; i++) {
                    centered[i] = signal[i] - mean
                }
                signal = centered
            }
        }
        if (hp && lp) {
            // Sequential highpass + lowpass — preserves the strong stopband attenuation
            // of each independent filter (effective ~8th-order at each edge with filtfilt).
            // Both SOSFilter instances are cached, so the coefficient computation cost is
            // paid only once regardless of how many channels are processed in a session.
            // Use butterBandpass() directly when a single-pass bandpass is preferred.
            signal = _cachedFilter(`hp:${fs}:${hp}`,
                () => new SOSFilter(butterHighpass(4, hp, fs))
            ).filtfilt(signal)
            signal = _cachedFilter(`lp:${fs}:${lp}`,
                () => new SOSFilter(butterLowpass(4, lp, fs))
            ).filtfilt(signal)
        } else if (hp) {
            signal = _cachedFilter(`hp:${fs}:${hp}`,
                () => new SOSFilter(butterHighpass(4, hp, fs))
            ).filtfilt(signal)
        } else if (lp) {
            signal = _cachedFilter(`lp:${fs}:${lp}`,
                () => new SOSFilter(butterLowpass(4, lp, fs))
            ).filtfilt(signal)
        }
    }
    if (nf) {
        // A notch at or above Nyquist has no representable stopband. Designing one anyway prewarps
        // past π/2, which yields NaN poles that the section builder drops, leaving an empty cascade
        // that passes the signal through unchanged while the caller believes it was filtered.
        if (nf >= fs/2) {
            Log.warn(
                `Notch filter at ${nf} Hz is at or above the Nyquist frequency of ${fs/2} Hz and was not applied.`,
                SCOPE
            )
        } else {
            // Q = 10 → bandwidth = nf/10 Hz centred on nf.
            const half = nf / 20
            const lo = Math.max(0.1, nf - half)
            const hi = Math.min(fs / 2 - 0.1, nf + half)
            signal = _cachedFilter(`bs:${fs}:${lo}:${hi}`,
                () => new SOSFilter(butterBandstop(6, lo, hi, fs))
            ).filtfilt(signal)
        }
    }
    return signal === input ? new Float32Array(signal) : signal
}

/**
 * See if two floats are equal to the given bit precision: whether they differ by no more than the format's machine
 * epsilon relative to the larger of them. A value and its copy rounded to that format always compare equal, so a
 * 64-bit number can be checked against one read back from a `Float32Array` with `bits` set to 32. The comparison is
 * relative, so it does not suit values whose meaningful precision is absolute, such as time stamps late in a
 * recording. NaN equals nothing.
 * @param float1 - One of the floats to test.
 * @param float2 - The other float to test.
 * @param bits - Float bits (either `16`, `32` or default `64`).
 * @returns True/false.
 */
export const floatsAreEqual = (float1: number, float2: number, bits: 16 | 32 | 64 = 64) => {
    if (float1 === float2) {
        return true
    }
    if (Number.isNaN(float1) || Number.isNaN(float2)) {
        return false
    }
    const sigEps = bits === 16 ? FLOAT16_EPS
                 : bits === 32 ? FLOAT32_EPS
                 : FLOAT64_EPS
    // The epsilon is the spacing of representable values relative to the value itself, so it is scaled by the
    // larger magnitude directly. Rounding to the nearest representable value moves a value by at most half that.
    return Math.abs(float1 - float2) <= sigEps*Math.max(Math.abs(float1), Math.abs(float2))
}

/**
 * Generate a compound sine wave singal with the given parameters.
 * @param samplingRate - Sampling rate of the signal in Hz.
 * @param duration - Duration of the signal in seconds.
 * @param components - List of waveform components as [`frequency`, `amplitude`].
 * @returns An array of signal data points.
 */
export const generateSineWave = (samplingRate: number, duration: number, ...components: [number, number][]) => {
    const signal = new Array(Math.floor(samplingRate*duration)).fill(0)
    for (const [frequency, amplitude] of components) {
        for (let i=0; i<signal.length; i++) {
            signal[i] += amplitude*Math.sin(i*(frequency/samplingRate)*2*Math.PI)
        }
    }
    return signal
}

/**
 * Find the lowest local minimum and highest local maximum of the given signal, with their
 * sample-index positions. "Local" extrema are interior turning points — samples whose neighbours
 * curve away on both sides. Used to track the amplitude envelope of an oscillating signal: each
 * local max/min sits on one of the two envelopes, so `max.value − min.value` is the local peak-
 * to-peak amplitude.
 *
 * If the signal has no internal turning points (monotonic, perfectly flat, or only two samples),
 * the function falls back to the global min/max of the window — callers still get a usable pair
 * rather than `Infinity` / `−Infinity`.
 *
 * Empty input returns a `{ min: 0, max: 0 }` pair at index 0.
 *
 * @param signal - Signal data as number array or Float32Array.
 * @returns The extremes as `{ min: { value, index }, max: { value, index } }`.
 */
export const getAmplitudeBoundaries = (signal: number[] | Float32Array): AmplitudeEnvelopeElement => {
    const len = signal.length
    if (len === 0) {
        return {
            min: { value: 0, index: 0 },
            max: { value: 0, index: 0 },
        }
    }
    // Single-pass scan. The inner loop tracks the lowest local minimum and highest local
    // maximum; the outer comparison tracks the global extremes as a fallback for windows that
    // happen to have no internal turning points (monotonic / very short / perfectly flat).
    // Plateaus count as one extremum at the rising edge: a sample qualifies as a local max if
    // it is strictly greater than the previous sample and greater than OR equal to the next
    // (and symmetrically for min).
    let localMinVal = Infinity
    let localMinIdx = 0
    let localMaxVal = -Infinity
    let localMaxIdx = 0
    let globalMinVal = signal[0]
    let globalMinIdx = 0
    let globalMaxVal = signal[0]
    let globalMaxIdx = 0
    for (let i = 0; i < len; i++) {
        const v = signal[i]
        if (v < globalMinVal) {
            globalMinVal = v
            globalMinIdx = i
        }
        if (v > globalMaxVal) {
            globalMaxVal = v
            globalMaxIdx = i
        }
        if (i > 0 && i < len - 1) {
            const prev = signal[i - 1]
            const next = signal[i + 1]
            if (v > prev && v >= next) {
                if (v > localMaxVal) {
                    localMaxVal = v
                    localMaxIdx = i
                }
            } else if (v < prev && v <= next) {
                if (v < localMinVal) {
                    localMinVal = v
                    localMinIdx = i
                }
            }
        }
    }
    return {
        min: isFinite(localMinVal)
            ? { value: localMinVal, index: localMinIdx }
            : { value: globalMinVal, index: globalMinIdx },
        max: isFinite(localMaxVal)
            ? { value: localMaxVal, index: localMaxIdx }
            : { value: globalMaxVal, index: globalMaxIdx },
    }
}

/**
 * Get the filters to apply to the signal in this `channel`.
 * @param channel - Signal channel.
 * @param defaultFilters - Recording default filters.
 * @param settings - Module settings.
 * @returns Standard biosignal filters.
 */
export const getChannelFilters = (
    channel: BiosignalChannel,
    defaultFilters: BiosignalFilters,
    settings: CommonBiosignalSettings
): BiosignalFilters => {
    const applyDefaults = settings.filterChannelTypes?.[channel.modality]
    // Nullish coalescing, not `||`: a channel filter of zero means the filter is switched off for
    // this channel, and only null means "take the recording default". Treating zero as unset
    // reapplies the default to a channel the user has explicitly unfiltered.
    const highpass = channel.highpassFilter
                     ?? (applyDefaults?.includes('highpass') ? defaultFilters.highpass : 0) ?? 0
    const lowpass = channel.lowpassFilter
                    ?? (applyDefaults?.includes('lowpass') ? defaultFilters.lowpass : 0) ?? 0
    const notch = channel.notchFilter
                  ?? (applyDefaults?.includes('notch') ? defaultFilters.notch : 0) ?? 0
    return {
        bandreject: [],
        highpass: highpass,
        lowpass: lowpass,
        notch: notch
    }
}

/**
 * Get filter properties for the given signal range.
 * @param range - Requested signal range in seconds.
 * @param sigLen - Total signal length.
 * @param channel - Channel properties.
 * @param config - Configuration properties for the biosignal in question.
 * @param filters - Active default filters to check if signal should be filtered (optional).
 * @returns Padding properties as
 * ```
 * Object<{
 *      filterLen: number // Number of filter-added datapoints
 *      filterStart: number // Signal index of filter start point
 *      filterEnd: number // Signal index of filter end point
 *      paddingStart: number // Length of possible additional padding to the start of the signal
 *      paddingEnd: number // Length of possible additional padding to the end of the signal
 *      rangeStart: number // Starting index of the requested range
 *      rangeEnd: number // Ending index of the requested range
 *      signalStart: number // Starting index of the signal data
 *      signalEnd: number // Ending index of the signal data
 *  }>
 * // Where
 * filterStart = rangeStart - filterLen // Negative if filter range extends beyond data start.
 * filterEnd = rangeEnd + filterLen // Greater than signal length if filter range exceeds signal data.
 * // Padding represents filter range that exceed actual signal data and must be ignored or complemented.
 * signalStart - paddingStart = filterStart
 * signalEnd + paddingEnd = filterEnd // or
 * (rangeStart - signalStart) + paddingStart = filterLen
 * (signalEnd - rangeStart) + paddingEnd = filterLen
 * ```
 */
export const getFilterPadding = (
    range: number[],
    sigLen: number,
    channel: BiosignalChannel,
    settings: CommonBiosignalSettings,
    filters?: BiosignalFilters,
) => {
    // If range is falsy, use the whole signal.
    const dataRange = !range || range.length !== 2 ? null
                      // Convert range from seconds to current channel datapoint indices.
                      : [
                          // If range start is between two datapoints, we need the previous point to intrapolate.
                          Math.floor(range[0]*channel.samplingRate),
                          // Same logic for range ends between two data points.
                          Math.ceil((range[1] || 0)*channel.samplingRate)
                        ]
    // Check that possible calculated range is valid.
    if (dataRange) {
        dataRange[0] = Math.max(Math.min(dataRange[0], sigLen), 0)
        dataRange[1] = Math.max(Math.min(dataRange[1], sigLen), dataRange[0])
    }
    // Apply padding to channel if it has any filters set
    let filtSize = 0
    let filtPad = [0, 0]
    if (!filters // Padding information is wanted if these are omitted.
        || shouldFilterSignal(channel, filters, settings)
    ) {
        filtSize = Math.round(channel.samplingRate*(settings.filterPaddingSeconds || 0))
        filtPad = dataRange === null
                  // Always add full padding on both ends if the whole signal is requested.
                  ? [filtSize, filtSize]
                  // Add padding for the parts that cannot be filled with actual signal data.
                  : [
                        Math.max(filtSize - dataRange[0], 0),
                        Math.max(filtSize - (sigLen - dataRange[1]), 0),
                    ]
    }
    return {
        /** Length of the filter padding in signal data points. */
        filterLen: filtSize,
        /** Starting index of the padded range; may be negative by `paddingStart` amount. */
        filterStart: dataRange ? dataRange[0] - filtSize : -filtSize,
        /** Starting index of the padded range; may exceed actual signal length by `paddingEnd` amount. */
        filterEnd:  dataRange ? dataRange[1] + filtSize : sigLen + filtSize,
        /** The amount of additional padding (e.g. zeroes) needed to add before the actual signal data. */
        paddingStart: filtPad[0],
        /** The amount of additional padding (e.g. zeroes) needed to add after the actual signal data. */
        paddingEnd: filtPad[1],
        /** Starting position of the requested range as signal data point index. */
        rangeStart: dataRange ? dataRange[0] : 0,
        /** Ending position of the requested range as signal data point index. */
        rangeEnd: dataRange ? dataRange[1] : sigLen,
        /** Starting position of the filter padded range as signal data point index. */
        signalStart: dataRange ? Math.max(dataRange[0] - filtSize, 0) : 0,
        /** Ending position of the filter padded range as signal data point index. */
        signalEnd: dataRange ? Math.min(dataRange[1] + filtSize, sigLen) : sigLen,
    }
}

/**
 * Filter an array of channels to contain only the included ones.
 * @param channels - List of channels to filter.
 * @param config - Configuration containing include and/or exclude directions as arrays of channel indices.
 * @returns Array containing the included channels.
 */
export const getIncludedChannels = <T extends Array<unknown>>(
    channels: T,
    config: { exclude?: number[], include?: number[] } = {}
): T => {
    // Filter channels, if needed.
    const included = [] as unknown as T
    // An include list is authoritative: it names the whole result, and exclude is not consulted.
    // Only when there is no include list does exclude decide. Testing `!config.exclude?.includes(i)`
    // as an alternative to the include test admits every channel whenever exclude is absent, which
    // makes an include-only config a no-op.
    for (let i=0; i<channels.length; i++) {
        const isIncluded = config.include
                           ? config.include.includes(i)
                           : !config.exclude?.includes(i)
        if (isIncluded) {
            included.push(channels[i])
        }
    }
    return included
}

/**
 * Get the scale factor that normalises a physical unit to the modality's base
 * unit. Voltages (EEG / EMG / ECG) normalise to volts. Acceleration (ACC)
 * normalises to m/s², so `'g'` maps to `9.80665` (the standard-gravity value
 * used by IMU / accelerometer vendors).
 *
 * Any unknown unit returns `1` — meaning "no scaling" — so callers that don't
 * care about unit conversion (display-only paths) keep their existing
 * behaviour.
 *
 * @param unit - Name of the physical unit of the signal.
 * @returns Scale factor for the unit.
 */
export const getSignalScale = (unit: string): number => {
    const unitLower = unit.toLowerCase()
    if (unitLower === 'uv' || unitLower === 'µv' || unitLower.startsWith('microvolt')) {
        return 1e-6
    }
    if (unitLower === 'mv' || unitLower.startsWith('millivolt')) {
        return 1e-3
    }
    if (unitLower === 'g') {
        // Standard gravity in m/s² (CODATA value). g-stored accelerometer files
        // get normalised to m/s² on decode the same way mV-stored EEG channels
        // get normalised to V.
        return 9.80665
    }
    return 1
}

/**
 * Interpolate missing datapoints in sparsely sampled signals.
 * @param signal signal as Float32Array
 * @param targetLen desired signal length (as count of datapoints)
 * @param start starting point (as a fraction of signal datapoints)
 * @param sigSR signal sampling rate
 * @param targetSR target sampling rate
 * @returns signal with interpolated datapoints as Float32Array
 *
 * @example
 * // To interpolate a 1Hz signal to 10Hz signal between 2.5 and 7.5 seconds
 * interpolateSignalValues(
 *      originalSignal = Float32Array, // Full original signal
 *      targetLen = 50, // 2.5 (incl) - 7.5 (excl)
 *      start = 2.5, // halfway between datapoints 2 and 3 (0 being the first)
 *      sigSR = 1,
 *      targetSR = 10
 * )
 */
export const interpolateSignalValues = (
    signal: Float32Array,
    targetLen: number,
    start: number,
    sigSR: number,
    targetSR: number
)=> {
    // Cannot interpolate from fewer than 2 values, so in that case just fill the array with the same value
    if (signal.length === 0) {
        const sig = new Float32Array(targetLen)
        sig.fill(0.0)
        return sig
    } else if (signal.length === 1) {
        const sig = new Float32Array(targetLen)
        sig.fill(signal[0])
        return sig
    }
    const interpolate = (a: number, b: number, v: number) => {
        return a*(1 - v) + b*v
    }
    const interpolatedSig = [] as number[]
    let floor = Math.floor(start)
    const srFactor = sigSR/targetSR
    for (let i=0; i<targetLen; i++) {
        const pos = start + i*srFactor
        if (Math.floor(pos) !== floor && signal.length > Math.floor(pos) + 1) {
            // Move the interpolation bounds to the source interval this position falls in, then
            // interpolate within it as usual. Emitting the lower bound raw instead discards the
            // fractional part on every crossing, which is exact only when the rate ratio divides
            // evenly and otherwise misplaces a sample by up to a full step.
            floor = Math.floor(pos)
        }
        if (signal[floor] === signal[floor + 1] || signal.length <= floor + 1) {
            // Both bounds are same or we're past the last datapoint
            interpolatedSig.push(signal[floor])
        } else {
            // Taken relative to the active lower bound rather than as `pos % 1`: the two agree
            // whenever the bounds track the position, and where they cannot (past the last full
            // interval) the fraction is clamped instead of extrapolating beyond the pair.
            const fraction = Math.min(1, Math.max(0, pos - floor))
            interpolatedSig.push(interpolate(signal[floor], signal[floor + 1], fraction))
        }
    }
    return new Float32Array(interpolatedSig)
}

/**
 * Check if the given signal cache parts form one continuous signal.
 * @param signalParts parts to check
 * @returns boolean
 */
export const isContinuousSignal = (...signalParts: SignalCachePart[]) => {
    const partRanges = signalParts.map((part) => {
        return { start: part.start, end: part.end, signals: [] }
    })
    return (combineAllSignalParts(...partRanges).length === 1)
}

/**
 * Map the derived channels in this montage to the signal channels of the given setup.
 * @param setup - Setup describing the data source.
 * @param config - Biosignal config of the appropriate type and channel layout properties. Expected fields are:
 * *               - `channels` SetupChannel[] - List of channels to include in the montage.
 *                 - `channelSpacing` number - Relative spacing between consecutive channels (default 1).
 *                 - `groupHeights` number[] - Relative channel height per layout group (default 1 for each).
 *                 - `groupSpacing` number - Relative spacing between consecutive groups (default 1).
 *                 - `isRaw` boolean - Is this a raw setup (default yes).
 *                 - `layout` number[] - Channel layout as number of channels per each group (default no layout).
 *                 - `yPadding` number - Relative extra padding at the ends of the y-axis (default 0).
 */
export const mapMontageChannels = (
    setup: BiosignalSetup,
    config?: {
        channels: SetupChannel[]
        channelSpacing: number
        electrodes: string[]
        groupHeights?: number[]
        groupSpacing: number
        isRaw: boolean
        layout: number[]
        yPadding: number
    }
): MontageChannel[] => {
    /**
     * Helper method for producing a prototype channel and injecting any available properties into it.
     */
    const getChannel = (props?: BiosignalChannelProperties): BiosignalChannelProperties => {
        // If visibility is set in config, use it. Otherwise hide if meta channel.
        const visible = props?.visible !== undefined ? props.visible
                        : props?.modality === 'meta' ? false : true
        const newChan = {
            name: props?.name || '--',
            label: props?.label || '',
            modality: props?.modality || '',
            laterality: props?.laterality || '',
            active: props?.active ?? NUMERIC_ERROR_VALUE,
            reference: props?.reference || [],
            averaged: props?.averaged || false,
            samplingRate: props?.samplingRate || 0,
            sampleCount: props?.sampleCount || 0,
            contralateralChannel: props?.contralateralChannel,
            scale: props?.scale || 0,
            sensitivity: props?.sensitivity || 0,
            displayRange: props?.displayRange ?? null,
            highpassFilter: props?.highpassFilter ?? null,
            lowpassFilter: props?.lowpassFilter ?? null,
            notchFilter: props?.notchFilter ?? null,
            displayPolarity: props?.displayPolarity || 0,
            offset: props?.offset || 0.5,
            visible: visible,
            unit: props?.unit || '?',
            variantOf: props?.variantOf,
        } as BiosignalChannelProperties
        return newChan
    }
    /**
     * Helper method for converting biosignal channel properties into montage channels. The result is a list whatever
     * the number of channels, since a montage of one channel is still a list of channels.
     */
    const convertToMontageChannel = (...channels: BiosignalChannelProperties[]): MontageChannel[] => {
        const montageChannels = channels.map(c => { return {...c, contralateralChannel: null } }) as MontageChannel[]
        for (let i=0; i<montageChannels.length; i++) {
            const contralateral = montageChannels.find(
                c => c.name && c.name === channels[i].contralateralChannel
            ) || null
            montageChannels[i].contralateralChannel = contralateral
        }
        return montageChannels
    }
    // Check that we have a valid setup.
    if (!setup) {
        Log.error(`Cannot map channels for montage; missing an electrode setup.`, SCOPE)
        return []
    }
    const channels = [] as BiosignalChannelProperties[]
    if (!config) {
        // Construct an 'as recorded' montage.
        for (const chan of setup.channels) {
            channels.push(
                getChannel({
                    label: chan.label,
                    name: chan.name,
                    modality: chan.modality,
                    laterality: chan.laterality,
                    active: chan.index,
                    samplingRate: chan.samplingRate,
                    contralateralChannel: chan.contralateralChannel,
                    scale: chan.scale,
                    displayPolarity: chan.displayPolarity,
                    unit: chan.unit,
                    variantOf: chan.variantOf,
                })
            )
        }
        calculateSignalOffsets(channels)
        // Find contralateral channels and convert into montage channel type.
        return convertToMontageChannel(...channels)
    } else {
        // This method makes alterations to the configuration object so clone it to avoid side effects.
        const configClone = deepClone(config)
        if (!configClone) {
            Log.error(`Cannot map montage channels; configuration is not a serializable object.`, SCOPE)
            return []
        }
        config = configClone
    }
    const channelMap: { [name: string]: SetupChannel | null } = {}
    // First map names to correct channel indices.
    name_loop:
    for (const lbl of config.electrodes) {
        for (const sChan of setup.channels) {
            if (lbl === sChan.name) {
                if (lbl.includes('__proto__')) {
                    Log.warn(`Channel label ${lbl} contains insecure field '_proto__', channel was ignored.`, SCOPE)
                    continue
                }
                channelMap[lbl] = sChan
                continue name_loop
            }
        }
        channelMap[lbl] = null // Not found.
    }
    // Next, map active and reference electrodes to correct signal channels.
    config_loop:
    for (const chan of config.channels) {
        // Check that all active channels can be found and have compatible properties.
        let actSR = 0
        let actUnit = ''
        let active = null as number | DerivedChannelProperties | null
        for (const actProps of Array.isArray(chan.active) ? chan.active : [chan.active]) {
            const actIdx = Array.isArray(actProps) ? actProps[0] : actProps
            const actChan = channelMap[actIdx]
            if (actChan === null || actChan === undefined) {
                channels.push(
                    getChannel({
                        label: chan.label,
                        modality: chan.modality,
                        name: chan.name,
                    })
                )
                continue config_loop
            }
            // Check modalities.
            if (actChan.modality !== chan.modality) {
                Log.warn(
                    `Channel '${actChan.name}' has modality '${actChan.modality}' ` +
                    `but montage channel '${chan.label}' has modality '${chan.modality}'.`,
                SCOPE)
                continue config_loop
            }
            // Check sampling rates.
            if (actSR && actSR !== actChan.samplingRate) {
                Log.warn(
                    `Channel '${actChan.name}' has sampling rate '${actChan.samplingRate}' but at least one of the ` +
                    `active channels in montage channel '${chan.label}' has sampling rate '${actSR}'.`,
                SCOPE)
                continue config_loop
            } else if (actSR && chan.samplingRate && actSR !== chan.samplingRate) {
                Log.warn(
                    `Channel '${actChan.name}' has sampling rate '${actChan.samplingRate}' but montage channel ` +
                    `'${chan.label}' has sampling rate '${chan.samplingRate}'.`,
                SCOPE)
                continue config_loop
            } else if (!actSR) {
                // Set the sampling rate for the first active channel.
                actSR = actChan.samplingRate || 0
            }
            // Check units.
            if (actUnit && actUnit !== actChan.unit) {
                Log.warn(
                    `Channel '${actChan.name}' has unit '${actChan.unit}' but at least of of the active channels ` +
                    `in montage channel' ${chan.label}' has unit '${actUnit}'.`,
                SCOPE)
                continue config_loop
            } else if (chan.unit && actChan.unit && chan.unit !== actChan.unit) {
                Log.warn(
                    `Channel '${actChan.name}' has unit '${actChan.unit}' but montage channel ` +
                    `'${chan.label}' has unit '${chan.unit}'.`,
                SCOPE)
                continue config_loop
            } else if (!actUnit && actChan.unit) {
                // Set the unit for the first active channel.
                actUnit = actChan.unit
            }
            if (Array.isArray(chan.active)) {
                // If active is an array, store the channel index and its properties.
                if (active === null) {
                    // Create a new active channel array.
                    active = Array.isArray(actProps) ? [[actChan.index, actProps[1]]] : [actChan.index]
                } else if (Array.isArray(active)) {
                    // If active is an array, add the new channel to it.
                    if (Array.isArray(actProps)) {
                        active.push([actChan.index, actProps[1]])
                    } else {
                        active.push(actChan.index)
                    }
                }
            } else {
                // If active is not an array, just set it to the current channel.
                active = actChan.index
            }
            // Replace possibly empty properties from the source channel if there is only one active source.
            if (!Array.isArray(actProps)) {
                chan.laterality ||= actChan.laterality
                chan.polarity ||= actChan.displayPolarity
                chan.samplingRate ||= actChan.samplingRate
                chan.scale ||= actChan.scale
                chan.unit ||= actChan.unit
            }
        }
        const refs = [] as DerivedChannelProperties
        if (chan.reference.length) {
            for (const ref of chan.reference) {
                // Check that all reference channels can be found and have the right sampling rate.
                const refIdx = Array.isArray(ref) ? ref[0] : ref
                // Store this in a separate const to avoid Typescript linter errors.
                const refChan = channelMap[refIdx]
                if (refChan === null || refChan === undefined) {
                    // A setup serves recordings that carry only part of its array, so a reference the recording
                    // lacks is routine rather than a fault, the same as a missing active channel.
                    Log.debug(
                        `Reference channel ${refIdx} for montage channel ${chan.label} not found in setup.`,
                    SCOPE)
                    continue
                }
                if (refChan.modality !== chan.modality) {
                    Log.warn(
                        `Reference channel ${refChan.name} has modality ${refChan.modality} ` +
                        `but montage channel ${chan.label} has modality ${chan.modality}.`,
                    SCOPE)
                    continue
                }
                if (refChan.samplingRate && refChan.samplingRate !== actSR) {
                    Log.warn(
                        `Reference channel ${refChan.name} has sampling rate ${refChan.samplingRate} ` +
                        `but montage channel ${chan.label} has active channel sampling rate ${actSR}.`,
                    SCOPE)
                    continue
                }
                refs.push(Array.isArray(ref) ? [refChan.index, ref[1]] : refChan.index)
            }
            if (!refs.length) {
                // Not a single reference channel found.
                channels.push(
                    getChannel({
                        label: chan.label,
                        name: chan.name,
                    })
                )
            } else {
                // Construct the channel.
                channels.push(
                    getChannel({
                        label: chan.label,
                        name: chan.name,
                        modality: chan.modality,
                        laterality: chan.laterality,
                        active: active ?? undefined,
                        reference: refs,
                        averaged: chan.averaged,
                        samplingRate: chan.samplingRate || actSR,
                        contralateralChannel: chan.contralateralChannel,
                        scale: chan.scale,
                        sensitivity: chan.sensitivity,
                        displayRange: chan.displayRange,
                        highpassFilter: chan.highpassFilter,
                        lowpassFilter: chan.lowpassFilter,
                        notchFilter: chan.notchFilter,
                        displayPolarity: chan.polarity,
                        unit: chan.unit || actUnit,
                    })
                )
            }
        } else {
            // This is an as-recorded channel without a reference.
            channels.push(
                getChannel({
                    label: chan.label,
                    name: chan.name,
                    modality: chan.modality,
                    laterality: chan.laterality,
                    active: active ?? undefined,
                    samplingRate: actSR,
                    contralateralChannel: chan.contralateralChannel,
                    scale: chan.scale,
                    sensitivity: chan.sensitivity,
                    displayRange: chan.displayRange,
                    highpassFilter: chan.highpassFilter,
                    lowpassFilter: chan.lowpassFilter,
                    notchFilter: chan.notchFilter,
                    displayPolarity: chan.polarity,
                    unit: chan.unit || actUnit,
                })
            )
        }
    }
    // A montage channel whose active channel has a kept variant in the setup gains a second channel derived the same
    // way from the variant, drawn over it. A reference with a variant of its own is taken from that variant, so the
    // pair differ by the version alone; of several variants of one channel the first in the setup is used.
    const variantOf = (setupChannel: SetupChannel) => {
        return setup.channels.find(sc => sc.variantOf !== undefined && sc.variantOf === setupChannel.name)
    }
    const variantChannels = [] as BiosignalChannelProperties[]
    for (const chan of channels) {
        if (chan.variantOf || chan.active === NUMERIC_ERROR_VALUE) {
            continue
        }
        // Resolve the primary active electrode index (first active if derived from multiple).
        const activeEntry = Array.isArray(chan.active) ? chan.active[0] : chan.active
        const activeIdx = Array.isArray(activeEntry) ? activeEntry[0] : activeEntry
        if (typeof activeIdx !== 'number' || activeIdx === NUMERIC_ERROR_VALUE) {
            continue
        }
        const primarySetupChan = setup.channels.find(sc => sc.index === activeIdx)
        const variantSetupChan = primarySetupChan && !primarySetupChan.variantOf
                                 ? variantOf(primarySetupChan) : undefined
        if (!variantSetupChan) {
            continue
        }
        const variantRef = [] as DerivedChannelProperties
        for (const ref of ((chan.reference || []) as DerivedChannelProperties)) {
            const refIdx = Array.isArray(ref) ? ref[0] : ref
            const refSetupChan = setup.channels.find(sc => sc.index === refIdx)
            const refVariant = refSetupChan ? variantOf(refSetupChan) : undefined
            if (refVariant) {
                variantRef.push(Array.isArray(ref) ? [refVariant.index, ref[1]] : refVariant.index)
            } else {
                variantRef.push(ref)
            }
        }
        variantChannels.push(getChannel({
            label: chan.label,
            name: `${chan.name}:${variantSetupChan.name}`,
            modality: chan.modality,
            laterality: chan.laterality,
            active: variantSetupChan.index,
            reference: variantRef,
            averaged: chan.averaged,
            samplingRate: chan.samplingRate,
            scale: chan.scale,
            displayPolarity: chan.displayPolarity,
            unit: chan.unit,
            variantOf: chan.name,
        }))
    }
    channels.push(...variantChannels)
    // Calculate signal offsets for the loaded channels.
    calculateSignalOffsets(
        channels,
        {
            channelSpacing: config.channelSpacing || 1,
            groupHeights: config.groupHeights || [],
            groupSpacing: config.groupSpacing || 1,
            isRaw: false,
            layout: config.layout || [],
            yPadding: config.yPadding || 1,
        }
    )
    return convertToMontageChannel(...channels)
}

/**
 * Maps given signals to corresponding sampling rates.
 * @param signals - Signals as Float32Array.
 * @param channels - Montage channels.
 * @returns ```
 * { data: signals[i], samplingRate: channelSamplingRate[i] }
 * ```
 */
export const mapSignalsToSamplingRates = (signals: Float32Array[], channels: BiosignalChannel[]) => {
    let i = 0
    return signals.map((sig) => {
        return { data: sig, samplingRate: channels[i++]?.samplingRate || 0 }
    })
}

/**
 * Mark the kept variants among the channels a source lists. A channel that `variants` names takes `variantOf` and the
 * label, laterality and modality of the channel it is a variant of, since it is that channel in another version. A
 * name that is not among the channels, a channel named as a variant of itself or of another variant, and a variant
 * of a channel the source does not list are left as they are.
 * @param channels - Channels as the source lists them.
 * @param variants - Kept variants by name, each with the name of its channel; see `ConfigStudyLoader.channelVariants`.
 * @returns The channels in their order, a marked channel as a copy.
 */
export const markChannelVariants = <T extends { label: string, laterality?: string, modality?: string, name: string }>(
    channels: T[],
    variants?: Record<string, string> | null
): (T & { variantOf?: string })[] => {
    if (!variants || typeof variants !== 'object') {
        return channels
    }
    return channels.map((chan) => {
        const target = Object.hasOwn(variants, chan.name) ? variants[chan.name] : undefined
        if (typeof target !== 'string' || target === chan.name || Object.hasOwn(variants, target)) {
            return chan
        }
        const primary = channels.find(c => c.name === target)
        if (!primary) {
            return chan
        }
        return {
            ...chan,
            label: primary.label,
            laterality: primary.laterality,
            modality: primary.modality,
            variantOf: primary.name,
        }
    })
}

/**
 * Check which part of the range in a given signal cache part is not already covered by the given set of already cached
 * signal parts.
 * This method does not check the already cached parts for overlap.
 * @param partToCheck part to check the not cached range of
 * @param cachedParts already cached signal parts
 * @return SignalCacheParts with the range and signal data adjusted
 */
export const partsNotCached = (partToCheck: SignalCachePart, ...cachedParts: SignalCachePart[]): SignalCachePart[] => {
    const notCached = [{ start: partToCheck.start, end: partToCheck.end }] as SignalCachePart[]
    for (const cached of cachedParts.sort((a, b) => a.start - b.start)) {
        // First check if the entire part has already been cached.
        if (cached.start <= partToCheck.start && cached.end >= partToCheck.end) {
            return []
        }
        for (let i=0; i<notCached.length; i++) {
            const part = notCached[i]
            if (cached.start <= part.start && cached.end >= part.end) {
                // Entire part has already been cached, remove it.
                notCached.splice(i, 1)
                if (!notCached.length) {
                    // Nothing left to check.
                    return notCached
                }
                i--
            } else if (cached.start > part.start && cached.end < part.end) {
                // A portion in the middle has been already cached, so split the part in two.
                const partToSplit = notCached.splice(i, 1)[0]
                const firstPart = {
                    start: partToSplit.start,
                    end: cached.start,
                    signals: []
                } as SignalCachePart
                notCached.push(firstPart)
                const secondPart = {
                    start: cached.end,
                    end: partToSplit.end,
                    signals: []
                } as SignalCachePart
                notCached.push(secondPart)
            } else if (cached.end < part.end && cached.end > part.start) {
                // End of the part has not been cached.
                part.start = cached.end
            } else if (cached.start > part.start && cached.start < part.end) {
                // Start of the part has not been cached.
                part.end = cached.start
            }
        }
    }
    // Finally, add actual signal data to notCached parts.
    for (const part of notCached) {
        for (const sig of partToCheck.signals) {
            if (!part.signals) {
                part.signals = []
            }
            part.signals.push({
                data: sig.data.slice(
                    Math.round((part.start - partToCheck.start)*sig.samplingRate),
                    Math.round((part.end - partToCheck.start)*sig.samplingRate)
                ),
                samplingRate: sig.samplingRate
            })
        }
    }
    return notCached
}

/**
 * Resample a given signal to target length. Utilizes the Largest-Triangle-Three-Buckets algorithm.
 *
 * **Note**: This method can currently only downsample signals.
 * @param signal - Original signal to resample.
 * @param targetLen - Desired length (number of samples) for the signal; must be less than original signal length.
 * @returns Float32Array with the original signal resampled to target length.
 */
export const resampleSignal = (signal: Float32Array, targetLen: number) => {
    if (targetLen > signal.length) {
        Log.error(`Cannot resample to a higher sampling rate.`, SCOPE)
        return signal
    }
    let i = 0
    const data = [] as { x: number, y: number}[]
    for (const sample of signal) {
        data.push({ x: i, y: sample})
        i++
    }
    return Float32Array.from(
        (LTTB(data, targetLen) as unknown as Array<{ y: number }>).map((p) => p.y)
    )
}

/**
 * Resolve the epoch length a trend should compute at, in seconds.
 *
 * A configured `epochLength` above zero is returned unchanged, whatever the recording length: that
 * value came from a deployment's configuration or from the user's own settings panel, and a
 * derivation that overrode it would leave no way to pin an epoch length at all. Zero is the request
 * to derive one, and {@link TrendEpochScaling} answers it — the longer of the matching fixed step
 * and the target-driven length, so the target takes over exactly when it starts asking for coarser
 * epochs than the last step does.
 *
 * A recording of unknown length resolves to the longest step. The strip is coarse in that case,
 * which is visible; resolving to the shortest step instead would be an unbounded per-epoch
 * computation over a recording that might turn out to be a week long, which is not.
 * @param recordingDuration - Total length of the recording in seconds.
 * @param config - The trend's settings. A missing one, or a scaling with no steps, resolves to 0 — there is nothing to compute against and the caller should skip the trend.
 * @returns Epoch length in seconds, or 0 when neither a configured value nor a usable scaling is available.
 */
export const resolveTrendEpochLength = (
    recordingDuration: number,
    config: { epochLength?: number, epochScaling?: TrendEpochScaling } | undefined | null
): number => {
    if (config?.epochLength && config.epochLength > 0) {
        return config.epochLength
    }
    const scaling = config?.epochScaling
    if (!scaling?.steps?.length) {
        Log.warn(`Cannot derive a trend epoch length without a scaling ladder.`, SCOPE)
        return 0
    }
    // Sorted rather than trusted: the ladder is configuration, and a deployment merging a step into
    // it has no way to know the array is order-dependent.
    const ascending = [...scaling.steps].sort((a, b) => a.fromDuration - b.fromDuration)
    // The longest epoch any step names, not the last one's: nothing requires a ladder to lengthen
    // as it goes, and the fallback below has to be the cheap end whatever order the steps are in.
    const longestStep = Math.max(...ascending.map(step => step.epochLength))
    if (!(recordingDuration > 0)) {
        Log.warn(`Deriving a trend epoch length for a recording of unknown length.`, SCOPE)
        return longestStep
    }
    let stepLength = ascending[0].epochLength
    for (const step of ascending) {
        if (recordingDuration < step.fromDuration) {
            break
        }
        stepLength = step.epochLength
    }
    const quantum = scaling.targetQuantum
    if (!(scaling.targetEpochs > 0) || !(quantum > 0)) {
        return stepLength
    }
    // Snapped down, so the epoch count lands at or above the target rather than below it.
    const targeted = Math.floor(recordingDuration/scaling.targetEpochs/quantum)*quantum
    return Math.max(stepLength, targeted)
}

/**
 * Resolve the step between the starts of consecutive trend epochs, in seconds.
 *
 * A step shorter than the epoch length makes the epochs overlap: each still covers `epochLength` seconds, so the
 * frequency resolution of a spectral trend is unchanged, while the trend gains a value every `step` seconds. Empty,
 * zero, negative or non-numeric input means "no overlap" and resolves to the epoch length, since that is what anyone
 * clearing the field expects. A step longer than the epoch would leave signal between epochs that no epoch covers,
 * so it resolves to the epoch length as well, with a warning.
 * @param epochLength - Resolved epoch length in seconds.
 * @param step - Configured step in seconds.
 * @returns Step in seconds, above zero and at most `epochLength`.
 */
export const resolveTrendEpochStep = (epochLength: number, step: unknown): number => {
    if (typeof step !== 'number' || !Number.isFinite(step) || step <= 0) {
        return epochLength
    }
    if (step > epochLength) {
        Log.warn(`Trend epoch step ${step}s exceeds the epoch length ${epochLength}s; using the epoch length.`, SCOPE)
        return epochLength
    }
    return step
}

/**
 * Count the trend epochs with which a recording of `totalDuration` seconds is covered.
 *
 * Epoch `i` covers `[i * step, i * step + epochLength)`. Epochs are placed while they reach less than one step past
 * the end, so the last one may be partial by less than a step — which, with no overlap, is the familiar partial final
 * epoch of `ceil(totalDuration / epochLength)`. A recording shorter than one epoch still gets a single partial epoch.
 * @param totalDuration - Recording length in seconds.
 * @param epochLength - Epoch length in seconds.
 * @param step - Step between epoch starts in seconds, as resolved by {@link resolveTrendEpochStep}.
 */
export const trendEpochCount = (totalDuration: number, epochLength: number, step: number): number => {
    if (!(totalDuration > 0) || !(epochLength > 0) || !(step > 0)) {
        return 0
    }
    return Math.max(1, Math.ceil((totalDuration - epochLength + step) / step - TREND_EPSILON))
}

/**
 * The epochs a computation over `range` covers, as `[first, end)` epoch indices.
 *
 * The range is in seconds of signal: an epoch belongs to it when it ends after `range[0]` and no later than
 * `range[1]`, so consecutive ranges `[a, b]`, `[b, c]` compute every epoch once and none twice. A range reaching the
 * end of the recording also takes the final, possibly partial, epochs {@link trendEpochCount} places there.
 * @param range - `[start, end]` in seconds.
 * @param totalDuration - Recording length in seconds.
 * @param epochLength - Epoch length in seconds.
 * @param step - Step between epoch starts in seconds.
 */
export const trendEpochRange = (
    range: [number, number],
    totalDuration: number,
    epochLength: number,
    step: number,
): [number, number] => {
    const count = trendEpochCount(totalDuration, epochLength, step)
    const [start, end] = range
    const first = start > 0 ? Math.max(0, Math.floor((start - epochLength) / step + TREND_EPSILON) + 1) : 0
    const last = end >= totalDuration
        ? count
        : Math.min(count, Math.max(0, Math.floor((end - epochLength) / step + TREND_EPSILON) + 1))
    return [Math.min(first, last), last]
}

/**
 * The end, in seconds, of the last whole trend epoch that fits within `cachedEnd` seconds of signal, or 0 when not
 * even the first one does. A computation extended up to this point never computes an epoch from partial signal.
 * @param cachedEnd - End of the signal available, in seconds.
 * @param epochLength - Epoch length in seconds.
 * @param step - Step between epoch starts in seconds.
 */
export const trendCoveredEnd = (cachedEnd: number, epochLength: number, step: number): number => {
    if (!(cachedEnd >= epochLength) || !(step > 0)) {
        return 0
    }
    return Math.floor((cachedEnd - epochLength) / step + TREND_EPSILON) * step + epochLength
}

/**
 * The start of a computation range, in the epoch-end terms {@link trendEpochRange} reads, whose first epoch is the
 * first one starting within the signal available from `cachedStart` seconds: the end of the epoch before it, or 0
 * when that first epoch is epoch 0.
 * @param cachedStart - Start of the signal available, in seconds.
 * @param epochLength - Epoch length in seconds.
 * @param step - Step between epoch starts in seconds.
 */
export const trendCoveredStart = (cachedStart: number, epochLength: number, step: number): number => {
    if (!(cachedStart > 0) || !(step > 0)) {
        return 0
    }
    const first = Math.ceil(cachedStart / step - TREND_EPSILON)
    return first > 0 ? (first - 1) * step + epochLength : 0
}

/**
 * A helper method to determine if the signal on the given `channel` should be filtered or not.
 * @param channel - Channel containing the signal.
 * @param defaultFilters - Default filters for this recording.
 * @param settings - Settings for the recording type.
 * @returns True/false.
 */
export const shouldFilterSignal = (
    channel: BiosignalChannel,
    defaultFilters: BiosignalFilters,
    settings: CommonBiosignalSettings
) => {
    return Object.values(getChannelFilters(channel, defaultFilters, settings)).some(v => {
        if (Array.isArray(v)) {
            // There are bandreject filters to apply.
            return v.length > 0
        }
        // There is a highpass, lowpass or notch filter to apply.
        return v > 0
    })
}

/**
 * Check if the given channel should be displayed on the trace.
 * @param channel - The channel to check.
 * @param useRaw - Consider the montage to contain raw signals.
 * @param config - Additional configuration, specifically:
 *                 - `showHiddenChannels` boolean - Show an empty space where a hidden channel should be.
 *                 - `showMissingChannels` boolean - Show an empty space where a missing channel should be.
 */
export const shouldDisplayChannel = (
    channel: BiosignalChannelProperties | MontageChannel | null,
    useRaw: boolean,
    config?: {
        showHiddenChannels: boolean
        showMissingChannels: boolean
    }
) => {
    if (!channel || !channel.modality || channel.modality === 'meta') {
        return false
    } else if (useRaw) {
        return true
    } else if (channel.active === NUMERIC_ERROR_VALUE && !config?.showMissingChannels) {
        return false
    } else if (!channel.visible && !config?.showHiddenChannels) {
        return false
    }
    return true
}
