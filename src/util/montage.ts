/**
 * Grouped montage templates: resolving a template against its base and expanding it into the flat channel list and
 * numeric layout a montage is set up with.
 *
 * A grouped template names its groups of channel derivations, and a left and a right group sharing a name are a
 * homologous pair. Expansion places the groups by the template's layout in the side order the reader has chosen, pairs
 * the channels of each pair as contralateral channels and leaves out the groups that have been hidden, so everything
 * downstream of a montage's template sees a flat template.
 * @package    epicurrents/core
 * @copyright  2026 Sampsa Lohi
 * @license    Apache-2.0
 */

import type {
    BiosignalChannelTemplate,
    BiosignalLaterality,
    BiosignalMontageGroup,
    BiosignalMontageGroupedTemplate,
    BiosignalMontageGroupTemplate,
    BiosignalMontageLayoutEntry,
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
        electrodes: template.electrodes ?? base.electrodes,
        groups: base.groups.filter(group => selected.has(group.name) || isMetaGroup(group)),
        homologous: template.homologous || base.homologous,
        reference: template.reference ?? base.reference,
    }
}
