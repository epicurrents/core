/**
 * Base class for biosignal trends.
 * @package    epicurrents/core
 * @copyright  2026 Sampsa Lohi
 * @license    Apache-2.0
 */

import type {
    BiosignalTrendEpoch,
    BiosignalDownsamplingMethod,
    BiosignalTrend,
    BiosignalTrendDerivation,
    BiosignalTrendService,
} from '#types'
import { Log } from 'scoped-event-log'
import GenericAsset from '#assets/GenericAsset'
import { resolveTrendEpochStep } from '#util/signal'

const SCOPE = 'GenericBiosignalTrend'

export default class GenericBiosignalTrend extends GenericAsset implements BiosignalTrend {

    /** For pdBSI trends: integration band `[hp, lp]` in Hz. */
    protected _band: [number, number] | undefined = undefined
    protected _cancelTrend: (() => void) | null = null
    /**
     * The ranges computed so far, sorted and with touching ranges merged, in the epoch-end terms a computation range
     * is given in: a range `[a, b]` holds every epoch ending after `a` and at or before `b`. A full-recording
     * (no-range) run records `[0, Number.MAX_SAFE_INTEGER]`.
     */
    protected _computedRanges = [] as [number, number][]
    /** Incremented on every new computeTrend call so stale callbacks from a
     *  cancelled computation are silently discarded. */
    protected _computeVersion = 0
    /** True while computeTrend is running; prevents overlapping computations. */
    protected _computing = false
    /** For ratio trends: denominator band `[hp, lp]` in Hz. */
    protected _denominatorBand: [number, number] | undefined = undefined
    protected _derivation: BiosignalTrendDerivation
    protected _downsamplingMethod: BiosignalDownsamplingMethod = 'average'
    protected _epochLength = 0
    protected _epochStep = 0
    /** For spectrogram trends: number of frequency bins per epoch. */
    protected _frequencyBins: number | undefined = undefined
    protected _label: string
    /** For spectrogram trends: upper frequency limit passed to the processor. */
    protected _maxFreqHz: number | undefined = undefined
    /** For ratio trends: numerator band `[hp, lp]` in Hz. */
    protected _numeratorBand: [number, number] | undefined = undefined
    protected _samplingRate: number
    /** Null for externally-loaded trends that bypass the computation service. */
    protected _service: BiosignalTrendService | null
    protected _signal: number[] = []

    constructor (
            name: string,
            label: string,
            derivation: BiosignalTrendDerivation,
            service: BiosignalTrendService | null,
            options: { epochLength: number, samplingRate: number } & Partial<BiosignalTrend> = { epochLength: 0, samplingRate: 0 }
    ) {
        super(name, 'trend')
        this._derivation = derivation
        this._epochLength = options.epochLength
        this._epochStep = resolveTrendEpochStep(options.epochLength, options.epochStep)
        this._label = label
        this._samplingRate = options.samplingRate
        this._service = service
        if (options.downsamplingMethod !== undefined) {
            this._downsamplingMethod = options.downsamplingMethod
        }
        // Subclasses that resolve their derivation after construction (e.g. EegTrend via
        // tryResolveDerivation) must call _registerWithService() once the derivation is set.
        // Only call it here when channels are already populated (direct construction with a
        // fully specified derivation). Skip entirely for externally-loaded trends (no service).
        if (service && derivation.sourceChannels.length) {
            this._registerWithService()
        }
    }

    get computedRanges () {
        return this._computedRanges.map(r => [...r])
    }
    get computedUpToSec () {
        const first = this._computedRanges[0]
        return first && first[0] <= 0 ? first[1] : 0
    }
    get derivation () {
        return this._derivation
    }
    get downsamplingMethod () {
        return this._downsamplingMethod
    }
    get epochLength () {
        return this._epochLength
    }
    get epochStep () {
        return this._epochStep
    }
    get frequencyBins () {
        return this._frequencyBins
    }
    get label () {
        return this._label
    }
    get samplingRate () {
        return this._samplingRate
    }
    get signal () {
        return this._signal
    }

    /**
     * Record `[start, end]` as computed, merging it with the ranges it overlaps or touches.
     * @param start - Start of the range in seconds, in epoch-end terms.
     * @param end - End of the range in seconds.
     */
    protected _addComputedRange (start: number, end: number) {
        if (!(end > start)) {
            return
        }
        const merged = [] as [number, number][]
        let range: [number, number] = [start, end]
        for (const computed of this._computedRanges) {
            if (computed[1] < range[0] || computed[0] > range[1]) {
                merged.push(computed)
            } else {
                range = [Math.min(range[0], computed[0]), Math.max(range[1], computed[1])]
            }
        }
        merged.push(range)
        merged.sort((a, b) => a[0] - b[0])
        this._computedRanges = merged
    }

    /**
     * Send `setupTrend` to the service with the current derivation. Call this once the
     * derivation channels are fully resolved (e.g. after `tryResolveDerivation` succeeds).
     * Guarded by the caller — only called when `_service` is non-null.
     */
    protected _registerWithService () {
        this._service!.setupTrend(
            this._name,
            this._derivation,
            this._samplingRate,
            this._epochLength,
            {
                downsamplingMethod: this._downsamplingMethod,
                maxFreqHz: this._maxFreqHz,
                numeratorBand: this._numeratorBand,
                denominatorBand: this._denominatorBand,
                band: this._band,
                epochStep: this._epochStep,
            },
        ).then(() => {
            Log.debug(`Trend '${this._name}' registered with service.`, SCOPE)
        }).catch((error: unknown) => {
            Log.error(`Error registering trend '${this._name}': ${error}`, SCOPE)
        })
    }

    cancelTrendComputation () {
        if (this._cancelTrend) {
            this._cancelTrend()
        } else {
            Log.debug(`No ongoing computation to cancel for trend '${this._name}'.`, SCOPE)
        }
        // Increment the version so the cancelled computation's catch block sees it as
        // superseded and does NOT log a spurious error — cancellation is expected.
        this._computeVersion++
        this._computing = false
    }

    /**
     * Run the trend computation through the service. Each epoch's result is spliced into
     * {@link signal} at its absolute epoch-index position and emitted as a `'trend-epoch'`
     * event. When all epochs are done a `'trend-complete'` event is emitted.
     *
     * Calling with a `range` computes the epochs ending within it and keeps every other result,
     * so ranges can be computed in any order and a range skipped earlier can be filled in later;
     * {@link uncomputedWithin} tells what is left. Calling with no range resets the buffer and
     * recomputes from the beginning. A computation that stops short, at signal not readable yet,
     * records the part it reached.
     *
     * Concurrent calls are silently dropped — the running computation must finish (or be
     * cancelled) before the next one starts.
     *
     * A no-op for externally-loaded trends (no service); use {@link loadSignal} instead.
     * @param range - Optional `[start, end]` in seconds; defaults to the entire recording.
     */
    async computeTrend (range?: number[]) {
        if (!this._service) {
            Log.debug(`Trend '${this._name}' has no service; use loadSignal() to supply data.`, SCOPE)
            return
        }
        if (this._computing) {
            Log.debug(`Trend '${this._name}' already computing; skipping concurrent request.`, SCOPE)
            return
        }
        this._computing = true
        const version = ++this._computeVersion
        if (!range) {
            // Full recompute: clear any stale data from a previous run.
            this._signal.length = 0
            this._computedRanges = []
        }
        const compute = this._service.computeTrend(this._name, range)
        // Store cancel function locally so the finally block can check identity —
        // if a newer computation has replaced _cancelTrend, this one was superseded.
        const myCancel = compute.cancel
        this._cancelTrend = myCancel
        compute.onEpochReady((epoch: BiosignalTrendEpoch) => {
            // Discard stale results from a computation that was cancelled and replaced.
            if (version !== this._computeVersion) {
                return
            }
            const { signal, epochIndex } = epoch
            // Direct element assignment instead of splice. splice() on a large sparse
            // array (common for spectrogram trends) runs in O(dictionary entries) in V8
            // dictionary mode, growing with every epoch. Direct assignment is O(1) per
            // element regardless of array size.
            const base = epochIndex * signal.length
            for (let k = 0; k < signal.length; k++) {
                this._signal[base + k] = signal[k]
            }
            // Forwarded whole, so a listener sees every qualification the processor recorded —
            // including ones added after this was written.
            this.dispatchPayloadEvent('trend-epoch', epoch)
        })
        let outcome: 'trend-complete' | 'trend-error' | null = null
        try {
            const stoppedAt = await compute.result
            if (version === this._computeVersion) {
                // A computation that stopped short at signal not yet readable reports where; the rest is computed by
                // a later call.
                const start = range?.[0] ?? 0
                const reached = stoppedAt ?? range?.[1] ?? Number.MAX_SAFE_INTEGER
                this._addComputedRange(start, reached)
                Log.debug(`Trend '${this._name}' computation complete (${start}s to ${reached}s).`, SCOPE)
                outcome = 'trend-complete'
            }
        } catch (error: unknown) {
            if (version === this._computeVersion) {
                Log.error(`Trend '${this._name}' computation interrupted: ${error}`, SCOPE)
                outcome = 'trend-error'
            }
        } finally {
            // Only clear shared state if this computation is still the active one.
            if (this._cancelTrend === myCancel) {
                this._cancelTrend = null
                this._computing = false
            }
        }
        // Announced only once the computation no longer holds the trend: dispatch is synchronous, and a listener
        // that answers 'trend-complete' by computing the next range would otherwise be dropped as concurrent.
        if (outcome) {
            this.dispatchEvent(outcome)
        }
    }

    /**
     * Load pre-computed signal data into this trend, bypassing the computation service.
     * Replaces any existing signal data and emits `trend-complete`.
     * @param signal      - Flat signal array in the layout expected by the trend's renderer.
     * @param epochLength - Duration of each epoch in seconds.
     * @param epochStep - Seconds between epoch starts; defaults to `epochLength`.
     */
    loadSignal (signal: number[], epochLength: number, epochStep?: number) {
        this._epochLength = epochLength
        this._epochStep = resolveTrendEpochStep(epochLength, epochStep)
        this._signal.length = 0
        this._signal.push(...signal)
        Log.debug(`Trend '${this._name}' loaded ${signal.length} signal values externally.`, SCOPE)
        this.dispatchEvent('trend-complete')
    }

    uncomputedWithin (range: number[]) {
        let start = range[0]
        for (const computed of this._computedRanges) {
            if (computed[1] <= start) {
                continue
            }
            if (computed[0] > start) {
                break
            }
            start = computed[1]
        }
        if (!(start < range[1])) {
            return null
        }
        const next = this._computedRanges.find(computed => computed[0] > start)
        return [start, next ? Math.min(next[0], range[1]) : range[1]]
    }
}
