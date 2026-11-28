/**
 * Grouped montage templates: resolving a template against its base and expanding it into the flat channel list and
 * numeric layout a montage is set up with.
 *
 * A grouped template names its groups of channel derivations, and a left and a right group sharing a name are a
 * homologous pair. Expansion places the groups by the template's layout in the side order the reader has chosen, pairs
 * the channels of each pair as contralateral channels and leaves out the groups that have been hidden, so everything
 * downstream of a montage's template sees a flat template.
 *
 * References written by intent, the common average or a local average, are resolved into the electrode lists the
 * montage maps to signals, and a template from an untrusted source, such as a montage a user has saved, is checked
 * and rebuilt from its known fields before it is used.
 * @package    epicurrents/core
 * @copyright  2026 Sampsa Lohi
 * @license    Apache-2.0
 */

import type {
    BiosignalChannelTemplate,
    BiosignalLaterality,
    BiosignalMontageAverageReference,
    BiosignalMontageGroup,
    BiosignalMontageGroupedTemplate,
    BiosignalMontageGroupTemplate,
    BiosignalMontageLayoutEntry,
    BiosignalMontageReference,
    BiosignalMontageSideOrder,
    BiosignalMontageTemplate,
} from '#types/biosignal'
import { Log } from 'scoped-event-log'

const SCOPE = 'util/montage'

/** A hidden group of a montage: one side of a pair, or a group with no pair. */
type GroupRef = { laterality: BiosignalLaterality, name: string }
/** Options for expanding a grouped template. */
type ExpandOptions = {
    /** Groups to leave out of the montage. */
    disabledGroups?: GroupRef[]
    /** The side whose groups come first (default `left`). */
    sideOrder?: BiosignalMontageSideOrder
}
/** A group of the expanded montage's layout: the template groups shown in it, interleaved or not. */
type DisplayGroup = { interleave: boolean, members: BiosignalMontageGroupTemplate[] }
/** The groups sharing a name: the two sides of a pair, or a single group with no side or on the midline. */
type NamedGroups = {
    d?: BiosignalMontageGroupTemplate
    other?: BiosignalMontageGroupTemplate
    s?: BiosignalMontageGroupTemplate
}
/** The derivation fields a crossing chain is reversed by; a montage template's channels carry electrode names. */
type DerivationTemplate = BiosignalChannelTemplate & {
    active?: unknown
    contralateralChannel?: string
    reference?: unknown
}

/** An electrode of a reference list, by name or with a weight. */
type ReferenceElectrode = string | [string, number]
/** Options for resolving a template's references. */
type ResolveReferenceOptions = {
    /** Electrodes to leave out of the common average, on top of what the channels of the template exclude. */
    excludeFromAverage?: string[]
}
/** The outcome of checking a template from an untrusted source. */
type ValidatedTemplate = {
    /** What was wrong with the template, one message each; a template with problems may still be usable. */
    problems: string[]
    /** The template rebuilt from its known and valid fields, or null if nothing usable is left of it. */
    template: BiosignalMontageGroupedTemplate | null
}

/** Names that would reach an object's prototype if used as keys. */
const UNSAFE_KEYS = ['__proto__', 'constructor', 'prototype']
const LATERALITIES = ['d', 's', 'z', ''] as BiosignalLaterality[]

const electrodeName = (electrode: ReferenceElectrode) => Array.isArray(electrode) ? electrode[0] : electrode

const isElectrodeName = (value: unknown): value is string => {
    return typeof value === 'string' && value.length > 0 && !UNSAFE_KEYS.some(key => value.includes(key))
}

const isPlainObject = (value: unknown): value is Record<string, unknown> => {
    return !!value && typeof value === 'object' && !Array.isArray(value)
}

/** Is the value an electrode of a reference list: a name, or a name with a positive, finite weight. */
const isReferenceElectrode = (value: unknown): value is ReferenceElectrode => {
    if (isElectrodeName(value)) {
        return true
    }
    return Array.isArray(value) && value.length === 2 && isElectrodeName(value[0])
           && typeof value[1] === 'number' && Number.isFinite(value[1]) && value[1] > 0
}

type AverageReference = { exclude?: string[], excludeActive?: boolean, type: 'average' }

const isAverageReference = (value: unknown): value is AverageReference => {
    return isPlainObject(value) && value.type === 'average'
}

const isLocalReference = (value: unknown): value is { electrodes: ReferenceElectrode[], type: 'local' } => {
    return isPlainObject(value) && value.type === 'local'
}

const groupKey = (laterality: BiosignalLaterality, name: string) => `${laterality}\u0000${name}`

/** Does the group hold only channels that are never drawn, such as the annotation channel. */
const isMetaGroup = (group: BiosignalMontageGroupTemplate) => {
    return group.channels.length > 0 && group.channels.every(chan => chan.modality === 'meta')
}

/**
 * Index a template's groups by name, dropping the ones that break the naming rules: a name is shared only by the left
 * and the right group of a pair, and a crossing group lies on the midline.
 */
const indexGroups = (template: BiosignalMontageGroupedTemplate, warn: (message: string, scope: string) => void) => {
    const byName = new Map<string, NamedGroups>()
    const declared = [] as BiosignalMontageGroupTemplate[]
    for (const group of template.groups || []) {
        if (!group || typeof group.name !== 'string' || !group.name || !Array.isArray(group.channels)) {
            warn(`Montage '${template.name}' has a group without a name or channels; it was ignored.`, SCOPE)
            continue
        }
        if (group.crossing && group.laterality !== 'z') {
            warn(
                `Group '${group.name}' of montage '${template.name}' crosses the midline but is not on it; ` +
                `it is shown as written.`,
            SCOPE)
        }
        const named = byName.get(group.name) || {}
        const side = group.laterality === 's' || group.laterality === 'd' ? group.laterality : 'other'
        const taken = side === 'other' ? (named.s || named.d || named.other) : (named[side] || named.other)
        if (taken) {
            warn(
                `Montage '${template.name}' has more than one group named '${group.name}' on the same side, or one ` +
                `without a side; only the first was kept.`,
            SCOPE)
            continue
        }
        named[side] = group
        byName.set(group.name, named)
        declared.push(group)
    }
    for (const [name, named] of byName) {
        if (named.s && named.d && named.s.channels.length !== named.d.channels.length) {
            warn(
                `The two sides of group '${name}' in montage '${template.name}' have a different number of ` +
                `channels, so they are not paired.`,
            SCOPE)
        }
    }
    return { byName, declared }
}

/** Is the pair's channel count equal on both sides, which pairing and interleaving require. */
const isMatchedPair = (named: NamedGroups) => {
    return !!named.s && !!named.d && named.s.channels.length === named.d.channels.length
}

/**
 * Place the groups of a resolved template in display order. A template with a base shows only what its layout places;
 * one without appends the groups its layout leaves out.
 */
const placeGroups = (
    template: BiosignalMontageGroupedTemplate,
    sideOrder: BiosignalMontageSideOrder,
    quiet = false,
) => {
    // A listing of the groups places them as the expansion did, which has already said what was wrong.
    const warn = (message: string, scope: string) => {
        if (quiet) {
            Log.debug(message, scope)
        } else {
            Log.warn(message, scope)
        }
    }
    const { byName, declared } = indexGroups(template, warn)
    const first = sideOrder === 'right' ? 'd' : 's'
    const second = first === 's' ? 'd' : 's'
    const alternate = template.homologous === 'alternate'
    const placed = new Set<BiosignalMontageGroupTemplate>()
    const display = [] as DisplayGroup[]
    const place = (members: BiosignalMontageGroupTemplate[], interleave = false) => {
        const fresh = members.filter(group => {
            if (placed.has(group)) {
                warn(`Group '${group.name}' of montage '${template.name}' is placed more than once.`, SCOPE)
                return false
            }
            return true
        })
        if (!fresh.length) {
            return
        }
        for (const group of fresh) {
            placed.add(group)
        }
        display.push({ interleave: interleave && fresh.length === 2, members: fresh })
    }
    const placeEntry = (entry: BiosignalMontageLayoutEntry) => {
        const name = typeof entry === 'string' ? entry : entry?.name
        const named = typeof name === 'string' ? byName.get(name) : undefined
        if (!named) {
            // A layout selecting from a base may name a group the base lacks, which is not an error; in a template
            // declaring its own groups, a name matching none is a mistake.
            const message = `Layout of montage '${template.name}' names no group '${String(name)}'.`
            if (template.base) {
                Log.debug(message, SCOPE)
            } else {
                warn(message, SCOPE)
            }
            return
        }
        const selectors = typeof entry === 'string' ? []
                        : [entry.laterality, entry.primary, entry.secondary].filter(s => s !== undefined)
        if (selectors.length > 1 || (entry as { laterality?: string }).laterality === 'z') {
            warn(
                `A layout entry of montage '${template.name}' for '${name}' sets more than one of laterality, ` +
                `primary and secondary, or a laterality other than 's' or 'd'; it was ignored.`,
            SCOPE)
            return
        }
        if (named.other) {
            if (selectors.length) {
                warn(
                    `Group '${name}' of montage '${template.name}' has no side to select; the entry was ignored.`,
                SCOPE)
                return
            }
            if (!isMetaGroup(named.other)) {
                place([named.other])
            }
            return
        }
        const side = typeof entry === 'string' ? null
                   : entry.laterality ? entry.laterality
                   : entry.primary ? first
                   : entry.secondary ? second
                   : null
        if (side) {
            const group = named[side]
            if (group && !isMetaGroup(group)) {
                place([group])
            }
            return
        }
        const sides = [named[first], named[second]].filter(g => g && !isMetaGroup(g)) as BiosignalMontageGroupTemplate[]
        if (alternate && sides.length === 2 && isMatchedPair(named)) {
            place(sides, true)
        } else {
            for (const group of sides) {
                place([group])
            }
        }
    }
    if (Array.isArray(template.layout)) {
        for (const entry of template.layout) {
            placeEntry(entry)
        }
    } else {
        for (const group of declared) {
            if (!placed.has(group)) {
                placeEntry(group.name)
            }
        }
    }
    if (!template.base) {
        for (const group of declared) {
            if (!placed.has(group) && !isMetaGroup(group)) {
                warn(
                    `Layout of montage '${template.name}' leaves out group '${group.name}'; it was appended.`,
                SCOPE)
                place([group])
            }
        }
    }
    const meta = declared.filter(group => isMetaGroup(group))
    return { byName, display, meta }
}

/**
 * The channels of a crossing chain shown from right to left: in reverse order, each with its active and reference
 * electrode swapped. Null if a derivation is not of the `A-B` form the reversal needs.
 */
const reverseChain = (template: BiosignalMontageGroupedTemplate, group: BiosignalMontageGroupTemplate) => {
    const reversed = [] as BiosignalChannelTemplate[]
    for (const chan of group.channels as DerivationTemplate[]) {
        const reference = chan.reference
        const nameParts = typeof chan.name === 'string' ? chan.name.split('-') : []
        const labelParts = typeof chan.label === 'string' ? chan.label.split('-') : []
        if (
            typeof chan.active !== 'string' || !Array.isArray(reference) || reference.length !== 1 ||
            typeof reference[0] !== 'string' || nameParts.length !== 2 || labelParts.length !== 2
        ) {
            Log.warn(
                `Channel '${chan.name}' of crossing group '${group.name}' in montage '${template.name}' is not a ` +
                `derivation of the form A-B; the group is shown as written.`,
            SCOPE)
            return null
        }
        reversed.unshift({
            ...chan,
            active: reference[0],
            label: `${labelParts[1]}-${labelParts[0]}`,
            name: `${nameParts[1]}-${nameParts[0]}`,
            reference: [chan.active],
        } as BiosignalChannelTemplate)
    }
    return reversed
}

/**
 * Is the given montage template a grouped template, either declaring its groups or naming a base.
 * @param template - The template to check.
 */
export const isGroupedTemplate = (
    template: BiosignalMontageTemplate | BiosignalMontageGroupedTemplate | null | undefined
): template is BiosignalMontageGroupedTemplate => {
    if (!template || typeof template !== 'object') {
        return false
    }
    const grouped = template as BiosignalMontageGroupedTemplate
    return !Array.isArray((template as BiosignalMontageTemplate).channels)
           && (Array.isArray(grouped.groups) || typeof grouped.base === 'string')
}

/**
 * List the groups a resolved grouped template shows, in display order, each marked shown or hidden. Groups that are
 * never drawn are not listed.
 * @param template - Grouped template, resolved against its base.
 * @param options - The side order and the hidden groups, as given to {@link expandMontageTemplate}.
 */
export const listMontageGroups = (
    template: BiosignalMontageGroupedTemplate,
    options: ExpandOptions = {},
): BiosignalMontageGroup[] => {
    const hidden = new Set((options.disabledGroups || []).map(g => groupKey(g.laterality, g.name)))
    const { display } = placeGroups(template, options.sideOrder || 'left', true)
    return display.flatMap(shown => shown.members.map(group => ({
        enabled: !hidden.has(groupKey(group.laterality, group.name)),
        label: group.label || group.name,
        laterality: group.laterality,
        name: group.name,
    })))
}

/**
 * Expand a resolved grouped template into the flat template a montage is set up with: the channels of the shown
 * groups in display order, a layout of one group per shown group, group heights where a group sets one, and each
 * channel of a pair named as the contralateral channel of its counterpart while both are shown. Groups never drawn
 * come last and take no layout group.
 * @param template - Grouped template, resolved against its base (see {@link resolveMontageTemplate}).
 * @param options - The side order and the groups to leave out.
 * @returns The flat template.
 */
export const expandMontageTemplate = (
    template: BiosignalMontageGroupedTemplate,
    options: ExpandOptions = {},
): BiosignalMontageTemplate => {
    const sideOrder = options.sideOrder || 'left'
    const hidden = new Set((options.disabledGroups || []).map(g => groupKey(g.laterality, g.name)))
    const isShown = (group?: BiosignalMontageGroupTemplate) => {
        return !!group && !hidden.has(groupKey(group.laterality, group.name))
    }
    const { byName, display, meta } = placeGroups(template, sideOrder)
    const channelsOf = (group: BiosignalMontageGroupTemplate) => {
        const reversed = sideOrder === 'right' && group.crossing && group.laterality === 'z'
                       ? reverseChain(template, group)
                       : null
        const channels = (reversed || group.channels).map(chan => ({ ...chan }) as DerivationTemplate)
        const named = byName.get(group.name)
        if (named && isMatchedPair(named) && (group.laterality === 's' || group.laterality === 'd')) {
            const partner = group.laterality === 's' ? named.d! : named.s!
            if (isShown(partner)) {
                channels.forEach((chan, i) => {
                    chan.contralateralChannel ??= partner.channels[i].name
                })
            }
        }
        return channels as BiosignalChannelTemplate[]
    }
    const channels = [] as BiosignalChannelTemplate[]
    const layout = [] as number[]
    const heights = [] as number[]
    for (const shown of display) {
        const members = shown.members.filter(group => isShown(group))
        if (!members.length) {
            continue
        }
        let groupChannels: BiosignalChannelTemplate[]
        if (shown.interleave && members.length === 2) {
            const [a, b] = members.map(group => channelsOf(group))
            groupChannels = a.flatMap((chan, i) => [chan, b[i]])
        } else {
            groupChannels = members.flatMap(group => channelsOf(group))
        }
        if (!groupChannels.length) {
            continue
        }
        channels.push(...groupChannels)
        layout.push(groupChannels.length)
        heights.push(typeof members[0].height === 'number' ? members[0].height : 1)
    }
    for (const group of meta) {
        channels.push(...group.channels.map(chan => ({ ...chan })))
    }
    const { base: _base, groups: _groups, homologous: _homologous, layout: _layout, ...rest } = template
    const flat = { ...rest, channels, layout } as BiosignalMontageTemplate
    if (heights.some(height => height !== 1)) {
        flat.groupHeights = heights
    }
    return flat
}

/**
 * Resolve a grouped template that names a base: its groups are copied from the base template, those its layout
 * names and those never drawn, and its homologous mode is the base's unless it sets its own. The base name is kept,
 * which makes the layout the montage's selection when it is expanded. A template without a base is returned as it is.
 * @param template - The grouped template.
 * @param getTemplate - Returns the template of the same setup with the given name, if there is one.
 * @returns The resolved template, or null if it cannot be resolved.
 */
export const resolveMontageTemplate = (
    template: BiosignalMontageGroupedTemplate,
    getTemplate: (name: string) => BiosignalMontageTemplate | BiosignalMontageGroupedTemplate | null | undefined,
): BiosignalMontageGroupedTemplate | null => {
    if (typeof template.base !== 'string') {
        if (!Array.isArray(template.groups)) {
            Log.error(`Montage '${template.name}' declares no groups and names no base.`, SCOPE)
            return null
        }
        return template
    }
    const base = getTemplate(template.base)
    if (!base || !isGroupedTemplate(base) || !Array.isArray(base.groups)) {
        Log.error(
            `Base '${template.base}' of montage '${template.name}' is not a grouped template of its setup.`,
        SCOPE)
        return null
    }
    if (typeof base.base === 'string') {
        Log.error(
            `Base '${template.base}' of montage '${template.name}' names a base of its own, which is not supported.`,
        SCOPE)
        return null
    }
    if (!Array.isArray(template.layout)) {
        Log.error(`Montage '${template.name}' names a base but has no layout to select its groups with.`, SCOPE)
        return null
    }
    const selected = new Set(template.layout.map(entry => (typeof entry === 'string' ? entry : entry?.name)))
    return {
        ...template,
        // The electrodes and the reference are the base's unless the template names its own, since its channels are.
        averageReference: template.averageReference ?? base.averageReference,
        electrodes: template.electrodes ?? base.electrodes,
        groups: base.groups.filter(group => selected.has(group.name) || isMetaGroup(group)),
        homologous: template.homologous || base.homologous,
        reference: template.reference ?? base.reference,
    }
}

/**
 * List the electrodes of a flat template's common average, before any is left out at run time; empty if no channel of
 * the template is referenced to the average.
 * @param template - Flat template, such as the expansion of a grouped one.
 */
export const listAverageElectrodes = (template: BiosignalMontageTemplate) => {
    const channels = (Array.isArray(template.channels) ? template.channels : []) as DerivationTemplate[]
    if (!channels.some(chan => isAverageReference(chan.reference))) {
        return []
    }
    return averageElectrodes(template.averageReference, channels)
}

/**
 * Resolve the references a flat template writes by intent into the electrode lists its montage maps to signals. An
 * `average` reference becomes the template's common average without the electrodes it excludes, and a `local` one its
 * own electrodes. Channels referenced otherwise are kept as they are, and the template is returned as it is if none
 * needs resolving. A channel left with no reference electrode, such as an average that excludes every electrode, is
 * written so that the montage shows it as a channel with no signal.
 * @param template - Flat template, such as the expansion of a grouped one.
 * @param options - Electrodes to leave out of the common average.
 * @returns The template with every reference as an electrode list.
 */
export const resolveMontageReferences = (
    template: BiosignalMontageTemplate,
    options: ResolveReferenceOptions = {},
): BiosignalMontageTemplate => {
    const channels = (Array.isArray(template.channels) ? template.channels : []) as DerivationTemplate[]
    if (!channels.some(chan => isAverageReference(chan.reference) || isLocalReference(chan.reference))) {
        return template
    }
    const average = averageElectrodes(template.averageReference, channels)
    const weightOf = averageWeights(template, average)
    const fromAverage = new Set((options.excludeFromAverage || []).filter(isElectrodeName))
    const electrodes = new Set(Array.isArray(template.electrodes) ? template.electrodes : [])
    const unresolved = [] as string[]
    const resolved = channels.map(chan => {
        let reference: ReferenceElectrode[]
        let averaged = chan.averaged
        if (isAverageReference(chan.reference)) {
            const excluded = new Set([
                ...fromAverage,
                ...(Array.isArray(chan.reference.exclude) ? chan.reference.exclude : []),
            ])
            if (chan.reference.excludeActive && typeof chan.active === 'string') {
                excluded.add(chan.active)
            }
            reference = average.filter(electrode => !excluded.has(electrode)).map(electrode => {
                const weight = weightOf(electrode)
                return weight === 1 ? electrode : [electrode, weight] as [string, number]
            })
            averaged = true
        } else if (isLocalReference(chan.reference)) {
            reference = (Array.isArray(chan.reference.electrodes) ? chan.reference.electrodes : [])
                        .filter(isReferenceElectrode)
            for (const electrode of reference) {
                electrodes.add(electrodeName(electrode))
            }
        } else {
            return chan
        }
        if (!reference.length) {
            unresolved.push(chan.name)
            // No electrode of the montage is named an empty string, so the channel is mapped as one without signal.
            return { ...chan, active: '', reference: [] }
        }
        return { ...chan, averaged, reference }
    })
    if (unresolved.length) {
        Log.warn(
            `Montage '${template.name}' leaves channels ${unresolved.join(', ')} with no reference electrode; they ` +
            `are shown without signal.`,
        SCOPE)
    }
    for (const electrode of average) {
        electrodes.add(electrode)
    }
    return { ...template, channels: resolved as BiosignalChannelTemplate[], electrodes: [...electrodes] }
}

/**
 * The electrodes of a template's common average: the ones it lists, or the active electrodes of the channels
 * referenced to the average, in channel order.
 */
const averageElectrodes = (average: BiosignalMontageAverageReference | undefined, channels: DerivationTemplate[]) => {
    const names = Array.isArray(average?.electrodes)
                ? average.electrodes
                : channels.filter(chan => isAverageReference(chan.reference)).map(chan => chan.active)
    return [...new Set(names.filter(isElectrodeName))]
}

/** The weight of each electrode of a template's common average; an unlisted or invalid weight is 1. */
const averageWeights = (template: BiosignalMontageTemplate, average: string[]) => {
    const weights = isPlainObject(template.averageReference?.weights) ? template.averageReference.weights : {}
    const invalid = average.filter(electrode => {
        const weight = Object.hasOwn(weights, electrode) ? weights[electrode] : 1
        return typeof weight !== 'number' || !Number.isFinite(weight) || weight <= 0
    })
    if (invalid.length) {
        Log.warn(
            `Montage '${template.name}' gives electrodes ${invalid.join(', ')} of its average a weight that is not a ` +
            `positive number; they weigh 1.`,
        SCOPE)
    }
    return (electrode: string) => {
        return Object.hasOwn(weights, electrode) && !invalid.includes(electrode) ? weights[electrode] : 1
    }
}

/**
 * Check a grouped template from an untrusted source, such as a montage a user has saved, and rebuild it from the
 * fields a grouped template has. Invalid parts are dropped where the rest stays usable: a channel without a name or an
 * active electrode, a group without a name or channels, a reference electrode that is not a name with an optional
 * positive weight. Electrodes the setup lacks are reported but kept, since a recording may carry only part of its
 * setup and the montage then shows those channels without signal.
 * @param input - The template as read from its source.
 * @param knownElectrodes - Names of the electrodes of the setup the template is for, if they are to be checked.
 * @returns The rebuilt template and what was wrong with the input.
 */
export const validateMontageTemplate = (input: unknown, knownElectrodes?: string[]): ValidatedTemplate => {
    const problems = [] as string[]
    if (!isPlainObject(input)) {
        return { problems: ['The montage is not an object.'], template: null }
    }
    if (!isElectrodeName(input.name)) {
        return { problems: ['The montage has no valid name.'], template: null }
    }
    const name = input.name
    const base = isElectrodeName(input.base) ? input.base : undefined
    const groups = Array.isArray(input.groups)
                 ? input.groups.map((group, i) => validateGroup(group, i, problems)).filter(group => group !== null)
                 : undefined
    if (!base && !groups?.length) {
        problems.push('The montage has no usable groups and names no base.')
        return { problems, template: null }
    }
    const layout = Array.isArray(input.layout)
                 ? input.layout.filter((entry, i) => {
                       const valid = isLayoutEntry(entry)
                       if (!valid) {
                           problems.push(`Layout entry ${i + 1} is not valid and was dropped.`)
                       }
                       return valid
                   }) as BiosignalMontageLayoutEntry[]
                 : undefined
    if (base && !layout) {
        problems.push('The montage names a base but has no layout to select its groups with.')
        return { problems, template: null }
    }
    if (input.homologous !== undefined && input.homologous !== 'alternate' && input.homologous !== 'blocks') {
        problems.push(`Homologous mode '${String(input.homologous)}' is not known; the default is used.`)
    }
    const used = new Set<string>()
    for (const group of groups || []) {
        for (const chan of group.channels as DerivationTemplate[]) {
            for (const electrode of channelElectrodes(chan)) {
                used.add(electrode)
            }
        }
    }
    const averageReference = validateAverageReference(input.averageReference, problems)
    for (const electrode of averageReference?.electrodes || []) {
        used.add(electrode)
    }
    const listed = Array.isArray(input.electrodes) ? input.electrodes.filter(isElectrodeName) : []
    const electrodes = groups ? [...new Set([...listed, ...used])] : listed.length ? listed : undefined
    if (knownElectrodes) {
        const unknown = [...used].filter(electrode => !knownElectrodes.includes(electrode))
        if (unknown.length) {
            problems.push(`Electrodes ${unknown.join(', ')} are not part of the setup.`)
        }
    }
    const template = {
        description: typeof input.description === 'string' ? input.description
                     : Array.isArray(input.description) ? input.description.filter(line => typeof line === 'string')
                     : '',
        label: typeof input.label === 'string' && input.label ? input.label : name,
        name,
        reference: validateReferenceSignal(input.reference),
    } as BiosignalMontageGroupedTemplate
    if (averageReference) {
        template.averageReference = averageReference
    }
    if (base) {
        template.base = base
    }
    if (electrodes) {
        template.electrodes = electrodes
    }
    if (groups) {
        template.groups = groups
    }
    if (input.homologous === 'alternate' || input.homologous === 'blocks') {
        template.homologous = input.homologous
    }
    if (layout) {
        template.layout = layout
    }
    return { problems, template }
}

/** Names of the electrodes a template channel derives its signal from. */
const channelElectrodes = (chan: DerivationTemplate) => {
    const names = [] as string[]
    const active = Array.isArray(chan.active) ? chan.active : [chan.active]
    const reference = isLocalReference(chan.reference) ? chan.reference.electrodes
                    : Array.isArray(chan.reference) ? chan.reference
                    : []
    for (const electrode of [...active, ...reference]) {
        if (isReferenceElectrode(electrode)) {
            names.push(electrodeName(electrode))
        }
    }
    return names
}

const isLayoutEntry = (entry: unknown): entry is BiosignalMontageLayoutEntry => {
    if (isElectrodeName(entry)) {
        return true
    }
    if (!isPlainObject(entry) || !isElectrodeName(entry.name)) {
        return false
    }
    return (entry.laterality === undefined || entry.laterality === 's' || entry.laterality === 'd')
           && (entry.primary === undefined || entry.primary === true)
           && (entry.secondary === undefined || entry.secondary === true)
}

const validateAverageReference = (value: unknown, problems: string[]) => {
    if (value === undefined) {
        return undefined
    }
    if (!isPlainObject(value)) {
        problems.push('The average reference is not an object; the default average is used.')
        return undefined
    }
    const average = {} as BiosignalMontageAverageReference
    if (Array.isArray(value.electrodes)) {
        average.electrodes = value.electrodes.filter(isElectrodeName)
    }
    if (isPlainObject(value.weights)) {
        const weights = {} as Record<string, number>
        for (const [electrode, weight] of Object.entries(value.weights)) {
            if (isElectrodeName(electrode) && typeof weight === 'number' && Number.isFinite(weight) && weight > 0) {
                weights[electrode] = weight
            } else {
                problems.push(`The weight of electrode '${electrode}' in the average is not a positive number.`)
            }
        }
        average.weights = weights
    }
    return average
}

const validateChannel = (chan: unknown, where: string, problems: string[]) => {
    if (!isPlainObject(chan) || !isElectrodeName(chan.name)) {
        problems.push(`A channel of ${where} has no valid name and was dropped.`)
        return null
    }
    const active = isElectrodeName(chan.active) ? chan.active
                 : Array.isArray(chan.active) && chan.active.length && chan.active.every(isReferenceElectrode)
                 ? chan.active
                 : null
    if (!active) {
        problems.push(`Channel '${chan.name}' of ${where} has no valid active electrode and was dropped.`)
        return null
    }
    if (typeof chan.modality !== 'string' || !chan.modality) {
        problems.push(`Channel '${chan.name}' of ${where} has no modality and was dropped.`)
        return null
    }
    const valid = {
        active,
        label: typeof chan.label === 'string' && chan.label ? chan.label : chan.name,
        laterality: LATERALITIES.includes(chan.laterality as BiosignalLaterality) ? chan.laterality : '',
        modality: chan.modality,
        name: chan.name,
        reference: validateReference(chan.reference, `channel '${chan.name}' of ${where}`, problems),
        unit: typeof chan.unit === 'string' ? chan.unit : '',
    } as Record<string, unknown>
    if (chan.averaged === true) {
        valid.averaged = true
    }
    if (chan.polarity === -1 || chan.polarity === 0 || chan.polarity === 1) {
        valid.polarity = chan.polarity
    }
    if (typeof chan.scale === 'number' && Number.isFinite(chan.scale)) {
        valid.scale = chan.scale
    }
    for (const field of ['highpassFilter', 'lowpassFilter', 'notchFilter', 'sensitivity'] as const) {
        const value = chan[field]
        if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
            valid[field] = value
        }
    }
    if (
        Array.isArray(chan.displayRange) && chan.displayRange.length === 2
        && chan.displayRange.every(bound => typeof bound === 'number' && Number.isFinite(bound))
    ) {
        valid.displayRange = [chan.displayRange[0], chan.displayRange[1]]
    }
    return valid as BiosignalChannelTemplate
}

const validateGroup = (group: unknown, index: number, problems: string[]) => {
    if (!isPlainObject(group) || !isElectrodeName(group.name) || !Array.isArray(group.channels)) {
        problems.push(`Group ${index + 1} has no valid name or channels and was dropped.`)
        return null
    }
    const where = `group '${group.name}'`
    const channels = group.channels.map(chan => validateChannel(chan, where, problems))
                                   .filter(chan => chan !== null)
    if (!channels.length) {
        problems.push(`Group '${group.name}' has no usable channels and was dropped.`)
        return null
    }
    const valid = {
        channels,
        laterality: LATERALITIES.includes(group.laterality as BiosignalLaterality) ? group.laterality : '',
        name: group.name,
    } as BiosignalMontageGroupTemplate
    if (group.crossing === true) {
        valid.crossing = true
    }
    if (typeof group.height === 'number' && Number.isFinite(group.height) && group.height > 0) {
        valid.height = group.height
    }
    if (typeof group.label === 'string' && group.label) {
        valid.label = group.label
    }
    return valid
}

const validateReference = (value: unknown, where: string, problems: string[]): BiosignalMontageReference => {
    if (value === undefined) {
        return []
    }
    if (Array.isArray(value)) {
        const valid = value.filter(isReferenceElectrode)
        if (valid.length !== value.length) {
            problems.push(`Some reference electrodes of ${where} are not valid and were dropped.`)
        }
        return valid
    }
    if (isAverageReference(value)) {
        const average = { type: 'average' } as AverageReference
        if (Array.isArray(value.exclude)) {
            average.exclude = value.exclude.filter(isElectrodeName)
        }
        if (value.excludeActive === true) {
            average.excludeActive = true
        }
        return average
    }
    if (isLocalReference(value) && Array.isArray(value.electrodes)) {
        const electrodes = value.electrodes.filter(isReferenceElectrode)
        if (electrodes.length !== value.electrodes.length) {
            problems.push(`Some reference electrodes of ${where} are not valid and were dropped.`)
        }
        return { electrodes, type: 'local' }
    }
    problems.push(`The reference of ${where} is not valid; the channel is shown as recorded.`)
    return []
}

const validateReferenceSignal = (value: unknown): BiosignalMontageTemplate['reference'] => {
    if (!isPlainObject(value)) {
        return null
    }
    const signal = {
        common: value.common === true,
        description: typeof value.description === 'string' ? value.description : '',
        label: typeof value.label === 'string' ? value.label : '',
        type: typeof value.type === 'string' ? value.type : '',
    } as NonNullable<BiosignalMontageTemplate['reference']>
    if (typeof value.unit === 'string') {
        signal.unit = value.unit
    }
    return signal
}
