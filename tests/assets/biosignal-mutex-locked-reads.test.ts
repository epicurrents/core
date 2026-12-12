/**
 * BiosignalMutex locked read tests.
 *
 * A locked read holds the lock for as long as its callback runs and no longer, so a getter that returns several
 * values has to read all of them inside one synchronous callback. These tests pin that for the getters that read
 * more than one cell: each takes the lock once, and what it returns is what the buffer holds.
 *
 * @package    epicurrents/core
 * @copyright  2026 Sampsa Lohi
 * @license    Apache-2.0
 */

import BiosignalMutex from '../../src/assets/biosignal/service/BiosignalMutex'
import type { SignalCachePart } from '../../src/types/biosignal'

const SIGNAL_PROPS: SignalCachePart = {
    start: 0,
    end: 0,
    signals: [
        { data: new Float32Array(), samplingRate: 10 },
        { data: new Float32Array(), samplingRate: 5 },
        { data: new Float32Array(), samplingRate: 10 },
    ],
}
const DATA_LENGTH = 30

const buildPair = async () => {
    const sab = new SharedArrayBuffer(2048*4)
    const writer = new BiosignalMutex()
    await writer.initSignalBuffers(structuredClone(SIGNAL_PROPS), DATA_LENGTH, sab, 1)
    await writer.setSignalRange(0, DATA_LENGTH)
    await writer.insertSignals({
        start: 0,
        end: 2,
        signals: [
            { data: Float32Array.from({ length: 20 }, (_, i) => i + 1), samplingRate: 10 },
            { data: Float32Array.from({ length: 10 }, (_, i) => i + 101), samplingRate: 5 },
            { data: Float32Array.from({ length: 20 }, (_, i) => i + 201), samplingRate: 10 },
        ],
    })
    const consumer = new BiosignalMutex({ coupledProps: writer.propertiesForCoupling, inputOnly: true })
    return { consumer, writer }
}

describe('BiosignalMutex locked reads', () => {
    test.each([
        ['input', 'inputSignals'],
        ['output', 'outputSignals'],
    ] as const)('The %s signals of every channel are read under one lock', async (scope, getter) => {
        const { consumer, writer } = await buildPair()
        const mutex = scope === 'input' ? consumer : writer
        const lock = vi.spyOn(mutex, 'lock')
        const unlock = vi.spyOn(mutex, 'unlock')
        const signals = await mutex[getter]
        expect(lock).toHaveBeenCalledTimes(1)
        expect(unlock).toHaveBeenCalledTimes(1)
        expect(signals).toHaveLength(3)
        expect(Array.from(signals[0].subarray(0, 3))).toEqual([1, 2, 3])
        expect(Array.from(signals[1].subarray(0, 3))).toEqual([101, 102, 103])
        expect(Array.from(signals[2].subarray(0, 3))).toEqual([201, 202, 203])
    })
    test.each([
        ['inputRangeAllocated', DATA_LENGTH],
        ['inputRangeEnd', DATA_LENGTH],
        ['inputRangeStart', 0],
    ] as const)('%s is read under one lock', async (getter, expected) => {
        const { consumer } = await buildPair()
        const lock = vi.spyOn(consumer, 'lock')
        const unlock = vi.spyOn(consumer, 'unlock')
        expect(await consumer[getter]).toBe(expected)
        expect(lock).toHaveBeenCalledTimes(1)
        expect(unlock).toHaveBeenCalledTimes(1)
    })
    test('The cache part is read under one lock', async () => {
        const { writer } = await buildPair()
        const lock = vi.spyOn(writer, 'lock')
        const unlock = vi.spyOn(writer, 'unlock')
        const part = await writer.asCachePart()
        expect(lock).toHaveBeenCalledTimes(1)
        expect(unlock).toHaveBeenCalledTimes(1)
        expect(part.start).toBe(0)
        expect(part.end).toBe(DATA_LENGTH)
        expect(part.signals.map(s => s.samplingRate)).toEqual([10, 5, 10])
        expect(part.signals.map(s => [s.start, s.end])).toEqual([[0, 20], [0, 10], [0, 20]])
        expect(Array.from(part.signals[1].data.subarray(0, 3))).toEqual([101, 102, 103])
    })
    test('The reader of a cache part runs while the read lock is held', async () => {
        const { writer } = await buildPair()
        const lockCell = new Int32Array(writer.writeLockBuffer as SharedArrayBuffer, 4, 1)
        const lock = vi.spyOn(writer, 'lock')
        const seen = await writer.withCachePart((part) => {
            return { locked: lockCell[0], samples: Array.from(part.signals[2].data.subarray(0, 3)) }
        })
        expect(lock).toHaveBeenCalledTimes(1)
        expect(seen).toEqual({ locked: BiosignalMutex.READ_LOCK_VALUE, samples: [201, 202, 203] })
        expect(lockCell[0]).toBe(BiosignalMutex.UNLOCKED_VALUE)
    })
    test('The lock is released when the reader of a cache part throws', async () => {
        const { writer } = await buildPair()
        const lockCell = new Int32Array(writer.writeLockBuffer as SharedArrayBuffer, 4, 1)
        await expect(writer.withCachePart(() => {
            throw new Error('reader failed')
        })).rejects.toThrow('reader failed')
        expect(lockCell[0]).toBe(BiosignalMutex.UNLOCKED_VALUE)
    })
    test('The reader of a cache part is not run when the lock cannot be taken', async () => {
        const { writer } = await buildPair()
        vi.spyOn(writer, 'lock').mockResolvedValue(false)
        const reader = vi.fn()
        expect(await writer.withCachePart(reader)).toBeNull()
        expect(reader).not.toHaveBeenCalled()
    })
    test('The input views are given without a lock, header included', async () => {
        const { consumer } = await buildPair()
        const lock = vi.spyOn(consumer, 'lock')
        const views = consumer.inputSignalViewsSync()
        expect(lock).not.toHaveBeenCalled()
        expect(views).toHaveLength(3)
        // Three header elements, then the samples.
        expect(Array.from(views![1].subarray(3, 6))).toEqual([101, 102, 103])
    })
    test('There are no input views to give before an input has been coupled', () => {
        expect(new BiosignalMutex().inputSignalViewsSync()).toBeNull()
    })
    test('The lock is free once the signals have been returned', async () => {
        const { consumer, writer } = await buildPair()
        await consumer.inputSignals
        const lockCell = new Int32Array(writer.writeLockBuffer as SharedArrayBuffer, 4, 1)
        expect(lockCell[0]).toBe(BiosignalMutex.UNLOCKED_VALUE)
    })
})
