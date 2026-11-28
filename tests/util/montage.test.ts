import { Log } from 'scoped-event-log'
import {
    expandMontageTemplate,
    isGroupedTemplate,
    listAverageElectrodes,
    listMontageGroups,
    resolveMontageReferences,
    resolveMontageTemplate,
    validateMontageTemplate,
} from '../../src/util/montage'
import type {
    BiosignalChannelTemplate,
    BiosignalLaterality,
    BiosignalMontageGroupedTemplate,
    BiosignalMontageGroupTemplate,
    BiosignalMontageReference,
    BiosignalMontageTemplate,
} from '../../src/types/biosignal'

vi.mock('scoped-event-log', () => ({
    Log: {
        debug: vi.fn(),
        error: vi.fn(),
        warn: vi.fn(),
    },
}))

/** A bipolar derivation `active-reference`. */
const bp = (active: string, reference: string, laterality: BiosignalLaterality = '') => ({
    active,
    label: `${active[0].toUpperCase()}${active.slice(1)}-${reference[0].toUpperCase()}${reference.slice(1)}`,
    laterality,
    modality: 'eeg',
    name: `${active}-${reference}`,
    reference: [reference],
    unit: 'uV',
}) as unknown as BiosignalChannelTemplate

const group = (
    name: string,
    laterality: BiosignalLaterality,
    channels: BiosignalChannelTemplate[],
    extra: Partial<BiosignalMontageGroupTemplate> = {},
): BiosignalMontageGroupTemplate => ({ channels, laterality, name, ...extra })

const template = (
    groups: BiosignalMontageGroupTemplate[],
    extra: Partial<BiosignalMontageGroupedTemplate> = {},
): BiosignalMontageGroupedTemplate => ({
    description: '',
    electrodes: [],
    groups,
    label: 'Test',
    name: 'test',
    reference: { common: false, description: '', label: '', type: '', unit: 'uV' },
    ...extra,
} as BiosignalMontageGroupedTemplate)

const names = (channels: BiosignalChannelTemplate[]) => channels.map(c => c.name)

const annotations = group('annotations', '', [
    { label: '', laterality: '', modality: 'meta', name: 'annotations', unit: '' } as BiosignalChannelTemplate,
])

const LEFT_TEMPORAL = group('temporal', 's', [bp('fp1', 'f7', 's'), bp('f7', 't7', 's')])
const RIGHT_TEMPORAL = group('temporal', 'd', [bp('fp2', 'f8', 'd'), bp('f8', 't8', 'd')])
const MIDLINE = group('midline', 'z', [bp('fz', 'cz', 'z')])

describe('Montage template utilities', () => {
    beforeEach(() => {
        vi.mocked(Log.warn).mockClear()
        vi.mocked(Log.error).mockClear()
    })

    describe('isGroupedTemplate', () => {
        it('should tell grouped templates from flat ones', () => {
            expect(isGroupedTemplate(template([MIDLINE]))).toBe(true)
            expect(isGroupedTemplate({ base: 'lon', layout: ['x'] } as unknown as BiosignalMontageGroupedTemplate))
                .toBe(true)
            expect(isGroupedTemplate({ channels: [], layout: [] } as never)).toBe(false)
            expect(isGroupedTemplate(null)).toBe(false)
        })
    })

    describe('expandMontageTemplate', () => {
        it('should show groups in declaration order, pairs left first, without a layout', () => {
            const flat = expandMontageTemplate(template([LEFT_TEMPORAL, MIDLINE, RIGHT_TEMPORAL]))
            expect(names(flat.channels)).toEqual(['fp1-f7', 'f7-t7', 'fp2-f8', 'f8-t8', 'fz-cz'])
            expect(flat.layout).toEqual([2, 2, 1])
            expect(flat.groupHeights).toBeUndefined()
            expect((flat as unknown as { groups?: unknown }).groups).toBeUndefined()
        })

        it('should put the right side first in right-first order', () => {
            const flat = expandMontageTemplate(
                template([LEFT_TEMPORAL, RIGHT_TEMPORAL, MIDLINE]),
                { sideOrder: 'right' },
            )
            expect(names(flat.channels)).toEqual(['fp2-f8', 'f8-t8', 'fp1-f7', 'f7-t7', 'fz-cz'])
        })

        it('should place midline between the sides with primary and secondary entries', () => {
            const tpl = template([LEFT_TEMPORAL, RIGHT_TEMPORAL, MIDLINE], {
                layout: [{ name: 'temporal', primary: true }, 'midline', { name: 'temporal', secondary: true }],
            })
            expect(names(expandMontageTemplate(tpl).channels))
                .toEqual(['fp1-f7', 'f7-t7', 'fz-cz', 'fp2-f8', 'f8-t8'])
            expect(names(expandMontageTemplate(tpl, { sideOrder: 'right' }).channels))
                .toEqual(['fp2-f8', 'f8-t8', 'fz-cz', 'fp1-f7', 'f7-t7'])
        })

        it('should place one fixed side with a laterality entry whatever the order', () => {
            const tpl = template([LEFT_TEMPORAL, RIGHT_TEMPORAL], {
                base: 'base',
                layout: [{ laterality: 's', name: 'temporal' }],
            })
            expect(names(expandMontageTemplate(tpl, { sideOrder: 'right' }).channels)).toEqual(['fp1-f7', 'f7-t7'])
        })

        it('should interleave the sides of a pair in alternate mode', () => {
            const tpl = template([LEFT_TEMPORAL, RIGHT_TEMPORAL, MIDLINE], { homologous: 'alternate' })
            const left = expandMontageTemplate(tpl)
            expect(names(left.channels)).toEqual(['fp1-f7', 'fp2-f8', 'f7-t7', 'f8-t8', 'fz-cz'])
            expect(left.layout).toEqual([4, 1])
            const right = expandMontageTemplate(tpl, { sideOrder: 'right' })
            expect(names(right.channels)).toEqual(['fp2-f8', 'fp1-f7', 'f8-t8', 'f7-t7', 'fz-cz'])
        })

        it('should reverse a crossing chain in right-first order', () => {
            const row = group('frontal', 'z', [bp('f7', 'fp1', 's'), bp('fp1', 'fp2', 'z'), bp('fp2', 'f8', 'd')], {
                crossing: true,
            })
            const left = expandMontageTemplate(template([row]))
            expect(names(left.channels)).toEqual(['f7-fp1', 'fp1-fp2', 'fp2-f8'])
            const right = expandMontageTemplate(template([row]), { sideOrder: 'right' })
            expect(names(right.channels)).toEqual(['f8-fp2', 'fp2-fp1', 'fp1-f7'])
            expect(right.channels.map(c => c.label)).toEqual(['F8-Fp2', 'Fp2-Fp1', 'Fp1-F7'])
            const first = right.channels[0] as unknown as { active: string, laterality: string, reference: string[] }
            expect(first.active).toBe('f8')
            expect(first.reference).toEqual(['fp2'])
            expect(first.laterality).toBe('d')
            // The template itself is not changed.
            expect(names(row.channels)).toEqual(['f7-fp1', 'fp1-fp2', 'fp2-f8'])
        })

        it('should show a crossing chain as written if a derivation is not of the form A-B', () => {
            const odd = { ...bp('fp1', 'fp2', 'z'), reference: ['fp2', 'fz'] } as unknown as BiosignalChannelTemplate
            const row = group('frontal', 'z', [bp('f7', 'fp1', 's'), odd], { crossing: true })
            const right = expandMontageTemplate(template([row]), { sideOrder: 'right' })
            expect(names(right.channels)).toEqual(['f7-fp1', 'fp1-fp2'])
            expect(Log.warn).toHaveBeenCalled()
        })

        it('should pair the channels of a homologous pair as contralateral channels', () => {
            const flat = expandMontageTemplate(template([LEFT_TEMPORAL, RIGHT_TEMPORAL, MIDLINE]))
            type Paired = { contralateralChannel?: string }
            const pairOf = (c: BiosignalChannelTemplate) => (c as Paired).contralateralChannel
            const pairs = flat.channels.map(pairOf)
            expect(pairs).toEqual(['fp2-f8', 'f8-t8', 'fp1-f7', 'f7-t7', undefined])
        })

        it('should not pair channels with a hidden counterpart', () => {
            const flat = expandMontageTemplate(template([LEFT_TEMPORAL, RIGHT_TEMPORAL]), {
                disabledGroups: [{ laterality: 'd', name: 'temporal' }],
            })
            expect(names(flat.channels)).toEqual(['fp1-f7', 'f7-t7'])
            expect(flat.channels.map(c => (c as unknown as { contralateralChannel?: string }).contralateralChannel))
                .toEqual([undefined, undefined])
        })

        it('should leave hidden groups out of the channels and the layout', () => {
            const flat = expandMontageTemplate(template([LEFT_TEMPORAL, RIGHT_TEMPORAL, MIDLINE]), {
                disabledGroups: [{ laterality: 'z', name: 'midline' }],
            })
            expect(names(flat.channels)).toEqual(['fp1-f7', 'f7-t7', 'fp2-f8', 'f8-t8'])
            expect(flat.layout).toEqual([2, 2])
        })

        it('should show the remaining side of an interleaved pair on its own', () => {
            const flat = expandMontageTemplate(
                template([LEFT_TEMPORAL, RIGHT_TEMPORAL], { homologous: 'alternate' }),
                { disabledGroups: [{ laterality: 's', name: 'temporal' }] },
            )
            expect(names(flat.channels)).toEqual(['fp2-f8', 'f8-t8'])
            expect(flat.layout).toEqual([2])
        })

        it('should append groups never drawn without a layout group', () => {
            const flat = expandMontageTemplate(template([annotations, MIDLINE]))
            expect(names(flat.channels)).toEqual(['fz-cz', 'annotations'])
            expect(flat.layout).toEqual([1])
            expect(Log.warn).not.toHaveBeenCalled()
        })

        it('should give group heights where a group sets one', () => {
            const tall = group('midline', 'z', [bp('fz', 'cz', 'z')], { height: 2 })
            const flat = expandMontageTemplate(template([LEFT_TEMPORAL, RIGHT_TEMPORAL, tall]))
            expect(flat.groupHeights).toEqual([1, 1, 2])
        })

        it('should append a group the layout leaves out, with a warning', () => {
            const flat = expandMontageTemplate(template([LEFT_TEMPORAL, RIGHT_TEMPORAL, MIDLINE], {
                layout: ['midline'],
            }))
            expect(names(flat.channels)).toEqual(['fz-cz', 'fp1-f7', 'f7-t7', 'fp2-f8', 'f8-t8'])
            expect(Log.warn).toHaveBeenCalled()
        })

        it('should show only what the layout places in a template with a base', () => {
            const flat = expandMontageTemplate(template([LEFT_TEMPORAL, RIGHT_TEMPORAL, MIDLINE], {
                base: 'base',
                layout: ['midline'],
            }))
            expect(names(flat.channels)).toEqual(['fz-cz'])
            expect(Log.warn).not.toHaveBeenCalled()
        })

        it('should refuse an entry setting more than one side selector', () => {
            const flat = expandMontageTemplate(template([LEFT_TEMPORAL, RIGHT_TEMPORAL], {
                base: 'base',
                layout: [{ laterality: 's', name: 'temporal', primary: true }],
            }))
            expect(flat.channels).toEqual([])
            expect(Log.warn).toHaveBeenCalled()
        })

        it('should not place a group twice', () => {
            const flat = expandMontageTemplate(template([MIDLINE], { layout: ['midline', 'midline'] }))
            expect(names(flat.channels)).toEqual(['fz-cz'])
            expect(Log.warn).toHaveBeenCalled()
        })

        it('should warn of a layout entry naming no group', () => {
            const flat = expandMontageTemplate(template([MIDLINE], { layout: ['midline', 'nothing'] }))
            expect(names(flat.channels)).toEqual(['fz-cz'])
            expect(Log.warn).toHaveBeenCalled()
        })

        it('should keep only the first of two groups with the same name and side', () => {
            const twin = group('temporal', 's', [bp('t7', 'p7', 's')])
            const flat = expandMontageTemplate(template([LEFT_TEMPORAL, twin, RIGHT_TEMPORAL]))
            expect(names(flat.channels)).toEqual(['fp1-f7', 'f7-t7', 'fp2-f8', 'f8-t8'])
            expect(Log.warn).toHaveBeenCalled()
        })

        it('should neither pair nor interleave sides with a different number of channels', () => {
            const short = group('temporal', 'd', [bp('fp2', 'f8', 'd')])
            const flat = expandMontageTemplate(template([LEFT_TEMPORAL, short], { homologous: 'alternate' }))
            expect(names(flat.channels)).toEqual(['fp1-f7', 'f7-t7', 'fp2-f8'])
            expect(flat.layout).toEqual([2, 1])
            expect(flat.channels.every(c => !(c as { contralateralChannel?: string }).contralateralChannel))
                .toBe(true)
        })

        it('should refuse a laterality other than left or right in a layout entry', () => {
            const flat = expandMontageTemplate(template([LEFT_TEMPORAL, RIGHT_TEMPORAL], {
                base: 'base',
                layout: [{ laterality: 'z', name: 'temporal' } as never],
            }))
            expect(flat.channels).toEqual([])
            expect(Log.warn).toHaveBeenCalled()
        })

        it('should give a group without channels no layout group', () => {
            const flat = expandMontageTemplate(template([group('empty', 'z', []), MIDLINE]))
            expect(flat.layout).toEqual([1])
        })

        it('should not warn of a group the base of a template lacks', () => {
            const flat = expandMontageTemplate(template([MIDLINE], { base: 'base', layout: ['midline', 'eog-ecg'] }))
            expect(names(flat.channels)).toEqual(['fz-cz'])
            expect(Log.warn).not.toHaveBeenCalled()
        })

        it('should keep the template properties other than the grouped ones', () => {
            const flat = expandMontageTemplate(template([MIDLINE], { electrodes: ['fz', 'cz'] }))
            expect(flat.name).toBe('test')
            expect(flat.electrodes).toEqual(['fz', 'cz'])
            expect(flat.reference).toBeDefined()
        })
    })

    describe('listMontageGroups', () => {
        it('should list the placed groups in display order with their state', () => {
            const tpl = template([LEFT_TEMPORAL, RIGHT_TEMPORAL, MIDLINE, annotations], {
                layout: [{ name: 'temporal', primary: true }, 'midline', { name: 'temporal', secondary: true }],
            })
            expect(listMontageGroups(tpl, {
                disabledGroups: [{ laterality: 'z', name: 'midline' }],
                sideOrder: 'right',
            })).toEqual([
                { enabled: true, label: 'temporal', laterality: 'd', name: 'temporal' },
                { enabled: false, label: 'midline', laterality: 'z', name: 'midline' },
                { enabled: true, label: 'temporal', laterality: 's', name: 'temporal' },
            ])
        })
    })

    describe('listing', () => {
        it('should not repeat the warnings of the expansion', () => {
            listMontageGroups(template([MIDLINE], { layout: ['midline', 'nothing'] }))
            expect(Log.warn).not.toHaveBeenCalled()
        })
    })

    describe('resolveMontageTemplate', () => {
        const base = template([LEFT_TEMPORAL, RIGHT_TEMPORAL, MIDLINE, annotations], {
            homologous: 'alternate',
            name: 'base',
        })
        const lookup = (name: string) => name === 'base' ? base : undefined

        it('should take the groups the layout names, and those never drawn, from the base', () => {
            const derived = { ...template([]), base: 'base', groups: undefined, layout: ['midline'] }
            const resolved = resolveMontageTemplate(derived, lookup)!
            expect(resolved.groups!.map(g => g.name)).toEqual(['midline', 'annotations'])
            expect(resolved.electrodes).toEqual([])
            expect(resolved.homologous).toBe('alternate')
            expect(resolved.base).toBe('base')
            expect(names(expandMontageTemplate(resolved).channels)).toEqual(['fz-cz', 'annotations'])
        })

        it('should let a derived template set its own homologous mode', () => {
            const derived = { ...template([]), base: 'base', homologous: 'blocks', layout: ['temporal'] }
            const resolved = resolveMontageTemplate(derived as BiosignalMontageGroupedTemplate, lookup)!
            expect(names(expandMontageTemplate(resolved).channels))
                .toEqual(['fp1-f7', 'f7-t7', 'fp2-f8', 'f8-t8', 'annotations'])
        })

        it('should take the electrodes and the reference of the base when the template names none', () => {
            const withElectrodes = { ...base, electrodes: ['fz', 'cz'] }
            const derived = { base: 'base', description: '', label: 'D', layout: ['midline'], name: 'd' }
            const resolved = resolveMontageTemplate(derived as BiosignalMontageGroupedTemplate, n => {
                return n === 'base' ? withElectrodes : undefined
            })!
            expect(resolved.electrodes).toEqual(['fz', 'cz'])
            expect(resolved.reference).toBe(base.reference)
        })

        it('should return a template without a base as it is', () => {
            const own = template([MIDLINE])
            expect(resolveMontageTemplate(own, lookup)).toBe(own)
        })

        it('should refuse a missing base, a base with a base and a template without a layout', () => {
            const derived = (b: string, layout?: string[]) => {
                return { ...template([]), base: b, groups: undefined, layout } as BiosignalMontageGroupedTemplate
            }
            expect(resolveMontageTemplate(derived('missing', ['midline']), lookup)).toBeNull()
            const chained = (name: string) => name === 'base' ? { ...base, base: 'other' } : undefined
            expect(resolveMontageTemplate(derived('base', ['midline']), chained)).toBeNull()
            expect(resolveMontageTemplate(derived('base'), lookup)).toBeNull()
            const flatBase = (name: string) => name === 'base' ? { channels: [], layout: [] } as never : undefined
            expect(resolveMontageTemplate(derived('base', ['midline']), flatBase)).toBeNull()
            expect(Log.error).toHaveBeenCalledTimes(4)
        })

        it('should refuse a template declaring no groups and naming no base', () => {
            const empty = { ...template([]), groups: undefined } as BiosignalMontageGroupedTemplate
            expect(resolveMontageTemplate(empty, lookup)).toBeNull()
        })
    })

    describe('resolveMontageReferences', () => {
        /** A channel deriving `active` against `reference`. */
        const derivation = (active: string, reference: BiosignalMontageReference) => ({
            active,
            label: active,
            laterality: '',
            modality: 'eeg',
            name: `${active}-ref`,
            reference,
            unit: 'uV',
        }) as unknown as BiosignalChannelTemplate
        const flat = (
            channels: BiosignalChannelTemplate[],
            extra: Partial<BiosignalMontageTemplate> = {},
        ): BiosignalMontageTemplate => ({
            channels,
            description: '',
            electrodes: [],
            label: 'Test',
            layout: [channels.length],
            name: 'test',
            reference: null,
            ...extra,
        })
        const referenceOf = (template: BiosignalMontageTemplate, name: string) => {
            return (template.channels.find(c => c.name === name) as unknown as { reference: unknown }).reference
        }
        const AVERAGE = { type: 'average' } as const

        it('should return a template with no reference to resolve as it is', () => {
            const own = flat([derivation('fp1', ['f7'])])
            expect(resolveMontageReferences(own)).toBe(own)
        })

        it('should reference average channels to the actives of the averaged channels by default', () => {
            const resolved = resolveMontageReferences(flat([
                derivation('fp1', AVERAGE), derivation('fp2', AVERAGE), derivation('cz', AVERAGE),
            ]))
            expect(referenceOf(resolved, 'fp1-ref')).toEqual(['fp1', 'fp2', 'cz'])
            expect((resolved.channels[0] as unknown as { averaged: boolean }).averaged).toBe(true)
            expect(resolved.electrodes).toEqual(['fp1', 'fp2', 'cz'])
        })

        it('should use the listed average electrodes and weights', () => {
            const resolved = resolveMontageReferences(flat([derivation('f9', AVERAGE)], {
                averageReference: { electrodes: ['fp1', 'fp2', 'cz'], weights: { cz: 2, fp2: -1 } },
            }))
            expect(referenceOf(resolved, 'f9-ref')).toEqual(['fp1', 'fp2', ['cz', 2]])
            expect(Log.warn).toHaveBeenCalledTimes(1)
            expect(resolved.electrodes).toEqual(['fp1', 'fp2', 'cz'])
        })

        it('should leave out the excluded electrodes and the active one where asked', () => {
            const resolved = resolveMontageReferences(flat([
                derivation('fp1', { exclude: ['fp2'], type: 'average' }),
                derivation('fp2', { excludeActive: true, type: 'average' }),
                derivation('cz', AVERAGE),
            ]))
            expect(referenceOf(resolved, 'fp1-ref')).toEqual(['fp1', 'cz'])
            expect(referenceOf(resolved, 'fp2-ref')).toEqual(['fp1', 'cz'])
            expect(referenceOf(resolved, 'cz-ref')).toEqual(['fp1', 'fp2', 'cz'])
        })

        it('should leave the electrodes excluded at run time out of every average but not of a local one', () => {
            const resolved = resolveMontageReferences(flat([
                derivation('fp1', AVERAGE),
                derivation('fp2', AVERAGE),
                derivation('cz', { electrodes: ['fp1', ['fp2', 0.5]], type: 'local' }),
            ]), { excludeFromAverage: ['fp2'] })
            expect(referenceOf(resolved, 'fp1-ref')).toEqual(['fp1'])
            expect(referenceOf(resolved, 'cz-ref')).toEqual(['fp1', ['fp2', 0.5]])
        })

        it('should add the electrodes of a local reference to the template', () => {
            const resolved = resolveMontageReferences(flat([
                derivation('c3', { electrodes: ['f3', 'p3', ['t7', 2]], type: 'local' }),
            ], { electrodes: ['c3'] }))
            expect(resolved.electrodes).toEqual(['c3', 'f3', 'p3', 't7'])
        })

        it('should show a channel left with no reference electrode without signal', () => {
            const resolved = resolveMontageReferences(flat([
                derivation('fp1', { excludeActive: true, type: 'average' }),
                derivation('cz', { electrodes: [], type: 'local' }),
            ]))
            expect(resolved.channels.map(c => (c as unknown as { active: string }).active)).toEqual(['', ''])
            expect(Log.warn).toHaveBeenCalledTimes(1)
        })

        it('should list the average electrodes, or none without an average reference', () => {
            expect(listAverageElectrodes(flat([derivation('fp1', AVERAGE), derivation('o1', ['fp1'])])))
                .toEqual(['fp1'])
            expect(listAverageElectrodes(flat([derivation('o1', ['fp1'])]))).toEqual([])
        })
    })

    describe('validateMontageTemplate', () => {
        const valid = () => ({
            groups: [{
                channels: [
                    {
                        active: 'fp1', label: 'Fp1-AVG', modality: 'eeg', name: 'fp1-avg', reference: { type: 'average' },
                    },
                    { active: 'fp2', label: 'Fp2-F8', modality: 'eeg', name: 'fp2-f8', reference: [['f8', 2]] },
                ],
                laterality: 's',
                name: 'chain',
            }],
            label: 'Mine',
            name: 'user:1',
        })

        it('should rebuild a valid template from its known fields and derive its electrodes', () => {
            const { problems, template: out } = validateMontageTemplate({ ...valid(), extra: 'dropped' })
            expect(problems).toEqual([])
            expect(out).not.toHaveProperty('extra')
            expect(out?.electrodes).toEqual(['fp1', 'fp2', 'f8'])
            expect(out?.groups?.[0].channels[0]).toEqual({
                active: 'fp1', label: 'Fp1-AVG', laterality: '', modality: 'eeg', name: 'fp1-avg',
                reference: { type: 'average' }, unit: '',
            })
            expect(out?.reference).toBeNull()
        })

        it('should refuse what is not a template, or has no name or nothing to show', () => {
            expect(validateMontageTemplate('montage').template).toBeNull()
            expect(validateMontageTemplate({ ...valid(), name: '' }).template).toBeNull()
            expect(validateMontageTemplate({ ...valid(), groups: [] }).template).toBeNull()
            expect(validateMontageTemplate({ base: 'lon', name: 'user:2' }).template).toBeNull()
        })

        it('should drop invalid channels, groups, references and layout entries and say so', () => {
            const input = valid()
            input.groups[0].channels.push(
                { active: '', label: 'x', modality: 'eeg', name: 'no-active', reference: [] } as never,
                { active: 'o1', label: 'O1', modality: 'eeg', name: 'o1', reference: ['f7', ['f8', -1], 3] } as never,
            )
            const { problems, template: out } = validateMontageTemplate({
                ...input,
                groups: [...input.groups, { channels: [], name: 'empty' }, { name: '__proto__' }],
                layout: ['chain', { name: 'chain', laterality: 'z' }],
            })
            expect(out?.groups?.map(g => g.name)).toEqual(['chain'])
            expect(names(out!.groups![0].channels)).toEqual(['fp1-avg', 'fp2-f8', 'o1'])
            expect((out!.groups![0].channels[2] as unknown as { reference: unknown }).reference).toEqual(['f7'])
            expect(out?.layout).toEqual(['chain'])
            expect(problems).toHaveLength(5)
        })

        it('should keep a template with a base and a layout', () => {
            const { template: out } = validateMontageTemplate({ base: 'lon', layout: ['temporal'], name: 'user:3' })
            expect(out).toMatchObject({ base: 'lon', layout: ['temporal'], name: 'user:3' })
            expect(out?.groups).toBeUndefined()
        })

        it('should report the electrodes the setup lacks and keep them', () => {
            const { problems, template: out } = validateMontageTemplate(valid(), ['fp1', 'fp2'])
            expect(problems).toEqual(['Electrodes f8 are not part of the setup.'])
            expect(out?.electrodes).toContain('f8')
        })

        it('should keep valid average weights and drop the rest', () => {
            const { problems, template: out } = validateMontageTemplate({
                ...valid(),
                averageReference: { electrodes: ['fp1', 'fp2'], weights: { fp1: 2, fp2: 0 } },
            })
            expect(out?.averageReference).toEqual({ electrodes: ['fp1', 'fp2'], weights: { fp1: 2 } })
            expect(problems).toHaveLength(1)
        })
    })
})
