/**
 * Unit tests for TrendProcessor: how far a computation runs when the signal it covers is only partly cached.
 * @package    epicurrents/core
 * @copyright  2026 Sampsa Lohi
 * @license    Apache-2.0
 */

import TrendProcessor from '../../src/assets/biosignal/service/TrendProcessor'
import type { CommonBiosignalSettings, SignalDataCache } from '../../src/types'

vi.mock('scoped-event-log', () => ({
    Log: { debug: vi.fn(), error: vi.fn(), warn: vi.fn() }
}))

const SAMPLING_RATE = 100
const DURATION = 60
const EPOCH = 10

type Message = { action: string, computedUpTo?: number, epoch?: { epochIndex: number }, name: string }

/** A plain cache holding the first `cachedSec` seconds of two channels of a 60-second recording. */
const cacheUpTo = (cachedSec: number) => {
    const channel = (phase: number) => Float32Array.from(
        { length: cachedSec*SAMPLING_RATE },
        (_v, i) => 50e-6*Math.sin(2*Math.PI*10*i/SAMPLING_RATE + phase),
    )
    const signals = [{ data: channel(0) }, { data: channel(1) }]
    return {
        asCachePart: () => ({ signals }),
        outputRangeEnd: cachedSec,
        outputRangeStart: 0,
    } as unknown as SignalDataCache
}

const setup = (cachedSec: number) => {
    const messages: Message[] = []
    const processor = new TrendProcessor(
        { trends: { amplitude: {} } } as unknown as CommonBiosignalSettings,
        (message) => messages.push(message as Message),
    )
    processor.setupWithCache(cacheUpTo(cachedSec), DURATION, DURATION)
    processor.setupTrend('aeeg', {
        derivation: { referenceChannels: [1], sourceChannels: [0], type: 'amplitude' },
        downsamplingMethod: 'average',
        epochLength: EPOCH,
        samplingRate: 1/EPOCH,
    } as Parameters<TrendProcessor['setupTrend']>[1])
    return { messages, processor }
}

describe('TrendProcessor', () => {
    it('stops at the first epoch past the cached signal and reports how far it got', async () => {
        const { messages, processor } = setup(30)
        await processor.computeTrend('aeeg', [0, DURATION])
        const epochs = messages.filter(m => m.action === 'trend-epoch').map(m => m.epoch!.epochIndex)
        expect(epochs).toEqual([0, 1, 2])
        const complete = messages.find(m => m.action === 'trend-complete')
        expect(complete?.computedUpTo).toBe(30)
    })

    it('resumes from the reported point and reaches the end once the signal is cached', async () => {
        const { messages, processor } = setup(DURATION)
        await processor.computeTrend('aeeg', [30, DURATION])
        const epochs = messages.filter(m => m.action === 'trend-epoch').map(m => m.epoch!.epochIndex)
        expect(epochs).toEqual([3, 4, 5])
        const complete = messages.find(m => m.action === 'trend-complete')
        expect(complete).toBeDefined()
        expect(complete?.computedUpTo).toBeUndefined()
    })
})
