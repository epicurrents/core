/**
 * Service types.
 * @package    epicurrents/core
 * @copyright  2023 Sampsa Lohi
 * @license    Apache-2.0
 */

import { type AsymmetricMutex, type BufferRangeMove, type MutexExportProperties } from 'asymmetric-io-mutex'
import { BaseAsset } from './application'
import { ReadDirection } from './reader'
import { BiosignalCacheDerivationSlot, SignalPart } from './biosignal'

export type ActionWatcher = {
    actions: string[]
    handler: (update: { action: string, [param: string]: unknown }) => unknown
    caller?: string
}
/**
 * Returned an object holding the byte index of allocated memory range `start` and `end` if allocation was successful,
 * and `null` otherwise.
 */
export type AllocateMemoryResponse = { start: number, end: number } | null
/**
 * Basic service type that all media and resource services should extend.
 */
export interface AssetService extends BaseAsset {
    /** The 32-bit index range reserved for this service in the shared buffer as `[start, end]`, or `null` when none is reserved. */
    bufferRange: number[] | null
    /** Starting index of the reserved buffer range (-1 if no range is reserved). */
    bufferRangeStart: number
    /**
     * Returns a promise that resolves with the setup result or `undefined` if setup state cannot be determied.
     */
    initialSetup: Promise<unknown|undefined>
    /**
     * A loader may need various steps of initial setup before it is ready
     * to load its target asset. This property indicates if all the necessary
     * setup is complete and the loader ready to load the target asset.
     */
    isReady: boolean
    /** The amount of memory (in bytes) the asset in this loader consumes when fully loaded. */
    memoryConsumption: number
    /** Message port to the data cache, if using shared workers. */
    port: MessagePort | null
    /**
     * Add a watcher to the give `action`. The watcher will call the given `handler` each time
     * the action is performed.
     * @param action - Action to watch.
     * @param handler - Handler to call on action.
     * @param caller - Optional name of the caller (for bulk-removing all watchers).
     */
    addActionWatcher (action: string, handler: ActionWatcher['handler'], caller?: string): void
    /**
     * Wait for a setup or reposition of this service's buffer views that is under way in its worker. The memory
     * manager calls this before rearranging the buffer, so that it does not move a region while a worker is laying
     * its views out over it.
     * @returns Promise that resolves with false if the operation waited for failed, true otherwise.
     */
    awaitBufferSetup (): Promise<boolean>
    /**
     * Await for the given action to complete and get the result.
     * @param action - Name of the action.
     * @returns Promise that resolves with the action result or undefined, if action is not underway.
     */
    awaitAction (action: string): Promise<unknown>
    /**
     * Remove the given action watcher (handler) from this service.
     * @param handler - The handler to remove.
     */
    removeActionWatcher (handler: ActionWatcher['handler']): void
    /**
     * Remove all action watchers by the given caller from this service.
     * @param caller - Name of the caller.
     */
    removeAllActionWatchersFor (caller: string): void
    /**
     * Remove all action watchers from this service.
     */
    removeAllActionWatchers (): void
    /**
     * Request the amount of memory to be allocated for this service.
     * @param amount - Amount of memory in bytes.
     * @returns Promise that resolves with true on success, false on failure.
     */
    requestMemory (amount: number): Promise<RequestMemoryResponse>
    /**
     * Reset this service's network circuit breakers after re-authentication: the main-thread
     * registry plus the worker's own, via a fire-and-forget message.
     * @param origin - Restrict to a single origin, or omit to reset every breaker.
     */
    resetNetwork (origin?: string): void
    /**
     * Set the 32-bit index range allocated to this service in the shared buffer and reposition
     * the worker-side buffer views accordingly.
     * @param range - Allocated index range as `[start, end]`.
     * @param moves - All region moves performed by the memory manager in the same rearrange, so the worker can also reposition input views coupled to another service's moved region.
     * @returns Promise that resolves true when the worker has acknowledged the change, false when
     *          the reposition failed — a false result is a hard error, since the worker's views no
     *          longer match the manager's bookkeeping.
     */
    setBufferRange: (range: number[], moves?: BufferRangeMove[]) => Promise<boolean>
    /**
     * Set up the mutex in the web worker cache, returning the created mutex export properties or null if
     * an error occurred. `derivationSlots` carries setup-declared derivation slots (sizing only) that
     * the worker allocates after source signals; empty when the resource declares no derivations.
     */
    setupMutex (derivationSlots?: BiosignalCacheDerivationSlot[]): Promise<MutexExportProperties|null>
    /**
     * Perform necessary setup in the worker handling commissions for this service.
     * @param params - Any parameters required for the setup.
     * @return Promise that resolves with the success of the setup operation.
     */
    setupWorker (...params: unknown[]): Promise<SetupWorkerResponse>
    /**
     * Shut down this service, releasing any allocated memory and destroying the web worker.
     * @returns Promise that fulfills when shutdown is complete.
     */
    shutdown (): Promise<void>
    /**
     * Level 1 of the three-level cache lifecycle: tell the worker to cancel
     * in-flight caching processes and release the mutex's signal-array views,
     * while preserving the mutex layout. The SAB allocation is NOT freed
     * (that's Level 2's `unload`), so a subsequent reactivation can rebind
     * the existing mutex shell cheaply via `initSignalBuffers(...,
     * overwrite=true)` over a fresh buffer.
     * @return Promise that fulfills once the worker acknowledges the release.
     */
    releaseSignalArrays (): Promise<void>
    /**
     * Unload the asset, releasing any allocated memory.
     * @param releaseFromManager - Should the asset be removed from the memory manager as well (default true).
     * @return Promise that fulfills when unloading is complete.
     */
    unload (releaseFromManager?: boolean): Promise<void>
}
/** Whether caching the requested signals was successful or not. */
export type CacheSignalsResponse = boolean
/**
 * Map of all commissions waiting to be fulfilled.
 */
export type CommissionMap = Map<number, CommissionPromise>
/**
 * Commission promise properties.
 */
export type CommissionPromise = {
    /** Unique request number for this commission. */
    rn: number
    /** Callback for commission completion. */
    resolve: (value?: unknown) => unknown
    /** Callback for an unexpected error. */
    reject: (reason?: string) => void
}
/**
 * Additional options for the worker commission.
 */
export type CommissionWorkerOptions = {
    /** Overwrite any previous request of the same type that is still being processed. */
    overwriteRequest?: boolean
    /** List of trasferable objects to send to the worker (instead of cloning). */
    transferList?: Transferable[]
}
/** Returned value is `true` if requested amount of memory was freed, `false` otherwise. */
export type FreeMemoryResponse = boolean
/**
 * A service that is managed by the application memory manager.
 */
export type ManagedService = {
    /**
     * The range of indices this loader occupies in the buffer.
     * @example
     * [start (included), end (excluded)]
     */
    bufferRange: number[]
    /**
     * Loaders that this loader depends on. When a loader is used, both
     * its and all of its dependencies' last used timestamps are updated.
     *
     * #### Example:
     * Loader-B is dependent on Loader-A as a data source. Loader-B will
     * have Loader-A as it's dependency, so its source will not be
     * removed from cache just because it hasn't been directly accessed.
     */
    dependencies: ManagedService[]
    /** Timestamp of the last time this loader was used. */
    lastUsed: number
    /** The actual service instance. */
    service: AssetService
}
/**
 * The memory manager is responsible for managing the master buffer and
 * allocating parts of it to loaders as needed. The most recently used
 * loaders are kept in the buffer and least recently used ones removed
 * if memory needs to be freed.
 *
 * Since the buffer is used to store typed 32-bit numbers, all memory values
 * are presented in 32-bit units (except for the initial size of the master
 * buffer given at the time of instance creation).
 */
export interface MemoryManager {
    /** The shared array buffer used as master buffer by this manager. */
    buffer: SharedArrayBuffer
    /** Size of the allocated buffer (in 32-bit units). */
    bufferSize: number
    /** The amount of memory (in 32-bit units) not yet allocated. */
    freeMemory: number
    /** Is the manager available for memory allocation. */
    isAvailable: boolean
    /**The amount of memory (in 32-bit units) allocated to services.*/
    memoryUsed: number
    /** All the services managed by this manager. */
    services: AssetService[]
    /**
     * Attempt to allocate the given `amount` to the given `loaders`.
     * Will try to free up space if not enough is available.
     * @param amount - Amount of memory to allocate (in 32-bit units).
     * @param service - The service to allocate the memory to.
     * @return An object holding the reserved range's start and end or null if unsuccessful.
     */
    allocate (amount: number, service: AssetService): Promise<AllocateMemoryResponse>
    /**
     * Free memory by given amount.
     * @param amount - Amount of memory to free (in 32-bit units).
     */
    freeBy (amount: number): void
    /**
     * Get the manged service with the given `id`.
     * @param id - ID of the service.
     * @return Matching service or null if not found.
     */
    getService (id: string): AssetService | null
    /**
     * Be told of every region move a rearrange of the buffer performs. A managed service is moved by the manager
     * itself; this is for anything that holds views into, or positions of, a managed region without an allocation of
     * its own, which the manager cannot reposition. A subscriber has one handler, and a second call replaces it.
     *
     * The buffer seqlock is held while the handlers run, alongside the repositioning of the managed
     * services, and is released when all of them have settled. A handler that passes the moves on to a worker
     * returns a promise that settles when the worker has taken them; reading resumes on the lock's release, and
     * views repositioned later than that read from where the region was.
     * @param handler - Called with every move of the rearrange, in 32-bit element indices.
     * @param subscriber - Identifies the handler for {@link removeRearrangeHandler}.
     */
    onRearrange (handler: (moves: BufferRangeMove[]) => void | Promise<unknown>, subscriber: string): void
    /**
     * Remove the given loader, releasing its memory in the process.
     * @param services - Either the services to remove or their id's.
     * @return Promise that resolves after the memory has been released, returning true on success.
     */
    release (...services: (AssetService | string)[]): Promise<ReleaseAssetResponse>
    /**
     * Unload the services using the given ranges, if asked to, and close every gap between the regions of the
     * managed services. The gaps are found from the managed regions themselves, not from `ranges`.
     * @param unloadServices - Should the services using the given ranges be unloaded and removed.
     * @param ranges - Array of ranges to remove as [start, end].
     */
    removeFromBuffer (removeServices: boolean, ...ranges: number[][]): Promise<void>
    /**
     * Stop telling `subscriber` of rearranges; see {@link onRearrange}.
     * @param subscriber - The subscriber the handler was registered with.
     */
    removeRearrangeHandler (subscriber: string): void
    /**
     * Wait until no rearrange of the buffer is running or waiting to run. A service awaits this before it has its
     * worker lay views out over its range, and reads the range only afterwards: a rearrange may have moved it.
     */
    whenSettled (): Promise<void>
    /**
     * Unload every service this manager holds and release the shared buffer they were allocated
     * from, terminating the manager's worker.
     *
     * The buffer is the one every managed service's mutex views are cut from, so the services are
     * unloaded first and awaited; a service that outlived the buffer would hold views into memory
     * with no owner. The manager cannot be used afterwards.
     * @returns Promise that resolves once every managed service has been unloaded and the worker
     *          has acknowledged the release.
     */
    shutdown (): Promise<void>
    /**
     * Update the last used manager.
     * @param manager - New last used manager.
     */
    updateLastUsed (loader: ManagedService): void
}
/**
 * Commission types for a memory manager worker with the action name as key and property types as value.
 */
export type MemoryManagerWorkerCommission = {
    /**
     * Shift the `rearrange` regions down over the `release` ranges. The worker takes the buffer seqlock
     * and, when it answers with success, leaves it held for the commissioner to release once every view into a
     * moved region has been repositioned.
     */
    'release-and-rearrange': WorkerMessage['data'] & {
        rearrange: { id: string, range: number[] }[]
        release: number[][]
        /** Longest to wait for locks on the regions to be released, in milliseconds. */
        timeout?: number
    }
    'set-buffer': WorkerMessage['data'] & {
        buffer: SharedArrayBuffer
    }
    /**
     * Drop the shared buffer and close the thread. The manager unloads every service registered
     * against the buffer before commissioning this, so the worker has nothing of its own to save.
     */
    'shutdown': WorkerMessage['data']
}
export type MemoryManagerWorkerCommissionAction = keyof MemoryManagerWorkerCommission
/**
 * Returned value is `true` if the message was handled by the service, and `false` otherwise.
 */
export type MessageHandled = boolean
/**
 * TODO: Expand the types related to pyodide interactions.
 */
export type PythonResponse = {
    result: unknown
    success: true
} | {
    error: string
    success: false
}
/**
 * Returned value is `true` if memory allocated to the asset was freed, `false` otherwise.
 */
export type ReleaseAssetResponse = boolean
/**
 * Returned value is `true`, if request was fulfilled, `false` otherwise.
 */
export type RequestMemoryResponse = boolean
/**
 * Response from the worker when study setup is complete.
 * Returned value is the total length of the study recording in seconds, or 0 on failure.
 */
export type SetupStudyResponse = number
/**
 * Response from the worker when initial worker setup is complete.
 * Returns a context-specific value, usually true on success, false on failure.
 */
export type SetupWorkerResponse = unknown
/**
 * A mutex responsible for caching signal data.
 */
export interface SignalCacheMutex extends AsymmetricMutex {
    /**
     * The input signals allocated range.
     */
    readonly inputRangeAllocated: Promise<number | null>
    /**
     * The input signals range end.
     */
    readonly inputRangeEnd: Promise<number | null>
    /**
     * The input signals range start.
     */
    readonly inputRangeStart: Promise<number | null>
    /**
     * The output signals allocated range.
     */
    readonly outputRangeAllocated: Promise<number | null>
    /**
     * The output signals range end.
     */
    readonly outputRangeEnd: Promise<number | null>
    /**
     * The output signals range start.
     */
    readonly outputRangeStart: Promise<number | null>
    /**
     * Properties of the input signals.
     */
    readonly inputSignalProperties: Promise<{ [field: string]: number }[] | null>
    /**
     * Contains sampling rates for each of the input signals.
     */
    readonly inputSignalSamplingRates: Promise<number>[]
    /**
     * Get up-to-date input signal data.
     */
    readonly inputSignals: Promise<Float32Array[]>
    /**
     * Per-channel `{ start, end }` sample positions of the contiguous loaded subrange inside the
     * input cache's current window. Optional because not every cache backend supports per-channel
     * updated-range tracking (e.g. the JS-heap `BiosignalCache` fallback).
     */
    readonly inputSignalUpdatedRanges?: Promise<{ start: number, end: number }>[]
    /**
     * Get the entire data arrays holding input signal properties and data.
     */
    readonly inputSignalViews: Promise<Float32Array[]| null>
    /**
     * Properties of the output signals.
     */
    readonly outputSignalProperties: Promise<{ [field: string]: number }[] | null>
    /**
     * Contains up-to-date output signal data.
     */
    readonly outputSignals: Promise<Float32Array[]>
    /**
     * Contains sampling rates for each of the output signals.
     */
    readonly outputSignalSamplingRates: Promise<number>[]
    /**
     * Contains the updated ranges for each of the output signals.
     */
    readonly outputSignalUpdatedRanges: Promise<{ start: number, end: number }>[]
    /**
     * Entire data arrays holding output signal properties and data.
     */
    readonly outputSingalViews: Promise<Float32Array[] | null>
    /**
     * Properties of this mutex needed to be used as input for another mutex.
     */
    readonly propertiesForCoupling: MutexExportProperties
    /**
     * Get the output signal properties and cached signal data formatted as
     * a SignalCachePart object.
     * @returns SignalCachePart object, where
     *          - start is the buffer range start (in seconds)
     *          - end is the buffer range end (in seconds)
     *          - signals[i].start is the updated signal data start index
     *          - signals[i].end is the updated signal data end index
     * @remarks
     * The signals are live views into the shared buffer and the lock is released before the part is returned, so a
     * rearrangement of the buffer or a write to the cache can change what they show. Use `withCachePart` to read
     * samples from them.
     */
    asCachePart(): Promise<SignalCachePart>
    /**
     * Clear the cached signals, setting all data values to zero.
     * @remarks
     * Public methods can only access the output signals.
     */
    clearSignals(): void
    /**
     * Destroy the mutex, releasing all allocated memory (alias for `releaseBuffers`).
     */
    destroy (): void
    /**
     * Initialize the signal buffers. Possible signal data contained in the SignalCachePart is ignored
     * here and must be passed again with insertSignals to be saved.
     * @param cacheProps - an object containing the signal cache properties.
     * @param dataLength - length of the signal data in seconds; the buffers cover the whole data units containing it (see `BiosignalMutex.coveredLength`).
     * @param buffer - Data buffer.
     * @param bufferStart - 32-bit starting index of this mutex withing the buffer (optional, defaults to zero).
     * @returns True if the buffers were initialized, false if they could not be.
     */
    initSignalBuffers(
        cacheProps: SignalCachePart,
        dataLength: number,
        buffer: SharedArrayBuffer,
        bufferStart?: number
    ): boolean | Promise<boolean>
    /**
     * Insert new signal data to the existing buffer.
     * This will overwrite possible overlapping signal data.
     * @param signalPart - Cache part with new signals to insert.
     */
    insertSignals(signalPart: SignalCachePart): Promise<void>
    /**
     * Invalidate all output signals by setting the updated ranges to 0-0.
     * @param channels - Array of channels to invalidate (default all).
     */
    invalidateOutputSignals(channels?: number[]): Promise<void>
    /**
     * Get the buffered signals as Float32Arrays.
     * @return Promise containing the signals.
     */
    readSignals(): Promise<Float32Array[]>
    /**
     * Set buffered signal range start and end. Possible already buffered signals will
     * be adjusted into the new range.
     *
     * If there is pre-existing data in the buffer, this method must be called before
     * assigning new signals!
     *
     * @param rangeStart - Start of the buffered singal range (in seconds).
     * @param rangeEnd - End of the buffered singal range (in seconds).
     */
    setSignalRange(rangeStart: number, rangeEnd: number): void
    /**
     * Run `reader` with the output signals as a cache part while the read lock of the cache is held, so the part is
     * one consistent snapshot and neither a write to the cache nor a rearrangement of the shared buffer can take place
     * before `reader` returns.
     * @param reader - Synchronous function given the part; the lock is released when it returns, not when a promise it returned settles. The signals of the part are live views into the buffer, and must be copied to outlive the call.
     * @returns Promise that resolves with what `reader` returned, or null if the lock could not be taken.
     */
    withCachePart<T>(reader: (part: SignalCachePart) => T): Promise<T | null>
    /**
     * Replace the buffered signals with new signal arrays. Both the number of signals and
     * the length of individual signal arrays must match those of the existing signals.
     * @param signals New signals as Float32Arrays.
     * @returns Promise that resolves with the success of the operation (true/false).
     */
    writeSignals(signals: Float32Array[]): Promise<boolean>
}

/**
 * A single continuous part of signal data in the cache.
 */
export type SignalCachePart = {
    /** In seconds. */
    start: number
    /** In seconds. */
    end: number
    signals: (SignalPart & {
        originalSamplingRate?: number
        /** As array index. */
        start?: number
        /** As array index. */
        end?: number
    })[]
}

export type SignalCacheProcess = {
    /** Should we continue this loading process. */
    continue: boolean
    /** Load direction (1 forward, -1 backward, 0 alternate between following and preceding part). */
    direction: ReadDirection
    /** Start time of LOADED DATA in recording. */
    start: number
    /** End time of LOADED data in recording. */
    end: number
    /** The currently in-flight `_readAndCachePart`-plus-yield promise, or `null`
     *  when the loop is idle (between chunks or finished).  Tracked so that
     *  `releaseSignalArrays()` can `await` the in-flight chunk before clearing
     *  the process list — that drain is what guarantees no `cache-signals`
     *  progress message is posted *after* the release ack reaches the main
     *  thread, which is what lets the resource skip the defensive
     *  `signalCacheStatus = [0, 0]` reset on reactivation. */
    inFlightRead: Promise<number> | null
    /** Just for compatibility with SignalCachePart type, not supposed to contain anything. */
    signals: never[],
    /** Target start and end times of the loading process. */
    target: SignalCachePart
}

export type SignalCacheResponse = SignalCachePart | null
/**
 * Outcome of a view-anchored signal request (see the rolling-cache request protocol).
 *
 * - `ready`: `part` fully covers the requested range.
 * - `partial`: `part` carries the resident portion; `ready` resolves when the rest has loaded.
 * - `pending`: nothing resident for the range yet; `ready` resolves when it is.
 * - `superseded`: a newer request in the same consumer stream replaced this one — abandon it,
 *   the newer request carries the work.
 * - `error`: the request failed and will not complete; `reason` carries the cause.
 *
 * `ready` always resolves (never rejects) to a terminal `ready`/`error`/`superseded` result
 * for the same requested range, so a consumer can await it without re-requesting.
 */
export type SignalRequest =
    | { status: 'ready', part: SignalCachePart }
    | { status: 'partial', part: SignalCachePart, ready: Promise<SignalRequest> }
    | { status: 'pending', ready: Promise<SignalRequest> }
    | { status: 'superseded' }
    | { status: 'error', reason: string }
/** Status discriminator of a {@link SignalRequest}. */
export type SignalRequestStatus = SignalRequest['status']
/**
 * Details of the commission given to the worker.
 */
export type WorkerCommission = {
    /** The Promise that will be fulfilled when the commission is complete. */
    promise: Promise<unknown>
    /** Unique number to identify this commission by. */
    rn: number
    /**
     * Method to call if the commission fails.
     * @param reason - Reason for the failure.
     */
    reject (reason?: string): void
    /**
     * Method to call if the commission succeeds.
     * @param value - The results of the commission.
     */
    resolve (value: unknown): void
}
/** Required data properties for a worker message. */
export type WorkerMessage = {
    data: {
        /** Name of the action to perform. */
        action: string
        /** Request number. */
        rn: number
        /** Possible other parameters. */
        [prop: string]: unknown
    }
}
/** A response to a worker message/commission. */
export type WorkerResponse = {
    data: {
        /** Name of the action that was performed. */
        action: string
        /** Request number. */
        rn: number
        /** Was the task successful or not. */
        success: boolean
        /**
         * Cause of a refused or failed commission, as the worker's own failure path reports it.
         *
         * Declared because the index signature below would otherwise type it `unknown` and leave
         * every consumer asserting the string it always is. Not to be confused with
         * {@link TaskResponse.error}, which carries a caught exception from a connector; what
         * crosses a thread boundary is a structured clone, so a reply reports its cause as text.
         */
        error?: string
        /**
         * Reason a staged result ended in an error status, as the signal-reading path reports it.
         * Separate from `error` above: this reply carries `success: true` and a result whose own
         * status is the failure, so a consumer reads whichever of the two is present.
         */
        reason?: string
        /** Other returned parameters. */
        [prop: string]: unknown
    }
}
/** Worker substitutes are drop-in replacements for actual Workers but run in the main thread. */
export type WorkerSubstitute = {
    /** Method to call if an error occurs. */
    onerror: ((error: Error) => unknown) | null
    /** Method to call when a message is received. */
    onmessage: ((message: Pick<WorkerMessage, 'data'>) => unknown) | null
    /** Method to call when a message fails to be processed. */
    onmessageerror: ((error: Error) => unknown) | null
    /** Dispatch an event in the worker substitute. */
    dispatchEvent (event: Event): boolean
    /**
     * Post a message to the worker substitute.
     * @param message - Message data properties, including `action` and `rn` from the incoming message.
     * @returns A promise that resolves when the message has been posted (optional).
     */
    postMessage (message: WorkerMessage['data']): void | Promise<void>
    /**
     * Return a failure message.
     * @param message - Message data properties, including `action` and `rn` from the incoming message.
     * @param reason - Optional reason for the failure.
     */
    returnFailure (message: WorkerMessage['data'], reason?: string): void
    /**
     * Return a message.
     * @param message - Message data properties, including `action` and `rn` from the incoming message.
     */
    returnMessage (message: WorkerMessage['data']): void
    /**
     * Return a success message.
     * @param message - Message data properties, including `action` and `rn` from the incoming message.
     * @param results - Optional additional result properties to return with the message.
     */
    returnSuccess (message: WorkerMessage['data'], results?: Record<string, unknown>): void
    /**
     * Terminate the worker substitute.
     */
    terminate (): void
    /**
     * Add an event listener to the worker substitute. This method is analogous with the Worker equivalent but only
     * supports part of the features.
     * @param type - Type of event to listen for (only 'message' is supported).
     * @param listener - Callback function to handle the event.
     * @param options - Optional options for the event listener.
     */
    addEventListener <K extends keyof WorkerEventMap>(
        type: K,
        listener: (this: Worker, ev: WorkerEventMap[K]) => unknown,
        options?: boolean | AddEventListenerOptions | undefined
    ): void
    /**
     * Remove an event listener from the worker substitute.
     * @param type - Type of event to listen for (only 'message' is supported).
     * @param listener - Callback function to handle the event.
     * @param options - Optional options for the event listener.
     */
    removeEventListener <K extends keyof WorkerEventMap>(
        type: K,
        listener: (this: Worker, ev: WorkerEventMap[K]) => unknown,
        options?: boolean | EventListenerOptions | undefined
    ): void
    /**
     * Shut down this worker substitute.
     */
    shutdown (): void
}
