/**
 * Unit tests for GenericBiosignalMontage class.
 * @package    epicurrents/core
 * @copyright  2025 Sampsa Lohi
 * @license    Apache-2.0
 */

import { Log } from 'scoped-event-log'
import EventBus from '../../src/events/EventBus'
import GenericBiosignalMontage from '../../src/assets/biosignal/components/GenericBiosignalMontage'
import GenericAsset from '../../src/assets/GenericAsset'

vi.mock('scoped-event-log', () => ({
    Log: { debug: vi.fn(), error: vi.fn(), warn: vi.fn() }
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
}))

vi.mock('../../src/util/signal', () => ({
    calculateSignalOffsets: vi.fn(),
    combineAllSignalParts: vi.fn((...parts: any[]) => parts),
    combineSignalParts: vi.fn().mockReturnValue(false),
    isContinuousSignal: vi.fn().mockReturnValue(false),
    mapMontageChannels: vi.fn().mockReturnValue([]),
    shouldDisplayChannel: vi.fn().mockReturnValue(true),
}))

vi.mock('../../src/util/constants', () => ({
    NUMERIC_ERROR_VALUE: -1,
}))

vi.mock('asymmetric-io-mutex', () => ({
    MutexExportProperties: {},
}))

vi.mock('../../src/assets/biosignal/service/MontageService', () => ({
    default: vi.fn().mockImplementation(function() {
        return {
            destroy: vi.fn().mockResolvedValue(undefined),
            id: 'mock-service-id',
            getSignals: vi.fn().mockResolvedValue(null),
            remapChannels: vi.fn().mockResolvedValue(true),
            setFilters: vi.fn().mockResolvedValue({ success: true }),
            setInterruptions: vi.fn(),
            setupWorker: vi.fn(),
            setupMontageWithCache: vi.fn().mockResolvedValue(true),
            setupMontageWithInputMutex: vi.fn().mockResolvedValue(true),
            setupMontageWithSharedWorker: vi.fn().mockResolvedValue(true),
            unload: vi.fn().mockResolvedValue(undefined),
        }
    }),
}))

class TestBiosignalMontage extends GenericBiosignalMontage {
    constructor(
        name: string, recording: any, setup: any,
        template?: any, manager?: any, config?: any,
    ) {
        super(name, recording, setup, template, manager, config)
    }
}

/** A montage whose channels are the names of its config's channels, as a concrete montage maps them. */
class GroupedTestMontage extends TestBiosignalMontage {
    mapChannels () {
        this.channels = ((this._config?.channels || []) as any[]).map(c => ({
            addEventListener: vi.fn(),
            name: c.name,
            removeAllEventListeners: vi.fn(),
        }) as any)
        return this.channels
    }
}

const chan = (name: string, laterality: string) => ({
    active: name.split('-')[0], label: name, laterality, modality: 'eeg', name, reference: [name.split('-')[1]],
    unit: 'uV',
})
const GROUPED = {
    description: '',
    electrodes: [],
    groups: [
        { channels: [chan('fp1-f7', 's'), chan('f7-t7', 's')], laterality: 's', name: 'temporal' },
        { channels: [chan('fp2-f8', 'd'), chan('f8-t8', 'd')], laterality: 'd', name: 'temporal' },
        { channels: [chan('fz-cz', 'z')], laterality: 'z', name: 'midline' },
    ],
    label: 'Grouped',
    layout: [{ name: 'temporal', primary: true }, 'midline', { name: 'temporal', secondary: true }],
    name: 'grouped',
    reference: { common: false, description: '', label: '', type: '', unit: 'uV' },
}
const channelNames = (montage: GenericBiosignalMontage) => montage.channels.map(c => c.name)

describe('GenericBiosignalMontage', () => {
    let mockEventBus: any
    let mockRecording: any
    let mockSetup: any
    let originalWindow: any

    beforeEach(() => {
        (Log.error as ReturnType<typeof vi.fn>).mockClear()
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

        mockRecording = {
            modality: 'eeg',
            totalDuration: 100,
            filters: { bandreject: [], highpass: 0, lowpass: 0, notch: 0 },
            getInterruptions: vi.fn().mockReturnValue([]),
        }

        mockSetup = {
            channels: [],
            derivations: [],
        }

        originalWindow = global.window
        Object.defineProperty(global, 'window', {
            value: {
                __EPICURRENTS__: { APP: {}, EVENT_BUS: mockEventBus, RUNTIME: null }
            } as any,
            writable: true,
        })

        ;(EventBus as MockedClass<typeof EventBus>).mockImplementation(function() { return mockEventBus as any })
    })

    afterEach(() => {
        global.window = originalWindow
    })

    describe('constructor', () => {
        it('should create a montage with name, recording, and setup', () => {
            const montage = new TestBiosignalMontage('Test Montage', mockRecording, mockSetup)
            expect(montage.name).toBe('Test Montage')
            expect(montage.modality).toBe('eeg')
            expect(montage.label).toBe('Test Montage')
            expect(montage.recording).toBe(mockRecording)
            expect(montage.setup).toBe(mockSetup)
        })

        it('should use config label if provided', () => {
            const montage = new TestBiosignalMontage(
                'Montage', mockRecording, mockSetup,
                undefined, undefined, { label: 'Custom Label' },
            )
            expect(montage.label).toBe('Custom Label')
        })

        it('should call setupChannels when template provided', () => {
            const template = { reference: { common: true, label: 'Avg', type: 'average' } }
            const montage = new TestBiosignalMontage(
                'Montage', mockRecording, mockSetup, template,
            )
            expect(montage.config).toBe(template)
            expect(montage.hasCommonReference).toBe(true)
        })
    })

    describe('label setter', () => {
        it('should set label', () => {
            const montage = new TestBiosignalMontage('M', mockRecording, mockSetup)
            montage.label = 'New Label'
            expect(montage.label).toBe('New Label')
        })
    })

    describe('hasCommonReference', () => {
        it('should return false when no reference', () => {
            const montage = new TestBiosignalMontage('M', mockRecording, mockSetup)
            expect(montage.hasCommonReference).toBe(false)
        })
    })

    describe('referenceLabel', () => {
        it('should return empty string when no reference', () => {
            const montage = new TestBiosignalMontage('M', mockRecording, mockSetup)
            expect(montage.referenceLabel).toBe('')
        })

        it('should return label from reference', () => {
            const template = { reference: { common: true, label: 'AVG', type: 'average' } }
            const montage = new TestBiosignalMontage('M', mockRecording, mockSetup, template)
            expect(montage.referenceLabel).toBe('AVG')
        })
    })

    describe('filters', () => {
        it('should combine local and recording filters', () => {
            const montage = new TestBiosignalMontage('M', mockRecording, mockSetup)
            const filters = montage.filters
            expect(filters).toHaveProperty('highpass')
            expect(filters).toHaveProperty('lowpass')
            expect(filters).toHaveProperty('notch')
            expect(filters).toHaveProperty('bandreject')
        })
    })

    describe('serviceId', () => {
        it('should return the service id', () => {
            const montage = new TestBiosignalMontage('M', mockRecording, mockSetup)
            expect(montage.serviceId).toBe('mock-service-id')
        })
    })

    describe('highlights', () => {
        it('should add highlight context', () => {
            const montage = new TestBiosignalMontage('M', mockRecording, mockSetup)
            const result = montage.addHighlightContext('markers', { data: [] })
            expect(result).toBe(true)
        })

        it('should reject duplicate highlight context', () => {
            const montage = new TestBiosignalMontage('M', mockRecording, mockSetup)
            montage.addHighlightContext('markers', { data: [] })
            const result = montage.addHighlightContext('markers', { data: [] })
            expect(result).toBe(false)
            expect(Log.error).toHaveBeenCalled()
        })

        it('should remove all highlights', () => {
            const montage = new TestBiosignalMontage('M', mockRecording, mockSetup)
            montage.addHighlightContext('a', {})
            montage.addHighlightContext('b', {})
            montage.removeAllHighlights()
            expect(Object.keys(montage.highlights)).toHaveLength(0)
        })
    })

    describe('getInterruptions', () => {
        it('should delegate to recording', () => {
            const montage = new TestBiosignalMontage('M', mockRecording, mockSetup)
            montage.getInterruptions()
            expect(mockRecording.getInterruptions).toHaveBeenCalled()
        })
    })

    describe('resetSignalCache', () => {
        it('should clear cached signals', async () => {
            const montage = new TestBiosignalMontage('M', mockRecording, mockSetup)
            await montage.resetSignalCache()
            expect(montage.cacheStatus.signals).toEqual([])
            expect(montage.cacheStatus.start).toBe(0)
            expect(montage.cacheStatus.end).toBe(0)
        })
    })

    describe('setupChannels', () => {
        it('should set config and reference', () => {
            const montage = new TestBiosignalMontage('M', mockRecording, mockSetup)
            const template = {
                reference: { common: true, label: 'REF', type: 'linked', description: 'Linked ears' },
            }
            montage.setupChannels(template as any)
            expect(montage.config).toBe(template)
            expect(montage.hasCommonReference).toBe(true)
            expect(montage.referenceLabel).toBe('REF')
        })

        it('should set reference to null when not common', () => {
            const montage = new TestBiosignalMontage('M', mockRecording, mockSetup)
            montage.setupChannels({ reference: { common: false } } as any)
            expect(montage.reference).toBeNull()
        })
    })

    describe('trend registry', () => {
        /** Build a stub trend that just records cancellation calls. */
        const makeTrend = (name: string) => ({
            name,
            label: name,
            cancelTrendComputation: vi.fn(),
        }) as any

        it('addTrend should register a trend and expose it via getTrend / trends', () => {
            const montage = new TestBiosignalMontage('M', mockRecording, mockSetup)
            const trend = makeTrend('aeeg-default')
            const ok = montage.addTrend(trend)
            expect(ok).toBe(true)
            expect(montage.getTrend('aeeg-default')).toBe(trend)
            expect(Object.keys(montage.trends)).toEqual(['aeeg-default'])
        })

        it('addTrend should reject duplicates with the same name', () => {
            const montage = new TestBiosignalMontage('M', mockRecording, mockSetup)
            montage.addTrend(makeTrend('aeeg-default'))
            const dup = montage.addTrend(makeTrend('aeeg-default'))
            expect(dup).toBe(false)
            expect(Log.error).toHaveBeenCalled()
        })

        it('getTrend should return null for missing names', () => {
            const montage = new TestBiosignalMontage('M', mockRecording, mockSetup)
            expect(montage.getTrend('does-not-exist')).toBeNull()
        })

        it('removeTrend should cancel computation, drop the trend, and return true', () => {
            const montage = new TestBiosignalMontage('M', mockRecording, mockSetup)
            const trend = makeTrend('aeeg-default')
            montage.addTrend(trend)
            const ok = montage.removeTrend('aeeg-default')
            expect(ok).toBe(true)
            expect(trend.cancelTrendComputation).toHaveBeenCalled()
            expect(montage.getTrend('aeeg-default')).toBeNull()
        })

        it('removeTrend should return false for an unknown name', () => {
            const montage = new TestBiosignalMontage('M', mockRecording, mockSetup)
            expect(montage.removeTrend('nope')).toBe(false)
            expect(Log.error).toHaveBeenCalled()
        })

        it('removeAllTrends should cancel every trend and clear the registry', () => {
            const montage = new TestBiosignalMontage('M', mockRecording, mockSetup)
            const a = makeTrend('a')
            const b = makeTrend('b')
            montage.addTrend(a)
            montage.addTrend(b)
            montage.removeAllTrends()
            expect(a.cancelTrendComputation).toHaveBeenCalled()
            expect(b.cancelTrendComputation).toHaveBeenCalled()
            expect(Object.keys(montage.trends)).toHaveLength(0)
        })

        it('removeAllTrends should be a no-op when no trends are registered', () => {
            const montage = new TestBiosignalMontage('M', mockRecording, mockSetup)
            expect(() => montage.removeAllTrends()).not.toThrow()
        })

        it('service getter should return the (mocked) montage service', () => {
            const montage = new TestBiosignalMontage('M', mockRecording, mockSetup)
            expect(montage.service.id).toBe('mock-service-id')
        })
    })

    describe('grouped templates', () => {
        const build = (config?: any) => {
            const montage = new GroupedTestMontage('M', mockRecording, mockSetup, GROUPED, undefined, config)
            montage.mapChannels()
            return montage
        }

        it('should expand a grouped template into the config in the configured side order', () => {
            const left = build()
            expect(left.sideOrder).toBe('left')
            expect((left.config as any).layout).toEqual([2, 1, 2])
            expect(channelNames(left)).toEqual(['fp1-f7', 'f7-t7', 'fz-cz', 'fp2-f8', 'f8-t8'])
            const right = build({ sideOrder: 'right' })
            expect(channelNames(right)).toEqual(['fp2-f8', 'f8-t8', 'fz-cz', 'fp1-f7', 'f7-t7'])
        })

        it('should list its groups in display order', () => {
            expect(build().groups.map(g => `${g.laterality}:${g.name}:${g.enabled}`))
                .toEqual(['s:temporal:true', 'z:midline:true', 'd:temporal:true'])
        })

        it('should rebuild its channels when the side order changes', async () => {
            const montage = build()
            const discarded = [...montage.channels]
            expect(await montage.setSideOrder('right')).toBe(true)
            expect(montage.sideOrder).toBe('right')
            expect(channelNames(montage)).toEqual(['fp2-f8', 'f8-t8', 'fz-cz', 'fp1-f7', 'f7-t7'])
            expect(montage.service.remapChannels).toHaveBeenCalledTimes(1)
            expect(montage.service.setFilters).toHaveBeenCalled()
            for (const old of discarded) {
                expect(old.removeAllEventListeners).toHaveBeenCalled()
            }
            expect(await montage.setSideOrder('right')).toBe(false)
            expect(montage.service.remapChannels).toHaveBeenCalledTimes(1)
        })

        it('should hide and show groups, and reset them', async () => {
            const montage = build()
            expect(await montage.setGroupEnabled('temporal', false, 'd')).toBe(true)
            expect(channelNames(montage)).toEqual(['fp1-f7', 'f7-t7', 'fz-cz'])
            expect(montage.groups.find(g => g.laterality === 'd')?.enabled).toBe(false)
            expect(await montage.setGroupEnabled('temporal', false, 'd')).toBe(false)
            expect(await montage.setGroupEnabled('midline', false)).toBe(true)
            expect(channelNames(montage)).toEqual(['fp1-f7', 'f7-t7'])
            expect(await montage.setGroupEnabled('temporal', true)).toBe(true)
            expect(channelNames(montage)).toEqual(['fp1-f7', 'f7-t7', 'fp2-f8', 'f8-t8'])
            expect(await montage.resetGroups()).toBe(true)
            expect(channelNames(montage)).toEqual(['fp1-f7', 'f7-t7', 'fz-cz', 'fp2-f8', 'f8-t8'])
            expect(await montage.resetGroups()).toBe(false)
        })

        it('should lay a rebuilt montage out with the spacing it was last given', async () => {
            const { calculateSignalOffsets } = await import('../../src/util/signal')
            const montage = build()
            montage.setChannelLayout({ channelSpacing: 2, groupSpacing: 3 })
            ;(calculateSignalOffsets as ReturnType<typeof vi.fn>).mockClear()
            await montage.setSideOrder('right')
            expect(calculateSignalOffsets).toHaveBeenCalledWith(montage.channels, expect.objectContaining({
                channelSpacing: 2, groupSpacing: 3, layout: [2, 1, 2],
            }))
        })

        it('should refuse a group the template does not place', async () => {
            const montage = build()
            expect(await montage.setGroupEnabled('nothing', false)).toBe(false)
            expect(montage.service.remapChannels).not.toHaveBeenCalled()
        })

        it('should keep its channels and state when the worker refuses the remap', async () => {
            const montage = build()
            const config = montage.config
            const channels = [...montage.channels]
            ;(montage.service.remapChannels as ReturnType<typeof vi.fn>).mockResolvedValue(false)
            expect(await montage.setSideOrder('right')).toBe(false)
            expect(montage.sideOrder).toBe('left')
            expect(await montage.setGroupEnabled('midline', false)).toBe(false)
            expect(montage.groups.every(g => g.enabled)).toBe(true)
            expect(montage.config).toBe(config)
            expect(montage.channels).toEqual(channels)
        })

        it('should have no groups and rebuild nothing when built from a flat template', async () => {
            const flat = { channels: [chan('fz-cz', 'z')], layout: [1], reference: { common: false } }
            const montage = new GroupedTestMontage('M', mockRecording, mockSetup, flat)
            expect(montage.groups).toEqual([])
            expect(await montage.setGroupEnabled('midline', false)).toBe(false)
            expect(await montage.setSideOrder('right')).toBe(false)
            expect(montage.sideOrder).toBe('right')
            expect(montage.service.remapChannels).not.toHaveBeenCalled()
        })

        it('should resolve average references and leave electrodes out of the average at run time', async () => {
            const avg = (name: string) => ({
                active: name, label: name, laterality: '', modality: 'eeg', name, reference: { type: 'average' },
                unit: 'uV',
            })
            const flat = { channels: [avg('fp1'), avg('fp2'), avg('cz')], layout: [3], name: 'avg', reference: null }
            const montage = new GroupedTestMontage('M', mockRecording, mockSetup, flat)
            const referenceOf = () => ((montage.config as any).channels as any[]).map(c => c.reference)
            expect(montage.averageElectrodes).toEqual(['fp1', 'fp2', 'cz'])
            expect(referenceOf()[0]).toEqual(['fp1', 'fp2', 'cz'])
            expect(await montage.setAverageExclusions(['fp2', 'o1'])).toBe(true)
            expect(montage.averageExclusions).toEqual(['fp2'])
            expect(montage.averageElectrodes).toEqual(['fp1', 'cz'])
            expect(referenceOf()).toEqual([['fp1', 'cz'], ['fp1', 'cz'], ['fp1', 'cz']])
            expect(montage.service.remapChannels).toHaveBeenCalledTimes(1)
            expect(await montage.setAverageExclusions(['fp2'])).toBe(false)
            ;(montage.service.remapChannels as ReturnType<typeof vi.fn>).mockResolvedValue(false)
            expect(await montage.setAverageExclusions([])).toBe(false)
            expect(montage.averageExclusions).toEqual(['fp2'])
            expect(referenceOf()[0]).toEqual(['fp1', 'cz'])
        })

        it('should keep average exclusions across a rebuild of its groups', async () => {
            const grouped = {
                ...GROUPED,
                groups: GROUPED.groups.map(g => ({
                    ...g,
                    channels: g.channels.map(c => ({ ...c, reference: { type: 'average' } })),
                })),
            }
            const montage = new GroupedTestMontage('M', mockRecording, mockSetup, grouped)
            expect(await montage.setAverageExclusions(['fp1'])).toBe(true)
            expect(await montage.setSideOrder('right')).toBe(true)
            const references = ((montage.config as any).channels as any[]).map(c => c.reference)
            expect(references.every(r => !r.includes('fp1'))).toBe(true)
        })

        it('should refuse average exclusions on a montage without an average reference', async () => {
            const montage = build()
            expect(montage.averageElectrodes).toEqual([])
            expect(await montage.setAverageExclusions(['fp1'])).toBe(false)
            expect(montage.service.remapChannels).not.toHaveBeenCalled()
        })

        it('should replace its template in place and show every group of the new one', async () => {
            const montage = build()
            await montage.setGroupEnabled('midline', false)
            const flat = { channels: [chan('o1-o2', 'z')], layout: [1], name: 'flat', reference: { common: true } }
            expect(await montage.setTemplate(flat)).toBe(true)
            expect(channelNames(montage)).toEqual(['o1-o2'])
            expect(montage.groups).toEqual([])
            expect(montage.hasCommonReference).toBe(true)
            expect(await montage.setTemplate(GROUPED)).toBe(true)
            expect(channelNames(montage)).toEqual(['fp1-f7', 'f7-t7', 'fz-cz', 'fp2-f8', 'f8-t8'])
            expect(montage.hasCommonReference).toBe(false)
            expect(montage.service.setupWorker).toHaveBeenCalledTimes(1)
        })

        it('should keep its template when the new one or the remap is refused', async () => {
            const montage = build()
            expect(await montage.setTemplate({ base: 'lon', layout: ['x'] } as any)).toBe(false)
            ;(montage.service.remapChannels as ReturnType<typeof vi.fn>).mockResolvedValue(false)
            const flat = { channels: [chan('o1-o2', 'z')], layout: [1], name: 'flat', reference: null }
            expect(await montage.setTemplate(flat as any)).toBe(false)
            expect(channelNames(montage)).toEqual(['fp1-f7', 'f7-t7', 'fz-cz', 'fp2-f8', 'f8-t8'])
            expect(montage.groups).toHaveLength(3)
        })

        it('should refuse a grouped template not resolved against its base', () => {
            const montage = new GroupedTestMontage('M', mockRecording, mockSetup, { base: 'lon', layout: ['x'] })
            expect(montage.config).toBeNull()
            expect(Log.error).toHaveBeenCalled()
            expect(montage.service.setupWorker).not.toHaveBeenCalled()
        })
    })

    describe('getAllSignals', () => {
        const signal = () => ({ data: new Float32Array(2), samplingRate: 1 })
        /** A montage of two channels whose service answers every read with the given response. */
        const montageAnswering = (response: unknown) => {
            const montage = new TestBiosignalMontage('Test Montage', mockRecording, mockSetup)
            ;(montage as any)._channels = [{ name: 'a', active: 0 }, { name: 'b', active: 1 }]
            const getSignals = vi.fn().mockResolvedValue(response)
            ;(montage as any)._service.getSignals = getSignals
            return { montage, getSignals }
        }

        it('should refuse a response of the wrong channel count to a read that names no channels', async () => {
            const { montage } = montageAnswering({ signals: [signal()] })
            expect(await montage.getAllSignals([0, 1], { displaceable: false })).toBeNull()
            expect(Log.error).toHaveBeenCalled()
        })

        it('should accept a narrowed response to a read that names its channels', async () => {
            const { montage } = montageAnswering({ signals: [signal()] })
            const response = await montage.getAllSignals([0, 1], { displaceable: false, include: [1] })
            expect(response?.signals).toHaveLength(1)
        })

        it('should not report a read that never ran as an error', async () => {
            const { montage } = montageAnswering({ success: false, displaced: true })
            expect(await montage.getAllSignals([0, 1], { displaceable: false })).toBeNull()
            expect(Log.error).not.toHaveBeenCalled()
        })

        it('should report a read that ran and failed as an error', async () => {
            const { montage } = montageAnswering({ success: false })
            ;(montage as any)._service.hasQueuedRead = true
            expect(await montage.getAllSignals([0, 1], { displaceable: false })).toBeNull()
            expect(Log.error).toHaveBeenCalled()
        })

        describe('a view the cache does not hold', () => {
            const empty = () => ({ data: new Float32Array(), samplingRate: 1 })
            const raw = { start: 38, end: 52, signals: [signal(), signal()] }
            /** A montage whose first read misses and whose second, from the given input, answers. */
            const missingMontage = (cacheStatus: number[]) => {
                const recording = {
                    ...mockRecording,
                    getAllRawSignals: vi.fn().mockResolvedValue(raw),
                    signalCacheStatus: cacheStatus,
                }
                const montage = new TestBiosignalMontage('Test Montage', recording, mockSetup)
                ;(montage as any)._channels = [{ name: 'a', active: 0 }, { name: 'b', active: 1 }]
                const getSignals = vi.fn()
                    .mockResolvedValueOnce({ signals: [empty(), empty()] })
                    .mockResolvedValueOnce({ signals: [signal(), signal()] })
                ;(montage as any)._service.getSignals = getSignals
                return { montage, getSignals, recording: (montage as any)._recording }
            }

            beforeEach(() => {
                ;(window as any).__EPICURRENTS__.RUNTIME = {
                    SETTINGS: { modules: { eeg: { filterPaddingSeconds: 2 } } },
                }
            })

            it('should derive the read from a source read reaching the filter padding', async () => {
                const { montage, getSignals, recording } = missingMontage([0, 30])
                const response = await montage.getAllSignals([40, 50])
                expect(recording.getAllRawSignals).toHaveBeenCalledWith(
                    [38, 52],
                    { direct: true, displaceable: undefined }
                )
                expect(getSignals).toHaveBeenCalledTimes(2)
                expect(getSignals.mock.calls[1][1].input).toEqual(raw)
                expect(response?.signals[0].data.length).toBe(2)
            })

            it('should not read the source for a range the cache holds', async () => {
                const { montage, getSignals, recording } = missingMontage([0, 60])
                await montage.getAllSignals([40, 50])
                expect(recording.getAllRawSignals).not.toHaveBeenCalled()
                expect(getSignals).toHaveBeenCalledTimes(1)
            })
        })

        it('should leave the config of a channel read as the caller passed it', async () => {
            const { montage, getSignals } = montageAnswering({ signals: [signal()] })
            const config = { displaceable: false }
            await montage.getChannelSignal('b', [0, 1], config)
            expect(config).toEqual({ displaceable: false })
            expect(getSignals).toHaveBeenCalledWith([0, 1], { displaceable: false, include: [1] })
        })
    })

    describe('destroy', () => {
        // Nothing else terminates a montage's worker, so a destroy that skipped the service would leave one thread
        // running for every montage of every recording ever destroyed.
        it('should destroy the service and cancel every trend', async () => {
            const montage = new TestBiosignalMontage('M', mockRecording, mockSetup)
            const trend = { cancelTrendComputation: vi.fn(), label: 'a', name: 'a' } as any
            montage.addTrend(trend)
            await montage.destroy()
            expect(montage.service.destroy).toHaveBeenCalledTimes(1)
            expect(trend.cancelTrendComputation).toHaveBeenCalled()
            expect(montage.channels).toEqual([])
            expect(Object.keys(montage.trends)).toHaveLength(0)
            expect(montage.state).toBe('destroyed')
        })

        it('should finish its own teardown when the service refuses to shut down', async () => {
            const montage = new TestBiosignalMontage('M', mockRecording, mockSetup)
            ;(montage.service.destroy as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('refused'))
            await expect(montage.destroy()).rejects.toThrow('refused')
            expect(montage.state).toBe('destroyed')
            expect(montage.channels).toEqual([])
        })
    })
})
