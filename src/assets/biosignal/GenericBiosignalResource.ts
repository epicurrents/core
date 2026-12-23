/**
 * Generic biosignal resource.
 * This class serves only as as superclass for more spesific biosignal classes.
 * @package    epicurrents/core
 * @copyright  2022 Sampsa Lohi
 * @license    Apache-2.0
 */

import { AssetEvents, ResourceEvents } from '#events'
import {
    combineSignalParts,
    getIncludedChannels,
    shouldDisplayChannel,
} from '#util/signal'
import { nullPromise } from '#util/general'
import { shiftMutexProperties } from '#util/worker'
import GenericResource from '#assets/GenericResource'
import { DEFAULT_KEY, INDEX_NOT_ASSIGNED } from '#util/constants'
import type {
    AnnotationLabel,
    PropertyChangeContext,
} from '#types/application'
import type {
    AnnotationLabelTemplate,
    AnnotationEventTemplate,
    AnnotationSet,
    AnnotationSetTemplate,
    BiosignalCacheDerivationSlot,
    BiosignalFilters,
    BiosignalAnnotationEvent,
    BiosignalCursor,
    BiosignalDataService,
    BiosignalFilterType,
    BiosignalMontage,
    BiosignalResource,
    BiosignalSetup,
    BiosignalTrend,
    DerivedChannelProperties,
    SetupDerivation,
    SignalDataCache,
    SignalInterruption,
    SignalInterruptionMap,
    SignalPart,
    SourceChannel,
    StoredAnnotationSet,
    VideoAttachment,
} from '#types/biosignal'
import type {
    CommonBiosignalSettings,
    ConfigChannelFilter,
    ConfigSchema,
    ResourceConfig,
} from '#types/config'
import type {
    MemoryManager,
    SignalCachePart,
    SignalCacheResponse,
    SignalRequest,
} from '#types/service'
import type { StudyContext } from '#types/study'
import Log from 'scoped-event-log'
import type { BufferRangeMove, MutexExportProperties } from 'asymmetric-io-mutex'

/**
 * Configuration schema for the biosignal resources.
 */
const CONFIG_SCHEMA = {
    context: 'biosignal_resource',
    fields: [
        // Properties that can be modified with an external config.
        {
            name: 'interruptions',
            type: 'array',
        },
        {
            name: 'modality',
            type: 'string',
        },
        {
            name: 'name',
            type: 'string',
        },
        {
            name: 'startTime',
            nullable: true,
            type: 'date',
        },
        {
            name: 'timebase',
            type: 'number',
        },
        {
            name: 'timebaseUnit',
            type: 'string',
        },
        {
            name: 'totalDuration',
            type: 'number',
        },
        {
            name: 'viewStart',
            type: 'number',
        },
    ],
    name: 'Biosignal resource configuration',
    type: 'epicurrents_configuration',
    version: '1.0',
} as ConfigSchema

const SCOPE = 'GenericBiosignalResource'

/** The set every resource starts with: empty, visible and open to edits. */
function _defaultAnnotationSet (): StoredAnnotationSet {
    return { events: [], id: DEFAULT_KEY, label: '', labels: [], locked: false, visible: true }
}

/**
 * Do two events carry the same codes: the same standards, each with the same value. An event made from a class
 * template may carry its codes as an empty array, which reads as no codes.
 */
function _sameCodes (a?: BiosignalAnnotationEvent['codes'], b?: BiosignalAnnotationEvent['codes']) {
    const entriesOf = (codes?: BiosignalAnnotationEvent['codes']) => {
        return codes && !Array.isArray(codes) ? Object.entries(codes) : []
    }
    const left = entriesOf(a)
    const right = new Map(entriesOf(b))
    return left.length === right.size && left.every(([standard, value]) => right.get(standard) === value)
}

/**
 * Returns true when `value` is a `PropertyChangeContext` (or `null`) rather
 * than an annotation item.  Used by the overloaded mutation methods to detect
 * whether the caller is passing an optional context as the first argument.
 *
 * The check relies on the fact that none of the annotation types
 * (`BiosignalAnnotationEvent`, `AnnotationLabel`, `AnnotationEventTemplate`,
 * `string`, `number`) carry a `source`, `callback`, or `event` own-property.
 */
function _isPropertyChangeContext (value: unknown): value is PropertyChangeContext | null {
    if (value === null) {
        return true
    }
    if (typeof value !== 'object') {
        return false
    }
    return 'source' in value || 'callback' in value || 'event' in value
}

export default abstract class GenericBiosignalResource extends GenericResource implements BiosignalResource {
    // Protected properties.
    /** Id of the annotation set whose events and labels are in `_events` and `_labels`. */
    protected _activeAnnotationSet = DEFAULT_KEY
    protected _activeMontage: BiosignalMontage | null = null
    /**
     * Every annotation set, the default one first. What this holds of the active set's events and labels is out of
     * date once they are edited, so sets are read through the `annotationSets` getter, which fills them in.
     */
    protected _annotationSets: StoredAnnotationSet[] = [_defaultAnnotationSet()]
    protected _annotationsHold: string | null = null
    protected _annotationsLocked: boolean = false
    protected _cacheProps: SignalDataCache | null = null
    protected _channels: SourceChannel[] = []
    protected _cursors: BiosignalCursor[] = []
    protected _dataDuration: number = 0
    protected _displayViewStart: number = 0
    protected _events: BiosignalAnnotationEvent[] = []
    /**
     * Recording-time end of the trusted-navigation span reported by the reader, or -1 when
     * navigation is unrestricted. On a discontinuous recording without a complete interruption
     * table only positions within the explored span have exact timing; the viewStart setter
     * clamps to this value so no navigation path can land beyond it. The reader reports it first
     * when the signal cache is set up, before anything can be read, and -1 until then.
     */
    protected _exploredEnd = -1
    protected _filterChannelTypes = {} as { [type: string]: BiosignalFilterType[] }
    protected _filters = {
        bandreject: [],
        highpass: 0,
        lowpass: 0,
        notch: 0,
    } as BiosignalFilters
    protected _interruptions: SignalInterruptionMap = new Map<number, number>()
    /** Indices of the source signals that are read with their samples negated. */
    protected _invertedSignals = new Set<number>()
    /**
     * True while the resource is being prepared for display without being made active — see the
     * modality resource's `preload`. Setup written on the assumption "we are activating, therefore
     * this resource is active" consults this flag where that assumption would otherwise turn into a
     * refusal; `cacheSignals` is the one place that matters today.
     */
    protected _isPreloading = false
    protected _loaded = false
    protected _memoryManager: MemoryManager | null = null
    protected _montages: BiosignalMontage[] = []
    protected _mutexProps: MutexExportProperties | null = null
    protected _recordMontage: BiosignalMontage | null = null
    protected _sampleCount: number | null = null
    protected _samplingRate: number | null = null
    protected _sensitivity: number = 0
    protected _service: BiosignalDataService | null = null
    protected _setup: BiosignalSetup | null = null
    protected _signalCacheStatus: number[] = [0, 0]
    protected _startTime: Date | null = null
    protected _subject: {
        age?: number
        gender?: string
        height?: number
        weight?: number
    } | null = null
    protected _timebase = 0
    protected _timebaseUnit = ''
    protected _totalDuration: number = 0
    protected _trends: Map<string, BiosignalTrend> = new Map()
    /**
     * Complete interruption table from trusted external metadata, or null when only discovered
     * interruptions exist. Stored so the activation flow can forward it to the reader after
     * worker study setup (format readers may clear the discovered table during setup probes);
     * marks the table complete, which lifts the explored-span navigation restriction.
     */
    protected _trustedInterruptions: SignalInterruptionMap | null = null
    protected _url: string = ''
    protected _videos: VideoAttachment[] = []
    protected _viewStart: number = 0

    constructor (name: string, modality: string, source?: StudyContext) {
        const TYPE_SETTINGS = window.__EPICURRENTS__.RUNTIME?.SETTINGS
                                    .modules[modality] as unknown as CommonBiosignalSettings
        super(name, modality, source)
        // Set default filters. Assigned rather than coalesced onto the existing value: the field
        // initialises to an empty object, which is not nullish, so `??` never reached the module
        // settings and the public `filterChannelTypes` getter always answered `{}`.
        this._filterChannelTypes = TYPE_SETTINGS?.filterChannelTypes ?? this._filterChannelTypes
        this._filters.highpass = TYPE_SETTINGS?.defaultFilters?.highpass || 0
        this._filters.lowpass = TYPE_SETTINGS?.defaultFilters?.lowpass || 0
        this._filters.notch = TYPE_SETTINGS?.defaultFilters?.notch || 0
        // A recording out of view keeps its signal cache but needs no montage worker: each montage started on demand
        // shuts its worker down and starts another, set up as before, on the next read. Without this every recording
        // ever opened keeps a thread per montage that was read.
        this.addEventListener(AssetEvents.DEACTIVATE, () => {
            if (this._isActive) {
                return
            }
            for (const montage of this._montages) {
                montage.releaseWorker().catch((e: unknown) => {
                    Log.warn(`Releasing the worker of montage ${montage.name} failed: ${String(e)}`, SCOPE)
                })
            }
        }, this.id)
    }

    get activeAnnotationSet () {
        return this._activeAnnotationSet
    }

    get activeMontage () {
        return this._activeMontage
    }

    get annotationSets (): readonly AnnotationSet[] {
        return this._currentAnnotationSets()
    }

    get annotationsHold () {
        return this._annotationsHold
    }
    set annotationsHold (value: string | null) {
        const wasLocked = this.annotationsLocked
        this._setPropertyValue('annotationsHold', value)
        // Listeners follow `annotationsLocked`, which the hold is part of, so they hear of it under that name too.
        if (this.annotationsLocked !== wasLocked) {
            this.dispatchPropertyChangeEvent('annotationsLocked', this.annotationsLocked, wasLocked)
        }
    }

    get annotationsLocked () {
        return this._annotationsLocked || this._annotationsHold !== null
            || this._annotationSets.some(set => set.id === this._activeAnnotationSet && set.locked)
    }
    set annotationsLocked (value: boolean) {
        if (this._annotationsLocked) {
            return
        }
        this._setPropertyValue('annotationsLocked', value)
    }

    get channels () {
        return this._channels
    }

    get cursors () {
        return this._cursors
    }

    get dataCache () {
        return this._mutexProps || this._cacheProps
    }

    get dataDuration () {
        return this._dataDuration
    }
    set dataDuration (value: number) {
        this._setPropertyValue('dataDuration', value)
    }

    get displayViewStart () {
        return this._displayViewStart
    }
    set displayViewStart (value: number) {
        this._setPropertyValue('displayViewStart', value)
    }

    get events () {
        return this._events
    }
    set events (value: BiosignalAnnotationEvent[]) {
        for (const newAnno of value) {
            if (!newAnno.id) {
                newAnno.id = GenericBiosignalResource.CreateUniqueId()
            }
        }
        // Sort the events in ascending order according to start time.
        value.sort((a, b) => a.start - b.start)
        this._setPropertyValue('events', value)
    }

    get exploredEnd () {
        return this._exploredEnd
    }
    set exploredEnd (value: number) {
        // A complete trusted table places every position, whatever the reader has explored so far.
        if (this._trustedInterruptions) {
            value = -1
        }
        this._setPropertyValue('exploredEnd', value)
        // A view start set while the limit was higher or not yet known is held to it as well.
        if (value >= 0 && this._viewStart > value) {
            this.viewStart = value
        }
    }

    get filterChannelTypes () {
        return this._filterChannelTypes
    }

    get filters () {
        // Effective value: an active montage that owns its display state surfaces its own filter
        // set authoritatively; otherwise the recording's own filters apply.
        if (this._activeMontage?.applyToMontage) {
            return this._activeMontage.filters
        }
        return { ...this._filters }
    }

    get hasVideo () {
        return this._videos.length > 0
    }

    get interruptions (): SignalInterruption[] {
        const interruptions = [] as SignalInterruption[]
        let priorGapsTotal = 0
        for (const intr of this._interruptions) {
            interruptions.push({ start: intr[0] + priorGapsTotal, duration: intr[1] })
            priorGapsTotal += intr[1]
        }
        return interruptions
    }
    set interruptions (value: SignalInterruption[]) {
        const prevState = [...this.interruptions]
        this._interruptions.clear()
        for (const intr of value) {
            this._interruptions.set(intr.start, intr.duration)
        }
        // Set updated interruptions in montages.
        for (const montage of this._montages) {
            montage.setInterruptions(this._interruptions)
        }
        this.dispatchPropertyChangeEvent('interruptions', this.interruptions, prevState)
    }

    get invertedSignals () {
        return this._invertedSignals
    }

    get mainViewLength (): number | null {
        // Recording-level page length for the user's regular view, in seconds. The active
        // montage may route `timebase` to its own `pageLength` (cascade does), so this getter
        // bypasses the routing and returns the underlying value. Falls back to null when the
        // recording's saved unit is calibrated (cm/sec) — callers should then use a settings
        // default since cm/sec → seconds depends on viewport geometry.
        if (this._timebaseUnit === 'secPerPage' && this._timebase > 0) {
            return this._timebase
        }
        return null
    }

    get maxSampleCount () {
        return Math.max(0, ...this._channels.filter(chan => shouldDisplayChannel(chan, true))
                                            .map(chan => chan.sampleCount)
                        )
    }

    get maxSamplingRate () {
        return Math.max(0, ...this._channels.filter(chan => shouldDisplayChannel(chan, true))
                                            .map(chan => chan.samplingRate)
                        )
    }

    get montages () {
        return this._montages
    }
    set montages (value: BiosignalMontage[]) {
        this._setPropertyValue('montages', value)
    }

    get recordMontage () {
        return this._recordMontage
    }
    set recordMontage (value: BiosignalMontage | null) {
        this._setPropertyValue('recordMontage', value)
    }

    get sampleCount () {
        return this._sampleCount
    }
    set sampleCount (value: number | null) {
        if (value !== null && value < 0) {
            Log.error(`Cannot set sample count to ${value}; value must be zero or greater.`, SCOPE)
            return
        }
        this._setPropertyValue('sampleCount', value)
    }

    get samplingRate () {
        return this._samplingRate
    }
    set samplingRate (value: number | null) {
        if (value !== null && value <= 0) {
            Log.error(`Cannot set sampling rate to ${value}; value must be greater than zero.`, SCOPE)
            return
        }
        this._setPropertyValue('samplingRate', value)
    }

    get sensitivity () {
        // Effective value: if the active montage owns its display state and has a sensitivity
        // override, use it; otherwise fall back to the recording's own value.
        if (this._activeMontage?.applyToMontage && this._activeMontage.sensitivity !== null) {
            return this._activeMontage.sensitivity
        }
        return this._sensitivity
    }
    set sensitivity (value: number) {
        if (value <= 0) {
            Log.error(`Cannot set sensitivity to ${value}; value must be greater than zero.`, SCOPE)
            return
        }
        const prevState = this.sensitivity
        // Route to the active montage when it owns its display state; otherwise land on the
        // recording as before (the dominant pattern — most montages don't override). Either way,
        // dispatch 'sensitivity' at the recording level so subscribers to the recording-level
        // event react without needing to know about the override mechanism.
        if (this._activeMontage?.applyToMontage) {
            this._activeMontage.sensitivity = value
            this.dispatchPropertyChangeEvent('sensitivity', this.sensitivity, prevState)
            return
        }
        this._setPropertyValue('sensitivity', value)
    }

    get service () {
        return this._service
    }

    get setup () {
        return this._setup
    }
    set setup (value: BiosignalSetup | null) {
        this._setPropertyValue('setup', value)
    }

    get signalCacheStatus () {
        return this._signalCacheStatus
    }
    set signalCacheStatus (value: number[]) {
        if (value.length !== 2) {
            Log.error(`Signal cache status must be a numeric array with length of 2 ` +
                      `(array with length of ${value.length} given).`, SCOPE)
            return
        }
        this._setPropertyValue('signalCacheStatus', value)
    }

    get startTime () {
        return this._startTime
    }
    set startTime (value: Date | null) {
        this._setPropertyValue('startTime', value)
    }

    get subject () {
        return this._subject
    }
    set subject (value: { age?: number, height?: number, sex?: 'female' | 'male', weight?: number } | null) {
        this._setPropertyValue('subject', value)
    }

    get timebase () {
        // Effective value: when the active montage owns its display state and the current unit
        // is sec/page (which is the only mode applyToMontage montages support today), surface
        // the montage's `pageLength` override. Falls back to the recording's own value when the
        // montage doesn't override.
        if (this._activeMontage?.applyToMontage
            && this.timebaseUnit === 'secPerPage'
            && this._activeMontage.pageLength !== null) {
            return this._activeMontage.pageLength
        }
        return this._timebase
    }
    set timebase (value: number) {
        // Route to the active montage's pageLength when it owns its display state and the
        // effective unit is sec/page — that's how cascade-style montages keep their per-row
        // page geometry independent from the recording-level timebase. Dispatch at the
        // recording level so subscribers to the recording-level event react without needing to
        // know about the override mechanism.
        if (this._activeMontage?.applyToMontage && this.timebaseUnit === 'secPerPage') {
            const prevState = this._timebase
            this._activeMontage.pageLength = value
            this.dispatchPropertyChangeEvent('timebase', this.timebase, prevState)
            return
        }
        this._setPropertyValue('timebase', value)
    }

    get timebaseUnit () {
        // Effective unit: an applyToMontage montage that forces a specific unit (e.g. cascade
        // hard-locks 'secPerPage') wins over the recording's own setting.
        if (this._activeMontage?.applyToMontage && this._activeMontage.timebaseUnit !== null) {
            return this._activeMontage.timebaseUnit
        }
        return this._timebaseUnit
    }
    set timebaseUnit (value: string) {
        this._setPropertyValue('timebaseUnit', value)
    }

    get totalDuration () {
        return this._totalDuration
    }
    set totalDuration (value: number) {
        if (value <= 0) {
            Log.error(`Cannot set total duration to ${value}; value must be zero or greater.`, SCOPE)
            return
        }
        this._setPropertyValue('totalDuration', value)
    }

    get trends (): { [name: string]: BiosignalTrend } {
        return Object.fromEntries(this._trends)
    }

    get url () {
        return this._url
    }

    get videos () {
        return this._videos
    }
    set videos (value: VideoAttachment[]) {
        this._setPropertyValue('videos', value)
    }

    get viewStart () {
        return this._viewStart
    }
    set viewStart (value: number) {
        if (value < 0) {
            value = 0
        }
        // On a restricted recording (see `exploredEnd`) a view start beyond the explored span
        // would display signals at silently wrong times — clamp every navigation path here, the
        // single setter chokepoint. Loading at the frontier is what pushes the limit forward.
        if (this._exploredEnd >= 0 && value > this._exploredEnd) {
            value = this._exploredEnd
        }
        this._setPropertyValue('viewStart', value)
    }

    get visibleChannels () {
        return this.activeMontage
               ? this.activeMontage.channels.filter(c => shouldDisplayChannel(c, false))
               : this._channels.filter(c => shouldDisplayChannel(c, true))
    }

    get visibleEvents (): readonly BiosignalAnnotationEvent[] {
        const visible = this._currentAnnotationSets().filter(set => set.visible)
        return visible.length === 1
               ? visible[0].events
               : visible.flatMap(set => set.events).sort((a, b) => a.start - b.start)
    }

    get visibleLabels (): readonly AnnotationLabel[] {
        const visible = this._currentAnnotationSets().filter(set => set.visible)
        return visible.length === 1 ? visible[0].labels : visible.flatMap(set => set.labels)
    }

    // ///////////////////////////////////////////// //
    //                   HELPERS                     //
    // ///////////////////////////////////////////// //

    /**
     * Can annotations be added to the set `set` in `context`: the resource is not locked or held, and the set is open
     * to edits or the addition is the application's own, as when a file is read into a locked set.
     */
    protected _acceptsAdditions (set: AnnotationSet | undefined, context: PropertyChangeContext | null) {
        return !this._annotationsLocked && this._annotationsHold === null
            && set !== undefined && (!set.locked || context?.source === 'system')
    }

    /**
     * Template-method hook for default-setup application. Modality subclasses override this to
     * attach their canonical setups (and any setup-level derivations) to the resource. The hook
     * is expected to be called during {@link prepare} — i.e. **after** the worker has parsed the
     * file header and **before** the resource is activated — so that any `SetupDerivation`
     * entries are known to the activation-time memory budgeter and SAB sizer.
     *
     * The base implementation is a no-op; subclasses that don't ship default setups inherit it
     * harmlessly. Subclasses that do override should be idempotent — `prepare` may be invoked
     * more than once on a recording across a lifetime (e.g. after a reset), and re-applying the
     * same setup twice should be a no-op rather than producing duplicates.
     */
    protected async _applyDefaultSetups (): Promise<void> {
        // No-op by default. Subclasses override.
    }

    /**
     * Template-method hook for {@link addCascadeMontage}. `GenericBiosignalCascadeMontage` is
     * abstract — its `_createChannel` requires a modality-specific implementation — so the base
     * resource cannot construct a concrete cascade instance directly. Modality subclasses
     * override this hook to return their own concrete cascade class. Calling
     * `addCascadeMontage` on a resource that hasn't overridden the hook throws.
     */
    protected _constructCascadeMontage (
        _name: string,
        _setup: BiosignalSetup,
        _sourceLabel: string,
        _rowCount: number,
        _pageLength: number,
        _config?: { label: string },
    ): BiosignalMontage {
        throw new Error(
            `${this.constructor.name} must override _constructCascadeMontage to support cascade montages.`,
        )
    }

    /**
     * Resolve the materialised cache-slot sizing for each `SetupDerivation` declared on the
     * active setup. Each returned entry corresponds to one additional cache slot that the SAB
     * allocator must reserve alongside source channels.
     *
     * Sampling rate is taken from `derivation.samplingRate` when set; otherwise it is inferred
     * from the first active input by walking back to the source channel's sampling rate. A
     * derivation whose rate can't be resolved (no `samplingRate`, no resolvable input) is
     * dropped from the result with a debug log — the consumer keeps the source channels but
     * won't allocate a phantom slot.
     */
    protected _derivationCacheSlots (): Array<{
        derivation: SetupDerivation
        samplingRate: number
        sampleCount: number
    }> {
        const derivations = this._setup?.derivations
        if (!derivations?.length) {
            return []
        }
        const slots: Array<{ derivation: SetupDerivation, samplingRate: number, sampleCount: number }> = []
        for (const deriv of derivations) {
            const samplingRate = deriv.samplingRate || this._resolveDerivationSamplingRate(deriv)
            if (samplingRate <= 0) {
                continue
            }
            slots.push({
                derivation: deriv,
                samplingRate,
                sampleCount: Math.round(samplingRate*this._dataDuration),
            })
        }
        return slots
    }

    /**
     * Project `_derivationCacheSlots()` to the worker-message-friendly shape
     * (`BiosignalCacheDerivationSlot[]`). The `SetupDerivation` reference itself is dropped (it
     * carries display-state with no serialiser); the slot fields the materialisation pipeline
     * actually needs — sizing, op, inputs, options — cross the boundary verbatim.
     */
    protected _derivationCacheSlotsForCommission (): BiosignalCacheDerivationSlot[] {
        return this._derivationCacheSlots().map(s => ({
            active: s.derivation.active,
            label: s.derivation.label,
            name: s.derivation.name,
            operation: s.derivation.operation ?? 'linear',
            options: s.derivation.options,
            reference: s.derivation.reference,
            sampleCount: s.sampleCount,
            samplingRate: s.samplingRate,
        }))
    }

    /**
     * The annotation sets as they stand, the active one with the events and labels of the resource.
     */
    protected _currentAnnotationSets (): StoredAnnotationSet[] {
        return this._annotationSets.map(set => set.id === this._activeAnnotationSet
            ? { ...set, events: this._events, labels: this._labels }
            : set
        )
    }

    /**
     * Create an event of this resource's modality from `_template`, or null when the modality has no event class. A
     * modality that has one overrides this.
     */
    protected _eventFromTemplate (_template: AnnotationEventTemplate): BiosignalAnnotationEvent | null {
        return null
    }

    /**
     * Create a label of this resource's modality from `_template`, or null when the modality has no label class. A
     * modality that has one overrides this.
     */
    protected _labelFromTemplate (_template: AnnotationLabelTemplate): AnnotationLabel | null {
        return null
    }

    /**
     * Pass a rearrange of the shared buffer on to whatever of this resource reads the recording's region through
     * views of its own and holds no allocation, which the memory manager cannot reposition. The manager holds the
     * buffer seqlock until the returned promise settles, so views repositioned by then are in place
     * before anything reads again. The base resource has nothing of the kind.
     * @param _moves - The region moves of the rearrange, in 32-bit element indices.
     */
    protected _followRearrange (_moves: BufferRangeMove[]): void | Promise<unknown> {
        return
    }

    /**
     * Relay property changes from the given source `channels` up to this resource's `channels`
     * property, so that a listener watching the resource sees a raw-mode channel edit.
     * {@link GenericBiosignalMontage} installs an equivalent relay on its own channels in its
     * `channels` setter.
     *
     * Subclasses call this for the channels they push into `_channels`, passing only the channels
     * they just created; relaying the same channel twice would double every event.
     */
    protected _relaySourceChannelChanges (channels: SourceChannel[]) {
        for (const chan of channels) {
            chan.addEventListener(/^property-change:/, () => {
                this.dispatchPropertyChangeEvent('channels', this._channels, this._channels)
            }, this._id)
        }
    }

    /**
     * Unload, which gives the buffers back, and then let the service go as well: after a failure its worker is in a
     * state nothing here can vouch for, so the retry's `_load` creates a new one. The shutdown is not awaited, since
     * it waits on an answer from a worker that may be the thing that failed.
     */
    protected async _releaseFailedLoad (): Promise<void> {
        await super._releaseFailedLoad()
        const service = this._service
        this._cacheProps = null
        this._mutexProps = null
        if (!service) {
            return
        }
        this._service = null
        Promise.resolve(service.destroy()).catch((e: unknown) => {
            Log.warn(`Shutting down the service of ${this.name} after a failed load failed: ${String(e)}`, SCOPE)
        })
    }

    /**
     * Have a montage that stops being the active one drop the working memory its worker keeps between reads, so only
     * the displayed montage holds any. Not awaited: the switch does not depend on it, and a worker that cannot answer
     * loses nothing but the saving.
     * @param montage - The montage that was active.
     */
    protected _releaseMontageScratch (montage: BiosignalMontage | null) {
        montage?.releaseScratch().catch((error: unknown) => {
            Log.debug(`Releasing the working memory of montage ${montage.name} failed: ${error}`, SCOPE)
        })
    }

    /**
     * Look up a derivation's effective sampling rate from its first active input. Treats `active`
     * as either a bare index, an `[index, weight]` pair, or a list of either. Returns 0 when no
     * usable input is found — callers should treat that as "drop this derivation from sizing".
     */
    protected _resolveDerivationSamplingRate (deriv: SetupDerivation): number {
        const pickFirstIndex = (entry: number | (number | number[])[]): number => {
            if (typeof entry === 'number') {
                return entry
            }
            const first = entry[0]
            if (typeof first === 'number') {
                return first
            }
            // [index, weight] tuple.
            return Array.isArray(first) ? first[0] : -1
        }
        const idx = pickFirstIndex(deriv.active as number | DerivedChannelProperties)
        if (typeof idx !== 'number' || idx < 0) {
            return 0
        }
        return this._channels[idx]?.samplingRate ?? 0
    }

    /**
     * Empty the default annotation set of a resource whose buffers are released: the annotations of its file are read
     * into it again with the file. The other sets did not come from the file and are kept. Announces nothing, since
     * the resource is not on display.
     */
    protected _releaseFileAnnotations () {
        this._annotationSets = this._currentAnnotationSets().map(set => set.id === DEFAULT_KEY
            ? { ...set, events: [], labels: [] }
            : set
        )
        if (this._activeAnnotationSet === DEFAULT_KEY) {
            this._events = []
            this._labels = []
        }
    }

    /**
     * Put `annotations` in place of the events or labels, whichever `kind` names, of the annotation set `id`.
     */
    protected _replaceInAnnotationSet<K extends 'events' | 'labels'> (
        id: string,
        kind: K,
        annotations: StoredAnnotationSet[K],
        context: PropertyChangeContext | null,
    ) {
        if (id === this._activeAnnotationSet) {
            this._setPropertyValue(kind, annotations, { source: context?.source, callback: () => annotations })
        } else {
            this._setAnnotationSets(
                this._currentAnnotationSets().map(set => set.id === id ? { ...set, [kind]: annotations } : set)
            )
        }
        if (context?.source !== 'system') {
            this.setAnnotationSetVisible(id, true)
        }
    }

    /**
     * Take `sets` as the annotation sets of the resource, with the set `active` as the active one, and announce what
     * changed. The source is `'system'`, since a set that is loaded, shown or switched to is no edit.
     */
    protected _setAnnotationSets (sets: StoredAnnotationSet[], active = this._activeAnnotationSet) {
        const previous = {
            active: this._activeAnnotationSet,
            events: this._events,
            labels: this._labels,
            locked: this.annotationsLocked,
            sets: this.annotationSets,
        }
        const activeSet = sets.find(set => set.id === active) as StoredAnnotationSet
        this._annotationSets = sets
        this._activeAnnotationSet = active
        this._events = activeSet.events
        this._labels = activeSet.labels
        const context = { source: 'system' } as PropertyChangeContext
        this.dispatchPropertyChangeEvent('annotationSets', this.annotationSets, previous.sets, 'after', context)
        if (this._activeAnnotationSet !== previous.active) {
            this.dispatchPropertyChangeEvent(
                'activeAnnotationSet', this._activeAnnotationSet, previous.active, 'after', context
            )
        }
        if (this._events !== previous.events) {
            this.dispatchPropertyChangeEvent('events', this._events, previous.events, 'after', context)
        }
        if (this._labels !== previous.labels) {
            this.dispatchPropertyChangeEvent('labels', this._labels, previous.labels, 'after', context)
        }
        if (this.annotationsLocked !== previous.locked) {
            this.dispatchPropertyChangeEvent(
                'annotationsLocked', this.annotationsLocked, previous.locked, 'after', context
            )
        }
    }

    // ///////////////////////////////////////////// //
    //                   METHODS                     //
    // ///////////////////////////////////////////// //

    addAnnotationSets (...templates: AnnotationSetTemplate[]) {
        const sets = this._currentAnnotationSets()
        for (const template of templates) {
            const locked = template.locked ?? true
            const shared = { annotator: template.label, locked }
            const events = template.events.map(tpl => this._eventFromTemplate({ ...tpl, ...shared }))
            const labels = (template.labels ?? []).map(tpl => this._labelFromTemplate({ ...tpl, ...shared }))
            if (events.includes(null) || labels.includes(null)) {
                Log.warn(`Cannot add annotation sets to a resource of modality '${this._modality}'.`, SCOPE)
                return false
            }
            const index = sets.findIndex(set => set.id === template.id)
            const set = {
                events: (events as BiosignalAnnotationEvent[]).sort((a, b) => a.start - b.start),
                id: template.id,
                label: template.label,
                labels: labels as AnnotationLabel[],
                locked,
                visible: template.visible ?? sets[index]?.visible ?? true,
            }
            for (const item of [...set.events, ...set.labels]) {
                item.id ||= GenericBiosignalResource.CreateUniqueId()
            }
            sets.splice(index < 0 ? sets.length : index, 1, set)
        }
        this._setAnnotationSets(sets)
        return true
    }

    async addCascadeMontage (
        name: string,
        label: string,
        setup: BiosignalSetup,
        sourceLabel: string,
        rowCount: number,
        pageLength: number,
    ): Promise<BiosignalMontage | null> {
        let montage = this._montages.find(m => m.name === name) || null
        if (this._mutexProps && this._service?.bufferRangeStart === INDEX_NOT_ASSIGNED) {
            Log.error(`Cannot add a cascade montage before buffer has been initialized.`, SCOPE)
            return null
        }
        if (montage) {
            Log.debug(`Montage '${name}' already exists.`, SCOPE)
        } else {
            montage = this._constructCascadeMontage(
                name, setup, sourceLabel, rowCount, pageLength, { label }
            )
            montage.mapChannels()
            if (!montage.channels.length) {
                // _resolveSourceChannel on the cascade base logs the underlying reason.
                return null
            }
            // Cascade montages deliberately skip the worker-setup dance (setup-worker /
            // setup-cache / set-interruptions). Every row reads from the same source channel
            // with no derivation, so the cascade's `getAllSignals` override fetches the raw
            // source directly via the recording's `getAllRawSignals` path and slices it on the
            // main thread. The MontageService still exists on the montage but its worker stays
            // idle.
            this._setPropertyValue('montages', [...this._montages, montage])
        }
        return montage
    }

    addCursors (...cursors: BiosignalCursor[]) {
        const newCursors = [...this._cursors, ...cursors]
        this._setPropertyValue('cursors', newCursors, {
            callback: () => newCursors,
        })
    }

    addEvents (...items: BiosignalAnnotationEvent[]): void
    addEvents (context: PropertyChangeContext | null, ...items: BiosignalAnnotationEvent[]): void
    addEvents (contextOrFirst: PropertyChangeContext | BiosignalAnnotationEvent | null, ...rest: BiosignalAnnotationEvent[]): void {
        const context = _isPropertyChangeContext(contextOrFirst) ? contextOrFirst : null
        const setId = context?.annotationSet ?? this._activeAnnotationSet
        const target = this._currentAnnotationSets().find(set => set.id === setId)
        if (!target || !this._acceptsAdditions(target, context)) {
            Log.error(`Cannot add events to a resource with locked annotations.`, SCOPE)
            return
        }
        const events = _isPropertyChangeContext(contextOrFirst) ? rest : [contextOrFirst as BiosignalAnnotationEvent, ...rest]
        const toAdd = [] as BiosignalAnnotationEvent[]
        new_loop:
        for (const newEvent of events) {
            for (const oldEvent of target.events) {
                if (
                    (oldEvent.id && oldEvent.id === newEvent.id)
                    || (
                        oldEvent.start === newEvent.start
                        && oldEvent.duration === newEvent.duration
                        && oldEvent.type === newEvent.type
                        && oldEvent.class === newEvent.class
                        && oldEvent.label === newEvent.label
                        && _sameCodes(oldEvent.codes, newEvent.codes)
                        && (oldEvent.channels?.length ?? 0) === (newEvent.channels?.length ?? 0)
                        && (oldEvent.channels ?? []).every(val => (newEvent.channels ?? []).includes(val))
                    )
                ) {
                    continue new_loop
                }
            }
            if (!newEvent.id) {
                newEvent.id = GenericBiosignalResource.CreateUniqueId()
            }
            if (target.locked) {
                newEvent.locked = true
            }
            newEvent.annotator = target.label || newEvent.annotator
            toAdd.push(newEvent)
        }
        if (!toAdd.length) {
            return
        }
        const newEvents = [...target.events, ...toAdd].sort((a, b) => a.start - b.start)
        this._replaceInAnnotationSet(setId, 'events', newEvents, context)
    }

    addEventsFromTemplates (_context: PropertyChangeContext | null, ..._templates: AnnotationEventTemplate[]) {
        if (this.annotationsLocked) {
            Log.error(`Cannot add events to a resource with locked annotations.`, SCOPE)
            return
        }
        Log.warn(`addEventsFromTemplates was not overridden in child class.`, SCOPE)
    }

    addLabels (...items: AnnotationLabel[]): void
    addLabels (context: PropertyChangeContext | null, ...items: AnnotationLabel[]): void
    addLabels (contextOrFirst: PropertyChangeContext | AnnotationLabel | null, ...rest: AnnotationLabel[]): void {
        const context = _isPropertyChangeContext(contextOrFirst) ? contextOrFirst : null
        const setId = context?.annotationSet ?? this._activeAnnotationSet
        const target = this._currentAnnotationSets().find(set => set.id === setId)
        if (!target || !this._acceptsAdditions(target, context)) {
            Log.error(`Cannot add labels to a resource with locked annotations.`, SCOPE)
            return
        }
        const labels = _isPropertyChangeContext(contextOrFirst) ? rest : [contextOrFirst as AnnotationLabel, ...rest]
        const toAdd = [] as AnnotationLabel[]
        new_loop:
        for (const newLabel of labels) {
            for (const oldLabel of target.labels) {
                if (
                    (oldLabel.id && oldLabel.id === newLabel.id)
                    || (
                        oldLabel.type === newLabel.type
                        && oldLabel.label === newLabel.label
                        && Object.entries(oldLabel.codes).every(
                            ([key, val]) => newLabel.codes[key] === val
                        )
                    )
                ) {
                    continue new_loop
                }
            }
            if (!newLabel.id) {
                newLabel.id = GenericBiosignalResource.CreateUniqueId()
            }
            if (target.locked) {
                newLabel.locked = true
            }
            newLabel.annotator = target.label || newLabel.annotator
            toAdd.push(newLabel)
        }
        if (!toAdd.length) {
            return
        }
        const newLabels = [...target.labels, ...toAdd]
        this._replaceInAnnotationSet(setId, 'labels', newLabels, context)
    }

    addLabelsFromTemplates (_context: PropertyChangeContext | null, ..._templates: AnnotationLabelTemplate[]) {
        if (this.annotationsLocked) {
            Log.error(`Cannot add labels to a resource with locked annotations.`, SCOPE)
            return
        }
        Log.warn(`addLabelsFromTemplates was not overridden in child class.`, SCOPE)
    }

    addTrend (trend: BiosignalTrend): boolean {
        if (this._trends.has(trend.name)) {
            Log.error(`A trend named '${trend.name}' is already registered on this recording.`, SCOPE)
            return false
        }
        this._trends.set(trend.name, trend)
        // Dispatch directly — _setPropertyValue computes protectedKey='_trends' and would
        // overwrite the Map with the plain-object snapshot returned by the getter.
        this.dispatchPropertyChangeEvent('trends', this.trends, undefined)
        return true
    }

    async cacheSignals (..._ranges: [number, number][]) {
        // A preloading resource is treated as active here. Filling the cache is the whole point of
        // preloading, and the guard exists to stop a background resource from competing with the
        // one on screen — which, for a preload, is a cost the caller has chosen to pay.
        if (!this.isActive && !this._isPreloading) {
            return false
        }
        // A cache spanning the whole recording has no window to position, so skip the round-trip.
        // The condition is deliberately whole-recording coverage rather than coverage of the view:
        // a rolling window carries read-ahead on both sides of the view and still needs re-centring
        // as the view nears its edge, and this layer cannot tell the strategies apart because
        // `_useRolling` is decided worker-side. A rolling window can never span the recording, so
        // the test cannot disable sliding.
        if (this._signalCacheStatus[0] <= 0 && this._signalCacheStatus[1] >= this._totalDuration
            && this._totalDuration > 0
        ) {
            return true
        }
        // Otherwise always drive a slide to the current view, without gating on the cache looking
        // empty: `unloadOnClose` is false, so a closed recording keeps its old non-empty
        // `signalCacheStatus` while the memory manager may have evicted or moved the buffer behind
        // it. The slide short-circuits when the window is already valid and reloads the view's
        // blocks when it is not. It runs on the reader's operation queue as a view-stream op, so a
        // newer navigation supersedes it rather than fighting the plot over the window.
        // Phrased as the request it is: whether any repositioning or loading actually follows is
        // the reader's call, and the reader logs what it did.
        Log.debug('Requesting signal cache positioning at the current view.', SCOPE)
        return this._service?.cacheSignals(this._viewStart || 0) ?? false
    }

    configure (config: ResourceConfig) {
        super.configure(config, CONFIG_SCHEMA, this)
    }

    async destroy (): Promise<void> {
        // Before anything is awaited: a load still running must not finish its setup on what is released below.
        this._supersedeLoad()
        // The buffers go back first, while the montages and the memory manager are still held: the release walks the
        // montages and hands every range to the manager in one call. A failed release still lets the workers go.
        try {
            await this.releaseBuffers()
        } catch (e) {
            Log.warn(`Releasing the buffers of ${this.name} failed while destroying it: ${String(e)}`, SCOPE)
        }
        // Each montage owns a worker that only the montage's own destroy terminates. One montage failing to shut down
        // must not keep the others' workers running.
        const montages = [...this._montages]
        const results = await Promise.allSettled(montages.map(m => m.destroy()))
        results.forEach((result, idx) => {
            if (result.status === 'rejected') {
                Log.warn(`Destroying montage ${montages[idx].name} of ${this.name} failed.`, SCOPE)
            }
        })
        this._activeMontage = null
        this._activeAnnotationSet = DEFAULT_KEY
        this._annotationSets = [_defaultAnnotationSet()]
        this._events = []
        this._labels = []
        this._cacheProps = null
        this._channels.length = 0
        this._cursors.length = 0
        this._filterChannelTypes = {}
        this._filters.bandreject.length = 0
        this._interruptions.clear()
        this._memoryManager?.removeRearrangeHandler(this.id)
        this._memoryManager = null
        this._montages.length = 0
        this._mutexProps = null
        this._recordMontage = null
        await this._service?.destroy()
        this._service = null
        this._setup = null
        this._signalCacheStatus.length = 0
        this._videos.length = 0
        super.destroy()
    }

    async ensureViewCached (range: number[]): Promise<boolean> {
        const request = await this.requestSignals(range)
        const terminal = request.status === 'pending' || request.status === 'partial'
                         ? await request.ready
                         : request
        // A superseded request means a newer view request took over establishing coverage;
        // that is not a failure of this range's caching.
        return terminal.status === 'ready' || terminal.status === 'superseded'
    }

    getAbsoluteTimeAt (time: number) {
        if (!this.startTime) {
            // The recording has no start time information, just return relative time.
            return {
                date: null,
                day: Math.floor(time / 86400) + 1, // +1 to start from day 1.
                hour: Math.floor((time % 86400) / 3600),
                minute: Math.floor((time % 3600) / 60),
                second: Math.floor(time % 60),
            }
        }
        // Calculate the absolute date and time at given time position.
        const posDate = new Date(
                            this.startTime.getTime()
                            + time*1000
                        )
        // The day number is the difference between the two calendar dates. Deriving it from
        // component arithmetic instead requires getDate() — the day of the month — where getDay()
        // returns the day of the week, so any recording crossing a Sunday counts backwards; and
        // fixed 30-day months and 365-day years misplace every boundary they do not divide evenly.
        // Rounding absorbs the 23- and 25-hour days that daylight saving transitions produce.
        const startMidnight = new Date(
            this.startTime.getFullYear(), this.startTime.getMonth(), this.startTime.getDate()
        )
        const posMidnight = new Date(posDate.getFullYear(), posDate.getMonth(), posDate.getDate())
        // Add 1 to day to start from day 1.
        const day = Math.round((posMidnight.getTime() - startMidnight.getTime())/86400000) + 1
        const hour = posDate.getHours()
        const minute = posDate.getMinutes()
        const second = posDate.getSeconds()
        return {
            date: posDate,
            day, hour, minute, second
        }
    }

    async getAllRawSignals (range: number[], config?: ConfigChannelFilter): Promise<SignalCacheResponse | null> {
        if (config?.direct) {
            // Answered in data time from the source, which the channel arrays here can stand in for neither.
            return this._service?.getSignals(range, config) || nullPromise
        }
        // First check if we have the requested signals cached.
        const responseSigs = [] as SignalPart[]
        let allCached = true
        for (const chan of getIncludedChannels(this._channels, config)) {
            const startSignalIndex = range.length >= 1
                                     ? Math.round(range[0]*chan.samplingRate) : 0
            // Exclusive end index (as `subarray` expects), so the slice covers exactly the requested span. An end
            // equal to the signal length is a valid full-length slice, so only a strictly larger end needs a refetch.
            const endSignalIndex = range.length === 2
                                   ? Math.round(range[1]*chan.samplingRate) : undefined
            if (
                !chan.signal?.length ||
                startSignalIndex >= chan.signal.length ||
                (endSignalIndex !== undefined && endSignalIndex > chan.signal.length)
            ) {
                allCached = false
                break
            }
            responseSigs.push({
                data: chan.signal.subarray(startSignalIndex, endSignalIndex),
                samplingRate: chan.samplingRate,
            })
        }
        if (allCached) {
            return {
                start: range[0],
                end: range[1],
                signals: responseSigs
            }
        }
        // Get non-cached signals from the service.
        return this._service?.getSignals(range, config) || nullPromise
    }

    getAllSignals (range: number[], config?: ConfigChannelFilter): Promise<SignalCacheResponse | null> {
        if (!this._activeMontage) {
            return this.getAllRawSignals(range, config)
        }
        return this._activeMontage.getAllSignals(range, config)
    }

    getChannelAtYPosition (yPos: number) {
        // Check for invalid position.
        if (yPos < 0 || yPos > 1) {
            return null
        }
        // Try to identify the channel at given position.
        const visibleChannels = this._activeMontage?.visibleChannels || this.visibleChannels
        if (!visibleChannels.length) {
            return null
        }
        for (let i=0; i<visibleChannels.length; i++) {
            const offset = visibleChannels[i]?.offset
            if (offset !== undefined && offset.bottom <= yPos && offset.top >= yPos) {
                const chanIndex = i
                return {
                    index: chanIndex,
                    top: offset.top,
                    bottom: offset.bottom,
                }
            }
        }
        return null
    }

    getChannelSignal (channel: string | number, range: number[], config?: ConfigChannelFilter):
        Promise<SignalCacheResponse | null>
    {
        if (!this._activeMontage) {
            return this.getRawChannelSignal(channel, range, config)
        }
        return this._activeMontage.getChannelSignal(channel, range, config)
    }

    getInterruptions (useCacheTime = false): SignalInterruption[] {
        const interruptions = [] as SignalInterruption[]
        let priorGapsTotal = 0
        for (const intr of this._interruptions) {
            const intrTime = useCacheTime ? intr[0] : intr[0] + priorGapsTotal
            interruptions.push({ start: intrTime, duration: intr[1] })
            priorGapsTotal += intr[1]
        }
        return interruptions
    }

    async getRawChannelSignal (channel: number | string, range: number[], config?: ConfigChannelFilter):
        Promise<SignalCacheResponse | null>
    {
        // The caller's config is copied, since it may be one object shared between several reads.
        config = { ...config, include: [] as number[] }
        if (typeof channel === 'string') {
            for (let i=0; i<this._channels.length; i++) {
                if (this._channels[i]?.name === channel) {
                    config.include = [i]
                    break
                } else if (i === this._channels.length - 1) {
                    // Did not find the requested channel, return empty array.
                    return null
                }
            }
        } else {
            // A channel index narrows the request just as a name does. Leaving the include list
            // empty here asks for every channel, so a caller reading `signals[0]` was handed
            // channel zero's data under the index it requested.
            if (channel < 0 || channel >= this._channels.length) {
                Log.error(`Cannot get signal for channel index ${channel}, it is out of range.`, SCOPE)
                return null
            }
            config.include = [channel]
        }
        return this.getAllRawSignals(range, config)
    }

    getRelativeTimeAt (time: number) {
        return {
            days: Math.floor(time / 86400),
            hours: Math.floor((time % 86400) / 3600),
            minutes: Math.floor((time % 3600) / 60),
            seconds: Math.floor(time % 60),
        }
    }

    getTrend (name: string): BiosignalTrend | null {
        return this._trends.get(name) ?? null
    }

    hasVideoAt (time: number | [number, number]) {
        if (!this._videos.length) {
            return false
        }
        // Will use signal cache part as an aid to combine multiple video parts.
        const foundParts = {
            start: 0,
            end: 0,
            signals: []
        } as SignalCachePart
        for (const vid of this._videos) {
            if (Array.isArray(time)) {
                // Check for continuous video in range.
                if (vid.startTime <= time[0] && vid.endTime >= time[1]) {
                    return true
                } else if (
                    vid.startTime <= time[0] && vid.endTime > time[0] ||
                    vid.endTime >= time[1] && vid.startTime < time[1] ||
                    vid.startTime > time[0] && vid.endTime < time[1]
                ) {
                    // Try combining signal parts to check for multiple parts
                    // covering the requested range.
                    // The recording video array is sorted according to video part
                    // start time, so if two consecutive parts are not continuous
                    // then there is no continuous video in the requested range.
                    combineSignalParts(foundParts, {
                        start: vid.startTime,
                        end: vid.endTime,
                        signals: []
                    })
                    if (foundParts.start <= time[0] && foundParts.end >= time[1]) {
                        return true
                    }
                }
            } else if (vid.startTime <= time && vid.endTime >= time) {
                return true
            }
        }
        return false
    }

    isAnnotationEditable (annotation: { id: string, locked: boolean }) {
        return !annotation.locked
            && [...this._events, ...this._labels].some(item => item.id === annotation.id)
    }

    async loadAndCacheSignals (): Promise<boolean> {
        // 1. Decode the study parameters (worker + header setup). This is the "load" step, and going
        //    through `load` shares a load already running rather than preparing the resource twice.
        //    Preparing also applies default setups, which are harmless on this path — export reads
        //    the raw source channels, not setups.
        if (this.state !== 'ready') {
            // `load` resolves true only once `state` is 'ready', so its return value is a sufficient
            // readiness check on its own.
            const prepared = await this.load()
            if (!prepared) {
                Log.error(`Cannot cache signals: the resource failed to prepare.`, SCOPE)
                return false
            }
        }
        // Read after loading, which is what creates the service of a listed resource.
        if (!this._service) {
            Log.error(`Cannot load and cache signals before the service has been set.`, SCOPE)
            return false
        }
        // 2. Set up a plain JS-heap cache in the worker (no SAB / mutex, no derivation slots) so the
        //    reader has somewhere to write the decoded records. Skip if a cache or mutex already
        //    exists from an earlier activation on this resource.
        if (!this._cacheProps && !this._mutexProps) {
            const cache = await this.setupCache()
            if (!cache) {
                Log.error(`Cannot cache signals: cache setup failed.`, SCOPE)
                return false
            }
        }
        // 3. Decode and cache all raw signals. Call the service directly to bypass the `isActive`
        //    gate in `cacheSignals` — this path deliberately never activates the resource, so it
        //    incurs no SAB allocation, montage building, or rolling-window machinery.
        const result = await this._service.cacheSignals()
        if (result === false) {
            Log.error(`Signal caching failed for ${this.name}.`, SCOPE)
            return false
        }
        return true
    }

    lockAnnotationSet (id: string) {
        const target = this._currentAnnotationSets().find(set => set.id === id)
        if (!target) {
            return false
        }
        for (const item of [...target.events, ...target.labels]) {
            item.locked = true
        }
        if (!target.locked) {
            this._setAnnotationSets(
                this._currentAnnotationSets().map(set => set.id === id ? { ...set, locked: true } : set)
            )
        }
        return true
    }

    lockAnnotations () {
        for (const set of this._currentAnnotationSets()) {
            for (const item of [...set.events, ...set.labels]) {
                item.locked = true
            }
        }
        this.annotationsLocked = true
    }

    /**
     * Level 2 of the three-level cache lifecycle. Tears down the worker-side
     * mutex completely and releases the SAB from the memory manager. The
     * service is no longer ready after this call; a fresh `setupCache`/
     * `setupMutex` round-trip is required to use the cache again.
     */
    async releaseBuffers () {
        Log.debug(`Releasing data buffers in ${this.name}.`, SCOPE)
        await Promise.all(this._montages.map(m => m.releaseBuffers({ removeFromManager: false})))
        Log.debug(`Montage buffers released.`, SCOPE)
        await this._service?.unload(false)
        // Now remove all buffer ranges from the manager in one call.
        const ids = this._montages.map(m => m.serviceId)
        if (this._service) {
            ids.push(this._service.id)
        }
        await this._memoryManager?.release(...ids)
        this.signalCacheStatus = [0, 0]
    }

    /**
     * Level 1 of the three-level cache lifecycle. Tells the service-side worker
     * to drop signal-array views and cancel in-flight caching, but preserves
     * the mutex layout and the SAB allocation, so a subsequent reactivation
     * can rebind the existing mutex shell cheaply via
     * `BiosignalMutex.initSignalBuffers(..., overwrite=true)`.
     *
     * Use {@link releaseBuffers} (Level 2) when the SAB must also be released
     * from the memory manager — for example on `unloadOnClose=true` with no
     * intent to reactivate.
     */
    async releaseSignalArrays () {
        Log.debug(`Releasing signal arrays in ${this.name}.`, SCOPE)
        await Promise.all(this._montages.map(m => m.releaseSignalArrays()))
        await this._service?.releaseSignalArrays()
        this.signalCacheStatus = [0, 0]
    }

    removeAllTrends (): void {
        if (!this._trends.size) {
            return
        }
        // Announced in both phases, as the montage does. A renderer that keeps per-trend drawing
        // state keyed by name resets it in the 'before' phase, and a rebuilt trend reuses its name;
        // with only an 'after' event the rebuilt trend would be drawn from where the removed one stopped.
        const oldTrends = this.trends
        const saved = new Map(this._trends)
        this._trends.clear()
        const newTrends = this.trends
        if (!this.dispatchPropertyChangeEvent('trends', newTrends, oldTrends, 'before')) {
            for (const [name, trend] of saved) {
                this._trends.set(name, trend)
            }
            return
        }
        for (const trend of saved.values()) {
            trend.cancelTrendComputation()
        }
        this.dispatchPropertyChangeEvent('trends', newTrends, oldTrends, 'after')
    }

    removeAnnotationSet (id: string) {
        const sets = this._currentAnnotationSets()
        if (id === DEFAULT_KEY || !sets.some(set => set.id === id)) {
            return false
        }
        this._setAnnotationSets(
            sets.filter(set => set.id !== id),
            id === this._activeAnnotationSet ? DEFAULT_KEY : this._activeAnnotationSet,
        )
        return true
    }

    removeEvents (...events: (string | number | BiosignalAnnotationEvent)[]): BiosignalAnnotationEvent[]
    removeEvents (context: PropertyChangeContext | null, ...events: (string | number | BiosignalAnnotationEvent)[]): BiosignalAnnotationEvent[]
    removeEvents (contextOrFirst: PropertyChangeContext | string | number | BiosignalAnnotationEvent | null, ...rest: (string | number | BiosignalAnnotationEvent)[]): BiosignalAnnotationEvent[] {
        if (this.annotationsLocked) {
            Log.error(`Cannot remove events from a resource with locked annotations.`, SCOPE)
            return []
        }
        const context = _isPropertyChangeContext(contextOrFirst) ? contextOrFirst : null
        const events = (_isPropertyChangeContext(contextOrFirst) ? rest : [contextOrFirst, ...rest]) as string[] | number[] | BiosignalAnnotationEvent[]
        const deleted = [] as BiosignalAnnotationEvent[]
        const newEvents = [...this._events]
        // All arguments must be of the same type, so we can check the first element.
        if (typeof events[0] === 'number') {
            // Remaining IDs must be offset when events are removed from the preceding array.
            // We must go through the IDs in ascending order for this to work.
            const eventIdxs = (events as number[]).sort((a, b) => a - b).map((v, i) => v - i)
            for (const idx of eventIdxs) {
                if (newEvents[idx]?.locked) {
                    Log.error(`Cannot remove locked event at index ${idx}.`, SCOPE)
                    continue
                }
                deleted.push(...newEvents.splice(idx, 1))
            }
        } else {
            for (const event of events as string[] | BiosignalAnnotationEvent[]) {
                const eventId = typeof event === 'string' ? event : event.id
                for (let i=0; i<newEvents.length; i++) {
                    if (newEvents[i].id === eventId) {
                        if (newEvents[i].locked) {
                            Log.error(`Cannot remove locked event '${newEvents[i].label}'.`, SCOPE)
                            break
                        }
                        deleted.push(...newEvents.splice(i, 1))
                        break
                    }
                }
            }
        }
        this._setPropertyValue('events', newEvents, {
            source: context?.source,
            callback: () => newEvents,
        })
        return deleted
    }

    removeLabels (...labels: (string | number | AnnotationLabel)[]): AnnotationLabel[]
    removeLabels (context: PropertyChangeContext | null, ...labels: (string | number | AnnotationLabel)[]): AnnotationLabel[]
    removeLabels (contextOrFirst: PropertyChangeContext | string | number | AnnotationLabel | null, ...rest: (string | number | AnnotationLabel)[]): AnnotationLabel[] {
        if (this.annotationsLocked) {
            Log.error(`Cannot remove labels from a resource with locked annotations.`, SCOPE)
            return []
        }
        const context = _isPropertyChangeContext(contextOrFirst) ? contextOrFirst : null
        const labels = (_isPropertyChangeContext(contextOrFirst) ? rest : [contextOrFirst, ...rest]) as string[] | number[] | AnnotationLabel[]
        const deleted = [] as AnnotationLabel[]
        const newLabels = [...this._labels]
        // All arguments must be of the same type, so we can check the first element.
        if (typeof labels[0] === 'number') {
            // Remaining IDs must be offset when labels are removed from the preceding array.
            // We must go through the IDs in ascending order for this to work.
            const labelIdxs = (labels as number[]).sort((a, b) => a - b).map((v, i) => v - i)
            for (const idx of labelIdxs) {
                if (newLabels[idx]?.locked) {
                    Log.error(`Cannot remove locked label at index ${idx}.`, SCOPE)
                    continue
                }
                deleted.push(...newLabels.splice(idx, 1))
            }
        } else {
            for (const label of labels as string[] | AnnotationLabel[]) {
                const labelId = typeof label === 'string' ? label : label.id
                for (let i=0; i<newLabels.length; i++) {
                    if (newLabels[i].id === labelId) {
                        if (newLabels[i].locked) {
                            Log.error(`Cannot remove locked label '${newLabels[i].label}'.`, SCOPE)
                            break
                        }
                        deleted.push(...newLabels.splice(i, 1))
                        break
                    }
                }
            }
        }
        this._setPropertyValue('labels', newLabels, {
            source: context?.source,
            callback: () => newLabels,
        })
        return deleted
    }

    async removeMontage (name: string) {
        const montage = this._montages.find(m => m.name === name)
        if (!montage) {
            return false
        }
        if (this._activeMontage === montage) {
            await this.setActiveMontage(null)
        }
        if (this._recordMontage === montage) {
            this.recordMontage = null
        }
        this.montages = this._montages.filter(m => m !== montage)
        try {
            await montage.destroy()
        } catch (e) {
            Log.warn(`Destroying montage ${name} of ${this.name} failed: ${String(e)}`, SCOPE)
        }
        return true
    }

    removeTrend (name: string): boolean {
        const trend = this._trends.get(name)
        if (!trend) {
            Log.error(`Cannot remove trend '${name}': not found on this recording.`, SCOPE)
            return false
        }
        const oldTrends = this.trends
        this._trends.delete(name)
        const newTrends = this.trends
        if (!this.dispatchPropertyChangeEvent('trends', newTrends, oldTrends, 'before')) {
            this._trends.set(name, trend)
            return false
        }
        trend.cancelTrendComputation()
        this.dispatchPropertyChangeEvent('trends', newTrends, oldTrends, 'after')
        return true
    }

    async requestSignals (range: number[], config?: ConfigChannelFilter): Promise<SignalRequest> {
        if (!this._service) {
            return { status: 'error', reason: 'The resource has no signal data service.' }
        }
        return this._service.requestSignals(range, config)
    }

    setActiveAnnotationSet (id: string) {
        const target = this._annotationSets.find(set => set.id === id)
        if (!target) {
            return false
        }
        if (id !== this._activeAnnotationSet || !target.visible) {
            this._setAnnotationSets(
                this._currentAnnotationSets().map(set => set.id === id ? { ...set, visible: true } : set),
                id,
            )
        }
        return true
    }

    async setActiveMontage (montage: number | string | null) {
        const prevMontage = this.activeMontage
        if (montage === null) {
            // Use raw signals.
            prevMontage?.removeAllEventListeners()
            if (this._activeMontage) {
                this._activeMontage.stopCachingSignals()
            }
            this._releaseMontageScratch(prevMontage)
            this._setPropertyValue('activeMontage', null)
            return
        }
        if (typeof montage === 'string') {
            // Match montage name to montage index.
            for (let i=0; i<this._montages.length; i++) {
                if (this._montages[i].name === montage) {
                    montage = i
                    break
                } else if (i === this._montages.length - 1) {
                    // No match found.
                    return
                }
            }
        }
        if ((montage as number) >= 0 && (montage as number) < this._montages.length) {
            if (this._activeMontage?.name !== this._montages[montage as number].name) {
                // Tear down the previous montage's listeners only when we are
                // actually switching. Doing this unconditionally (which the
                // previous version did) strips the per-channel relay listener
                // installed below and never re-adds it on a same-name no-op
                // call, silently breaking redraws for the rest of the session.
                prevMontage?.removeAllEventListeners()
                this._activeMontage?.stopCachingSignals()
                this._releaseMontageScratch(prevMontage)
                this._setPropertyValue('activeMontage', this._montages[montage as number])
                // Relay channel updates to the resource listeners.
                this._activeMontage?.onPropertyChange('channels', () => {
                    this.dispatchPropertyChangeEvent('channels', this.channels, this.channels)
                }, this.id)
                // A montage rebuilt from its groups or its average has new channels and possibly a new layout, which a
                // view sets up the way it sets up a montage it switches to, so the rebuild is announced as the active
                // montage again.
                this._activeMontage?.onPropertyChange(['averageExclusions', 'groups'], () => {
                    this.dispatchPropertyChangeEvent('activeMontage', this.activeMontage, this.activeMontage)
                }, this.id)
                // Update filter settings in case they have changed since this montage was created/active.
                await this._activeMontage?.updateFilters()
                this.dispatchPropertyChangeEvent('activeMontage', this.activeMontage, prevMontage) // TODO: Deprecated.
            }
        }
    }

    setAnnotationSetVisible (id: string, visible: boolean) {
        const target = this._annotationSets.find(set => set.id === id)
        if (!target) {
            return false
        }
        if (target.visible !== visible) {
            this._setAnnotationSets(
                this._currentAnnotationSets().map(set => set.id === id ? { ...set, visible } : set)
            )
        }
        return true
    }

    setDefaultSensitivity (value: number) {
        this._setPropertyValue('sensitivity', value)
    }

    async setHighpassFilter (value: number | null, target?: string | number, scope: string = 'recording') {
        if (value === null) {
            value = 0
        } else if (value < 0) {
            Log.error(`Highpass filter value must be zero or greater, ${value} was given.`, SCOPE)
            return
        } else if (value === this.filters.highpass) {
            // Compare against the effective value (routing-aware), not the recording's raw state.
            // Otherwise a cascade montage with highpass=0.5 won't see a user set-to-0 click when
            // the recording's value happens to be 0 already.
            return
        }
        const prevState = { ...this.filters }
        // Route to the active montage when it owns its display state — the montage's own filter
        // store becomes the truth; the recording's stays untouched until the user switches back.
        // The dispatched event still carries `this.filters`, which (via the routing getter)
        // already returns the montage's new values — so subscribers at recording level see the
        // change without needing to know about the override mechanism.
        if (this._activeMontage?.applyToMontage) {
            await this._activeMontage.setHighpassFilter(value, target)
            this.dispatchPropertyChangeEvent('filters', this.filters, prevState)
            return
        }
        if (typeof target === 'number' && this._activeMontage) {
            // Channel index can only refer to montage channels.
            await this._activeMontage.setHighpassFilter(value, target)
        } else {
            if (scope === 'recording') {
                // TODO: Actually check for the type and only alter those channels.
                if (!target) {
                    this._filters.highpass = value
                    await this._activeMontage?.updateFilters()
                }
            } else if (this._activeMontage) {
                await this._activeMontage.setHighpassFilter(value, target)
            }
        }
        this.dispatchPropertyChangeEvent('filters', this.filters, prevState)
    }

    setInterruptions (interruptions: SignalInterruptionMap) {
        const prevState = this.interruptions
        this._interruptions = interruptions
        // Set updated interruptions in montages.
        for (const montage of this._montages) {
            montage.setInterruptions(interruptions)
        }
        this.dispatchPropertyChangeEvent('interruptions', this.interruptions, prevState)
    }

    async setLowpassFilter (value: number | null, target?: string | number, scope: string = 'recording') {
        if (value === null) {
            value = 0
        } else if (value < 0) {
            Log.error(`Lowpass filter value must be zero or greater, ${value} was given.`, SCOPE)
            return
        } else if (value === this.filters.lowpass) {
            // See setHighpassFilter — compare against the effective value, not the recording's raw state.
            return
        }
        const prevState = { ...this.filters }
        // See setHighpassFilter — route per active-montage flag, with dispatch retained.
        if (this._activeMontage?.applyToMontage) {
            await this._activeMontage.setLowpassFilter(value, target)
            this.dispatchPropertyChangeEvent('filters', this.filters, prevState)
            return
        }
        if (typeof target === 'number' && this._activeMontage) {
            // Channel index can only refer to montage channels.
            await this._activeMontage.setLowpassFilter(value, target)
        } else {
            if (scope === 'recording') {
                if (!target) {
                    this._filters.lowpass = value
                    await this._activeMontage?.updateFilters()
                }
            } else if (this._activeMontage) {
                await this._activeMontage.setLowpassFilter(value, target)
            }
        }
        this.dispatchPropertyChangeEvent('filters', this.filters, prevState)
    }

    setMemoryManager (manager: MemoryManager | null) {
        this._memoryManager?.removeRearrangeHandler(this.id)
        this._memoryManager = manager
        // The export properties are what every montage set up from now on reads the signals through, so they follow
        // the region when a rearrange moves it; a montage set up from stale ones reads where the signals were.
        manager?.onRearrange(moves => {
            if (this._mutexProps) {
                this._mutexProps = shiftMutexProperties(this._mutexProps, moves)
            }
            return this._followRearrange(moves)
        }, this.id)
    }

    async setNotchFilter (value: number | null, target?: string | number, scope: string = 'recording') {
        if (value === null) {
            value = 0
        } else if (value < 0) {
            Log.error(`Notch filter value must be zero or greater, ${value} was given.`, SCOPE)
            return
        } else if (value === this.filters.notch) {
            // See setHighpassFilter — compare against the effective value, not the recording's raw state.
            return
        }
        const prevState = { ...this.filters }
        // See setHighpassFilter — route per active-montage flag, with dispatch retained.
        if (this._activeMontage?.applyToMontage) {
            await this._activeMontage.setNotchFilter(value, target)
            this.dispatchPropertyChangeEvent('filters', this.filters, prevState)
            return
        }
        if (typeof target === 'number' && this._activeMontage) {
            // Channel index can only refer to montage channels.
            await this._activeMontage.setNotchFilter(value, target)
        } else {
            if (scope === 'recording') {
                if (!target) {
                    this._filters.notch = value
                    await this._activeMontage?.updateFilters()
                }
            } else if (this._activeMontage) {
                await this._activeMontage.setNotchFilter(value, target)
            }
        }
        this.dispatchPropertyChangeEvent('filters', this.filters, prevState)
    }

    async setSignalPolarityInverted (inverted: boolean, ...indices: number[]) {
        if (!this._service) {
            Log.error(`Cannot set signal polarity, the resource has no signal data service.`, SCOPE)
            return false
        }
        if (!(await this._service.setSignalPolarityInverted(inverted, ...indices))) {
            return false
        }
        const prevState = new Set(this._invertedSignals)
        // Without indices the whole recording is marked; the channel count stands in for the
        // source signal count, which only the reader's header knows.
        const marked = indices.length ? indices : [...this._channels.keys()]
        for (const index of marked) {
            if (inverted) {
                this._invertedSignals.add(index)
            } else {
                this._invertedSignals.delete(index)
            }
        }
        // The montage derives from the source signals, so everything it has cached is stale even
        // though nothing about the montage itself changed.
        await this._activeMontage?.invalidateCache()
        this.dispatchPropertyChangeEvent('invertedSignals', this._invertedSignals, prevState)
        return true
    }

    setTrustedInterruptions (interruptions: SignalInterruptionMap) {
        this._trustedInterruptions = interruptions
        this.setInterruptions(interruptions)
        // A complete table makes every position's timing known — lift any navigation
        // restriction immediately; the reader confirms with its next progress report once the
        // activation flow has delivered the table to it.
        this.exploredEnd = -1
        if (this._service?.isReady) {
            // The reader is already set up (e.g. injection after activation): deliver directly.
            this._service.setInterruptions(interruptions, true)
        }
    }

    async setupCache () {
        if (!this._service) {
            Log.error(`Cannot setup cache before service has been set.`, SCOPE)
            return null
        }
        const derivationSlots = this._derivationCacheSlotsForCommission()
        const result = await this._service.setupCache(this._dataDuration, derivationSlots)
        if (result) {
            this._cacheProps = result
        }
        return this._cacheProps
    }

    async setupMutex (): Promise<MutexExportProperties | null> {
        if (!this._service) {
            Log.error(`Cannot setup cache before service has been set.`, SCOPE)
            return null
        }
        const derivationSlots = this._derivationCacheSlotsForCommission()
        const result = await this._service.setupMutex(derivationSlots).then(response => {
            if (response) {
                Log.debug(`Mutex cache for raw signal data initiated.`, SCOPE)
                this._mutexProps = response
                return response
            } else {
                Log.error(`Mutex cache initialization failed.`, SCOPE)
                return null
            }
        }).catch((e: unknown) => {
            Log.error(`Failed to set up mutex in worker.`, SCOPE, e as Error)
            return null
        })
        return result
    }

    async unload () {
        // The load in progress is superseded in the call itself, ahead of the release awaited below.
        const superseded = super.unload()
        this.dispatchEvent(ResourceEvents.UNLOAD, 'before')
        await superseded
        await this.releaseBuffers()
        this.dispatchEvent(ResourceEvents.UNLOAD, 'after')
    }
}
