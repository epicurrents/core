/**
 * Unit tests for GenericBiosignalResource class.
 * @package    epicurrents/core
 * @copyright  2025 Sampsa Lohi
 * @license    Apache-2.0
 */

import EventBus from '../../src/events/EventBus'
import GenericBiosignalResource from '../../src/assets/biosignal/GenericBiosignalResource'
import GenericAsset from '../../src/assets/GenericAsset'

// Mock dependencies - default and named Log must be the same object
// since GenericBiosignalResource uses `import Log from 'scoped-event-log'`
const _mockLog = {
    debug: vi.fn(),
    error: vi.fn(),
    warn: vi.fn(),
}
vi.mock('scoped-event-log', () => {
    // Use a shared reference so both default and named import point to same mock
    const log = {
        debug: vi.fn(),
        error: vi.fn(),
        warn: vi.fn(),
    }
    return {
        __esModule: true,
        default: log,
        Log: log,
    }
})

// Get the actual mock reference after jest.mock hoisting
import Log from 'scoped-event-log'

vi.mock('../../src/events/EventBus')

vi.mock('../../src/events', () => ({
    AssetEvents: {
        ACTIVATE: 'activate',
        DEACTIVATE: 'deactivate',
    },
    ResourceEvents: {
        UNLOAD: 'resource-unload',
    },
}))

vi.mock('../../src/util', () => ({
    deepClone: vi.fn((obj) => {
        if (obj === null || obj === undefined) return obj
        try {
            return JSON.parse(JSON.stringify(obj))
        } catch {
            return null
        }
    }),
    safeObjectFrom: vi.fn((obj) => {
        if (!obj) return obj
        const result = Object.assign({}, obj)
        Object.setPrototypeOf(result, null)
        return result
    }),
}))

vi.mock('../../src/util/signal', () => ({
    combineSignalParts: vi.fn(),
    getIncludedChannels: vi.fn((channels) => channels),
    shouldDisplayChannel: vi.fn(() => true),
}))

vi.mock('../../src/util/general', () => ({
    nullPromise: Promise.resolve(null),
}))

vi.mock('asymmetric-io-mutex', () => ({
    MutexExportProperties: {},
}))

// Concrete subclass for testing abstract GenericBiosignalResource
class TestBiosignalResource extends GenericBiosignalResource {
    constructor(name: string, modality: string, source?: any) {
        super(name, modality, source)
    }
    getMainProperties() {
        return new Map<string, { [key: string]: string | number } | null>()
    }
    async prepare() {
        this.state = 'ready'
        return true
    }
}

describe('GenericBiosignalResource', () => {
    let mockEventBus: any
    let mockApp: any
    let originalWindow: any

    beforeEach(() => {
        ;(Log.debug as ReturnType<typeof vi.fn>).mockClear()
        ;(Log.error as ReturnType<typeof vi.fn>).mockClear()
        ;(Log.warn as ReturnType<typeof vi.fn>).mockClear()

        ;(GenericAsset as any).USED_IDS.clear()

        mockEventBus = {
            addScopedEventListener: vi.fn(),
            dispatchScopedEvent: vi.fn().mockReturnValue(true),
            getEventHooks: vi.fn(),
            removeAllScopedEventListeners: vi.fn(),
            removeScopedEventListener: vi.fn(),
            removeScope: vi.fn(),
            subscribe: vi.fn(),
            unsubscribe: vi.fn(),
            unsubscribeAll: vi.fn(),
        }

        mockApp = {}

        originalWindow = global.window
        Object.defineProperty(global, 'window', {
            value: {
                __EPICURRENTS__: {
                    APP: mockApp,
                    EVENT_BUS: mockEventBus,
                    RUNTIME: {
                        SETTINGS: {
                            modules: {},
                        },
                    },
                }
            } as any,
            writable: true,
        })

        ;(EventBus as MockedClass<typeof EventBus>).mockImplementation(function() { return mockEventBus as any })
    })

    afterEach(() => {
        global.window = originalWindow
        vi.useRealTimers()
    })

    describe('trend removal', () => {
        const makeTrend = (name: string) => ({ name, cancelTrendComputation: vi.fn() }) as any

        /** Phases of the `trends` property-change events, with the trend count the live property had at each. */
        const trendEvents = (resource: TestBiosignalResource) => {
            const seen: [string, number][] = []
            mockEventBus.dispatchScopedEvent.mockImplementation((event: string, _scope: string, phase: string) => {
                if (event === 'property-change:trends') {
                    seen.push([phase, Object.keys(resource.trends).length])
                }
                return true
            })
            return seen
        }

        it('removeAllTrends announces an emptied map in the before phase, then after', () => {
            // A renderer resets its per-name drawing state in the 'before' phase. Without it, a
            // trend rebuilt under the same name would be drawn from where the removed one stopped.
            const resource = new TestBiosignalResource('Test', 'eeg')
            const a = makeTrend('a')
            resource.addTrend(a)
            const seen = trendEvents(resource)
            resource.removeAllTrends()
            expect(seen).toEqual([['before', 0], ['after', 0]])
            expect(a.cancelTrendComputation).toHaveBeenCalled()
        })

        it('removeAllTrends keeps the trends when the before phase vetoes', () => {
            const resource = new TestBiosignalResource('Test', 'eeg')
            const a = makeTrend('a')
            resource.addTrend(a)
            mockEventBus.dispatchScopedEvent.mockReturnValue(false)
            resource.removeAllTrends()
            expect(Object.keys(resource.trends)).toEqual(['a'])
            expect(a.cancelTrendComputation).not.toHaveBeenCalled()
        })

        it('removeAllTrends announces nothing when there is nothing to remove', () => {
            const resource = new TestBiosignalResource('Test', 'eeg')
            const seen = trendEvents(resource)
            resource.removeAllTrends()
            expect(seen).toEqual([])
        })

        it('removeTrend announces both phases and honours a veto', () => {
            const resource = new TestBiosignalResource('Test', 'eeg')
            const a = makeTrend('a')
            const b = makeTrend('b')
            resource.addTrend(a)
            resource.addTrend(b)
            const seen = trendEvents(resource)
            expect(resource.removeTrend('a')).toBe(true)
            expect(seen).toEqual([['before', 1], ['after', 1]])
            expect(a.cancelTrendComputation).toHaveBeenCalled()

            mockEventBus.dispatchScopedEvent.mockImplementation(() => false)
            expect(resource.removeTrend('b')).toBe(false)
            expect(Object.keys(resource.trends)).toEqual(['b'])
            expect(b.cancelTrendComputation).not.toHaveBeenCalled()
        })
    })

    describe('constructor', () => {
        it('should create a biosignal resource with name and modality', () => {
            const resource = new TestBiosignalResource('EEG Recording', 'eeg')
            expect(resource.name).toBe('EEG Recording')
            expect(resource.modality).toBe('eeg')
        })

        it('should initialize with default values', () => {
            const resource = new TestBiosignalResource('Test', 'eeg')
            expect(resource.channels).toEqual([])
            expect(resource.cursors).toEqual([])
            expect(resource.events).toEqual([])
            expect(resource.montages).toEqual([])
            expect(resource.activeMontage).toBeNull()
            expect(resource.dataDuration).toBe(0)
            expect(resource.totalDuration).toBe(0)
            expect(resource.viewStart).toBe(0)
            expect(resource.startTime).toBeNull()
            expect(resource.sampleCount).toBeNull()
            expect(resource.samplingRate).toBeNull()
            expect(resource.sensitivity).toBe(0)
            expect(resource.hasVideo).toBe(false)
        })
    })

    describe('dataDuration', () => {
        it('should set and get data duration', () => {
            const resource = new TestBiosignalResource('Test', 'eeg')
            resource.dataDuration = 300
            expect(resource.dataDuration).toBe(300)
        })
    })

    describe('displayViewStart', () => {
        it('should set and get display view start', () => {
            const resource = new TestBiosignalResource('Test', 'eeg')
            resource.displayViewStart = 10
            expect(resource.displayViewStart).toBe(10)
        })
    })

    describe('sampleCount', () => {
        it('should set valid sample count', () => {
            const resource = new TestBiosignalResource('Test', 'eeg')
            resource.sampleCount = 1000
            expect(resource.sampleCount).toBe(1000)
        })

        it('should reject negative sample count', () => {
            const resource = new TestBiosignalResource('Test', 'eeg')
            resource.sampleCount = -1
            expect(resource.sampleCount).toBeNull()
            expect(Log.error).toHaveBeenCalled()
        })

        it('should allow null', () => {
            const resource = new TestBiosignalResource('Test', 'eeg')
            resource.sampleCount = 100
            resource.sampleCount = null
            expect(resource.sampleCount).toBeNull()
        })

        it('should allow zero', () => {
            const resource = new TestBiosignalResource('Test', 'eeg')
            resource.sampleCount = 0
            expect(resource.sampleCount).toBe(0)
        })
    })

    describe('samplingRate', () => {
        it('should set valid sampling rate', () => {
            const resource = new TestBiosignalResource('Test', 'eeg')
            resource.samplingRate = 256
            expect(resource.samplingRate).toBe(256)
        })

        it('should reject zero sampling rate', () => {
            const resource = new TestBiosignalResource('Test', 'eeg')
            resource.samplingRate = 0
            expect(resource.samplingRate).toBeNull()
            expect(Log.error).toHaveBeenCalled()
        })

        it('should reject negative sampling rate', () => {
            const resource = new TestBiosignalResource('Test', 'eeg')
            resource.samplingRate = -1
            expect(resource.samplingRate).toBeNull()
            expect(Log.error).toHaveBeenCalled()
        })
    })

    describe('sensitivity', () => {
        it('should set valid sensitivity', () => {
            const resource = new TestBiosignalResource('Test', 'eeg')
            resource.sensitivity = 7
            expect(resource.sensitivity).toBe(7)
        })

        it('should reject zero sensitivity', () => {
            const resource = new TestBiosignalResource('Test', 'eeg')
            resource.sensitivity = 0
            expect(resource.sensitivity).toBe(0) // initial value stays
            expect(Log.error).toHaveBeenCalled()
        })

        it('should reject negative sensitivity', () => {
            const resource = new TestBiosignalResource('Test', 'eeg')
            resource.sensitivity = -1
            expect(resource.sensitivity).toBe(0) // initial value stays
        })
    })

    describe('signalCacheStatus', () => {
        it('should set valid signal cache status', () => {
            const resource = new TestBiosignalResource('Test', 'eeg')
            resource.signalCacheStatus = [50, 100]
            expect(resource.signalCacheStatus).toEqual([50, 100])
        })

        it('should reject invalid length', () => {
            const resource = new TestBiosignalResource('Test', 'eeg')
            resource.signalCacheStatus = [1, 2, 3]
            expect(resource.signalCacheStatus).toEqual([0, 0]) // default
            expect(Log.error).toHaveBeenCalled()
        })
    })

    describe('totalDuration', () => {
        it('should set valid total duration', () => {
            const resource = new TestBiosignalResource('Test', 'eeg')
            resource.totalDuration = 600
            expect(resource.totalDuration).toBe(600)
        })

        it('should reject zero or negative total duration', () => {
            const resource = new TestBiosignalResource('Test', 'eeg')
            resource.totalDuration = 0
            expect(resource.totalDuration).toBe(0) // stays at default
            expect(Log.error).toHaveBeenCalled()
        })
    })

    describe('viewStart', () => {
        it('should set valid view start', () => {
            const resource = new TestBiosignalResource('Test', 'eeg')
            resource.viewStart = 10
            expect(resource.viewStart).toBe(10)
        })

        it('should clamp negative values to 0', () => {
            const resource = new TestBiosignalResource('Test', 'eeg')
            resource.viewStart = -5
            expect(resource.viewStart).toBe(0)
        })

        it('should clamp to the explored end on a restricted recording', () => {
            const resource = new TestBiosignalResource('Test', 'eeg')
            resource.exploredEnd = 120
            resource.viewStart = 500
            expect(resource.viewStart).toBe(120)
            resource.viewStart = 60
            expect(resource.viewStart).toBe(60)
        })

        it('should not clamp when navigation is unrestricted', () => {
            const resource = new TestBiosignalResource('Test', 'eeg')
            expect(resource.exploredEnd).toBe(-1)
            resource.viewStart = 500
            expect(resource.viewStart).toBe(500)
        })

        it('should move a view start set before the limit was known back to it', () => {
            const resource = new TestBiosignalResource('Test', 'eeg')
            resource.viewStart = 500
            resource.exploredEnd = 0
            expect(resource.viewStart).toBe(0)
        })

        it('should stay unrestricted with a complete trusted interruption table', () => {
            const resource = new TestBiosignalResource('Test', 'eeg')
            resource.setTrustedInterruptions(new Map([[29, 1]]))
            resource.viewStart = 500
            resource.exploredEnd = 0
            expect(resource.exploredEnd).toBe(-1)
            expect(resource.viewStart).toBe(500)
        })
    })

    describe('startTime', () => {
        it('should set and get start time', () => {
            const resource = new TestBiosignalResource('Test', 'eeg')
            const date = new Date('2025-01-01T08:00:00')
            resource.startTime = date
            expect(resource.startTime).toBe(date)
        })

        it('should allow null', () => {
            const resource = new TestBiosignalResource('Test', 'eeg')
            resource.startTime = null
            expect(resource.startTime).toBeNull()
        })
    })

    describe('timebase', () => {
        it('should set and get timebase', () => {
            const resource = new TestBiosignalResource('Test', 'eeg')
            resource.timebase = 30
            expect(resource.timebase).toBe(30)
        })
    })

    describe('timebaseUnit', () => {
        it('should set and get timebase unit', () => {
            const resource = new TestBiosignalResource('Test', 'eeg')
            resource.timebaseUnit = 'mm/s'
            expect(resource.timebaseUnit).toBe('mm/s')
        })
    })

    describe('subject', () => {
        it('should set and get subject', () => {
            const resource = new TestBiosignalResource('Test', 'eeg')
            const subject = { age: 30, weight: 70 }
            resource.subject = subject
            expect(resource.subject).toBe(subject)
        })
    })

    describe('videos', () => {
        it('should set and get videos', () => {
            const resource = new TestBiosignalResource('Test', 'eeg')
            const videos = [{ startTime: 0, endTime: 60, url: 'test.mp4' }] as any
            resource.videos = videos
            expect(resource.videos).toEqual(videos)
            expect(resource.hasVideo).toBe(true)
        })
    })

    describe('filters', () => {
        it('should return a copy of filters', () => {
            const resource = new TestBiosignalResource('Test', 'eeg')
            const filters = resource.filters
            expect(filters).toHaveProperty('highpass')
            expect(filters).toHaveProperty('lowpass')
            expect(filters).toHaveProperty('notch')
            // Verify it's a copy
            filters.highpass = 999
            expect(resource.filters.highpass).not.toBe(999)
        })
    })

    describe('addCursors', () => {
        it('should add cursors', () => {
            const resource = new TestBiosignalResource('Test', 'eeg')
            const cursor = { position: 10, label: 'cursor1' } as any
            resource.addCursors(cursor)
            expect(resource.cursors).toHaveLength(1)
            expect(resource.cursors[0].position).toBe(10)
        })
    })

    describe('addEvents', () => {
        it('should add events and sort by start time', () => {
            const resource = new TestBiosignalResource('Test', 'eeg')
            resource.addEvents(
                { start: 20, duration: 1, type: 'spike', label: 'A', channels: [] } as any,
                { start: 10, duration: 1, type: 'spike', label: 'B', channels: [] } as any,
            )
            expect(resource.events).toHaveLength(2)
            expect(resource.events[0].start).toBe(10)
            expect(resource.events[1].start).toBe(20)
        })

        it('should not add duplicate events', () => {
            const resource = new TestBiosignalResource('Test', 'eeg')
            const event = { id: 'evt-1', start: 10, duration: 1, type: 'spike', label: 'A', channels: [] } as any
            resource.addEvents(event)
            resource.addEvents(event)
            expect(resource.events).toHaveLength(1)
        })

        it('should keep events of one span that differ in class or codes', () => {
            // An unlabelled event is named by its code or class, so those are what tell two such events apart.
            const resource = new TestBiosignalResource('Test', 'eeg')
            const at = { start: 10, duration: 0, type: 'event', label: '', channels: [] }
            resource.addEvents(
                { ...at, id: 'a', class: 'activation', codes: {} } as any,
                { ...at, id: 'b', class: 'technical', codes: {} } as any,
                { ...at, id: 'c', class: 'technical', codes: { hed: 'Eye-blink-artifact' } } as any,
            )
            expect(resource.events.map(e => e.id)).toEqual(['a', 'b', 'c'])
            resource.addEvents({ ...at, id: 'd', class: 'technical', codes: { hed: 'Eye-blink-artifact' } } as any)
            resource.addEvents({ ...at, id: 'e', class: 'activation', codes: [] } as any)
            expect(resource.events).toHaveLength(3)
        })
    })

    describe('removeEvents', () => {
        it('should remove events by id', () => {
            const resource = new TestBiosignalResource('Test', 'eeg')
            resource.addEvents(
                { id: 'evt-1', start: 10, duration: 1, type: 'spike', label: 'A', channels: [] } as any,
                { id: 'evt-2', start: 20, duration: 1, type: 'spike', label: 'B', channels: [] } as any,
            )
            const deleted = resource.removeEvents('evt-1')
            expect(deleted).toHaveLength(1)
            expect(deleted[0].id).toBe('evt-1')
            expect(resource.events).toHaveLength(1)
        })

        it('should remove events by index', () => {
            const resource = new TestBiosignalResource('Test', 'eeg')
            resource.addEvents(
                { id: 'evt-1', start: 10, duration: 1, type: 'spike', label: 'A', channels: [] } as any,
                { id: 'evt-2', start: 20, duration: 1, type: 'spike', label: 'B', channels: [] } as any,
            )
            const deleted = resource.removeEvents(0)
            expect(deleted).toHaveLength(1)
            expect(resource.events).toHaveLength(1)
        })
    })

    describe('annotationsHold', () => {
        const spike = (id: string, start: number) =>
            ({ id, start, duration: 1, type: 'spike', label: id, channels: [] } as any)

        it('locks annotations while held and releases them', () => {
            const resource = new TestBiosignalResource('Test', 'eeg')
            resource.addEvents(spike('evt-1', 10))
            resource.annotationsHold = 'Held for the review.'
            expect(resource.annotationsLocked).toBe(true)
            resource.addEvents(spike('evt-2', 20))
            expect(resource.removeEvents('evt-1')).toEqual([])
            expect(resource.events.map(e => e.id)).toEqual(['evt-1'])
            resource.annotationsHold = null
            expect(resource.annotationsLocked).toBe(false)
            resource.addEvents(spike('evt-2', 20))
            expect(resource.events).toHaveLength(2)
        })

        it('locks no existing annotation', () => {
            const resource = new TestBiosignalResource('Test', 'eeg')
            resource.addEvents(spike('evt-1', 10))
            resource.annotationsHold = 'Held for the review.'
            expect(resource.events[0].locked).toBeFalsy()
        })

        it('announces the change of the lock it makes', () => {
            const resource = new TestBiosignalResource('Test', 'eeg')
            const dispatch = vi.spyOn(resource, 'dispatchPropertyChangeEvent')
            resource.annotationsHold = 'Held for the review.'
            expect(dispatch).toHaveBeenCalledWith('annotationsLocked', true, false)
            dispatch.mockClear()
            // A new reason leaves the lock as it was, so only the hold changes.
            resource.annotationsHold = 'Held for another reason.'
            expect(dispatch.mock.calls.map(call => call[0])).not.toContain('annotationsLocked')
        })

        it('is not released by releasing a hold over a permanent lock', () => {
            const resource = new TestBiosignalResource('Test', 'eeg')
            resource.lockAnnotations()
            resource.annotationsHold = 'Held for the review.'
            resource.annotationsHold = null
            expect(resource.annotationsLocked).toBe(true)
        })
    })

    describe('interruptions', () => {
        it('should set and get interruptions', () => {
            const resource = new TestBiosignalResource('Test', 'eeg')
            resource.interruptions = [{ start: 100, duration: 5 }]
            expect(resource.interruptions).toHaveLength(1)
        })
    })

    describe('getAllRawSignals', () => {
        function withSignal (sr: number, seconds: number) {
            const resource = new TestBiosignalResource('Test', 'eeg')
            const signal = new Float32Array(sr*seconds)
            for (let i = 0; i < signal.length; i++) {
                signal[i] = i
            }
            ;(resource as any)._channels = [{ samplingRate: sr, signal }]
            return resource
        }

        it('returns exactly range*samplingRate samples with no off-by-one at the end', async () => {
            const resource = withSignal(4, 3)
            const res = await resource.getAllRawSignals([0, 3])
            expect(res).not.toBeNull()
            // 12 samples, not 11 — the last sample must not be dropped.
            expect(res!.signals[0].data.length).toBe(12)
            expect(Array.from(res!.signals[0].data)).toEqual(Array.from({ length: 12 }, (_, i) => i))
        })

        it('returns contiguous windows without dropping the seam sample between them', async () => {
            const resource = withSignal(4, 3)
            const first = await resource.getAllRawSignals([0, 1])
            const second = await resource.getAllRawSignals([1, 2])
            expect(Array.from(first!.signals[0].data)).toEqual([0, 1, 2, 3])
            expect(Array.from(second!.signals[0].data)).toEqual([4, 5, 6, 7])
        })
    })

    describe('getAbsoluteTimeAt', () => {
        it('should return relative time when no start time', () => {
            const resource = new TestBiosignalResource('Test', 'eeg')
            const result = resource.getAbsoluteTimeAt(3661) // 1h 1m 1s
            expect(result.date).toBeNull()
            expect(result.day).toBe(1)
            expect(result.hour).toBe(1)
            expect(result.minute).toBe(1)
            expect(result.second).toBe(1)
        })

        it('should return absolute time when start time is set', () => {
            const resource = new TestBiosignalResource('Test', 'eeg')
            resource.startTime = new Date('2025-01-01T08:00:00')
            const result = resource.getAbsoluteTimeAt(3600) // +1 hour
            expect(result.date).toBeInstanceOf(Date)
            expect(result.hour).toBe(9)
        })
    })

    describe('getRelativeTimeAt', () => {
        it('should return relative time components', () => {
            const resource = new TestBiosignalResource('Test', 'eeg')
            const result = resource.getRelativeTimeAt(90061) // 1 day + 1h 1m 1s
            expect(result.days).toBe(1)
            expect(result.hours).toBe(1)
            expect(result.minutes).toBe(1)
            expect(result.seconds).toBe(1)
        })
    })

    describe('getChannelAtYPosition', () => {
        it('should return null for invalid position', () => {
            const resource = new TestBiosignalResource('Test', 'eeg')
            expect(resource.getChannelAtYPosition(-1)).toBeNull()
            expect(resource.getChannelAtYPosition(1.5)).toBeNull()
        })

        it('should return null when no visible channels', () => {
            const resource = new TestBiosignalResource('Test', 'eeg')
            expect(resource.getChannelAtYPosition(0.5)).toBeNull()
        })
    })

    describe('montages', () => {
        it('should set and get montages', () => {
            const resource = new TestBiosignalResource('Test', 'eeg')
            const montages = [{ name: 'montage1' }] as any
            resource.montages = montages
            expect(resource.montages).toEqual(montages)
        })
    })

    describe('setActiveMontage', () => {
        it('should announce the active montage again when its groups or its average are rebuilt', async () => {
            const resource = new TestBiosignalResource('Test', 'eeg')
            const handlers = new Map<string, () => void>()
            const montage = {
                name: 'grouped',
                onPropertyChange: vi.fn((property: string | string[], handler: () => void) => {
                    for (const prop of [property].flat()) {
                        handlers.set(prop, handler)
                    }
                }),
                removeAllEventListeners: vi.fn(),
                stopCachingSignals: vi.fn(),
                updateFilters: vi.fn().mockResolvedValue({ success: true }),
            } as any
            resource.montages = [montage]
            await resource.setActiveMontage('grouped')
            expect(handlers.has('groups')).toBe(true)
            const dispatch = vi.spyOn(resource, 'dispatchPropertyChangeEvent')
            handlers.get('groups')!()
            expect(dispatch).toHaveBeenCalledWith('activeMontage', montage, montage)
            expect(handlers.has('averageExclusions')).toBe(true)
        })
    })

    describe('removeMontage', () => {
        const montage = (name: string) => ({
            destroy: vi.fn().mockResolvedValue(undefined),
            name,
            onPropertyChange: vi.fn(),
            releaseScratch: vi.fn().mockResolvedValue(undefined),
            removeAllEventListeners: vi.fn(),
            stopCachingSignals: vi.fn(),
            updateFilters: vi.fn().mockResolvedValue({ success: true }),
        }) as any

        it('should remove and destroy the montage, showing raw signals if it was active', async () => {
            const resource = new TestBiosignalResource('Test', 'eeg')
            const kept = montage('kept')
            const removed = montage('removed')
            resource.montages = [kept, removed]
            await resource.setActiveMontage('removed')
            expect(await resource.removeMontage('removed')).toBe(true)
            expect(resource.montages).toEqual([kept])
            expect(resource.activeMontage).toBeNull()
            expect(removed.destroy).toHaveBeenCalled()
            expect(kept.destroy).not.toHaveBeenCalled()
        })

        it('should have a montage release its working memory when it stops being the active one', async () => {
            const resource = new TestBiosignalResource('Test', 'eeg')
            const first = montage('first')
            const second = montage('second')
            resource.montages = [first, second]
            await resource.setActiveMontage('first')
            expect(first.releaseScratch).not.toHaveBeenCalled()
            await resource.setActiveMontage('second')
            expect(first.releaseScratch).toHaveBeenCalledTimes(1)
            expect(second.releaseScratch).not.toHaveBeenCalled()
            // A release that fails costs the saving and nothing else.
            second.releaseScratch.mockRejectedValue(new Error('worker gone'))
            await resource.setActiveMontage(null)
            expect(second.releaseScratch).toHaveBeenCalledTimes(1)
            expect(resource.activeMontage).toBeNull()
        })

        it('should keep another active montage and refuse a montage it does not have', async () => {
            const resource = new TestBiosignalResource('Test', 'eeg')
            const kept = montage('kept')
            resource.montages = [kept, montage('removed')]
            await resource.setActiveMontage('kept')
            expect(await resource.removeMontage('removed')).toBe(true)
            expect(resource.activeMontage).toBe(kept)
            expect(await resource.removeMontage('missing')).toBe(false)
        })
    })

    describe('recordMontage', () => {
        it('should set and get record montage', () => {
            const resource = new TestBiosignalResource('Test', 'eeg')
            const montage = { name: 'record' } as any
            resource.recordMontage = montage
            expect(resource.recordMontage).toBe(montage)
        })
    })

    describe('setMemoryManager', () => {
        /** A manager that keeps the rearrange handlers it is given, so a test can run a rearrange. */
        const makeManager = () => {
            const handlers = new Map<string, (moves: unknown[]) => void>()
            return {
                handlers,
                onRearrange: vi.fn((handler: (moves: unknown[]) => void, subscriber: string) => {
                    handlers.set(subscriber, handler)
                }),
                removeRearrangeHandler: vi.fn((subscriber: string) => {
                    handlers.delete(subscriber)
                }),
            }
        }

        it('should set the memory manager', () => {
            const resource = new TestBiosignalResource('Test', 'eeg')
            const manager = makeManager() as any
            resource.setMemoryManager(manager)
            expect((resource as any)._memoryManager).toBe(manager)
        })

        it('keeps the export properties on the signals when a rearrange moves them', () => {
            // Montages set up after the move are given these properties, and stale ones read where the signals were.
            const resource = new TestBiosignalResource('Test', 'eeg')
            const manager = makeManager()
            resource.setMemoryManager(manager as any)
            const props = { buffer: null, bufferStart: 500, data: null, meta: { position: 1 } }
            ;(resource as any)._mutexProps = props
            manager.handlers.get(resource.id)!([{ start: 400, end: 900, delta: -399 }])
            expect((resource as any)._mutexProps).toEqual({ ...props, bufferStart: 101 })
            // A move of another region leaves them where they are.
            manager.handlers.get(resource.id)!([{ start: 900, end: 1200, delta: -300 }])
            expect((resource as any)._mutexProps.bufferStart).toBe(101)
        })

        it('has the manager wait for what a subclass repositions on a rearrange', async () => {
            // The manager holds the buffer seqlock until the handler's promise settles.
            class Following extends TestBiosignalResource {
                followed: unknown[] = []
                protected _followRearrange (moves: unknown[]) {
                    this.followed.push(moves)
                    return Promise.resolve('repositioned')
                }
            }
            const resource = new Following('Test', 'eeg')
            const manager = makeManager()
            resource.setMemoryManager(manager as any)
            const moves = [{ start: 400, end: 900, delta: -399 }]
            const result = (manager.handlers.get(resource.id) as (moves: unknown[]) => unknown)(moves)
            expect(resource.followed).toEqual([moves])
            expect(await result).toBe('repositioned')
        })

        it('stops following the manager it replaces', () => {
            const resource = new TestBiosignalResource('Test', 'eeg')
            const first = makeManager()
            const second = makeManager()
            resource.setMemoryManager(first as any)
            resource.setMemoryManager(second as any)
            expect(first.handlers.has(resource.id)).toBe(false)
            expect(second.handlers.has(resource.id)).toBe(true)
        })
    })

    describe('setHighpassFilter', () => {
        it('should set highpass filter value', async () => {
            const resource = new TestBiosignalResource('Test', 'eeg')
            await resource.setHighpassFilter(1)
            expect(resource.filters.highpass).toBe(1)
        })

        it('should treat null as 0', async () => {
            const resource = new TestBiosignalResource('Test', 'eeg')
            await resource.setHighpassFilter(null)
            expect(resource.filters.highpass).toBe(0)
        })

        it('should reject negative value', async () => {
            const resource = new TestBiosignalResource('Test', 'eeg')
            await resource.setHighpassFilter(-1)
            expect(Log.error).toHaveBeenCalled()
        })
    })

    describe('setLowpassFilter', () => {
        it('should set lowpass filter value', async () => {
            const resource = new TestBiosignalResource('Test', 'eeg')
            await resource.setLowpassFilter(40)
            expect(resource.filters.lowpass).toBe(40)
        })

        it('should reject negative value', async () => {
            const resource = new TestBiosignalResource('Test', 'eeg')
            await resource.setLowpassFilter(-1)
            expect(Log.error).toHaveBeenCalled()
        })
    })

    describe('setNotchFilter', () => {
        it('should set notch filter value', async () => {
            const resource = new TestBiosignalResource('Test', 'eeg')
            await resource.setNotchFilter(50)
            expect(resource.filters.notch).toBe(50)
        })

        it('should reject negative value', async () => {
            const resource = new TestBiosignalResource('Test', 'eeg')
            await resource.setNotchFilter(-1)
            expect(Log.error).toHaveBeenCalled()
        })
    })

    describe('setDefaultSensitivity', () => {
        it('should set sensitivity value', () => {
            const resource = new TestBiosignalResource('Test', 'eeg')
            resource.setDefaultSensitivity(5)
            expect(resource.sensitivity).toBe(5)
        })
    })

    describe('setupCache', () => {
        it('should return null when service is not set', async () => {
            const resource = new TestBiosignalResource('Test', 'eeg')
            const result = await resource.setupCache()
            expect(result).toBeNull()
            expect(Log.error).toHaveBeenCalled()
        })
    })

    describe('setupMutex', () => {
        it('should return null when service is not set', async () => {
            const resource = new TestBiosignalResource('Test', 'eeg')
            const result = await resource.setupMutex()
            expect(result).toBeNull()
            expect(Log.error).toHaveBeenCalled()
        })
    })

    describe('loadAndCacheSignals', () => {
        const makeService = () => ({
            setupCache: vi.fn().mockResolvedValue({ insertSignals: vi.fn() }),
            cacheSignals: vi.fn().mockResolvedValue(true),
        })

        it('should return false when service is not set', async () => {
            const resource = new TestBiosignalResource('Test', 'eeg')
            const result = await resource.loadAndCacheSignals()
            expect(result).toBe(false)
            expect(Log.error).toHaveBeenCalled()
        })

        it('should prepare, set up a cache, and cache signals on the happy path', async () => {
            const resource = new TestBiosignalResource('Test', 'eeg')
            const service = makeService()
            ;(resource as any)._service = service
            const prepareSpy = vi.spyOn(resource, 'prepare')
            const result = await resource.loadAndCacheSignals()
            expect(result).toBe(true)
            expect(prepareSpy).toHaveBeenCalledTimes(1)
            expect(service.setupCache).toHaveBeenCalledTimes(1)
            expect(service.cacheSignals).toHaveBeenCalledTimes(1)
        })

        it('should skip prepare when the resource is already ready', async () => {
            const resource = new TestBiosignalResource('Test', 'eeg')
            const service = makeService()
            ;(resource as any)._service = service
            resource.state = 'ready'
            const prepareSpy = vi.spyOn(resource, 'prepare')
            const result = await resource.loadAndCacheSignals()
            expect(result).toBe(true)
            expect(prepareSpy).not.toHaveBeenCalled()
        })

        it('should skip cache setup when a cache already exists', async () => {
            const resource = new TestBiosignalResource('Test', 'eeg')
            const service = makeService()
            ;(resource as any)._service = service
            ;(resource as any)._cacheProps = { insertSignals: vi.fn() }
            const result = await resource.loadAndCacheSignals()
            expect(result).toBe(true)
            expect(service.setupCache).not.toHaveBeenCalled()
            expect(service.cacheSignals).toHaveBeenCalledTimes(1)
        })

        it('should return false when cache setup fails', async () => {
            const resource = new TestBiosignalResource('Test', 'eeg')
            const service = makeService()
            service.setupCache.mockResolvedValue(null)
            ;(resource as any)._service = service
            const result = await resource.loadAndCacheSignals()
            expect(result).toBe(false)
            expect(service.cacheSignals).not.toHaveBeenCalled()
        })

        it('should return false when preparation fails', async () => {
            const resource = new TestBiosignalResource('Test', 'eeg')
            const service = makeService()
            ;(resource as any)._service = service
            vi.spyOn(resource, 'prepare').mockResolvedValue(false)
            const result = await resource.loadAndCacheSignals()
            expect(result).toBe(false)
            expect(service.setupCache).not.toHaveBeenCalled()
        })

        it('should return false when signal caching fails', async () => {
            const resource = new TestBiosignalResource('Test', 'eeg')
            const service = makeService()
            service.cacheSignals.mockResolvedValue(false)
            ;(resource as any)._service = service
            const result = await resource.loadAndCacheSignals()
            expect(result).toBe(false)
        })
    })

    describe('deactivation', () => {
        /** The handler the resource registered for its own deactivation. */
        const deactivationHandler = () => {
            const call = mockEventBus.addScopedEventListener.mock.calls.find((c: unknown[]) => c[0] === 'deactivate')
            return call?.[1] as () => void
        }

        it('should release the worker of every montage when the recording goes out of view', () => {
            const resource = new TestBiosignalResource('Test', 'eeg')
            const montages = [
                { name: 'a', releaseWorker: vi.fn().mockResolvedValue(undefined) },
                { name: 'b', releaseWorker: vi.fn().mockResolvedValue(undefined) },
            ]
            ;(resource as any)._montages = montages
            ;(resource as any)._isActive = false
            deactivationHandler()()
            expect(montages[0].releaseWorker).toHaveBeenCalledTimes(1)
            expect(montages[1].releaseWorker).toHaveBeenCalledTimes(1)
        })

        it('should keep the workers while the recording is still active', () => {
            const resource = new TestBiosignalResource('Test', 'eeg')
            const montage = { name: 'a', releaseWorker: vi.fn().mockResolvedValue(undefined) }
            ;(resource as any)._montages = [montage]
            ;(resource as any)._isActive = true
            deactivationHandler()()
            expect(montage.releaseWorker).not.toHaveBeenCalled()
        })
    })

    describe('destroy', () => {
        it('should clean up all resources', async () => {
            const resource = new TestBiosignalResource('Test', 'eeg')
            resource.addEvents(
                { id: 'evt-1', start: 10, duration: 1, type: 'spike', label: 'A', channels: [] } as any,
            )
            await resource.destroy()
            expect(resource.channels).toEqual([])
            expect(resource.events).toEqual([])
            expect(resource.activeMontage).toBeNull()
            expect(resource.state).toBe('destroyed')
        })

        // The release walks the montages and hands their ranges to the manager, so it has to run while both are held;
        // emptying them first releases nothing.
        it('should release every montage buffer to the manager before dropping the montages', async () => {
            const resource = new TestBiosignalResource('Test', 'eeg')
            const order: string[] = []
            const makeMontage = (name: string) => ({
                destroy: vi.fn(async () => { order.push(`destroy ${name}`) }),
                name,
                releaseBuffers: vi.fn(async () => { order.push(`release ${name}`) }),
                serviceId: `service-${name}`,
            })
            const a = makeMontage('a')
            const b = makeMontage('b')
            ;(resource as any)._montages = [a, b]
            const manager = {
                release: vi.fn(async () => { order.push('manager') }),
                removeRearrangeHandler: vi.fn(),
            }
            ;(resource as any)._memoryManager = manager
            const service = { destroy: vi.fn().mockResolvedValue(undefined), id: 'service-r', unload: vi.fn() }
            ;(resource as any)._service = service
            await resource.destroy()
            expect(manager.release).toHaveBeenCalledWith('service-a', 'service-b', 'service-r')
            expect(order.indexOf('manager')).toBeLessThan(order.indexOf('destroy a'))
            expect(a.destroy).toHaveBeenCalledTimes(1)
            expect(b.destroy).toHaveBeenCalledTimes(1)
            expect(service.destroy).toHaveBeenCalledTimes(1)
            expect(resource.montages).toEqual([])
            expect(manager.removeRearrangeHandler).toHaveBeenCalledWith(resource.id)
        })

        it('should destroy the remaining montages when one fails to shut down', async () => {
            const resource = new TestBiosignalResource('Test', 'eeg')
            const failing = {
                destroy: vi.fn().mockRejectedValue(new Error('refused')),
                name: 'a',
                releaseBuffers: vi.fn(),
            }
            const other = { destroy: vi.fn().mockResolvedValue(undefined), name: 'b', releaseBuffers: vi.fn() }
            ;(resource as any)._montages = [failing, other]
            await resource.destroy()
            expect(other.destroy).toHaveBeenCalledTimes(1)
            expect(resource.state).toBe('destroyed')
        })
    })

    describe('getAbsoluteTimeAt', () => {
        // The day number was assembled from getDay() — the day of the week — plus fixed 30-day
        // months and 365-day years, so it counted backwards across a Sunday and misplaced every
        // month and year boundary.
        const resourceStartingAt = (start: Date) => {
            const resource = new TestBiosignalResource('Test', 'eeg')
            resource.startTime = start
            return resource
        }

        it('should count days from the recording start', () => {
            // A Saturday, so the following day is a Sunday and getDay() wraps 6 → 0.
            const resource = resourceStartingAt(new Date(2026, 0, 3, 22, 0, 0))
            expect(resource.getAbsoluteTimeAt(0).day).toBe(1)
            expect(resource.getAbsoluteTimeAt(2 * 3600).day).toBe(2)
            expect(resource.getAbsoluteTimeAt(26 * 3600).day).toBe(3)
        })

        it('should count days across a month boundary', () => {
            const resource = resourceStartingAt(new Date(2026, 0, 31, 23, 0, 0))
            expect(resource.getAbsoluteTimeAt(0).day).toBe(1)
            expect(resource.getAbsoluteTimeAt(2 * 3600).day).toBe(2)
        })

        it('should count days across a year boundary', () => {
            const resource = resourceStartingAt(new Date(2026, 11, 31, 23, 0, 0))
            expect(resource.getAbsoluteTimeAt(0).day).toBe(1)
            expect(resource.getAbsoluteTimeAt(2 * 3600).day).toBe(2)
        })

        it('should report the wall-clock time at the requested position', () => {
            const resource = resourceStartingAt(new Date(2026, 0, 3, 22, 30, 15))
            const at = resource.getAbsoluteTimeAt(3600)
            expect(at.hour).toBe(23)
            expect(at.minute).toBe(30)
            expect(at.second).toBe(15)
        })
    })
})
