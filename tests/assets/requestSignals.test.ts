/**
 * Contract tests for the reader's view-anchored request protocol.
 *
 * `requestSignals` is the coordinated entry point of the rolling cache: it resolves `ready`
 * when the window is resident, returns a `pending` handle whose `ready` promise settles when
 * a slide completes, supersedes older view-stream requests (newest target wins, in-flight
 * loads aborted), reports hung loads as `error` without wedging the queue, and never moves
 * the window for a non-view stream.
 *
 * The reader under test is a minimal concrete subclass with a controllable block loader and
 * a canned read, so the tests exercise the queue/protocol layer, not the decode math.
 *
 * @package    epicurrents/core
 * @copyright  2026 Sampsa Lohi
 * @license    Apache-2.0
 */

import GenericSignalReader from '../../src/assets/reader/GenericSignalReader'
import BiosignalMutex from '../../src/assets/biosignal/service/BiosignalMutex'
import type { ConfigChannelFilter, SignalCachePart, SignalRequest } from '../../src/types'

/** Wait until `cond` returns true, polling every few milliseconds. */
const until = async (cond: () => boolean) => {
    const deadline = Date.now() + 2000
    while (!cond()) {
        if (Date.now() > deadline) {
            throw new Error('Timed out waiting for condition.')
        }
        await new Promise(resolve => setTimeout(resolve, 2))
    }
}

type PendingLoad = {
    idx: number
    signal?: AbortSignal
    resolve: (ok: boolean) => void
}

class TestReader extends GenericSignalReader {
    /** When true, block loads succeed immediately instead of gating on `blockLoads`. */
    autoLoad = false
    /** Gated block loads in arrival order; resolve one to let the queue proceed. */
    blockLoads: PendingLoad[] = []
    /** When true, blocks load through the real loader and every part read hangs until aborted. */
    hangParts = false
    /** Ranges read from the source, in order. */
    directReads: number[][] = []

    constructor () {
        super(Float32Array)
    }

    protected _recordingTimeToCacheTime (time: number): number {
        return time
    }

    protected async _loadBlockPart (_idx: number, _start: number, _end: number, signal?: AbortSignal) {
        return new Promise<boolean>((_resolve, reject) => {
            signal?.addEventListener('abort', () => reject(new Error('aborted')))
        })
    }

    protected async _loadBlock (idx: number, signal?: AbortSignal, seed?: number[]): Promise<boolean> {
        if (this.hangParts) {
            return super._loadBlock(idx, signal, seed)
        }
        const blocks = (this as unknown as { _dataBlocks: { loaded: boolean }[] })._dataBlocks
        if (this.autoLoad) {
            blocks[idx].loaded = true
            return true
        }
        return new Promise<boolean>((resolve) => {
            let settled = false
            const finish = (ok: boolean) => {
                if (settled) {
                    return
                }
                settled = true
                if (ok) {
                    blocks[idx].loaded = true
                }
                resolve(ok)
            }
            this.blockLoads.push({ idx, signal, resolve: finish })
            signal?.addEventListener('abort', () => finish(false))
        })
    }

    async getSignals (range: number[], _config?: ConfigChannelFilter): Promise<SignalCachePart> {
        return { start: range[0], end: range[1], signals: [] }
    }

    protected async _readDirect (range: number[]): Promise<SignalCachePart | null> {
        this.directReads.push(range)
        return { start: range[0], end: range[1], signals: [] }
    }
}

const setupReader = async (blockCount = 5) => {
    const reader = new TestReader()
    const sab = new SharedArrayBuffer(4096*4)
    const mutex = new BiosignalMutex()
    await mutex.initSignalBuffers(
        { start: 0, end: 0, signals: [{ data: new Float32Array(), samplingRate: 1 }] },
        30,
        sab,
        1
    )
    const raw = reader as unknown as Record<string, unknown>
    raw._mutex = mutex
    raw._isMutexReady = true
    raw._fileTypeHeader = {}
    raw._useRolling = true
    raw._maxDataBlocks = 3
    raw._totalDataLength = blockCount*10
    raw._totalRecordingLength = blockCount*10
    raw._dataBlocks = Array.from({ length: blockCount }, (_, i) => ({
        startRecord: i*10,
        endRecord: (i + 1)*10,
        startTime: i*10,
        endTime: (i + 1)*10,
        startBytePos: 0,
        endBytePos: 0,
        data: null,
        loaded: false,
    }))
    return { reader, mutex, blocks: raw._dataBlocks as { loaded: boolean }[] }
}

describe('requestSignals on the rolling path', () => {
    test('resolves ready without sliding when the window is resident', async () => {
        const { reader, blocks } = await setupReader()
        blocks[0].loaded = true
        blocks[1].loaded = true
        blocks[2].loaded = true
        const result = await reader.requestSignals([5, 15])
        expect(result.status).toBe('ready')
        expect((result as { part: SignalCachePart }).part.start).toBe(5)
        expect(reader.blockLoads.length).toBe(0)
    })
    test('returns pending and resolves ready once the slide completes', async () => {
        const { reader } = await setupReader()
        const request = await reader.requestSignals([5, 15])
        expect(request.status).toBe('pending')
        const ready = (request as { ready: Promise<SignalRequest> }).ready
        // The window [0,2] needs three loads; the queue runs them one at a time.
        for (let i = 0; i < 3; i++) {
            await until(() => reader.blockLoads.length === i + 1)
            reader.blockLoads[i].resolve(true)
        }
        const result = await ready
        expect(result.status).toBe('ready')
        expect((result as { part: SignalCachePart }).part.end).toBe(15)
    })
    test('a newer view request supersedes an older one and aborts its in-flight load', async () => {
        const { reader } = await setupReader()
        const first = await reader.requestSignals([5, 15])
        expect(first.status).toBe('pending')
        await until(() => reader.blockLoads.length === 1)
        const second = await reader.requestSignals([35, 45])
        const firstResult = await (first as { ready: Promise<SignalRequest> }).ready
        expect(firstResult.status).toBe('superseded')
        expect(reader.blockLoads[0].signal?.aborted).toBe(true)
        // The second request proceeds normally: its window is [2,4].
        expect(second.status).toBe('pending')
        for (let i = 1; i < 4; i++) {
            await until(() => reader.blockLoads.length === i + 1)
            reader.blockLoads[i].resolve(true)
        }
        const secondResult = await (second as { ready: Promise<SignalRequest> }).ready
        expect(secondResult.status).toBe('ready')
        expect(reader.blockLoads.slice(1).map(l => l.idx).sort()).toStrictEqual([2, 3, 4])
    })
    test('a newer view request for the same window joins the slide instead of restarting it', async () => {
        // A block load reports each part it reads, and every report brings the viewer back for the
        // same window. Superseding there would abort the load and read the block from the start again.
        const { reader } = await setupReader()
        const first = await reader.requestSignals([5, 15])
        expect(first.status).toBe('pending')
        await until(() => reader.blockLoads.length === 1)
        const second = await reader.requestSignals([7, 17])
        expect(reader.blockLoads[0].signal?.aborted).toBe(false)
        for (let i = 0; i < 3; i++) {
            await until(() => reader.blockLoads.length === i + 1)
            reader.blockLoads[i].resolve(true)
        }
        expect(second.status).toBe('pending')
        const secondResult = await (second as { ready: Promise<SignalRequest> }).ready
        expect(secondResult.status).toBe('ready')
        // One load per block of the window [0,2], none repeated.
        expect(reader.blockLoads.map(l => l.idx)).toStrictEqual([0, 1, 2])
    })
    test('a view request resolves once a part covering its range lands, before the window is loaded', async () => {
        // An hour-long block is read in parts; the plot needs the first seconds of it, and waiting
        // for the whole window kept it blank for a minute on a dense recording.
        const { reader } = await setupReader()
        const raw = reader as unknown as {
            _cachedRecordingRange: () => Promise<[number, number]>
            _pendingSlide: { listeners: Set<() => void> } | null
        }
        let covered: [number, number] = [0, 0]
        raw._cachedRecordingRange = async () => covered
        const request = await reader.requestSignals([5, 15])
        expect(request.status).toBe('pending')
        await until(() => reader.blockLoads.length === 1)
        // The first part of block 0 lands; block 0 is still loading.
        covered = [0, 20]
        for (const listener of [...raw._pendingSlide!.listeners]) {
            listener()
        }
        const result = await (request as { ready: Promise<SignalRequest> }).ready
        expect(result.status).toBe('ready')
        expect(reader.blockLoads.length).toBe(1)
        expect(reader.blockLoads[0].signal?.aborted).toBe(false)
        reader.autoLoad = true
        reader.blockLoads[0].resolve(true)
    })
    test('a hung part read times out to error and the queue keeps working', async () => {
        const originalTimeout = GenericSignalReader.LOAD_BLOCK_TIMEOUT
        GenericSignalReader.LOAD_BLOCK_TIMEOUT = 20
        try {
            const { reader } = await setupReader()
            reader.hangParts = true
            const request = await reader.requestSignals([5, 15])
            expect(request.status).toBe('pending')
            // No part read ever lands: each one times out on its own timer.
            const result = await (request as { ready: Promise<SignalRequest> }).ready
            expect(result.status).toBe('error')
            // The queue is not wedged: a subsequent request with instant loads succeeds.
            reader.hangParts = false
            reader.autoLoad = true
            const retry = await reader.requestSignals([5, 15])
            if (retry.status === 'pending') {
                const retryResult = await retry.ready
                expect(retryResult.status).toBe('ready')
            } else {
                expect(retry.status).toBe('ready')
            }
        } finally {
            GenericSignalReader.LOAD_BLOCK_TIMEOUT = originalTimeout
        }
    })
    test('releasing signal arrays supersedes pending requests and clears residency flags', async () => {
        const { reader, blocks } = await setupReader()
        const request = await reader.requestSignals([5, 15])
        expect(request.status).toBe('pending')
        await until(() => reader.blockLoads.length === 1)
        reader.blockLoads[0].resolve(true)
        expect(blocks[0].loaded).toBe(true)
        await reader.releaseSignalArrays()
        const result = await (request as { ready: Promise<SignalRequest> }).ready
        expect(result.status).toBe('superseded')
        // No block may claim residency into a released buffer.
        expect(blocks.some(b => b.loaded)).toBe(false)
    })
    test('a non-view stream never slides the window', async () => {
        const { reader, mutex } = await setupReader()
        const rangeBefore = [await mutex.outputRangeStart, await mutex.outputRangeEnd]
        const result = await reader.requestSignals([35, 45], undefined, 'trend')
        expect(result.status).toBe('ready')
        expect(reader.blockLoads.length).toBe(0)
        const rangeAfter = [await mutex.outputRangeStart, await mutex.outputRangeEnd]
        expect(rangeAfter).toStrictEqual(rangeBefore)
    })
})

describe('where a slide starts and how a view ahead of it is served', () => {
    test('loads the centre block first, then the blocks after it, then the ones before', async () => {
        const { reader } = await setupReader()
        const request = await reader.requestSignals([25, 30])
        expect(request.status).toBe('pending')
        const order = [] as number[]
        for (let i = 0; i < 3; i++) {
            await until(() => reader.blockLoads.length === i + 1)
            order.push(reader.blockLoads[i].idx)
            reader.blockLoads[i].resolve(true)
        }
        expect(order).toEqual([2, 3, 1])
        await (request as { ready: Promise<SignalRequest> }).ready
    })
    test('a request starting the slide on an empty cache waits for its own seed, not a source read', async () => {
        const { reader } = await setupReader()
        const request = await reader.requestSignals([25, 30])
        await until(() => reader.blockLoads.length === 1)
        expect(reader.directReads).toEqual([])
        reader.autoLoad = true
        reader.blockLoads[0].resolve(true)
        await (request as { ready: Promise<SignalRequest> }).ready
        expect(reader.directReads).toEqual([])
    })
    test('a view the running slide does not read first is read from the source at once', async () => {
        const { reader } = await setupReader()
        const first = await reader.requestSignals([25, 30])
        await until(() => reader.blockLoads.length === 1)
        // Same window, outside the seed: the slide is joined and the view is read from the source.
        const second = await reader.requestSignals([21, 23])
        expect(second.status).toBe('pending')
        const result = await (second as { ready: Promise<SignalRequest> }).ready
        expect(result.status).toBe('ready')
        expect(reader.directReads).toEqual([[21, 23]])
        // The slide carries on: its first load is still the one in flight.
        expect(reader.blockLoads.length).toBe(1)
        expect(reader.blockLoads[0].signal?.aborted).toBe(false)
        reader.autoLoad = true
        reader.blockLoads[0].resolve(true)
        expect((await (first as { ready: Promise<SignalRequest> }).ready).status).toBe('superseded')
    })
})

describe('positioning the window for a view', () => {
    type Slider = { _slideToBlock: (c: number, p: number) => Promise<boolean> }
    const slideTo = (reader: TestReader, center: number, position: number) =>
        (reader as unknown as Slider)._slideToBlock(center, position)

    test('returns at once for a view the running slide does not read first, leaving the slide running', async () => {
        const { reader } = await setupReader()
        const first = await reader.requestSignals([25, 30])
        await until(() => reader.blockLoads.length === 1)
        // Block 2 holds 21 s; the slide started at its seed of 25-30 s and has not read anything yet.
        expect(await slideTo(reader, 2, 21)).toBe(true)
        expect(reader.blockLoads.length).toBe(1)
        expect(reader.blockLoads[0].signal?.aborted).toBe(false)
        reader.autoLoad = true
        reader.blockLoads[0].resolve(true)
        await (first as { ready: Promise<SignalRequest> }).ready
    })
})

describe('requestSignals outside the rolling path', () => {
    test('delegates to the plain read on the full-load path', async () => {
        const { reader } = await setupReader()
        ;(reader as unknown as Record<string, unknown>)._useRolling = false
        const result = await reader.requestSignals([5, 15])
        expect(result.status).toBe('ready')
    })
    test('rejects an empty range', async () => {
        const { reader } = await setupReader()
        const result = await reader.requestSignals([5, 5])
        expect(result.status).toBe('error')
    })
})
