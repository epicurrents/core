/**
 * Contract tests for the run of signal a rolling window holds, against a real shared-memory mutex.
 *
 * The cache records one updated range per signal, so every sample inside it must be one the reader wrote for the
 * window it is in. A slide reads the view first and grows the run outward from it, and a window moving while the run
 * is still growing keeps the part of the run it shares with the previous window, from where that part starts rather
 * than from the window start. The reader under test reads a ramp, so a sample tells by its value whether it was read
 * for its position.
 *
 * @package    epicurrents/core
 * @copyright  2026 Sampsa Lohi
 * @license    Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import GenericSignalReader from '../../src/assets/reader/GenericSignalReader'
import BiosignalMutex from '../../src/assets/biosignal/service/BiosignalMutex'
import SETTINGS from '../../src/config/Settings'
import type { SignalCachePart, SignalRequest } from '../../src/types'

const SR = 10
const BLOCK = 10
const BLOCKS = 10

/** The value the ramp holds at `time` seconds; never zero, so an unwritten sample cannot pass for one. */
const rampAt = (time: number) => 1 + Math.round(time*SR)

class RampReader extends GenericSignalReader {
    reads: string[] = []

    constructor () {
        super(Float32Array)
    }

    protected _cacheTimeToRecordingTime (time: number) {
        return time
    }

    protected _finaliseSignalPart () {
        // The ramp needs no correction.
    }

    protected async _readSignalPart (start: number, end: number): Promise<SignalCachePart> {
        this.reads.push(`${start}-${end}`)
        const data = Float32Array.from({ length: Math.round((end - start)*SR) }, (_v, i) => rampAt(start) + i)
        return { start, end, signals: [{ data, samplingRate: SR }] }
    }

    protected _recordingTimeToCacheTime (time: number) {
        return time
    }

    getEvents () {
        return []
    }

    getInterruptions () {
        return []
    }
}

const setup = async () => {
    const reader = new RampReader()
    const mutex = new BiosignalMutex()
    await mutex.initSignalBuffers(
        { start: 0, end: 0, signals: [{ data: new Float32Array(), samplingRate: SR }] },
        3*BLOCK,
        new SharedArrayBuffer(4096*16),
        1
    )
    const raw = reader as unknown as Record<string, unknown>
    raw._mutex = mutex
    raw._isMutexReady = true
    raw._fileTypeHeader = {}
    raw._useRolling = true
    raw._maxDataBlocks = 3
    raw._totalDataLength = BLOCKS*BLOCK
    raw._totalRecordingLength = BLOCKS*BLOCK
    raw._dataUnitDuration = 1
    raw._dataBlocks = Array.from({ length: BLOCKS }, (_, i) => ({
        startRecord: i*BLOCK,
        endRecord: (i + 1)*BLOCK,
        startTime: i*BLOCK,
        endTime: (i + 1)*BLOCK,
        startBytePos: 0,
        endBytePos: 0,
        data: null,
        loaded: false,
    }))
    return { reader, mutex }
}

/** Settle a request and every slide it started. */
const settle = async (reader: RampReader, request: SignalRequest) => {
    if (request.status === 'pending' || request.status === 'partial') {
        await request.ready
    }
    const pending = () => (reader as unknown as { _pendingSlide: { done: Promise<boolean> } | null })._pendingSlide
    while (pending()) {
        await pending()!.done
    }
}

/** Times, in seconds, within the run the cache reports whose samples were not read for them. */
const badSamples = async (reader: RampReader, mutex: BiosignalMutex) => {
    const run = await (reader as unknown as { _residentRange: () => Promise<number[] | null> })._residentRange()
    const part = await mutex.asCachePart()
    const bad = [] as number[]
    if (!run) {
        return { bad, run }
    }
    const data = part.signals[0].data
    for (let i = Math.round((run[0] - part.start)*SR); i < Math.round((run[1] - part.start)*SR); i++) {
        if (data[i] !== rampAt(part.start) + i) {
            bad.push(part.start + i/SR)
        }
    }
    return { bad, run }
}

const until = async (cond: () => boolean) => {
    const deadline = Date.now() + 3000
    while (!cond()) {
        if (Date.now() > deadline) {
            throw new Error('Timed out waiting for condition.')
        }
        await new Promise(resolve => setTimeout(resolve, 1))
    }
}

describe('the run a rolling window holds', () => {
    const saved = { ...SETTINGS.app }

    beforeEach(() => {
        SETTINGS.app.dataBlockChunkDuration = 3
        SETTINGS.app.signalLoadingYieldMs = 0
    })

    afterEach(() => {
        SETTINGS.app.dataBlockChunkDuration = saved.dataBlockChunkDuration
        SETTINGS.app.signalLoadingYieldMs = saved.signalLoadingYieldMs
    })

    test('a jump past the window reads the view first and fills the new window with its own samples', async () => {
        const { reader, mutex } = await setup()
        await settle(reader, await reader.requestSignals([0, 2]))
        reader.reads.length = 0
        await settle(reader, await reader.requestSignals([55, 57]))
        expect(reader.reads[0]).toBe('55-57')
        expect(await badSamples(reader, mutex)).toEqual({ bad: [], run: [40, 70] })
    })

    test('a window moving forward before the run grew back to its block start keeps the run start', async () => {
        const { reader, mutex } = await setup()
        await settle(reader, await reader.requestSignals([0, 2]))
        SETTINGS.app.signalLoadingYieldMs = 5
        reader.reads.length = 0
        // The view lands late in block 5 and the slide is still reading it when the view moves on to block 6.
        await reader.requestSignals([58, 59])
        await until(() => reader.reads.includes('59-60'))
        await settle(reader, await reader.requestSignals([61, 63]))
        const { bad, run } = await badSamples(reader, mutex)
        expect(bad).toEqual([])
        expect(run).toEqual([50, 80])
        // The part of block 5 the run had not reached was read rather than taken for loaded.
        expect(reader.reads).toContain('50-52')
    })

    test('a window moving backward before the run grew back keeps the run start', async () => {
        const { reader, mutex } = await setup()
        await settle(reader, await reader.requestSignals([0, 2]))
        SETTINGS.app.signalLoadingYieldMs = 5
        reader.reads.length = 0
        await reader.requestSignals([58, 59])
        await until(() => reader.reads.includes('59-60'))
        await settle(reader, await reader.requestSignals([45, 47]))
        const { bad, run } = await badSamples(reader, mutex)
        expect(bad).toEqual([])
        expect(run).toEqual([30, 60])
    })
})
