/**
 * Unit tests for GenericAnnotation class.
 * @package    epicurrents/core
 * @copyright  2025 Sampsa Lohi
 * @license    Apache-2.0
 */

import { Log } from 'scoped-event-log'
import EventBus from '../../src/events/EventBus'
import GenericAnnotation from '../../src/assets/annotation/GenericAnnotation'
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

// Create a concrete implementation for testing
class TestAnnotation extends GenericAnnotation {
    constructor(
        name: string,
        value: boolean | number | number[] | string | string[] | null,
        type: string,
        options?: any,
    ) {
        super(name, value, type, options)
    }
}

describe('GenericAnnotation', () => {
    let mockEventBus: any
    let mockApp: any
    let originalWindow: any

    beforeEach(() => {
        if (Log.debug) (Log.debug as ReturnType<typeof vi.fn>).mockClear()
        if (Log.error) (Log.error as ReturnType<typeof vi.fn>).mockClear()
        if (Log.warn) (Log.warn as ReturnType<typeof vi.fn>).mockClear()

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
                    RUNTIME: null,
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

    describe('constructor', () => {
        it('should create annotation with required parameters', () => {
            const annotation = new TestAnnotation('test-name', 'test-value', 'test-type')
            expect(annotation.name).toBe('test-name')
            expect(annotation.value).toBe('test-value')
            expect(annotation.type).toBe('test-type')
        })

        it('should use defaults for optional parameters', () => {
            const annotation = new TestAnnotation('test', 'value', 'type')
            expect(annotation.annotator).toBe('')
            expect(annotation.class).toBe('event')
            expect(annotation.codes).toEqual({})
            // No label was supplied, so the value stands in for it.
            expect(annotation.label).toBe('value')
            expect(annotation.priority).toBe(0)
            expect(annotation.text).toBe('')
            expect(annotation.visible).toBe(true)
        })

        it('should accept optional parameters', () => {
            const annotation = new TestAnnotation('test', 'value', 'type', {
                annotator: 'Dr. Smith',
                class: 'event',
                codes: { icd: 'G40' },
                label: 'Seizure',
                priority: 5,
                text: 'Some text',
                visible: false,
            })
            expect(annotation.annotator).toBe('Dr. Smith')
            expect(annotation.codes).toEqual({ icd: 'G40' })
            expect(annotation.label).toBe('Seizure')
            expect(annotation.priority).toBe(5)
            expect(annotation.text).toBe('Some text')
            expect(annotation.visible).toBe(false)
        })
    })

    describe('property getters/setters', () => {
        let annotation: TestAnnotation

        beforeEach(() => {
            annotation = new TestAnnotation('test', 'value', 'type')
            mockEventBus.dispatchScopedEvent.mockClear()
        })

        it('should set and get annotator', () => {
            annotation.annotator = 'Dr. Jones'
            expect(annotation.annotator).toBe('Dr. Jones')
        })

        it('should set and get class', () => {
            annotation.class = 'event'
            expect(annotation.class).toBe('event')
        })

        it('should set and get codes', () => {
            annotation.codes = { test: 123 }
            expect(annotation.codes).toEqual({ test: 123 })
        })

        it('should set and get priority', () => {
            annotation.priority = 10
            expect(annotation.priority).toBe(10)
        })

        it('should set and get text', () => {
            annotation.text = 'new text'
            expect(annotation.text).toBe('new text')
        })

        it('should set and get type', () => {
            annotation.type = 'new-type'
            expect(annotation.type).toBe('new-type')
        })

        it('should set and get value', () => {
            annotation.value = 42
            expect(annotation.value).toBe(42)
        })

        it('should set and get visible', () => {
            annotation.visible = false
            expect(annotation.visible).toBe(false)
        })
    })

    describe('label getter fallback', () => {
        it('should return label when set', () => {
            const annotation = new TestAnnotation('test', 'value', 'type', { label: 'My Label' })
            expect(annotation.label).toBe('My Label')
        })

        it('should return empty string when label is empty string', () => {
            const annotation = new TestAnnotation('test', 'value', 'type', { label: '' })
            expect(annotation.label).toBe('')
        })

        it('should render the value when no label was given', () => {
            const annotation = new TestAnnotation('test', 42, 'type')
            expect(annotation.label).toBe('42')
        })

        it('should join array values for label fallback', () => {
            const annotation = new TestAnnotation('test', ['a', 'b', 'c'], 'type')
            expect(annotation.label).toBe('a, b, c')
        })

        it('should render a null value as empty rather than the word null', () => {
            const annotation = new TestAnnotation('test', null, 'type')
            expect(annotation.label).toBe('')
        })

        it('should keep an explicitly empty label distinct from an absent one', () => {
            const blank = new TestAnnotation('test', 'value', 'type', { label: '' })
            const absent = new TestAnnotation('test', 'value', 'type')
            expect(blank.label).toBe('')
            expect(absent.label).toBe('value')
        })

        it('should set a label on an annotation given none', () => {
            const annotation = new TestAnnotation('test', 'value', 'type')
            annotation.label = 'Named'
            expect(annotation.label).toBe('Named')
        })
    })

    describe('serialize', () => {
        it('should serialize with default options', () => {
            const annotation = new TestAnnotation('test-name', 'test-value', 'test-type', {
                annotator: 'tester',
                class: 'event',
                codes: { a: 1 },
                label: 'Test',
                priority: 3,
                text: 'details',
            })
            const result = annotation.serialize()
            expect(result).toEqual({
                annotator: 'tester',
                class: 'event',
                codes: { a: 1 },
                label: 'Test',
                locked: false,
                name: 'test-name',
                priority: 3,
                text: 'details',
                type: 'test-type',
                value: 'test-value',
                visible: true,
            })
        })

        it('should apply nullIfEmpty options', () => {
            const annotation = new TestAnnotation('test', '', 'type', {
                annotator: '',
                label: '',
                text: '',
            })
            const result = annotation.serialize({
                nullIfEmpty: ['annotator', 'value', 'text'],
            })
            expect(result.annotator).toBeNull()
            expect(result.value).toBeNull()
            expect(result.text).toBeNull()
        })

        it('should not null non-empty values with nullIfEmpty', () => {
            const annotation = new TestAnnotation('test', 'has-value', 'type', {
                annotator: 'someone',
            })
            const result = annotation.serialize({
                nullIfEmpty: ['annotator', 'value'],
            })
            expect(result.annotator).toBe('someone')
            expect(result.value).toBe('has-value')
        })
    })

    describe('static getEventForCode', () => {
        it('should return null when no coded events exist', () => {
            expect(GenericAnnotation.getEventForCode('test-code')).toBeNull()
        })
    })

    describe('static getEventForLabel', () => {
        it('should return null when no coded events exist', () => {
            expect(GenericAnnotation.getEventForLabel('test-label')).toBeNull()
        })
    })

    describe('class-aware coded event statics', () => {
        const OWN = {
            OWN_CATEGORY: {
                FIRST: { code: 'OWN_FIRST', name: 'First own term', standardCodes: { other: 'O-1' } },
            },
        }
        class CodedAnnotation extends TestAnnotation {
            static get CODED_EVENTS () {
                return OWN
            }
        }

        it('searches the table of the class it is called on', () => {
            expect(CodedAnnotation.getEventForCode('OWN_FIRST')?.name).toBe('First own term')
            expect(CodedAnnotation.getEventForCode('O-1', 'other')?.code).toBe('OWN_FIRST')
            expect(CodedAnnotation.getEventForLabel('first OWN term')?.code).toBe('OWN_FIRST')
            expect(GenericAnnotation.getEventForCode('OWN_FIRST')).toBeNull()
        })

        it('extends the table of the class it is called on', () => {
            CodedAnnotation.extendEvents('OWN_CATEGORY', { SECOND: { code: 'OWN_SECOND', name: 'Second' } })
            expect(OWN.OWN_CATEGORY).toHaveProperty('SECOND')
            expect(GenericAnnotation.CODED_EVENTS).not.toHaveProperty('OWN_CATEGORY')
        })

        it('refuses a category nothing declares rather than failing on undefined', () => {
            expect(() => GenericAnnotation.extendEvents('MISSING', { X: { code: 'X', name: 'X' } }))
                .toThrow(/Category 'MISSING' does not exist/)
        })

        it('reports a missing category or term when adding standard codes', () => {
            CodedAnnotation.addStandardEventCodes('other', { MISSING: { X: 'x' }, OWN_CATEGORY: { NOPE: 'n' } })
            expect(Log.warn).toHaveBeenCalledTimes(2)
        })
    })
})
