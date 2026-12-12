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
    _inputScratch: Float32Array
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
    test('reuses one buffer, and the parts it serves do not share it', async () => {
        const { processor } = await buildPair()
        const hooks = processor as unknown as Hooks
        const first = await processor.calculateSignalsForPart(5, 10, false) as SignalCachePart
        const scratch = hooks._inputScratch
        expect(scratch.length).toBe(5*SR)
        const second = await processor.calculateSignalsForPart(2, 6, false) as SignalCachePart
        expect(hooks._inputScratch).toBe(scratch)
        expect(first.signals[0].data[0]).toBe(5*SR)
        expect(second.signals[0].data[0]).toBe(2*SR)
    })
    test('grows its buffer for a wider part', async () => {
        const { processor } = await buildPair()
        const hooks = processor as unknown as Hooks
        await processor.calculateSignalsForPart(5, 6, false)
        const narrow = hooks._inputScratch.length
        await processor.calculateSignalsForPart(5, 15, false)
        expect(hooks._inputScratch.length).toBeGreaterThan(narrow)
    })
    test('keeps no buffer for a read over the cap, and derives it all the same', async () => {
        const { processor } = await buildPair()
        const hooks = processor as unknown as Hooks
        const cap = MontageProcessor.INPUT_SCRATCH_MAX_SAMPLES
        MontageProcessor.INPUT_SCRATCH_MAX_SAMPLES = 5*SR
        try {
            await processor.calculateSignalsForPart(5, 10, false)
            const kept = hooks._inputScratch
            expect(kept.length).toBe(5*SR)
            const wide = await processor.calculateSignalsForPart(5, 15, false) as SignalCachePart
            expect(hooks._inputScratch).toBe(kept)
            expect(wide.signals[0].data.length).toBe(10*SR)
            expect(wide.signals[0].data[0]).toBe(5*SR)
            expect(wide.signals[0].data[10*SR - 1]).toBe(15*SR - 1)
        } finally {
            MontageProcessor.INPUT_SCRATCH_MAX_SAMPLES = cap
        }
    })
    test('drops its buffer on release and when the signal arrays are released, and reads again after', async () => {
        const { processor } = await buildPair()
        const hooks = processor as unknown as Hooks
        await processor.calculateSignalsForPart(5, 10, false)
        processor.releaseScratch()
        expect(hooks._inputScratch.length).toBe(0)
        const part = await processor.calculateSignalsForPart(2, 6, false) as SignalCachePart
        expect(part.signals[0].data[0]).toBe(2*SR)
        expect(hooks._inputScratch.length).toBe(4*SR)
        ;(processor as unknown as { _mutex: unknown })._mutex = null
        await processor.releaseSignalArrays()
        expect(hooks._inputScratch.length).toBe(0)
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
        // Only the padded part of each of the two signals was copied, not the window.
        expect((processor as unknown as Hooks)._inputScratch.length).toBe(2*(5 + 2*3)*SR)
    })
})

// A rolling window can hold a run of signal that starts after the window does, read first at the view after a jump.
// The buffer before the run holds no data of the window, so a part starting there has nothing to be derived from.
describe('A run starting after the window start', () => {
    test('answers a part starting before the run with an empty part', async () => {
        const { writer, processor } = await buildPair([[0, DATA_LENGTH]])
        // Simulate a window whose run starts at 8 s: the samples before it are left over from another window.
        await writer.setDataFieldValue(BiosignalMutex.SIGNAL_UPDATED_START_NAME, 8*SR, [0])
        const part = await processor.calculateSignalsForPart(5, 10, false) as SignalCachePart
        expect(part.start).toBe(5)
        expect(part.signals[0].data.length).toBe(0)
    })
    test('derives a part starting at the run start', async () => {
        const { writer, processor } = await buildPair([[0, DATA_LENGTH]])
        await writer.setDataFieldValue(BiosignalMutex.SIGNAL_UPDATED_START_NAME, 8*SR, [0])
        const part = await processor.calculateSignalsForPart(8, 13, false) as SignalCachePart
        expect(part.signals[0].data.length).toBe(5*SR)
        expect(part.signals[0].data[0]).toBe(8*SR)
    })
})

describe('A run ending short of the recording end', () => {
    test('answers a part ending after the run with an empty part', async () => {
        const { processor } = await buildPair([[0, 10]])
        const part = await processor.calculateSignalsForPart(8, 13, false) as SignalCachePart
        expect(part.start).toBe(8)
        expect(part.signals[0].data.length).toBe(0)
    })
    test('derives a part ending at the run end', async () => {
        const { processor } = await buildPair([[0, 10]])
        const part = await processor.calculateSignalsForPart(5, 10, false) as SignalCachePart
        expect(part.signals[0].data.length).toBe(5*SR)
        expect(part.signals[0].data[0]).toBe(5*SR)
    })
})

describe('A part derived from raw signals the caller supplies', () => {
    test('derives the read from the input instead of the window', async () => {
        const { processor } = await buildPair([[0, 5]])
        // The window holds only the first five seconds; the input holds 20-30 s as a source read answers it.
        const input = new Float32Array(10*SR)
        for (let i = 0; i < input.length; i++) {
            input[i] = 1000 + i
        }
        const part = await processor.getSignals([22, 24], {
            input: { start: 20, end: 30, signals: [{ data: input, samplingRate: SR }] },
        }) as SignalCachePart
        expect(part.signals[0].data.length).toBe(2*SR)
        expect(part.signals[0].data[0]).toBe(1000 + 2*SR)
    })
})

// The memory manager moves the region a montage reads when a region below it is released. The buffer seqlock is
// odd while it does and differs once it has, and the views the montage holds are the ones from before
// until its worker has been told of the move.
describe('A rearrange of the buffer during a read', () => {
    const seqlock = (writer: BiosignalMutex) => new Int32Array(writer.writeLockBuffer as SharedArrayBuffer, 0, 1)

    test('couples the reading side to the buffer seqlock', async () => {
        const { writer, processor } = await buildPair()
        const consumer = (processor as unknown as { _mutex: BiosignalMutex })._mutex
        expect(writer.propertiesForCoupling.seqlockPosition).toBe(0)
        expect(consumer.seqlockValue(BiosignalMutex.MUTEX_SCOPE.INPUT)).toBe(0)
        Atomics.add(seqlock(writer), 0, 2)
        expect(consumer.seqlockValue(BiosignalMutex.MUTEX_SCOPE.INPUT)).toBe(2)
    })
    test('discards the read while the rearrange is under way', async () => {
        const { writer, processor } = await buildPair()
        Atomics.add(seqlock(writer), 0, 1)
        const part = await processor.calculateSignalsForPart(5, 10, false) as SignalCachePart
        expect(part.start).toBe(5)
        expect(part.end).toBe(10)
        expect(part.signals[0].data.length).toBe(0)
    })
    test('discards the read when the rearrange lands during the copy', async () => {
        const { writer, processor } = await buildPair()
        const hooks = processor as unknown as Hooks
        const copy = hooks._copyInput.bind(processor)
        hooks._copyInput = (...args: unknown[]) => {
            const input = copy(...args)
            Atomics.add(seqlock(writer), 0, 2)
            return input
        }
        const part = await processor.calculateSignalsForPart(5, 10, false) as SignalCachePart
        expect(part.start).toBe(5)
        expect(part.signals[0].data.length).toBe(0)
    })
    test('derives the read once the rearrange is done', async () => {
        const { writer, processor } = await buildPair()
        Atomics.add(seqlock(writer), 0, 2)
        const part = await processor.calculateSignalsForPart(5, 10, false) as SignalCachePart
        expect(part.signals[0].data.length).toBe(5*SR)
        expect(part.signals[0].data[0]).toBe(5*SR)
    })
    test('reads a buffer of its own, which has no buffer seqlock, as before', async () => {
        const sab = new SharedArrayBuffer(4096*4)
        const writer = new BiosignalMutex()
        await writer.initSignalBuffers(
            { start: 0, end: 0, signals: [{ data: new Float32Array(), samplingRate: SR }] },
            DATA_LENGTH,
            sab,
            0
        )
        expect(writer.propertiesForCoupling.seqlockPosition).toBeNull()
        expect(writer.seqlockValue(BiosignalMutex.MUTEX_SCOPE.OUTPUT)).toBeNull()
        // The first element is the mutex's own lock here, and a reader holding it is not a rearrange.
        expect(await writer.lock(BiosignalMutex.MUTEX_SCOPE.OUTPUT, BiosignalMutex.OPERATION_MODE.READ)).toBe(true)
        expect(new Int32Array(sab)[0]).toBe(1)
        writer.unlock(BiosignalMutex.MUTEX_SCOPE.OUTPUT, BiosignalMutex.OPERATION_MODE.READ)
        await writer.insertSignals({
            start: 0, end: 1, signals: [{ data: new Float32Array(SR).fill(3), samplingRate: SR }],
        })
        expect((await writer.asCachePart()).signals[0].data[0]).toBe(3)
    })
})
