/**
 * Unit tests for GenericBiosignalEvent class.
 * @package    epicurrents/core
 * @copyright  2025 Sampsa Lohi
 * @license    Apache-2.0
 */

import { Log } from 'scoped-event-log'
import EventBus from '../../src/events/EventBus'
import GenericBiosignalEvent from '../../src/assets/biosignal/components/GenericBiosignalEvent'
import GenericAsset from '../../src/assets/GenericAsset'

// Mock dependencies
vi.mock('scoped-event-log', () => ({
    Log: {
        debug: vi.fn(),
        error: vi.fn(),
        warn: vi.fn(),
    }
}))

vi.mock('../../src/events/EventBus')

vi.mock('../../src/util', () => ({
    deepClone: vi.fn((obj) => {
        if (obj === null || obj === undefined) return obj
        try { return JSON.parse(JSON.stringify(obj)) } catch { return null }
    }),
    safeObjectFrom: vi.fn((obj) => {
        if (!obj) return obj
        const result = Object.assign({}, obj)
        Object.setPrototypeOf(result, null)
        return result
    }),
    settingsColorToRgba: vi.fn((color) => {
        if (typeof color === 'string') return color
        if (Array.isArray(color)) return `rgba(${color.join(',')})`
        return ''
    }),
}))

// Concrete subclass for testing
class TestBiosignalEvent extends GenericBiosignalEvent {
    constructor(
        name: string, start: number, duration: number, label: string,
        options: any = {},
    ) {
        super(name, start, duration, label, options)
    }
}

describe('GenericBiosignalEvent', () => {
    let mockEventBus: any
    let originalWindow: any

    beforeEach(() => {
        (Log.debug as ReturnType<typeof vi.fn>).mockClear()
        ;(Log.error as ReturnType<typeof vi.fn>).mockClear()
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

        originalWindow = global.window
        Object.defineProperty(global, 'window', {
            value: {
                __EPICURRENTS__: {
                    APP: {},
                    EVENT_BUS: mockEventBus,
                    RUNTIME: null,
                }
            } as any,
            writable: true,
        })

        ;(EventBus as MockedClass<typeof EventBus>).mockImplementation(function() { return mockEventBus as any })
    })

    afterEach(() => {
        global.window = originalWindow
    })

    describe('constructor', () => {
        it('should create an event with required properties', () => {
            const event = new TestBiosignalEvent('Spike', 10.5, 0.2, 'spike')
            expect(event.name).toBe('Spike')
            expect(event.start).toBe(10.5)
            expect(event.duration).toBe(0.2)
            expect(event.label).toBe('spike')
            expect(event.class).toBe('event')
        })

        it('should default background to false', () => {
            const event = new TestBiosignalEvent('Test', 0, 1, 'test')
            expect(event.background).toBe(false)
        })

        it('should default channels to empty array', () => {
            const event = new TestBiosignalEvent('Test', 0, 1, 'test')
            expect(event.channels).toEqual([])
        })

        it('should accept optional properties', () => {
            const event = new TestBiosignalEvent('Test', 0, 1, 'test', {
                background: true,
                channels: [0, 1, 'EEG'],
                color: [255, 0, 0, 1],
                opacity: 0.5,
            })
            expect(event.background).toBe(true)
            expect(event.channels).toEqual([0, 1, 'EEG'])
            expect(event.color).toEqual([255, 0, 0, 1])
            expect(event.opacity).toBe(0.5)
        })

        it('should not share a channels array with the options or another event', () => {
            const shared = [] as (number | string)[]
            const first = new TestBiosignalEvent('A', 1, 0, 'a', { channels: shared })
            const second = new TestBiosignalEvent('B', 2, 0, 'b', { channels: shared })
            first.channels = ['Fp1']
            expect(first.channels).toEqual(['Fp1'])
            expect(second.channels).toEqual([])
            expect(shared).toEqual([])
        })

        it('should set a colour and an opacity on an event created without them', () => {
            const event = new TestBiosignalEvent('A', 1, 0, 'a')
            event.color = [255, 0, 0, 1]
            event.opacity = 0.5
            expect(event.color).toEqual([255, 0, 0, 1])
            expect(event.opacity).toBe(0.5)
        })
    })

    describe('labelFromTemplate', () => {
        // An event's own `value` is its time span, so a template's value has to become the label
        // here or it is lost by the time the event exists. Four modules build their events through
        // this, so a regression takes the visible text off every one of them at once.
        it('should prefer an explicit label', () => {
            expect(GenericBiosignalEvent.labelFromTemplate(
                { class: 'event', priority: 400, value: 'raw', label: 'Shown' } as never
            )).toBe('Shown')
        })

        it('should fall back to the value when no label is given', () => {
            expect(GenericBiosignalEvent.labelFromTemplate(
                { class: 'event', priority: 400, value: 'Evaluate this part' } as never
            )).toBe('Evaluate this part')
        })

        it('should join an array value', () => {
            expect(GenericBiosignalEvent.labelFromTemplate(
                { class: 'event', priority: 400, value: ['a', 'b'] } as never
            )).toBe('a, b')
        })

        it('should render a null or absent value as empty', () => {
            expect(GenericBiosignalEvent.labelFromTemplate(
                { class: 'event', priority: 400, value: null } as never
            )).toBe('')
            expect(GenericBiosignalEvent.labelFromTemplate(
                { class: 'event', priority: 400 } as never
            )).toBe('')
        })

        it('should stringify a non-string value rather than dropping it', () => {
            expect(GenericBiosignalEvent.labelFromTemplate(
                { class: 'event', priority: 400, value: 42 } as never
            )).toBe('42')
        })
    })

    describe('property setters', () => {
        it('should set background', () => {
            const event = new TestBiosignalEvent('Test', 0, 1, 'test')
            event.background = true
            expect(event.background).toBe(true)
        })

        it('should set channels', () => {
            const event = new TestBiosignalEvent('Test', 0, 1, 'test')
            event.channels = [0, 2, 4]
            expect(event.channels).toEqual([0, 2, 4])
        })

        it('should set class', () => {
            const event = new TestBiosignalEvent('Test', 0, 1, 'test')
            event.class = 'marker' as any
            expect(event.class).toBe('marker')
        })

        it('should set duration', () => {
            const event = new TestBiosignalEvent('Test', 0, 1, 'test')
            event.duration = 2.5
            expect(event.duration).toBe(2.5)
        })

        it('should set start', () => {
            const event = new TestBiosignalEvent('Test', 0, 1, 'test')
            event.start = 5.0
            expect(event.start).toBe(5.0)
        })

        it('should set color and dispatch appearance-changed', () => {
            const event = new TestBiosignalEvent('Test', 0, 1, 'test', {
                color: [255, 0, 0, 1] as [number, number, number, number],
            })
            event.color = [0, 255, 0, 1]
            expect(event.color).toEqual([0, 255, 0, 1])
            expect(mockEventBus.dispatchScopedEvent).toHaveBeenCalled()
        })

        it('should set opacity and dispatch appearance-changed', () => {
            const event = new TestBiosignalEvent('Test', 0, 1, 'test', {
                opacity: 0.5,
            })
            event.opacity = 0.8
            expect(event.opacity).toBe(0.8)
            expect(mockEventBus.dispatchScopedEvent).toHaveBeenCalled()
        })
    })

    describe('serialize', () => {
        it('should serialize all event properties', () => {
            const event = new TestBiosignalEvent('Spike', 10, 0.5, 'spike', {
                background: true,
                channels: [0, 1],
                color: 'red',
                opacity: 0.7,
            })
            const serialized = event.serialize()
            expect(serialized.background).toBe(true)
            expect(serialized.channels).toEqual([0, 1])
            expect(serialized.duration).toBe(0.5)
            expect(serialized.start).toBe(10)
            expect(serialized.opacity).toBe(0.7)
        })

        it('should use nullIfEmpty for channels', () => {
            const event = new TestBiosignalEvent('Test', 0, 1, 'test')
            const serialized = event.serialize({ nullIfEmpty: ['channels'] })
            expect(serialized.channels).toBeNull()
        })

        it('should return empty array for channels without nullIfEmpty', () => {
            const event = new TestBiosignalEvent('Test', 0, 1, 'test')
            const serialized = event.serialize()
            expect(serialized.channels).toEqual([])
        })

        it('should use nullIfEmpty for color', () => {
            const event = new TestBiosignalEvent('Test', 0, 1, 'test')
            const serialized = event.serialize({ nullIfEmpty: ['color'] })
            expect(serialized.color).toBeNull()
        })
    })

    describe('coded events', () => {
        it('exposes the shared vocabulary in four categories', () => {
            expect(Object.keys(GenericBiosignalEvent.CODED_EVENTS)).toEqual(['TECHNICAL', 'INTERVENTION', 'OBSERVATION', 'ENVIRONMENT'])
            expect(GenericBiosignalEvent.CODED_EVENTS.TECHNICAL.CALIBRATION.code).toBe('BIO_TECH_CALIBRATION')
        })

        it('is searched through a subclass without the subclass declaring anything', () => {
            expect(TestBiosignalEvent.getEventForCode('BIO_OBS_LOC_ALERT')?.name).toBe('Alert')
            expect(TestBiosignalEvent.getEventForLabel('impedance check')?.code).toBe('BIO_TECH_IMPEDANCE')
            expect(TestBiosignalEvent.getEventForLabel('no such term')).toBeNull()
        })

        it('carries the event class a term is created with', () => {
            expect(GenericBiosignalEvent.getEventForCode('BIO_TECH_TRIGGER')?.class).toBe('trigger')
            expect(GenericBiosignalEvent.getEventForCode('BIO_INT_MEDICATION')?.class).toBe('event')
            expect(GenericBiosignalEvent.getEventForCode('BIO_TECH_PAUSE')?.class).toBe('technical')
        })

        it('returns the same live table on every access', () => {
            expect(GenericBiosignalEvent.CODED_EVENTS).toBe(GenericBiosignalEvent.CODED_EVENTS)
            expect(TestBiosignalEvent.CODED_EVENTS.TECHNICAL).toBe(GenericBiosignalEvent.CODED_EVENTS.TECHNICAL)
        })

        it('keeps a term from being replaced through the table', () => {
            const technical = GenericBiosignalEvent.CODED_EVENTS.TECHNICAL
            expect(() => {
                technical.CALIBRATION = { code: 'X', name: 'X' }
            }).toThrow()
            expect(() => {
                technical.CALIBRATION.code = 'X'
            }).toThrow()
            expect(technical.CALIBRATION.code).toBe('BIO_TECH_CALIBRATION')
        })

        it('extends a shared category through a subclass into the shared table', () => {
            TestBiosignalEvent.extendEvents('OBSERVATION', {
                TEST_ONLY: { code: 'BIO_OBS_TEST_ONLY', name: 'Test only observation' },
            })
            expect(GenericBiosignalEvent.getEventForCode('BIO_OBS_TEST_ONLY')?.name).toBe('Test only observation')
        })

        it('refuses to extend a category no class declares', () => {
            expect(() => TestBiosignalEvent.extendEvents('NOWHERE', {
                X: { code: 'BIO_X', name: 'X' },
            })).toThrow(/Category 'NOWHERE' does not exist/)
        })

        it('refuses to overwrite an existing term', () => {
            expect(() => TestBiosignalEvent.extendEvents('TECHNICAL', {
                CALIBRATION: { code: 'BIO_TECH_CALIBRATION', name: 'Again' },
            })).toThrow(/already exists/)
        })

        it('adds a crosswalk code once and keeps the first', () => {
            TestBiosignalEvent.addStandardEventCodes('test-standard', { TECHNICAL: { CALIBRATION: 'T-1' } })
            expect(GenericBiosignalEvent.getEventForCode('T-1', 'test-standard')?.code).toBe('BIO_TECH_CALIBRATION')
            TestBiosignalEvent.addStandardEventCodes('test-standard', { TECHNICAL: { CALIBRATION: 'T-2' } })
            expect(GenericBiosignalEvent.CODED_EVENTS.TECHNICAL.CALIBRATION.standardCodes?.['test-standard']).toBe('T-1')
            expect(Log.warn).toHaveBeenCalled()
        })
    })
})
