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

export default class ServiceMemoryManager extends GenericService implements MemoryManager {
    private static BUFFER_START_POS = 1
    private static MASTER_LOCK_POS = 0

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
    protected _masterLock: Int32Array
    /** Handlers told of each rearrange's moves, by subscriber; see {@link onRearrange}. */
    protected _rearrangeHandlers = new Map<string, (moves: BufferRangeMove[]) => void>()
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
        this._masterLock = new Int32Array(this._buffer).subarray(
            ServiceMemoryManager.MASTER_LOCK_POS,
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
        // `totalUsed = 4` (the master lock occupies one Int32 = one float, not 4 floats) and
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
        // Find the end of the allocated buffer range from remaining managed services.
        let endIndex = ServiceMemoryManager.BUFFER_START_POS
        for (const managed of this._managed.values()) {
            if (managed.bufferRange[1] > endIndex) {
                endIndex = managed.bufferRange[1]
            }
        }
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
            // the rearrange. Concurrent `release()` calls are serialised via `_pendingRelease`
            // (see {@link release}), so we can safely await this without worrying about
            // racing with the resource's own `releaseBuffers` chain.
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

    onRearrange (handler: (moves: BufferRangeMove[]) => void, subscriber: string) {
        this._rearrangeHandlers.set(subscriber, handler)
    }

    async release (...services: (string | AssetService)[]): Promise<ReleaseAssetResponse> {
        const serviceIds = [] as string[]
        const bufferRanges = [] as number[][]
        for (const service of services) {
            const id = typeof service === 'string' ? service : service.id
            const managed = this._managed.get(id)
            if (!managed) {
                // Already released by a previous concurrent call — no-op, no error.
                continue
            }
            serviceIds.push(id)
            bufferRanges.push(managed.bufferRange)
        }
        for (const id of serviceIds) {
            this._managed.delete(id)
        }
        if (bufferRanges.length) {
            await this.removeFromBuffer(false, ...bufferRanges)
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
                for (const managed of this._managed.values()) {
                    if (
                        (range[0] >= managed.bufferRange[0] && range[0] < managed.bufferRange[1]) ||
                        (range[1] > managed.bufferRange[0] && range[1] <= managed.bufferRange[1]) ||
                        (range[0] < managed.bufferRange[0] && range[1] > managed.bufferRange[1])
                    ) {
                        await managed.service.unload()
                        // Correct the range to reflect the removed loader.
                        if (managed.bufferRange[0] < range[0]) {
                            range[0] = managed.bufferRange[0]
                        }
                        if (managed.bufferRange[1] > range[1]) {
                            range[1] = managed.bufferRange[1]
                        }
                        this._managed.delete(managed.service.id)
                    }
                }
            }
        }
        // Commission worker to fill possible empty spaces by shifting following ranges down.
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
        if (!ranges.length || !rearrange.length) {
            // Both arrays must have at least one element for the buffer to need rearranging.
            return
        }
        // TODO: Lock buffers in each service before rearranging.
        await Promise.all(this._managed.values().map(async managed => {
            managed // TODO: Lock buffer.
        }))
        const commission = this._commissionWorker(
            'release-and-rearrange',
            new Map<string, unknown>([
                ['rearrange', rearrange],
                ['release', ranges.map(range => [range[0], range[1]])],
            ])
        )
        const result = await commission.promise as { rearrange: { id: string, range: number[] }[] }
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
        if (moves.length) {
            for (const rearranged of result.rearrange) {
                const managed = this._managed.get(rearranged.id)
                if (!managed) {
                    Log.error(
                        `Could not find the managed for a loader returned by worker release-and-rearrange.`,
                        SCOPE)
                    continue
                }
                // Reposition the worker-side views first and update manager bookkeeping only on
                // acknowledgement. A failed reposition is a hard error: the worker's views still
                // point at pre-rearrange positions, so any further use of the service would read
                // another service's region and the next allocation could overlap live data. The
                // service is unloaded and dropped from management so the bookkeeping stays
                // consistent with reality; its resource sees `isReady` flip and can re-run setup.
                const ok = await managed.service.setBufferRange(rearranged.range, moves)
                    .catch((e: unknown) => {
                        Log.error(
                            `setBufferRange threw for service ${rearranged.id.slice(0, 8)}: ` +
                            `${(e as Error)?.message ?? e}.`,
                            SCOPE
                        )
                        return false
                    })
                if (ok) {
                    managed.bufferRange = rearranged.range
                } else {
                    Log.error(
                        `Service ${rearranged.id.slice(0, 8)} failed to reposition its buffer views after a ` +
                        `rearrange and will be unloaded to keep manager bookkeeping consistent.`,
                        SCOPE
                    )
                    this._managed.delete(rearranged.id)
                    await managed.service.unload(false).catch((e: unknown) => {
                        Log.error(
                            `Unloading service ${rearranged.id.slice(0, 8)} after a failed reposition threw: ` +
                            `${(e as Error)?.message ?? e}.`,
                            SCOPE
                        )
                    })
                }
            }
        }
        // What reads a managed region without holding an allocation is out of the loop above: a montage
        // computing from its recording's signals, or the export properties a montage is set up from
        // later. Unfollowed, it keeps reading where the region was, which the rearrange has freed.
        if (moves.length) {
            for (const [subscriber, handler] of this._rearrangeHandlers) {
                try {
                    handler(moves)
                } catch (e) {
                    Log.error(
                        `Rearrange handler of ${subscriber.slice(0, 8)} threw: ${(e as Error)?.message ?? e}.`,
                        SCOPE
                    )
                }
            }
        }
        // TODO: Unlock buffers in each service.
        await Promise.all(this._managed.values().map(async managed => {
            managed // TODO: Unlock buffer.
        }))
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

}
