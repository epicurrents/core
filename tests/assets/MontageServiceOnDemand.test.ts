/**
 * Unit tests for the montage service's worker started on demand. A montage nothing reads from holds no thread, so the
 * service records what it is set up with and gives it to a worker started by the first request; that request has to
 * be answered by a processor already set up, and a worker started again after a release has to be set up as before,
 * filters included, or it derives unfiltered signals with no error anywhere.
 * @package    epicurrents/core
 * @copyright  2026 Sampsa Lohi
 * @license    Apache-2.0
 */

import EventBus from '../../src/events/EventBus'
import GenericAsset from '../../src/assets/GenericAsset'

vi.mock('scoped-event-log', () => ({
    Log: {
        debug: vi.fn(),
        error: vi.fn(),
        registerWorker: vi.fn(),
        warn: vi.fn(),
    },
}))

vi.mock('../../src/events/EventBus')

vi.mock('../../src/assets/biosignal/service/BiosignalMutex', () => ({
    default: class {
        static SIGNAL_DATA_POS = 4
        static convertPropertiesForCoupling (props: unknown) {
            return props
        }
        shiftInputPositions () {
            return true
        }
    },
}))

/** A worker that answers every commission with success, in order, and records what it was sent. */
const { FakeWorker } = vi.hoisted(() => {
    class FakeWorker {
        static instances: FakeWorker[] = []
        /** Actions a worker takes and never answers. */
        static unanswered = new Set<string>()
        /** Actions a worker answers with a failure. */
        static failing = new Set<string>()
        listeners: ((event: { data: unknown }) => void)[] = []
        onerror: unknown = null
        onmessageerror: unknown = null
        posted: { action: string, [key: string]: unknown }[] = []
        terminated = false
        constructor () {
            FakeWorker.instances.push(this)
        }
        addEventListener (_type: string, listener: (event: { data: unknown }) => void) {
            this.listeners.push(listener)
        }
        postMessage (message: { action: string, rn?: number }) {
            this.posted.push(message)
            if (message.rn === undefined || FakeWorker.unanswered.has(message.action)) {
                return
            }
            const success = !FakeWorker.failing.has(message.action)
            const reply = { action: message.action, rn: message.rn, success, range: [0, 1], signals: [] }
            setTimeout(() => {
                for (const listener of this.listeners) {
                    listener({ data: reply })
                }
            }, 0)
        }
        terminate () {
            this.terminated = true
        }
    }
    return { FakeWorker }
})
type FakeWorker = InstanceType<typeof FakeWorker>

vi.mock('../../src/workers/montage.worker.entry.ts?worker&inline', () => ({
    default: FakeWorker,
}))

import MontageService from '../../src/assets/biosignal/service/MontageService'

const actions = (worker: FakeWorker) => worker.posted.map(m => m.action)

describe('MontageService started on demand', () => {
    let modules: Record<string, unknown>
    let montage: any
    /** The memory manager, keeping the rearrange handlers it is given so a test can run a rearrange. */
    let manager: any
    /** Run a rearrange of the shared buffer that moves `[start, end)` by `delta`. */
    const rearrange = (start: number, end: number, delta: number) => {
        const followed = [] as unknown[]
        for (const handler of manager.handlers.values()) {
            followed.push(handler([{ start, end, delta }]))
        }
        // What the manager waits for before it releases the buffer seqlock.
        return Promise.all(followed)
    }

    beforeEach(() => {
        ;(GenericAsset as any).USED_IDS.clear()
        const handlers = new Map<string, (moves: unknown[]) => void>()
        manager = {
            buffer: {},
            getService: vi.fn(() => null),
            handlers,
            onRearrange: (handler: (moves: unknown[]) => void, subscriber: string) => {
                handlers.set(subscriber, handler)
            },
            removeRearrangeHandler: (subscriber: string) => {
                handlers.delete(subscriber)
            },
        }
        FakeWorker.instances.length = 0
        FakeWorker.unanswered.clear()
        FakeWorker.failing.clear()
        modules = { eeg: {} }
        const eventBus = {
            addScopedEventListener: vi.fn(() => () => undefined),
            dispatchScopedEvent: vi.fn().mockReturnValue(true),
            removeAllScopedEventListeners: vi.fn(),
            removeScope: vi.fn(),
        }
        ;(EventBus as any).mockImplementation(function () { return eventBus })
        ;(globalThis as any).window = {
            __EPICURRENTS__: {
                APP: {},
                EVENT_BUS: eventBus,
                RUNTIME: {
                    SETTINGS: { _CLONABLE: {}, modules, removeAllPropertyUpdateHandlersFor: vi.fn() },
                    WORKERS: new Map(),
                },
            },
        }
        montage = {
            channels: [],
            config: {},
            filters: { bandreject: [], highpass: 0.5, lowpass: 70, notch: 50 },
            modality: 'eeg',
            name: 'M',
            recording: { dataDuration: 10, totalDuration: 10 },
            setup: { channels: [] },
        }
    })

    /** A service set up as a montage sets one up: worker, input mutex and interruptions. */
    const setUp = async () => {
        const service = new MontageService(montage, manager)
        service.setupWorker()
        await service.setupMontageWithInputMutex({ bufferStart: 500, input: 'props' } as any)
        service.setInterruptions(new Map([[1, 2]]))
        return service
    }

    /**
     * Start releasing the worker and return once its shutdown is posted and not yet answered. The release is wrapped,
     * since a promise returned from here as it is would be awaited to its end.
     */
    const releaseUntilShutdown = async (service: MontageService) => {
        const release = service.releaseWorker()
        for (let i = 0; i < 5; i++) {
            await Promise.resolve()
        }
        expect(actions(FakeWorker.instances[0])).toContain('shutdown')
        expect(FakeWorker.instances[0].terminated).toBe(false)
        return { release }
    }

    it('starts no worker until a request needs one', async () => {
        await setUp()
        expect(FakeWorker.instances).toHaveLength(0)
    })

    it('sets a new worker up before the request that started it, and answers it', async () => {
        const service = await setUp()
        const response = await service.getSignals([0, 1])
        expect(FakeWorker.instances).toHaveLength(1)
        const worker = FakeWorker.instances[0]
        expect(actions(worker)).toEqual(['setup-worker', 'setup-input-mutex', 'set-interruptions', 'get-signals'])
        expect(worker.posted[1].input).toEqual({ bufferStart: 500, input: 'props' })
        expect(response).toEqual({ signals: [], range: [0, 1] })
    })

    it('starts one worker for requests that arrive together', async () => {
        const service = await setUp()
        await Promise.all([service.setFilters(), service.mapChannels()])
        expect(FakeWorker.instances).toHaveLength(1)
        expect(actions(FakeWorker.instances[0]).filter(a => a === 'setup-input-mutex')).toHaveLength(1)
    })

    it('sends filters once when setting them is what starts the worker', async () => {
        const service = await setUp()
        await service.setFilters()
        expect(actions(FakeWorker.instances[0]).filter(a => a === 'set-filters')).toHaveLength(1)
    })

    it('starts a released worker again set up as before, filters included', async () => {
        const service = await setUp()
        await service.setFilters()
        await service.releaseWorker()
        const first = FakeWorker.instances[0]
        expect(first.terminated).toBe(true)
        expect(actions(first)).toContain('shutdown')
        await service.getSignals([0, 1])
        expect(FakeWorker.instances).toHaveLength(2)
        expect(actions(FakeWorker.instances[1])).toEqual([
            'setup-worker', 'setup-input-mutex', 'set-interruptions', 'set-filters', 'get-signals',
        ])
    })

    it('shuts the worker down when unloaded and sets the next one up with the newest input', async () => {
        const service = await setUp()
        await service.getSignals([0, 1])
        await service.unload(false)
        expect(FakeWorker.instances[0].terminated).toBe(true)
        // The resource commissions its montages again against the cache it sets up on reactivation.
        await service.setupMontageWithInputMutex({ input: 'new props' } as any)
        expect(FakeWorker.instances).toHaveLength(1)
        await service.getSignals([0, 1])
        expect(FakeWorker.instances[1].posted.find(m => m.action === 'setup-input-mutex')?.input)
            .toEqual({ input: 'new props' })
    })

    it('keeps the worker when a request arrives while it is being released', async () => {
        const service = await setUp()
        await service.getSignals([0, 1])
        const release = service.releaseWorker()
        const read = service.getSignals([0, 1])
        await Promise.all([release, read])
        expect(FakeWorker.instances).toHaveLength(1)
        expect(FakeWorker.instances[0].terminated).toBe(false)
        expect(actions(FakeWorker.instances[0]).filter(a => a === 'get-signals')).toHaveLength(2)
    })

    it('lets a read in flight finish before shutting the worker down', async () => {
        const service = await setUp()
        await service.getSignals([0, 1])
        const read = service.getSignals([2, 3])
        await service.releaseWorker()
        // The read was answered rather than rejected by the shutdown.
        expect(await read).toEqual({ signals: [], range: [0, 1] })
        expect(FakeWorker.instances[0].terminated).toBe(true)
    })

    it('sets a starting worker up before a read that arrives during the start', async () => {
        const service = await setUp()
        await Promise.all([service.setFilters(), service.getSignals([0, 1])])
        expect(actions(FakeWorker.instances[0])).toEqual([
            'setup-worker', 'setup-input-mutex', 'set-interruptions', 'set-filters', 'get-signals',
        ])
    })

    it('gives a worker started again the interruptions set while the last one ran', async () => {
        const service = await setUp()
        await service.getSignals([0, 1])
        service.setInterruptions(new Map([[5, 6]]))
        expect(FakeWorker.instances[0].posted.filter(m => m.action === 'set-interruptions')).toHaveLength(2)
        await service.releaseWorker()
        await service.getSignals([0, 1])
        const replayed = FakeWorker.instances[1].posted.filter(m => m.action === 'set-interruptions')
        expect(replayed).toEqual([{ action: 'set-interruptions', interruptions: [{ start: 5, duration: 6 }] }])
    })

    it('takes a setup that arrives while the worker is being released', async () => {
        const service = await setUp()
        await service.getSignals([0, 1])
        const { release } = await releaseUntilShutdown(service)
        // Sent to a worker that is shutting down, the commission would be rejected with it.
        await service.setupMontageWithInputMutex({ input: 'new props' } as any)
        await release
        await service.getSignals([0, 1])
        const worker = FakeWorker.instances[FakeWorker.instances.length - 1]
        expect(worker.terminated).toBe(false)
        const inputs = worker.posted.filter(m => m.action === 'setup-input-mutex')
        expect(inputs[inputs.length - 1].input).toEqual({ input: 'new props' })
    })

    it('drops a read waiting behind the one in flight when the worker is released', async () => {
        const service = await setUp()
        await service.getSignals([0, 1])
        const inFlight = service.getSignals([2, 3])
        const waiting = service.getSignals([4, 5])
        await service.releaseWorker()
        expect(await inFlight).toEqual({ signals: [], range: [0, 1] })
        expect(await waiting).toEqual({ success: false, displaced: true })
        expect(FakeWorker.instances).toHaveLength(1)
        expect(FakeWorker.instances[0].terminated).toBe(true)
        expect(actions(FakeWorker.instances[0]).filter(a => a === 'get-signals')).toHaveLength(2)
    })

    it('lets a newer read displace the displaceable one waiting', async () => {
        const service = await setUp()
        await service.getSignals([0, 1])
        const inFlight = service.getSignals([2, 3])
        const displaced = service.getSignals([4, 5])
        const newest = service.getSignals([6, 7])
        expect(await displaced).toEqual({ success: false, displaced: true })
        await Promise.all([inFlight, newest])
        const ranges = FakeWorker.instances[0].posted.filter(m => m.action === 'get-signals').map(m => m.range)
        expect(ranges).toEqual([[0, 1], [2, 3], [6, 7]])
    })

    it('answers every read made with displaceable false, in arrival order', async () => {
        const service = await setUp()
        await service.getSignals([0, 1])
        const config = { displaceable: false }
        const reads = [[2, 3], [4, 5], [6, 7], [8, 9]].map(range => service.getSignals(range, { ...config }))
        const results = await Promise.all(reads)
        expect(results.every(r => (r as { success?: boolean }).success !== false)).toBe(true)
        const ranges = FakeWorker.instances[0].posted.filter(m => m.action === 'get-signals').map(m => m.range)
        expect(ranges).toEqual([[0, 1], [2, 3], [4, 5], [6, 7], [8, 9]])
    })

    it('neither displaces nor is displaced by a view read', async () => {
        const service = await setUp()
        await service.getSignals([0, 1])
        const inFlight = service.getSignals([2, 3])
        const view = service.getSignals([4, 5])
        const pinned = service.getSignals([6, 7], { displaceable: false })
        const newerView = service.getSignals([8, 9])
        expect(await view).toEqual({ success: false, displaced: true })
        const results = await Promise.all([inFlight, pinned, newerView])
        expect(results.every(r => (r as { success?: boolean }).success !== false)).toBe(true)
        // The pinned read goes before the waiting view read.
        const ranges = FakeWorker.instances[0].posted.filter(m => m.action === 'get-signals').map(m => m.range)
        expect(ranges).toEqual([[0, 1], [2, 3], [6, 7], [8, 9]])
    })

    it('drops reads made with displaceable false when the worker is released', async () => {
        const service = await setUp()
        await service.getSignals([0, 1])
        const inFlight = service.getSignals([2, 3])
        const pinned = service.getSignals([4, 5], { displaceable: false })
        await service.releaseWorker()
        expect(await inFlight).toEqual({ signals: [], range: [0, 1] })
        expect(await pinned).toEqual({ success: false, displaced: true })
        expect(actions(FakeWorker.instances[0]).filter(a => a === 'get-signals')).toHaveLength(2)
    })

    it('gives a waiting view read the turn after a read made with displaceable false', async () => {
        const service = await setUp()
        await service.getSignals([0, 1])
        const inFlight = service.getSignals([2, 3])
        const pinned = [[4, 5], [6, 7], [8, 9]].map(range => service.getSignals(range, { displaceable: false }))
        const view = service.getSignals([10, 11])
        const results = await Promise.all([inFlight, view, ...pinned])
        expect(results.every(r => (r as { success?: boolean }).success !== false)).toBe(true)
        const ranges = FakeWorker.instances[0].posted.filter(m => m.action === 'get-signals').map(m => m.range)
        expect(ranges).toEqual([[0, 1], [2, 3], [4, 5], [10, 11], [6, 7], [8, 9]])
    })

    it('answers reads made with displaceable false when destroyed with them waiting', async () => {
        const service = await setUp()
        await service.getSignals([0, 1])
        const inFlight = service.getSignals([2, 3])
        const pinned = [[4, 5], [6, 7]].map(range => service.getSignals(range, { displaceable: false }))
        const destroyed = service.destroy()
        expect(await Promise.all(pinned)).toEqual([
            { success: false, displaced: true },
            { success: false, displaced: true },
        ])
        await Promise.all([inFlight, destroyed])
        expect(actions(FakeWorker.instances[0]).filter(a => a === 'get-signals')).toHaveLength(2)
    })

    it('posts the config of a read made with displaceable false to the worker', async () => {
        const service = await setUp()
        await service.getSignals([0, 1], { displaceable: false })
        const read = FakeWorker.instances[0].posted.find(m => m.action === 'get-signals')
        expect(read?.config).toEqual({ displaceable: false })
    })

    it('is destroyed while its worker is being released', async () => {
        const service = await setUp()
        await service.getSignals([0, 1])
        const { release } = await releaseUntilShutdown(service)
        await expect(service.destroy()).resolves.toBeUndefined()
        await release
        expect(FakeWorker.instances[0].terminated).toBe(true)
        expect(actions(FakeWorker.instances[0]).filter(a => a === 'shutdown')).toHaveLength(1)
        expect((service as any)._manager).toBeNull()
        await service.getSignals([0, 1])
        expect(FakeWorker.instances).toHaveLength(1)
    })

    it('unloads when a release shuts the worker down before it answers', async () => {
        const service = await setUp()
        await service.getSignals([0, 1])
        FakeWorker.unanswered.add('release-cache')
        vi.useFakeTimers()
        try {
            const unload = service.unload(false)
            const release = service.releaseWorker()
            await vi.advanceTimersByTimeAsync(1500)
            await expect(unload).resolves.toBeUndefined()
            await release
        } finally {
            vi.useRealTimers()
        }
        expect(FakeWorker.instances[0].terminated).toBe(true)
    })

    it('starts a new worker for a request that arrives after the release', async () => {
        const service = await setUp()
        await service.getSignals([0, 1])
        await service.releaseWorker()
        await service.getSignals([0, 1])
        expect(FakeWorker.instances).toHaveLength(2)
        expect(actions(FakeWorker.instances[1])).toContain('get-signals')
    })

    it('keeps no entry for a commission once it is answered', async () => {
        const service = await setUp()
        await service.setFilters()
        await service.getSignals([0, 1])
        await service.mapChannels()
        const maps = [...(service as any)._commissions.values()] as Map<number, unknown>[]
        const pending = maps.reduce((n, m) => n + m.size, 0)
        expect(pending).toBe(0)
    })

    it('starts no worker for a request that reaches it after it is destroyed', async () => {
        const service = await setUp()
        await service.getSignals([0, 1])
        await service.destroy()
        expect(FakeWorker.instances[0].terminated).toBe(true)
        await service.setFilters().catch(() => undefined)
        expect(FakeWorker.instances).toHaveLength(1)
    })

    it('has nothing to invalidate before it starts', async () => {
        const service = await setUp()
        await service.invalidateCache()
        expect(FakeWorker.instances).toHaveLength(0)
    })

    it('starts its worker at once when montages are precached', async () => {
        modules.eeg = { precacheMontages: 1 }
        new MontageService(montage, manager)
        expect(FakeWorker.instances).toHaveLength(1)
    })

    it('remaps nothing in a worker it has not started, and starts the next one with the new config', async () => {
        const service = await setUp()
        montage.config = { layout: [2] }
        expect(await service.remapChannels()).toBe(true)
        expect(FakeWorker.instances).toHaveLength(0)
        await service.getSignals([0, 1])
        expect(FakeWorker.instances[0].posted[0].config).toEqual({ layout: [2] })
        expect(actions(FakeWorker.instances[0])).not.toContain('map-channels')
    })

    it('gives a running worker the new config', async () => {
        const service = await setUp()
        await service.getSignals([0, 1])
        montage.config = { layout: [3] }
        expect(await service.remapChannels()).toBe(true)
        const worker = FakeWorker.instances[0]
        expect(FakeWorker.instances).toHaveLength(1)
        const remap = worker.posted.find(m => m.action === 'map-channels')
        expect(remap?.config).toEqual({ layout: [3] })
    })

    it('refuses to remap while montages precache their signals', async () => {
        modules.eeg = { precacheMontages: 1 }
        const service = new MontageService(montage, manager)
        expect(await service.remapChannels()).toBe(false)
        expect(actions(FakeWorker.instances[0])).not.toContain('map-channels')
    })

    it('uses the worker the runtime registers for montages', async () => {
        const registered = vi.fn(() => new FakeWorker() as unknown as Worker)
        ;(globalThis as any).window.__EPICURRENTS__.RUNTIME.WORKERS.set('montage', registered)
        const service = await setUp()
        expect(registered).not.toHaveBeenCalled()
        await service.getSignals([0, 1])
        expect(registered).toHaveBeenCalledTimes(1)
    })

    describe('when a rearrange moves the recording\'s signals', () => {
        // A montage that does not precache holds no allocation, so the memory manager does not move it. Its worker
        // reads through the recording's region, and a stale position reads a region the rearrange has freed.
        const setupInput = (worker: FakeWorker) => worker.posted.find(m => m.action === 'setup-input-mutex')?.input

        it('starts a worker it had not started on the signals where they are now', async () => {
            const service = await setUp()
            rearrange(400, 900, -399)
            await service.getSignals([0, 1])
            expect(setupInput(FakeWorker.instances[0])).toEqual({ bufferStart: 101, input: 'props' })
        })

        it('moves the views of a running worker, and starts the next one on the moved signals', async () => {
            const service = await setUp()
            await service.getSignals([0, 1])
            rearrange(400, 900, -399)
            const move = FakeWorker.instances[0].posted.find(m => m.action === 'set-buffer-range')
            expect(move?.moves).toEqual([{ start: 400, end: 900, delta: -399 }])
            expect(move?.range).toBeUndefined()
            await service.releaseWorker()
            await service.getSignals([0, 1])
            expect(setupInput(FakeWorker.instances[1])).toEqual({ bufferStart: 101, input: 'props' })
        })

        it('sets a kept worker up on the moved signals when the move came while a setup waited for a stop', async () => {
            // A setup arriving during a stop cancels it and waits for it. The worker stays, and a setup from the
            // properties the call was given would undo the moves the worker took during the wait.
            const service = await setUp()
            await service.getSignals([0, 1])
            FakeWorker.unanswered.add('get-signals')
            void service.getSignals([0, 1])
            for (let i = 0; i < 5; i++) {
                await Promise.resolve()
            }
            vi.useFakeTimers()
            try {
                const release = service.releaseWorker()
                const setup = service.setupMontageWithInputMutex({ bufferStart: 500, input: 'props' } as any)
                rearrange(400, 900, -399)
                await vi.advanceTimersByTimeAsync(1500)
                await setup
                await release
            } finally {
                vi.useRealTimers()
            }
            expect(FakeWorker.instances).toHaveLength(1)
            const worker = FakeWorker.instances[0]
            expect(worker.terminated).toBe(false)
            const setups = worker.posted.filter(m => m.action === 'setup-input-mutex')
            expect(setups).toHaveLength(2)
            expect(setups[1].input).toEqual({ bufferStart: 101, input: 'props' })
            const moveAt = worker.posted.findIndex(m => m.action === 'set-buffer-range')
            expect(moveAt).toBeGreaterThan(-1)
            expect(moveAt).toBeLessThan(worker.posted.indexOf(setups[1]))
        })

        it('keeps the manager waiting until a running worker has taken the moves', async () => {
            const service = await setUp()
            await service.getSignals([0, 1])
            let followed = false
            const following = rearrange(400, 900, -399).then(() => {
                followed = true
            })
            for (let i = 0; i < 5; i++) {
                await Promise.resolve()
            }
            // The worker has the moves and has not answered yet.
            expect(actions(FakeWorker.instances[0])).toContain('set-buffer-range')
            expect(followed).toBe(false)
            await following
            expect(followed).toBe(true)
        })

        it('keeps the manager waiting for nothing when no worker is running', async () => {
            await setUp()
            await rearrange(400, 900, -399)
            expect(FakeWorker.instances).toHaveLength(0)
        })

        it('stops a worker that did not take the moves, and starts the next on the moved signals', async () => {
            const service = await setUp()
            await service.getSignals([0, 1])
            FakeWorker.failing.add('set-buffer-range')
            await rearrange(400, 900, -399)
            await vi.waitFor(() => expect(FakeWorker.instances[0].terminated).toBe(true))
            FakeWorker.failing.clear()
            await service.getSignals([0, 1])
            expect(setupInput(FakeWorker.instances[1])).toEqual({ bufferStart: 101, input: 'props' })
        })

        it('leaves its input alone when another region moves', async () => {
            const service = await setUp()
            rearrange(900, 1200, -300)
            await service.getSignals([0, 1])
            expect(setupInput(FakeWorker.instances[0])).toEqual({ bufferStart: 500, input: 'props' })
        })

        it('leaves a montage the manager holds to the manager', async () => {
            // A managed service is given the moves with its own range; a second shift would move its views twice.
            const service = await setUp()
            await service.getSignals([0, 1])
            manager.getService.mockReturnValue(service)
            rearrange(400, 900, -399)
            expect(actions(FakeWorker.instances[0])).not.toContain('set-buffer-range')
        })

        it('leaves the substitute out, which has no shared buffer to follow', () => {
            const service = new MontageService(montage, manager, 'substitute')
            expect(manager.handlers.has(service.id)).toBe(false)
        })

        it('stops following the manager when destroyed', async () => {
            const service = await setUp()
            expect(manager.handlers.has(service.id)).toBe(true)
            await service.destroy()
            expect(manager.handlers.has(service.id)).toBe(false)
        })
    })
})
