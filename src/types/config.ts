/**
 * Config types.
 * @package    epicurrents/core
 * @copyright  2021 Sampsa Lohi
 * @license    Apache-2.0
 */

import { GenericBiosignalLabel } from '#assets/biosignal/components'
import { AnnotationLabel, PropertyChangeHandler } from './application'
import {
    BiosignalAnnotationEvent,
    BiosignalChannelDerivationTemplate,
    BiosignalChannelTemplate,
    BiosignalFilterType,
    BiosignalMontageGroupedTemplate,
    BiosignalMontageSideOrder,
    BiosignalMontageTemplate,
    SetupChannel,
} from './biosignal'
import { MediaDataset } from './dataset'
import type { SignalCachePart } from './service'
import { StudyContextCollection } from './study'

/**
 * Metadata describing a settings write, forwarded into the dispatched change event.
 *
 * Kept separate from `PropertyChangeContext`, whose `callback` and `event` fields have no meaning
 * for a settings field: a settings write has no backing property to hand to a mutator, and its
 * event name is fixed by the tree it lands in.
 */
export type SettingsChangeContext = {
    /**
     * Whether a user made the change (`'user'`, the default when omitted) or it was applied
     * programmatically (`'system'`).
     *
     * A listener that writes the change back out — to device storage, or to a settings backend
     * shared across the user's machines — must ignore `'system'` writes. Applying a stored set
     * marks every field it restores as system-originated for exactly that reason; treating those
     * as edits would write the restored values straight back to where they came from.
     */
    source?: 'system' | 'user'
}
/**
 * Core settings, expandable with modules.
 */
export interface AppSettings {
    _CLONABLE: ClonableAppSettings
    app: BaseModuleSettings & {
        /**
         * Upper bound on the recording-time duration of a single block in the rolling-window cache, in seconds.
         *
         * The actual block duration is computed per recording from the available cache budget and the recording's
         * total channel sample rate: three blocks must fit inside `maxLoadCacheSize`. The computed value is then
         * clamped to `[60 s, dataBlockDuration]` so very high-bandwidth recordings still get usable blocks while
         * typical PSG-class recordings get blocks in the 10–60 min range that matches typical viewer page lengths.
         *
         * Used only when the full recording does not fit inside `maxLoadCacheSize`; small recordings load fully and
         * ignore this value. Default 3600 s (60 min).
         */
        dataBlockDuration: number
        /**
         * Seconds of signal a rolling-cache block is read in at a time. Each part is inserted and announced before the
         * next is read, so the view can be drawn once the part holding it is in rather than after the whole block.
         * Rounded down to whole data records, and at least one. Default 300 s, about the longest page a sleep study is
         * read at; a deployment whose views run longer raises it.
         */
        dataBlockChunkDuration: number
        /**
         * Maximum number of bytes to load in one chunk. This will be rounded down to the nearest whole data record
         * size - 1 (because one data record may be added for signal interpolation).
         * If the size of a single data record is larger than dataChunkSize, the value will be rounded up to match one
         * data record.
         */
        dataChunkSize: number
        /**
         * Most studies a dataset starts loading as soon as it lists them from its input data source. Every study is
         * listed, and those past the limit load when they are activated, so a large source cannot start a reader for
         * every file it holds. A host listing studies of its own decides which to load and is not bound by this.
         * Default 50.
         */
        eagerStudyLoadLimit: number
        /** Messages ≥ this level will be logged. */
        logThreshold: "DEBUG" | "INFO" | "WARN" | "ERROR" | "DISABLE"
        /** Load files of this size directly. */
        maxDirectLoadSize: number
        /**
         * Maximum amount of raw signal data to cache in bytes.
         * Signal data type conversion must be taken into account, so if
         * data is, for excample, loaded as 16 bit EDF and cached as 32 bit
         * float array, only half this amount of EDF signal data can be loaded.
         */
        maxLoadCacheSize: number
        /**
         * Milliseconds to pause between consecutive chunk reads in `cacheSignals` so the consumer
         * thread (typically the main UI thread) has time to react to each chunk's `'cache-signals'`
         * message before the next chunk arrives. Without this delay the consumer's reactivity
         * cascade (Vue re-renders, Web Component lifecycle, WebGL trace updates) queues up faster
         * than it can run, freezing the UI even though the work is technically off-thread.
         *
         * Trade-off: total file-load time grows by N × this value (N = chunk count). Defaults to
         * 50 ms which keeps the UI responsive without noticeably slowing background caching.
         * Set to 0 to disable the yield (the previous parallel-overlap behaviour).
         */
        signalLoadingYieldMs: number
        /**
         * Path or URL of the host's user-settings backend, or an empty string (the default) to keep
         * settings on the local device only.
         *
         * When set, the interface additionally loads the signed-in user's stored settings from this
         * address when it starts and writes changed settings back to it, so a user's preferences
         * follow them between browsers and machines instead of living only in this device's storage.
         * The address is expected to answer `GET` with `{ "settings": { "<module>.<field>": value } }`
         * and to accept the same shape on `PUT`; requests are sent with same-origin credentials, and
         * any failure is logged and otherwise ignored — local storage remains the fallback.
         *
         * Only fields the owning module lists in `_userDefinable` are ever sent or applied, so a
         * compromised or misconfigured backend cannot reach settings the user could not set anyway.
         */
        /**
         * Address of a backend that stores the montages the signed-in user has defined, or an empty
         * string (the default) to keep them in this browser's storage only.
         *
         * The address answers `GET` with `{ "revision": string, "settings": document }`, where the
         * document is the interface's versioned montage document, and accepts `PUT` of
         * `{ "revision": string, "settings": document }`, refusing it with 409 when the stored
         * document has changed since the revision given. Requests are sent with same-origin
         * credentials, and any failure is logged and otherwise ignored — browser storage remains
         * the copy the montages are read from.
         */
        userMontagesBackend: string
        userSettingsBackend: string
    }
    interface: unknown
    /**
     * Settings for registered app modules.
     */
    modules: { [name: string]: BaseModuleSettings }
    /**
     * List of available services and should they be initialized or not.
     */
    services: {
        /**
         * ONNX machine learning model service.
         * NOTE: Since there is no single all-encompassing ONNX service, setting this to true has no effect (yet).
         */
        onnx: boolean
        /** Pyodide Python interpreter service. */
        pyodide: boolean
    },
    /**
     * Add a new update handler for the settings `field`.
     * @param field - Name of the field to watch. Direct updates this this field and any of its children trigger the handler.
     * @param handler - Handler method for the update.
     * @param caller - Optional unique caller name (for bulk removals).
     * @example
     * // Setup
     * addPropertyUpdateHandler('high.level.field', handler, 'caller')
     * // Update scenarios
     * onPropertyUpdate('high.level.field') // Triggers handler (field updated).
     * onPropertyUpdate('high.level.field.grand.child') // Triggers handler (child field updated).
     * onPropertyUpdate('high.level') // Does not trigger update.
     */
    addPropertyUpdateHandler (field: string, handler: PropertyChangeHandler<SettingsValue>, caller?: string): void
    /**
     * Apply a settings `snapshot` taken with {@link AppSettings._CLONABLE} to this settings object.
     *
     * Intended for a worker, which keeps its own copy of the settings tree and receives the main
     * thread's state as a structured clone. Fields are assigned individually rather than by
     * replacing `app` and each module wholesale, so accessor properties and `_`-prefixed fields —
     * neither of which a snapshot carries — survive the write. A module the snapshot names and this
     * object does not know is registered.
     *
     * Applying a snapshot replicates state rather than editing it, so no property update handlers
     * run and nothing is dispatched on the event bus.
     *
     * @param snapshot - Settings snapshot, as produced by `_CLONABLE`.
     * @returns True if the snapshot was applied, false if it was not a settings snapshot.
     */
    applySnapshot (snapshot: ClonableAppSettings): boolean
    /**
     * Get the value stored at the given settings `field`.
     * @param field - Name of the settings field.
     * @param depth - Optional settings field depth. Positive values function as an index to the "field array"
     *                and negative values as an offset to the depth.
     * @example
     * getFieldValue('settings.field.somewhere.deep') // Returns the value of the property 'deep'.
     * getFieldValue('settings.field.somewhere.deep', 1) // Returns the value of 'field' ('settings' being index 0).
     * getFieldValue('settings.field.somewhere.deep', -1) // Returns the value of 'somewhere' (-1 offset from 'deep').
     */
    getFieldValue (field: string, depth?: number): SettingsValue
    /**
     * Signal that a settings property has updated, executing any handlers watching it or its parents.
     * @param field - Name of the updated field.
     * @param newValue - New value set to the field (optional).
     * @param oldValue - Previous value of the field (optional).
     */
    onPropertyUpdate (field: string, newValue?: SettingsValue, oldValue?: SettingsValue): void
    /**
     * Register a module's settings to the main settings object.
     * @param name - Unique name for the module.
     * @param moduleSettings - Settings for the module.
     */
    registerModule (name: string, moduleSettings: BaseModuleSettings): void
    /**
     * Remove all registered property update handlers.
     */
    removeAllPropertyUpdateHandlers (): void
    /**
     * Remove all property update handlers registered to the given `caller`.
     * @param caller - Unique name of the caller.
     */
    removeAllPropertyUpdateHandlersFor (caller: string): void
    /**
     * Remove the given `handler` from the given `field`'s watchers.
     * @param field - Name of the settings field. Applies to handlers watching this field and any of its children.
     * @param handler - The handler to remove.
     * @example
     * // Setup
     * addPropertyUpdateHandler('high.level.field', handler)
     * // Removal scenarios
     * removePropertyUpdateHandler('high.level.field', handler) // Handler is removed (field match).
     * removePropertyUpdateHandler('high.level', handler) // Handler is removed (parent field match).
     * removePropertyUpdateHandler('high.level.field.grand.child', handler) // Not removed (child field match).
     */
    removePropertyUpdateHandler (field: string, handler: PropertyChangeHandler<SettingsValue>): void
    /**
     * Set a new `value` the the given settings `field`.
     * @param field - Name of the settings field.
     * @param value - New value for the field.
     * @param context - Optional metadata describing the write; see {@link SettingsChangeContext}.
     * @returns true if a field value was changed, false otherwise.
     */
    setFieldValue (field: string, value: SettingsValue, context?: SettingsChangeContext): boolean
    /**
     * Unregister a module's settings from the main settings object.
     * @param name - Unique name of the module.
     */
    unregisterModule (name: string): void
}
/**
 * Common settings for all modules.
 */
export type BaseModuleSettings = {
    /**
     * All the properties (settings) in this module that can be  modified by the user and saved locally.
     * Key is the name of the setting and value is the constructor of the allowed value type.
     */
    _userDefinable?: { [field: string]: SettingsValueConstructor }
    /** Should a centralized manager be used to control memory available to resources. */
    useMemoryManager: boolean
}
/**
 * Core app settings with the non-serializable properties removed.
 */
export type ClonableAppSettings = Pick<AppSettings, "app" | "modules">
export type ClonableModuleSettings = {
    [key: string]: unknown
    useMemoryManager: boolean
}
/**
 * Settings common to all biosignal type resources.
 */
export type CommonBiosignalSettings = {
    events: {
        convertPatterns: [string, BiosignalAnnotationEvent][]
        ignorePatterns: string[]
    }
    /** Show channels that tha have been marked hidden on the EEG trace. */
    showHiddenChannels: boolean
    /** Show channels that are missing from the source file on the EEG trace. */
    showMissingChannels: boolean
    /** Should the resource be automatically unloaded from memory when it is closed. */
    unloadOnClose: boolean
    /**
     * Frequency bands surfaced by the FFT analysis tool. Each entry adds a
     * vertical guideline at `upperLimit` Hz, an optional symbol label at the
     * band's left edge, and a per-band power-density row in the side panel.
     * Modalities without canonical bands (e.g. accelerometry) can leave this
     * empty; the FFT spectrum still draws — only the band annotations drop.
     */
    frequencyBands?: { name: string, symbol?: string, upperLimit: number }[]
    /////////////////////
    // Filter settings //
    /////////////////////
    /** Default filters to apply to new biosignal recordings. */
    defaultFilters?: {
        /** Default highpass filter frequency in Hz (0 to disable). */
        highpass: number
        /** Default lowpass filter frequency in Hz (0 to disable). */
        lowpass: number
        /** Default notch filter frequency in Hz (0 to disable). */
        notch: number
    }
    /**
     * Channel types and the associated default filter types that should be applied to this channel.
     * @example
     * { eeg: ['highpass', 'lowpass', 'notch'] }
     */
    filterChannelTypes?: {
        [type: string]: BiosignalFilterType[]
    }
    /**
     * The amount of padding is always a compromise between overhead from the extra signal data that needs to be
     * processed and possible artefacts introduced by filtering; the slower and larger amplitude the waves,
     * the more padding is needed to avoid significant artefacts. Use this amount of signal data (in seconds) as
     * padding at both ends.
     */
    filterPaddingSeconds?: number
    /////////////////////////
    // Setups and montages //
    /////////////////////////
    /**
     * Default montages for different setups, as `[name, label]` in the order a recording lists them. An entry may
     * give a template of its own as a third item, used in place of the module's template of that name; the montage
     * keeps the entry's place in the list either way. The template goes by the entry's name, whatever its own, so it
     * is also the base a template naming that montage is resolved against.
     */
    defaultMontages?: {
        [setup: string]: [
            name: string,
            label: string,
            template?: BiosignalMontageTemplate | BiosignalMontageGroupedTemplate,
        ][]
    }
    /** Which setups to load from the available defaults. */
    defaultSetups?: string[]
    /** Label settings; if not defined, labels are disabled. */
    labels?: {
        /** Patterns to convert when reading labels from another source. */
        convertPatterns: [string, AnnotationLabel][]
        /** Patterns to ignore when reading labels from another source. */
        ignorePatterns: string[]
        /** Are wildcard labels (free key-value pairs) enabled for this biosignal resource. */
        wildcardEnabled: boolean
        /** Available label types that can be added to biosignal events. */
        availableLabels?: {
            /** Identifier for the label type. */
            name: string
            /** Display text for the label type. */
            text: string
            /** Type of the label value. */
            type: 'array' | 'boolean' | 'number' | 'string'
            /** Optional cast type for the label value. */
            castType?: SettingsValueConstructor
            /** Optional codes for the label value. */
            codes?: GenericBiosignalLabel['codes']
            /** Default value for the label. */
            defaultValue?: string | number | boolean | string[]
            /** Whether multiple array values are allowed. */
            multiple?: boolean
            /** Range of valid numeric values. */
            range?: [number, number]
            /** Step size for a numeric label value. */
            step?: number
            /** Options for an array label value. */
            options?: {
                label: string
                value: string
            }[]
        }[]
    }
    /** How many montages to precache. */
    precacheMontages?: number
    /////////////////////
    // Trend settings  //
    /////////////////////
    /**
     * Settings for the supported trend types.
     *
     * Every type's `epochLength` is a fixed value in seconds, or `0` to derive one from the length
     * of the recording through that type's {@link TrendEpochScaling} ladder. Zero is the sentinel
     * rather than an absent key because a configuration layer that merges a partial tree cannot
     * tell a key it was never given from one a deployment deliberately left at its default — so
     * the "derive it" intent has to be a value, or a derivation would silently beat a deployment's
     * explicit choice.
     */
    trends?: {
        /**
         * Amplitude trend (e.g. aEEG). The math is generic; the EEG module configures NICU-standard
         * defaults (2 Hz highpass, 15 Hz lowpass).
         */
        amplitude?: {
            /** High-pass filter cutoff in Hz applied to the derived signal before rectification. */
            bandHighpass: number
            /** Low-pass filter cutoff in Hz applied to the derived signal before rectification. */
            bandLowpass: number
            /**
             * Epoch length in seconds, or `0` to derive one from {@link epochScaling}. Each epoch
             * yields a single (min, max) amplitude pair.
             */
            epochLength: number
            /** Ladder deriving `epochLength` from the recording length, consulted only while `epochLength` is 0. */
            epochScaling: TrendEpochScaling
            /**
             * Seconds between the starts of consecutive epochs. Shorter than the epoch, epochs overlap and the trend
             * gains a value every step without losing the epoch's resolution; `0`, or anything the epoch length
             * cannot honour, means no overlap.
             */
            epochStep: number
            /** Method used to extract the per-epoch amplitude envelope. */
            envelopeMethod: 'minmax' | 'percentile5_95'
            /** Amplitude scale compression applied to the envelope before plotting. */
            scaleCompression: 'semilog' | 'linear'
        }
        /** Pairwise derived Brain Symmetry Index math knobs. Display-only settings
         *  (threshold value, show-fill / show-threshold toggles, markCrossing) live in
         *  `EegInterfaceSettings.trends.pdbsi` in the interface module. */
        pdbsi?: {
            /** Epoch length in seconds (controls time resolution), or `0` to derive one from {@link epochScaling}. */
            epochLength: number
            /** Ladder deriving `epochLength` from the recording length, consulted only while `epochLength` is 0. */
            epochScaling: TrendEpochScaling
            /**
             * Seconds between the starts of consecutive epochs. Shorter than the epoch, epochs overlap and the trend
             * gains a value every step without losing the epoch's resolution; `0`, or anything the epoch length
             * cannot honour, means no overlap.
             */
            epochStep: number
            /** Frequency band `[hp, lp]` in Hz integrated per electrode. Defaults to delta = [1, 4]. */
            band: [number, number]
            /** Apply Common Average Reference before the FFT. */
            averageReference: boolean
        }
        /** Hemisphere-level ratio index math knobs (TAR, DAR, DTABR). Display-only
         *  settings (threshold value, show-fill / show-threshold toggles, mirror
         *  mode, displayMode, markCrossing) live in `EegInterfaceSettings.trends.ratio`
         *  in the interface module — those don't affect what the trend worker computes. */
        ratio?: {
            /** Epoch length in seconds (controls time resolution), or `0` to derive one from {@link epochScaling}. */
            epochLength: number
            /** Ladder deriving `epochLength` from the recording length, consulted only while `epochLength` is 0. */
            epochScaling: TrendEpochScaling
            /**
             * Seconds between the starts of consecutive epochs. Shorter than the epoch, epochs overlap and the trend
             * gains a value every step without losing the epoch's resolution; `0`, or anything the epoch length
             * cannot honour, means no overlap.
             */
            epochStep: number
            /** Numerator band `[hp, lp]` in Hz. Defaults to TAR (theta = [4, 8]). */
            numeratorBand: [number, number]
            /** Denominator band `[hp, lp]` in Hz. Defaults to TAR (alpha = [8, 13]). */
            denominatorBand: [number, number]
            /** Apply Common Average Reference before the FFT (recommended for noisy refs). */
            averageReference: boolean
        }
        /**
         * Power spectrogram trend settings. How the computed power is drawn is not among them: a setting that does not
         * change what the trend worker computes belongs to the application displaying the trend.
         */
        spectrogram?: {
            /** Epoch length in seconds (controls time resolution), or `0` to derive one from {@link epochScaling}. */
            epochLength: number
            /**
             * Ladder deriving `epochLength` from the recording length, consulted only while
             * `epochLength` is 0. One second is a hard lower bound on any step or pinned value
             * here, whatever the ladder says: the output carries one bin per Hz up to `maxFreqHz`,
             * and a shorter epoch gives the FFT fewer raw bins than that to aggregate.
             */
            epochScaling: TrendEpochScaling
            /**
             * Seconds between the starts of consecutive epochs. Shorter than the epoch, epochs overlap and the trend
             * gains a value every step without losing the epoch's resolution; `0`, or anything the epoch length
             * cannot honour, means no overlap.
             */
            epochStep: number
            /** Upper frequency limit in Hz (bins above this are discarded). */
            maxFreqHz: number
            /**
             * Use Common Average Reference (mean of all channels) instead of the
             * configured reference channel. Reduces artefacts from a single noisy
             * reference electrode contaminating the spectrogram.
             */
            averageReference: boolean
        }
    }
}
export type ConfigBiosignalMontage = {
    /** Descriptive name for this montage (overrides possible default name). */
    label?: string
    /** Name of a override worker to use for ontage processing. */
    overrideWorker?: string
    /** The side whose channels a montage built from a grouped template shows first (default `left`). */
    sideOrder?: BiosignalMontageSideOrder
    /** Skip setups in parent classes (setup must be performed in the final extending class). */
    skipSetup?: true
}
// Method config properties.
export type ConfigBiosignalSetup = {
    /** Channel templates for raw channel properties. */
    channels: BiosignalChannelTemplate[]
    /** Channel derivations that are precalculated and stored as source signals. */
    derivations?: BiosignalChannelDerivationTemplate[]
    /** Descriptive label for this montage. */
    label: string
    /** Unique name used for matching this setup. */
    name: string
}
export type ConfigChannelFilter  = {
    /**
     * Read a raw signal range from the source, leaving the cache as it is, and answer it as read: every channel, with
     * interruption time left out and `start` and `end` in data time (default false). The answer can be passed back as
     * `input` to derive a read the cache does not hold. Raw signal reads only.
     */
    direct?: boolean
    /**
     * Whether a newer read may displace this one while it waits for the read in flight (default true). View reads
     * leave it on, since only the newest view is worth deriving; a read whose caller needs every answer, an analysis
     * over several ranges say, sets it to false and is queued in arrival order instead. It holds for montage and raw
     * signal reads alike.
     */
    displaceable?: boolean
    exclude?: number[]
    include?: number[]
    /**
     * Raw signals to derive the read from instead of the cache, as a `direct` raw read answers them. The part should
     * reach the filter padding past both ends of the read. Honoured only where the read derives signal from it; other
     * reads ignore it.
     */
    input?: SignalCachePart
    /**
     * Skip per-channel filter application during signal extraction. Used by trend computation,
     * which needs the raw derived (active − reference) signal to apply its own band-pass — the
     * montage's display filters would just be repeated work.
     */
    skipFilters?: boolean
}
/**
 * Properties to define a biosignal recording's channel layout.
 */
export type ConfigChannelLayout = {
    /** Relative space between two channels within a group. */
    channelSpacing?: number
    /**
     * Relative height of each channel in a group, one entry per `layout` group; a missing, zero or negative entry is 1.
     * A montage uses this to give some signal types more room than others, e.g. EEG over respiration when scoring
     * sleep stages.
     */
    groupHeights?: number[]
    /** Relative space between two channel groups. */
    groupSpacing?: number
    /** Use raw montage layout (all channels evenly spaced). */
    isRaw?: boolean
    /** Array defining the number of channels within each channel group. */
    layout?: number[]
    /** Relative padding between the first/last channel and the top/bottom of the trace display. */
    yPadding?: number
}
export type ConfigDatasetLoader = {
    name?: string
}
export type ConfigMapChannels = {
    channels: SetupChannel[]
    channelSpacing: number
    electrodes: string[]
    /** Relative channel height per layout group; see `ConfigChannelLayout`. */
    groupHeights?: number[]
    groupSpacing: number
    isRaw: boolean
    layout: number[]
    yPadding: number
}
export type ConfigReleaseBuffers = {
    /** Should the reserved buffer ranges be removed from the memory manager as well. */
    removeFromManager: boolean
}
export type ConfigSchema = {
    /** Context that identifies the resource type that this config schema describes. */
    context: string
    fields: ConfigSchemaField[]
    /** Unique name for this schema. Is used to match nested schema objects. */
    name: string
    type: 'epicurrents_configuration'
    /**
     * Version number of the schema (dot-delimited).
     * Full digits are used for major changes, decimal digits for minor changes.
     * Schemas are backwards compatible within the same major version.
     */
    version: string
}
export type ConfigSchemaField = {
    /** Name of the field. It must match the name of the setter in the target resource. */
    name: string
    /** Type of the field. */
    type: 'array' | 'boolean' | 'date' | 'number' | 'object' | 'schema' | 'string'
    /**
     * Name of the schema context that this field describes.
     * Only applies to fields of type 'schema'.
     */
    context?: string
    /**
     * Fields for a nested config schema.
     * Only applies to fields of type 'schema'.
     */
    fields?: ConfigSchemaField[]
    nullable?: boolean
    required?: boolean
}
export type ConfigStudyContext = {
    name?: string
}
export type ConfigStudyLoader = UrlAccessOptions & {
    /**
     * The kept variants among a biosignal recording's signals: each key is the name of a signal that holds another
     * channel's samples as an earlier version of the recording had them, and its value is the name of that channel.
     * The names are the source's own, as its signals are listed. A signal named here is drawn with its channel, not
     * as a channel of its own; see `BiosignalChannel.variantOf`.
     */
    channelVariants?: Record<string, string>
    collections?: { [key: string]: StudyContextCollection }
    /** Possible dataset to add the resource to. */
    dataset?: MediaDataset
    /** Has the study loader been validated to be correct for this source. */
    isValidated?: boolean
    loader?: string
    modality?: string
    name?: string
    studies?: { [key: string]: unknown }
    /**
     * Object URL already minted for a local file source. Given here, the study file uses it instead
     * of minting a second URL over the same bytes, so the caller that created it can also revoke it.
     */
    url?: string
}
export type ResourceConfig = Record<string, unknown>
/**
 * Color with values for [`red`, `green`, `blue`, `alpha`] as fraction of 1.
 */
export type SettingsColor = [number, number, number, number]
export type SettingsCircle = {
    color: SettingsColor
    dasharray?: number[]
    radius: number
    show?: boolean
    style: string
    width: number
}
export type SettingsLine = {
    color: SettingsColor
    dasharray?: number[]
    show?: boolean
    style: string
    width: number
}
export type SettingsValue = SettingsColor | boolean | number | string | undefined
export type SettingsValueConstructor = BooleanConstructor | NumberConstructor | StringConstructor
/**
 * The source a signal reader takes its bytes from. At least one of `file`, `url` and `files` must be given; `file`
 * takes precedence over `url` when both are, as a local file is always the cheaper read.
 */
export type SignalSourceOptions = UrlAccessOptions & {
    /**
     * The local source file, when the recording was opened from the file system. Reads slice it directly instead of
     * requesting byte ranges from the URL.
     */
    file?: File
    /**
     * Every data file of the study for a format whose signal spans several of them. A reader of a single-file format
     * ignores this and uses `file` / `url`; one that needs the whole set reads it from here.
     */
    files?: { file: File | null, name: string, url: string }[]
    /** Source URL of the data file. */
    url?: string
}
/**
 * How a trend's epoch length is derived from the length of the recording.
 *
 * Two halves, because the question changes with scale. Up to a few hours the bands that matter are
 * kinds of recording — an excerpt, a routine EEG, a sleep study — each read at its own scale, and
 * {@link TrendEpochScaling.steps} names an epoch length per band directly. Past that there is no
 * kind left to name and only one thing worth holding constant: a trend strip always draws the whole
 * recording across the canvas, so beyond the steps the derivation targets a roughly fixed epoch
 * *count* instead, which keeps the strip's horizontal resolution and its compute cost stable however
 * long the recording runs.
 *
 * The two never need a boundary between them, because the larger of the two answers wins. The
 * target-driven length only overtakes the longest step once the recording is long enough for it to,
 * which is exactly where the steps have stopped saying anything useful.
 */
export type TrendEpochScaling = {
    /**
     * Fixed epoch lengths by recording duration, each applying from its own `fromDuration` up to
     * the next entry's. Order does not matter — the ladder is sorted before it is read, because a
     * deployment merging a step into it has no way to know the array is order-dependent. The
     * shortest recording is covered by the entry with the lowest `fromDuration`, whatever it is.
     */
    steps: { epochLength: number, fromDuration: number }[]
    /**
     * Epochs the derivation aims to divide the recording into once it has outgrown {@link steps}.
     * Set it to 0 to disable the target entirely and pin every long recording to the longest step,
     * accepting that the epoch count then grows without bound.
     */
    targetEpochs: number
    /**
     * Granularity in seconds the target-driven length snaps down to, so that a derived length is a
     * round number a reader can hold in their head rather than an artefact of the recording's exact
     * duration. It is also the point below which the target is ignored, since a length that rounds
     * down to zero is no length at all.
     */
    targetQuantum: number
}
/**
 * Options for accessing URL resources.
 */
export type UrlAccessOptions = {
    /** Authorization header value to include in the request. */
    authHeader?: string
}
