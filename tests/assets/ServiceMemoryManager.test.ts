/**
 * Tests for the memory manager's teardown and for how a rearrange of its buffer reaches what reads from it.
 *
 * The manager's shared buffer is the one every registered service's mutex views are cut from, so
 * shutting the manager down is an ordering problem before it is anything else: the services have to
 * let go of the buffer, and be awaited doing so, before the worker that holds it is told to drop it.
 * These tests pin that order, the failure tolerance that keeps one stuck service from leaving the
 * worker running, and the termination that closes the leak.
 *
 * A rearrange moves managed regions down over a released one. The managed services are repositioned by the manager,
 * and what reads a managed region without an allocation of its own is told of the moves. The buffer seqlock is
 * held from before the first byte moves until all of them have repositioned, and rearranges run one at a time,
 * each from the ranges the one before it left.
 *
 * @package    epicurrents/core
 * @copyright  2026 Sampsa Lohi
 * @license    Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AssetService, ManagedService } from '#types/service'
import ServiceMemoryManager from '#assets/service/ServiceMemoryManager'
import { MemoryManagerWorker } from '../../src/workers/memory-manager.worker'

vi.mock('scoped-event-log', () => ({
    Log: {
        debug: vi.fn(), error: vi.fn(), info: vi.fn(), warn: vi.fn(), registerWorker: vi.fn(),
    },
}))

/** Everything that happened, in order: each service unload and each commission the worker got. */
let order: string[] = []
let originalWindow: Window & typeof globalThis

/** A worker stand-in that answers every commission with success on a later tick. */
const buildWorker = () => {
    let onMessage: ((event: { data: Record<string, unknown> }) => void) | null = null
    return {
        terminate: vi.fn(),
        addEventListener: (_type: string, listener: (event: { data: Record<string, unknown> }) => void) => {
            onMessage = listener
        },
        postMessage: (msg: Record<string, unknown>) => {
            order.push(`commission:${msg.action as string}`)
            queueMicrotask(() => onMessage?.({ data: { ...msg, success: true } }))
        },
    }
}

/** A managed entry whose service records its unload and resolves when `gate` does. */
const buildManaged = (id: string, gate?: Promise<void>): ManagedService => ({
    bufferRange: [1, 11],
    dependencies: [],
    lastUsed: 0,
    service: {
        id,
        unload: vi.fn(async (releaseFromManager?: boolean) => {
            order.push(`unload:${id}:${String(releaseFromManager)}`)
            await gate
        }),
    } as unknown as AssetService,
})

/** The worker reaches the manager through the registered override on the window stub. */
const buildManager = () => new ServiceMemoryManager(1024)

/** Put a runtime stub on the window that hands the manager `worker`. */
const stubWindow = (worker: unknown) => {
    originalWindow = global.window
    Object.defineProperty(global, 'window', {
        value: {
            __EPICURRENTS__: {
                APP: null,
                EVENT_BUS: {
                    addScopedEventListener: vi.fn(() => () => {}),
                    dispatchScopedEvent: vi.fn(),
                },
                RUNTIME: {
                    SETTINGS: { removeAllPropertyUpdateHandlersFor: vi.fn() },
                    // The manager prefers a registered override over its own inline worker,
                    // which is the seam that keeps a real thread out of the test.
                    WORKERS: new Map([['memory-manager', () => worker]]),
                },
            },
        } as unknown as Window & typeof globalThis,
        writable: true,
    })
}

describe('ServiceMemoryManager shutdown', () => {
    let worker: ReturnType<typeof buildWorker>
    beforeEach(() => {
        order = []
        worker = buildWorker()
        stubWindow(worker)
    })
    afterEach(() => {
        global.window = originalWindow
    })

    it('unloads every managed service before commissioning the worker', async () => {
        const manager = buildManager()
        const managed = (manager as unknown as { _managed: Map<string, ManagedService> })._managed
        managed.set('a', buildManaged('a'))
        managed.set('b', buildManaged('b'))
        await manager.shutdown()
        // Both unloads precede the shutdown commission: a service still holding views into the
        // buffer when the worker drops it would be reading memory with no owner.
        expect(order.indexOf('unload:a:false')).toBeLessThan(order.indexOf('commission:shutdown'))
        expect(order.indexOf('unload:b:false')).toBeLessThan(order.indexOf('commission:shutdown'))
    })
    it('unloads without releasing from the manager', async () => {
        // `unload(true)` calls back into `release` here, which commissions a rearrange of a buffer
        // that is about to be dropped.
        const manager = buildManager()
        const entry = buildManaged('a')
        ;(manager as unknown as { _managed: Map<string, ManagedService> })._managed.set('a', entry)
        await manager.shutdown()
        expect(entry.service.unload).toHaveBeenCalledWith(false)
        expect(order).not.toContain('commission:release-and-rearrange')
    })
    it('waits for a slow unload before commissioning the worker', async () => {
        let release = () => {}
        const gate = new Promise<void>(resolve => {
            release = resolve
        })
        const manager = buildManager()
        ;(manager as unknown as { _managed: Map<string, ManagedService> })._managed
            .set('slow', buildManaged('slow', gate))
        const shutdown = manager.shutdown()
        await Promise.resolve()
        await Promise.resolve()
        // The unload has started and has not finished, so the worker must not have been told yet.
        expect(order).toContain('unload:slow:false')
        expect(order).not.toContain('commission:shutdown')
        release()
        await shutdown
        expect(order).toContain('commission:shutdown')
    })
    it('carries on when a service fails to unload', async () => {
        const manager = buildManager()
        const managed = (manager as unknown as { _managed: Map<string, ManagedService> })._managed
        const broken = buildManaged('broken')
        broken.service.unload = vi.fn(async () => {
            order.push('unload:broken')
            throw new Error('stuck')
        })
        managed.set('broken', broken)
        managed.set('fine', buildManaged('fine'))
        await manager.shutdown()
        // One stuck service must not be able to leave the worker thread running.
        expect(order).toContain('unload:fine:false')
        expect(order).toContain('commission:shutdown')
        expect(worker.terminate).toHaveBeenCalled()
    })
    it('terminates the worker and empties the managed set', async () => {
        const manager = buildManager()
        ;(manager as unknown as { _managed: Map<string, ManagedService> })._managed.set('a', buildManaged('a'))
        await manager.shutdown()
        expect(worker.terminate).toHaveBeenCalledTimes(1)
        expect((manager as unknown as { _managed: Map<string, ManagedService> })._managed.size).toBe(0)
        expect(manager.services).toStrictEqual([])
    })
    it('is a cheap no-op when called a second time', async () => {
        const manager = buildManager()
        await manager.shutdown()
        order = []
        await manager.shutdown()
        // The worker reference is gone, so the commission resolves falsy without a post.
        expect(order).not.toContain('commission:shutdown')
        expect(worker.terminate).toHaveBeenCalledTimes(1)
    })
})

describe('ServiceMemoryManager rearrange', () => {
    /** The ranges the worker reports after a rearrange, by service id. */
    let rearranged: { id: string, range: number[] }[] = []

    /** A worker that answers a rearrange with `rearranged`. */
    const buildRearrangingWorker = () => {
        let onMessage: ((event: { data: Record<string, unknown> }) => void) | null = null
        return {
            terminate: vi.fn(),
            addEventListener: (_type: string, listener: (event: { data: Record<string, unknown> }) => void) => {
                onMessage = listener
            },
            postMessage: (msg: Record<string, unknown>) => {
                order.push(`commission:${msg.action as string}`)
                const reply = { ...msg, success: true, result: { rearrange: rearranged } }
                queueMicrotask(() => onMessage?.({ data: reply }))
            },
        }
    }

    /** A managed entry over `range` whose service records its reposition. */
    const buildMovable = (id: string, range: number[]): ManagedService => ({
        bufferRange: range,
        dependencies: [],
        lastUsed: 0,
        service: {
            id,
            awaitBufferSetup: vi.fn(async () => true),
            setBufferRange: vi.fn(async () => {
                order.push(`reposition:${id}`)
                return true
            }),
            unload: vi.fn(),
        } as unknown as AssetService,
    })

    beforeEach(() => {
        order = []
        rearranged = []
        stubWindow(buildRearrangingWorker())
    })
    afterEach(() => {
        global.window = originalWindow
    })

    it('tells its subscribers of the moves once the managed services are repositioned', async () => {
        const manager = buildManager()
        const managed = (manager as unknown as { _managed: Map<string, ManagedService> })._managed
        managed.set('b', buildMovable('b', [400, 900]))
        rearranged = [{ id: 'b', range: [1, 501] }]
        const told: unknown[] = []
        manager.onRearrange(moves => {
            order.push('subscriber')
            told.push(moves)
        }, 'montage')
        await manager.removeFromBuffer(false, [1, 400])
        expect(told).toEqual([[{ start: 400, end: 900, delta: -399 }]])
        expect(order.indexOf('reposition:b')).toBeLessThan(order.indexOf('subscriber'))
    })

    it('tells every subscriber when one of them throws', async () => {
        const manager = buildManager()
        ;(manager as unknown as { _managed: Map<string, ManagedService> })._managed
            .set('b', buildMovable('b', [400, 900]))
        rearranged = [{ id: 'b', range: [1, 501] }]
        const second = vi.fn()
        manager.onRearrange(() => {
            throw new Error('broken')
        }, 'first')
        manager.onRearrange(second, 'second')
        await manager.removeFromBuffer(false, [1, 400])
        expect(second).toHaveBeenCalledTimes(1)
    })

    it('tells nobody when nothing moved', async () => {
        const manager = buildManager()
        ;(manager as unknown as { _managed: Map<string, ManagedService> })._managed
            .set('a', buildMovable('a', [1, 400]))
        rearranged = [{ id: 'a', range: [1, 400] }]
        const handler = vi.fn()
        manager.onRearrange(handler, 'montage')
        await manager.removeFromBuffer(false, [400, 900])
        expect(handler).not.toHaveBeenCalled()
    })

    it('tells no subscriber that has been removed', async () => {
        const manager = buildManager()
        ;(manager as unknown as { _managed: Map<string, ManagedService> })._managed
            .set('b', buildMovable('b', [400, 900]))
        rearranged = [{ id: 'b', range: [1, 501] }]
        const handler = vi.fn()
        manager.onRearrange(handler, 'montage')
        manager.removeRearrangeHandler('montage')
        await manager.removeFromBuffer(false, [1, 400])
        expect(handler).not.toHaveBeenCalled()
    })
})

describe('ServiceMemoryManager rearrange and the buffer seqlock', () => {
    type Internals = {
        _managed: Map<string, ManagedService>
        _seqlock: Int32Array
    }
    /** Every rearrange the worker was commissioned with. */
    let commissions: { release: number[][], rearrange: { id: string, range: number[] }[] }[] = []
    /** Resolved to let the worker answer; null for a worker that answers at once. */
    let workerGate: Promise<void> | null = null
    let drainTimeout: number

    /**
     * A worker stand-in that rearranges the manager's buffer with the real worker's method, on the main thread, so
     * the buffer seqlock and the bytes end up as the real one leaves them.
     */
    const buildRealWorker = () => {
        const real = new MemoryManagerWorker()
        let onMessage: ((event: { data: Record<string, unknown> }) => void) | null = null
        return {
            terminate: vi.fn(),
            addEventListener: (_type: string, listener: (event: { data: Record<string, unknown> }) => void) => {
                onMessage = listener
            },
            postMessage: (msg: Record<string, unknown>) => {
                if (msg.action === 'set-buffer') {
                    ;(real as any)._buffer = msg.buffer
                    ;(real as any)._view = new Int32Array(msg.buffer as SharedArrayBuffer)
                    return
                }
                if (msg.action !== 'release-and-rearrange') {
                    queueMicrotask(() => onMessage?.({ data: { ...msg, success: true } }))
                    return
                }
                const release = structuredClone(msg.release) as number[][]
                const rearrange = structuredClone(msg.rearrange) as { id: string, range: number[] }[]
                commissions.push({ release: structuredClone(release), rearrange: structuredClone(rearrange) })
                void (async () => {
                    await workerGate
                    const success = (real as any)._removeAndRearrange(release, rearrange, msg.timeout) as boolean
                    onMessage?.({ data: { ...msg, success, error: 'refused', result: { rearrange } } })
                })()
            },
        }
    }

    /** A managed entry over `range`, with a free lock cell, whose service repositions when `gate` resolves. */
    const manage = (manager: ServiceMemoryManager, id: string, range: number[], gate?: Promise<unknown>) => {
        const entry: ManagedService = {
            bufferRange: range,
            dependencies: [],
            lastUsed: 0,
            service: {
                id,
                awaitBufferSetup: vi.fn(async () => true),
                memoryConsumption: range[1] - range[0],
                setBufferRange: vi.fn(async () => {
                    await gate
                    return true
                }),
                unload: vi.fn(async () => {}),
            } as unknown as AssetService,
        }
        ;(manager as unknown as Internals)._managed.set(id, entry)
        return entry
    }
    const seqlock = (manager: ServiceMemoryManager) => (manager as unknown as Internals)._seqlock[0]
    const ranges = (manager: ServiceMemoryManager) => {
        return [...(manager as unknown as Internals)._managed.values()].map(m => m.bufferRange)
    }
    const gate = () => {
        let open = () => {}
        const closed = new Promise<void>(resolve => {
            open = resolve
        })
        return { closed, open }
    }
    const ticks = async (count = 20) => {
        for (let i=0; i<count; i++) {
            await Promise.resolve()
        }
    }

    beforeEach(() => {
        order = []
        commissions = []
        workerGate = null
        drainTimeout = (ServiceMemoryManager as any).DRAIN_TIMEOUT
        stubWindow(buildRealWorker())
        ;(global.window as any).__EPICURRENTS__.RUNTIME.SETTINGS.app = { maxLoadCacheSize: 1024 }
    })
    afterEach(() => {
        ;(ServiceMemoryManager as any).DRAIN_TIMEOUT = drainTimeout
        global.window = originalWindow
    })

    it('holds the buffer seqlock until the services and the subscribers have repositioned', async () => {
        const manager = buildManager()
        const service = gate()
        const subscriber = gate()
        manage(manager, 'a', [1, 101])
        manage(manager, 'b', [101, 201], service.closed)
        manager.onRearrange(() => subscriber.closed, 'montage')
        const released = manager.release('a')
        await ticks()
        expect(seqlock(manager) & 1).toBe(1)
        service.open()
        await ticks()
        expect(seqlock(manager) & 1).toBe(1)
        subscriber.open()
        await released
        expect(seqlock(manager)).toBe(2)
        expect(ranges(manager)).toEqual([[1, 101]])
    })

    it('releases the buffer seqlock when a subscriber throws and when one rejects', async () => {
        const manager = buildManager()
        manage(manager, 'a', [1, 101])
        manage(manager, 'b', [101, 201])
        manager.onRearrange(() => {
            throw new Error('broken')
        }, 'first')
        manager.onRearrange(() => Promise.reject(new Error('broken')), 'second')
        await manager.release('a')
        expect(seqlock(manager)).toBe(2)
    })

    it('drops a service that fails to reposition, outside the seqlock, and closes the gap it leaves', async () => {
        const manager = buildManager()
        manage(manager, 'a', [1, 101])
        const b = manage(manager, 'b', [101, 201])
        manage(manager, 'c', [201, 301])
        ;(b.service.setBufferRange as ReturnType<typeof vi.fn>).mockResolvedValue(false)
        let lockAtUnload = -1
        ;(b.service.unload as ReturnType<typeof vi.fn>).mockImplementation(async () => {
            lockAtUnload = seqlock(manager)
        })
        await manager.release('a')
        await manager.whenSettled()
        expect(b.service.unload).toHaveBeenCalledWith(false)
        expect(lockAtUnload & 1).toBe(0)
        expect(manager.getService('b')).toBeNull()
        expect(ranges(manager)).toEqual([[1, 101]])
        expect(seqlock(manager) & 1).toBe(0)
    })

    it('rearranges from the ranges the previous rearrange left, not from the ones a release saw', async () => {
        const manager = new ServiceMemoryManager(4096)
        const worker = gate()
        workerGate = worker.closed
        manage(manager, 'a', [1, 101])
        manage(manager, 'b', [101, 201])
        manage(manager, 'c', [201, 301])
        manage(manager, 'd', [301, 401])
        const first = manager.release('a')
        await ticks()
        expect(commissions).toHaveLength(1)
        // Released while the first rearrange runs: its region is at 201 now and its gap will be at 101.
        const second = manager.release('c')
        await ticks()
        expect(commissions).toHaveLength(1)
        worker.open()
        await Promise.all([first, second])
        expect(commissions.map(c => c.release)).toEqual([[[1, 101]], [[101, 201]]])
        expect(ranges(manager)).toEqual([[1, 101], [101, 201]])
        expect(seqlock(manager)).toBe(4)
    })

    it('closes every gap in one rearrange when the releases come together', async () => {
        const manager = new ServiceMemoryManager(4096)
        manage(manager, 'a', [1, 101])
        manage(manager, 'b', [101, 201])
        manage(manager, 'c', [201, 301])
        manage(manager, 'd', [301, 401])
        await Promise.all([manager.release('a'), manager.release('c')])
        expect(commissions.map(c => c.release)).toEqual([[[1, 101], [201, 301]]])
        expect(ranges(manager)).toEqual([[1, 101], [101, 201]])
    })

    it('waits for a buffer setup under way in a managed service before it moves anything', async () => {
        const manager = buildManager()
        const setup = gate()
        manage(manager, 'a', [1, 101])
        const b = manage(manager, 'b', [101, 201])
        ;(b.service.awaitBufferSetup as ReturnType<typeof vi.fn>).mockImplementation(async () => {
            await setup.closed
            return true
        })
        const released = manager.release('a')
        await ticks()
        expect(commissions).toHaveLength(0)
        expect(seqlock(manager)).toBe(0)
        setup.open()
        await released
        expect(commissions).toHaveLength(1)
    })

    it('leaves a gap the worker could not close for the next rearrange', async () => {
        ;(ServiceMemoryManager as any).DRAIN_TIMEOUT = 20
        const manager = buildManager()
        const cells = new Int32Array(manager.buffer)
        manage(manager, 'a', [1, 101])
        manage(manager, 'b', [101, 201])
        manage(manager, 'c', [201, 301])
        // A writer holds the region the rearrange has to move.
        cells[101] = -1
        await manager.release('a')
        expect(ranges(manager)).toEqual([[101, 201], [201, 301]])
        expect(seqlock(manager) & 1).toBe(0)
        cells[101] = 0
        await manager.release('c')
        expect(commissions[1].release).toEqual([[1, 101]])
        expect(ranges(manager)).toEqual([[1, 101]])
    })

    it('settles once no rearrange is running or waiting', async () => {
        const manager = buildManager()
        const worker = gate()
        workerGate = worker.closed
        manage(manager, 'a', [1, 101])
        manage(manager, 'b', [101, 201])
        let settled = false
        const released = manager.release('a')
        void manager.whenSettled().then(() => {
            settled = true
        })
        await ticks()
        expect(settled).toBe(false)
        worker.open()
        await released
        await ticks()
        expect(settled).toBe(true)
    })

    it('allocates after a running rearrange, behind the regions it moved, with a free lock cell', async () => {
        const manager = buildManager()
        const worker = gate()
        workerGate = worker.closed
        const cells = new Int32Array(manager.buffer)
        manage(manager, 'a', [1, 101])
        manage(manager, 'b', [101, 201])
        // What a previous tenant left where the new region will start.
        cells[101] = 77
        cells[201] = 77
        const released = manager.release('a')
        await ticks()
        const allocated = manager.allocate(40, { id: 'n', memoryConsumption: 0 } as unknown as AssetService)
        await ticks()
        expect(manager.getService('n')).toBeNull()
        cells[101] = 0
        worker.open()
        await released
        expect(await allocated).toEqual({ start: 101, end: 141 })
        expect(cells[101]).toBe(0)
    })

    it('refuses an allocation that does not fit behind the last region', async () => {
        ;(ServiceMemoryManager as any).DRAIN_TIMEOUT = 20
        const manager = new ServiceMemoryManager(400*4)
        const cells = new Int32Array(manager.buffer)
        manage(manager, 'a', [1, 101])
        manage(manager, 'b', [101, 301])
        // The gap cannot be closed while the region above it stays locked.
        cells[101] = -1
        await manager.release('a')
        const service = { id: 'n', memoryConsumption: 0 } as unknown as AssetService
        expect(await manager.allocate(152, service)).toBeNull()
        cells[101] = 0
        expect(await manager.allocate(152, service)).toEqual({ start: 201, end: 353 })
    })
})
