/**
 * Loader memory manager.
 * @package    epicurrents/core
 * @copyright  2022 Sampsa Lohi
 * @license    Apache-2.0
 */

import GenericService from './GenericService'
import InlineMemoryManagerWorker from '../../workers/memory-manager.worker.entry.ts?worker&inline'
import {
    type AllocateMemoryResponse,
    type AssetService,
    type FreeMemoryResponse,
    type ManagedService,
    type MemoryManager,
    type ReleaseAssetResponse,
    type WorkerResponse,
} from '#types/service'
import { type BufferRangeMove } from 'asymmetric-io-mutex'
import { Log } from 'scoped-event-log'

const SCOPE = 'ServiceMemoryManager'

/**
 * Resolve with what `promise` resolves with, or with `fallback` if it has not settled in `timeout` milliseconds.
 */
const settleWithin = <T>(promise: Promise<T>, timeout: number, fallback: T) => {
    return new Promise<T>(resolve => {
        const timer = setTimeout(() => resolve(fallback), timeout)
        promise.then(resolve, () => resolve(fallback)).finally(() => clearTimeout(timer))
    })
}

export default class ServiceMemoryManager extends GenericService implements MemoryManager {
    private static BUFFER_START_POS = 1
    /** Longest the worker waits for the locks on the regions it is about to move to be released, in milliseconds. */
    private static DRAIN_TIMEOUT = 3000
    private static SEQLOCK_POS = 0
    /** Longest a rearrange waits for the views into the moved regions to be repositioned, in milliseconds. */
    private static REPOSITION_TIMEOUT = 10000
    /** Longest a rearrange waits for a buffer setup under way in a managed service, in milliseconds. */
    private static SETUP_TIMEOUT = 5000

    /**
     * The total memory buffer available to this application.
     */
    protected _buffer: SharedArrayBuffer
    protected _isAvailable = false
    /**
     * The loaders managed by this memory managed.
     * The only reference to these manageds can only be through this
     * list, so they can be freed to GC by dereferencing.
     */
    protected _managed = new Map<string, ManagedService>()
    protected _seqlock: Int32Array
    /** Resolves when the rearranges asked for so far have run; each new one is chained onto it. */
    protected _rearrangeQueue = Promise.resolve()
    /** Number of rearranges running or waiting to run. */
    protected _rearrangesPending = 0
    /** Handlers told of each rearrange's moves, by subscriber; see {@link onRearrange}. */
    protected _rearrangeHandlers = new Map<string, (moves: BufferRangeMove[]) => void | Promise<unknown>>()
    protected _requestNum = 0

    /**
     * Create an instance of ServiceMemoryManager with the given buffer size.
     * @param bufferSize - The total size of the buffer in bytes; from this on, sizes are always in 32-bit units.
     */
    constructor (bufferSize: number) {
        if (!window.__EPICURRENTS__?.RUNTIME) {
            Log.error(`Reference to main runtime was not found.`, SCOPE)
        }
        const overrideWorker = window.__EPICURRENTS__.RUNTIME?.WORKERS.get('memory-manager')
        const worker = overrideWorker ? overrideWorker() : new InlineMemoryManagerWorker()
        super(SCOPE, worker)
        try {
            //  This will fail if the browser doesn't have enough memory available to it.
            this._buffer = new SharedArrayBuffer(bufferSize + 4)
            this._isAvailable = true
        } catch (e) {
            Log.error(`Failed to allocate a shared array buffer for memory management.`, SCOPE, e as Error)
            this._buffer = new SharedArrayBuffer(4)
        }
        this._seqlock = new Int32Array(this._buffer).subarray(
            ServiceMemoryManager.SEQLOCK_POS,
            ServiceMemoryManager.BUFFER_START_POS
        )
        worker.addEventListener('message', this.handleMessage.bind(this))
        // Free memory will be 0 if buffer allocation fails.
        if (this.freeMemory) {
            worker.postMessage({
                action: 'set-buffer',
                buffer: this._buffer,
            })
        }
    }

    get buffer () {
        return this._buffer
    }

    get bufferSize () {
        return this._buffer.byteLength/4
    }

    get freeMemory () {
        return this.bufferSize - this.memoryUsed
    }

    get isAvailable () {
        return this._isAvailable
    }

    get memoryUsed () {
        // All quantities here are in 32-bit float units (one slot = 4 bytes), matching
        // `bufferSize` and `service.memoryConsumption`. The previous implementation started
        // `totalUsed = 4` (the buffer seqlock occupies one Int32 = one float, not 4 floats) and
        // then divided the total by 4 at the end, which under-reported memory usage by ~4×
        // and caused `freeBy` to be skipped in `allocate()` even when the buffer was full.
        // The visible symptom: opening a third recording silently appends past the end of the
        // SAB and `setDataArrays` fails with "remaining buffer cannot accommodate the data".
        let totalUsed = 1 // For the lock buffer (one Int32 slot at SAB position 0).
        for (const managed of this._managed.values()) {
            totalUsed += managed.service.memoryConsumption
        }
        return totalUsed
    }

    get services () {
        const services = [] as AssetService[]
        for (const l of this._managed.values()) {
            services.push(l.service)
        }
        return services
    }

    /**
     * The index after the last managed region, which is where the next allocation starts.
     */
    protected _allocatedEnd () {
        let endIndex = ServiceMemoryManager.BUFFER_START_POS
        for (const managed of this._managed.values()) {
            if (managed.bufferRange[1] > endIndex) {
                endIndex = managed.bufferRange[1]
            }
        }
        return endIndex
    }

    /**
     * The unallocated ranges below the last managed region, in ascending order. A released region leaves one
     * until a rearrange closes it.
     */
    protected _gaps () {
        const gaps = [] as number[][]
        const ranges = [...this._managed.values()].map(m => m.bufferRange).sort((a, b) => a[0] - b[0])
        let position = ServiceMemoryManager.BUFFER_START_POS
        for (const range of ranges) {
            if (range[0] > position) {
                gaps.push([position, range[0]])
            }
            position = Math.max(position, range[1])
        }
        return gaps
    }

    /**
     * Run a rearrange after the ones already asked for. One at a time, because each is computed from the ranges
     * the one before it left, and the buffer seqlock has one holder.
     * @returns Promise that resolves when the rearrange has run, whether or not it closed the gaps.
     */
    protected _queueRearrange () {
        this._rearrangesPending++
        const run = this._rearrangeQueue.then(() => this._rearrange()).catch((e: unknown) => {
            Log.error(`Rearranging the buffer threw: ${(e as Error)?.message ?? e}.`, SCOPE)
        }).finally(() => {
            this._rearrangesPending--
        })
        this._rearrangeQueue = run
        return run
    }

    /**
     * Close the gaps between the managed regions by shifting every region above one down, and reposition
     * everything that holds views into a moved region.
     *
     * The gaps are read from the managed regions when the rearrange runs, not handed in by the release that
     * caused them: a range noted at release time is stale once an earlier rearrange has moved the regions around
     * it. A rearrange that cannot run leaves the gaps for the next one for the same reason.
     *
     * The order is what keeps a reader or writer from meeting a half-moved buffer:
     * 1. Buffer setups under way in the managed services are waited for; one started later waits for this
     *    (see {@link whenSettled}).
     * 2. The worker takes the buffer seqlock, waits for the locks held on the regions it will move, and copies.
     *    From the buffer seqlock on, no mutex in the buffer takes a lock.
     * 3. The managed services and the subscribers of {@link onRearrange} reposition their views.
     * 4. The buffer seqlock is released, at a value it did not have before, so a reader that worked on its views
     *    without a lock meanwhile discards what it read.
     */
    protected async _rearrange () {
        if (!this._gaps().length) {
            return
        }
        const setups = Promise.all([...this._managed.values()].map(m => m.service.awaitBufferSetup()))
        if (!(await settleWithin(setups.then(() => true), ServiceMemoryManager.SETUP_TIMEOUT, false))) {
            Log.warn(`A buffer setup did not finish in time; the released memory stays where it is for now.`, SCOPE)
            return
        }
        // Rebuild every range as a fresh primitive array. A managed service may be held by a
        // host that wraps it in a reactive proxy (e.g. Vue's reactivity on the runtime tree),
        // which makes its `bufferRange` a proxy too. Structured clone rejects proxies, so the
        // values that cross to the worker must be plain — copying index-by-index strips any
        // wrapper without this layer needing to know which host produced it.
        const rearrange = [] as { id: string, range: number[] }[]
        for (const managed of this._managed.values()) {
            rearrange.push({
                id: managed.service.id,
                range: [managed.bufferRange[0], managed.bufferRange[1]],
            })
        }
        const gaps = this._gaps()
        if (!gaps.length || !rearrange.length) {
            // Both arrays must have at least one element for the buffer to need rearranging.
            return
        }
        let result: { rearrange: { id: string, range: number[] }[] }
        try {
            result = await this._commissionWorker(
                'release-and-rearrange',
                new Map<string, unknown>([
                    ['rearrange', rearrange],
                    ['release', gaps],
                    ['timeout', ServiceMemoryManager.DRAIN_TIMEOUT],
                ])
            ).promise as typeof result
        } catch (e) {
            // Nothing moved and the worker has released the buffer seqlock.
            Log.warn(
                `The buffer was not rearranged, the released memory stays where it is for now: ` +
                `${(e as Error)?.message ?? e}.`,
                SCOPE
            )
            return
        }
        const failed = [] as ManagedService[]
        try {
            // Compute the region moves the worker performed (old range → new range) before touching
            // any bookkeeping, so every surviving service receives the complete move list — a service
            // whose own range did not move may still hold input views coupled to a region that did.
            const moves = [] as BufferRangeMove[]
            for (const rearranged of result.rearrange) {
                const managed = this._managed.get(rearranged.id)
                if (!managed) {
                    continue
                }
                const delta = rearranged.range[0] - managed.bufferRange[0]
                if (delta) {
                    moves.push({
                        start: managed.bufferRange[0],
                        end: managed.bufferRange[1],
                        delta: delta,
                    })
                }
            }
            if (!moves.length) {
                return
            }
            const repositions = [] as Promise<unknown>[]
            for (const rearranged of result.rearrange) {
                const managed = this._managed.get(rearranged.id)
                if (!managed) {
                    Log.error(
                        `Could not find the managed for a loader returned by worker release-and-rearrange.`,
                        SCOPE)
                    continue
                }
                // The worker-side views are repositioned first and the bookkeeping updated only on
                // acknowledgement. A failed reposition is a hard error: the worker's views still
                // point at pre-rearrange positions, so any further use of the service would read
                // another service's region and the next allocation could overlap live data. The
                // service is unloaded and dropped from management so the bookkeeping stays
                // consistent with reality; its resource sees `isReady` flip and can re-run setup.
                const reposition = managed.service.setBufferRange(rearranged.range, moves).catch((e: unknown) => {
                    Log.error(
                        `setBufferRange threw for service ${rearranged.id.slice(0, 8)}: ` +
                        `${(e as Error)?.message ?? e}.`,
                        SCOPE
                    )
                    return false
                })
                repositions.push(
                    settleWithin(reposition, ServiceMemoryManager.REPOSITION_TIMEOUT, false).then(ok => {
                        if (ok) {
                            managed.bufferRange = rearranged.range
                            return
                        }
                        Log.error(
                            `Service ${rearranged.id.slice(0, 8)} failed to reposition its buffer views after a ` +
                            `rearrange and will be unloaded to keep manager bookkeeping consistent.`,
                            SCOPE
                        )
                        this._managed.delete(rearranged.id)
                        failed.push(managed)
                    })
                )
            }
            // What reads a managed region without holding an allocation is not among the managed: a montage
            // computing from its recording's signals, or the export properties a montage is set up from later.
            // Unfollowed, it keeps reading where the region was, which the rearrange has freed.
            for (const [subscriber, handler] of this._rearrangeHandlers) {
                const followed = Promise.resolve().then(() => handler(moves)).then(() => true, (e: unknown) => {
                    Log.error(
                        `Rearrange handler of ${subscriber.slice(0, 8)} threw: ${(e as Error)?.message ?? e}.`,
                        SCOPE
                    )
                    return true
                })
                repositions.push(
                    settleWithin(followed, ServiceMemoryManager.REPOSITION_TIMEOUT, false).then(done => {
                        if (!done) {
                            Log.error(
                                `Rearrange handler of ${subscriber.slice(0, 8)} did not finish in time and may ` +
                                `read from where its region was.`,
                                SCOPE
                            )
                        }
                    })
                )
            }
            await Promise.all(repositions)
        } finally {
            this._releaseSeqlock()
        }
        // Outside the buffer seqlock: an unload answers when the worker gets to it, and nothing else should wait.
        for (const managed of failed) {
            const id = managed.service.id
            const unloaded = managed.service.unload(false).then(() => true, (e: unknown) => {
                Log.error(
                    `Unloading service ${id.slice(0, 8)} after a failed reposition threw: ` +
                    `${(e as Error)?.message ?? e}.`,
                    SCOPE
                )
                return true
            })
            if (!(await settleWithin(unloaded, ServiceMemoryManager.REPOSITION_TIMEOUT, false))) {
                Log.error(`Service ${id.slice(0, 8)} did not unload after a failed reposition.`, SCOPE)
            }
        }
        if (failed.length) {
            // The regions of the dropped services are gaps now.
            void this._queueRearrange()
        }
    }

    /**
     * Release the buffer seqlock the worker left held after a rearrange, and wake everything waiting on it.
     */
    protected _releaseSeqlock () {
        if ((Atomics.load(this._seqlock, 0) & 1) !== 1) {
            Log.warn(`The buffer seqlock was not held at the end of a rearrange.`, SCOPE)
            return
        }
        Atomics.add(this._seqlock, 0, 1)
        Atomics.notify(this._seqlock, 0)
    }

    async allocate (amount: number, service: AssetService): Promise<AllocateMemoryResponse> {
        if (!window.__EPICURRENTS__?.RUNTIME) {
            Log.error(`Reference to main runtime was not found.`, SCOPE)
            return null
        }
        if (!this.freeMemory) {
            // Buffer allocation has failed or there is simply no memory available.
            Log.error(`Tried to allocate memory when no memory is available.`, SCOPE)
            return null
        }
        // Validated before rounding. Rounding first turned zero into four, so the documented
        // "use the entire buffer" case below could never be reached; and since -4 % 4 is -0, it
        // turned a request for a negative amount into zero, which then slipped past the guard and
        // allocated the whole buffer.
        if (amount < 0) {
            Log.error(`Cannot allocate a buffer array with negative length.`, SCOPE)
            return null
        }
        const maxCacheSize = window.__EPICURRENTS__.RUNTIME?.SETTINGS.app.maxLoadCacheSize
        // Zero means use the entire buffer.
        if (amount === 0) {
            amount = maxCacheSize - maxCacheSize%4
        } else if (amount%4) {
            // Correct amount to a 32-bit array size.
            amount = amount + (4 - amount%4)
        }
        // Don't exceed maximum allowed buffer size.
        if (amount > maxCacheSize) {
            Log.error(`Tried to allocate an array that exceeds maximum allowed buffer size.`, SCOPE)
            return null
        }
        // Do not assign memory twice for the same service.
        for (const existing of this._managed) {
            if (existing[1].service.id === service.id) {
                Log.error(`The service passed to assign is already managed.`, SCOPE)
                return null
            }
        }
        // Check if we have memory to spare and try to free some if needed.
        const delta = Math.max(0, amount - this.freeMemory)
        if (delta && !(await this.freeBy(delta))) {
            Log.warn(`Could not free the required amount of memory to assign to a new service.`, SCOPE)
            return null
        }
        // A rearrange under way is moving the ranges the end of the allocated buffer is read from.
        await this.whenSettled()
        let endIndex = this._allocatedEnd()
        if (endIndex + amount > this.bufferSize && this._gaps().length) {
            // A rearrange that could not run left a gap behind, and the free memory is not all at the end.
            await this._queueRearrange()
            await this.whenSettled()
            endIndex = this._allocatedEnd()
        }
        if (endIndex + amount > this.bufferSize) {
            Log.warn(`The buffer has no room for ${amount} elements after index ${endIndex}.`, SCOPE)
            return null
        }
        if (this._managed.has(service.id)) {
            Log.error(`The service passed to assign is already managed.`, SCOPE)
            return null
        }
        // The first element of a region is the lock cell of its mutex, which a rearrange waits on. It holds
        // whatever the previous tenant left there until the mutex is initialized.
        Atomics.store(new Int32Array(this._buffer), endIndex, 0)
        this._managed.set(service.id, {
            bufferRange: [endIndex, endIndex + amount],
            lastUsed: Date.now(),
            dependencies: [],
            service: service,
        })
        return { start: endIndex, end: endIndex + amount }
    }

    async freeBy (amount: number, ignore: string[] = []): Promise<FreeMemoryResponse> {
        if (!this._managed.size) {
            return false
        }
        // Sort the services oldest-first so the least recently used service is dropped first
        // (`a.lastUsed - b.lastUsed` is ascending — index 0 is the oldest). Iterate front-to-back
        // and drop until we've freed enough or run out of eligible services.
        const sorted = [...this._managed.values()]
        sorted.sort((a, b) => a.lastUsed - b.lastUsed)
        let totalFreed = 0
        for (const nextToDrop of sorted) {
            // `ignore` is a list of service ids that must NOT be evicted (typically a service
            // that is currently in use). Use `includes` for a clean boolean check — the
            // previous `ignore.indexOf(id)` accidentally treated index 0 (`0`, falsy) as
            // "not in list".
            if (ignore.includes(nextToDrop.service.id)) {
                continue
            }
            // `service.unload()` with its default `releaseFromManager = true` already calls
            // `manager.release(this)` which removes the service from `_managed` and commissions
            // the rearrange. Rearranges run one at a time (see {@link _queueRearrange}), so we can
            // safely await this without worrying about racing with the resource's own
            // `releaseBuffers` chain.
            const rangeSize = nextToDrop.bufferRange[1] - nextToDrop.bufferRange[0]
            await nextToDrop.service.unload()
            totalFreed += rangeSize
            if (totalFreed >= amount) {
                break
            }
        }
        return totalFreed >= amount
    }

    getService (id: string) {
        return (this._managed.get(id)?.service || null)
    }

    async handleMessage (message: WorkerResponse) {
        const data = message?.data
        if (!data) {
            return false
        }
        if (data.action === 'set-buffer') {
            return true
        }
        const commission = this._getCommissionForMessage(message)
        if (!commission) {
            return false
        }
        if (data.action === 'release-and-rearrange') {
            if (data.success) {
                commission.resolve(data.result)
            } else {
                commission.reject(data.error)
            }
            return true
        }
        if (await super._handleWorkerCommission(message)) {
            return true
        }
        Log.warn(`Message with action ${data.action} was not handled.`, SCOPE)
        return false
    }

    onRearrange (handler: (moves: BufferRangeMove[]) => void | Promise<unknown>, subscriber: string) {
        this._rearrangeHandlers.set(subscriber, handler)
    }

    async release (...services: (string | AssetService)[]): Promise<ReleaseAssetResponse> {
        let released = false
        for (const service of services) {
            const id = typeof service === 'string' ? service : service.id
            // A service already released by an earlier call is a no-op, not an error.
            if (this._managed.delete(id)) {
                released = true
            }
        }
        if (released) {
            await this._queueRearrange()
        }
        return true
    }

    async removeFromBuffer (unloadServices: boolean, ...ranges: number[][]) {
        // Check for and remove possible empty or invalid ranges.
        for (let i=0; i<ranges.length; i++) {
            if (ranges[i][0] === ranges[i][1] || ranges[i][0] > ranges[i][1]) {
                ranges.splice(i, 1)
                i--
            }
        }
        if (unloadServices) {
            // Find and remove any current services that use one of the ranges.
            for (const range of ranges) {
                for (const managed of [...this._managed.values()]) {
                    if (
                        (range[0] >= managed.bufferRange[0] && range[0] < managed.bufferRange[1]) ||
                        (range[1] > managed.bufferRange[0] && range[1] <= managed.bufferRange[1]) ||
                        (range[0] < managed.bufferRange[0] && range[1] > managed.bufferRange[1])
                    ) {
                        this._managed.delete(managed.service.id)
                        await managed.service.unload(false)
                    }
                }
            }
        }
        await this._queueRearrange()
    }

    removeRearrangeHandler (subscriber: string) {
        this._rearrangeHandlers.delete(subscriber)
    }

    async shutdown () {
        // The services have to let go of the buffer before the manager does: each one holds mutex
        // views cut from it, and a service outliving the buffer would be reading memory with no
        // owner. Unloading is therefore awaited rather than fired off.
        //
        // `unload(false)` is the right half of the pair — the `true` variant calls back into
        // `release` here, which commissions a rearrange of a buffer that is about to be dropped.
        // Clearing `_managed` first is what makes that skip cheaply if anything does reach it.
        const services = [...this._managed.values()]
        this._managed.clear()
        this._rearrangeHandlers.clear()
        await Promise.all(services.map(async managed => {
            // One service failing to unload must not leave the worker running, so each failure is
            // reported and the teardown carries on.
            await managed.service.unload(false).catch((e: unknown) => {
                Log.error(
                    `Unloading service ${managed.service.id.slice(0, 8)} during manager shutdown threw: ` +
                    `${(e as Error)?.message ?? e}.`,
                    SCOPE
                )
            })
        }))
        await super.shutdown()
    }

    updateLastUsed (loader: ManagedService) {
        const timestamp = Date.now()
        loader.lastUsed = timestamp
        for (const linked of loader.dependencies) {
            // Give the dependency a slightly higher priority, so this is always released before its dependency.
            // It's easier to reload this data straight from the dependency than first reloading the dependency.
            linked.lastUsed = timestamp + 1
        }
    }

    async whenSettled () {
        while (this._rearrangesPending) {
            await this._rearrangeQueue
        }
    }

}
