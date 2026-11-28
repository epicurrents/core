/**
 * Epicurrents core settings. These settings can be extended by modules.
 * @package    epicurrents/core
 * @copyright  2021 Sampsa Lohi
 * @license    Apache-2.0
 */

import type {
    AppSettings,
    BaseModuleSettings,
    ClonableAppSettings,
    ClonableModuleSettings,
    PropertyChangeHandler,
    SettingsChangeContext,
    SettingsValue,
} from '#types'
import { dispatchPropertyChange } from '#events/dispatch'
import { ApplicationEvents, EventScopes } from '#events/EventTypes'
import { MB_BYTES } from '#util/constants'
import { hexToSettingsColor, rgbaToSettingsColor } from '#util/conversions'
import { safeObjectFrom } from '#util/general'
import { Log } from 'scoped-event-log'

const SCOPE = 'Settings'

const _propertyUpdateHandlers = [] as {
    /** Name of the caller (owner) of this handler, if specified. */
    caller: string | null
    /** Name of the field to watch. Updates to this field and any of it's children trigger the hander. */
    field: string
    /** Handler to execute on field update. */
    handler: PropertyChangeHandler<SettingsValue>
}[]
/**
 * Remove the properties that cannot be cloned to a worker and return the rest as an object.
 * @returns SETTINGS with only clonable, non-proxied properties.
 */
const clonableSettings = () => {
    // Remove the private _userDefinable (it also can't be cloned).
    const outSettings = {
        app: {},
        modules: {},
    } as {
        app: AppSettings['app']
        modules: ClonableModuleSettings
    }
    const app = {} as Record<keyof AppSettings['app'], SettingsValue>
    for (const [field, value] of Object.entries(_settings.app) as [keyof AppSettings['app'], SettingsValue][]) {
        if (!field.startsWith('_') && typeof value !== "function") {
            app[field] = value
        }
    }
    outSettings.app = app as AppSettings['app']
    // Modules.
    for (const [key, mod] of _modules) {
        const clonable = {} as ClonableModuleSettings
        for (const [field, value] of Object.entries(mod)) {
            if (!field.startsWith('_')) {
                clonable[field] = value
            }
        }
        outSettings.modules[key] = clonable
    }
    return outSettings as ClonableAppSettings
}
/**
 * Assign the fields of a settings `source` onto `target`, skipping what a snapshot cannot carry.
 *
 * A field prefixed with an underscore is private to the settings tree and never appears in a
 * snapshot. An accessor with no setter derives its value from the scope it is read in — `app.isSabUsed`
 * tests the worker's own `crossOriginIsolated` — so the value the main thread computed must not be
 * written over it, and assigning to it would throw. Replacing the parent object instead of its
 * fields would drop both kinds, which is what makes this field-by-field rather than an `Object.assign`.
 */
const assignSnapshotFields = (target: Record<string, unknown>, source: Record<string, unknown>) => {
    for (const [field, value] of Object.entries(source)) {
        if (field.startsWith('_')) {
            continue
        }
        const descriptor = Object.getOwnPropertyDescriptor(target, field)
        if (descriptor && !descriptor.writable && !descriptor.set) {
            continue
        }
        target[field] = value
    }
}
/**
 * Notify every listener that settings `field` changed, from the one place both of `setFieldValue`'s
 * write paths reach.
 *
 * The property update handlers and the event bus have to fire together, because a subscriber to one
 * cannot observe that the other ran. They were separate, and the nullable-field path called only the
 * handlers — so a worker, which learns about settings through the bus, never heard about a change to
 * a field whose previous value was `null`.
 *
 * The bus carries this tree's changes on the same footing as those the interface settings tree
 * emits. It is reached through `globalThis` rather than `window`: this module is bundled into the
 * montage worker, where a bare `window` is a ReferenceError rather than an undefined the optional
 * chain could absorb.
 */
const notifyFieldChange = (
    field: string,
    newValue: SettingsValue,
    oldValue: SettingsValue,
    context?: SettingsChangeContext,
) => {
    _settings.onPropertyUpdate(field, newValue, oldValue)
    const bus = (globalThis as { __EPICURRENTS__?: Window['__EPICURRENTS__'] }).__EPICURRENTS__?.EVENT_BUS
    if (bus) {
        dispatchPropertyChange(bus, EventScopes.APPLICATION, field, newValue, oldValue, 'after', {
            event: ApplicationEvents.SETTING_CHANGED,
            origin: _settings,
            source: context?.source,
        })
    }
}
/**
 * Handler for a proxied settings object. Will proxy all object
 * properties unless the property name starts with an underscore.
 */
const proxyHandler = {
    // Can't find a way to avoid using any in these overrides.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    get (target: any, key: string|symbol, receiver: unknown): unknown {
        // Check if module settings have been initialized.
        if (
            target === _settings.modules &&
            typeof key !== 'symbol' &&
            !key.startsWith('_')
        ) {
            // Return the mapped module settings as a property of modules.
            // I'm not sure if this proxy implementation is really needed for anything else?
            const modSettings = _modules.get(key)
            if (modSettings) {
                return new Proxy(modSettings, proxyHandler)
            } else {
                return undefined
            }
        }
        if (
            typeof target[key] === 'object' &&
            target[key] !== null &&
            // Don't proxy static properties starting with an underscore.
            (typeof key === 'symbol' || !key.startsWith('_'))
        ) {
            return new Proxy(target[key], proxyHandler)
        } else {
            return Reflect.get(target, key, receiver)
        }
    },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    set (target: any, key: string|symbol, value: unknown, receiver: unknown) {
        const success = Reflect.set(target, key, value, receiver)
        return success
    },
}

const _modules = new Map<string, BaseModuleSettings>()

const _settings = {
    // Prevent prototype injection
    __proto__: null,
    /**
     * The settings object excluding any properties that
     * cannot be cloned (e.g. to a worker).
     */
    get _CLONABLE () {
        return clonableSettings()
    },
    app: {
        _userDefinable: {
        },
        dataBlockChunkDuration: 300,
        dataBlockDuration: 3600,
        dataChunkSize: 5*MB_BYTES,
        eagerStudyLoadLimit: 50,
        get isSabUsed () {
            // Cross-origin isolation is part of the test: a non-isolated document still exposes the
            // SharedArrayBuffer constructor but cannot hand a buffer to a worker, so reporting the
            // SAB path as active there routes callers into an allocation that can never arrive.
            // Read off `globalThis`, which carries the flag in a worker too; this module is bundled
            // into the montage worker, where a bare `window` is a ReferenceError.
            return this.useMemoryManager
                   && typeof SharedArrayBuffer !== 'undefined'
                   && globalThis.crossOriginIsolated
        },
        logThreshold: 'WARN',
        maxDirectLoadSize: 10*MB_BYTES,
        maxLoadCacheSize: 1000*MB_BYTES,
        signalLoadingYieldMs: 50,
        useMemoryManager: false,
        userMontagesBackend: '',
        userSettingsBackend: '',
    },
    interface: null,
    modules: {},
    services: {
        onnx: false,
        pyodide: false,
    },
    addPropertyUpdateHandler (field: string, handler: PropertyChangeHandler<SettingsValue>, caller?: string) {
        if (typeof field !== 'string' || !field) {
            Log.error(`Invalid field supplied to addPropertyUpdateHandler.`, SCOPE)
            return
        }
        const newHandler = {
            field: field,
            handler: handler,
            caller: caller || null,
        }
        for (let i=0; i<_propertyUpdateHandlers.length; i++) {
            const update = _propertyUpdateHandlers[i]
            if (handler === update.handler) {
                if (field === update.field) {
                    Log.debug(`The given handler already existed for field ${field}.`, SCOPE)
                    return
                }
                if (field.startsWith(`${update.field}.`)) {
                    // Listeners of a parent field are notified on updates.
                    Log.debug(
                        `The given handler already existed for parent '${update.field}' of the field '${field}'.`,
                    SCOPE)
                    return
                }
                if (update.field.startsWith(`${field}.`)) {
                    // Replace the child field handler with the new, more general parent field handler.
                    Log.debug(
                        `The given handler already existed for child '${update.field}' of the field '${field}' ` +
                        `and was replaced.`,
                    SCOPE)
                    _propertyUpdateHandlers.splice(i, 1, newHandler)
                    return
                }
                // Same handler, unrelated field: a component that redraws on any of several
                // settings registers one method for each of them, and every one of those
                // registrations has to stand on its own.
            }
        }
        _propertyUpdateHandlers.push(newHandler)
        Log.debug(`Added a handler for ${field}.`, SCOPE)
    },
    applySnapshot (snapshot: ClonableAppSettings) {
        if (!snapshot || typeof snapshot !== 'object') {
            Log.error(`Invalid settings snapshot passed to applySnapshot.`, SCOPE)
            return false
        }
        if (snapshot.app) {
            assignSnapshotFields(_settings.app as unknown as Record<string, unknown>, snapshot.app)
        }
        for (const [name, moduleSettings] of Object.entries(snapshot.modules || {})) {
            const local = _modules.get(name)
            if (local) {
                assignSnapshotFields(local as unknown as Record<string, unknown>, moduleSettings)
            } else {
                // The usual case in a worker: modules register themselves through the main thread's
                // runtime, so the worker meets a module for the first time in the snapshot.
                _settings.registerModule(name, moduleSettings)
            }
        }
        Log.debug(`Applied a settings snapshot.`, SCOPE)
        return true
    },
    getFieldValue (field: string, depth?: number) {
        // Traverse field's "path" to target property
        const fPath = field.split('.')
        const modSettings = _modules.get(fPath[0])
        if (modSettings && fPath.length > 1) {
            // Remove the module identifier from the path.
            fPath.shift()
        }
        // This is incredibly difficult to type, maybe one day I'll get it right...
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const configFields = modSettings ? [modSettings] : [SETTINGS] as any[]
        let i = 0
        for (const f of fPath) {
            const nextField = configFields[i][f as keyof typeof configFields]
            if (nextField === undefined) {
                Log.warn(
                    `Could not locate field '${field}': property '${fPath.slice(i).join('.')}' ` +
                    `does not exist. Valid properties on this level are '` +
                    Object.entries(configFields[i])
                          .filter(f => !f[0].startsWith('_') && typeof f[1] !== 'function')
                          .map(f => f[0]).join("', '") + "'.",
                SCOPE)
                return undefined
            }
            if (
                (depth !== undefined && (
                    depth >= 0 && i === depth ||
                    depth < 0 && i === fPath.length - 1 + depth
                )) ||
                (depth === undefined && i === fPath.length - 1)
            ) {
                // Final field
                const config = configFields.pop()
                return config[f]
            } else {
                configFields.push(nextField)
            }
            i++
        }
        return undefined
    },
    onPropertyUpdate (field: string, newValue?: SettingsValue, oldValue?: SettingsValue) {
        for (const handlerContext of _propertyUpdateHandlers) {
            if (field === handlerContext.field || field.startsWith(`${handlerContext.field}.`)) {
                Log.debug(
                    `Executing ${field} update handler` +
                    (handlerContext.caller ? ' for ' + handlerContext.caller : '') +
                    `.`,
                SCOPE)
                handlerContext.handler(newValue, oldValue)
            }
        }
    },
    registerModule (name: string, moduleSettings: BaseModuleSettings) {
        const safeProps = safeObjectFrom(moduleSettings)
        _modules.set(name, safeProps)
    },
    removeAllPropertyUpdateHandlers () {
        const removed = _propertyUpdateHandlers.splice(0)
        for (const { field, handler } of removed) {
            _settings.removePropertyUpdateHandler(field, handler)
        }
        Log.debug(`Removing all ${removed.length} property update handlers.`, SCOPE)
    },
    removeAllPropertyUpdateHandlersFor (caller: string) {
        for (let i=0; i<_propertyUpdateHandlers.length; i++) {
            const update = _propertyUpdateHandlers[i]
            if (caller === update.caller) {
                _settings.removePropertyUpdateHandler(update.field, update.handler)
                i--
            }
        }
    },
    removePropertyUpdateHandler (field: string, handler: PropertyChangeHandler<SettingsValue>) {
        for (let i=0; i<_propertyUpdateHandlers.length; i++) {
            const update = _propertyUpdateHandlers[i]
            if ((field === update.field || field.startsWith(`${update.field}.`)) && handler === update.handler) {
                const caller = _propertyUpdateHandlers.splice(i, 1)[0].caller || ''
                Log.debug(`Removed ${field} handler${caller ? ' for '+ caller : ''}.`, SCOPE)
                return
            }
        }
        Log.debug(`Could not locate the requested ${field} handler.`, SCOPE)
    },
    setFieldValue (field: string, value: SettingsValue, context?: SettingsChangeContext) {
        // Settings object should have the reference to object proto removed, but the user should be informed of
        // this attempt.
        if (field.includes('__proto__')) {
            Log.warn(
                `Field ${field} passed to setFieldValue contains insecure property name '_proto__' and weas ignored.`,
            SCOPE)
            return false
        }
        // Traverse field's "path" to target property.
        const fPath = field.split('.')
        const modSettings = _modules.get(fPath[0])
        if (modSettings && fPath.length > 1) {
            // Remove the module identifier from the path.
            fPath.shift()
        }
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const settingsField = modSettings ? [modSettings] : [SETTINGS] as any[]
        let i = 0
        for (const f of fPath) {
            if (i === fPath.length - 1) {
                if (settingsField[i] === undefined) {
                    Log.warn(
                        `Default configuration field '`+
                        `${field}`+
                        `' is invalid: cannot find property '`+
                        `${fPath.slice(0, i + 1).join('.')}'.`,
                    SCOPE)
                    return false
                } else if (settingsField[i][f as keyof typeof settingsField] === undefined) {
                    Log.warn(
                        `Default configuration field '`+
                        `${field}`+
                        `' is invalid: cannot find property '`+
                        `${fPath.slice(0, i + 1).join('.')}`+
                        `'. Valid properties are:
                        '${Object.keys(settingsField[i]).join("', '")}'.`,
                    SCOPE)
                    return false
                }
                // Final field.
                const local = settingsField.pop()
                if (typeof value === 'string' && Array.isArray(local[f])) {
                    // Parse possible color code. Attempted only where the field already holds an
                    // array, which is how a settings colour is stored: `hexToSettingsColor`'s
                    // pattern is unanchored, so it matches a `#` followed by hex digits anywhere in
                    // a string, and a URL carrying a fragment like `#abc123` was converted to a
                    // colour array, failed the type check below and was rejected with no diagnostic.
                    value = rgbaToSettingsColor(value) ||
                            hexToSettingsColor(value) ||
                            value
                }
                if (local[f] === null) {
                    // A field declared nullable carries no constructor to compare against, and
                    // reading one threw. The value is taken on trust, since the declared type is
                    // the only thing that could say what belongs here.
                    const old = local[f]
                    local[f] = value
                    Log.debug(`Changed settings field '${field}' value from null without a type check.`, SCOPE)
                    notifyFieldChange(field, value, old, context)
                    return true
                }
                // Check constructors for type match (TODO: Should null be a valid settings value?).
                if (local[f].constructor === value?.constructor) {
                    const old = local[f]
                    local[f] = value
                    Log.debug(`Changed settings field '${field}' value.`, SCOPE)
                    notifyFieldChange(field, value, old, context)
                    return true
                }
                Log.warn(
                    `Could not change settings field '${field}': expected a value of type ` +
                    `${(local[f] as object).constructor.name}, received ${value?.constructor?.name ?? String(value)}.`,
                    SCOPE
                )
                return false
            } else {
                // Checked at every level, not only the last. An intermediate segment that does not
                // exist was pushed as undefined and dereferenced on the next pass, so a path into
                // an unregistered module — or a typo — threw out of `configure` and `init` instead
                // of being reported. `getFieldValue` checks every level, which is the asymmetry
                // that hid this.
                const nextField = settingsField[i][f as keyof typeof settingsField]
                if (nextField === undefined || nextField === null) {
                    Log.warn(
                        `Configuration field '${field}' is invalid: cannot find property ` +
                        `'${fPath.slice(0, i + 1).join('.')}'.`,
                    SCOPE)
                    return false
                }
                settingsField.push(nextField)
            }
            i++
        }
        // Is it even possible to reach this point?
        Log.error(`Could not change settings field '${field}'; the field was not found.`, SCOPE)
        return false
    },
    unregisterModule (name: string) {
        _modules.delete(name)
    },
} as AppSettings

const SETTINGS = new Proxy(
    _settings,
    proxyHandler
) as AppSettings

export default SETTINGS
