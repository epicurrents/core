/**
 * Unit tests for GenericBiosignalTrend.
 * @package    epicurrents/core
 * @copyright  2026 Sampsa Lohi
 * @license    Apache-2.0
 */

import EventBus from '../../src/events/EventBus'
import type { BiosignalTrendEpoch } from '../../src/types/biosignal'
import GenericAsset from '../../src/assets/GenericAsset'
import GenericBiosignalTrend from '../../src/assets/biosignal/components/GenericBiosignalTrend'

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

type EpochCallback = (epoch: BiosignalTrendEpoch) => void

const createMockService = () => {
    let captured: EpochCallback | null = null
    const computeProps = {
        cancel: vi.fn(),
        onEpochReady: vi.fn((cb: EpochCallback) => { captured = cb }),
        result: Promise.resolve(undefined),
        deliver (signal: number[], epochIndex: number, totalEpochs: number, quality = { coverage: 1 }) {
            captured?.({ epochIndex, quality, signal, totalEpochs })
        },
    }
    return {
        setupTrend: vi.fn().mockResolvedValue({ success: true }),
        computeTrend: vi.fn().mockReturnValue(computeProps),
        // Expose handles so tests can drive callbacks / control the promise.
        _props: computeProps,
        _setResult (promise: Promise<unknown>) {
            computeProps.result = promise as Promise<undefined>
        },
    }
}

describe('GenericBiosignalTrend', () => {
    let mockService: ReturnType<typeof createMockService>
    let originalWindow: any

    beforeEach(() => {
        ;(GenericAsset as any).USED_IDS.clear()
        mockService = createMockService()
        originalWindow = global.window
        const mockEventBus = {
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
        Object.defineProperty(global, 'window', {
            value: { __EPICURRENTS__: { APP: {}, EVENT_BUS: mockEventBus, RUNTIME: null } },
            writable: true,
        })
        ;(EventBus as MockedClass<typeof EventBus>).mockImplementation(function() { return mockEventBus as any })
    })

    afterEach(() => {
        global.window = originalWindow
    })

    const baseDerivation = {
        sourceChannels: [0],
        referenceChannels: [1],
        type: 'amplitude' as const,
    }

    describe('constructor', () => {
        it('should expose derivation, label, sampling rate and epoch length', () => {
            const trend = new GenericBiosignalTrend(
                'aeeg-test', 'aEEG P3-P4', baseDerivation, mockService as any, { samplingRate: 0.133, epochLength: 15 }
            )
            expect(trend.name).toBe('aeeg-test')
            expect(trend.label).toBe('aEEG P3-P4')
            expect(trend.epochLength).toBe(15)
            expect(trend.samplingRate).toBe(0.133)
            expect(trend.derivation).toBe(baseDerivation)
            expect(trend.signal).toEqual([])
        })

        it('should call service.setupTrend with the right arguments', () => {
            new GenericBiosignalTrend(
                'aeeg-test', 'aEEG', baseDerivation, mockService as any, { samplingRate: 0.133, epochLength: 15 }
            )
            expect(mockService.setupTrend).toHaveBeenCalledWith(
                'aeeg-test', baseDerivation, 0.133, 15,
                expect.objectContaining({ downsamplingMethod: 'average' }),
            )
        })

        it('should resolve the epoch step and hand it to the service', () => {
            const overlapping = new GenericBiosignalTrend(
                'spec', 'Spectrogram', baseDerivation, mockService as any, { samplingRate: 2, epochLength: 3, epochStep: 0.5 }
            )
            expect(overlapping.epochStep).toBe(0.5)
            expect(mockService.setupTrend).toHaveBeenLastCalledWith(
                'spec', baseDerivation, 2, 3, expect.objectContaining({ epochStep: 0.5 }),
            )
            // No step, a zero and an overlong one all mean back-to-back epochs.
            for (const epochStep of [undefined, 0, 4]) {
                const trend = new GenericBiosignalTrend(
                    'spec', 'Spectrogram', baseDerivation, mockService as any, { samplingRate: 1, epochLength: 3, epochStep }
                )
                expect(trend.epochStep).toBe(3)
            }
        })

        it('should honour an overridden downsamplingMethod from extraProperties', () => {
            new GenericBiosignalTrend(
                'aeeg-test', 'aEEG', baseDerivation, mockService as any, { samplingRate: 0.133, epochLength: 15, downsamplingMethod: 'maximum' as any }
            )
            expect(mockService.setupTrend).toHaveBeenCalledWith(
                'aeeg-test', baseDerivation, 0.133, 15,
                expect.objectContaining({ downsamplingMethod: 'maximum' }),
            )
        })
    })

    describe('computeTrend', () => {
        it('should accumulate per-epoch results into the signal buffer at correct slots', async () => {
            const trend = new GenericBiosignalTrend(
                'aeeg-test', 'aEEG', baseDerivation, mockService as any, { samplingRate: 0.133, epochLength: 15 }
            )
            // Capture the onEpochReady callback by starting (but not yet awaiting) the loop.
            const compute = trend.computeTrend()
            // Deliver three epochs; each contributes 2 samples (min/max pair).
            mockService._props.deliver([10, 20], 0, 3)
            mockService._props.deliver([12, 22], 1, 3)
            mockService._props.deliver([8, 18], 2, 3)
            await compute
            expect(trend.signal).toEqual([10, 20, 12, 22, 8, 18])
        })

        it('should overwrite an epoch slot when delivered again (idempotent re-deliveries)', async () => {
            const trend = new GenericBiosignalTrend(
                'aeeg-test', 'aEEG', baseDerivation, mockService as any, { samplingRate: 0.133, epochLength: 15 }
            )
            const compute = trend.computeTrend()
            mockService._props.deliver([1, 2], 0, 2)
            mockService._props.deliver([3, 4], 1, 2)
            // Re-deliver epoch 0 with new values; existing slot should be overwritten in place.
            mockService._props.deliver([5, 6], 0, 2)
            await compute
            expect(trend.signal).toEqual([5, 6, 3, 4])
        })

        it('should reset the signal buffer when computeTrend is called again', async () => {
            const trend = new GenericBiosignalTrend(
                'aeeg-test', 'aEEG', baseDerivation, mockService as any, { samplingRate: 0.133, epochLength: 15 }
            )
            const first = trend.computeTrend()
            mockService._props.deliver([1, 2], 0, 2)
            mockService._props.deliver([3, 4], 1, 2)
            await first
            expect(trend.signal.length).toBe(4)
            // Second run, fewer epochs delivered → signal buffer should not retain stale samples
            // from the previous run at the same slots.
            const second = trend.computeTrend()
            mockService._props.deliver([9, 9], 0, 1)
            await second
            expect(trend.signal).toEqual([9, 9])
        })

        it('should forward each epoch whole, qualifications included', async () => {
            // The epoch is dispatched as it arrived rather than rebuilt from named fields, so a
            // listener sees every qualification the processor recorded — including ones added to
            // the quality object after this test was written.
            const trend = new GenericBiosignalTrend(
                'aeeg-test', 'aEEG', baseDerivation, mockService as any, { samplingRate: 0.133, epochLength: 15 }
            )
            const received: BiosignalTrendEpoch[] = []
            vi.spyOn(trend as any, 'dispatchPayloadEvent').mockImplementation(
                ((event: string, payload: BiosignalTrendEpoch) => {
                    if (event === 'trend-epoch') {
                        received.push(payload)
                    }
                    return true
                }) as any
            )
            const compute = trend.computeTrend()
            mockService._props.deliver([10, 20], 0, 2, { coverage: 1 })
            mockService._props.deliver([12, 22], 1, 2, { coverage: 0.4 })
            await compute
            expect(received.map(epoch => epoch.epochIndex)).toEqual([0, 1])
            expect(received[0].quality.coverage).toBe(1)
            expect(received[1].quality.coverage).toBe(0.4)
            expect(received[1].signal).toEqual([12, 22])
        })

        it('should pass a range through to the service when provided', async () => {
            const trend = new GenericBiosignalTrend(
                'aeeg-test', 'aEEG', baseDerivation, mockService as any, { samplingRate: 0.133, epochLength: 15 }
            )
            const compute = trend.computeTrend([30, 60])
            await compute
            expect(mockService.computeTrend).toHaveBeenCalledWith('aeeg-test', [30, 60])
        })

        it('should record where a computation that stopped short of its range ended', async () => {
            const trend = new GenericBiosignalTrend(
                'aeeg-test', 'aEEG', baseDerivation, mockService as any, { samplingRate: 0.133, epochLength: 15 }
            )
            mockService._setResult(Promise.resolve(45))
            await trend.computeTrend([0, 90])
            expect(trend.computedUpToSec).toBe(45)
        })

        it('should accept a computation started by a trend-complete listener', async () => {
            const trend = new GenericBiosignalTrend(
                'aeeg-test', 'aEEG', baseDerivation, mockService as any, { samplingRate: 0.133, epochLength: 15 }
            )
            // Dispatch is synchronous, so the listener runs inside the computation that announced its completion.
            let next: Promise<void> | undefined
            vi.spyOn(trend, 'dispatchEvent').mockImplementation((event: string) => {
                if (event === 'trend-complete' && !next) {
                    next = trend.computeTrend([30, 60])
                }
                return true
            })
            await trend.computeTrend([0, 30])
            await next
            expect(mockService.computeTrend).toHaveBeenNthCalledWith(1, 'aeeg-test', [0, 30])
            expect(mockService.computeTrend).toHaveBeenNthCalledWith(2, 'aeeg-test', [30, 60])
            expect(trend.computedUpToSec).toBe(60)
        })

        it('should keep the results of other ranges when computing a range', async () => {
            const trend = new GenericBiosignalTrend(
                'aeeg-test', 'aEEG', baseDerivation, mockService as any, { samplingRate: 0.133, epochLength: 15 }
            )
            const later = trend.computeTrend([60, 90])
            mockService._props.deliver([7, 8], 5, 6)
            await later
            const earlier = trend.computeTrend([0, 30])
            mockService._props.deliver([1, 2], 0, 6)
            await earlier
            expect(trend.signal[0]).toBe(1)
            expect(trend.signal[10]).toBe(7)
        })

        it('should record ranges computed out of order and report the gap between them', async () => {
            const trend = new GenericBiosignalTrend(
                'aeeg-test', 'aEEG', baseDerivation, mockService as any, { samplingRate: 0.133, epochLength: 15 }
            )
            await trend.computeTrend([600, 900])
            await trend.computeTrend([0, 120])
            expect(trend.computedRanges).toEqual([[0, 120], [600, 900]])
            expect(trend.computedUpToSec).toBe(120)
            expect(trend.uncomputedWithin([0, 900])).toEqual([120, 600])
            expect(trend.uncomputedWithin([300, 1000])).toEqual([300, 600])
            expect(trend.uncomputedWithin([600, 900])).toBeNull()
            await trend.computeTrend([120, 600])
            expect(trend.computedRanges).toEqual([[0, 900]])
            expect(trend.uncomputedWithin([0, 1000])).toEqual([900, 1000])
        })

        it('should report no computed range from the start until one is computed', async () => {
            const trend = new GenericBiosignalTrend(
                'aeeg-test', 'aEEG', baseDerivation, mockService as any, { samplingRate: 0.133, epochLength: 15 }
            )
            await trend.computeTrend([600, 900])
            expect(trend.computedUpToSec).toBe(0)
        })
    })

    describe('cancelTrendComputation', () => {
        it('should call service cancel when a computation is running', () => {
            const trend = new GenericBiosignalTrend(
                'aeeg-test', 'aEEG', baseDerivation, mockService as any, { samplingRate: 0.133, epochLength: 15 }
            )
            // Make the service compute promise pending so the trend doesn't clean up before we call cancel.
            mockService._setResult(new Promise(() => {}))
            trend.computeTrend().catch(() => {})
            trend.cancelTrendComputation()
            expect(mockService._props.cancel).toHaveBeenCalled()
        })

        it('should be safe to call when no computation is in flight', () => {
            const trend = new GenericBiosignalTrend(
                'aeeg-test', 'aEEG', baseDerivation, mockService as any, { samplingRate: 0.133, epochLength: 15 }
            )
            expect(() => trend.cancelTrendComputation()).not.toThrow()
        })
    })
})
