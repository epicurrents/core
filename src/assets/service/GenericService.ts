/**
 * Generic service.
 * @package    epicurrents/core
 * @copyright  2022 Sampsa Lohi
 * @license    Apache-2.0
 */

import type { BiosignalCacheDerivationSlot } from '#types/biosignal'
import type {
    ActionWatcher,
    AssetService,
    CommissionMap,
    CommissionPromise,
    CommissionWorkerOptions,
    MemoryManager,
    RequestMemoryResponse,
    SetupWorkerResponse,
    WorkerCommission,
    WorkerMessage,
    WorkerResponse,
} from '#types/service'
import type { PropertyChangeEvent } from '#types/event'
import type { ScopedEventUnsubscriber } from 'scoped-event-bus/dist/types'
import type { SettingsValue } from '#types/config'
import { Log } from 'scoped-event-log'
import { ApplicationEvents, EventScopes } from '#events/EventTypes'
import GenericAsset from '#assets/GenericAsset'
import { NUMERIC_ERROR_VALUE } from '#util/constants'
import { getOrSetValue, nullPromise, safeObjectFrom } from '#util/general'
import { networkBreakers } from '#util/network'
import { toPlainData } from '#util/worker'
import { BufferRangeMove, MutexExportProperties } from 'asymmetric-io-mutex'

const SCOPE = 'GenericService'

/**
 * Services work as interfaces to web workers. They give commissions for any tasks that need to be performed
 * outside the main thread and return promises that are fulfilled once the task completes.
 */
export default abstract class GenericService extends GenericAsset implements AssetService {
    /** Watchers for worker actions (not yet fully implemented). */
    protected _actionWatchers = [] as ActionWatcher[]
    /** On-going worker commissions waiting to be resolved. */
    protected _commissions = new Map<string, CommissionMap>()
    /** Has cache setup been completed. */
    protected _isCacheSetup = false
    /** Has worker setup been complete. */
    protected _isWorkerSetup = false
    protected _manager: MemoryManager | null
    protected _memoryRange: { start: number, end: number } | null = null
    /** Message port of a shared worker (as an alternative to a dedicated worker). */
    protected _port: MessagePort | null = null
    private _requestNumber: number = 1
    /** Field paths changed since the settings snapshot queued for this tick was scheduled. */
    protected _settingsChanged = [] as string[]
    /** Is a settings snapshot already queued for the end of this tick. */
    protected _settingsRelayQueued = false
    /** Unsubscriber for the settings relay, or null when the service is not relaying. */
    protected _settingsRelayUnsubscribe = null as ScopedEventUnsubscriber | null
    /**
     * In-flight `unload()` promise. Concurrent callers share this same promise instead of each
     * commissioning their own `release-cache` and `manager.release()` — without this guard, a
     * resource being unloaded by both its own `releaseBuffers` chain AND the manager's
     * `freeBy()` (when a sibling allocation triggers LRU eviction) ended up corrupting the
     * SAB layout, surfacing as `RangeError: Invalid typed array length` and master-buffer
     * lock timeouts. The `releaseFromManager` argument of the FIRST caller wins for the
     * duration of the in-flight unload.
     */
    protected _unloadingPromise: Promise<void> | null = null
    /**
     * A map with actions as keys and an array of callbacks to call when that action completes.
     * Some generic actions are used to check if the service is ready:
     * - `setup-worker` - General worker setup.
     * - `setup-cache` - Data cache setup.
     */
    protected _waiters = new Map<string, ((result: boolean) => void)[]>()
    protected _worker: Worker | null = null

    constructor (name: string, worker?: Worker | MessagePort, shared?: boolean, manager?: MemoryManager) {
        super(name, 'service')
        this._manager = manager || null
        if (worker) {
            if (shared) {
                // It is a message port to a shared worker.
                this._port = worker as MessagePort
            } else {
                this._attachWorker(worker as Worker)
            }
        }
    }

    get bufferRange (): number[] | null {
        if (!this._memoryRange) {
            return null
        }
        return [this._memoryRange.start, this._memoryRange.end]
    }

    get bufferRangeStart () {
        if (!this._memoryRange) {
            return -1
        }
        return this._memoryRange.start
    }

    get initialSetup () {
        if (this._isWorkerSetup) {
            return Promise.resolve(true)
        }
        if (!this._waiters.get('setup-worker')) {
            // The setup process hasn't begun yet or has failed.
            return Promise.resolve(undefined)
        }
        return this.awaitAction('setup-worker') as Promise<SetupWorkerResponse>
    }
    get isReady () {
        if (!this._isWorkerSetup || !this._isCacheSetup) {
            return false
        }
        if (this._manager && !this._memoryRange) {
            return false
        }
        return true
    }

    get memoryConsumption () {
        if (!this._memoryRange) {
            return 0
        }
        return this._memoryRange.end - this._memoryRange.start
    }

    /**
     * The next unique request number.
     */
    protected get _nextRequestNumber () {
        return this._requestNumber++
    }
    get port () {
        return this._port
    }

    /**
     * Make `worker` the service's dedicated worker: register it with the log, reject every commission in flight when
     * it fails, and relay settings to it. A service that starts its worker after construction calls this then.
     * @param worker - The dedicated worker to attach.
     */
    protected _attachWorker (worker: Worker) {
        this._worker = worker
        Log.registerWorker(this._worker)
        // Backstop against wedged sessions: a worker that throws an uncaught error, or receives a message it cannot
        // deserialise, posts no commission reply, so every awaiting commission promise would stay pending forever.
        // These handlers carry no request number, so the only safe response is to reject all in-flight commissions.
        // Individual worker handlers still post their own success:false on caught errors; this covers the paths that
        // cannot report a specific failure.
        this._worker.onerror = (event) => {
            const reason = (event instanceof ErrorEvent && event.message) ? event.message : 'unknown error'
            this._rejectAllCommissions(`Worker error: ${reason}`)
        }
        this._worker.onmessageerror = () => {
            this._rejectAllCommissions('Worker message could not be deserialised.')
        }
        this._watchSettings()
    }

    /**
     * Commission the worker to perform an action.
     * @param action - Name of the action to perform.
     * @param props - Additional properties to inject into the message (optional).
     * @param callbacks - Optional custom callbacks for resolving (and possibly rejecting) the action.
     * @param overwriteRequest - Overwrite any previous requests with the same action, discarding responses to any but the most recent request (default false).
     */
     protected _commissionWorker (
        action: string,
        props?: Map<string, unknown>,
        callbacks?: { resolve: ((value?: unknown) => void), reject: ((reason?: string) => void) },
        options?: CommissionWorkerOptions
    ): WorkerCommission {
        if (!this._worker) {
            callbacks?.reject(`Worker has not been set up.`)
            return {
                promise: nullPromise,
                reject: () => {},
                resolve: () => {},
                rn: NUMERIC_ERROR_VALUE,
            }
        }
        // Use custom callbacks if they have been given.
        const commission = callbacks ? callbacks : {
            reject: () => {},
            resolve: () => {},
        }
        const returnPromise = new Promise<unknown>((resolve, reject) => {
            commission.resolve = resolve
            commission.reject = reject
        })
        const requestNum = this._nextRequestNumber
        const msgData = safeObjectFrom({
            action: action,
            rn: requestNum
        }) as WorkerMessage["data"]
        if (props) {
            for (const [key, value] of props)  {
                msgData[key] = value
            }
        }
        const commMap = getOrSetValue(
            this._commissions, action,
            new Map<number, CommissionPromise>()
        ) as CommissionMap
        if (options?.overwriteRequest) {
            // Settle the superseded requests before dropping them. Their messages are already with
            // the worker and its replies will arrive under request numbers that no longer map to
            // anything, so a caller still awaiting one of these promises would wait for the life of
            // the service. Rejecting is what the awaiting code is written to handle.
            for (const superseded of commMap.values()) {
                superseded.reject?.(`Request superseded by a newer '${action}' commission.`)
            }
            commMap.clear()
        }
        commMap.set(requestNum, {
            rn: requestNum,
            reject: commission.reject,
            resolve: commission.resolve,
        })
        try {
            if (options?.transferList) {
                // Transferable objects must be added as individual properties.
                this._worker.postMessage({ ...msgData, ...options.transferList }, options.transferList)
            } else {
                this._worker.postMessage(msgData)
            }
        } catch (e) {
            if ((e as DOMException)?.name !== 'DataCloneError') {
                throw e
            }
            // A value in this commission could not be structured-cloned — almost always a reactive
            // proxy that leaked in from the host application. `postMessage` throws before anything
            // is transferred or delivered, so a sanitized retry is safe: strip wrappers to plain
            // data (binary payloads stay by reference, so the transfer list is unaffected) and post
            // again. This degrades a single bad call site to a warning instead of crashing the app;
            // the originating caller should still pass plain data, so the warning names the action.
            Log.warn(
                `Commission '${action}' carried a non-cloneable value (likely a reactive proxy); ` +
                `posting a sanitized copy. Fix the originating call site to pass plain data.`,
                SCOPE
            )
            const plainData = toPlainData(msgData) as WorkerMessage['data']
            if (options?.transferList) {
                this._worker.postMessage({ ...plainData, ...options.transferList }, options.transferList)
            } else {
                this._worker.postMessage(plainData)
            }
        }
        return {
            promise: returnPromise,
            reject: commission.reject,
            resolve: commission.resolve,
            rn: requestNum,
        }
    }

    /**
     * Get the awaiting commission matching the given worker message.
     * @param message - Message containing a possible commission.
     * @returns WorkerCommission or undefined if no commission found.
     */
    protected _getCommissionForMessage (message: WorkerResponse) {
        const commMap = this._commissions.get(message?.data?.action)
        if (commMap) {
            // Messages that arrive from the worker without a commission
            // (such as progress reports) may not have an RN.
            return commMap.get(message.data.rn || 0)
        } else {
            return undefined
        }
    }

    /**
     * Handle a response message from the worker. Will check if a matching commission can be found and either
     * resolves or rejects it based on the value of the success property in the message. This method expects that:
     * - The message has an `action` property.
     * - The message has an `rn` (request number) property.
     * - A successful message has a `result` property.
     * - A non-successful message has a `reason` property.
     *
     * Optionally:
     * - The message has a `success` property.
     *
     * @param message - Message object from worker.
     * @returns True if handled, false otherwise.
     */
    protected async _handleWorkerCommission (message: WorkerResponse) {
        const data = message.data
        if (!data || !data.action) {
            return false
        }
        if (data.action === 'network-status') {
            // Unsolicited surfacing of a worker breaker transition (no rn). Re-emit on the main
            // thread so the interface / platform can react (reconnecting, session-expired). The
            // breaker origin is carried as `endpoint` — `origin` is reserved by dispatchEvent for
            // the emitting asset.
            this.dispatchEvent('network-status', 'after', {
                endpoint: data.origin as string,
                state: data.state as string,
            })
            return true
        }
        const commission = this._getCommissionForMessage(message)
        if (commission) {
            // Every branch below settles the commission, so the entry has served its purpose. The
            // two-stage `request-signals` protocol, which does need its entry to outlive the first
            // reply, is answered by the biosignal service before reaching here.
            this._releaseCommission(message)
            if (data.action === 'setup-worker') {
                const prevState = this.isReady
                this._isWorkerSetup = data.success
                if (data.success) {
                    Log.debug(`Worker setup complete.`, SCOPE)
                    commission.resolve(data.success)
                    this.dispatchPropertyChangeEvent('isReady', this.isReady, prevState)
                } else if (commission.reject) {
                    commission.reject(data.error)
                }
                this._notifyWaiters('setup-worker', data.success)
                return true
            } else if (data.action === 'setup-cache') {
                const prevState = this.isReady
                this._isCacheSetup = data.success
                commission.resolve(data.success)
                this.dispatchPropertyChangeEvent('isReady', this.isReady, prevState)
                this._notifyWaiters('setup-cache', data.success)
                return true
            } else if (message.data.action === 'release-cache' || message.data.action === 'shutdown') {
                if (commission && data.success) {
                    const prevState = this.memoryConsumption
                    this._memoryRange = null
                    this.dispatchPropertyChangeEvent('memoryConsumption', this.memoryConsumption, prevState)
                }
                commission.resolve(data.success)
                return true
            } else if (message.data.success === true) {
                commission.resolve(message.data.result)
                return true
            } else if (message.data.success === false && commission.reject) {
                // Two fields carry a cause and both are live: a refused or failed commission
                // reports it in `error` (see BaseWorker._failure), and a staged result whose own
                // status is the failure reports it in `reason`. Forward whichever is present so
                // the awaiting caller sees the actual cause instead of an empty string.
                commission.reject(message.data.reason || message.data.error || '')
                return false
            } else {
                commission.resolve() // Same as undefined result
                return true
            }
        }
        return false
    }

    /**
     * Handle an update message from the worker. No matching commission is expected and thus no waiting promises
     * will be resolved with these checks.
     * @param message - An update message without a matching commission.
     * @returns true if handled, false otherwise.
     */
    protected _handleWorkerUpdate (message: WorkerResponse): boolean {
        if (!window.__EPICURRENTS__?.RUNTIME) {
            Log.error(`Reference to application runtime was not found.`, SCOPE)
            return false
        }
        const data = message.data
        if (!data || !data.action) {
            return false
        }
        if (data.action === 'log') {
            const { event, extra, level, scope } = message.data
            if (event && level && scope) {
                Log.add(
                    level as keyof typeof Log.LEVELS,
                    event as string,
                    scope as string,
                    {
                        extra,
                        sensitive: message.data.sensitive as boolean | undefined,
                    }
                )
            }
            return true
        }
        return false
    }

    /**
     * Initialize an array of waiters for the given action to complete.
     * @param action - Name of the action.
     */
    protected _initWaiters (action: string) {
        this._waiters.set(action, [])
    }

    /**
     * Check if the buffer is ready for use. Will wait for buffer modifying operations to complete before resolving.
     * @returns Promise that resolves with boolean once buffer is available.
     */
    protected async _isBufferReady (): Promise<boolean> {
        const setupCache = this._waiters.get('setup-cache')
        if (setupCache) {
            const bufferSetup = new Promise<boolean>(success => {
                setupCache.push(success)
            })
            if (!(await bufferSetup)) {
                return false
            }
        }
        const shiftBuffer = this._waiters.get('set-buffer-range')
        if (shiftBuffer) {
            const bufferShift = new Promise<boolean>(success => {
                shiftBuffer.push(success)
            })
            if (!(await bufferShift)) {
                return false
            }
        }
        return true
    }

    /**
     * Notify any waiters for the given action with the result.
     * Removes the action entry from the waiters map afterwards.
     * @param action - Name of the action.
     * @param result - Result of the action (success as boolean).
     */
    protected _notifyWaiters (action: string, result: boolean) {
        const waiters = this._waiters.get(action) || []
        while (waiters.length) {
            const waiter = waiters.shift()
            if (!waiter) {
                Log.error(`Waiters array for ${action} contained an empty element.`, SCOPE)
                break
            }
            waiter(result)
        }
        // Remove the entry to signify that this action has been completed.
        this._waiters.delete(action)
    }

    /**
     * Reject every in-flight commission and clear the map. A backstop for worker-level failures
     * (an uncaught error or an undeserialisable message) that arrive without a request number, so
     * the awaiting promises cannot be matched and settled individually. Without this they would
     * never settle, wedging whatever awaits them.
     * @param reason - Failure reason forwarded to each commission's reject handler.
     */
    protected _rejectAllCommissions (reason: string) {
        let pending = 0
        for (const commMap of this._commissions.values()) {
            for (const commission of commMap.values()) {
                pending++
                commission.reject(reason)
            }
            commMap.clear()
        }
        this._commissions.clear()
        if (pending) {
            Log.error(`${reason}. Rejected ${pending} pending commission(s).`, SCOPE)
        }
    }

    /**
     * Post the current settings snapshot to the worker, coalescing every change that arrived in the
     * same tick into one message.
     *
     * The message carries the whole snapshot rather than the field that changed and its new value.
     * A snapshot is convergent: a worker that misses an update — one attached after a change, or one
     * still setting up — is corrected by the next message, where a stream of individual writes would
     * leave it silently stale with nothing able to detect the drift. It is also the same payload
     * `setup-worker` already sends, so a worker needs one way of reading settings rather than two.
     *
     * `changed` carries the field paths the snapshot is the result of, for a worker that reacts
     * selectively; one that simply replaces its copy can ignore it.
     */
    protected _relaySettings () {
        if (this._settingsRelayQueued) {
            return
        }
        this._settingsRelayQueued = true
        queueMicrotask(() => {
            this._settingsRelayQueued = false
            const changed = this._settingsChanged.splice(0)
            const settings = window.__EPICURRENTS__?.RUNTIME?.SETTINGS._CLONABLE
            if (!this._worker || !settings) {
                return
            }
            this._worker.postMessage({ action: 'update-settings', changed, settings })
        })
    }

    /**
     * Drop a settled commission's entry.
     *
     * Nothing else removes them, so without this the map keeps a resolve/reject closure pair for
     * every commission the service ever sent — one or more per view scroll — for as long as the
     * service lives.
     * @param message - The response that settled the commission.
     */
    protected _releaseCommission (message: WorkerResponse) {
        this._commissions.get(message?.data?.action)?.delete(message.data.rn || 0)
    }

    /**
     * Start relaying settings changes to this service's worker.
     *
     * Subscribes to the application-scoped settings event, which every successful `setFieldValue`
     * dispatches. A worker declares no interest in particular fields: the previous design had it ask
     * for a list, which meant the same field names had to be maintained in the worker and in whatever
     * read them, and a field added to one list and not the other went silently unrelayed.
     */
    protected _watchSettings () {
        if (this._settingsRelayUnsubscribe) {
            return
        }
        this._settingsRelayUnsubscribe = this._eventBus.addScopedEventListener(
            ApplicationEvents.SETTING_CHANGED,
            (event) => {
                this._settingsChanged.push((event as PropertyChangeEvent<SettingsValue>).detail.property)
                this._relaySettings()
            },
            this.id,
            EventScopes.APPLICATION,
        )
    }

    addActionWatcher (action: string, handler: ActionWatcher['handler'], caller?: string) {
        for (const prev of this._actionWatchers) {
            if (prev.handler === handler) {
                if (!prev.actions.includes(action)) {
                    prev.actions.push(action)
                }
                return
            }
        }
        this._actionWatchers.push({
            actions: [action],
            handler: handler,
            caller: caller,
        })
    }

    awaitBufferSetup () {
        return this._isBufferReady()
    }

    async awaitAction (action: string): Promise<unknown> {
        const actionWaiters = this._waiters.get(action)
        if (!actionWaiters) {
            return Promise.resolve(undefined)
        }
        const waiter = new Promise(resolve => {
            actionWaiters.push(resolve)
        })
        return waiter
    }

    async destroy () {
        await this.shutdown()
        this._settingsRelayUnsubscribe?.()
        this._settingsRelayUnsubscribe = null
        this._settingsChanged.length = 0
        // A no-op after a shutdown that ran its teardown, which empties the map. It is the path
        // where the worker refused the shutdown commission that needs this: the teardown above is
        // skipped there, so without it the entries are dropped unsettled and their callers wait
        // for the life of the page.
        this._rejectAllCommissions(`Service '${this._name}' was destroyed`)
        this._waiters.clear()
        this._actionWatchers.length = 0
        this._manager = null
        this._memoryRange = null
        this._port = null
        super.destroy()
    }

    async releaseSignalArrays () {
        // Level 1 of the three-level cache lifecycle. Drops worker-side signal
        // array views and cancels in-flight caching processes but preserves the
        // mutex layout AND the SAB allocation, so a subsequent reactivation
        // can rebind the same buffer cheaply. Independent of {@link unload}
        // (Level 2), which additionally frees from the memory manager.
        const commission = this._commissionWorker('release-signal-arrays')
        await commission.promise
    }

    removeActionWatcher (handler: ActionWatcher['handler']) {
        for (let i=0; i<this._actionWatchers.length; i++) {
            if (this._actionWatchers[i].handler === handler) {
                this._actionWatchers.splice(i, 1)
                return
            }
        }
    }

    removeAllActionWatchers () {
        this._actionWatchers.splice(0)
    }

    removeAllActionWatchersFor (caller: string) {
        for (let i=0; i<this._actionWatchers.length; i++) {
            if (
                this._actionWatchers[i].caller &&
                this._actionWatchers[i].caller === caller
            ) {
                this._actionWatchers.splice(i, 1)
                i--
            }
        }
    }

    async requestMemory (amount: number): Promise<RequestMemoryResponse> {
        if (!this._manager) {
            Log.error(`Too early to request memory, manager is not set yet.`, SCOPE)
            return false
        }
        if (!this._manager.freeMemory) {
            Log.error(`Memory manager has no memory available.`, SCOPE)
            return false
        }
        Log.debug(`Requesting to allocate ${amount*4} bytes of memory.`, SCOPE)
        const prevState = this.memoryConsumption
        this._memoryRange = await this._manager.allocate(amount, this)
        this.dispatchPropertyChangeEvent('memoryConsumption', this.memoryConsumption, prevState)
        // Report success only if the manager actually handed back a buffer range. The previous
        // unconditional `return true` reported success even when `allocate()` returned null
        // (e.g. when `freeBy` couldn't reclaim enough memory from stale services), so the
        // caller proceeded to `setupMutex` and hit "loader doesn't have any allocated memory"
        // instead of failing fast at the allocation step.
        if (!this._memoryRange) {
            Log.error(`Memory manager could not allocate the requested ${amount*4} bytes.`, SCOPE)
            return false
        }
        return true
    }

    /**
     * Reset the network circuit breakers after re-authentication: the main-thread registry, and the
     * worker's own registry via a fire-and-forget message. No reply is expected, and none can be
     * read: the message carries no request number, so nothing correlates it to a commission. Every
     * worker answers the action — `BaseWorker.resetNetwork` clears nothing where the worker fetches
     * nothing — so that an unanswered action stays a real signal rather than routine noise from the
     * workers this does not concern. Called from the app's session-restored notification.
     * @param origin - Restrict to a single origin, or omit to reset every breaker.
     */
    resetNetwork (origin?: string) {
        networkBreakers.reset(origin)
        this._worker?.postMessage({ action: 'reset-network', origin })
    }

    async setBufferRange (range: number[], moves?: BufferRangeMove[]): Promise<boolean> {
        if (!this._manager) {
            Log.error(`Cannot set buffer range, memory manager has not been set up.`, SCOPE)
            return false
        }
        if (!this._memoryRange) {
            Log.error(`Cannot set buffer range, loader doesn't have any allocated memory.`, SCOPE)
            return false
        }
        if (!(await this._isBufferReady())) {
            Log.error(`Could not set buffer range, buffer setup was not successful.`, SCOPE)
            return false
        }
        Log.debug(`Initiating buffer range shift.`, SCOPE)
        this._initWaiters('set-buffer-range')
        let success = false
        try {
            const commission = this._commissionWorker(
                'set-buffer-range',
                new Map<string, unknown>([
                    ['range', range],
                    ['moves', moves ?? []],
                ])
            )
            await commission.promise
            success = true
            const prevRange = [this._memoryRange.start, this._memoryRange.end]
            this._memoryRange.start = range[0]
            this._memoryRange.end = range[1]
            Log.debug(`Buffer range shift successful, new range is ${range.join('-')}.`, SCOPE)
            // Announce the move so dependents outside the memory manager's bookkeeping (e.g. a
            // trend service coupled to this service's buffer region) can reposition their views.
            this.dispatchPropertyChangeEvent('bufferRange', range, prevRange)
        } catch (e) {
            Log.error(`Buffer range shift failed: ${(e as Error)?.message ?? e}.`, SCOPE)
        } finally {
            // Waiters must be notified on every outcome — an unresolved 'set-buffer-range'
            // entry blocks every subsequent `_isBufferReady()` on this service forever.
            this._notifyWaiters('set-buffer-range', success)
        }
        return success
    }

    async setupMutex (
        derivationSlots: BiosignalCacheDerivationSlot[] = [],
    ): Promise<MutexExportProperties|null> {
        if (!this._manager) {
            Log.error(`Cannot initialize buffer, memory manager has not been set up.`, SCOPE)
            return null
        }
        // A rearrange under way may be moving this service's range. The range is read once it is done, and the
        // commission posted without yielding again, so the worker lays its views out where the range is.
        await this._manager.whenSettled()
        if (!this._manager) {
            Log.error(`Cannot initialize buffer, the service was shut down while the manager rearranged.`, SCOPE)
            return null
        }
        if (!this._memoryRange) {
            Log.error(`Cannot initialize buffer, loader doesn't have any allocated memory.`, SCOPE)
            return null
        }
        Log.debug(`Initiating buffers in worker.`, SCOPE)
        this._initWaiters('setup-cache')
        const commission = this._commissionWorker(
            'setup-cache',
            new Map<string, unknown>([
                ['buffer', this._manager.buffer],
                ['range', this._memoryRange],
                ['useMemoryManager', true],
                ['derivationSlots', derivationSlots],
            ])
        )
        const initResult = await commission.promise as MutexExportProperties | null
        if (!initResult) {
            Log.error(`Initializing memory buffer in the worker failed.`, SCOPE)
            return null
        }
        return initResult
    }

    async setupWorker (..._params: unknown[]): Promise<SetupWorkerResponse> {
        Log.debug(`Setting up worker.`, SCOPE)
        this._initWaiters('setup-worker')
        const commission = this._commissionWorker('setup-worker')
        return commission.promise as Promise<SetupWorkerResponse>
    }

    async shutdown (): Promise<void> {
        // Before the runtime guard: a service that cannot reach the runtime still has a live bus
        // subscription, and the worker it relays to is on its way out either way.
        this._settingsRelayUnsubscribe?.()
        this._settingsRelayUnsubscribe = null
        this._settingsChanged.length = 0
        if (!window.__EPICURRENTS__?.RUNTIME) {
            Log.error(`Reference to application runtime was not found.`, SCOPE)
            return Promise.reject()
        }
        const prevState = this.isReady
        window.__EPICURRENTS__.RUNTIME?.SETTINGS.removeAllPropertyUpdateHandlersFor(this._name)
        const response = this._commissionWorker('shutdown')
        if (await response.promise) {
            // Settle whatever is still in flight before dropping it. Clearing the map discards each
            // entry's resolve and reject closures without calling either, so a caller awaiting a
            // reply at this moment waits for the life of the page — the worker is about to be
            // terminated, so no reply is ever coming. Rejecting is what the awaiting code is
            // written to handle, as it is on the superseded-request and worker-error paths.
            this._rejectAllCommissions(`Service '${this._name}' was shut down`)
            this._waiters.clear()
            this._actionWatchers.length = 0
            this._isCacheSetup = false
            this._isWorkerSetup = false
            this._manager = null
            this._memoryRange = null
            this._port = null
            this._worker?.terminate()
            this._worker = null
            this.dispatchPropertyChangeEvent('isReady', this.isReady, prevState)
        }
    }

    async unload (releaseFromManager = true) {
        // Re-entrancy guard: if an unload is already in flight, await the existing promise.
        // The first caller's `releaseFromManager` flag wins — typically the resource's own
        // `releaseBuffers` calls `unload(false)` and then `manager.release(...)` separately,
        // so concurrent calls from elsewhere (e.g. `freeBy`'s `unload(true)`) should not
        // commission a duplicate `release-cache` or trigger a second `manager.release`.
        if (this._unloadingPromise) {
            return this._unloadingPromise
        }
        const work = (async () => {
            const prevState = this.isReady
            const commission = this._commissionWorker('release-cache')
            await commission.promise
            if (this._manager && releaseFromManager) {
                // Await so callers that need the full tear-down to settle (e.g. `freeBy`
                // before `allocate` reads back the surviving services' `bufferRange[1]`)
                // actually see the SAB rearranged before they proceed. Without this await,
                // `allocate` computes `endIndex` from stale ranges and the new allocation
                // overruns the buffer. The release rejection (if any) is logged but not
                // re-thrown — callers shouldn't fail just because cleanup of a previous
                // resource hit a snag.
                try {
                    await this._manager.release(this)
                } catch (e) {
                    Log.warn(`Manager release after unload threw: ${(e as Error)?.message}`, SCOPE)
                }
            }
            this._isCacheSetup = false
            this.dispatchPropertyChangeEvent('isReady', this.isReady, prevState)
        })()
        this._unloadingPromise = work.finally(() => {
            this._unloadingPromise = null
        })
        return this._unloadingPromise
    }
}
