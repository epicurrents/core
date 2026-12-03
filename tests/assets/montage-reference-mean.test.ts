/**
 * What montage derivation subtracts from a channel as its reference: the weighted mean of its reference signals.
 * @package    epicurrents/core
 * @copyright  2026 Sampsa Lohi
 * @license    Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest'
import MontageProcessor from '../../src/assets/biosignal/service/MontageProcessor'
import type { DerivedChannelProperties, MontageChannel } from '../../src/types/biosignal'
import type { CommonBiosignalSettings } from '../../src/types/config'

vi.mock('scoped-event-log', () => ({
    Log: { debug: vi.fn(), error: vi.fn(), info: vi.fn(), warn: vi.fn() },
}))

const SAMPLING_RATE = 10
const DATA_SECONDS = 2

const settings = {
    filterPaddingSeconds: 0,
    filterChannelTypes: { eeg: [] },
    showHiddenChannels: true,
    showMissingChannels: true,
} as unknown as CommonBiosignalSettings

/** An unfiltered channel deriving signal 0 against `reference`. */
const channel = (reference: DerivedChannelProperties, averaged = false): MontageChannel => ({
    active: 0,
    amplification: 1,
    averaged,
    displayPolarity: 1,
    filters: { bandreject: [], highpass: null, lowpass: null, notch: null },
    height: 1,
    highpassFilter: null,
    label: 'ch',
    laterality: '',
    lowpassFilter: null,
    markers: [],
    modality: 'eeg',
    name: 'ch',
    notchFilter: null,
    offset: { baseline: 0, bottom: 0, top: 1 },
    reference,
    sampleCount: 0,
    samplingRate: SAMPLING_RATE,
    scale: 1,
    sensitivity: 0,
    signal: new Float32Array(),
    unit: 'uV',
    visible: true,
} as unknown as MontageChannel)

class TestMontageProcessor extends MontageProcessor {
    derive (signals: Float32Array[]) {
        this._totalDataLength = DATA_SECONDS
        this._totalRecordingLength = DATA_SECONDS
        const input = this._copyInput(0, DATA_SECONDS, 0, DATA_SECONDS, signals)
        return this._derivePartFromInput(0, DATA_SECONDS, 0, DATA_SECONDS, input)
    }
}

/** The first sample of each channel derived from constant signals of the given values. */
const derive = (channels: MontageChannel[], values: number[]) => {
    const proc = new TestMontageProcessor(settings, () => undefined)
    proc.channels = channels
    const signals = values.map(value => new Float32Array(SAMPLING_RATE*DATA_SECONDS).fill(value))
    return proc.derive(signals).signals.map(signal => signal.data[0])
}

describe('the reference of a derived channel', () => {
    it('is the mean of its signals', () => {
        expect(derive([channel([1, 2])], [1, 2, 6])).toEqual([1 - 4])
    })

    it('is the weighted mean of its signals, divided by the sum of the weights', () => {
        expect(derive([channel([[1, 1], [2, 3]])], [1, 2, 6])).toEqual([1 - (2 + 18)/4])
    })

    it('is a single reference signal as it is, whatever its weight', () => {
        expect(derive([channel([[1, 5]])], [1, 2, 6])).toEqual([1 - 2])
    })

    it('is nothing for a channel without reference', () => {
        expect(derive([channel([])], [1, 2, 6])).toEqual([1])
    })

    it('is computed again for averaged channels whose weights differ', () => {
        const values = derive([channel([[1, 1], [2, 1]], true), channel([[1, 1], [2, 3]], true)], [1, 2, 6])
        expect(values).toEqual([1 - 4, 1 - 5])
    })
})
