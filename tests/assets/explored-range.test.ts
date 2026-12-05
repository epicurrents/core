/**
 * Contract tests for the exploration frontier on discontinuous recordings.
 *
 * On a discontinuous file without a complete trusted interruption table, the recording-time↔
 * data-time mapping is only exact within the contiguously decoded span. The frontier tracks
 * that span, ignores detached decodes (which prove nothing about the gaps before them), and
 * clamps rolling-window slide targets and the first read of a whole-recording cache; a complete
 * trusted table lifts the restriction.
 *
 * @package    epicurrents/core
 * @copyright  2026 Sampsa Lohi
 * @license    Apache-2.0
 */

import { Log } from 'scoped-event-log'
import GenericSignalReader from '../../src/assets/reader/GenericSignalReader'

class TestReader extends GenericSignalReader {
    constructor (settings?: ConstructorParameters<typeof GenericSignalReader>[1]) {
        super(Float32Array, settings)
    }
    extend (unitStart: number, unitEnd: number) {
        this._extendExploredUnits(unitStart, unitEnd)
    }
    viewBlockFor (position: number) {
        return this._viewBlockForPosition(position)
    }
}

const buildReader = (discontinuous = true, settings?: ConstructorParameters<typeof GenericSignalReader>[1]) => {
    const reader = new TestReader(settings)
    const raw = reader as unknown as Record<string, unknown>
    raw._discontinuous = discontinuous
    raw._dataUnitDuration = 1
    raw._dataUnitCount = 50
    raw._totalDataLength = 50
    raw._totalRecordingLength = discontinuous ? 60 : 50
    raw._dataBlocks = Array.from({ length: 5 }, (_, i) => ({
        startRecord: i*10,
        endRecord: (i + 1)*10,
        startTime: i*10,
        endTime: (i + 1)*10,
        startBytePos: 0,
        endBytePos: 0,
        data: null,
        loaded: false,
    }))
    return reader
}

describe('Exploration frontier bookkeeping', () => {
    test('contiguous decodes extend the frontier, detached ones do not', () => {
        const reader = buildReader()
        reader.extend(0, 10)
        expect(reader.exploredEnd).toBe(10)
        reader.extend(8, 20)
        expect(reader.exploredEnd).toBe(20)
        // A detached decode (e.g. the last-record duration probe) proves nothing about the
        // gaps before it and must not advance the frontier.
        reader.extend(40, 50)
        expect(reader.exploredEnd).toBe(20)
    })
    test('known interruptions extend the frontier in recording time', () => {
        const reader = buildReader()
        reader.addNewInterruptions(new Map([[5, 3]]))
        reader.extend(0, 10)
        // 10 data units plus the 3-second gap discovered within them.
        expect(reader.exploredEnd).toBe(13)
    })
    test('continuous recordings are unrestricted', () => {
        const reader = buildReader(false)
        expect(reader.exploredEnd).toBe(-1)
    })
    test('a complete trusted interruption table lifts the restriction', () => {
        const reader = buildReader()
        expect(reader.exploredEnd).toBe(0)
        reader.setInterruptions(new Map([[5, 3]]), true)
        expect(reader.exploredEnd).toBe(-1)
    })
    test('a discovered (partial) table keeps the restriction', () => {
        const reader = buildReader()
        reader.setInterruptions(new Map([[5, 3]]))
        expect(reader.exploredEnd).toBe(0)
    })
})

describe('Slide-target clamping', () => {
    test('a slide target beyond the frontier clamps to it', () => {
        const reader = buildReader()
        reader.extend(0, 10)
        // Frontier at 10 s recording time → block 1 (units [10, 20)); an unrestricted scan of
        // position 45 would land in block 4.
        expect(reader.viewBlockFor(45)).toBe(1)
    })
    test('targets within the frontier resolve normally', () => {
        const reader = buildReader()
        reader.extend(0, 30)
        expect(reader.viewBlockFor(25)).toBe(2)
    })
    test('unrestricted recordings never clamp', () => {
        const reader = buildReader(false)
        expect(reader.viewBlockFor(45)).toBe(4)
    })
})

describe('Whole-recording cache start', () => {
    /** A reader whose whole recording fits the cache, with reads recorded rather than made. */
    const buildCachingReader = () => {
        const reader = buildReader(true, {
            app: { maxLoadCacheSize: 1e9, signalLoadingYieldMs: 0 },
        } as unknown as ConstructorParameters<typeof GenericSignalReader>[1])
        const raw = reader as unknown as Record<string, unknown>
        raw._fileTypeHeader = {}
        raw._fallbackCache = {}
        raw._dataUnitSize = 1
        // A negative next position ends the sequential fill after its first read.
        const reads = vi.spyOn(reader as any, '_readAndCachePart').mockResolvedValue(-1)
        return { reader, reads }
    }
    test('a start beyond the frontier reads the part at the frontier first', async () => {
        const { reader, reads } = buildCachingReader()
        reader.extend(0, 10)
        await reader.cacheSignals(45)
        expect(reads.mock.calls[0][0]).toBe(10)
    })
    test('a start beyond an unexplored recording reads nothing ahead of the fill', async () => {
        const { reader, reads } = buildCachingReader()
        await reader.cacheSignals(45)
        expect(reads.mock.calls.map(call => call[0])).toEqual([0])
    })
    test('a start within the frontier reads the part at it first', async () => {
        const { reader, reads } = buildCachingReader()
        reader.extend(0, 30)
        await reader.cacheSignals(25)
        expect(reads.mock.calls[0][0]).toBe(25)
    })
})

describe('Reported cache range', () => {
    /** A reader whose cache holds the given cache-time span, relative to a cache range starting at `rangeStart`. */
    const buildCachedReader = (rangeStart: number, updated: [number, number], gaps: [number, number][]) => {
        const reader = buildReader()
        reader.addNewInterruptions(new Map(gaps))
        const samplingRate = 10
        const raw = reader as unknown as Record<string, unknown>
        raw._fallbackCache = {
            outputRangeStart: Promise.resolve(rangeStart),
            outputRangeEnd: Promise.resolve(rangeStart + 30),
            outputSignalSamplingRates: [Promise.resolve(samplingRate)],
            outputSignalUpdatedRanges: [
                Promise.resolve({ start: updated[0]*samplingRate, end: updated[1]*samplingRate }),
            ],
        }
        return reader as unknown as { _cachedRecordingRange: () => Promise<[number, number]> }
    }
    test('the gaps within the cached span are added once', async () => {
        const reader = buildCachedReader(0, [0, 10], [[5, 3]])
        expect(await reader._cachedRecordingRange()).toEqual([0, 13])
    })
    test('a slid window adds its offset in cache time and converts the sum', async () => {
        const reader = buildCachedReader(10, [0, 10], [[5, 3], [15, 2]])
        // Cache time 10-20 holds the data after both gaps' starts: 10 + 3 and 20 + 3 + 2.
        expect(await reader._cachedRecordingRange()).toEqual([13, 25])
    })
})

describe('Inferred complete interruption table', () => {
    /**
     * A reader of 50 s of data over a 60 s recording, so 10 s of interruptions in all. `known` says whether that
     * total came from the source's own timing.
     */
    const buildInferringReader = (known = true) => {
        const reader = buildReader()
        const raw = reader as unknown as Record<string, unknown>
        raw._totalRecordingLengthKnown = known
        return reader as TestReader & { _setTimingConflict: (conflict: unknown) => void }
    }
    const conflict = { actualStart: 20, dataUnit: 21, expectedStart: 21 }
    test('a single interruption at the start lifts the restriction once read past', () => {
        const reader = buildInferringReader()
        reader.addNewInterruptions(new Map([[0, 10]]))
        expect(reader.exploredEnd).toBe(0)
        reader.extend(0, 1)
        expect(reader.exploredEnd).toBe(-1)
    })
    test('interruption time left unaccounted for keeps the restriction', () => {
        const reader = buildInferringReader()
        reader.addNewInterruptions(new Map([[5, 3]]))
        reader.extend(0, 10)
        expect(reader.exploredEnd).toBe(13)
    })
    test('the restriction lifts when the last interruption is read past', () => {
        const reader = buildInferringReader()
        reader.addNewInterruptions(new Map([[5, 3]]))
        reader.extend(0, 10)
        reader.addNewInterruptions(new Map([[15, 7]]))
        reader.extend(10, 20)
        expect(reader.exploredEnd).toBe(-1)
    })
    test('an interruption keyed at the explored end has not been read past', () => {
        const reader = buildInferringReader()
        reader.addNewInterruptions(new Map([[10, 10]]))
        reader.extend(0, 10)
        expect(reader.exploredEnd).toBe(10)
        reader.extend(10, 11)
        expect(reader.exploredEnd).toBe(-1)
    })
    test('an interruption beyond the explored span does not count', () => {
        // A detached decode may record the time of every unseen interruption before it at its own start.
        const reader = buildInferringReader()
        reader.addNewInterruptions(new Map([[0, 3], [30, 7]]))
        reader.extend(0, 10)
        expect(reader.exploredEnd).toBe(13)
    })
    test('totals equal within rounding count as equal', () => {
        const reader = buildInferringReader()
        reader.addNewInterruptions(new Map([[0, 9.9999999]]))
        reader.extend(0, 1)
        expect(reader.exploredEnd).toBe(-1)
    })
    test('a total not read from the source is never inferred from', () => {
        const reader = buildInferringReader(false)
        reader.addNewInterruptions(new Map([[0, 10]]))
        reader.extend(0, 10)
        expect(reader.exploredEnd).toBe(20)
    })
    test('a continuous recording stays unrestricted', () => {
        const reader = buildReader(false)
        ;(reader as unknown as Record<string, unknown>)._totalRecordingLengthKnown = true
        reader.extend(0, 10)
        expect(reader.exploredEnd).toBe(-1)
    })
    test('a timing conflict prevents the inference', () => {
        const reader = buildInferringReader()
        reader._setTimingConflict(conflict)
        reader.addNewInterruptions(new Map([[0, 10]]))
        reader.extend(0, 1)
        // One data unit after the ten-second interruption.
        expect(reader.exploredEnd).toBe(11)
    })
    test('a timing conflict after the inference revokes it', () => {
        const reader = buildInferringReader()
        reader.addNewInterruptions(new Map([[0, 10]]))
        reader.extend(0, 30)
        reader._setTimingConflict(conflict)
        expect(reader.exploredEnd).toBe(40)
    })
    test('interruptions beyond the total revoke the inference', () => {
        const reader = buildInferringReader()
        reader.addNewInterruptions(new Map([[0, 10]]))
        reader.extend(0, 30)
        expect(reader.exploredEnd).toBe(-1)
        reader.addNewInterruptions(new Map([[35, 2]]))
        expect(reader.exploredEnd).toBe(40)
    })
    test('a trusted complete table is not revoked by the inference', () => {
        const reader = buildInferringReader()
        reader.setInterruptions(new Map([[0, 10]]), true)
        reader.addNewInterruptions(new Map([[35, 2]]))
        expect(reader.exploredEnd).toBe(-1)
    })
    test('a timing conflict is logged once however often it is found', () => {
        const reader = buildInferringReader()
        const warn = vi.spyOn(Log, 'warn')
        reader._setTimingConflict(conflict)
        reader._setTimingConflict({ ...conflict, dataUnit: 30 })
        expect(warn).toHaveBeenCalledOnce()
        warn.mockRestore()
    })
})
