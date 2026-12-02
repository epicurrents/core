/**
 * Unit tests for GenericBiosignalSetup class.
 * @package    epicurrents/core
 * @copyright  2025 Sampsa Lohi
 * @license    Apache-2.0
 */

import GenericBiosignalSetup from '../../src/assets/biosignal/components/GenericBiosignalSetup'

vi.mock('../../src/util', () => ({
    INDEX_NOT_ASSIGNED: -1,
}))

const makeChannel = (name: string, label?: string, samplingRate = 256) => ({
    name,
    label: label || name,
    samplingRate,
}) as any

describe('GenericBiosignalSetup', () => {
    describe('constructor', () => {
        it('should create a setup with name', () => {
            const setup = new GenericBiosignalSetup('Test Setup')
            expect(setup.name).toBe('Test Setup')
            expect(setup.label).toBe('Test Setup')
            expect(setup.channels).toEqual([])
            expect(setup.derivations).toEqual([])
        })

        it('should use config label if provided', () => {
            const setup = new GenericBiosignalSetup('setup', undefined, {
                label: 'Custom Label',
            } as any)
            expect(setup.label).toBe('Custom Label')
        })
    })

    describe('property setters', () => {
        it('should set channels', () => {
            const setup = new GenericBiosignalSetup('Test')
            const channels = [{ name: 'Fp1', index: 0 }] as any[]
            setup.channels = channels
            expect(setup.channels).toBe(channels)
        })

        it('should set derivations', () => {
            const setup = new GenericBiosignalSetup('Test')
            const derivations = [{ name: 'Fp1-Fp2', active: 0, reference: [1] }] as any[]
            setup.derivations = derivations
            expect(setup.derivations).toBe(derivations)
        })

        it('should set label', () => {
            const setup = new GenericBiosignalSetup('Test')
            setup.label = 'New Label'
            expect(setup.label).toBe('New Label')
        })

        it('should set missingChannels', () => {
            const setup = new GenericBiosignalSetup('Test')
            setup.missingChannels = [{ name: 'Missing' }] as any[]
            expect(setup.missingChannels).toHaveLength(1)
        })

        it('should set unmatchedSignals', () => {
            const setup = new GenericBiosignalSetup('Test')
            setup.unmatchedSignals = [{ name: 'Extra' }] as any[]
            expect(setup.unmatchedSignals).toHaveLength(1)
        })
    })

    describe('loadConfig', () => {
        it('should match channels by exact name', () => {
            const signals = [makeChannel('Fp1'), makeChannel('Fp2'), makeChannel('Cz')]
            const config = {
                channels: [
                    { name: 'Fp1', label: 'Fp1' },
                    { name: 'Fp2', label: 'Fp2' },
                ],
            } as any
            const setup = new GenericBiosignalSetup('Test', signals, config)
            expect(setup.channels).toHaveLength(2)
            expect(setup.channels[0].index).toBe(0)
            expect(setup.channels[1].index).toBe(1)
        })

        it('should match channels by pattern', () => {
            const signals = [makeChannel('EEG Fp1')]
            const config = {
                channels: [
                    { pattern: 'fp1', label: 'Fp1' },
                ],
            } as any
            const setup = new GenericBiosignalSetup('Test', signals, config)
            expect(setup.channels).toHaveLength(1)
            expect(setup.channels[0].index).toBe(0)
        })

        it('should track missing channels', () => {
            const signals = [makeChannel('Fp1')]
            const config = {
                channels: [
                    { name: 'Fp1', label: 'Fp1' },
                    { name: 'Fp2', label: 'Fp2' },
                ],
            } as any
            const setup = new GenericBiosignalSetup('Test', signals, config)
            expect(setup.channels).toHaveLength(1)
            expect(setup.missingChannels).toHaveLength(1)
            expect(setup.missingChannels[0].name).toBe('Fp2')
        })

        it('should track unmatched signals', () => {
            const signals = [makeChannel('Fp1'), makeChannel('Fp2'), makeChannel('EMG')]
            const config = {
                channels: [
                    { name: 'Fp1', label: 'Fp1' },
                ],
            } as any
            const setup = new GenericBiosignalSetup('Test', signals, config)
            expect(setup.unmatchedSignals).toHaveLength(2)
        })

        it('should process derivations', () => {
            const signals = [makeChannel('Fp1'), makeChannel('Fp2')]
            const config = {
                channels: [
                    { name: 'Fp1', label: 'Fp1' },
                    { name: 'Fp2', label: 'Fp2' },
                ],
                derivations: [
                    {
                        name: 'Fp1-Fp2',
                        label: 'Fp1-Fp2',
                        active: { name: 'Fp1' },
                        reference: [{ name: 'Fp2' }],
                    },
                ],
            } as any
            const setup = new GenericBiosignalSetup('Test', signals, config)
            expect(setup.derivations).toHaveLength(1)
            expect(setup.derivations[0]).toHaveProperty('active')
            expect(setup.derivations[0]).toHaveProperty('reference')
        })

        it('should resolve derivation channels to the right record signal when the orders differ', () => {
            // The setup-channel list is ordered by the config, the record signals by the file. When
            // the two disagree, looking a name up in the setup list with a record-signal index
            // returns a different channel, and the derivation is then computed from the wrong
            // signals — under the requested label, with no error anywhere. Here Fp1 is record
            // signal 1 and Fp2 is record signal 0, so a correct lookup must invert the order.
            const signals = [makeChannel('Fp2'), makeChannel('Fp1')]
            const config = {
                channels: [
                    { name: 'Fp1', label: 'Fp1' },
                    { name: 'Fp2', label: 'Fp2' },
                ],
                derivations: [
                    {
                        name: 'Fp1-Fp2',
                        label: 'Fp1-Fp2',
                        active: { name: 'Fp1' },
                        reference: [{ name: 'Fp2' }],
                    },
                ],
            } as any
            const setup = new GenericBiosignalSetup('Test', signals, config)
            expect(setup.derivations[0].active).toBe(1)
            expect(setup.derivations[0].reference).toEqual([0])
        })

        it('should not read past the setup channels when a record signal is not in the config', () => {
            // A config naming fewer channels than the file holds leaves record-signal indices
            // beyond the end of the setup list, so indexing one with the other throws.
            const signals = [makeChannel('ECG'), makeChannel('Fp1'), makeChannel('Fp2')]
            const config = {
                channels: [
                    { name: 'Fp1', label: 'Fp1' },
                    { name: 'Fp2', label: 'Fp2' },
                ],
                derivations: [
                    {
                        name: 'Fp1-Fp2',
                        label: 'Fp1-Fp2',
                        active: { name: 'Fp1' },
                        reference: [{ name: 'Fp2' }],
                    },
                ],
            } as any
            const setup = new GenericBiosignalSetup('Test', signals, config)
            expect(setup.derivations[0].active).toBe(1)
            expect(setup.derivations[0].reference).toEqual([2])
        })

        it('should default derivation operation to linear when omitted', () => {
            const signals = [makeChannel('Fp1'), makeChannel('Fp2')]
            const config = {
                channels: [
                    { name: 'Fp1', label: 'Fp1' },
                    { name: 'Fp2', label: 'Fp2' },
                ],
                derivations: [
                    {
                        name: 'Fp1-Fp2',
                        label: 'Fp1-Fp2',
                        active: { name: 'Fp1' },
                        reference: [{ name: 'Fp2' }],
                    },
                ],
            } as any
            const setup = new GenericBiosignalSetup('Test', signals, config)
            expect(setup.derivations[0].operation).toBe('linear')
            expect(setup.derivations[0].options).toBeUndefined()
        })

        it('should round-trip derivation operation and options', () => {
            const signals = [makeChannel('wrist_x'), makeChannel('wrist_y'), makeChannel('wrist_z')]
            const config = {
                channels: [
                    { name: 'wrist_x', label: 'wrist_x' },
                    { name: 'wrist_y', label: 'wrist_y' },
                    { name: 'wrist_z', label: 'wrist_z' },
                ],
                derivations: [
                    {
                        name: 'wrist_mag',
                        label: 'Wrist |a|',
                        operation: 'magnitude',
                        options: { sampleRate: 100 },
                        active: [
                            { name: 'wrist_x' },
                            { name: 'wrist_y' },
                            { name: 'wrist_z' },
                        ],
                        reference: [],
                    },
                ],
            } as any
            const setup = new GenericBiosignalSetup('Test', signals, config)
            expect(setup.derivations).toHaveLength(1)
            expect(setup.derivations[0].operation).toBe('magnitude')
            expect(setup.derivations[0].options).toEqual({ sampleRate: 100 })
        })

        it('should use config label when loading', () => {
            const setup = new GenericBiosignalSetup('Test')
            setup.loadConfig([], { label: 'Loaded Label' } as any)
            expect(setup.label).toBe('Loaded Label')
        })
    })

    describe('kept variants', () => {
        const signals = [
            makeChannel('Fp1'),
            makeChannel('F3'),
            { ...makeChannel('MISC_1'), variantOf: 'Fp1' },
        ]
        const config = {
            label: 'Variants',
            channels: [
                { name: 'fp1', label: 'Fp1', modality: 'eeg', laterality: 's', unit: 'uV', pattern: '.*' },
                { name: 'f3', label: 'F3', modality: 'eeg', laterality: 's', unit: 'uV', pattern: '.*' },
            ],
        } as any

        it('adds a variant with the properties of its channel, named as the source names it', () => {
            const setup = new GenericBiosignalSetup('variants')
            setup.loadConfig(signals, config)
            expect(setup.channels.map(c => c.name)).toEqual(['fp1', 'f3', 'MISC_1'])
            expect(setup.channels[2]).toEqual(expect.objectContaining({
                index: 2, label: 'Fp1', laterality: 's', modality: 'eeg', unit: 'uV', variantOf: 'fp1',
            }))
            expect(setup.unmatchedSignals).toEqual([])
        })

        it('does not offer a variant to a pattern', () => {
            const setup = new GenericBiosignalSetup('variants')
            setup.loadConfig([signals[2], signals[0]], {
                label: 'Variants',
                channels: [{ name: 'any', label: 'Any', modality: 'eeg', pattern: '.*' }],
            } as any)
            expect(setup.channels[0]).toEqual(expect.objectContaining({ index: 1, name: 'any' }))
            expect(setup.channels[1]).toEqual(expect.objectContaining({ index: 0, variantOf: 'any' }))
        })

        it('leaves a variant unmatched when the setup does not hold its channel', () => {
            const setup = new GenericBiosignalSetup('variants')
            setup.loadConfig(signals, { label: 'Variants', channels: [config.channels[1]] } as any)
            expect(setup.channels.map(c => c.name)).toEqual(['f3'])
            expect(setup.unmatchedSignals.map(c => c.name)).toEqual(['Fp1', 'MISC_1'])
        })
    })
})
