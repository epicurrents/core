/**
 * Generic biosignal setup.
 * @package    epicurrents/core
 * @copyright  2023 Sampsa Lohi
 * @license    Apache-2.0
 */

import type {
    BiosignalChannel,
    BiosignalChannelDerivationTemplate,
    BiosignalChannelTemplate,
    BiosignalReferenceChannelTemplate,
    BiosignalSetup,
    DerivedChannelProperties,
    SetupChannel,
    SetupDerivation,
} from '#types/biosignal'
import type { ConfigBiosignalSetup } from '#types/config'
import { INDEX_NOT_ASSIGNED } from '#util'

export default class GenericBiosignalSetup implements BiosignalSetup {
    protected _channels: SetupChannel[] = []
    protected _derivations: SetupDerivation[] = []
    protected _label: string
    protected _missing: SetupChannel[] = []
    protected _name: string
    protected _unmatched: SetupChannel[] = []

    constructor (name: string, channels?: BiosignalChannel[], config?: ConfigBiosignalSetup) {
        this._name = name
        this._label = config?.label || name
        if (channels && config) {
            this.loadConfig(channels, config)
        }
    }

    // Getters and setters
    get channels () {
        return this._channels
    }
    set channels (channels: SetupChannel[]) {
        this._channels = channels
    }
    get derivations () {
        return this._derivations
    }
    set derivations (channels: SetupDerivation[]) {
        this._derivations = channels
    }
    get label () {
        return this._label
    }
    set label (label: string) {
        this._label = label
    }
    get missingChannels () {
        return this._missing
    }
    set missingChannels (channels: SetupChannel[]) {
        this._missing = channels
    }
    get name () {
        return this._name
    }
    get unmatchedSignals () {
        return this._unmatched
    }
    set unmatchedSignals (signals: SetupChannel[]) {
        this._unmatched = signals
    }

    ///////////////////////////////////////////////////
    //                   METHODS                     //
    ///////////////////////////////////////////////////

    loadConfig (recordSignals: BiosignalChannel[], config: ConfigBiosignalSetup) {
        // Helper method for producing a prototype channel.
        const getChannel = (index: number, config?: Partial<BiosignalChannelTemplate> & { variantOf?: string }) => {
            return {
                averaged: config?.averaged || false,
                displayPolarity: config?.polarity || 0,
                index: index,
                label: config?.label || '??',
                laterality: config?.laterality || '',
                modality: config?.modality || undefined,
                name: config?.name || '',
                samplingRate: config?.samplingRate || 0,
                scale: config?.scale || 0,
                unit: config?.unit || '?',
                variantOf: config?.variantOf,
            } as SetupChannel
        }
        // Helper method for producing a prototype derivation.
        const getDerivation = (
            active: number | DerivedChannelProperties,
            reference: DerivedChannelProperties,
            config?: Partial<BiosignalChannelDerivationTemplate>
        ) => {
            return {
                active,
                reference,
                averaged: config?.averaged || false,
                displayPolarity: config?.polarity || 0,
                label: config?.label || '??',
                laterality: config?.laterality || '',
                modality: config?.modality || undefined,
                name: config?.name || '',
                // Default to `linear` when omitted. Unknown values are normalised to the default at materialisation
                // time so a typo doesn't silently bypass the linear path.
                operation: config?.operation || 'linear',
                options: config?.options,
                samplingRate: config?.samplingRate || 0,
                scale: config?.scale || 0,
                unit: config?.unit || '?',
            } as SetupDerivation
        }
        // Helper method to get a channel index or properties.
        const getProps = (tpl: BiosignalReferenceChannelTemplate) => {
            let props = INDEX_NOT_ASSIGNED as DerivedChannelProperties[number]
            if (!config.derivations) {
                return props
            }
            // Match against the setup channels. `matchedSigs` holds record-signal indices, which
            // cannot index `_channels`: that list is ordered by the setup's own channels, and each
            // entry carries the record signal it matched in its `index`. Indexing one with the
            // other coincides only when the config happens to match record signals 0..n in order,
            // and otherwise returns a different channel's signal under the requested name — or
            // reads past the end of the list.
            if (tpl.name) {
                for (const chan of this._channels) {
                    if (tpl.name === chan.name && matchedSigs.includes(chan.index)) {
                        return tpl.weight ? [chan.index, tpl.weight] : chan.index
                    }
                }
                // Failing that, try matching against the config channels.
                for (const i of matchedSigs) {
                    if (tpl.name === recordSignals[i].name) {
                        return tpl.weight ? [i, tpl.weight] : i
                    }
                }
            }
            // Finally, try to match by pattern against the source signals.
            if (tpl.pattern) {
                for (const i of matchedSigs) {
                    if (recordSignals[i].name.match(new RegExp(tpl.pattern, 'i')) !== null) {
                        return tpl.weight ? [i, tpl.weight] : i
                    }
                }
            }
            return props
        }
        // Use config label if present.
        if (config.label) {
            this._label = config.label
        }
        // Don't rematch already matched signals.
        const matchedSigs = [] as number[]
        // Try to match config channels to record signals.
        if (config.channels) {
            config_loop:
            for (const chan of config.channels) {
                // First try matching exact names.
                if (chan.name) {
                    for (let i=0; i<recordSignals.length; i++) {
                        if (matchedSigs.includes(i)) {
                            continue
                        }
                        if (chan.name.toLowerCase() === recordSignals[i].name.toLowerCase()) {
                            this._channels.push(
                                getChannel(i, {
                                    averaged: chan.averaged,
                                    polarity: chan.polarity,
                                    label: chan.label,
                                    laterality: chan.laterality,
                                    modality: chan.modality,
                                    name: chan.name,
                                    samplingRate: recordSignals[i].samplingRate,
                                    scale: chan.scale,
                                    unit: chan.unit,
                                })
                            )
                            matchedSigs.push(i)
                            continue config_loop
                        }
                    }
                }
                // No match, try pattern.
                if (chan.pattern) {
                    for (let i=0; i<recordSignals.length; i++) {
                        if (matchedSigs.includes(i)) {
                            continue
                        }
                        // A kept variant is not offered to a pattern: it joins the setup with its channel, after
                        // this loop, and a pattern that claimed it would fill a slot meant for another channel.
                        if (recordSignals[i].variantOf) {
                            continue
                        }
                        if (recordSignals[i].name.match(new RegExp(chan.pattern, 'i')) !== null) {
                            this._channels.push(
                                getChannel(i, {
                                    averaged: chan.averaged,
                                    polarity: chan.polarity,
                                    label: chan.label,
                                    laterality: chan.laterality,
                                    modality: chan.modality,
                                    name: chan.name,
                                    samplingRate: recordSignals[i].samplingRate,
                                    scale: chan.scale,
                                    unit: chan.unit,
                                })
                            )
                            matchedSigs.push(i)
                            continue config_loop
                        }
                    }
                }
                // Channel is missing from recording.
                this._missing.push(
                    getChannel(INDEX_NOT_ASSIGNED, {
                        averaged: chan.averaged,
                        label: chan.label,
                        laterality: chan.laterality,
                        modality: chan.modality,
                        name: chan.name,
                        scale: chan.scale,
                        unit: chan.unit,
                    })
                )
            }
            // A kept variant joins the setup with the channel it is a variant of, taking that channel's properties
            // and naming it by its setup name. Snapshot to avoid iterating over the entries added here.
            for (const primary of this._channels.slice()) {
                // The variant names its channel as the source does, which the setup's own name may spell otherwise.
                const sourceName = recordSignals[primary.index]?.name
                if (!sourceName || primary.variantOf) {
                    continue
                }
                for (let i=0; i<recordSignals.length; i++) {
                    if (matchedSigs.includes(i) || recordSignals[i].variantOf !== sourceName) {
                        continue
                    }
                    this._channels.push(
                        getChannel(i, {
                            averaged: primary.averaged,
                            label: primary.label,
                            laterality: primary.laterality,
                            modality: primary.modality,
                            name: recordSignals[i].name,
                            polarity: primary.displayPolarity,
                            samplingRate: recordSignals[i].samplingRate,
                            scale: primary.scale,
                            unit: primary.unit,
                            variantOf: primary.name,
                        })
                    )
                    matchedSigs.push(i)
                }
            }
            // Source channels missing from config.
            for (let i=0; i<recordSignals.length; i++) {
                if (matchedSigs.includes(i)) {
                    continue
                }
                this._unmatched.push(
                    getChannel(INDEX_NOT_ASSIGNED, {
                        label: recordSignals[i].label,
                        name: recordSignals[i].name,
                    })
                )
            }
        }
        if (config.derivations && config.derivations.length > 0) {
            for (const chan of config.derivations) {
                this._derivations.push(
                    getDerivation(
                        Array.isArray(chan.active)
                            ? chan.active.map((a) => getProps(a))
                            : getProps(chan.active),
                        chan.reference.map((r) => getProps(r)),
                        {
                            averaged: chan.averaged,
                            polarity: chan.polarity,
                            label: chan.label,
                            laterality: chan.laterality,
                            modality: chan.modality,
                            name: chan.name,
                            operation: chan.operation,
                            options: chan.options,
                            samplingRate: chan.samplingRate,
                            scale: chan.scale,
                            unit: chan.unit,
                        }
                    )
                )
            }
            // Source channels missing from config.
            for (let i=0; i<recordSignals.length; i++) {
                if (matchedSigs.includes(i)) {
                    continue
                }
                this._unmatched.push(
                    getChannel(INDEX_NOT_ASSIGNED, {
                        label: recordSignals[i].label,
                        name: recordSignals[i].name,
                    })
                )
            }
        }
    }
}
