/**
 * Generic biosignal event annotation.
 * @package    epicurrents/core
 * @copyright  2025 Sampsa Lohi
 * @license    Apache-2.0
 */

import GenericAnnotation from '#assets/annotation/GenericAnnotation'
import { codedEventsFromVocabulary, mergeCodedEvents } from '#assets/annotation/vocabulary'
import { settingsColorToRgba } from '#util'
import vocabulary from '#assets/annotation/vocabulary/biosignal-events.json'
import type {
    AnnotationTemplate,
    AssetSerializeOptions,
    BiosignalAnnotationEvent,
    BiosignalAnnotationEventOptions,
    CodedEventTable,
    CodedEventVocabulary,
    ConfigSchema,
    ResourceConfig,
    SettingsColor,
} from '#types'

/**
 * Configuration schema for biosignal annotations.
 */
const CONFIG_SCHEMA = {
    context: 'biosignal_annotation_event',
    fields: [
        // Properties that can be modified with an external config.
        {
            name: 'background',
            type: 'boolean',
        },
        {
            name: 'channels',
            type: 'array',
        },
        {
            name: 'codes',
            type: 'array',
        },
        {
            name: 'duration',
            type: 'number',
        },
        {
            name: 'label',
            type: 'string',
        },
        {
            name: 'opacity',
            type: 'number',
        },
        {
            name: 'priority',
            type: 'number',
        },
        {
            name: 'start',
            type: 'number',
        },
        {
            name: 'text',
            type: 'string',
        },
        {
            name: 'visible',
            type: 'boolean',
        },
    ],
    name: 'Biosignal annotation event configuration',
    type: 'epicurrents_configuration',
    version: '1.0',
} as ConfigSchema

/**
 * The shared vocabulary every biosignal event class inherits, its categories each carrying a scope. Every one is
 * acquisition-scoped: what was done, given and observed during a recording that the signal cannot recover. Findings
 * are not coded here. The terms and the reasoning are in the consuming platform's engineering note
 * `annotation-event-vocabulary.md`.
 */
const _CODED_EVENTS = codedEventsFromVocabulary(vocabulary as CodedEventVocabulary)
/** The merged view, built on first access. Its category objects are live, so it never goes stale. */
let _mergedCodedEvents: CodedEventTable | null = null

export default abstract class GenericBiosignalEvent extends GenericAnnotation implements BiosignalAnnotationEvent {

    /**
     * The shared vocabulary, in the categories TECHNICAL, INTERVENTION, OBSERVATION and ENVIRONMENT, from
     * `src/assets/annotation/vocabulary/biosignal-events.json`. A modality's event class stacks its own categories on
     * top of these.
     */
    static get CODED_EVENTS (): CodedEventTable {
        if (!_mergedCodedEvents) {
            _mergedCodedEvents = mergeCodedEvents(super.CODED_EVENTS, _CODED_EVENTS)
        }
        return _mergedCodedEvents
    }

    static PRIORITY = {
        TECHNICAL:  100,
        COMMENT:    200,
        ACTIVATION: 300,
        EVENT:      400,
    }

    /**
     * Resolve the text an event built from `template` should display.
     *
     * An event's `value` is its time span, not its content, so the fallback that {@link
     * GenericAnnotation.label} applies to a plain annotation cannot work here — by the time the
     * event exists, the template's own value is gone. Subclass `fromTemplate` implementations call
     * this so a template carrying only a `value` still names itself on screen, which is what
     * {@link AnnotationTemplate.value} promises.
     * @param template - The template the event is being constructed from.
     */
    static labelFromTemplate (template: AnnotationTemplate): string {
        if (template.label) {
            return template.label
        }
        if (template.value === null || template.value === undefined) {
            return ''
        }
        return Array.isArray(template.value) ? template.value.join(', ') : String(template.value)
    }

    protected _background = false
    protected _channels = [] as (number | string)[]
    protected _class: BiosignalAnnotationEvent['class']
    protected _color?: SettingsColor
    protected _duration: number
    protected _label: string
    protected _opacity?: number
    protected _start: number

    constructor (
        // Required properties:
        name: string, start: number, duration: number, label: string,
        // Optional properties:
        options: BiosignalAnnotationEventOptions = {},
    ) {
        options.label = label
        super(name, [start, duration], 'event', options)
        this._duration = duration
        this._label = label
        this._start = start
        // Optional properties.
        this._background = options.background ?? false
        // A copy, since the channels setter writes the array in place and a caller's array may be shared.
        this._channels = [...(options.channels ?? [])]
        this._class = options.class ?? 'event'
        this._color = options.color
        this._opacity = options.opacity
    }

    get background () {
        return this._background
    }
    set background (value: boolean) {
        this._setPropertyValue('background', value)
    }

    get channels () {
        return this._channels
    }
    set channels (value: (number | string)[]) {
        this._setPropertyValue('channels', value)
    }

    get class () {
        return this._class
    }
    set class (value: BiosignalAnnotationEvent['class']) {
        this._setPropertyValue('class', value)
    }

    get color () {
        return this._color
    }
    set color (value: SettingsColor | undefined) {
        this._setPropertyValue('color', value)
        this.dispatchEvent('appearance-changed')
    }

    get duration () {
        return this._duration
    }
    set duration (value: number) {
        this._setPropertyValue('duration', value)
    }

    get opacity () {
        return this._opacity
    }
    set opacity (value: number | undefined) {
        this._setPropertyValue('opacity', value)
        this.dispatchEvent('appearance-changed')
    }

    get start () {
        return this._start
    }
    set start (value: number) {
        this._setPropertyValue('start', value)
    }

    configure(config: ResourceConfig): void {
        super.configure(config, CONFIG_SCHEMA, this)
    }

    serialize (options?: AssetSerializeOptions) {
        const base = super.serialize(options)
        return {
            ...base,
            background: this.background,
            channels: this.channels.length > 0
                      ? this.channels
                      : (options?.nullIfEmpty?.includes('channels') ? null : []),
            color: this.color
                   ? settingsColorToRgba(this.color)
                   : (options?.nullIfEmpty?.includes('color') ? null : ''),
            duration: this.duration,
            opacity: this.opacity,
            start: this.start,
        }
    }
}
