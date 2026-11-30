/**
 * Epicurrents service worker replacement. Allows using a services in the main thread without actual workers.
 * @remarks
 * WORKER SUBSTITUTES ARE SUBJECT TO DEPRECATION.
 * @package    epicurrents/core
 * @copyright  2024 Sampsa Lohi
 * @license    Apache-2.0
 */

import type { WorkerSubstitute, WorkerMessage } from '#types'
import { validateCommissionProps } from '#util'
import { Log } from 'scoped-event-log'

const SCOPE = 'ServiceWorkerSubstitute'

export default class ServiceWorkerSubstitute implements WorkerSubstitute {
    protected _eventListeners = [] as {
        event: string,
        callback: (message: Pick<WorkerMessage, 'data'>) => unknown
    }[]

    onerror = null
    onmessage = null as ((message: Pick<WorkerMessage, 'data'>) => unknown) | null
    onmessageerror = null

    constructor () {
    }

    /**
     * Report a failed commission, in the shape a handler registered here would use.
     * @param msgData - Data part of the commission being answered.
     * @param error - Cause of the failure.
     * @returns False, so a handler can return it directly.
     */
    protected _failure (msgData: WorkerMessage['data'], error?: string) {
        this.returnFailure(msgData, error)
        return false
    }

    /**
     * Report a successful commission, in the shape a handler registered here would use.
     * @param msgData - Data part of the commission being answered.
     * @param results - Values to return to the caller, if any.
     * @returns True, so a handler can return it directly.
     */
    protected _success (msgData: WorkerMessage['data'], results?: Record<string, unknown>) {
        this.returnSuccess(msgData, results)
        return true
    }

    /**
     * Validate the properties a commission must carry, answering the commission itself if they are
     * missing or of the wrong type.
     *
     * Wraps {@link validateCommissionProps} so the validation failure is delivered through this
     * substitute's own transport. Calling the utility directly leaves it on its default, the global
     * `postMessage`, which on the main thread posts the refusal to the window and leaves the
     * commission it was answering unsettled.
     *
     * The refusal is the answer, so a handler acting on `false` must not report the failure a
     * second time: the service releases the commission on the first reply and has nothing left to
     * match a second one to.
     * @param msgData - Data part of the commission being answered.
     * @param requiredProps - Property names mapped to their expected types.
     * @param requiredSetup - Has the setup this commission requires been completed (default true).
     * @returns The message data when valid, false when not.
     */
    protected _validate <D extends WorkerMessage['data']> (
        msgData: D,
        requiredProps: { [name: string]: string | string[] },
        requiredSetup = true,
    ): false | D {
        return validateCommissionProps(msgData, requiredProps, requiredSetup, this.returnMessage.bind(this))
    }

    addEventListener <K extends keyof WorkerEventMap>(
        type: K,
        listener: (this: Worker, ev: WorkerEventMap[K]) => unknown,
        _options?: boolean | AddEventListenerOptions | undefined
    ) {
        for (const existing of this._eventListeners) {
            if (existing.event === type && existing.callback === listener) {
                Log.debug(`Listener for event '${type}' already exists, not adding again.`, SCOPE)
                return
            }
        }
        Log.debug(`Adding a listener for event '${type}'.`, SCOPE)
        this._eventListeners.push({
            event: type,
            // This is a bit ridiculous and should be typed better.
            callback: listener as unknown as (message: Pick<WorkerMessage, 'data'>) => unknown
        })
    }

    dispatchEvent (_event: Event) {
        Log.warn(`dispatchEvent is not implemented in service worker substitute.`, SCOPE)
        return false
    }

    // The return type is the one `WorkerSubstitute` declares rather than this implementation's
    // own: a substitute that answers a commission asynchronously overrides this method, and an
    // inferred `void` here makes every such override a type error.
    postMessage (message: WorkerMessage['data']): void | Promise<void> {
        if (!message?.action) {
            return
        }
        const action = message.action
        if (action === 'shutdown') {
            // Answered here rather than in each substitute, for the same reason as the settings
            // relay below and with a worse failure if it is missed: `GenericService.shutdown` and
            // `unload` both await this commission before tearing anything down, and a refusal —
            // which is what an unregistered action produces — leaves the service holding a worker
            // it has been told not to terminate, so the study cannot be closed at all.
            //
            // The reply goes out before the teardown, because `shutdown` drops the listeners and
            // `onmessage` together and a reply sent after it reaches nobody. A substitute holding a
            // resource of its own overrides `shutdown` to release it, so the call is polymorphic.
            this.returnSuccess(message)
            this.shutdown()
            return
        }
        if (action === 'update-settings') {
            // Every substitute runs on the main thread and reads the very settings module the
            // application writes to, so a settings snapshot describes state it already has. Handled
            // here rather than in each substitute: a service relays a snapshot to its worker on
            // every settings change, and the eight substitutes that implement no case of their own
            // would answer each one with a failure and a warning.
            return this.returnSuccess(message)
        }
        Log.warn(`'${action}' is not implemented in service worker substitute.`, SCOPE)
        this.returnFailure(message, `Action '${action}' is not implemented.`)
    }

    removeEventListener <K extends keyof WorkerEventMap>(
        type: K,
        listener: (this: Worker, ev: WorkerEventMap[K]) => unknown,
        _options?: boolean | EventListenerOptions | undefined
    ) {
        for (let i=0; i<this._eventListeners.length; i++) {
            const existing = this._eventListeners[i]
            if (existing.event === type && existing.callback === listener) {
                Log.debug(`Removing a listener for event '${type}'.`, SCOPE)
                this._eventListeners.splice(i, 1)
                return
            }
        }
    }

    /**
     * Report a failed commission, in the shape a real worker uses.
     *
     * The reply carries only the correlation fields and the outcome. Spreading the inbound message
     * into it instead echoed the whole request back — a `run` reply returned its `samples`, a
     * `setup-cache` reply its cache — and a consumer reading a field off the response could be
     * handed the request's value for it.
     *
     * The cause goes in `error`, as `BaseWorker._failure` sends it. Under any other name the
     * services that read `data.error` — most of them — report an empty cause on this path only.
     * @param message - Data part of the commission being answered.
     * @param error - Cause of the failure.
     */
    returnFailure (message: WorkerMessage['data'], error?: string) {
        this.returnMessage({
            rn: message.rn,
            action: message.action,
            success: false,
            error: error || `Commission property validation failed for action '${message.action}'.`,
        })
    }

    returnMessage (message: WorkerMessage['data']) {
        for (const listener of this._eventListeners) {
            if (listener.event === 'message') {
                // Responses from actual workers are held in the data property.
                listener.callback({ data: message })
            }
        }
        if (this.onmessage) {
            this.onmessage({ data: message })
        }
    }

    /**
     * Report a successful commission, in the shape a real worker uses. See {@link returnFailure}
     * for why the inbound message is not echoed back.
     * @param message - Data part of the commission being answered.
     * @param results - Values to return to the caller, if any.
     */
    returnSuccess (message: WorkerMessage['data'], results?: Record<string, unknown>) {
        this.returnMessage({
            rn: message.rn,
            action: message.action,
            success: true,
            ...results,
        })
    }

    shutdown () {
        this._eventListeners.length = 0
        this.onerror = null
        this.onmessage = null
        this.onmessageerror = null
    }

    terminate () {
        this.shutdown()
    }
}
