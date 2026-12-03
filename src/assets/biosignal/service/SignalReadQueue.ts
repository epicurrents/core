/**
 * Signal reads waiting behind the one a service has in flight.
 * @package    epicurrents/core
 * @copyright  2026 Sampsa Lohi
 * @license    Apache-2.0
 */

import type { ConfigChannelFilter } from '#types/config'

/** A read waiting for the one in flight to finish. */
export type WaitingSignalRead<Config, Response> = {
    config?: Config
    range: number[]
    resolve: (response: Response) => void
}

/**
 * Holds the reads a service was asked for while one was in flight, and decides which of them goes next.
 *
 * A displaceable read is a view read: only the newest is worth answering, so one waits at most and a newer one
 * displaces it. A read made with `displaceable: false` is pinned: it waits in arrival order, and neither displaces nor
 * is displaced. The two kinds take turns while both wait, so a stream of view reads cannot hold a pinned read back and
 * a run of pinned reads holds a view read back by one read at most.
 */
export default class SignalReadQueue<Config extends ConfigChannelFilter, Response> {
    /** Newest displaceable read waiting, or null. */
    protected _displaceable: WaitingSignalRead<Config, Response> | null = null
    /** Pinned reads waiting, in the order they arrived. */
    protected _pinned: WaitingSignalRead<Config, Response>[] = []
    /** Whether the read taken last was a pinned one, which gives a waiting displaceable read the next turn. */
    protected _pinnedWentLast = false
    /** Builds the answer of a read that is never dispatched. */
    protected _unanswered: () => Response

    /**
     * @param unanswered - Builds the response a read is resolved with when it is displaced or dropped.
     */
    constructor (unanswered: () => Response) {
        this._unanswered = unanswered
    }

    /** Is a displaceable read waiting. */
    get hasDisplaceableRead () {
        return this._displaceable !== null
    }

    /**
     * Add a read to wait for the one in flight.
     * @param range - Range of the read.
     * @param config - Config of the read; `displaceable: false` pins it.
     * @returns Promise the caller of the read is given, resolved by whoever dispatches or drops the read.
     */
    add (range: number[], config?: Config) {
        return new Promise<Response>((resolve) => {
            if (config?.displaceable === false) {
                this._pinned.push({ config, range, resolve })
                return
            }
            this._displaceable?.resolve(this._unanswered())
            this._displaceable = { config, range, resolve }
        })
    }

    /** Resolve every waiting read as unanswered, leaving none to be dispatched. */
    drop () {
        for (const read of this._pinned.splice(0)) {
            read.resolve(this._unanswered())
        }
        this._displaceable?.resolve(this._unanswered())
        this._displaceable = null
        this._pinnedWentLast = false
    }

    /**
     * Remove the read to dispatch next from the queue.
     * @returns The read, or null when nothing waits.
     */
    take () {
        const yieldTurn = this._pinnedWentLast && this._displaceable !== null
        const pinned = yieldTurn ? undefined : this._pinned.shift()
        if (pinned) {
            this._pinnedWentLast = true
            return pinned
        }
        this._pinnedWentLast = false
        const displaceable = this._displaceable
        this._displaceable = null
        return displaceable
    }
}
