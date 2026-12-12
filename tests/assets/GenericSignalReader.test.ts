/**
 * Unit tests for GenericSignalReader class.
 * @package    epicurrents/core
 * @copyright  2025 Sampsa Lohi
 * @license    Apache-2.0
 */

import { readFileSync } from 'node:fs'
import { Log } from 'scoped-event-log'
import GenericSignalReader from '../../src/assets/reader/GenericSignalReader'

vi.mock('scoped-event-log', () => ({
    Log: { debug: vi.fn(), error: vi.fn(), warn: vi.fn(), info: vi.fn() }
}))

vi.mock('../../src/util', () => ({
    combineSignalParts: vi.fn().mockReturnValue(true),
    MB_BYTES: 1048576,
    NUMERIC_ERROR_VALUE: -1,
    partsNotCached: vi.fn().mockReturnValue([]),
    sleep: vi.fn().mockResolvedValue(undefined),
}))

vi.mock('../../src/util/constants', () => ({
    FLOAT32_EPS: 1.1920928955078125e-07,
    NUMERIC_ERROR_VALUE: -1,
}))

vi.mock('@stdlib/constants-float32', () => ({
    EPS: 1.1920928955078125e-07,
}))

vi.mock('asymmetric-io-mutex', () => ({
    __esModule: true,
    default: { EMPTY_FIELD: -1 },
    IOMutex: vi.fn(),
    MutexExportProperties: {},
}))

vi.mock('../../src/assets/biosignal', () => ({
    BiosignalCache: vi.fn().mockImplementation(() => ({
        outputRangeStart: Promise.resolve(0),
        outputRangeEnd: Promise.resolve(100),
        outputSignalUpdatedRanges: [],
        outputSignalSamplingRates: [],
        insertSignals: vi.fn().mockResolvedValue(undefined),
        asCachePart: vi.fn().mockResolvedValue({ start: 0, end: 100, signals: [] }),
        invalidateOutputSignals: vi.fn(),
        releaseBuffers: vi.fn(),
    })),
    BiosignalMutex: vi.fn().mockImplementation(() => ({
        propertiesForCoupling: {},
        initSignalBuffers: vi.fn(),
        outputRangeStart: Promise.resolve(0),
        outputRangeEnd: Promise.resolve(100),
        outputSignalUpdatedRanges: [],
        outputSignalSamplingRates: [],
        releaseBuffers: vi.fn(),
    })),
    GenericBiosignalHeader: vi.fn(),
}))

vi.mock('../../src/config/Settings', () => ({
    __esModule: true,
    default: {
        app: {
            dataChunkSize: 1048576,
            maxLoadCacheSize: 104857600,
        }
    },
}))

class TestSignalReader extends GenericSignalReader {
    constructor(dataEncoding: any = Float32Array, settings?: any) {
        super(dataEncoding, settings)
    }
    // Expose protected properties for testing
    get testFile() { return this._file }
    set testFile(v: any) { this._file = v }
    get testUrl() { return this._url }
    get testFilePos() { return this._filePos }
    get testIsMutexReady() { return this._isMutexReady }
    set testIsMutexReady(v: boolean) { this._isMutexReady = v }
    get testDataOffset() { return this._dataOffset }
    set testDataOffset(v: number) { this._dataOffset = v }
    set testDataUnitDuration(v: number) { this._dataUnitDuration = v }
    set testDataUnitCount(v: number) { this._dataUnitCount = v }
    set testDataUnitSize(v: number) { this._dataUnitSize = v }
    set testTotalRecordingLength(v: number) { this._totalRecordingLength = v }
    set testTotalDataLength(v: number) { this._totalDataLength = v }
    set testHeader(v: any) { this._header = v }
    set testFileTypeHeader(v: any) { this._fileTypeHeader = v }
    set testDecoder(v: any) { this._decoder = v }
    // Expose the protected materialisation method so tests can pin its math.
    testMaterialiseDerivation(slot: any, sourceSignals: any) {
        return this._materialiseDerivation(slot, sourceSignals)
    }
    // Expose the protected polarity correction so tests can pin which signals it touches.
    testApplyPolarityCorrection(signals: any) {
        return this._applyPolarityCorrection(signals)
    }
    get testDataBlocks() { return this._dataBlocks }
    set testDataBlocks(v: any) { this._dataBlocks = v }
    set testUseRolling(v: boolean) { this._useRolling = v }
    testFinaliseSignalPart(part: any) {
        return this._finaliseSignalPart(part)
    }
    testReadAndCachePart(start: number, process?: any) {
        return this._readAndCachePart(start, process)
    }
    testReadPartFromFile(startFrom: number, dataLength: number) {
        return this._readPartFromFile(startFrom, dataLength)
    }
    testReadSignalPart(start: number, end: number) {
        return this._readSignalPart(start, end, false)
    }
}

describe('GenericSignalReader', () => {
    beforeEach(() => {
        vi.clearAllMocks()
    })

    describe('static properties', () => {
        it('should have read direction constants', () => {
            expect(GenericSignalReader.READ_DIRECTION_ALTERNATING).toBe('alternate')
            expect(GenericSignalReader.READ_DIRECTION_BACKWARD).toBe('backward')
            expect(GenericSignalReader.READ_DIRECTION_FORWARD).toBe('forward')
        })

        it('should have default await timeout', () => {
            expect(GenericSignalReader.AWAIT_DATA_TIMEOUT).toBe(5000)
        })
    })

    describe('constructor', () => {
        it('should use default SETTINGS if none provided', () => {
            const reader = new TestSignalReader()
            expect(reader.SETTINGS).toBeDefined()
            expect(reader.SETTINGS.app.dataChunkSize).toBe(1048576)
        })

        it('should use provided settings', () => {
            const settings = { app: { dataChunkSize: 500, maxLoadCacheSize: 1000 } }
            const reader = new TestSignalReader(Float32Array, settings as any)
            expect(reader.SETTINGS.app.dataChunkSize).toBe(500)
        })
    })

    describe('url getter/setter', () => {
        it('should get and set url', () => {
            const reader = new TestSignalReader()
            expect(reader.url).toBe('')
            reader.url = 'https://example.com/file.edf'
            expect(reader.url).toBe('https://example.com/file.edf')
        })
    })

    describe('setUpdateCallback', () => {
        it('should set callback', () => {
            const reader = new TestSignalReader()
            const cb = vi.fn()
            reader.setUpdateCallback(cb)
            // No public getter, should not throw
        })

        it('should accept null', () => {
            const reader = new TestSignalReader()
            reader.setUpdateCallback(null)
        })
    })

    describe('setupCache', () => {
        it('should create a BiosignalCache', () => {
            const reader = new TestSignalReader()
            const cache = reader.setupCache(100)
            expect(cache).toBeDefined()
            expect(reader.cacheReady).toBe(true)
        })

        it('should warn if already initialized', () => {
            const reader = new TestSignalReader()
            reader.setupCache(100)
            reader.setupCache(100)
            expect(Log.warn).toHaveBeenCalled()
        })
    })

    describe('destroy', () => {
        it('should clean up resources', async () => {
            const reader = new TestSignalReader()
            reader.url = 'https://example.com'
            await reader.destroy()
            expect(reader.url).toBe('')
        })
    })

    describe('_readAndCachePart', () => {
        it('should return error when not set up', async () => {
            const reader = new TestSignalReader()
            const result = await reader.testReadAndCachePart(0)
            expect(result).toBe(-1)
            expect(Log.warn).toHaveBeenCalled()
        })

        it('should return error for out of range start', async () => {
            const reader = new TestSignalReader()
            reader.testDataUnitDuration = 1
            reader.testDataUnitCount = 100
            reader.testDataUnitSize = 256
            reader.testTotalRecordingLength = 100
            reader.setupCache(100)
            const result = await reader.testReadAndCachePart(200)
            expect(result).toBe(-1)
        })

        // A deep link loads the part at the view before the fill from the recording start, so after the fill's first
        // chunk the cache's updated range spans that chunk, the view part and the gap between them. A forward fill
        // that continued from the updated range end would never load the gap, and would stop altogether once the
        // view part reached the cache end.
        describe('a forward fill after a part written ahead of it', () => {
            const SR = 1
            /** Reader whose cache reports `hull` seconds as updated, reading 10 s chunks of a 100 s recording. */
            const makeReader = (hull: [number, number]) => {
                const reader = new TestSignalReader()
                reader.testDataUnitDuration = 1
                reader.testDataUnitCount = 100
                // A tenth of the mocked 1 MiB chunk size, so one chunk is ten data units.
                reader.testDataUnitSize = 104857
                reader.testTotalRecordingLength = 100
                reader.testTotalDataLength = 100
                ;(reader as any)._fallbackCache = {
                    outputRangeStart: Promise.resolve(0),
                    outputRangeEnd: Promise.resolve(100),
                    outputSignalUpdatedRanges: [Promise.resolve({ start: hull[0]*SR, end: hull[1]*SR })],
                    outputSignalSamplingRates: [Promise.resolve(SR)],
                    insertSignals: vi.fn().mockResolvedValue(undefined),
                    releaseBuffers: vi.fn(),
                }
                vi.spyOn(reader as any, '_readSignalPart').mockImplementation(async (...args: unknown[]) => ({
                    start: args[0], end: args[1], signals: [{ data: new Float32Array(10), samplingRate: SR }],
                }))
                vi.spyOn(reader as any, '_finaliseSignalPart').mockImplementation(() => {})
                return reader
            }
            const forwardProcess = () => ({
                continue: true,
                direction: GenericSignalReader.READ_DIRECTION_FORWARD,
                start: 0,
                end: 0,
                inFlightRead: null,
                signals: [],
                target: { start: 0, end: 100, signals: [] },
            })

            it('continues from the end of the chunk it read, not from the end of the updated range', async () => {
                const reader = makeReader([0, 60])
                expect(await reader.testReadAndCachePart(0, forwardProcess() as any)).toBe(10)
            })

            it('does not stop when only the part written ahead reached the cache end', async () => {
                const reader = makeReader([0, 100])
                expect(await reader.testReadAndCachePart(0, forwardProcess() as any)).toBe(10)
            })

            it('stops once its own chunk reaches the cache end', async () => {
                const reader = makeReader([0, 100])
                expect(await reader.testReadAndCachePart(90, forwardProcess() as any)).toBe(-1)
            })

            describe('the cache range it reports after parts written out of order', () => {
                /** Reader as above, recording every range it reports; the view sits at `view`. */
                const makeReportingReader = (view: number) => {
                    const reader = makeReader([0, 100])
                    const ranges = [] as number[][]
                    reader.setUpdateCallback((update) => {
                        ranges.push(update.range as number[])
                    })
                    ;(reader as any)._viewAnchor = view
                    return { reader, ranges }
                }

                it('reports the run around the view while the fill loads before it', async () => {
                    const { reader, ranges } = makeReportingReader(50)
                    await reader.testReadAndCachePart(50)
                    await reader.testReadAndCachePart(0, forwardProcess() as any)
                    expect(ranges).toEqual([[50, 60], [50, 60]])
                })

                it('reports the joined run once the fill reaches the part at the view', async () => {
                    const { reader, ranges } = makeReportingReader(50)
                    await reader.testReadAndCachePart(50)
                    for (let unit = 0; unit < 50; unit += 10) {
                        await reader.testReadAndCachePart(unit, forwardProcess() as any)
                    }
                    expect(ranges.at(-2)).toEqual([50, 60])
                    expect(ranges.at(-1)).toEqual([0, 60])
                })

                it('reports the run the fill is extending when the view lies in a gap', async () => {
                    const { reader, ranges } = makeReportingReader(30)
                    await reader.testReadAndCachePart(50)
                    await reader.testReadAndCachePart(0, forwardProcess() as any)
                    await reader.testReadAndCachePart(10, forwardProcess() as any)
                    expect(ranges).toEqual([[50, 60], [0, 10], [0, 20]])
                })

                it('tells a loaded range from one inside the gap', async () => {
                    const { reader } = makeReportingReader(50)
                    await reader.testReadAndCachePart(50)
                    await reader.testReadAndCachePart(0, forwardProcess() as any)
                    expect((reader as any)._isRangeLoaded([52, 58])).toBe(true)
                    expect((reader as any)._isRangeLoaded([2, 8])).toBe(true)
                    expect((reader as any)._isRangeLoaded([20, 30])).toBe(false)
                    expect((reader as any)._isRangeLoaded([5, 15])).toBe(false)
                })

                it('releases a read awaiting the gap only once the gap is loaded', async () => {
                    const { reader } = makeReportingReader(50)
                    const resolve = vi.fn()
                    ;(reader as any)._awaitData.push({ range: [20, 30], resolve, timedOut: false, timeout: undefined })
                    await reader.testReadAndCachePart(50)
                    await reader.testReadAndCachePart(0, forwardProcess() as any)
                    await reader.testReadAndCachePart(10, forwardProcess() as any)
                    expect(resolve).not.toHaveBeenCalled()
                    await reader.testReadAndCachePart(20, forwardProcess() as any)
                    expect(resolve).toHaveBeenCalledOnce()
                })

                it('counts a range past the end as loaded when a run reaches the end', async () => {
                    const { reader } = makeReportingReader(90)
                    await reader.testReadAndCachePart(90)
                    expect((reader as any)._isRangeLoaded([95, 105])).toBe(true)
                })

                it('joins parts whose bounds differ in the last bits', () => {
                    const reader = makeReader([0, 100])
                    ;(reader as any)._addLoadedPart(0, 0.1*3)
                    ;(reader as any)._addLoadedPart(0.3, 1)
                    expect((reader as any)._loadedParts).toEqual([[0, 1]])
                })

                it('forgets the loaded parts when the signal arrays are released', async () => {
                    const { reader } = makeReportingReader(50)
                    await reader.testReadAndCachePart(50)
                    await reader.releaseSignalArrays()
                    expect((reader as any)._loadedParts).toEqual([])
                })
            })
        })
    })

    describe('_readPartFromFile', () => {
        it('should return null when no URL', async () => {
            const reader = new TestSignalReader()
            const result = await reader.testReadPartFromFile(0, 10)
            expect(result).toBeNull()
            expect(Log.error).toHaveBeenCalled()
        })

        it('should return null when data unit size not set', async () => {
            const reader = new TestSignalReader()
            reader.url = 'https://example.com/file.edf'
            const result = await reader.testReadPartFromFile(0, 10)
            expect(result).toBeNull()
            expect(Log.error).toHaveBeenCalled()
        })

        describe('a recording that does not end on its data-unit grid', () => {
            // 2.5 s of samples in 1 s units of 4 bytes, followed by bytes that are not samples, as a WAV
            // file can carry further chunks after its data chunk.
            const makeReader = () => {
                const reader = new TestSignalReader()
                reader.testDataOffset = 0
                reader.testDataUnitDuration = 1
                reader.testDataUnitSize = 4
                reader.testDataUnitCount = 3
                reader.testTotalDataLength = 2.5
                reader.testTotalRecordingLength = 2.5
                reader.testFile = {
                    data: new File([new Uint8Array(10), new Uint8Array([9, 9, 9, 9])], 'tail.bin'),
                    dataLength: 2.5,
                    length: 2.5,
                    start: 0,
                }
                return reader
            }

            it('reads the final, shorter unit', async () => {
                const part = await makeReader().testReadPartFromFile(2, 0.5)
                expect(part?.data.size).toBe(2)
                expect(part?.dataLength).toBe(0.5)
                expect(part?.length).toBe(0.5)
            })

            it('stops at the end of the samples rather than the end of the file', async () => {
                const part = await makeReader().testReadPartFromFile(0, 2.5)
                const bytes = new Uint8Array(await part!.data.arrayBuffer())
                expect(bytes.length).toBe(10)
                expect(bytes.includes(9)).toBe(false)
                expect(part?.dataLength).toBe(2.5)
            })

            it('reads whole units as before', async () => {
                const part = await makeReader().testReadPartFromFile(0, 2)
                expect(part?.data.size).toBe(8)
                expect(part?.dataLength).toBe(2)
                expect(part?.length).toBe(2)
            })
        })
    })

    describe('_readSignalPart with the decoded signals', () => {
        // Two seconds of two signals in 1 s units of 8 bytes; the decoder stands in for the format.
        const makeReader = (decoded: (number[] | Float32Array)[]) => {
            const reader = new TestSignalReader()
            reader.testDataOffset = 0
            reader.testDataUnitDuration = 1
            reader.testDataUnitSize = 8
            reader.testDataUnitCount = 2
            reader.testTotalDataLength = 2
            reader.testTotalRecordingLength = 2
            reader.testHeader = {
                signals: [{ modality: 'eeg', samplingRate: 2 }, { modality: 'eeg', samplingRate: 2 }],
            }
            reader.testFile = { data: new File([new Uint8Array(16)], 'part.bin'), dataLength: 2, length: 2, start: 0 }
            reader.testDecoder = { decodeData: vi.fn().mockReturnValue({ signals: decoded }) }
            return reader
        }

        it('keeps a decoded Float32Array as it is', async () => {
            const decoded = [new Float32Array([1, 2, 3, 4]), new Float32Array([5, 6, 7, 8])]
            const part = await makeReader(decoded).testReadSignalPart(0, 2)
            expect(part?.signals[0].data).toBe(decoded[0])
            expect(part?.signals[1].data).toBe(decoded[1])
        })

        it('converts a decoded plain array', async () => {
            const part = await makeReader([[1, 2, 3, 4], [5, 6, 7, 8]]).testReadSignalPart(0, 2)
            expect(part?.signals[0].data).toBeInstanceOf(Float32Array)
            expect(Array.from(part!.signals[1].data)).toEqual([5, 6, 7, 8])
        })
    })

    describe('_readSignalPart on a discontinuous recording', () => {
        // Two seconds of data over a five-second recording whose length was read from the source, so three seconds
        // of interruptions in all; the decoder finds them before the first data unit.
        const makeReader = (decodeResult: Record<string, unknown>) => {
            const reader = new TestSignalReader()
            const raw = reader as unknown as Record<string, unknown>
            raw._discontinuous = true
            raw._totalRecordingLengthKnown = true
            reader.testDataOffset = 0
            reader.testDataUnitDuration = 1
            reader.testDataUnitSize = 8
            reader.testDataUnitCount = 2
            reader.testTotalDataLength = 2
            reader.testTotalRecordingLength = 5
            reader.testHeader = {
                signals: [{ modality: 'eeg', samplingRate: 2 }, { modality: 'eeg', samplingRate: 2 }],
            }
            reader.testFile = { data: new File([new Uint8Array(16)], 'part.bin'), dataLength: 2, length: 2, start: 0 }
            reader.testDecoder = { decodeData: vi.fn().mockReturnValue({
                interruptions: new Map([[0, 3]]),
                signals: [[1, 2, 3, 4], [5, 6, 7, 8]],
                ...decodeResult,
            }) }
            return reader
        }

        it('lifts the restriction once the decoded interruptions account for the total', async () => {
            const reader = makeReader({})
            await reader.testReadSignalPart(0, 2)
            expect(reader.exploredEnd).toBe(-1)
        })

        it('keeps the restriction when the decoder reports a timing conflict', async () => {
            const reader = makeReader({ timingConflict: { actualStart: 3, dataUnit: 1, expectedStart: 4 } })
            await reader.testReadSignalPart(0, 2)
            expect(reader.exploredEnd).toBe(5)
            expect(Log.warn).toHaveBeenCalledOnce()
        })
    })

    describe('getSignals', () => {
        it('should return null when cache not set up', async () => {
            const reader = new TestSignalReader()
            const result = await reader.getSignals([0, 10])
            expect(result).toBeNull()
            expect(Log.error).toHaveBeenCalled()
        })

        it('should return null for empty range', async () => {
            const reader = new TestSignalReader()
            reader.testFileTypeHeader = { version: '1.0' }
            reader.setupCache(100)
            const result = await reader.getSignals([5, 5])
            expect(result).toBeNull()
            expect(Log.error).toHaveBeenCalled()
        })
    })

    // The response must carry every datapoint the requested range contains, and its allocation and
    // its source slice must be derived from the same count. Sizing them independently lets them
    // disagree by a datapoint: a short slice leaves a zero at the end of the signal, a long one
    // overruns the array and `set` throws. Rounding the count instead of taking the ceiling drops
    // the last datapoint whenever the range does not land on a sample boundary — imperceptible at
    // EEG rates, but a whole second of a 1 Hz trend.
    describe('getSignals datapoint count', () => {
        class CacheInjectReader extends TestSignalReader {
            // `_cache` is a getter resolving to the mutex or the fallback cache; inject the latter.
            set testCache (value: any) { (this as any)._fallbackCache = value }
        }
        const RECORDING_LENGTH = 100
        /** Cache holding `signals`, reporting them as fully loaded. */
        const makeCache = (signals: { data: Float32Array, samplingRate: number }[]) => ({
            outputRangeStart: Promise.resolve(0),
            outputRangeEnd: Promise.resolve(RECORDING_LENGTH),
            outputSignalUpdatedRanges: signals.map(s => Promise.resolve({ start: 0, end: s.data.length })),
            outputSignalSamplingRates: signals.map(s => Promise.resolve(s.samplingRate)),
            asCachePart: vi.fn().mockResolvedValue({ start: 0, end: RECORDING_LENGTH, signals }),
            insertSignals: vi.fn(),
            releaseBuffers: vi.fn(),
        })
        /** Non-zero ramp, so a datapoint left unwritten is detectable as a zero. */
        const ramp = (n: number) => Float32Array.from({ length: n }, (_, i) => i + 1)
        const makeReader = (signals: { data: Float32Array, samplingRate: number }[]) => {
            const reader = new CacheInjectReader()
            reader.testFileTypeHeader = { version: '1.0' }
            // Recording bounds must be known: updated cache ranges are reported in recording time.
            reader.testTotalRecordingLength = RECORDING_LENGTH
            reader.testTotalDataLength = RECORDING_LENGTH
            reader.testCache = makeCache(signals)
            return reader
        }

        it('copies the samples inside the locked read of a cache that offers one', async () => {
            const source = ramp(100)
            const cache = {
                ...makeCache([{ data: source, samplingRate: 1 }]),
                withCachePart: vi.fn(async (read: (part: unknown) => unknown) => {
                    const part = { start: 0, end: RECORDING_LENGTH, signals: [{ data: source, samplingRate: 1 }] }
                    const result = read(part)
                    // What the cache holds changes once the lock is released.
                    source.fill(0)
                    return result
                }),
            }
            const reader = new CacheInjectReader()
            reader.testFileTypeHeader = { version: '1.0' }
            reader.testTotalRecordingLength = RECORDING_LENGTH
            reader.testTotalDataLength = RECORDING_LENGTH
            reader.testCache = cache
            const result = await reader.getSignals([0, 3])
            expect(cache.withCachePart).toHaveBeenCalledTimes(1)
            expect(cache.asCachePart).not.toHaveBeenCalled()
            expect(Array.from(result!.signals[0].data)).toEqual([1, 2, 3])
        })

        it('returns every datapoint of a range that does not end on a sample boundary', async () => {
            const reader = makeReader([{ data: ramp(100), samplingRate: 1 }])
            // [0, 10.3) at 1 Hz holds the datapoints at t = 0…10.
            const result = await reader.getSignals([0, 10.3])
            expect(result?.signals[0].data.length).toBe(11)
        })

        it('does not leave a zero datapoint at the end of the signal', async () => {
            const reader = makeReader([{ data: ramp(100), samplingRate: 1 }])
            const result = await reader.getSignals([0, 10.3])
            const data = result!.signals[0].data
            expect(data[data.length - 1]).toBe(11)
        })

        it('fills a range offset from the sample grid without overrunning the response', async () => {
            const reader = makeReader([{ data: ramp(100), samplingRate: 1 }])
            const result = await reader.getSignals([3.4, 13.7])
            const data = result!.signals[0].data
            expect(data.length).toBe(11)
            expect(data[data.length - 1]).not.toBe(0)
        })

        it('keeps the count exact when the range lands on a sample boundary', async () => {
            const reader = makeReader([{ data: ramp(4000), samplingRate: 256 }])
            const result = await reader.getSignals([0, 10])
            expect(result?.signals[0].data.length).toBe(2560)
        })

        it('splices the gaps of a discontinuous recording in as zeros', async () => {
            const reader = makeReader([{ data: ramp(100), samplingRate: 1 }, { data: ramp(400), samplingRate: 4 }])
            // Gaps of 2 s at cache time 5 and of 1.5 s at cache time 8, which is recording time 10.
            reader.addNewInterruptions(new Map([[5, 2], [8, 1.5]]))
            const result = await reader.getSignals([3, 14])
            // At 1 Hz the 1.5 s gap covers the datapoints at 10 and 11 s, and the data resumes on the next one.
            expect(Array.from(result!.signals[0].data)).toEqual([4, 5, 0, 0, 6, 7, 8, 0, 0, 9, 10])
            const fast = Array.from(result!.signals[1].data)
            expect(fast).toHaveLength(44)
            expect(fast.slice(0, 8)).toEqual([13, 14, 15, 16, 17, 18, 19, 20])
            expect(fast.slice(8, 16).every(v => v === 0)).toBe(true)
            expect(fast.slice(16, 28)).toEqual([21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32])
            expect(fast.slice(28, 34).every(v => v === 0)).toBe(true)
            expect(fast.slice(34)).toEqual([33, 34, 35, 36, 37, 38, 39, 40, 41, 42])
        })

        it('returns a range lying wholly inside a gap as zeros', async () => {
            const reader = makeReader([{ data: ramp(100), samplingRate: 1 }])
            reader.addNewInterruptions(new Map([[5, 10]]))
            const result = await reader.getSignals([6, 9])
            expect(Array.from(result!.signals[0].data)).toEqual([0, 0, 0])
        })

        it('clips a gap whose rounded end runs past the response', async () => {
            // At 1 Hz the gap's start rounds up from 0.5 and its length up from 1.5, together one datapoint more
            // than the two the range holds.
            const reader = makeReader([{ data: ramp(100), samplingRate: 1 }])
            reader.addNewInterruptions(new Map([[0.5, 1.5]]))
            const result = await reader.getSignals([0, 2])
            expect(Array.from(result!.signals[0].data)).toEqual([1, 0])
        })

        it('counts each channel at its own sampling rate', async () => {
            const reader = makeReader([
                { data: ramp(4000), samplingRate: 256 },
                { data: ramp(100), samplingRate: 1 },
            ])
            const result = await reader.getSignals([0, 10.3])
            expect(result?.signals[0].data.length).toBe(Math.ceil(10.3*256))
            expect(result?.signals[1].data.length).toBe(11)
        })
    })

    // Cross-activation race regression tests. The drain in `releaseSignalArrays`
    // and the cascade from `releaseCache` are documented in CLAUDE.md under
    // "Three-level cache lifecycle" — removing or reordering them reintroduces
    // the "stale cache-signals progress message after release ack" race that
    // broke reactivation. These tests pin the observable invariants so a future
    // refactor can't silently undo the fix.
    describe('releaseSignalArrays (Level 1)', () => {
        // Helper: a TestSignalReader with `_cacheProcesses` directly accessible
        // so we can stage in-flight reads without the full cacheSignals harness.
        class CacheTestReader extends TestSignalReader {
            get testCacheProcesses () { return (this as any)._cacheProcesses as any[] }
            pushProc (proc: any) { (this as any)._cacheProcesses.push(proc) }
        }

        it('cancels all in-progress caching loops (sets proc.continue=false)', async () => {
            const reader = new CacheTestReader()
            const procs = [
                { continue: true, inFlightRead: null },
                { continue: true, inFlightRead: null },
                { continue: true, inFlightRead: null },
            ]
            procs.forEach(p => reader.pushProc(p))
            await reader.releaseSignalArrays()
            for (const p of procs) {
                expect(p.continue).toBe(false)
            }
        })

        it('clears _cacheProcesses after release', async () => {
            const reader = new CacheTestReader()
            reader.pushProc({ continue: true, inFlightRead: null })
            reader.pushProc({ continue: true, inFlightRead: null })
            expect(reader.testCacheProcesses.length).toBe(2)
            await reader.releaseSignalArrays()
            expect(reader.testCacheProcesses.length).toBe(0)
        })

        it('awaits any in-flight chunk read before resolving (drain invariant)', async () => {
            const reader = new CacheTestReader()
            // Construct a deferred to act as the currently-running _readAndCachePart chunk.
            let resolveChunk!: (v: number) => void
            const inFlightRead = new Promise<number>(resolve => { resolveChunk = resolve })
            reader.pushProc({ continue: true, inFlightRead })

            // Start the release — should NOT resolve until the in-flight chunk resolves.
            let released = false
            const releasePromise = reader.releaseSignalArrays().then(() => { released = true })

            // Yield enough microtasks that any synchronous resolution would have flipped `released`.
            await Promise.resolve()
            await Promise.resolve()
            expect(released).toBe(false)

            // Resolve the in-flight chunk — release should now complete.
            resolveChunk(42)
            await releasePromise
            expect(released).toBe(true)
            // And the process list should be cleared.
            expect(reader.testCacheProcesses.length).toBe(0)
        })
    })

    describe('releaseCache (Level 2) cascades to Level 1', () => {
        it('calls releaseSignalArrays before tearing down the cache', async () => {
            const reader = new TestSignalReader()
            reader.setupCache(100)
            // Spy on the Level 1 method; releaseCache must invoke it.
            const level1Spy = vi.spyOn(reader, 'releaseSignalArrays')
            await reader.releaseCache()
            expect(level1Spy).toHaveBeenCalled()
            // And the cache is gone afterwards (full Level 2 teardown).
            expect(reader.cacheReady).toBe(false)
        })
    })

    describe('_materialiseDerivation', () => {
        const makeSource = (data: number[]) => ({
            data: new Float32Array(data),
            samplingRate: 100,
        })

        it('computes magnitude as sqrt of squared sum of active inputs', () => {
            const reader = new TestSignalReader()
            const sources = [
                makeSource([3, 0, 1]),
                makeSource([4, 0, 0]),
                makeSource([0, 0, 0]),
            ]
            const slot = {
                active: [0, 1, 2],
                operation: 'magnitude' as const,
                reference: [],
                sampleCount: 3,
                samplingRate: 100,
            }
            const out = reader.testMaterialiseDerivation(slot, sources)
            // sqrt(9 + 16 + 0) = 5; sqrt(0 + 0 + 0) = 0; sqrt(1 + 0 + 0) = 1.
            expect(Array.from(out)).toEqual([5, 0, 1])
        })

        it('applies per-input weights before squaring in magnitude', () => {
            const reader = new TestSignalReader()
            const sources = [
                makeSource([1, 1]),
                makeSource([1, 1]),
            ]
            const slot = {
                // Weight 3 on the first input, default 1 on the second.
                // sqrt((1*3)^2 + (1*1)^2) = sqrt(9 + 1) = sqrt(10).
                active: [[0, 3], [1]] as any,
                operation: 'magnitude' as const,
                reference: [],
                sampleCount: 2,
                samplingRate: 100,
            }
            const out = reader.testMaterialiseDerivation(slot, sources)
            expect(out[0]).toBeCloseTo(Math.sqrt(10))
            expect(out[1]).toBeCloseTo(Math.sqrt(10))
        })

        it('computes linear derivation as active mean minus reference mean', () => {
            const reader = new TestSignalReader()
            const sources = [
                makeSource([10, 20]),  // active
                makeSource([2, 4]),    // reference
            ]
            const slot = {
                active: [0],
                operation: 'linear' as const,
                reference: [[1]] as any,
                sampleCount: 2,
                samplingRate: 100,
            }
            const out = reader.testMaterialiseDerivation(slot, sources)
            // [10 - 2, 20 - 4]
            expect(Array.from(out)).toEqual([8, 16])
        })

        it('returns empty array when active inputs are empty', () => {
            const reader = new TestSignalReader()
            const slot = {
                active: [] as any,
                operation: 'magnitude' as const,
                reference: [],
                sampleCount: 0,
                samplingRate: 100,
            }
            const out = reader.testMaterialiseDerivation(slot, [])
            expect(out.length).toBe(0)
        })

        it('returns empty array when first active input is missing from sources', () => {
            const reader = new TestSignalReader()
            const slot = {
                active: [5] as any,  // index 5 doesn't exist
                operation: 'magnitude' as const,
                reference: [],
                sampleCount: 0,
                samplingRate: 100,
            }
            const out = reader.testMaterialiseDerivation(slot, [])
            expect(out.length).toBe(0)
        })
    })

    describe('setSignalPolarityInverted', () => {
        const makeReader = () => {
            const reader = new TestSignalReader()
            const header = {
                signals: [{ label: 'Ch0' }, { label: 'Ch1' }] as any[],
                setSignalPolarityInverted: vi.fn((inverted: boolean, ...indices: number[]) => {
                    const marked = indices.length ? indices : header.signals.map((_, i) => i)
                    for (const index of marked) {
                        header.signals[index].invertPolarity = inverted
                    }
                }),
            }
            reader.testHeader = header
            return { header, reader }
        }

        it('marks every signal in the header when no index is given', async () => {
            const { header, reader } = makeReader()
            expect(await reader.setSignalPolarityInverted(true)).toBe(true)
            expect(header.signals.map(s => s.invertPolarity)).toEqual([true, true])
        })

        it('marks only the given signals', async () => {
            const { header, reader } = makeReader()
            await reader.setSignalPolarityInverted(true, 1)
            expect(header.signals.map(s => s.invertPolarity)).toEqual([undefined, true])
        })

        it('marks a whole group of signals in one call, which costs one re-read', async () => {
            const { header, reader } = makeReader()
            const cacheSignals = vi.spyOn(reader, 'cacheSignals').mockResolvedValue(true)
            await reader.setSignalPolarityInverted(true, 0, 1)
            expect(header.signals.map(s => s.invertPolarity)).toEqual([true, true])
            // Marking them one at a time would drop and refill the cache once per signal.
            expect(cacheSignals).toHaveBeenCalledTimes(1)
        })

        it('drops the cached samples, which were decoded under the previous setting', async () => {
            const { reader } = makeReader()
            const cache = reader.setupCache(10) as any
            await cache.insertSignals({
                start: 0,
                end: 1,
                signals: [{ data: new Float32Array([1, 2]), samplingRate: 2 }],
            })
            expect((await cache.asCachePart()).signals).toHaveLength(1)
            await reader.setSignalPolarityInverted(true)
            expect((await cache.asCachePart()).signals).toHaveLength(0)
        })

        it('marks rolling-window blocks for reload', async () => {
            const { reader } = makeReader()
            reader.testUseRolling = true
            reader.testDataBlocks = [{ loaded: true }, { loaded: true }]
            await reader.setSignalPolarityInverted(true)
            expect(reader.testDataBlocks.map((b: any) => b.loaded)).toEqual([false, false])
        })

        it('re-reads a fully cached recording, which nothing else would', async () => {
            const { reader } = makeReader()
            reader.testUseRolling = false
            const cacheSignals = vi.spyOn(reader, 'cacheSignals').mockResolvedValue(true)
            await reader.setSignalPolarityInverted(true)
            // Without this the cache stays empty after the invalidation and every channel reads
            // as flat: the progressive pass runs once at load and no request re-triggers it.
            expect(cacheSignals).toHaveBeenCalled()
        })

        it('fails when the reader has no header', async () => {
            const reader = new TestSignalReader()
            expect(await reader.setSignalPolarityInverted(true)).toBe(false)
        })
    })

    describe('_finaliseSignalPart', () => {
        const makeReader = (invertFlags: (boolean | undefined)[]) => {
            const reader = new TestSignalReader()
            reader.testHeader = {
                signals: invertFlags.map((invertPolarity, i) => ({ label: `Ch${i}`, invertPolarity })),
            }
            return reader
        }
        const makePart = (...datas: number[][]) => ({
            start: 0,
            end: 1,
            signals: datas.map(data => ({ data: new Float32Array(data), samplingRate: 100 })),
        })

        it('corrects a part decoded by a format that overrides the read', () => {
            // The call sites apply the correction, not `_readSignalPart` itself: a format with its
            // own decode overrides that method and never reaches logic placed inside it.
            const reader = makeReader([true, false])
            const part = makePart([1, -2], [3, 4])
            reader.testFinaliseSignalPart(part)
            expect(Array.from(part.signals[0].data)).toEqual([-1, 2])
            expect(Array.from(part.signals[1].data)).toEqual([3, 4])
        })

        it('recomputes a derivation slot from the corrected sources', () => {
            const reader = makeReader([true, false])
            reader.setupCache(10, [{
                active: [0],
                operation: 'linear' as const,
                reference: [[1]] as any,
                sampleCount: 2,
                samplingRate: 100,
            }])
            // The third slot holds the derivation the decode produced from uncorrected sources.
            const part = makePart([3, 3], [4, 4], [-1, -1])
            reader.testFinaliseSignalPart(part)
            // Corrected active is -3, reference stays 4, so the derivation is -7 — neither the
            // decode's -1 nor its negation.
            expect(Array.from(part.signals[2].data)).toEqual([-7, -7])
        })

        it('does nothing without a header, rather than writing a derivation over a source', () => {
            const reader = new TestSignalReader()
            reader.setupCache(10, [{
                active: [0],
                operation: 'linear' as const,
                reference: [[1]] as any,
                sampleCount: 2,
                samplingRate: 100,
            }])
            const part = makePart([3, 3], [4, 4])
            reader.testFinaliseSignalPart(part)
            expect(Array.from(part.signals[0].data)).toEqual([3, 3])
            expect(Array.from(part.signals[1].data)).toEqual([4, 4])
        })

        it('leaves a part alone when no signal is marked', () => {
            const reader = makeReader([false, undefined])
            const part = makePart([1, 2], [3, 4])
            reader.testFinaliseSignalPart(part)
            expect(Array.from(part.signals[0].data)).toEqual([1, 2])
            expect(Array.from(part.signals[1].data)).toEqual([3, 4])
        })
    })

    describe('read-path discipline', () => {
        it('finalises every part the read path produces', () => {
            // Both halves of the contract are easy to get wrong in the same way: a new call site
            // that reads a part and forgets to finalise it silently serves uncorrected samples,
            // and nothing else in the suite would notice.
            const source = readFileSync('src/assets/reader/GenericSignalReader.ts', 'utf8')
            const reads = source.split('await this._readSignalPart(').length - 1
            const finalises = source.split('this._finaliseSignalPart(').length - 1
            expect(finalises, 'every awaited read must be followed by a finalise').toBe(reads)
        })
    })

    describe('_applyPolarityCorrection', () => {
        const makeReader = (invertFlags: (boolean | undefined)[]) => {
            const reader = new TestSignalReader()
            reader.testHeader = {
                signals: invertFlags.map((invertPolarity, i) => ({
                    label: `Ch${i}`,
                    invertPolarity,
                })),
            }
            return reader
        }
        const makeSignals = (...datas: number[][]) => datas.map(data => ({
            data: new Float32Array(data),
            samplingRate: 100,
        }))

        it('negates the samples of a signal marked as inverted', () => {
            const reader = makeReader([true])
            const signals = makeSignals([1, -2, 0, 3.5])
            reader.testApplyPolarityCorrection(signals)
            expect(Array.from(signals[0].data)).toEqual([-1, 2, -0, -3.5])
        })

        it('leaves signals that are not marked as inverted untouched', () => {
            const reader = makeReader([false, undefined, true])
            const signals = makeSignals([1, 2], [3, 4], [5, 6])
            reader.testApplyPolarityCorrection(signals)
            expect(Array.from(signals[0].data)).toEqual([1, 2])
            expect(Array.from(signals[1].data)).toEqual([3, 4])
            expect(Array.from(signals[2].data)).toEqual([-5, -6])
        })

        it('is its own inverse, so a double correction restores the samples', () => {
            const reader = makeReader([true])
            const signals = makeSignals([1, -2, 3])
            reader.testApplyPolarityCorrection(signals)
            reader.testApplyPolarityCorrection(signals)
            expect(Array.from(signals[0].data)).toEqual([1, -2, 3])
        })

        it('does not touch signals past the end of the header, such as derivation slots', () => {
            const reader = makeReader([true])
            const signals = makeSignals([1, 2], [3, 4])
            reader.testApplyPolarityCorrection(signals)
            expect(Array.from(signals[0].data)).toEqual([-1, -2])
            expect(Array.from(signals[1].data)).toEqual([3, 4])
        })

        it('does nothing when the reader has no header', () => {
            const reader = new TestSignalReader()
            const signals = makeSignals([1, 2])
            expect(() => reader.testApplyPolarityCorrection(signals)).not.toThrow()
            expect(Array.from(signals[0].data)).toEqual([1, 2])
        })
    })
})
