/**
 * Contract tests for the montage's optimistic epoch-validated input read.
 *
 * The montage copies the samples a part needs out of the live window views without taking any
 * lock (a read-lock hold would starve the reader's write lock during block loads) and validates
 * the copy against the window epoch: an odd epoch at entry, or a changed one after the copy,
 * means the window mutated and the montage answers with a view-anchored empty part instead of
 * derived-from-torn-state data. The derivation runs on the copy, so a write landing while it
 * runs leaves the part standing.
 *
 * @package    epicurrents/core
 * @copyright  2026 Sampsa Lohi
 * @license    Apache-2.0
 */

import MontageProcessor from '../../src/assets/biosignal/service/MontageProcessor'
import BiosignalMutex from '../../src/assets/biosignal/service/BiosignalMutex'
import type { SignalCachePart } from '../../src/types/service'

const SR = 10
const DATA_LENGTH = 30

const SETTINGS = {
    filterPaddingSeconds: 0,
    filters: { highpass: 0, lowpass: 0, notch: 0 },
    showHiddenChannels: false,
    showMissingChannels: false,
} as unknown as ConstructorParameters<typeof MontageProcessor>[0]

/**
 * A writer mutex and a montage processor reading it, the window holding a ramp so derived values identify their
 * sample positions.
 * @param written - Parts of the ramp written, in order, as `[start, end]` seconds; the whole window by default.
 */
const buildPair = async (written: [number, number][] = [[0, DATA_LENGTH]]) => {
    const sab = new SharedArrayBuffer(4096*4)
    const writer = new BiosignalMutex()
    await writer.initSignalBuffers(
        { start: 0, end: 0, signals: [{ data: new Float32Array(), samplingRate: SR }] },
        DATA_LENGTH,
        sab,
        1
    )
    const ramp = new Float32Array(DATA_LENGTH*SR)
    for (let i = 0; i < ramp.length; i++) {
        ramp[i] = i
    }
    for (const [start, end] of written) {
        await writer.insertSignals({
            start, end, signals: [{ data: ramp.slice(start*SR, end*SR), samplingRate: SR }],
        })
    }
    const processor = new MontageProcessor(SETTINGS, () => {})
    const consumer = new BiosignalMutex({ coupledProps: writer.propertiesForCoupling, inputOnly: true })
    const raw = processor as unknown as Record<string, unknown>
    raw._mutex = consumer
    raw._totalRecordingLength = DATA_LENGTH
    raw._totalDataLength = DATA_LENGTH
    raw._recordingTimeToCacheTime = (time: number) => time
    raw._cacheTimeToRecordingTime = (time: number) => time
    processor.channels = [{
        modality: 'eeg',
        visible: true,
        active: 0,
        reference: [],
        averaged: false,
        samplingRate: SR,
        label: 'ch1',
        name: 'ch1',
        highpassFilter: null,
        lowpassFilter: null,
        notchFilter: null,
    } as unknown as typeof processor.channels[0]]
    return { writer, processor }
}

describe('Montage locked input read', () => {
    test('derives correct samples for an in-window range under one lock hold', async () => {
        const { processor } = await buildPair()
        const part = await processor.calculateSignalsForPart(5, 10, false) as SignalCachePart
        expect(part).toBeTruthy()
        expect(part.start).toBe(5)
        expect(part.end).toBe(10)
        expect(part.signals[0].data.length).toBe(5*SR)
        expect(part.signals[0].data[0]).toBe(5*SR)
        expect(part.signals[0].data[5*SR - 1]).toBe(10*SR - 1)
    })
    test('answers an out-of-window range with a view-anchored empty part', async () => {
        const { processor } = await buildPair()
        const part = await processor.calculateSignalsForPart(40, 45, false) as SignalCachePart
        expect(part).toBeTruthy()
        expect(part.start).toBe(40)
        expect(part.end).toBe(45)
        expect(part.signals.length).toBe(1)
        expect(part.signals[0].data.length).toBe(0)
    })
    test('discards the read when the epoch reads as mid-mutation', async () => {
        const { writer, processor } = await buildPair()
        // An odd epoch means a window mutation is (or appears to be) in progress; the montage
        // must answer with an empty part rather than derive from suspect state.
        ;(writer as unknown as { _bumpWindowEpoch: () => void })._bumpWindowEpoch()
        const part = await processor.calculateSignalsForPart(5, 10, false) as SignalCachePart
        expect(part).toBeTruthy()
        expect(part.start).toBe(5)
        expect(part.end).toBe(10)
        expect(part.signals[0].data.length).toBe(0)
    })
})

// A deep link loads the part at the view before the fill from the recording start reaches it, so the window holds a
// part that does not begin at its start. Every reader indexes the window from its start; an array beginning at the
// first written sample instead shifts each read by that sample's position, and the view shows the wrong time until
// the fill writes the window start.
describe('A part written ahead of the window start', () => {
    test('derives the samples of the view before the window start is written', async () => {
        const { processor } = await buildPair([[8, DATA_LENGTH]])
        const part = await processor.calculateSignalsForPart(8, 13, false) as SignalCachePart
        expect(part.signals[0].data.length).toBe(5*SR)
        expect(part.signals[0].data[0]).toBe(8*SR)
        expect(part.signals[0].data[5*SR - 1]).toBe(13*SR - 1)
    })
    test('derives the view when it lies past the end of the first written part', async () => {
        const { processor } = await buildPair([[20, 25]])
        const part = await processor.calculateSignalsForPart(20, 25, false) as SignalCachePart
        expect(part.signals[0].data.length).toBe(5*SR)
        expect(part.signals[0].data[0]).toBe(20*SR)
    })
    test('derives the same samples once the fill has written the window start', async () => {
        const { processor } = await buildPair([[8, DATA_LENGTH], [0, 5]])
        const part = await processor.calculateSignalsForPart(8, 13, false) as SignalCachePart
        expect(part.signals[0].data[0]).toBe(8*SR)
    })
    test('serves the writer side from the window start as well', async () => {
        const { writer } = await buildPair([[8, DATA_LENGTH]])
        const cached = await writer.asCachePart()
        expect(cached.start).toBe(0)
        expect(cached.signals[0].data.length).toBe(DATA_LENGTH*SR)
        expect(cached.signals[0].data[8*SR]).toBe(8*SR)
        // Nothing has been written before the part, so the samples there read as zero.
        expect(cached.signals[0].data[8*SR - 1]).toBe(0)
    })
})

type Hooks = {
    _bumpWindowEpoch: () => void
    _copyInput: (...args: unknown[]) => unknown
    _derivePartFromInput: (...args: unknown[]) => unknown
    _inputScratch: Float32Array[]
}

/** Stand in for a completed reader write: a closed epoch bracket, as `insertSignals` leaves behind. */
const completedWrite = (writer: BiosignalMutex) => {
    const hooks = writer as unknown as Hooks
    hooks._bumpWindowEpoch()
    hooks._bumpWindowEpoch()
}

// The reader writes the cache every few tens of milliseconds while it fills it, and a derivation over many channels
// takes longer than that. A read voided by any write landing during its derivation never survives the fill.
describe('A write landing during a read', () => {
    test('leaves the part standing when it lands during the derivation', async () => {
        const { writer, processor } = await buildPair()
        const hooks = processor as unknown as Hooks
        const derive = hooks._derivePartFromInput.bind(processor)
        hooks._derivePartFromInput = (...args: unknown[]) => {
            completedWrite(writer)
            return derive(...args)
        }
        const part = await processor.calculateSignalsForPart(5, 10, false) as SignalCachePart
        expect(part.signals[0].data.length).toBe(5*SR)
        expect(part.signals[0].data[0]).toBe(5*SR)
    })
    test('discards the read when it lands during the copy', async () => {
        const { writer, processor } = await buildPair()
        const hooks = processor as unknown as Hooks
        const copy = hooks._copyInput.bind(processor)
        hooks._copyInput = (...args: unknown[]) => {
            const input = copy(...args)
            completedWrite(writer)
            return input
        }
        const part = await processor.calculateSignalsForPart(5, 10, false) as SignalCachePart
        expect(part.start).toBe(5)
        expect(part.signals[0].data.length).toBe(0)
    })
})

describe('The input copy', () => {
    test('reuses one buffer per input signal, and the parts it serves do not share it', async () => {
        const { processor } = await buildPair()
        const hooks = processor as unknown as Hooks
        const first = await processor.calculateSignalsForPart(5, 10, false) as SignalCachePart
        const scratch = hooks._inputScratch[0]
        expect(scratch).toBeInstanceOf(Float32Array)
        const second = await processor.calculateSignalsForPart(2, 6, false) as SignalCachePart
        expect(hooks._inputScratch[0]).toBe(scratch)
        expect(first.signals[0].data[0]).toBe(5*SR)
        expect(second.signals[0].data[0]).toBe(2*SR)
    })
    test('grows its buffer for a wider part', async () => {
        const { processor } = await buildPair()
        const hooks = processor as unknown as Hooks
        await processor.calculateSignalsForPart(5, 6, false)
        const narrow = hooks._inputScratch[0].length
        await processor.calculateSignalsForPart(5, 15, false)
        expect(hooks._inputScratch[0].length).toBeGreaterThan(narrow)
    })
    test('derives a filtered, referenced channel exactly as the whole window would', async () => {
        const settings = {
            filterChannelTypes: { eeg: ['highpass', 'lowpass', 'notch'] },
            filterPaddingSeconds: 3,
            showHiddenChannels: false,
            showMissingChannels: false,
        } as unknown as ConstructorParameters<typeof MontageProcessor>[0]
        const sab = new SharedArrayBuffer(4096*4)
        const writer = new BiosignalMutex()
        const empty = { data: new Float32Array(), samplingRate: SR }
        await writer.initSignalBuffers({ start: 0, end: 0, signals: [empty, empty] }, DATA_LENGTH, sab, 1)
        const active = new Float32Array(DATA_LENGTH*SR).map((_v, i) => Math.sin(i/3) + i/50)
        const reference = new Float32Array(DATA_LENGTH*SR).map((_v, i) => Math.cos(i/7))
        await writer.insertSignals({
            start: 0,
            end: DATA_LENGTH,
            signals: [{ data: active, samplingRate: SR }, { data: reference, samplingRate: SR }],
        })
        const processor = new MontageProcessor(settings, () => {})
        const raw = processor as unknown as Record<string, unknown>
        raw._mutex = new BiosignalMutex({ coupledProps: writer.propertiesForCoupling, inputOnly: true })
        raw._totalRecordingLength = DATA_LENGTH
        raw._totalDataLength = DATA_LENGTH
        raw._recordingTimeToCacheTime = (time: number) => time
        raw._cacheTimeToRecordingTime = (time: number) => time
        processor.channels = [{
            modality: 'eeg',
            visible: true,
            active: 0,
            reference: [1],
            averaged: false,
            samplingRate: SR,
            label: 'ch1-ch2',
            name: 'ch1-ch2',
            highpassFilter: null,
            lowpassFilter: null,
            notchFilter: null,
        } as unknown as typeof processor.channels[0]]
        processor.setHighpassFilter(1)
        const part = await processor.calculateSignalsForPart(12, 17, false) as SignalCachePart
        const whole = (processor as unknown as Hooks)._derivePartFromInput(12, 17, 0, DATA_LENGTH, {
            lengths: [active.length, reference.length],
            offsets: [0, 0],
            signals: [active, reference],
        }) as SignalCachePart
        expect(part.signals[0].data.length).toBe(5*SR)
        // The high-pass took effect, so the padding the copy kept is what the filter ran over.
        expect(part.signals[0].data[0]).not.toBeCloseTo(active[12*SR] - reference[12*SR], 3)
        expect(Array.from(part.signals[0].data)).toEqual(Array.from(whole.signals[0].data))
        // Only the padded part was copied, not the window.
        expect((processor as unknown as Hooks)._inputScratch[0].length).toBeLessThan(DATA_LENGTH*SR)
    })
})
