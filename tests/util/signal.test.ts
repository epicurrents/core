import {
    calculateAmplitudeEnvelope,
    calculateSignalOffsets,
    combineAllSignalParts,
    combineSignalParts,
    compressAmplitudeValue,
    computeAmplitudeIntegratedEpoch,
    concatTypedNumberArrays,
    fftAnalysis,
    filterSignal,
    floatsAreEqual,
    generateSineWave,
    getAmplitudeBoundaries,
    getChannelFilters,
    getIncludedChannels,
    getSignalScale,
    interpolateSignalValues,
    isContinuousSignal,
    mapMontageChannels,
    markChannelVariants,
    partsNotCached,
    resampleSignal,
    resolveTrendEpochLength,
    resolveTrendEpochStep,
    shouldDisplayChannel,
    shouldFilterSignal,
    trendCoveredEnd,
    trendCoveredStart,
    trendEpochCount,
    trendEpochRange,
} from '../../src/util/signal'
import { BiosignalChannelMarker, BiosignalChannelProperties, type BiosignalChannel, type BiosignalFilters } from '../../src/types/biosignal'
import { CommonBiosignalSettings } from '../../src/types/config'

const baseChannel: BiosignalChannel = {
    name: 'test',
    modality: 'eeg',
    visible: true,
    samplingRate: 250,
    scale: 0,
    averaged: false,
    displayPolarity: 0,
    filters: {
        highpass: null,
        lowpass: null,
        notch: null,
        bandreject: []
    },
    highpassFilter: null,
    label: '',
    laterality: '',
    lowpassFilter: null,
    markers: [],
    notchFilter: null,
    offset: {
        baseline: 0,
        bottom: 0,
        top: 0
    },
    sampleCount: 0,
    sensitivity: 0,
    signal: new Float32Array(),
    unit: '',
    addMarkers: function (..._markers: BiosignalChannelMarker[]): void {
        throw new Error('Function not implemented.')
    },
    setHighpassFilter: function (_value: number | null): void {
        throw new Error('Function not implemented.')
    },
    setLowpassFilter: function (_value: number | null): void {
        throw new Error('Function not implemented.')
    },
    setNotchFilter: function (_value: number | null): void {
        throw new Error('Function not implemented.')
    },
    setSignal: function (_signal: Float32Array): void {
        throw new Error('Function not implemented.')
    },
}

const baseSettings: CommonBiosignalSettings = {
    filterChannelTypes: {
        eeg: ['highpass', 'lowpass', 'notch'],
        ecg: ['lowpass']
    },
    defaultMontages: {},
    defaultSetups: [],
    events: {
        convertPatterns: [],
        ignorePatterns: []
    },
    filterPaddingSeconds: 0,
    labels: {
        convertPatterns: [],
        ignorePatterns: []
    },
    showHiddenChannels: false,
    showMissingChannels: false,
    unloadOnClose: true,
}

describe('Signal utilities', () => {
    describe('combineSignalParts', () => {
        it('should combine consecutive signal parts', () => {
            const partA = {
                start: 0,
                end: 5,
                signals: [{
                    data: new Float32Array([1, 2, 3, 4, 5]),
                    samplingRate: 1
                }]
            }
            const partB = {
                start: 5,
                end: 10,
                signals: [{
                    data: new Float32Array([6, 7, 8, 9, 10]),
                    samplingRate: 1
                }]
            }
            const combined = combineSignalParts(partA, partB)
            expect(combined).toBe(true)
            expect(partA.start).toBe(0)
            expect(partA.end).toBe(10)
            expect(partA.signals[0].data.length).toBe(10)
            expect(Array.from(partA.signals[0].data)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])
        })

        it('should handle overlapping signal parts', () => {
            const partA = {
                start: 0,
                end: 7,
                signals: [{
                    data: new Float32Array([1, 2, 3, 4, 5, 6, 7]),
                    samplingRate: 1
                }]
            }
            const partB = {
                start: 5,
                end: 10,
                signals: [{
                    data: new Float32Array([11, 12, 13, 14, 15]),
                    samplingRate: 1
                }]
            }
            const combined = combineSignalParts(partA, partB)
            expect(combined).toBe(true)
            expect(partA.start).toBe(0)
            expect(partA.end).toBe(10)
            expect(partA.signals[0].data.length).toBe(10)
            expect(Array.from(partA.signals[0].data)).toEqual([1, 2, 3, 4, 5, 11, 12, 13, 14, 15])
        })

        // A part that begins before the existing one arrives whenever a cache is filled out of order, as it is when
        // a recording opened past its start loads the part at the view first. Each sample must stay at its own time.
        describe('a new part that begins before the existing one', () => {
            /** A part over `[start, end)` at 1 Hz whose samples are their own times plus `offset`. */
            const part = (start: number, end: number, offset = 0) => ({
                start,
                end,
                signals: [{
                    data: Float32Array.from({ length: end - start }, (_, i) => start + i + offset),
                    samplingRate: 1,
                }],
            })

            it('prepends an adjacent part', () => {
                const partA = part(5, 10)
                expect(combineSignalParts(partA, part(0, 5))).toBe(true)
                expect(partA.start).toBe(0)
                expect(partA.end).toBe(10)
                expect(Array.from(partA.signals[0].data)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9])
            })

            it('prepends an overlapping part, which supplies the overlapping samples', () => {
                const partA = part(5, 10)
                expect(combineSignalParts(partA, part(0, 7, 100))).toBe(true)
                expect(partA.start).toBe(0)
                expect(partA.end).toBe(10)
                expect(Array.from(partA.signals[0].data)).toEqual([100, 101, 102, 103, 104, 105, 106, 7, 8, 9])
            })

            it('trims by the overlap rather than by the distance between the starts', () => {
                // Starts 5 s apart, overlapping by 2 s: trimming by the distance would drop 8 and 9 as well.
                const partA = part(10, 20)
                expect(combineSignalParts(partA, part(5, 12, 100))).toBe(true)
                expect(partA.start).toBe(5)
                expect(partA.end).toBe(20)
                expect(partA.signals[0].data.length).toBe(15)
                expect(Array.from(partA.signals[0].data.slice(5, 9))).toEqual([110, 111, 12, 13])
            })

            it('prepends in shape mode as well', () => {
                const partA = part(5, 10)
                expect(combineSignalParts(partA, part(0, 5), 'shape')).toBe(true)
                expect(Array.from(partA.signals[0].data)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9])
            })

            it('still refuses a part that ends before the existing one begins', () => {
                const partA = part(5, 10)
                expect(combineSignalParts(partA, part(0, 3))).toBe(false)
                expect(partA.start).toBe(5)
                expect(Array.from(partA.signals[0].data)).toEqual([5, 6, 7, 8, 9])
            })
        })

        it('should insert contained signal parts', () => {
            const partA = {
                start: 0,
                end: 10,
                signals: [{
                    data: new Float32Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]),
                    samplingRate: 1
                }]
            }
            const partB = {
                start: 3,
                end: 6,
                signals: [{
                    data: new Float32Array([11, 12, 13]),
                    samplingRate: 1
                }]
            }
            const combined = combineSignalParts(partA, partB)
            expect(combined).toBe(true)
            expect(partA.start).toBe(0)
            expect(partA.end).toBe(10)
            expect(partA.signals[0].data.length).toBe(10)
            expect(Array.from(partA.signals[0].data)).toEqual([1, 2, 3, 11, 12, 13, 7, 8, 9, 10])
        })

        it('should replacewith overflowing signal part', () => {
            const partA = {
                start: 3,
                end: 6,
                signals: [{
                    data: new Float32Array([11, 12, 13]),
                    samplingRate: 1
                }]
            }
            const partB = {
                start: 0,
                end: 10,
                signals: [{
                    data: new Float32Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]),
                    samplingRate: 1
                }]
            }
            const combined = combineSignalParts(partA, partB)
            expect(combined).toBe(true)
            expect(partA.start).toBe(0)
            expect(partA.end).toBe(10)
            expect(partA.signals[0].data.length).toBe(10)
            expect(Array.from(partA.signals[0].data)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])
        })

        it('should not combine parts with different sampling rates in data mode', () => {
            const partA = {
                start: 0,
                end: 5,
                signals: [{
                    data: new Float32Array([1, 2, 3, 4, 5]),
                    samplingRate: 1
                }]
            }
            const partB = {
                start: 5,
                end: 10,
                signals: [{
                    data: new Float32Array([6, 7, 8, 9, 10]),
                    samplingRate: 2
                }]
            }
            const combined = combineSignalParts(partA, partB)
            expect(combined).toBe(false)
            expect(partA.signals[0].data.length).toBe(5)
        })

        it('should invalidate signals with different sampling rates in shape mode', () => {
            const partA = {
                start: 0,
                end: 5,
                signals: [{
                    data: new Float32Array([1, 2, 3, 4, 5]),
                    samplingRate: 1
                }]
            }
            const partB = {
                start: 5,
                end: 10,
                signals: [{
                    data: new Float32Array([6, 7, 8, 9, 10]),
                    samplingRate: 2
                }]
            }
            const combined = combineSignalParts(partA, partB, 'shape')
            expect(combined).toBe(true)
            expect(partA.signals[0].data.length).toBe(0)
        })
    })

    describe('calculateSignalOffsets', () => {
        it('should calculate offsets in raw mode with no config', () => {
            const channels = [
                { ...baseChannel, visible: true },
                { ...baseChannel, visible: true },
                { ...baseChannel, visible: true }
            ]
            calculateSignalOffsets(channels)
            expect(channels[0].offset).toEqual({
                baseline: 0.75,
                bottom: 0.625,
                top: 0.875
            })
            expect(channels[1].offset).toEqual({
                baseline: 0.5,
                bottom: 0.375,
                top: 0.625
            })
            expect(channels[2].offset).toEqual({
                baseline: 0.25,
                bottom: 0.125,
                top: 0.375
            })
        })

        it('should handle empty channels array', () => {
            const channels: BiosignalChannelProperties[] = []
            calculateSignalOffsets(channels)
            expect(channels).toEqual([])
        })

        it('should handle single channel', () => {
            const channels = [{ ...baseChannel, visible: true }]
            calculateSignalOffsets(channels)
            expect(channels[0].offset).toEqual({
                baseline: 0.5,
                bottom: 0,
                top: 1
            })
        })

        it('should respect channel groups with custom spacing', () => {
            const channels = [
                { ...baseChannel, visible: true },
                { ...baseChannel, visible: true },
                { ...baseChannel, visible: true },
                { ...baseChannel, visible: true }
            ]
            // Equal spacing of all elements.
            calculateSignalOffsets(channels, {
                channelSpacing: 1,
                groupSpacing: 1,
                isRaw: false,
                layout: [2, 2],
                yPadding: 1
            })
            // First group.
            expect(channels[0].offset.baseline).toBeCloseTo(0.8, 4)
            expect(channels[1].offset.baseline).toBeCloseTo(0.6, 4)
            // Second group.
            expect(channels[2].offset.baseline).toBeCloseTo(0.4, 4)
            expect(channels[3].offset.baseline).toBeCloseTo(0.2, 4)
            channels.splice(2)
            // Larger group spacing.
            calculateSignalOffsets(channels, {
                channelSpacing: 1,
                groupSpacing: 2,
                isRaw: false,
                layout: [1, 1],
                yPadding: 1
            })
            expect(channels[0].offset.baseline).toBeCloseTo(0.75, 4)
            expect(channels[1].offset.baseline).toBeCloseTo(0.25, 4)
        })

        it('should handle channels with metadata', () => {
            const channels = [
                { ...baseChannel, visible: true, modality: 'eeg' },
                { ...baseChannel, visible: true, modality: 'meta' },
                { ...baseChannel, visible: true, modality: 'eeg' }
            ]
            calculateSignalOffsets(channels)
            expect(channels[0].offset.baseline).toBeCloseTo(0.666667, 3)
            expect(channels[1].offset.baseline).toStrictEqual(0) // Metadata channel is omitted.
            expect(channels[2].offset.baseline).toBeCloseTo(0.333333, 3)
        })

        it('should respect custom y-padding', () => {
            const channels = [
                { ...baseChannel, visible: true },
                { ...baseChannel, visible: true }
            ]
            calculateSignalOffsets(channels, {
                channelSpacing: 1,
                groupSpacing: 1,
                isRaw: false,
                layout: [2],
                yPadding: 2
            })
            // Distance from vieport top/bottom should be twice the distance between channels.
            expect(channels[0].offset.baseline).toBeCloseTo(0.6, 4)
            expect(channels[1].offset.baseline).toBeCloseTo(0.4, 4)
        })

        it('should lay out as before when every group height is 1', () => {
            const make = () => Array.from({ length: 5 }, () => ({ ...baseChannel, visible: true }))
            const config = { channelSpacing: 1, groupSpacing: 2, isRaw: false, layout: [3, 2], yPadding: 1.5 }
            const plain = make()
            const weighted = make()
            calculateSignalOffsets(plain, config)
            calculateSignalOffsets(weighted, { ...config, groupHeights: [1, 1] })
            for (let i = 0; i < plain.length; i++) {
                expect(weighted[i].offset.baseline).toBeCloseTo(plain[i].offset.baseline, 10)
                expect(weighted[i].offset.top).toBeCloseTo(plain[i].offset.top, 10)
                expect(weighted[i].offset.bottom).toBeCloseTo(plain[i].offset.bottom, 10)
            }
        })

        it('should give the channels of a taller group more room', () => {
            const channels = Array.from({ length: 3 }, () => ({ ...baseChannel, visible: true }))
            // One channel of height 2, then two of height 1, all spacings 1. In spacing units from the top: padding
            // 1 + 0.5 extra for the tall channel puts it at 1.5; the next is 0.5*(2 + 1) = 1.5 further at 3, the last
            // at 4, and the bottom padding is 1, for a total of 5.
            calculateSignalOffsets(channels, {
                channelSpacing: 1,
                groupHeights: [2, 1],
                groupSpacing: 1,
                isRaw: false,
                layout: [1, 2],
                yPadding: 1,
            })
            expect(channels[0].offset.baseline).toBeCloseTo(1 - 1.5/5, 10)
            expect(channels[1].offset.baseline).toBeCloseTo(1 - 3/5, 10)
            expect(channels[2].offset.baseline).toBeCloseTo(1 - 4/5, 10)
            expect(channels[0].offset.top - channels[0].offset.bottom).toBeCloseTo(2/5, 10)
            expect(channels[1].offset.top - channels[1].offset.bottom).toBeCloseTo(1/5, 10)
            // Adjacent bands meet without overlapping.
            expect(channels[0].offset.bottom).toBeCloseTo(channels[1].offset.top, 10)
        })

        it('should keep group heights with their groups when a group has no displayed channels', () => {
            const channels = [
                { ...baseChannel, visible: false },
                { ...baseChannel, visible: true },
                { ...baseChannel, visible: true },
            ]
            // The first group is empty, so the half-height group is first on screen; it must not take the first
            // group's height.
            calculateSignalOffsets(channels, {
                channelSpacing: 1,
                groupHeights: [3, 0.5, 1],
                groupSpacing: 1,
                isRaw: false,
                layout: [1, 1, 1],
                yPadding: 1,
            })
            const height = (i: number) => channels[i].offset.top - channels[i].offset.bottom
            expect(height(1)/height(2)).toBeCloseTo(0.5, 10)
        })

        it('should treat a missing or non-positive group height as 1', () => {
            const make = () => Array.from({ length: 3 }, () => ({ ...baseChannel, visible: true }))
            const config = { channelSpacing: 1, groupSpacing: 1, isRaw: false, layout: [1, 1, 1], yPadding: 1 }
            const plain = make()
            const odd = make()
            calculateSignalOffsets(plain, config)
            calculateSignalOffsets(odd, { ...config, groupHeights: [0, -2] })
            for (let i = 0; i < plain.length; i++) {
                expect(odd[i].offset.baseline).toBeCloseTo(plain[i].offset.baseline, 10)
            }
        })

        it('should fall back to raw spacing when the config layout is missing or not an array', () => {
            const channels = [
                { ...baseChannel, visible: true },
                { ...baseChannel, visible: true },
                { ...baseChannel, visible: true }
            ]
            type OffsetConfig = Parameters<typeof calculateSignalOffsets>[1]
            // A config that arrives with no layout — before the montage template is
            // applied, or as a proxied host value — must not throw and lays out as raw.
            expect(() => calculateSignalOffsets(
                channels, { isRaw: false } as unknown as OffsetConfig
            )).not.toThrow()
            expect(channels[0].offset.baseline).toBeCloseTo(0.75, 4)
            expect(channels[1].offset.baseline).toBeCloseTo(0.5, 4)
            expect(channels[2].offset.baseline).toBeCloseTo(0.25, 4)
            // A non-array layout value must also degrade gracefully rather than crash.
            expect(() => calculateSignalOffsets(
                channels, { isRaw: false, layout: {} } as unknown as OffsetConfig
            )).not.toThrow()
        })
    })

    describe('combineAllSignalParts', () => {
        it('should return empty array for no parts', () => {
            const result = combineAllSignalParts()
            expect(result).toEqual([])
        })

        it('should return single part unchanged', () => {
            const part = {
                start: 0,
                end: 5,
                signals: [{
                    data: new Float32Array([1, 2, 3, 4, 5]),
                    samplingRate: 1
                }]
            }
            const result = combineAllSignalParts(part)
            expect(result).toEqual([part])
        })

        it('should combine multiple consecutive parts', () => {
            const part1 = {
                start: 0,
                end: 5,
                signals: [{
                    data: new Float32Array([1, 2, 3, 4, 5]),
                    samplingRate: 1
                }]
            }
            const part2 = {
                start: 5,
                end: 10,
                signals: [{
                    data: new Float32Array([6, 7, 8, 9, 10]),
                    samplingRate: 1
                }]
            }
            const part3 = {
                start: 10,
                end: 15,
                signals: [{
                    data: new Float32Array([11, 12, 13, 14, 15]),
                    samplingRate: 1
                }]
            }
            const result = combineAllSignalParts(part1, part2, part3)
            expect(result.length).toBe(1)
            expect(result[0].start).toBe(0)
            expect(result[0].end).toBe(15)
            expect(Array.from(result[0].signals[0].data)).toEqual([
                1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15
            ])
        })

        it('should handle overlapping parts', () => {
            const part1 = {
                start: 0,
                end: 7,
                signals: [{
                    data: new Float32Array([1, 2, 3, 4, 5, 6, 7]),
                    samplingRate: 1
                }]
            }
            const part2 = {
                start: 5,
                end: 12,
                signals: [{
                    data: new Float32Array([11, 12, 13, 14, 15, 16, 17]),
                    samplingRate: 1
                }]
            }
            const part3 = {
                start: 10,
                end: 15,
                signals: [{
                    data: new Float32Array([21, 22, 23, 24, 25]),
                    samplingRate: 1
                }]
            }
            const result = combineAllSignalParts(part1, part2, part3)
            expect(result.length).toBe(1)
            expect(result[0].start).toBe(0)
            expect(result[0].end).toBe(15)
        })

        it('should combine a chain of parts given out of order', () => {
            const part1 = {
                start: 0,
                end: 2,
                signals: [{
                    data: new Float32Array([1, 2]),
                    samplingRate: 1
                }]
            }
            const part2 = {
                start: 4,
                end: 6,
                signals: [{
                    data: new Float32Array([5, 6]),
                    samplingRate: 1
                }]
            }
            const part3 = {
                start: 2,
                end: 4,
                signals: [{
                    data: new Float32Array([3, 4]),
                    samplingRate: 1
                }]
            }
            const result = combineAllSignalParts(part1, part2, part3)
            expect(result.length).toBe(1)
            expect(result[0].start).toBe(0)
            expect(result[0].end).toBe(6)
            expect(Array.from(result[0].signals[0].data)).toEqual([1, 2, 3, 4, 5, 6])
        })

        it('should report a chain of ranges given out of order as continuous', () => {
            expect(isContinuousSignal(
                { start: 0, end: 1, signals: [] },
                { start: 2, end: 3, signals: [] },
                { start: 1, end: 2, signals: [] },
            )).toBe(true)
        })

        it('should keep non-consecutive parts separate', () => {
            const part1 = {
                start: 0,
                end: 5,
                signals: [{
                    data: new Float32Array([1, 2, 3, 4, 5]),
                    samplingRate: 1
                }]
            }
            const part2 = {
                start: 10,
                end: 15,
                signals: [{
                    data: new Float32Array([6, 7, 8, 9, 10]),
                    samplingRate: 1
                }]
            }
            const result = combineAllSignalParts(part1, part2)
            expect(result.length).toBe(2)
            expect(result[0].start).toBe(0)
            expect(result[0].end).toBe(5)
            expect(result[1].start).toBe(10)
            expect(result[1].end).toBe(15)
        })

        it('should handle parts with different sampling rates', () => {
            const part1 = {
                start: 0,
                end: 5,
                signals: [{
                    data: new Float32Array([1, 2, 3, 4, 5]),
                    samplingRate: 1
                }]
            }
            const part2 = {
                start: 5,
                end: 10,
                signals: [{
                    data: new Float32Array([6, 7, 8, 9, 10]),
                    samplingRate: 2
                }]
            }
            const result = combineAllSignalParts(part1, part2)
            expect(result.length).toBe(1)
            expect(result[0].signals[0].data.length).toBe(0)
        })
    })

    describe('combineSignalParts', () => {
        it('should combine consecutive signal parts', () => {
            const partA = {
                start: 0,
                end: 5,
                signals: [{
                    data: new Float32Array([1, 2, 3, 4, 5]),
                    samplingRate: 1
                }]
            }
            const partB = {
                start: 5,
                end: 10,
                signals: [{
                    data: new Float32Array([6, 7, 8, 9, 10]),
                    samplingRate: 1
                }]
            }
            const result = combineSignalParts(partA, partB)
            expect(result).toBe(true)
            expect(partA.start).toBe(0)
            expect(partA.end).toBe(10)
            expect(Array.from(partA.signals[0].data)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])
        })

        it('should handle overlapping signal parts', () => {
            const partA = {
                start: 0,
                end: 7,
                signals: [{
                    data: new Float32Array([1, 2, 3, 4, 5, 6, 7]),
                    samplingRate: 1
                }]
            }
            const partB = {
                start: 5,
                end: 10,
                signals: [{
                    data: new Float32Array([8, 9, 10, 11, 12]),
                    samplingRate: 1
                }]
            }
            const result = combineSignalParts(partA, partB)
            expect(result).toBe(true)
            expect(partA.start).toBe(0)
            expect(partA.end).toBe(10)
            expect(Array.from(partA.signals[0].data)).toEqual([1, 2, 3, 4, 5, 8, 9, 10, 11, 12])
        })

        it('should handle contained signal parts', () => {
            const partA = {
                start: 0,
                end: 10,
                signals: [{
                    data: new Float32Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]),
                    samplingRate: 1
                }]
            }
            const partB = {
                start: 3,
                end: 6,
                signals: [{
                    data: new Float32Array([11, 12, 13]),
                    samplingRate: 1
                }]
            }
            const result = combineSignalParts(partA, partB)
            expect(result).toBe(true)
            expect(partA.start).toBe(0)
            expect(partA.end).toBe(10)
            expect(Array.from(partA.signals[0].data)).toEqual([1, 2, 3, 11, 12, 13, 7, 8, 9, 10])
        })

        it('should handle overflowing signal parts', () => {
            const partA = {
                start: 3,
                end: 6,
                signals: [{
                    data: new Float32Array([11, 12, 13]),
                    samplingRate: 1
                }]
            }
            const partB = {
                start: 0,
                end: 10,
                signals: [{
                    data: new Float32Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]),
                    samplingRate: 1
                }]
            }
            const result = combineSignalParts(partA, partB)
            expect(result).toBe(true)
            expect(partA.start).toBe(0)
            expect(partA.end).toBe(10)
            expect(Array.from(partA.signals[0].data)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])
        })

        it('should reject parts with different sampling rates', () => {
            const partA = {
                start: 0,
                end: 5,
                signals: [{
                    data: new Float32Array([1, 2, 3, 4, 5]),
                    samplingRate: 1
                }]
            }
            const partB = {
                start: 5,
                end: 10,
                signals: [{
                    data: new Float32Array([6, 7, 8, 9, 10]),
                    samplingRate: 2
                }]
            }
            const result = combineSignalParts(partA, partB)
            expect(result).toBe(false)
            expect(partA.signals[0].data.length).toBe(5)
        })

        it('should handle empty signals', () => {
            const partA = {
                start: 0,
                end: 5,
                signals: [{
                    data: new Float32Array([]),
                    samplingRate: 1
                }]
            }
            const partB = {
                start: 5,
                end: 10,
                signals: [{
                    data: new Float32Array([6, 7, 8, 9, 10]),
                    samplingRate: 1
                }]
            }
            // In data mode.
            const data = combineSignalParts(partA, partB)
            expect(data).toBe(true)
            expect(partA.start).toBe(0)
            expect(partA.end).toBe(10)
            expect(partA.signals[0].data.length).toBe(5)
            // In shape mode.
            partA.start = 0
            partA.end = 5
            partA.signals[0].data = new Float32Array([])
            const shape = combineSignalParts(partA, partB, 'shape')
            expect(shape).toBe(true)
            expect(partA.start).toBe(0)
            expect(partA.end).toBe(10)
            expect(partA.signals[0].data.length).toBe(0)
        })

        it('should return false for non-consecutive parts', () => {
            const partA = {
                start: 0,
                end: 5,
                signals: [{
                    data: new Float32Array([1, 2, 3, 4, 5]),
                    samplingRate: 1
                }]
            }
            const partB = {
                start: 7,
                end: 10,
                signals: [{
                    data: new Float32Array([8, 9, 10]),
                    samplingRate: 1
                }]
            }
            const result = combineSignalParts(partA, partB)
            expect(result).toBe(false)
            expect(Array.from(partA.signals[0].data)).toEqual([1, 2, 3, 4, 5])
        })
    })

    describe('concatTypedNumberArrays', () => {
        it('should concatenate Float32Arrays correctly', () => {
            const arr1 = new Float32Array([1, 2, 3])
            const arr2 = new Float32Array([4, 5, 6])
            const arr3 = new Float32Array([7, 8, 9])
            const result = concatTypedNumberArrays(arr1, arr2, arr3)
            expect(result).toBeInstanceOf(Float32Array)
            expect(result.length).toBe(9)
            expect(Array.from(result)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9])
        })

        it('should handle empty arrays', () => {
            const arr1 = new Float32Array([])
            const arr2 = new Float32Array([1, 2, 3])
            const result = concatTypedNumberArrays(arr1, arr2)
            expect(result.length).toBe(3)
            expect(Array.from(result)).toEqual([1, 2, 3])
        })

        it('should handle single array', () => {
            const arr = new Float32Array([1, 2, 3])
            const result = concatTypedNumberArrays(arr)
            expect(result).toBe(arr)
        })
    })

    describe('fftAnalysis', () => {
        it('should handle empty signal', () => {
            const result = fftAnalysis(new Float32Array([]), 250)
            expect(result.frequencyBins).toEqual([])
            expect(result.magnitudes).toEqual([])
            expect(result.phases).toEqual([])
            expect(result.psds).toEqual([])
            expect(result.resolution).toBe(0)
        })

        it('should handle zero sampling rate', () => {
            const signal = new Float32Array([1, 2, 3, 4, 5])
            const result = fftAnalysis(signal, 0)
            expect(result.frequencyBins).toEqual([])
            expect(result.magnitudes).toEqual([])
            expect(result.phases).toEqual([])
            expect(result.psds).toEqual([])
            expect(result.resolution).toBe(0)
        })

        it('should correctly analyze a simple sine wave', () => {
            const frequency = 10 // 10 Hz.
            const samplingRate = 1000 // 1000 Hz.
            const duration = 1 // 1 second.
            const signal = new Float32Array(generateSineWave(samplingRate, duration, [frequency, 1]))
            const result = fftAnalysis(signal, samplingRate)
            // Find peak frequency.
            const peakIndex = result.magnitudes.indexOf(Math.max(...result.magnitudes))
            const peakFrequency = result.frequencyBins[peakIndex]
            // Check if peak frequency matches input frequency.
            expect(Math.round(peakFrequency)).toBe(frequency)
            // Check if resolution is correct (samplingRate/radix).
            expect(result.resolution).toBeCloseTo(samplingRate/2048, 2) // 2048 is next power of 2 after 2*samplingRate.
            // Check if frequency bins go up to Nyquist frequency (samplingRate/2).
            expect(Math.max(...result.frequencyBins)).toBeLessThanOrEqual(samplingRate/2)
        })

        it('should correctly analyze multiple frequency components', () => {
            const samplingRate = 1000
            const duration = 1
            // Create signal with 10 Hz and 20 Hz components.
            const signal1 = new Float32Array(generateSineWave(samplingRate, duration, [10, 1]))
            const signal2 = new Float32Array(generateSineWave(samplingRate, duration, [20, 0.5]))
            // Combine signals.
            const combinedSignal = new Float32Array(signal1.map((val, idx) => val + signal2[idx]))
            const result = fftAnalysis(combinedSignal, samplingRate)
            // Find highest peaks.
            const sortedMagnitudes = [...result.magnitudes].sort((a, b) => b - a)
            const peakIndices = sortedMagnitudes.slice(0, 5).map(m => result.magnitudes.indexOf(m))
            const peakFrequencies = peakIndices.map(i => Math.round(result.frequencyBins[i]))
            // Check if peaks are at 10 Hz and 20 Hz.
            expect(peakFrequencies).toContain(10)
            expect(peakFrequencies).toContain(20)
            // Check if 20 Hz component has roughly half the magnitude of the 10 Hz component.
            const peak10Amp = sortedMagnitudes[peakFrequencies.indexOf(10)]
            const peak20Amp = sortedMagnitudes[peakFrequencies.indexOf(20)]
            expect(peak20Amp/peak10Amp).toBeCloseTo(0.5, 1)
        })

        it('should output correct array lengths', () => {
            const samplingRate = 1000
            const signal = new Float32Array(generateSineWave(samplingRate, 1, [10, 1]))
            const result = fftAnalysis(signal, samplingRate)
            // All output arrays should have the same length.
            const length = result.frequencyBins.length
            expect(result.magnitudes.length).toBe(length)
            expect(result.phases.length).toBe(length)
            expect(result.psds.length).toBe(length)
            // Length should be power of 2 divided by 2 (up to Nyquist frequency).
            expect(length).toBe(1024) // 2048/2.
        })

        it('should calculate correct PSD values', () => {
            const samplingRate = 1000
            const signal = new Float32Array(generateSineWave(samplingRate, 1, [10, 1]))
            const result = fftAnalysis(signal, samplingRate)
            // Check if PSDs are calculated correctly.
            result.psds.forEach((psd, i) => {
                expect(psd).toBeCloseTo((result.magnitudes[i] ** 2) / (2*result.magnitudes.length))
            })
        })

        it('should handle short signals', () => {
            const samplingRate = 1000
            const shortSignal = new Float32Array(generateSineWave(samplingRate, 0.1, [10, 1]))
            const result = fftAnalysis(shortSignal, samplingRate)
            // Should still produce valid output
            expect(result.frequencyBins.length).toBeGreaterThan(0)
            expect(result.magnitudes.length).toBeGreaterThan(0)
            expect(Math.max(...result.frequencyBins)).toBeLessThanOrEqual(samplingRate/2)
        })

        it('should report how many bins share an estimate', () => {
            const samplingRate = 1000
            // A signal of at least one block: two bins.
            const long = fftAnalysis(new Float32Array(generateSineWave(samplingRate, 5, [10, 1])), samplingRate)
            expect(long.bandwidth).toBeCloseTo(2*long.resolution, 10)
            // A tenth of a second, zero-padded to a block: the window resolves 10 Hz, whatever the bin spacing.
            const short = fftAnalysis(new Float32Array(generateSineWave(samplingRate, 0.1, [10, 1])), samplingRate)
            expect(short.bandwidth).toBeCloseTo(20, 10)
        })

        it('should keep a large slow wave from leaking over a small fast rhythm', () => {
            const samplingRate = 250
            // Shorter than a block, a whole number of half blocks, and lengths that leave a tail past the block grid.
            for (const length of [250, 400, 1024, 2500, 2600, 7500]) {
                const signal = Float32Array.from({ length }, (_v, i) => (
                    60*Math.sin(2*Math.PI*1.7*i/samplingRate + 0.4) + 3*Math.sin(2*Math.PI*20*i/samplingRate + 1)
                ))
                const { psds, resolution } = fftAnalysis(signal, samplingRate)
                const floor = Math.max(...psds.slice(Math.round(25/resolution), Math.round(30/resolution)))
                expect(psds[Math.round(20/resolution)]).toBeGreaterThan(1000*floor)
            }
        })

        it('should read a short signal on the power scale of a long one', () => {
            const samplingRate = 250
            let seed = 11
            const noise = Float32Array.from({ length: 7500 }, () => {
                seed = (seed*1664525 + 1013904223) % 4294967296
                return seed/4294967296 - 0.5
            })
            const meanPower = (signal: Float32Array) => {
                const { psds } = fftAnalysis(signal, samplingRate)
                return psds.slice(1).reduce((sum, psd) => sum + psd, 0)/(psds.length - 1)
            }
            // The mean of a handful of half-second pieces, each a single noisy estimate.
            let short = 0
            for (let i = 0; i < 20; i++) {
                short += meanPower(noise.subarray(i*125, (i + 1)*125))/20
            }
            const ratio = short/meanPower(noise)
            expect(ratio).toBeGreaterThan(0.5)
            expect(ratio).toBeLessThan(2)
        })

        it('should read every sample of a signal that leaves a tail past the block grid', () => {
            const samplingRate = 250
            // Silence but for a burst in the last fifth of a second, which lies past the last half-block step.
            const signal = new Float32Array(2600)
            for (let i = 2550; i < 2600; i++) {
                signal[i] = Math.sin(2*Math.PI*20*i/samplingRate)
            }
            const { psds, resolution } = fftAnalysis(signal, samplingRate)
            expect(psds[Math.round(20/resolution)]).toBeGreaterThan(0)
        })
    })

    describe('filterSignal', () => {
        // Test fixtures
        const sampleRate = 1000
        const duration = 1
        const t = Array.from({length: sampleRate * duration}, (_, i) => i / sampleRate)
        beforeEach(() => {
            // Reset any test state if needed
        })

        // The signature is (signal, fs, hp, lp, nf). Amplitude expectations below are scipy's
        // |H(f)|² for the same Butterworth design — squared because filtfilt runs the filter in
        // both directions. The measurement window skips the first and last 150 samples, since the
        // two implementations agree to ~1e-4 in the interior but use different edge padding.
        const EDGE = 150
        /** Amplitude of the `freq` Hz component, measured over the interior of `signal`. */
        const componentAmplitude = (signal: Float32Array, freq: number) => {
            const interior = signal.slice(EDGE, signal.length - EDGE)
            let re = 0, im = 0
            for (let i = 0; i < interior.length; i++) {
                const phase = 2 * Math.PI * freq * i / sampleRate
                re += interior[i] * Math.cos(phase)
                im += interior[i] * Math.sin(phase)
            }
            return 2 * Math.sqrt(re*re + im*im) / interior.length
        }
        /** 10 Hz at unit amplitude plus 100 Hz at half amplitude. */
        const twoToneSignal = () => new Float32Array(t.map(t => (
            Math.sin(2 * Math.PI * 10 * t) + 0.5 * Math.sin(2 * Math.PI * 100 * t)
        )))

        it('should pass the low component and reject the high one when lowpass filtering', () => {
            const filtered = filterSignal(twoToneSignal(), sampleRate, 0, 30, 0)
            expect(filtered.length).toBe(sampleRate * duration)
            // |H(10)|² = 0.99985, |H(100)|² = 5.13e-5 for butter(4, 30, fs=1000).
            expect(componentAmplitude(filtered, 10)).toBeCloseTo(1 * 0.99985, 2)
            expect(componentAmplitude(filtered, 100)).toBeLessThan(0.5 * 5.2e-5 * 4)
        })

        it('should pass the high component and reject the low one when highpass filtering', () => {
            const filtered = filterSignal(twoToneSignal(), sampleRate, 30, 0, 0)
            expect(filtered.length).toBe(sampleRate * duration)
            // |H(10)|² = 1.49e-4, |H(100)|² = 0.99995 for butter(4, 30, fs=1000).
            expect(componentAmplitude(filtered, 100)).toBeCloseTo(0.5 * 0.99995, 2)
            expect(componentAmplitude(filtered, 10)).toBeLessThan(1 * 1.5e-4 * 4)
        })

        it('should return an array of its own whether or not a filter ran', () => {
            const signal = twoToneSignal()
            for (const [hp, lp, nf] of [[0, 0, 0], [30, 0, 0], [0, 30, 0], [1, 30, 50], [0, 0, sampleRate]]) {
                const filtered = filterSignal(signal, sampleRate, hp, lp, nf)
                expect(filtered.buffer).not.toBe(signal.buffer)
            }
        })

        it('should not apply a notch at or above the Nyquist frequency', () => {
            // Such a design prewarps past π/2 and yields an empty cascade, which passes the signal
            // through unchanged — the caller must not be told it was filtered.
            const signal = twoToneSignal()
            expect(Array.from(filterSignal(signal, sampleRate, 0, 0, sampleRate/2)))
                .toEqual(Array.from(signal))
            expect(Array.from(filterSignal(signal, sampleRate, 0, 0, sampleRate)))
                .toEqual(Array.from(signal))
        })

        it('should apply a notch below Nyquist rather than silently passing the signal through', () => {
            // Five seconds rather than one: a Q=10 notch is only 5 Hz wide, so its impulse response
            // settles over roughly 1/bandwidth = 0.2 s at each end, and a one-second signal is
            // almost entirely edge transient.
            const longT = Array.from({ length: sampleRate * 5 }, (_, i) => i / sampleRate)
            const withMains = new Float32Array(longT.map(t => (
                Math.sin(2 * Math.PI * 10 * t) + Math.sin(2 * Math.PI * 50 * t)
            )))
            const filtered = filterSignal(withMains, sampleRate, 0, 0, 50)
            expect(componentAmplitude(filtered, 50)).toBeLessThan(0.01)
            expect(componentAmplitude(filtered, 10)).toBeCloseTo(1, 1)
        })

        it('should handle basic band-reject filtering', () => {
            const duration = 5
            const combinedSignal = new Float32Array(
                generateSineWave(sampleRate, duration, [8, 0.5], [20, 1], [32, 0.5])
            )
            // Find highest peaks.
            const filtered = filterSignal(combinedSignal, 1000, 0, 0, 20)
            const fft = fftAnalysis(filtered.slice(1000, 4000), sampleRate)
            const fftMagnitudes = [...fft.magnitudes].sort((a, b) => b - a)
            const fftPeaks = fftMagnitudes.slice(0, 5).map(m => fft.magnitudes.indexOf(m))
            const fftFrequencies = fftPeaks.map(i => fft.frequencyBins[i].toFixed(1))
            expect(fftFrequencies).not.toContain('20.0')
        })

        it('should preserve signal length', () => {
            const signal = new Float32Array(t.map(t => Math.sin(2 * Math.PI * 10 * t)))
            expect(filterSignal(signal, sampleRate, 0, 30, 0).length).toBe(signal.length)
        })

        it('should handle empty signal', () => {
            expect(filterSignal(new Float32Array([]), sampleRate, 0, 30, 0).length).toEqual(0)
        })

        it('should return the original signal when every filter is disabled', () => {
            const signal = new Float32Array([1, 2, 3])
            expect(Array.from(filterSignal(signal, sampleRate, 0, 0, 0))).toEqual([1, 2, 3])
        })

        it('should preserve a DC component through a lowpass', () => {
            const dc = 2.5
            const signal = new Float32Array(t.map(() => dc))
            const filtered = filterSignal(signal, sampleRate, 0, 30, 0)
            const interior = filtered.slice(EDGE, filtered.length - EDGE)
            const mean = interior.reduce((sum, val) => sum + val, 0) / interior.length
            expect(mean).toBeCloseTo(dc, 3)
        })

        it('should remove a DC component through a highpass', () => {
            const signal = new Float32Array(t.map(t => 2.5 + Math.sin(2 * Math.PI * 40 * t)))
            const filtered = filterSignal(signal, sampleRate, 5, 0, 0)
            const interior = filtered.slice(EDGE, filtered.length - EDGE)
            const mean = interior.reduce((sum, val) => sum + val, 0) / interior.length
            expect(mean).toBeCloseTo(0, 2)
            expect(componentAmplitude(filtered, 40)).toBeCloseTo(1, 1)
        })
    })

    describe('floatsAreEqual', () => {
        it('should correctly compare equal floats', () => {
            expect(floatsAreEqual(1.0, 1.0)).toBe(true)
            expect(floatsAreEqual(0.1 + 0.2, 0.3)).toBe(true)
            expect(floatsAreEqual(1_000_000.1 + 0.2, 1_000_000.3)).toBe(true)
            expect(floatsAreEqual(1e-10, 1e-10)).toBe(true)
        })

        it('should handle different precisions', () => {
            expect(floatsAreEqual(1.23456789, 1.23456789, 32)).toBe(true)
            expect(floatsAreEqual(1.23456789, 1.23456788, 16)).toBe(true)
            expect(floatsAreEqual(1.23456789, 1.23456788, 64)).toBe(false)
        })

        it('should handle zero and null cases', () => {
            expect(floatsAreEqual(0, 0)).toBe(true)
            expect(floatsAreEqual(0, -0)).toBe(true)
            expect(floatsAreEqual(null as any, null as any)).toBe(true)
        })

        it('should compare negative values as readily as positive ones', () => {
            // Scaling by log10 of the raw value yields NaN for a negative, and every comparison
            // against NaN is false — so half of any signal compared as unequal to itself.
            expect(floatsAreEqual(-(0.1 + 0.2), -0.3)).toBe(true)
            expect(floatsAreEqual(-1.0, -1.0)).toBe(true)
            expect(floatsAreEqual(-1_000_000.1 - 0.2, -1_000_000.3)).toBe(true)
            expect(floatsAreEqual(-1.0, -2.0)).toBe(false)
            expect(floatsAreEqual(-1.0, 1.0)).toBe(false)
        })

        it('should call a value equal to its float32 copy in 32-bit mode', () => {
            // A sampling rate read back from a shared Float32Array against the one it was written from. Scaling by a
            // power of ten left significands up to 10, where the binary epsilon is ten times too strict.
            for (const rate of [99.9, 333.3, 499.7, 2/0.3, 4/0.7, 1953.125, 0.7, 12345.678]) {
                expect(floatsAreEqual(Math.fround(rate), rate, 32)).toBe(true)
            }
            expect(floatsAreEqual(99.9, 99.91, 32)).toBe(false)
        })

        it('should absorb the rounding of one operation at any significand', () => {
            expect(floatsAreEqual(7*1.1, 7.7)).toBe(true)
            expect(floatsAreEqual(9*1.1, 9.9)).toBe(true)
        })

        it('should not change its tolerance tenfold at a power of ten', () => {
            expect(floatsAreEqual(999, 999.5, 16)).toBe(floatsAreEqual(1000, 1000.5, 16))
        })

        it('should not call NaN equal to anything', () => {
            expect(floatsAreEqual(NaN, 0)).toBe(false)
            expect(floatsAreEqual(0, NaN)).toBe(false)
            expect(floatsAreEqual(NaN, NaN)).toBe(false)
        })

        it('should not call values of different magnitude equal', () => {
            // Scaling each value by its own exponent compares significands only, which makes any
            // two values sharing a significand equal regardless of how far apart they are.
            expect(floatsAreEqual(1000, 100)).toBe(false)
            expect(floatsAreEqual(1.5, 15)).toBe(false)
            expect(floatsAreEqual(-1000, -100)).toBe(false)
        })
    })

    describe('generateSineWave', () => {
        it('should generate a basic sine wave with expected length and amplitude', () => {
            const frequency = 1 // 1 Hz.
            const amplitude = 1
            const samplingRate = 100 // 100 Hz.
            const duration = 1 // 1 second.
            const result = generateSineWave(samplingRate, duration, [frequency, amplitude])
            expect(result.length).toBe(100) // samplingRate * duration.
            expect(Math.max(...result)).toBeCloseTo(amplitude, 4)
            expect(Math.min(...result)).toBeCloseTo(-amplitude, 4)
        })

        it('should generate zero signal with zero amplitude', () => {
            const result = generateSineWave(100, 1, [1, 0])
            expect(result.every(value => value === 0)).toBe(true)
        })

        it('should generate DC signal with zero frequency', () => {
            const amplitude = 1
            const result = generateSineWave(100, 1, [0, amplitude])
            expect(result.every(value => value === 0)).toBe(true)
        })

        it('should respect sampling rate changes', () => {
            const wave1 = generateSineWave(100, 1, [1, 1])
            const wave2 = generateSineWave(200, 1, [1, 1])
            expect(wave1.length).toBe(100)
            expect(wave2.length).toBe(200)
        })

        it('should respect duration changes', () => {
            const wave1 = generateSineWave(100, 1, [1, 1])
            const wave2 = generateSineWave(100, 2, [1, 1])
            expect(wave1.length).toBe(100)
            expect(wave2.length).toBe(200)
        })

        it('should generate correct frequency', () => {
            const frequency = 2 // 2 Hz.
            const samplingRate = 1000 // 1000 Hz.
            const duration = 1 // 1 second.
            const result = generateSineWave(samplingRate, duration, [frequency, 1])
            // For a sine wave, number of zero crossings in a direction should match the frequency.
            // For the negative to positive direction the signal starts from and ends with the crossing, so we will
            // use the positive to negative direction for the count.
            let zeroCrossings = 0
            for (let i=1; i<result.length; i++) {
                if (result[i-1] > 0 && result[i] <= 0) {
                    zeroCrossings++
                }
            }
            expect(zeroCrossings).toBe(frequency)
        })
    })

    describe('getChannelFilters', () => {
        const defaultFilters: BiosignalFilters = {
            bandreject: [],
            highpass: 1,
            lowpass: 70,
            notch: 50
        }

        it('should apply correct filters based on channel type', () => {
            const eegChannel: BiosignalChannel = {
                ...baseChannel,
                name: 'EEG1',
                modality: 'eeg',
            }
            const ecgChannel: BiosignalChannel = {
                ...baseChannel,
                name: 'ECG',
                modality: 'ecg',
            }
            const eegFilters = getChannelFilters(eegChannel, defaultFilters, baseSettings)
            const ecgFilters = getChannelFilters(ecgChannel, defaultFilters, baseSettings)
            expect(eegFilters).toEqual(defaultFilters)
            expect(ecgFilters).toEqual({
                bandreject: [],
                highpass: 0,
                lowpass: 70,
                notch: 0
            })
        })

        it('should prioritize channel-specific filters', () => {
            const channelWithCustomFilters: BiosignalChannel = {
                ...baseChannel,
                name: 'EEG1',
                modality: 'eeg',
                samplingRate: 250,
                highpassFilter: 0.5,
                lowpassFilter: 100,
                notchFilter: 60
            }
            const filters = getChannelFilters(channelWithCustomFilters, defaultFilters, baseSettings)
            expect(filters).toEqual({
                bandreject: [],
                highpass: 0.5,
                lowpass: 100,
                notch: 60
            })
        })

        it('should treat a channel filter of zero as disabled, not as unset', () => {
            // BiosignalChannel documents null as "use the recording default" and zero as "this
            // filter is off". Reading the channel value with `||` collapses the two, so a channel
            // the user explicitly unfiltered gets the recording default applied instead.
            const unfiltered: BiosignalChannel = {
                ...baseChannel,
                name: 'EEG1',
                modality: 'eeg',
                highpassFilter: 0,
                lowpassFilter: 0,
                notchFilter: 0,
            }
            expect(getChannelFilters(unfiltered, defaultFilters, baseSettings)).toEqual({
                bandreject: [],
                highpass: 0,
                lowpass: 0,
                notch: 0,
            })
        })

        it('should fall back to the recording default when a channel filter is null', () => {
            const inheriting: BiosignalChannel = {
                ...baseChannel,
                name: 'EEG1',
                modality: 'eeg',
                highpassFilter: null,
                lowpassFilter: null,
                notchFilter: null,
            }
            expect(getChannelFilters(inheriting, defaultFilters, baseSettings)).toEqual(defaultFilters)
        })
    })

    describe('interpolateSignalValues', () => {
        it('should handle empty signal', () => {
            const result = interpolateSignalValues(new Float32Array(), 0, 0, 1, 1)
            expect(result.length).toEqual(0)
        })

        it('should handle single value signal', () => {
            const result = interpolateSignalValues(new Float32Array([1]), 2, 0, 1, 2)
            expect(Array.from(result)).toEqual([1, 1])
        })

        it('should interpolate linearly between two points', () => {
            const result = interpolateSignalValues(new Float32Array([1, 3, 1]), 4, 0, 2, 4)
            expect(Array.from(result)).toEqual([1, 2, 3, 2])
        })

        it('should interpolate with different step sizes', () => {
            const result = interpolateSignalValues(new Float32Array([1, 3, 1]), 5, 0, 2, 8)
            expect(Array.from(result)).toEqual([1, 1.5, 2, 2.5, 3])
        })

        it('should interpolate non-uniformly spaced data', () => {
            const result = interpolateSignalValues(new Float32Array([1, 4, 9, 4]), 5, 0, 2, 4)
            expect(Array.from(result)).toEqual([1, 2.5, 4, 6.5, 9])
        })

        it('should handle negative values', () => {
            const result = interpolateSignalValues(new Float32Array([-1, -3, -1]), 4, 0, 2, 4)
            expect(Array.from(result)).toEqual([-1, -2, -3, -2])
        })

        it('should handle crossing zero', () => {
            const result = interpolateSignalValues(new Float32Array([-1, 1, -1]), 4, 0, 2, 4)
            expect(Array.from(result)).toEqual([-1, 0, 1, 0])
        })

        it('should interpolate when the rate ratio does not divide evenly', () => {
            // Every case above uses a ratio of 1/2 or 1/4, where each target position lands either
            // on a source sample or exactly between two, so moving to a new source interval and
            // emitting its lower bound raw happens to give the right answer. At 7 Hz into 10 Hz the
            // positions fall at 0, 0.7, 1.4, 2.1, 2.8, and the two samples that cross into a new
            // interval are the ones the fraction is needed for.
            const result = interpolateSignalValues(new Float32Array([0, 10, 20, 30]), 5, 0, 7, 10)
            expect(Array.from(result)).toEqual([0, 7, 14, 21, 28])
        })

        it('should interpolate a rising ramp at every position for an arbitrary ratio', () => {
            // A unit ramp resampled from 3 Hz to 10 Hz: each target value must equal its own
            // position along the source, i.e. i * 0.3.
            const result = interpolateSignalValues(new Float32Array([0, 1, 2, 3]), 8, 0, 3, 10)
            for (let i = 0; i < result.length; i++) {
                expect(result[i]).toBeCloseTo(i * 0.3, 5)
            }
        })
    })

    describe('shouldDisplayChannel', () => {

        it('should return false for null or meta channels', () => {
            expect(shouldDisplayChannel(null, false)).toBe(false)
            expect(shouldDisplayChannel({ ...baseChannel, modality: 'meta' }, false)).toBe(false)
        })

        it('should return true for valid channels in raw mode', () => {
            expect(shouldDisplayChannel(baseChannel, true)).toBe(true)
            expect(shouldDisplayChannel({ ...baseChannel, visible: false }, true)).toBe(true)
        })

        it('should respect visibility settings in non-raw mode', () => {
            expect(shouldDisplayChannel({ ...baseChannel, visible: false }, false)).toBe(false)
            expect(shouldDisplayChannel(baseChannel, false)).toBe(true)
        })

        it('should handle missing channels based on config', () => {
            const missingChannel = { ...baseChannel, active: -1 }
            expect(shouldDisplayChannel(missingChannel, false)).toBe(false)
            expect(shouldDisplayChannel(missingChannel, false, { showMissingChannels: true, showHiddenChannels: false })).toBe(true)
        })
    })

    describe('resampleSignal', () => {
        it('should handle empty signal', () => {
            const result = resampleSignal(new Float32Array(), 100)
            expect(result.length).toBe(0)
        })

        it('should maintain signal length when source and target rates are equal', () => {
            const signal = new Float32Array([1, 2, 3, 4, 5])
            const result = resampleSignal(signal, 5)
            expect(result).toEqual(signal)
        })

        it('should correctly downsample signal', () => {
            const signal = new Float32Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12])
            const result = resampleSignal(signal, 6)
            expect(result.length).toBe(6)
            expect(result.every((v) => signal.includes(v)))
        })

        it('should preserve signal characteristics when resampling', () => {
            const frequency = 10    // 10 Hz
            const samplingRate = 1000
            const duration = 1
            const signal = new Float32Array(generateSineWave(samplingRate, duration, [frequency, 1]))
            const resampled = resampleSignal(signal, samplingRate/2)
            // Check frequency content remains similar
            const originalFFT = fftAnalysis(signal, samplingRate)
            const resampledFFT = fftAnalysis(resampled, samplingRate/2)
            const findPeakFreq = (fft: any) => {
                const peakIdx = fft.magnitudes.indexOf(Math.max(...fft.magnitudes))
                return Math.round(fft.frequencyBins[peakIdx])
            }
            expect(findPeakFreq(originalFFT)).toBe(findPeakFreq(resampledFFT))
        })

        it('should preserve DC offset', () => {
            const dc = 2.5
            const signal = new Float32Array([2.5, 2.5, 2.5, 2.5])
            const result = resampleSignal(signal, 8)
            const mean = result.reduce((sum, val) => sum + val) / result.length
            expect(mean).toBeCloseTo(dc, 4)
        })
    })

    describe('calculateAmplitudeEnvelope', () => {
        it('should compute min/max per window', () => {
            // Use a signal with clear local minima and maxima within each window
            const signal = new Float32Array([3, -2, 5, -1, 2, -6, 8, -3, 4])
            const envelope = calculateAmplitudeEnvelope(signal, 5)
            expect(envelope.length).toBe(2)
            // First window [3, -2, 5, -1, 2]: local min = -2, local max = 5
            expect(envelope[0].min.value).toBe(-2)
            expect(envelope[0].max.value).toBe(5)
        })

        it('should correct indices relative to entire signal', () => {
            // A signal with clear peaks and valleys in both windows
            const signal = new Float32Array([2, 5, 1, 3, 8, 2, 6, 1])
            const envelope = calculateAmplitudeEnvelope(signal, 4)
            expect(envelope.length).toBe(2)
            // Second window starts at index 4, so indices should be offset
            expect(envelope[1].min.index).toBeGreaterThanOrEqual(4)
            expect(envelope[1].max.index).toBeGreaterThanOrEqual(4)
        })
    })

    describe('getAmplitudeBoundaries', () => {
        it('should find min and max of a known array', () => {
            const signal = new Float32Array([3, 1, 4, 1, 5, 9, 2, 6])
            const result = getAmplitudeBoundaries(signal)
            expect(result.min.value).toBe(1)
            expect(result.max.value).toBe(9)
        })

        it('should return correct indices', () => {
            const signal = new Float32Array([5, 10, 2, 8])
            const result = getAmplitudeBoundaries(signal)
            expect(signal[result.min.index]).toBe(result.min.value)
            expect(signal[result.max.index]).toBe(result.max.value)
        })
    })

    describe('getSignalScale', () => {
        it('should return correct scale for microvolt units', () => {
            expect(getSignalScale('uV')).toBe(1e-6)
            expect(getSignalScale('µV')).toBe(1e-6)
            expect(getSignalScale('microvolt')).toBe(1e-6)
            expect(getSignalScale('microvolts')).toBe(1e-6)
        })

        it('should return correct scale for millivolt units', () => {
            expect(getSignalScale('mV')).toBe(1e-3)
            expect(getSignalScale('millivolt')).toBe(1e-3)
            expect(getSignalScale('millivolts')).toBe(1e-3)
        })

        it('should return standard gravity for acceleration in g', () => {
            expect(getSignalScale('g')).toBeCloseTo(9.80665, 5)
            expect(getSignalScale('G')).toBeCloseTo(9.80665, 5)
        })

        it('should return 1 for unknown units', () => {
            expect(getSignalScale('V')).toBe(1)
            expect(getSignalScale('unknown')).toBe(1)
            expect(getSignalScale('')).toBe(1)
        })
    })

    describe('getIncludedChannels', () => {
        it('should return all channels when no config given', () => {
            const channels = ['a', 'b', 'c']
            expect(getIncludedChannels(channels)).toEqual(['a', 'b', 'c'])
        })

        it('should filter by include and exclude lists together', () => {
            const channels = ['a', 'b', 'c', 'd']
            // When both include and exclude are given, include takes priority
            const result = getIncludedChannels(channels, { include: [0, 2], exclude: [1, 3] })
            expect(result).toEqual(['a', 'c'])
        })

        it('should filter by exclude list', () => {
            const channels = ['a', 'b', 'c', 'd']
            const result = getIncludedChannels(channels, { exclude: [1, 3] })
            expect(result).toEqual(['a', 'c'])
        })

        it('should honour an include list given on its own', () => {
            // The include test must stand alone. Falling back to "not excluded" when exclude is
            // absent admits every channel, which silently turns an include-only config into a
            // no-op — and the paired include/exclude case above cannot see that, because its
            // expected result is the same either way.
            const channels = ['a', 'b', 'c', 'd']
            expect(getIncludedChannels(channels, { include: [0] })).toEqual(['a'])
            expect(getIncludedChannels(channels, { include: [1, 3] })).toEqual(['b', 'd'])
        })

        it('should return no channels for an empty include list', () => {
            expect(getIncludedChannels(['a', 'b'], { include: [] })).toEqual([])
        })
    })

    describe('isContinuousSignal', () => {
        it('should return true for contiguous parts', () => {
            const part1 = { start: 0, end: 5, signals: [] }
            const part2 = { start: 5, end: 10, signals: [] }
            expect(isContinuousSignal(part1, part2)).toBe(true)
        })

        it('should return false for non-contiguous parts', () => {
            const part1 = { start: 0, end: 5, signals: [] }
            const part2 = { start: 7, end: 10, signals: [] }
            expect(isContinuousSignal(part1, part2)).toBe(false)
        })

        it('should return true for single part', () => {
            const part = { start: 0, end: 5, signals: [] }
            expect(isContinuousSignal(part)).toBe(true)
        })
    })

    describe('partsNotCached', () => {
        it('should return entire part when nothing is cached', () => {
            const partToCheck = { start: 0, end: 10, signals: [{ data: new Float32Array(10), samplingRate: 1 }] }
            const result = partsNotCached(partToCheck)
            expect(result.length).toBe(1)
            expect(result[0].start).toBe(0)
            expect(result[0].end).toBe(10)
        })

        it('should return empty when entirely cached', () => {
            const partToCheck = { start: 2, end: 8, signals: [{ data: new Float32Array(6), samplingRate: 1 }] }
            const cached = { start: 0, end: 10, signals: [] }
            const result = partsNotCached(partToCheck, cached)
            expect(result.length).toBe(0)
        })

        it('should detect gap in middle', () => {
            const partToCheck = { start: 0, end: 10, signals: [{ data: new Float32Array(10), samplingRate: 1 }] }
            const cached1 = { start: 0, end: 3, signals: [] }
            const cached2 = { start: 7, end: 10, signals: [] }
            const result = partsNotCached(partToCheck, cached1, cached2)
            expect(result.length).toBe(1)
            expect(result[0].start).toBe(3)
            expect(result[0].end).toBe(7)
        })

        it('should detect uncached end portion', () => {
            const partToCheck = { start: 0, end: 10, signals: [{ data: new Float32Array(10), samplingRate: 1 }] }
            const cached = { start: 0, end: 5, signals: [] }
            const result = partsNotCached(partToCheck, cached)
            expect(result.length).toBe(1)
            expect(result[0].start).toBe(5)
            expect(result[0].end).toBe(10)
        })
    })

    describe('shouldFilterSignal', () => {
        const defaultFilters: BiosignalFilters = {
            bandreject: [],
            highpass: 1,
            lowpass: 70,
            notch: 50
        }
        const settings: CommonBiosignalSettings = {
            ...baseSettings,
            filterChannelTypes: {
                eeg: ['highpass', 'lowpass', 'notch'],
                ecg: ['lowpass']
            }
        }

        it('should return true when filters should be applied', () => {
            const channel: BiosignalChannel = {
                ...baseChannel,
                name: 'EEG1',
                modality: 'eeg',
                samplingRate: 250,
            }
            expect(shouldFilterSignal(channel, defaultFilters, settings)).toBe(true)
        })

        it('should return false when no filters should be applied', () => {
            const channel: BiosignalChannel = {
                ...baseChannel,
                name: 'Other',
                modality: 'other',
                samplingRate: 250,
            }
            expect(shouldFilterSignal(channel, {
                bandreject: [],
                highpass: 0,
                lowpass: 0,
                notch: 0
            }, settings)).toBe(false)
        })
    })

    describe('compressAmplitudeValue', () => {
        it('should clamp negative input to zero', () => {
            expect(compressAmplitudeValue(-1)).toBe(0)
            expect(compressAmplitudeValue(-1000)).toBe(0)
        })

        it('should return value unchanged in the linear region (0–10 µV)', () => {
            expect(compressAmplitudeValue(0)).toBe(0)
            expect(compressAmplitudeValue(5)).toBe(5)
            expect(compressAmplitudeValue(10)).toBe(10)
        })

        it('should apply log compression above 10 µV', () => {
            // 100 µV → 10 * (1 + log10(10)) = 20
            expect(compressAmplitudeValue(100)).toBeCloseTo(20, 5)
            // 1000 µV → 10 * (1 + log10(100)) = 30
            expect(compressAmplitudeValue(1000)).toBeCloseTo(30, 5)
            // 50 µV → 10 * (1 + log10(5)) ≈ 16.99
            expect(compressAmplitudeValue(50)).toBeCloseTo(10*(1 + Math.log10(5)), 5)
        })

        it('should be monotonic and continuous across the break point', () => {
            // Just below 10 and just above 10 should produce values that are extremely close.
            const below = compressAmplitudeValue(9.999)
            const above = compressAmplitudeValue(10.001)
            expect(Math.abs(above - below)).toBeLessThan(0.01)
        })
    })

    describe('computeAmplitudeIntegratedEpoch', () => {
        const fs = 256

        it('should return [0, 0] for an empty signal', () => {
            const result = computeAmplitudeIntegratedEpoch(new Float32Array(0), fs, {
                bandHighpass: 2,
                bandLowpass: 15,
                envelopeMethod: 'minmax',
                scaleCompression: 'linear',
            })
            expect(result).toEqual([0, 0])
        })

        it('should return [0, 0] when sampling rate is zero', () => {
            const sig = new Float32Array(generateSineWave(fs, 1, [10, 1]))
            const result = computeAmplitudeIntegratedEpoch(sig, 0, {
                bandHighpass: 2,
                bandLowpass: 15,
                envelopeMethod: 'minmax',
                scaleCompression: 'linear',
            })
            expect(result).toEqual([0, 0])
        })

        it('should recover the peak amplitude of an in-band sine wave (linear, minmax)', () => {
            // 10 Hz sine inside the 2–15 Hz band, 20 µV peak.
            // computeAmplitudeIntegratedEpoch returns per-window peak-to-peak values.
            // For a ±20 µV sine the peak-to-peak is ≈ 40 µV, so max ≈ 2 × amplitude.
            const amplitude = 20
            const sig = new Float32Array(generateSineWave(fs, 15, [10, amplitude]))
            const [min, max] = computeAmplitudeIntegratedEpoch(sig, fs, {
                bandHighpass: 2,
                bandLowpass: 15,
                envelopeMethod: 'minmax',
                scaleCompression: 'linear',
            })
            // peak-to-peak ≈ 2A for a ±A sine; allow slack for filter transients.
            expect(max).toBeGreaterThan(amplitude * 1.7)
            expect(max).toBeLessThan(amplitude * 2.3)
            // min of peak-to-peak is also close to max for a pure steady sine.
            expect(min).toBeGreaterThan(amplitude * 1.5)
        })


        it('should attenuate an out-of-band sine wave', () => {
            // 60 Hz sine well outside the 2–15 Hz band. Should be attenuated below the in-band peak.
            const sig = new Float32Array(generateSineWave(fs, 15, [60, 20]))
            const [min, max] = computeAmplitudeIntegratedEpoch(sig, fs, {
                bandHighpass: 2,
                bandLowpass: 15,
                envelopeMethod: 'minmax',
                scaleCompression: 'linear',
            })
            // Butterworth roll-off isn't infinite but the response at 4× the cutoff is small.
            expect(max).toBeLessThan(5)
            expect(min).toBeGreaterThanOrEqual(0)
        })

        it('should apply semi-log compression above 10 µV', () => {
            // 10 Hz sine, 100 µV peak. Linear output gives max ≈ 100; compressed should be ≈ 20.
            const sig = new Float32Array(generateSineWave(fs, 15, [10, 100]))
            const linear = computeAmplitudeIntegratedEpoch(sig, fs, {
                bandHighpass: 2,
                bandLowpass: 15,
                envelopeMethod: 'minmax',
                scaleCompression: 'linear',
            })
            const semilog = computeAmplitudeIntegratedEpoch(sig, fs, {
                bandHighpass: 2,
                bandLowpass: 15,
                envelopeMethod: 'minmax',
                scaleCompression: 'semilog',
            })
            // Linear: max ≈ 100; semi-log: max ≈ 20.
            expect(linear[1]).toBeGreaterThan(80)
            expect(semilog[1]).toBeGreaterThan(15)
            expect(semilog[1]).toBeLessThan(25)
            // Compression must produce a smaller value for in-log-region inputs.
            expect(semilog[1]).toBeLessThan(linear[1])
        })

        it('should suppress transient spikes with percentile5_95', () => {
            // 10 Hz sine, 10 µV. Inject 5 huge spikes (200 µV) at random positions.
            const cleanSig = generateSineWave(fs, 15, [10, 10])
            const dirtySig = [...cleanSig]
            const indices = [200, 600, 1100, 1700, 2400]
            for (const i of indices) {
                dirtySig[i] = 200
            }
            const dirty = new Float32Array(dirtySig)
            const minmax = computeAmplitudeIntegratedEpoch(dirty, fs, {
                bandHighpass: 2,
                bandLowpass: 15,
                envelopeMethod: 'minmax',
                scaleCompression: 'linear',
            })
            const pct = computeAmplitudeIntegratedEpoch(dirty, fs, {
                bandHighpass: 2,
                bandLowpass: 15,
                envelopeMethod: 'percentile5_95',
                scaleCompression: 'linear',
            })
            // Spikes inflate the global max; the 95th-percentile envelope ignores them.
            expect(minmax[1]).toBeGreaterThan(pct[1])
        })

        it('should always return min ≤ max', () => {
            const sig = new Float32Array(generateSineWave(fs, 15, [10, 50]))
            for (const method of ['minmax', 'percentile5_95'] as const) {
                for (const compress of ['linear', 'semilog'] as const) {
                    const [min, max] = computeAmplitudeIntegratedEpoch(sig, fs, {
                        bandHighpass: 2,
                        bandLowpass: 15,
                        envelopeMethod: method,
                        scaleCompression: compress,
                    })
                    expect(min).toBeLessThanOrEqual(max)
                    expect(min).toBeGreaterThanOrEqual(0)
                }
            }
        })
    })
    describe('resolveTrendEpochLength', () => {
        /** The EEG module's shipped ladder, which is also the shape a deployment overrides. */
        const scaling = () => ({
            steps: [
                { epochLength: 2,  fromDuration: 0 },
                { epochLength: 5,  fromDuration: 45*60 },
                { epochLength: 10, fromDuration: 90*60 },
            ],
            targetEpochs: 2000,
            targetQuantum: 10,
        })
        // Expected functionality (happy paths).
        it('should return a configured epoch length unchanged', () => {
            expect(resolveTrendEpochLength(600, { epochLength: 5, epochScaling: scaling() })).toBe(5)
        })
        it('should let a configured epoch length win over a coarser derived one', () => {
            // The override contract: a deployment or a user that pins a value keeps it on a
            // week-long recording, where the derivation would otherwise ask for 300 s epochs.
            expect(resolveTrendEpochLength(7*24*3600, { epochLength: 2, epochScaling: scaling() })).toBe(2)
        })
        it('should pick the step matching the length of the recording', () => {
            const config = { epochLength: 0, epochScaling: scaling() }
            expect(resolveTrendEpochLength(10*60, config)).toBe(2)
            expect(resolveTrendEpochLength(30*60, config)).toBe(2)
            expect(resolveTrendEpochLength(60*60, config)).toBe(5)
            expect(resolveTrendEpochLength(2*3600, config)).toBe(10)
        })
        it('should treat a step threshold as inclusive', () => {
            const config = { epochLength: 0, epochScaling: scaling() }
            expect(resolveTrendEpochLength(0.5, config)).toBe(2)
            expect(resolveTrendEpochLength(45*60, config)).toBe(5)
            expect(resolveTrendEpochLength(90*60, config)).toBe(10)
        })
        it('should sort the steps before reading them', () => {
            // Configuration is merged, not authored in one place, so array order is not a contract.
            const shuffled = scaling()
            shuffled.steps = [shuffled.steps[2], shuffled.steps[0], shuffled.steps[1]]
            expect(resolveTrendEpochLength(60*60, { epochLength: 0, epochScaling: shuffled })).toBe(5)
        })
        it('should hold the epoch count near the target once the steps are outgrown', () => {
            const config = { epochLength: 0, epochScaling: scaling() }
            expect(resolveTrendEpochLength(12*3600, config)).toBe(20)
            expect(resolveTrendEpochLength(24*3600, config)).toBe(40)
            expect(resolveTrendEpochLength(7*24*3600, config)).toBe(300)
        })
        it('should snap a target-driven length down to the quantum', () => {
            // Down rather than up, so the epoch count lands at or above the target rather than
            // below it. A day targets 43.2 s, which has to come back as 40 and not 43.2 or 50.
            const config = { epochLength: 0, epochScaling: scaling() }
            expect(resolveTrendEpochLength(24*3600, config)).toBe(40)
            expect(24*3600/resolveTrendEpochLength(24*3600, config)).toBeGreaterThanOrEqual(2000)
        })
        it('should honour a quantum other than ten seconds', () => {
            const fine = scaling()
            fine.targetQuantum = 1
            expect(resolveTrendEpochLength(24*3600, { epochLength: 0, epochScaling: fine })).toBe(43)
        })
        it('should never let the target shorten an epoch below its step', () => {
            // A five-hour recording targets 9 s, which snaps to nothing; the step still applies.
            expect(resolveTrendEpochLength(5*3600, { epochLength: 0, epochScaling: scaling() })).toBe(10)
        })
        // Edge cases and error handling.
        it('should pin long recordings to the longest step when the target is disabled', () => {
            const disabled = scaling()
            disabled.targetEpochs = 0
            expect(resolveTrendEpochLength(7*24*3600, { epochLength: 0, epochScaling: disabled })).toBe(10)
        })
        it('should fall back to the longest step for a recording of unknown length', () => {
            // Coarse and visible beats an unbounded computation over a recording that may be a week.
            const config = { epochLength: 0, epochScaling: scaling() }
            expect(resolveTrendEpochLength(0, config)).toBe(10)
            expect(resolveTrendEpochLength(Number.NaN, config)).toBe(10)
        })
        it('should fall back to the longest step even when the ladder does not lengthen', () => {
            // Nothing requires a ladder to grow with duration, and taking the last step by
            // threshold would hand an unknown-length recording the shortest epoch of all — the
            // unbounded computation the fallback exists to avoid.
            const dip = scaling()
            dip.steps = [
                { epochLength: 2,  fromDuration: 0 },
                { epochLength: 30, fromDuration: 45*60 },
                { epochLength: 5,  fromDuration: 90*60 },
            ]
            expect(resolveTrendEpochLength(0, { epochLength: 0, epochScaling: dip })).toBe(30)
            // The per-duration lookup still follows the ladder as written.
            expect(resolveTrendEpochLength(2*3600, { epochLength: 0, epochScaling: dip })).toBe(5)
        })
        it('should resolve to zero when there is nothing to derive from', () => {
            expect(resolveTrendEpochLength(3600, undefined)).toBe(0)
            expect(resolveTrendEpochLength(3600, { epochLength: 0 })).toBe(0)
            expect(resolveTrendEpochLength(3600, {
                epochLength: 0,
                epochScaling: { steps: [], targetEpochs: 2000, targetQuantum: 10 },
            })).toBe(0)
        })
        it('should use the lowest step for a recording shorter than every threshold', () => {
            const raised = scaling()
            raised.steps = raised.steps.map(s => ({ ...s, fromDuration: s.fromDuration + 3600 }))
            expect(resolveTrendEpochLength(60, { epochLength: 0, epochScaling: raised })).toBe(2)
        })
    })

    describe('trend epoch steps', () => {
        /** Back-to-back epoch arithmetic, written out independently: every step-equals-length case must reproduce it. */
        const legacyCount = (total: number, length: number) => Math.ceil(total / length)
        const legacyRange = (start: number, end: number, length: number) => {
            const first = Math.floor(start / length)
            return [first, first + Math.ceil((end - start) / length)]
        }

        test('an empty, zero, negative or overlong step means no overlap', () => {
            for (const step of [undefined, null, '', 0, -1, NaN, Infinity, '0.5']) {
                expect(resolveTrendEpochStep(3, step)).toBe(3)
            }
            expect(resolveTrendEpochStep(3, 4)).toBe(3)
            expect(resolveTrendEpochStep(3, 3)).toBe(3)
            expect(resolveTrendEpochStep(3, 0.5)).toBe(0.5)
        })

        test('with no overlap the count and ranges are the back-to-back ones', () => {
            for (const [total, length] of [[75, 3], [75, 2], [3600, 30], [7, 5], [2, 5]]) {
                expect(trendEpochCount(total, length, length)).toBe(legacyCount(total, length))
                // Every whole-epoch extension range the recording schedules, and the run to the end.
                for (let end = length; end <= total; end += length) {
                    expect(trendEpochRange([end - length, end], total, length, length))
                        .toEqual(legacyRange(end - length, end, length))
                }
                expect(trendEpochRange([0, total], total, length, length)).toEqual([0, legacyCount(total, length)])
                expect(trendCoveredEnd(total, length, length)).toBe(Math.floor(total / length) * length)
            }
        })

        test('a range from the covered start computes the first epoch starting in the signal', () => {
            expect(trendCoveredStart(0, 10, 10)).toBe(0)
            expect(trendCoveredStart(20, 10, 10)).toBe(20)
            expect(trendCoveredStart(25, 10, 10)).toBe(30)
            // Overlapping 3 s epochs every 0.5 s: the first starting at or after 20 s is epoch 40.
            expect(trendCoveredStart(20, 3, 0.5)).toBe(22.5)
            expect(trendEpochRange([trendCoveredStart(20, 3, 0.5), 60], 60, 3, 0.5)[0]).toBe(40)
            expect(trendEpochRange([trendCoveredStart(25, 10, 10), 60], 60, 10, 10)[0]).toBe(3)
        })

        test('overlapping epochs start a step apart and end within a step of the recording end', () => {
            // 3 s windows every 0.5 s over 75 s: starts 0 … 72, the last one ending exactly at 75.
            expect(trendEpochCount(75, 3, 0.5)).toBe(145)
            // A length the step does not divide: starts 0 … 72.5, the last running 0.5 s past the end.
            expect(trendEpochCount(75.5, 3, 0.5)).toBe(146)
            // Shorter than one epoch: a single partial one, as without overlap.
            expect(trendEpochCount(2, 3, 0.5)).toBe(1)
        })

        test('consecutive ranges compute every epoch once and none twice', () => {
            const total = 75
            for (const [length, step] of [[3, 0.5], [3, 1], [3, 2], [2, 0.5], [3, 3]]) {
                const seen = new Map<number, number>()
                let from = 0
                // Ragged extension points, as cache progress delivers them.
                for (const cached of [4.3, 9.9, 10, 31.7, 50, 74.2, 75]) {
                    const to = cached >= total ? total : trendCoveredEnd(cached, length, step)
                    if (to <= from) {
                        continue
                    }
                    const [first, end] = trendEpochRange([from, to], total, length, step)
                    for (let i = first; i < end; i++) {
                        seen.set(i, (seen.get(i) ?? 0) + 1)
                    }
                    from = to
                }
                const count = trendEpochCount(total, length, step)
                expect([...seen.keys()].sort((a, b) => a - b)).toEqual([...Array(count).keys()])
                expect([...seen.values()].every(n => n === 1)).toBe(true)
            }
        })

        test('the covered end is the end of the last whole epoch in the cached signal', () => {
            expect(trendCoveredEnd(10, 3, 0.5)).toBe(10)
            expect(trendCoveredEnd(10.2, 3, 0.5)).toBe(10)
            expect(trendCoveredEnd(10, 3, 2)).toBe(9)
            expect(trendCoveredEnd(2.9, 3, 0.5)).toBe(0)
        })
    })

    describe('mapMontageChannels', () => {
        const setup = {
            channels: [
                { index: 0, label: 'C4-M1', modality: 'eeg', name: 'c4-m1', samplingRate: 256, unit: 'uV' },
                { index: 1, label: 'Resp nasal', modality: 'res', name: 'resp nasal', samplingRate: 32, unit: 'cmH2O' },
            ],
        } as unknown as Parameters<typeof mapMontageChannels>[0]
        const channel = (name: string, modality: string, extra = {}) => ({
            active: name, label: name, laterality: '', modality, name, reference: [], unit: '', ...extra,
        })

        it('carries the sensitivity of a template channel to the montage channel', () => {
            const channels = mapMontageChannels(setup, {
                channels: [channel('c4-m1', 'eeg'), channel('resp nasal', 'res', { sensitivity: 2 })],
                channelSpacing: 1,
                electrodes: ['c4-m1', 'resp nasal'],
                groupSpacing: 1,
                isRaw: false,
                layout: [1, 1],
                yPadding: 1,
            } as unknown as Parameters<typeof mapMontageChannels>[1])
            // Zero is the recording's sensitivity.
            expect(channels.map(c => c.sensitivity)).toEqual([0, 2])
        })

        it('carries the display range and filters of a template channel, and leaves them unset otherwise', () => {
            const channels = mapMontageChannels(setup, {
                channels: [
                    channel('c4-m1', 'eeg'),
                    channel('resp nasal', 'res', { displayRange: [-5, 5], highpassFilter: 0, lowpassFilter: 10 }),
                ],
                channelSpacing: 1,
                electrodes: ['c4-m1', 'resp nasal'],
                groupSpacing: 1,
                isRaw: false,
                layout: [1, 1],
                yPadding: 1,
            } as unknown as Parameters<typeof mapMontageChannels>[1])
            expect(channels[0]).toEqual(expect.objectContaining({
                displayRange: null, highpassFilter: null, lowpassFilter: null, notchFilter: null,
            }))
            // Zero is kept: it switches the filter off rather than taking the recording's.
            expect(channels[1]).toEqual(expect.objectContaining({
                displayRange: [-5, 5], highpassFilter: 0, lowpassFilter: 10, notchFilter: null,
            }))
        })

        it('gives a list for a montage of one channel, as for any other', () => {
            const channels = mapMontageChannels(setup, {
                channels: [channel('c4-m1', 'eeg')],
                channelSpacing: 1,
                electrodes: ['c4-m1'],
                groupSpacing: 1,
                isRaw: false,
                layout: [1],
                yPadding: 1,
            } as unknown as Parameters<typeof mapMontageChannels>[1])
            expect(Array.isArray(channels)).toBe(true)
            expect(channels.map(c => c.name)).toEqual(['c4-m1'])
            const single = { channels: [setup.channels[0]] } as unknown as Parameters<typeof mapMontageChannels>[0]
            expect(Array.isArray(mapMontageChannels(single))).toBe(true)
        })
    })

    describe('kept variants', () => {
        const variantSetup = {
            channels: [
                { index: 0, label: 'Fp1', modality: 'eeg', name: 'fp1', samplingRate: 256, unit: 'uV' },
                { index: 1, label: 'F3', modality: 'eeg', name: 'f3', samplingRate: 256, unit: 'uV' },
                { index: 2, label: 'Fp1', modality: 'eeg', name: 'MISC_1', samplingRate: 256, unit: 'uV', variantOf: 'fp1' },
            ],
        } as unknown as Parameters<typeof mapMontageChannels>[0]
        const derivation = (name: string, active: string, reference: string[]) => ({
            active, label: name, laterality: '', modality: 'eeg', name, reference, unit: 'uV',
        })
        const mapped = (channels: ReturnType<typeof derivation>[], layout: number[]) => mapMontageChannels(variantSetup, {
            channels,
            channelSpacing: 1,
            electrodes: ['fp1', 'f3'],
            groupSpacing: 1,
            isRaw: false,
            layout,
            yPadding: 1,
        } as unknown as Parameters<typeof mapMontageChannels>[1])

        it('marks the channels a source names and gives them the properties of their channel', () => {
            const channels = [
                { label: 'Fp1', laterality: 's', modality: 'eeg', name: 'Fp1' },
                { label: 'MISC_1', laterality: '', modality: 'signal', name: 'MISC_1' },
                { label: 'MISC_2', laterality: '', modality: 'signal', name: 'MISC_2' },
            ]
            const marked = markChannelVariants(channels, { MISC_1: 'Fp1' })
            expect(marked[1]).toEqual({ label: 'Fp1', laterality: 's', modality: 'eeg', name: 'MISC_1', variantOf: 'Fp1' })
            expect(marked[0]).toBe(channels[0])
            expect(marked[2]).toBe(channels[2])
        })

        it('leaves a channel named as a variant of itself, of a variant or of an absent channel as it is', () => {
            const channels = [
                { label: 'Fp1', modality: 'eeg', name: 'Fp1' },
                { label: 'MISC_1', modality: 'signal', name: 'MISC_1' },
                { label: 'MISC_2', modality: 'signal', name: 'MISC_2' },
                { label: 'MISC_3', modality: 'signal', name: 'MISC_3' },
            ]
            const marked = markChannelVariants(channels, { MISC_1: 'MISC_1', MISC_2: 'MISC_3', MISC_3: 'Cz' })
            expect(marked).toEqual(channels)
            expect(markChannelVariants(channels)).toBe(channels)
        })

        it('adds a channel derived from the variant, drawn at the offset of the one it varies', () => {
            const channels = mapped([derivation('fp1-f3', 'fp1', ['f3']), derivation('f3', 'f3', [])], [2])
            expect(channels.map(c => c.name)).toEqual(['fp1-f3', 'f3', 'fp1-f3:MISC_1'])
            const [primary, plain, variant] = channels
            expect(variant).toEqual(expect.objectContaining({ active: 2, label: 'fp1-f3', reference: [1], variantOf: 'fp1-f3' }))
            expect(variant.offset).toEqual(primary.offset)
            expect(primary.variantOf).toBeUndefined()
            expect(plain.variantOf).toBeUndefined()
        })

        it('gives a variant no slot of its own in the layout', () => {
            const withVariant = mapped([derivation('fp1', 'fp1', []), derivation('f3', 'f3', [])], [2])
            const plainSetup = { channels: variantSetup.channels.slice(0, 2) } as typeof variantSetup
            const without = mapMontageChannels(plainSetup, {
                channels: [derivation('fp1', 'fp1', []), derivation('f3', 'f3', [])],
                channelSpacing: 1,
                electrodes: ['fp1', 'f3'],
                groupSpacing: 1,
                isRaw: false,
                layout: [2],
                yPadding: 1,
            } as unknown as Parameters<typeof mapMontageChannels>[1])
            expect(withVariant.slice(0, 2).map(c => c.offset)).toEqual(without.map(c => c.offset))
        })

        it('pairs a variant with its channel by name in a montage as recorded', () => {
            const channels = mapMontageChannels(variantSetup)
            expect(channels[2].variantOf).toBe('fp1')
            expect(channels[2].offset).toEqual(channels[0].offset)
            expect(channels[1].offset).not.toEqual(channels[0].offset)
        })

        it('reads nothing from a channel name', () => {
            const named = {
                channels: [
                    { index: 0, label: 'Fp1', modality: 'eeg', name: 'fp1', samplingRate: 256, unit: 'uV' },
                    { index: 1, label: 'Fp1_orig', modality: 'eeg', name: 'fp1_orig', samplingRate: 256, unit: 'uV' },
                ],
            } as unknown as Parameters<typeof mapMontageChannels>[0]
            const channels = mapMontageChannels(named)
            expect(channels.every(c => c.variantOf === undefined)).toBe(true)
            expect(channels[1].offset).not.toEqual(channels[0].offset)
        })
    })
})
