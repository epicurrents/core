/**
 * Reader types.
 * @package    epicurrents/core
 * @copyright  2021 Sampsa Lohi
 * @license    Apache-2.0
 */

import { MutexExportProperties } from 'asymmetric-io-mutex'
import { AnnotationTemplate, BaseAsset } from './application'
import {
    AnnotationEventTemplate,
    AnnotationLabelTemplate,
    BiosignalCacheDerivationSlot,
    BiosignalHeaderRecord,
    SignalDataCache,
    SignalInterruption,
    SignalInterruptionMap,
} from './biosignal'
import { MemoryManager, SignalCachePart } from './service'
import {
    StudyContext,
    StudyContextFile,
    StudyLoader,
} from './study'
import { MediaDataset } from './dataset'
import {
    Modify,
    TypedNumberArray,
    TypedNumberArrayConstructor,
} from './util'
import { SignalSourceOptions, UrlAccessOptions } from './config'

export type DeidentificationProperties = {
    /**
     * De-identify the patient ID.
     */
    deidentifyPatientId?: boolean
    /**
     * De-identify the patient name.
     */
    deidentifyPatientName?: boolean
    /**
     * De-identify the patient birth date.
     */
    deidentifyPatientBirthDate?: boolean
}

/**
 * An object describing a file type associated with a file reader. This object is meant to emulate the File System API
 * file/directory picker types parameter so it can be directly passed to the picker.
 * See https://developer.mozilla.org/en-US/docs/Web/API/Window/showOpenFilePicker#types for documentation.
 */
export type AssociatedFileType = {
    /**
     * Mime types and their possible extensions that the reader accepts as this file type.
     * These are the only files visible (by default) in the file picker when opening a file for this reader.
     * @example
     * {
     *  "application/edf": ['.edf'] // Only EDF files with .edf extension.
     * }
     * {
     *  "image/*": [".png", ".gif", ".jpeg", ".jpg"] // Any image mime type file with one of the given extensions.
     * }
     */
    accept: {
        [mime: string]: string[]
    }
    /**
     * A description of the file types allowed, shown also in the file picker.
     */
    description: string
}
/**
 * Header reader optional configuration.
 * @param byteSize - Byte size of the header part of the file.
 */
export type ConfigReadHeader = {
    byteSize?: number
}
/**
 * Signal reader optional configuration.
 * @param signals - Array of objects describing the loaded signals.
 */
export type ConfigReadSignals = {
    signals: {
        label?: string
        name?: string
        samplingRate?: number
        modality?: string
    }[]
}

/**
 * URL reader optional configuration.
 * @param authHeader - Authorization header to include in the request.
 * @param headerReader - Header reader configuration.
 * @param mime - Mime type of the file.
 * @param name - Name of the file.
 * @param signalReader - Signal reader configuration.
 * @param url - Study file URL, if different from the source URL.
 */
export type ConfigReadUrl = UrlAccessOptions & {
    headerReader?: ConfigReadHeader
    mime?: string
    name?: string
    signalReader?: ConfigReadSignals
    url?: string
}
/**
 * A generic cache for storing data.
 * @remarks
 * The data cache does not have to extend BaseAsset, as it is only used to store immutable data and to process
 * asynchronous requests, it does not need a serializable state of its own.
 */
export interface DataProcessorCache {
    /**
     * Read and cache properties from an entire file.
     * @param file - The File object to read.
     * @param startFrom - Optional starting byte position to start reading from.
     * @remarks
     * This method must have a format-specific implementation in the child class.
     */
    cacheFile (file: File, startFrom?: number): Promise<void>
    /**
     * Destroy the cache by removing all references and releasing any reserved resources. This process is irreversible.
     */
    destroy (): void | Promise<void>
    /**
     * Level 1 of the three-level cache lifecycle: stop in-flight caching
     * processes, reset cache status, and release the mutex's signal-array
     * views — but preserve the mutex's layout (field definitions, data array
     * positions) so it can be cheaply rebound to a fresh buffer via
     * `initSignalBuffers(..., overwrite=true)`. Use when the caller intends
     * to re-allocate the SAB and re-activate the resource.
     * @returns Promise that resolves when signal arrays are released.
     */
    releaseSignalArrays (): Promise<void>
    /**
     * Level 2 of the three-level cache lifecycle: full mutex teardown plus
     * the actions of {@link releaseSignalArrays}. After this, the mutex
     * reference is dropped and a fresh `setupCache` is required to use the
     * cache again. Use when the cache backend or channel layout changes.
     * @returns Promise that resolves when the cache has been released.
     */
    releaseCache (): Promise<void>
    /**
     * Initialize a new, plain reader cache.
     *
     * `derivationSlots` carries setup-declared derivation cache slots (sizing only — the worker
     * doesn't see the full `SetupDerivation` objects). Implementations append one cache entry
     * per slot after the source signals, with their indices starting at `header.signals.length`.
     *
     * @param dataDuration - Total data duration in seconds, if known.
     * @param derivationSlots - Optional list of derivation cache slots; empty when the resource
     *                          declares no setup-level derivations.
     * @returns Created cache on success, null on failure.
     */
    setupCache (dataDuration?: number, derivationSlots?: BiosignalCacheDerivationSlot[]): unknown | null
    /**
     * Set up a simple data cache as the data source for this montage.
     * @param params - Implementation specific parameters for setting up the cache.
     * @returns True if the cache was set up, false if it could not be.
     * @remarks
     * This method must have an appropriate implementation in the child class.
     */
    setupCacheWithInput (...params: unknown[]): boolean
    /**
     * Initialize a new shared array mutex using the given `buffer`.
     *
     * `derivationSlots` carries setup-declared derivation cache slots (sizing only — the worker
     * doesn't see the full `SetupDerivation` objects). The mutex allocates one signal-array slot
     * per derivation slot after the source signals, with their indices starting at
     * `header.signals.length`.
     *
     * @param buffer - Buffer to store the data in.
     * @param bufferStart - Starting index within the buffer allocated to this mutex.
     * @param derivationSlots - Optional list of derivation cache slots; empty when the resource
     *                          declares no setup-level derivations.
     * @returns Export properties of the new mutex or null on failure.
     */
    setupMutex (
        buffer: SharedArrayBuffer,
        bufferStart: number,
        derivationSlots?: BiosignalCacheDerivationSlot[],
    ): Promise<MutexExportProperties|null>
    /**
     * Set up an input mutex as the source for file loading. This will create a new mutex for storing processed data
     * and can only be done once.
     * @param params - Implementation specific parameters for setting up the mutex.
     * @returns Newly created mutex properties or null on failure.
     * @remarks
     * This method must have an appropriate implementation in the child class.
     */
    setupMutexWithInput (...params: unknown[]): Promise<MutexExportProperties|null>
    /**
     * Set up a shared worker for file loading. This will use a shared worker to query for input data.
     * @param params - Implementation specific parameters for setting up the worker.
     * @return Promise resolving to true on success, false on failure.
     * @remarks
     * This method must have an appropriate implementation in the child class.
     */
    setupSharedWorkerWithInput (...params: unknown[]): Promise<boolean>
}

export interface FileDecoder {
    /** Decoded input data. */
    output: unknown
    /**
     * Decode the data part of the input buffer.
     * @param header - Header to use for decoding.
     * @param buffer - Optional buffer to use instead of input buffer.
     * @param extraParams - Optional decoder-specific parameters.
     */
    decodeData (header: unknown, buffer?: ArrayBuffer, ...extraParams: unknown[]): unknown
    /**
     * Decode the header part of the input buffer.
     */
    decodeHeader (): unknown
    /**
     * Decode the entire input buffer, returning a separate header and data parts.
     * @returns `{ data: Float32Array, header: unknown }` or null if decoding failed.
     */
    decode (): { data: unknown, header: unknown } | null
    /**
     * Set a new `buffer` to use as input for decoding.
     * @param buffer - The buffer to use as input.
     */
    setInput (buffer: ArrayBuffer): void
}
export interface FileEncoder extends BaseAsset {
    dataEncoding: TypedNumberArrayConstructor
}
export interface FileFormatImporter extends BaseAsset {
    /** File types associated with this reader. */
    fileTypes: AssociatedFileType[]
    /** Only allow selecting accepted types in the file picker. */
    onlyAcceptedTypes: boolean
    /** `StudyContext` registered to this reader. */
    study: StudyContext | null
    /** The study loader instance that this file reader serves. */
    studyLoader: StudyLoader | null
    /**
     * Destroy the file reader and release all resources.
     */
    destroy (): void
    /**
     * Get the appropriate worker for this file type.
     * @param override - Possible override to use for certain test modalities etc.
     * @returns Worker or null
     */
    getFileTypeWorker (override?: string): Worker | null
    /**
     * Import a local file from the filesystem.
     * @param file - The `File` to load.
     */
    importFile (file: StudyContextFile | File, config?: unknown): Promise<StudyContextFile | null>
    /**
     * Import a remote file from the give `url`.
     * @param url - The URL to load the file from.
     */
    importUrl (url: StudyContextFile | string, config?: ConfigReadUrl): Promise<StudyContextFile | null>
    /**
     * See if the given `modality` is supported by this reader.
     * @param modality - Modality to check.
     * @return True if supported, false if not.
     */
    isSupportedModality (modality: string): boolean
    /**
     * Match the given file name against files supported by this reader.
     * @param fileName - Name of the file to match.
     * @return True if match, false if no match.
     */
    matchName (fileName: string): boolean
    /**
     * Register a memory manager to use with asynchronous study loading operations.
     * @param manager - The memory manager to use.
     */
    registerMemoryManager (manager: MemoryManager): void
    /**
     * Register a study with the file reader.
     * @param study - `StudyContext` to modify and add the loaded files to.
     */
    registerStudy (study: StudyContext): void
    /**
     * Override a default worker with a method that returns a worker instance.
     * @param name - Name of the worker to override.
     * @param getWorker - The worker method to use instead, or null to use default.
     */
    setWorkerOverride (name: string, getWorker: (() => Worker)|null): void
}
/**
 * A file format module must export a reader and may optionally export a writer for the file type.
 */
export type FileFormatModule = {
    /** Reader instance for this file type (mandatory). */
    reader: FileFormatImporter
    /** Writer instance for this file type (null if not supported by the module). */
    writer: FileFormatExporter | null
}
export type FileFormatReaderSpecs = {
    /** Patterns to match the filename against. */
    matchPatters: RegExp[]
}
/**
 * FileFormatExporter is an interface for exporting studies in a specific format.
 */
export interface FileFormatExporter extends BaseAsset {
    /** Description of the produced files(s). */
    description: string
    /**
     * The integer range the exporter writes samples in, as `[minimum, maximum]`, for a format that stores samples as
     * scaled integers; absent for one that stores them otherwise. A sample's physical step is the physical span of a
     * channel over the digital span, so a host can tell what resolution an amplitude range gives.
     */
    readonly digitalRange?: [number, number]
    /** The file format that this exporter produces. */
    readonly format: string
    /**
     * Export the study to the given dataset.
     * @param dataset - The dataset to export the study to.
     * @param path - Path within the dataset to write the study to.
     * @returns Promise that resolves when the study has been exported.
     */
    exportStudyToDataset (dataset: MediaDataset, path: string): Promise<void>
    /**
     * Export the study to the file system.
     * @returns Promise that resolves when the study has been exported.
     */
    exportStudyToFileSystem (): Promise<void>
    /**
     * Set the source study for this exporter.
     * @param study - The `StudyContext` to use as the source for exporting.
     */
    setSourceStudy (study: StudyContext): void
}
export interface FileReader {
    readFilesFromSource(source: unknown): Promise<FileSystemItem|undefined>
}

/**
 * A FileSystemItem describes data storage structure in local and remote file systems.
 * @remarks
 * This whole group of types should probably be removed in favor of webkit's FileSystemEntry and plain urls?
 */
export interface FileSystemItem {
    /** List of directories contained in this item (only if this is a directory). */
    directories: FileSystemItem[]
    /** List of files contained in this item (only if this is a directory). */
    files: FileSystemItem[]
    /** Name of this item within the file system. */
    name: string
    /** Path to this item within the file system. */
    path: string
    /** Type of this item (directory or file). */
    type: FileSystemItemType
    /** Possible file object (if this is a file). */
    file?: File
    /** Possible file mime type. */
    mime?: string
    /** Possible file size in bytes. */
    size?: number
    /** Possible url to the file object (if this is a file). */
    url?: string
}
export type FileSystemItemType = 'directory' | 'file'
/**
 * Identifiers for indicating the direction in which to continue when reading continuous data.
 */
export type ReadDirection = 'backward' | 'alternate' | 'forward'
export type ReaderMode = 'file' | 'folder' | 'study' | 'url'
/**
 * Options for reading a file from a URL.
 * @param authHeader - Optional authorization header to include in the request.
 * @param callbackOnProgress - Optional callback for monitoring progress.
 * @param chunkSize - Optional chunk size to use when loading the file, in bytes.
 * @param startFrom - Optional starting point of the loading process, in bytes.
 */
export type ReadFileFromUrlOptions = UrlAccessOptions & {
    /**
     * Optional callback for monitoring progress.
     * @param content - Content of the loaded batch.
     * @param loaded - Amount of data loaded so far in bytes.
     * @param total - Total size of the file in bytes.
     */
    callbackOnProgress?: (content: unknown, loaded: number, total: number) => void
    /** Optional chunk size to use when loading the file, in bytes. */
    chunkSize?: number
    /** Optional starting point of the loading process, in bytes. */
    startFrom?: number
}
export type ReadTextFromUrlOptions = Modify<ReadFileFromUrlOptions, {
    /**
     * Optional callback for monitoring progress.
     * @param content - Text content of the loaded batch.
     * @param loaded - Amount of data loaded so far in bytes.
     * @param total - Total size of the file in bytes.
     */
    callbackOnProgress?: (content: string, loaded: number, total: number) => void
}>
export interface SignalDataDecoder extends FileDecoder {
    /**
    * Decode signal file data. Can only be called after the header is decoded or a header object is provided.
    * @param header - Signal header to use instead of stored header.
    * @param buffer - Buffer to use instead of stored buffer data (optional).
    * @param dataOffset - Byte size of the header or byte index of the record to start from (optional).
    * @param startRecord - Record number at dataOffset (default 0).
    * @param range - Range of records to decode from buffer (optional, but required if a buffer is provided).
    * @param priorOffset - Time offset of the prior data (i.e. total interruption time before buffer start, optional, default 0).
    * @param returnRaw -Return the raw digital signals instead of physical signals (default false).
    * @returns An object holding the decoded signals with possible annotations and data interruptions, or null if an error occurred.
    */
    decodeData (
        header: unknown,
        buffer?: ArrayBuffer,
        dataOffset?: number,
        startRecord?: number,
        range?: number,
        priorOffset?: number,
        returnRaw?: boolean
    ): SignalDecodeResult<number[] | Float32Array> | null
}
/**
 * SignalDataEncoder provides methods for encoding signal data into a specific format.
 */
export interface SignalDataEncoder extends FileEncoder {
    /**
     * Create a new header for the signal data.
     * @param properties - Properties to use for creating the header.
     */
    createHeader (properties?: Partial<BiosignalHeaderRecord>): BiosignalHeaderRecord
    /**
     * Encode the header and signal data into a specific format.
     * @param deidentify - Whether to de-identify the data before encoding.
     * @returns Promise resolving to an ArrayBuffer containing the encoded data, or null if encoding failed.
     */
    encode (deidentify?: boolean): Promise<ArrayBuffer | null>
    /**
     * Set the annotations to include in the encoded data.
     * @param annotations - Annotations to include.
     */
    setAnnotations (annotations: AnnotationTemplate[]): void
    /**
     * Set new values to the given header `properties`.
     * @param properties - Properties to use for creating the header.
     * @returns The created header.
     */
    setHeader (properties?: Partial<BiosignalHeaderRecord>): BiosignalHeaderRecord
    /**
     * Set the recording interruptions to include in the encoded data.
     * @param interruptions - Recording interruptions to include.
     */
    setInterruptions (interruptions: SignalInterruptionMap): void
    /**
     * Set the signals to include in the encoded data.
     * @param signals - Array of signal indices (according to the header) to include.
     */
    setSignalsToInclude (signals: number[]): void
}
/**
 * SignalDataReader serves as an interface for file reading. After setting the required metadata, parts of the signal
 * file can be loaded using time indices and the class handles all conversions between file time and byte positions,
 * taking into account possible data unit (record) lengths and maximum allowed single load (chunk) sizes.
 *
 * For larger files it will keep loading the file progressively until the maximum cache size has been reached (NYI).
 *
 * Data loading methods return a promise which resolves when the requested data has been loaded or rejects if there
 * is an error.
 */
export interface SignalDataReader extends SignalProcessorCache {
    /**
     * Source file URL.
     */
    url: string
    /**
     * Start loading signal data from the given file.
     * @param file - File object.
     * @param startFrom - Optional starting point of the loading process in seconds of file duration.
     */
    cacheFile (file: File, startFrom?: number): Promise<void>
    /**
     * Cache raw signals from the file at the given URL.
     * @param startFrom - Start caching from the given time point (in seconds) - optional.
     * @returns Success (true/false).
     */
    cacheSignals (startFrom?: number): Promise<boolean>
    /**
     * Destroy the reader and release all resources.
     * @returns Promise that resolves when the reader has been destroyed.
     */
    destroy (): void | Promise<void>
    /**
     * Read and cache the entire file from the given URL.
     * @param url - Optional URL of the file (defaults to cached URL).
     * @returns Loading success (true/false).
     */
    readFileFromUrl (url?: string): Promise<boolean>
    /**
     * Mark signals as stored with an inverted phase, so that their samples are negated as they are
     * read. Cached samples were decoded under the previous setting and are dropped, so the caller
     * must request the view again afterwards.
     * @param inverted - True to negate the signals' samples, false to use them as stored.
     * @param indices - Indices of the signals to mark. Passing none marks every signal in the recording, so a caller spreading a computed list must check that the list is not empty.
     * @returns Success of the operation.
     */
    setSignalPolarityInverted (inverted: boolean, ...indices: number[]): Promise<boolean>
    /**
     * Set the update callback to get loading updates.
     * @param callback - A method that takes the loading update as a parameter.
     */
    setUpdateCallback (callback: ((update: { [prop: string]: unknown }) => void) | null): void
}
/**
 * A signal data reader that builds its cache from an external source: a local file, a URL, or both.
 * This is the interface every file-format reader implements. `SignalDataReader` itself does not
 * require a source, since a reader can also be fed from an existing cache (see `MontageProcessor`).
 */
export interface SignalStudyReader extends SignalDataReader {
    /**
     * Set up the study so that its signal data can be read. This initializes the signal data cache and
     * can only be done once per reader instance; a reader whose cache is already initialized refuses
     * the call.
     *
     * A source with a `file` is read by slicing that file, a source with only a `url` by requesting
     * byte ranges from it. Passing both is the local-file case: the URL is an object URL over the
     * same bytes, kept as the fallback while the file serves every read.
     *
     * Any format-specific setup a reader needs (parsed headers, decoder parameters) follows the
     * source, so that the source stays the one argument every reader shares.
     * @param source - Where to read the signal data from. At least one of `file` and `url` is required.
     * @returns Success (true/false).
     */
    setupStudy (source: SignalSourceOptions, ...formatParams: unknown[]): Promise<boolean>
}
/**
 * SignalDataReader serves as an interface for file writing. After setting the required metadata and a signal data
 * cache, a new file can be created and retrieved as an array buffer.
 */
export interface SignalDataWriter extends SignalProcessorCache {
    /**
     * Set the biosignal header for the file to be written.
     * @param header - The biosignal header to use.
     */
    setBiosignalHeader (header: BiosignalHeaderRecord): void
    /**
     * Set the file type specific header for the file to be written.
     * @param header - The file type header to use.
     */
    setFileTypeHeader (header: unknown): void
    /**
     * Set the source data array for copying the original signal data from. The single array should contain all the
     * signals for the recording; header information will be used to parse the data.
     * @param buffer - The ArrayBuffer containing the signal data.
     */
    setSourceArrayBuffer (buffer: ArrayBuffer): void
    /**
     * Set the source digital signals to copy the original signal data from.
     * Source and target files must use the same encoding for the signal data.
     * The signals should be in the same order as defined in the header.
     * @param signals - Array of TypedNumberArrays containing the digital signal data.
     */
    setSourceDigitalSignals (signals: TypedNumberArray[]): void
    /**
     * Write the recording to an array buffer.
     * @returns Promise that resolves when the file has been written.
     */
    writeRecordingToArrayBuffer (): Promise<ArrayBuffer | null>
    /**
     * Write the recording to a File object.
     * @param fileName - Name of the file to write.
     * @returns Promise that resolves with the File object or null if an error occurred.
     */
    writeRecordingToFile (fileName: string): Promise<File | null>
    /**
     * Write the recording to a ReadableStream.
     * @returns A ReadableStream that will relay the file data as it is being encoded or null if not available.
     */
    writeRecordingToStream (): ReadableStream | null
}
/**
 * Result of decoding a signal part.
 * @typeParam S - The type of one channel's time series.
 */
export type SignalDecodeResult<S extends number[] | Float32Array = number[]> = {
    /**
     * Decoded signals as an array of channels each containing a time series of values. A `Float32Array` is handed
     * over to the caller, who may keep and modify it, so a decoder never returns one it holds on to or reuses.
     */
    signals: S[]
    /** Possible events for the decoded signals. */
    events?: AnnotationEventTemplate[]
    /** Possible interruptions in the decoded signals. */
    interruptions?: SignalInterruptionMap
    /**
     * The first data unit in the decoded part that starts before the end of the previous one, if any. A source with
     * overlapping or repeated time stamps has one; the decoder reports it here rather than logging it, since every
     * read of the source would find it again.
     */
    timingConflict?: SignalTimingConflict
}
/**
 * One output channel of a {@link SignalExportSelection}.
 */
export type SignalExportChannel = {
    /**
     * Physical range the channel's samples are clipped to, as `[minimum, maximum]` in the channel's unit. Overrides
     * the selection-wide range.
     */
    amplitudeRange?: [number, number]
    /** Output label. The source channel's label when omitted. */
    label?: string
    /** Index of the source channel in the recording's channel list. */
    source: number
}
/**
 * Limits an export destination places on a {@link SignalExportSelection}. Every field is optional and each one
 * present is checked by `checkExportSelection`; the constraints describe the result, never how to produce it.
 */
export type SignalExportConstraints = {
    /** The amplitude range every output channel must be clipped to, as `[minimum, maximum]`. */
    amplitudeRange?: [number, number]
    /** Output channel labels, in the required order. The output must carry exactly these channels. */
    channels?: string[]
    /** Allowed lengths of the exported signal data, in seconds. */
    durations?: number[]
    /**
     * Keys that must not appear anywhere in the metadata the export carries beside the signal. An exporter removes
     * them; a destination that finds one refuses the export.
     */
    forbiddenMetadataKeys?: string[]
    /**
     * The exact output sampling rate, in Hz. A source channel slower than this cannot satisfy the constraint, since an
     * export only ever downsamples.
     */
    samplingRate?: number
    /** The physical unit every output channel must carry. */
    unit?: string
}
/**
 * A recording exported for a {@link SignalExportTarget}.
 */
export type SignalExportFile = {
    /** The encoded recording, in the target's format. */
    data: ArrayBuffer
    /** The metadata sidecar the exporter writes beside the recording, when the target asks for it; null otherwise. */
    sidecar: string | null
}
/**
 * The resolved bounds of a selection's range.
 */
export type SignalExportRange = {
    /** `[start, end]` in data time, the signal positions to read. */
    data: [number, number]
    /** `[start, end]` in recording time, after moving an end that fell inside an interruption to the data edge. */
    recording: [number, number]
}
/**
 * One output channel of an applied selection.
 */
export type SignalExportSelectedChannel = {
    /** Output label. */
    label: string
    /** Output sampling rate in Hz. */
    samplingRate: number
    /** Output samples. */
    signal: Float32Array
    /** Index of the source channel in the recording's channel list. */
    source: number
}
/**
 * A format-agnostic description of what to export from a signal recording: a time range, an ordered set of
 * channels under output labels, one output rate and an amplitude range. Applied with `applyExportSelection` before
 * an exporter encodes the result. Omitting every field exports the whole recording unchanged.
 */
export type SignalExportSelection = {
    /** Physical range every output channel's samples are clipped to, as `[minimum, maximum]`. */
    amplitudeRange?: [number, number]
    /**
     * Output channels, in output order. Each source channel may appear once. When omitted, every channel carrying a
     * signal is exported in source order under its own label.
     */
    channels?: SignalExportChannel[]
    /**
     * Range to export as `[start, end]` in seconds of recording time (interruptions included). An end inside an
     * interruption moves to the edge of the signal data. The whole recording when omitted.
     */
    range?: [number, number]
    /** Output sampling rate for every channel, in Hz. Must not exceed any selected source channel's rate. */
    samplingRate?: number
}
/**
 * The result of applying a selection. Times are relative to the start of the exported range.
 */
export type SignalExportSelectionResult = {
    /** Output channels in output order. */
    channels: SignalExportSelectedChannel[]
    /** Length of the exported signal data in seconds, excluding interruptions. */
    dataDuration: number
    /** Events overlapping the range, clipped to it, with channel references remapped to the output. */
    events: AnnotationEventTemplate[]
    /** Interruptions inside the range as `[start, duration]` pairs, `start` in recording time. */
    interruptions: [number, number][]
    /** The exported range in the source recording, as `resolveExportRange` resolved it. */
    range: SignalExportRange
    /** Length of the exported range in seconds of recording time, interruptions included. */
    recordingDuration: number
}
/**
 * Everything `applyExportSelection` transforms.
 */
export type SignalExportSource = {
    /** The recording's full channel list, in source order. */
    channels: SignalExportSourceChannel[]
    /** Data time, in seconds, of the first sample of every channel's `signal`. Defaults to 0. */
    dataOffset?: number
    /** The recording's events. Their `start` is in recording time. */
    events: AnnotationEventTemplate[]
    /** The recording's interruptions as `[start, duration]` pairs, with `start` in recording time. */
    interruptions: [number, number][]
}
/**
 * A channel of the recording as the selection reads it. The list passed to the export functions is the recording's
 * full channel list, so a channel's position in it is the index a selection and an event refer to it by. A channel
 * of `meta` modality, or without a positive sampling rate, carries no signal and cannot be exported.
 */
export type SignalExportSourceChannel = {
    /** The channel's label. */
    label: string
    /** The channel's modality; `meta` marks a channel that carries no numeric signal, such as an annotation channel. */
    modality?: string
    /** Identifying name of the channel, which an event's string channel references match. The label when omitted. */
    name?: string
    /** Number of samples the channel holds over the whole recording. */
    sampleCount: number
    /** Sampling rate in Hz. */
    samplingRate: number
    /**
     * The channel's samples, starting at the data time given by `dataOffset` in the transform's input. Absent where
     * only the channel's description is needed, and allowed to be absent for a channel the selection does not export.
     */
    signal?: Float32Array
    /** Physical unit of the channel's samples. */
    unit?: string
}
/**
 * A destination the host application offers for exporting a signal recording, registered with
 * `EpicurrentsApp.registerSignalExportTarget`. The application offers a target only for a resource opened from a
 * local file (see `isLocalResource`): a recording that was loaded from elsewhere already exists somewhere, and
 * sending it on would copy it. The export is made under the target's constraints and options and handed to
 * `submit`; what the target does with it is the host's business.
 */
export type SignalExportTarget = {
    /** Limits the export must meet. An export dialog pre-fills and locks the choices they fix. */
    constraints?: SignalExportConstraints
    /** File format the target accepts, matched against the `format` of a registered exporter. */
    format: string
    /** User-facing label of the target. */
    label: string
    /** Options passed to the exporter, taking precedence over the choices made in the export dialog. */
    options?: Record<string, unknown>
    /** Does the target also take the metadata sidecar the exporter writes beside the recording. */
    sidecar?: boolean
    /**
     * Send an exported recording to the destination.
     * @param file - The exported recording and, if the target asked for it, its sidecar.
     * @returns A promise resolving with the outcome to show the person.
     */
    submit (file: SignalExportFile): Promise<SignalExportTargetResult>
    /**
     * A switch the export dialog shows for this target, choosing between two ways of exporting to the same
     * destination. The target's own constraints, options, sidecar and `submit` apply while the switch is on, and the
     * toggle's `off` mode replaces them while it is off. Resolve the mode in effect with `exportTargetMode`.
     */
    toggle?: SignalExportTargetToggle
}
/**
 * A file a {@link SignalExportTarget} hands back for the person who sent the recording to keep, such as a receipt
 * naming what the destination received. The interface saves it for them.
 */
export type SignalExportReceipt = {
    /** Contents of the file. */
    data: string
    /** Name to save the file under. */
    fileName: string
    /** Media type of the file. */
    mimeType: string
}
/**
 * The outcome of handing a recording to a {@link SignalExportTarget}.
 */
export type SignalExportTargetResult = {
    /** A message for the person who sent the recording, such as the destination's identifier for it. */
    message: string
    /** A file for the person to keep, saved for them when present. */
    receipt?: SignalExportReceipt
    /** Did the destination accept the recording. */
    success: boolean
}
/**
 * How a {@link SignalExportTarget} exports in one state of its toggle: everything that may differ between the two
 * states. The format and the label stay the target's, so a target is offered under one name for one exporter.
 */
export type SignalExportTargetMode = Pick<SignalExportTarget, 'constraints' | 'options' | 'sidecar' | 'submit'>
/**
 * A switch on a {@link SignalExportTarget}. Since the constraints can differ between the two states, the switch is
 * set before anything is encoded, and changing it resets the choices the constraints fix.
 */
export type SignalExportTargetToggle = {
    /** Is the switch on when the export dialog opens. Defaults to true. */
    initial?: boolean
    /** User-facing label of the switch, describing what turning it on does. */
    label: string
    /** The export made while the switch is off. */
    off: SignalExportTargetMode
}
/**
 * A reason a selection cannot be applied or does not meet a destination's constraints. `code` is stable for
 * programmatic use; `message` is written for the person making the selection.
 */
export type SignalExportViolation = {
    code: 'amplitude_range' | 'channel_template' | 'duplicate_channel' | 'duration' | 'empty_range' | 'invalid_rate'
          | 'invalid_range' | 'no_channels' | 'no_signal' | 'sampling_rate' | 'unit' | 'unknown_channel'
          | 'upsampling'
    message: string
}
/**
 * Partially loaded signal file containing:
 * - `data` as a pseudo-File object.
 * - `dataLen` as length of the actual signal data in seconds.
 * - `length` of the loaded part in seconds (recording time).
 * - `start` position of the loaded part in seconds (recording time).
 */
export type SignalFilePart = {
    /** Signal data as a pseudo-File object. */
    data: File
    /** Length of the actual data in seconds. */
    dataLength: number
    /** Length of the loaded part in seconds (recording time, i.e. containing possible gaps). */
    length: number
    /** Starting time of the loaded part in seconds (recording time, i.e. including possible prior gaps). */
    start: number
}
/**
 * SignalProcessorCache provide methods for storing and processing signal data. It doesn't have any direct interaction
 * with the file source, so it can be used both in the main thread and in workers.
 */
export interface SignalProcessorCache extends Modify<DataProcessorCache, {
    /**
     * Set up a simple signal cache as the data source for this montage.
     * @param cache - The data cache to use.
     * @param dataDuration - Duration of actual signal data in seconds.
     * @param recordingDuration - Total duration of the recording (including gaps) in seconds.
     * @param interruptions - Possible interruptions in the recording.
     * @returns True if the cache was set up, false if it could not be.
     */
    setupCacheWithInput (
        cache: SignalDataCache,
        dataDuration: number,
        recordingDuration: number,
        interruptions?: SignalInterruption[],
    ): boolean
    /**
     * Set up an input mutex as the source for signal data loading. This will create a new mutex for storing processed
     * signal data and can only be done once.
     * @param input - Properties of the input data mutex.
     * @param bufferStart - Starting index of the new mutex array in the buffer.
     * @param dataDuration - Duration of actual signal data in seconds.
     * @param recordingDuration - Total duration of the recording (including gaps) in seconds.
     * @param interruptions - Possible interruptions in the recording.
     * @returns Newly created mutex properties or null on failure.
     */
    setupMutexWithInput (
        input: MutexExportProperties,
        bufferStart: number,
        dataDuration: number,
        recordingDuration: number,
        interruptions?: SignalInterruption[]
    ): Promise<MutexExportProperties|null>
    /**
     * Set up a shared worker for file loading. This will use a shared worker to query for raw signal data.
     * @param input - Message port from the input worker.
     * @param dataDuration - Duration of actual signal data in seconds.
     * @param recordingDuration - Total duration of the recording (including interruptions) in seconds.
     * @param interruptions - Possible interruptions in the recording.
     */
    setupSharedWorkerWithInput (
        input: MessagePort,
        dataDuration: number,
        recordingDuration: number,
        interruptions?: SignalInterruption[]
    ): Promise<boolean>
}> {
    /**
     * Is the source file discontinuous.
     */
    discontinuous: boolean
    /**
     * Recording-time end of the span whose positions map exactly to the source data, or -1 when every position does
     * (a continuous source, or a complete interruption table). On a discontinuous source the span starts at zero and
     * grows as reading reveals the interruptions within it; a position beyond it may lie past an interruption not yet
     * known.
     */
    readonly exploredEnd: number
    /**
     * Total length of the recording in seconds (including gaps).
     */
    totalLength: number
    /**
     * Add new, unique events to the event cache.
     * @param events - New events to check and cache.
     */
    addNewEvents (...events: AnnotationEventTemplate[]): void
    /**
     * Add new, unique interruptions to the recording interruption cache.
     * @param newInterruptions - New interruptions to check and cache.
     */
    addNewInterruptions (newInterruptions: SignalInterruptionMap): void
    /**
     * Add new, unique labels to the cache.
     * @param labels - New labels to check and cache.
     */
    addNewLabels (...labels: AnnotationLabelTemplate[]): void
    /**
     * Get any cached events from data units in the provided `range`.
     * @param range - Recording range in seconds [included, excluded].
     * @returns List of events as AnnotationEventTemplate[].
     */
    getEvents (range?: number[]): AnnotationEventTemplate[]
    /**
     * Get cached annotation labels.
     * @returns List of labels as AnnotationLabelTemplate[].
     */
    getLabels (): AnnotationLabelTemplate[]
    /**
     * Retrieve recording interruptions in the given `range`.
     * @param range - Time range to check in seconds.
     * @param useCacheTime - Consider range in cache time without prior interruptions (for internal use, default false).
     * @remarks
     * For file structures based on data units, both the starting and ending data unit are excluded,
     * because there cannot be an interruption inside just one unit.
     */
    getInterruptions (range?: number[], useCacheTime?: boolean): SignalInterruption[]
    /**
     * Get signals for the given part.
     * @param range - Range in seconds as [start, end].
     * @param config - Optional configuration.
     * @returns SignalCachePart or null, if an error occurred.
     */
    getSignals (range: number[], config?: unknown): Promise<SignalCachePart|null>
    /**
     * Overwrite current events with a new set of events.
     * @param events - Events to set.
     */
    setEvents (events: AnnotationEventTemplate[]): void
    /**
     * Set new recording interruptions for the source data.
     * @param interruptions - The new interruptions.
     */
    setInterruptions (interruptions: SignalInterruptionMap): void
    /**
     * Overwrite current labels with a new set of labels.
     * @param labels - The new labels.
     */
    setLabels (labels: AnnotationLabelTemplate[]): void
}
/**
 * SignalStudyImporter has additional methods for reading the file header.
 */
export interface SignalStudyImporter extends FileFormatImporter {
    /**
     * Read information about the recording contained in this file from the file header. Information is also saved
     * into the cached study's `meta.header` property for later use.
     * @param source - Data source as an ArrayBuffer.
     * @param config - Optional configuration for the operation.
     * @returns Promise that resolves with the loaded header entity or null if an error occurred.
     */
    readHeader: (source: ArrayBuffer, config?: ConfigReadHeader) => Promise<unknown | null>
}

/**
 * A data unit that starts before the end of the previous one, as a decoder reports it.
 */
export type SignalTimingConflict = {
    /** Start time the source gives the data unit, in recording seconds. */
    actualStart: number
    /** Index of the data unit in the source. */
    dataUnit: number
    /** Start time the data unit would have following the previous one, in recording seconds. */
    expectedStart: number
}
export type SuccessReject = (reason: string) => void
export type SuccessResolve = (response: SuccessResponse) => void
export type SuccessResponse = boolean

/** Target for writing study export files. */
export type WriterMode = 'file' | 'dataset'
