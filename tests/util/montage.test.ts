import { Log } from 'scoped-event-log'
import {
    expandMontageTemplate,
    isGroupedTemplate,
    listMontageGroups,
    resolveMontageTemplate,
} from '../../src/util/montage'
import type {
    BiosignalChannelTemplate,
    BiosignalLaterality,
    BiosignalMontageGroupedTemplate,
    BiosignalMontageGroupTemplate,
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
})
