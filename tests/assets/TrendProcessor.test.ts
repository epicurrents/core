/**
 * Unit tests for TrendProcessor: how far a computation runs when the signal it covers is only partly cached, at either
 * end, and what the spectrogram makes of an offset signal.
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

/** A plain cache holding seconds `fromSec` to `cachedSec` of two channels of a 60-second recording. */
const cacheUpTo = (cachedSec: number, fromSec = 0) => {
    const channel = (phase: number) => Float32Array.from(
        { length: (cachedSec - fromSec)*SAMPLING_RATE },
        (_v, i) => 50e-6*Math.sin(2*Math.PI*10*i/SAMPLING_RATE + phase),
    )
    const signals = [{ data: channel(0) }, { data: channel(1) }]
    return {
        asCachePart: () => ({ signals }),
        outputRangeEnd: cachedSec,
        outputRangeStart: fromSec,
    } as unknown as SignalDataCache
}

const setup = (cachedSec: number, fromSec = 0) => {
    const messages: Message[] = []
    const processor = new TrendProcessor(
        { trends: { amplitude: {} } } as unknown as CommonBiosignalSettings,
        (message) => messages.push(message as Message),
    )
    processor.setupWithCache(cacheUpTo(cachedSec, fromSec), DURATION, DURATION)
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

    it('stops at an epoch before the cached signal rather than passing over it as a gap', async () => {
        const { messages, processor } = setup(DURATION, 20)
        await processor.computeTrend('aeeg', [0, DURATION])
        expect(messages.filter(m => m.action === 'trend-epoch')).toEqual([])
        expect(messages.find(m => m.action === 'trend-complete')?.computedUpTo).toBe(0)
    })

    it('computes the epochs within a cache that starts past the recording start', async () => {
        const { messages, processor } = setup(DURATION, 20)
        await processor.computeTrend('aeeg', [20, DURATION])
        const epochs = messages.filter(m => m.action === 'trend-epoch').map(m => m.epoch!.epochIndex)
        expect(epochs).toEqual([2, 3, 4, 5])
    })

    it('places the first sample of the window data at the latest start over the channels', () => {
        const { processor } = setup(DURATION)
        const raw = processor as unknown as {
            _firstSampleTime: (mutex: unknown) => number
            _inputChannelSamplingRates: number[]
        }
        raw._inputChannelSamplingRates = [100, 200]
        expect(raw._firstSampleTime({ inputSignalUpdatedStartsSync: () => [150, 500] })).toBe(2.5)
        expect(raw._firstSampleTime(null)).toBe(0)
    })
})

describe('TrendProcessor spectrogram', () => {
    /**
     * One epoch of a 30-bin spectrogram of `wave`, in volts by seconds, read against a silent reference.
     * @param samplingRate - Sampling rate of both channels in Hz.
     * @param epochLength - Epoch length in seconds.
     * @param wave - The source channel's signal.
     */
    const spectrogramEpoch = async (samplingRate: number, epochLength: number, wave: (time: number) => number) => {
        const source = Float32Array.from({ length: DURATION*samplingRate }, (_v, i) => wave(i/samplingRate))
        const cache = {
            asCachePart: () => ({ signals: [{ data: source }, { data: new Float32Array(source.length) }] }),
            outputRangeEnd: DURATION,
            outputRangeStart: 0,
        } as unknown as SignalDataCache
        const processor = new TrendProcessor(
            { trends: { spectrogram: {} } } as unknown as CommonBiosignalSettings,
            () => {},
        )
        processor.setupWithCache(cache, DURATION, DURATION)
        ;(processor as unknown as { _inputChannelSamplingRates: number[] })._inputChannelSamplingRates = [
            samplingRate, samplingRate,
        ]
        processor.setupTrend('spectrogram', {
            derivation: { referenceChannels: [1], sourceChannels: [0], type: 'spectrogram' },
            epochLength,
            maxFreqHz: 30,
            samplingRate: 1/epochLength,
        } as Parameters<TrendProcessor['setupTrend']>[1])
        const compute = (processor as unknown as {
            _computeTrendEpochValues: (name: string, index: number, quality: object) => Promise<number[] | null>
        })._computeTrendEpochValues.bind(processor)
        const power = await compute('spectrogram', 1, {})
        expect(power).not.toBeNull()
        return power!
    }
    const peakBin = (power: number[]) => power.indexOf(Math.max(...power))

    it('keeps an offset out of the lowest bins', async () => {
        // A rhythm riding on a 2 mV offset. Its frequency and phase leave the epoch ending mid-cycle, as a recorded
        // rhythm does.
        const power = await spectrogramEpoch(
            SAMPLING_RATE, 3, time => 2e-3 + 20e-6*Math.sin(2*Math.PI*10.3*time + 0.7),
        )
        expect(peakBin(power)).toBe(10)
        expect(power[0]).toBeLessThan(power[10]/100)
    })

    it('keeps a large slow wave from leaking over a small fast rhythm', async () => {
        // None of these epochs is a power of two samples long, so each is zero-padded for the FFT.
        for (const [samplingRate, epochLength] of [[100, 3], [250, 5], [500, 10]]) {
            const power = await spectrogramEpoch(samplingRate, epochLength, time => (
                60e-6*Math.sin(2*Math.PI*1.7*time + 0.4) + 3e-6*Math.sin(2*Math.PI*20.5*time + 1)
            ))
            const floor = Math.max(...power.slice(12, 18), ...power.slice(23, 28))
            expect(power[20]).toBeGreaterThan(1000*floor)
        }
    })

    it('puts a rhythm in the bin of its frequency at any sampling rate', async () => {
        // At 200, 300 and 400 Hz the FFT holds a fractional number of raw bins per Hz.
        for (const samplingRate of [200, 250, 300, 400, 1000]) {
            for (const frequency of [10.5, 20.5, 28.5]) {
                const power = await spectrogramEpoch(
                    samplingRate, 2, time => 20e-6*Math.sin(2*Math.PI*frequency*time + 0.3),
                )
                expect(peakBin(power)).toBe(Math.floor(frequency))
            }
        }
    })
})

describe('TrendProcessor epochs across a gap', () => {
    const EPOCH_LENGTH = 10

    /**
     * Epoch values and qualities of a trend over a recording of `DURATION` seconds with one interruption of
     * `gapDuration` seconds starting at `gapDataStart` seconds of data time. The source channel holds a 10 Hz rhythm
     * before the gap and a 20 Hz one after it.
     * @param type - Trend type.
     * @param gapDataStart - Start of the gap in data time.
     * @param gapDuration - Length of the gap.
     */
    const epochsAround = async (type: 'amplitude' | 'spectrogram', gapDataStart: number, gapDuration: number) => {
        const dataDuration = DURATION - gapDuration
        const source = Float32Array.from({ length: dataDuration*SAMPLING_RATE }, (_v, i) => {
            const time = i/SAMPLING_RATE
            return 20e-6*Math.sin(2*Math.PI*(time < gapDataStart ? 10 : 20)*time)
        })
        const cache = {
            asCachePart: () => ({ signals: [{ data: source }, { data: new Float32Array(source.length) }] }),
            outputRangeEnd: dataDuration,
            outputRangeStart: 0,
        } as unknown as SignalDataCache
        const processor = new TrendProcessor(
            { trends: { amplitude: {}, spectrogram: {} } } as unknown as CommonBiosignalSettings,
            () => {},
        )
        processor.setupWithCache(cache, dataDuration, DURATION)
        ;(processor as unknown as { _inputChannelSamplingRates: number[] })._inputChannelSamplingRates = [
            SAMPLING_RATE, SAMPLING_RATE,
        ]
        processor.setInterruptions(new Map([[gapDataStart, gapDuration]]))
        processor.setupTrend(type, {
            derivation: { referenceChannels: [1], sourceChannels: [0], type },
            downsamplingMethod: 'average',
            epochLength: EPOCH_LENGTH,
            maxFreqHz: 30,
            samplingRate: 1/EPOCH_LENGTH,
        } as Parameters<TrendProcessor['setupTrend']>[1])
        const compute = (processor as unknown as {
            _computeTrendEpochValues: (
                name: string, index: number, quality: { coverage?: number }
            ) => Promise<number[] | null>
        })._computeTrendEpochValues.bind(processor)
        const epochs = [] as { coverage?: number, values: number[] | null }[]
        for (let i = 0; i < DURATION/EPOCH_LENGTH; i++) {
            const quality = {} as { coverage?: number }
            const values = await compute(type, i, quality)
            epochs.push({ coverage: quality.coverage, values })
        }
        return epochs
    }
    const peakBin = (power: number[]) => power.indexOf(Math.max(...power))

    it('computes a spectrogram epoch straddling a gap from the signal it holds', async () => {
        // The gap spans 23-29 s of recording time, inside the third epoch, which holds signal on both sides of it.
        const epochs = await epochsAround('spectrogram', 23, 6)
        expect(epochs.every(epoch => epoch.values !== null)).toBe(true)
        expect(peakBin(epochs[2].values!)).toBe(10)
        expect(epochs[2].coverage).toBeCloseTo(0.3, 2)
        expect(peakBin(epochs[3].values!)).toBe(20)
    })

    it('reads the longer run of signal, after the gap when that one is longer', async () => {
        // The gap spans 21-27 s: one second of signal before it in the third epoch, three after it.
        const epochs = await epochsAround('spectrogram', 21, 6)
        expect(peakBin(epochs[2].values!)).toBe(20)
        expect(epochs[2].coverage).toBeCloseTo(0.3, 2)
    })

    it('leaves empty an epoch whose longest run of signal is under a second', async () => {
        // The gap spans 20.5-29.6 s, leaving the third epoch half a second before it and 0.4 seconds after.
        const epochs = await epochsAround('spectrogram', 20.5, 9.1)
        expect(epochs[2].values).toBeNull()
        expect(epochs[1].values).not.toBeNull()
        expect(epochs[3].values).not.toBeNull()
    })

    it('leaves empty an epoch inside a gap', async () => {
        const epochs = await epochsAround('spectrogram', 15, 20)
        expect(epochs[2].values).toBeNull()
    })

    it('leaves an amplitude epoch straddling a gap empty, its band-pass being unreliable on a part', async () => {
        const epochs = await epochsAround('amplitude', 23, 6)
        expect(epochs[2].values).toBeNull()
        expect(epochs[1].values).not.toBeNull()
        expect(epochs[3].values).not.toBeNull()
    })
})
