/**
 * Biosignal montage.
 * @package    epicurrents/core
 * @copyright  2021 Sampsa Lohi
 * @license    Apache-2.0
 */

import { Log } from 'scoped-event-log'
import type {
    BiosignalFilters,
    BiosignalLaterality,
    BiosignalMontage,
    BiosignalMontageGroupedTemplate,
    BiosignalMontageReferenceSignal,
    BiosignalMontageSideOrder,
    BiosignalMontageTemplate,
    BiosignalResource,
    BiosignalSetup,
    BiosignalTrend,
    MontageChannel,
    SetFiltersResponse,
    SignalDataCache,
    SignalInterruption,
    SignalInterruptionMap,
} from '#types/biosignal'
import type {
    ConfigBiosignalMontage,
    ConfigChannelFilter,
    ConfigChannelLayout,
    ConfigMapChannels,
    ConfigSchema,
    ResourceConfig,
} from '#types/config'
import type {
    MemoryManager,
    SignalCachePart,
    SignalCacheResponse,
} from '#types/service'
import type { MutexExportProperties } from 'asymmetric-io-mutex'
import {
    calculateSignalOffsets,
    combineAllSignalParts,
    combineSignalParts,
    isContinuousSignal,
    mapMontageChannels,
    shouldDisplayChannel,
} from '#util/signal'
import { expandMontageTemplate, isGroupedTemplate, listMontageGroups } from '#util/montage'
import { NUMERIC_ERROR_VALUE } from '#util/constants'
import GenericAsset from '#assets/GenericAsset'
import MontageService from '../service/MontageService'

/**
 * Configuration schema for biosignal montages.
 */
const CONFIG_SCHEMA = {
    context: 'biosignal_montage',
    fields: [
        // Properties that can be modified with an external config.
        {
            name: 'label',
            type: 'string',
        },
    ],
    name: 'Biosignal montage configuration',
    type: 'epicurrents_configuration',
    version: '1.0',
} as ConfigSchema

const SCOPE = 'GenericBiosignalMontage'

export default abstract class GenericBiosignalMontage extends GenericAsset implements BiosignalMontage {
    protected _channels: MontageChannel[] = []
    /**
     * Spacing of the last channel layout given with `setChannelLayout`, without its layout and group heights, so that
     * a montage rebuilt from its groups is laid out as it was.
     */
    protected _channelLayout: ConfigChannelLayout | null = null
    protected _cachedSignals = {
        start: 0,
        end: 0,
        signals: []
    } as SignalCachePart
    protected _cacheParts = [] as SignalCachePart[]
    protected _config: BiosignalMontageTemplate | null =  null
    /** Groups of a grouped template hidden from the montage. */
    protected _disabledGroups = [] as { laterality: BiosignalLaterality, name: string }[]
    protected _filters = {
        bandreject: [],
        highpass: 0,
        lowpass: 0,
        notch: 0,
    } as BiosignalFilters
    /**
     * The grouped template the montage was built from, resolved against its base; `_config` holds its expansion. Null
     * for a montage built from a flat template.
     */
    protected _groupedTemplate: BiosignalMontageGroupedTemplate | null = null
    protected _highlights = new Map<string, unknown>()
    protected _applyToMontage: boolean = false
    protected _label: string
    protected _pageLength: number | null = null
    protected _pageStep: number | null = null
    protected _reference: BiosignalMontageReferenceSignal = null
    protected _recording: BiosignalResource
    protected _sensitivity: number | null = null
    protected _service: MontageService
    protected _setup: BiosignalSetup
    protected _sideOrder: BiosignalMontageSideOrder = 'left'
    protected _timebaseUnit: string | null = null
    protected _trends = new Map<string, BiosignalTrend>()

    constructor (
        name: string,
        recording: BiosignalResource,
        setup: BiosignalSetup,
        template?: BiosignalMontageTemplate | BiosignalMontageGroupedTemplate,
        manager?: MemoryManager,
        config?: ConfigBiosignalMontage,
    ) {
        super(name, recording.modality)
        this._label = config?.label || name
        this._recording = recording
        this._setup = setup
        this._service = new MontageService(this, manager, config?.overrideWorker)
        this._sideOrder = config?.sideOrder === 'right' ? 'right' : 'left'
        if (template) {
            this.setupChannels(template)
        }
    }
    get applyToMontage () {
        return this._applyToMontage
    }
    set applyToMontage (value: boolean) {
        this._setPropertyValue('applyToMontage', value)
    }
    get cacheStatus ()  {
        return this._cachedSignals
    }
    // Getters and setters.
    get channels () {
        return this._channels
    }
    set channels (channels: MontageChannel[]) {
        for (const chan of channels) {
            // Trigger a general channels update if any property of a channel changes.
            chan.addEventListener(/.+/, async (event) => {
                if (event.detail.property === 'filters') {
                    await this.updateFilters()
                }
                this.dispatchPropertyChangeEvent('channels', this._channels, this._channels)
            }, this._id)
        }
        this._setPropertyValue('channels', channels)
    }
    get config () {
        return this._config
    }
    get filters () {
        // When this montage owns its display state (`applyToMontage` true), return montage-level
        // values authoritatively — no fallback to the recording. Otherwise return montage values
        // with the recording's values as the secondary source (current behaviour for normal
        // montages, where the recording-level setting is the user's "global" filter choice).
        if (this._applyToMontage) {
            return {
                bandreject: [...this._filters.bandreject],
                highpass: this._filters.highpass,
                lowpass: this._filters.lowpass,
                notch: this._filters.notch,
            }
        }
        return {
            bandreject: [...this._filters.bandreject, ...this._recording.filters.bandreject],
            highpass: this._filters.highpass || this._recording.filters.highpass,
            lowpass: this._filters.lowpass || this._recording.filters.lowpass,
            notch: this._filters.notch || this._recording.filters.notch,
        }
    }
    set filters (value: BiosignalFilters) {
        this._filters = {
            bandreject: [...value.bandreject],
            highpass: value.highpass,
            lowpass: value.lowpass,
            notch: value.notch,
        }
        this._setPropertyValue('filters', this._filters)
    }
    get groups () {
        if (!this._groupedTemplate) {
            return []
        }
        return listMontageGroups(this._groupedTemplate, {
            disabledGroups: this._disabledGroups,
            sideOrder: this._sideOrder,
        })
    }
    get hasCommonReference () {
        return this._reference?.common || false
    }
    get highlights () {
        const highlightsObj = new Object(null) as { [key:string]: unknown }
        for (const [context, highlights] of this._highlights) {
            highlightsObj[context] = highlights
        }
        return highlightsObj
    }
    get isCascade () {
        return false
    }
    get label () {
        return this._label
    }
    set label (label: string) {
        this._setPropertyValue('label', label)
    }
    get pageLength () {
        return this._pageLength
    }
    set pageLength (value: number | null) {
        this._setPropertyValue('pageLength', value)
    }
    get pageStep () {
        return this._pageStep
    }
    set pageStep (value: number | null) {
        this._setPropertyValue('pageStep', value)
    }
    get recording () {
        return this._recording
    }
    get reference () {
        return this._reference
    }
    get referenceLabel () {
        return this._reference?.label || ''
    }
    get setup () {
        return this._setup
    }
    get service () {
        return this._service
    }
    get serviceId () {
        return this._service.id
    }
    get sensitivity () {
        return this._sensitivity
    }
    set sensitivity (value: number | null) {
        if (value !== null && value <= 0) {
            Log.error(`Cannot set montage sensitivity to ${value}; value must be greater than zero.`, SCOPE)
            return
        }
        this._setPropertyValue('sensitivity', value)
    }
    get sideOrder () {
        return this._sideOrder
    }
    get timebaseUnit () {
        return this._timebaseUnit
    }
    set timebaseUnit (value: string | null) {
        this._setPropertyValue('timebaseUnit', value)
    }
    get trends () {
        const trendsObj = new Object(null) as { [key: string]: BiosignalTrend }
        for (const [name, trend] of this._trends) {
            trendsObj[name] = trend
        }
        return trendsObj
    }
    get visibleChannels () {
        return this._channels.filter(c => shouldDisplayChannel(c, false))
    }

    ///////////////////////////////////////////////////
    //                   METHODS                     //
    ///////////////////////////////////////////////////

    /** Expand the grouped template into `_config` with the montage's side order and hidden groups. */
    protected _expandGroups () {
        if (this._groupedTemplate) {
            this._config = expandMontageTemplate(this._groupedTemplate, {
                disabledGroups: this._disabledGroups,
                sideOrder: this._sideOrder,
            })
        }
    }

    /**
     * Rebuild a montage built from a grouped template once its side order or its hidden groups have changed. The
     * worker is remapped before the channels on this thread, so that a read the new channels prompt is answered with
     * them. A concrete montage implements `mapChannels` by setting `channels`, which announces the change.
     * @param restore - Puts the previous side order and hidden groups back if the worker refuses the remap.
     * @returns True if the montage was rebuilt.
     */
    protected async _rebuildGroups (restore: () => void) {
        const previous = this._config
        this._expandGroups()
        if (!(await this._service.remapChannels())) {
            restore()
            this._config = previous
            return false
        }
        // A copy, because setting an array property replaces the contents of the array it holds.
        const discarded = [...this._channels]
        this._cachedSignals = { start: 0, end: 0, signals: [] }
        this._cacheParts = []
        this.mapChannels()
        if (this._channelLayout) {
            // Mapping lays the channels out with the module's spacing; a host that gave the montage its own gets it
            // back.
            this.setChannelLayout({ ...this._channelLayout })
        }
        for (const chan of discarded) {
            if (!this._channels.includes(chan)) {
                chan.removeAllEventListeners()
            }
        }
        await this.updateFilters()
        return true
    }

    addHighlightContext (name: string, context: unknown) {
        if (this._highlights.has(name)) {
            Log.error(`Could not add duplicate highlight context ${name}.`, SCOPE)
            return false
        }
        const oldHighlights = this.highlights
        this._highlights.set(name, context)
        const newHighlights = this.highlights
        if (!this.dispatchPropertyChangeEvent('highlights', newHighlights, oldHighlights, 'before')) {
            this._highlights.delete(name)
            return false
        }
        this.dispatchPropertyChangeEvent('highlights', newHighlights, oldHighlights, 'after')
        return true
    }

    addTrend (trend: BiosignalTrend) {
        if (this._trends.has(trend.name)) {
            Log.error(`Could not add duplicate trend '${trend.name}'.`, SCOPE)
            return false
        }
        const oldTrends = this.trends
        this._trends.set(trend.name, trend)
        const newTrends = this.trends
        if (!this.dispatchPropertyChangeEvent('trends', newTrends, oldTrends, 'before')) {
            this._trends.delete(trend.name)
            return false
        }
        this.dispatchPropertyChangeEvent('trends', newTrends, oldTrends, 'after')
        return true
    }

    async cacheSignals (..._ranges: [number, number][]) {

    }

    configure (config: ResourceConfig) {
        super.configure(config, CONFIG_SCHEMA, this)
    }

    async destroy () {
        for (const trend of this._trends.values()) {
            trend.cancelTrendComputation()
        }
        try {
            // The service's shutdown is the only thing that terminates the montage worker.
            await this._service?.destroy()
        } finally {
            // Asset teardown removes the channel listeners too, so the channels are dropped only after it. It runs when
            // the shutdown is refused as well, and the refusal still reaches the caller.
            super.destroy()
            this._cacheParts.length = 0
            this._cachedSignals = { start: 0, end: 0, signals: [] }
            this._channels = []
            this._highlights.clear()
            this._trends.clear()
        }
    }

    async getAllSignals (range: number[], config?: ConfigChannelFilter): Promise<SignalCacheResponse> {
        // Check if we have the requested signals in cache.
        const derivedSignals = {
            start: range[0],
            end: range[1],
            signals: []
        } as SignalCachePart
        // First check if the requested range has been cached.
        if (this._cachedSignals.start <= range[0] && this._cachedSignals.end >= range[1]) {
            for (let i=0; i<this._cachedSignals.signals.length; i++) {
                // Exlude channels based on request or missing active signal.
                if (
                    config?.include?.length && config.include.indexOf(i) === -1 ||
                    config?.exclude?.length && config.exclude.indexOf(i) !== -1 ||
                    this._channels[i].active === NUMERIC_ERROR_VALUE
                ) {
                    derivedSignals.signals.push({
                        data: new Float32Array(),
                        samplingRate: 0,
                    })
                    continue
                }
                const start = Math.max(
                    Math.round((range[0] - this._cachedSignals.start)*this._channels[i].samplingRate),
                    0
                )
                const end = Math.min(
                    Math.round((range[1] - this._cachedSignals.start)*this._channels[i].samplingRate),
                    this._channels[i].samplingRate*this._recording.totalDuration
                )
                derivedSignals.signals.push({
                    data: this._cachedSignals.signals[i].data.subarray(start, end),
                    samplingRate: this._cachedSignals.signals[i].samplingRate
                })
            }
            return derivedSignals
        }
        const response = await this._service.getSignals(range, config)
        if (!response?.signals || !response.signals.length) {
            if (this._service.hasQueuedRead) {
                // A newer view displaced this read before it ran. Expected during navigation — the
                // newer request draws in this one's place.
                Log.debug(`Read of range [${range[0]}, ${range[1]}] was superseded by a newer view.`, SCOPE)
            } else {
                Log.error(`Could not get signals for requested range [${range[0]}, ${range[1]}].`, SCOPE)
            }
            return null
        }
        // Check that montages actually match.
        if (!config && this._channels.length !== response.signals.length) {
            Log.error(`Worker response had an invalid number of montage channels (` +
                `expected ${this._channels.length}, received ${response.signals.length}` +
            `).`, SCOPE)
            return null
        }
        for (let i=0; i<response.signals.length; i++) {
            derivedSignals.signals.push(response.signals[i])
        }
        return derivedSignals
    }

    async getChannelSignal (channel: number | string, range: number[], config?: ConfigChannelFilter):
    Promise<SignalCacheResponse> {
        // This is just an alias for getAllSignals with a channel filter.
        if (!config) {
            // Initialize config.
            config = { include: [] as number[] }
        }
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
        return this.getAllSignals(range, config)
    }

    getInterruptions (useCacheTime = false): SignalInterruption[] {
        return this._recording.getInterruptions(useCacheTime)
    }

    getTrend (name: string) {
        return this._trends.get(name) || null
    }

    mapChannels (config?: ConfigMapChannels) {
        return mapMontageChannels(this._setup, config)
    }

    async releaseBuffers (config: { removeFromManager?: boolean } = {}) {
        await this._service?.unload(config?.removeFromManager)
    }

    /**
     * Level 1 of the three-level cache lifecycle. Delegates to the service's
     * own Level 1 path, which keeps the montage worker's mutex coupling intact
     * but drops in-flight caching state and the signal-array views.
     */
    async releaseSignalArrays () {
        await this._service?.releaseSignalArrays()
    }

    async releaseWorker () {
        await this._service?.releaseWorker()
    }

    removeHighlightContext (name: string) {
        if (!this._highlights.has(name)) {
            Log.error(`Could not find highlight context ${name}.`, SCOPE)
            return false
        }
        const oldHighlights = this.highlights
        const saved = this._highlights.get(name)
        this._highlights.delete(name)
        const newHighlights = this.highlights
        if (!this.dispatchPropertyChangeEvent('highlights', newHighlights, oldHighlights, 'before')) {
            this._highlights.set(name, saved)
            return false
        }
        this.dispatchPropertyChangeEvent('highlights', newHighlights, oldHighlights, 'after')
        return true
    }

    removeAllHighlights () {
        const oldHighlights = this.highlights
        const saved = new Map(this._highlights)
        this._highlights.clear()
        const newHighlights = this.highlights
        if (!this.dispatchPropertyChangeEvent('highlights', newHighlights, oldHighlights, 'before')) {
            for (const [k, v] of saved) {
                this._highlights.set(k, v)
            }
            return
        }
        this.dispatchPropertyChangeEvent('highlights', newHighlights, oldHighlights, 'after')
    }

    removeAllTrends () {
        if (!this._trends.size) {
            return
        }
        const oldTrends = this.trends
        const saved = new Map(this._trends)
        for (const trend of saved.values()) {
            trend.cancelTrendComputation()
        }
        this._trends.clear()
        const newTrends = this.trends
        if (!this.dispatchPropertyChangeEvent('trends', newTrends, oldTrends, 'before')) {
            for (const [k, v] of saved) {
                this._trends.set(k, v)
            }
            return
        }
        this.dispatchPropertyChangeEvent('trends', newTrends, oldTrends, 'after')
    }

    removeTrend (name: string) {
        const trend = this._trends.get(name)
        if (!trend) {
            Log.error(`Could not find trend '${name}'.`, SCOPE)
            return false
        }
        const oldTrends = this.trends
        trend.cancelTrendComputation()
        this._trends.delete(name)
        const newTrends = this.trends
        if (!this.dispatchPropertyChangeEvent('trends', newTrends, oldTrends, 'before')) {
            this._trends.set(name, trend)
            return false
        }
        this.dispatchPropertyChangeEvent('trends', newTrends, oldTrends, 'after')
        return true
    }

    removeAllEventListeners (subscriber?: string) {
        for (const chan of this._channels) {
            chan.removeAllEventListeners(subscriber)
        }
        super.removeAllEventListeners(subscriber)
    }

    resetChannels(): void {
    }

    async resetGroups () {
        if (!this._groupedTemplate || !this._disabledGroups.length) {
            return false
        }
        const previous = this._disabledGroups
        const groups = this.groups
        this._disabledGroups = []
        if (!(await this._rebuildGroups(() => { this._disabledGroups = previous }))) {
            return false
        }
        this.dispatchPropertyChangeEvent('groups', this.groups, groups)
        return true
    }

    async resetSignalCache () {
        await this.releaseBuffers()
        this._cachedSignals = {
            start: 0,
            end: 0,
            signals: []
        }
    }

    saveSignalsToCache (newPart: SignalCachePart) {
        // Initialize channels if they are not set yet.
        if (!this._cachedSignals.signals.length) {
            this._cachedSignals.signals = this._channels.map((chan) => {
                return { data: new Float32Array(), samplingRate: chan.samplingRate }
            })
        }
        // Combine signal parts if possible.
        if (!combineSignalParts(this._cachedSignals, newPart)) {
            // Cound not combine this part directly, save it in temporary parts.
            // The new part can extend more than one existing part, so combine any overlapping parts.
            this._cacheParts = combineAllSignalParts(newPart, ...this._cacheParts)
            // Try again to combine into main cache.
            if (isContinuousSignal(...this._cacheParts, this._cachedSignals)) {
                this._cachedSignals = combineAllSignalParts(this._cachedSignals, ...this._cacheParts)[0]
                this._cacheParts = []
            }
        }
    }

    setChannelLayout (config?: ConfigChannelLayout) {
        if (config) {
            const { groupHeights: _heights, layout: _layout, ...spacing } = config
            this._channelLayout = spacing
        }
        if (config && !config.layout?.length) {
            // Respect saved layout if new one is not given. Group heights index the layout's groups, so they come
            // with it; a caller passing a layout of its own passes heights for it too.
            config.layout = this._config?.layout
            config.groupHeights ??= this._config?.groupHeights
        }
        calculateSignalOffsets(this._channels, config)
    }

    async setGroupEnabled (name: string, enabled: boolean, laterality?: 's' | 'd') {
        if (!this._groupedTemplate) {
            Log.warn(`Montage '${this.name}' was not built from a grouped template and has no groups to show.`, SCOPE)
            return false
        }
        const groups = this.groups
        const targets = groups.filter(g => g.name === name && (!laterality || g.laterality === laterality))
        if (!targets.length) {
            const side = laterality ? ` on side '${laterality}'` : ''
            Log.warn(`Montage '${this.name}' places no group '${name}'${side}.`, SCOPE)
            return false
        }
        const changed = targets.filter(g => g.enabled !== enabled)
        if (!changed.length) {
            return false
        }
        const previous = this._disabledGroups
        const isTarget = (g: { laterality: BiosignalLaterality, name: string }) => {
            return changed.some(t => t.name === g.name && t.laterality === g.laterality)
        }
        this._disabledGroups = enabled
                             ? previous.filter(g => !isTarget(g))
                             : [...previous, ...changed.map(g => ({ laterality: g.laterality, name: g.name }))]
        if (!(await this._rebuildGroups(() => { this._disabledGroups = previous }))) {
            return false
        }
        this.dispatchPropertyChangeEvent('groups', this.groups, groups)
        return true
    }

    setInterruptions (interruptions: SignalInterruptionMap) {
        this._service.setInterruptions(interruptions)
    }

    async setHighpassFilter (value: number, target?: string | number) {
        if (typeof target === 'number') {
            this._channels[target].highpassFilter = value
        } else {
            this._filters.highpass = value
        }
        return this.updateFilters()
    }

    async setLowpassFilter (value: number, target?: string | number) {
        if (typeof target === 'number') {
            this._channels[target].lowpassFilter = value
        } else {
            this._filters.lowpass = value
        }
        return this.updateFilters()
    }

    async setNotchFilter (value: number, target?: string | number) {
        if (typeof target === 'number') {
            this._channels[target].notchFilter = value
        } else {
            this._filters.notch = value
        }
        return this.updateFilters()
    }

    async setSideOrder (order: BiosignalMontageSideOrder) {
        if (order !== 'left' && order !== 'right') {
            Log.error(`Invalid side order '${String(order)}'; must be 'left' or 'right'.`, SCOPE)
            return false
        }
        if (order === this._sideOrder) {
            return false
        }
        const previous = this._sideOrder
        const groups = this.groups
        this._sideOrder = order
        if (this._groupedTemplate && !(await this._rebuildGroups(() => { this._sideOrder = previous }))) {
            return false
        }
        this.dispatchPropertyChangeEvent('sideOrder', order, previous)
        if (this._groupedTemplate) {
            this.dispatchPropertyChangeEvent('groups', this.groups, groups)
        }
        return !!this._groupedTemplate
    }

    setupChannels (config: BiosignalMontageTemplate | BiosignalMontageGroupedTemplate) {
        if (isGroupedTemplate(config)) {
            if (!Array.isArray(config.groups)) {
                Log.error(`Grouped template of montage '${this.name}' must be resolved against its base first.`, SCOPE)
                return
            }
            this._groupedTemplate = config
            this._expandGroups()
        } else {
            this._groupedTemplate = null
            this._config = config
        }
        if (!this._config) {
            return
        }
        // Save reference information.
        this._reference = this._config.reference?.common ? {
            common: true,
            description: this._config.reference?.description || 'unknown',
            label: this._config.reference?.label || '',
            type: this._config.reference?.type || 'unknown',
        } : null
        // We can prepare the worker now that montage setup is complete.
        this._service.setupWorker()
    }

    async setupServiceWithCache (cache: SignalDataCache) {
        return this._service.setupMontageWithCache(cache)
    }

    async invalidateCache () {
        await this._service.invalidateCache()
    }

    async setupServiceWithInputMutex (inputProps: MutexExportProperties) {
        return this._service.setupMontageWithInputMutex(inputProps)
    }

    async setupServiceWithSharedWorker (port: MessagePort) {
        return this._service.setupMontageWithSharedWorker(port)
    }

    stopCachingSignals () {

    }

    async updateFilters (): Promise<SetFiltersResponse> {
        const response = await this._service.setFilters()
        return response
    }
}
