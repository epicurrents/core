/**
 * Memory manager worker.
 * @package    epicurrents/core
 * @copyright  2022 Sampsa Lohi
 * @license    Apache-2.0
 */

import { type MemoryManagerWorkerCommission, type WorkerMessage } from '#types/service'
import { Log } from 'scoped-event-log'
import { BaseWorker } from './base.worker'

const SCOPE = 'MemoryManagerWorker'
/** Default for how long a rearrange waits for the regions it moves to be released, in milliseconds. */
const DRAIN_TIMEOUT = 3000

export class MemoryManagerWorker extends BaseWorker {
    protected _buffer = null as SharedArrayBuffer | null
    protected _view = null as Int32Array | null

    constructor () {
        super()
        this.extendActionMap([
            ['release-and-rearrange', this.releaseAndRearrange],
            ['reset-network', this.resetNetwork],
            ['set-buffer', this.setBuffer],
            ['shutdown', this.shutdown],
        ])
    }

    /**
     * Remove the given index ranges from buffer and rearrange the remaining elements to fill the empty spaces.
     * This method will update the new index values to `rearrange` member in-place.
     *
     * The buffer seqlock is taken first, which stops every mutex in the buffer from taking a lock of its own, and each
     * region about to move is then waited on until the locks already held on it are released. Only a region nobody is
     * reading or writing is copied, so no lock cell is copied while held and no write lands where a region used to be.
     * On success the buffer seqlock is **left held**: the views into the moved regions still point at where they were,
     * and whoever commissioned the rearrange releases the lock once they have been repositioned. On failure it is
     * released here and nothing has moved.
     * @param remove - The index ranges to remove.
     * @param rearrange - The elements to rearrange.
     * @param drainTimeout - Longest to wait for the regions to be released, in milliseconds.
     * @returns success (true/false)
     */
    protected _removeAndRearrange (
        remove: number[][],
        rearrange: { id: string, range: number[] }[],
        drainTimeout = DRAIN_TIMEOUT,
    ): boolean {
        if (!this._buffer || !this._view) {
            Log.error('Cannot remove and rearrange buffer when the buffer is not set.', SCOPE)
            return false
        }
        if (!rearrange.length) {
            // Validate before taking the buffer seqlock — an early return after the lock is
            // acquired would leave it permanently held.
            Log.error('release-and-rearrange did not contain any elements to rearrange.', SCOPE)
            return false
        }
        // The buffer seqlock is odd while held. Adding one takes it, and adding one again releases it at a value it
        // did not have before, which is how a reader working without a lock tells that the buffer was rearranged.
        const sequence = Atomics.load(this._view, 0)
        if ((sequence & 1) === 1 || Atomics.compareExchange(this._view, 0, sequence, sequence + 1) !== sequence) {
            Log.error('Encountered a locked master buffer when trying to remove and rearrange.', SCOPE)
            return false
        }
        // Check for and remove possible empty or invalid ranges.
        for (let i=0; i<remove.length; i++) {
            if (remove[i][0] === remove[i][1] || remove[i][0] > remove[i][1]) {
                Log.warn(
                    `Range '${remove[i][0]}-${remove[i][1]}' given to release-and-rearrange was invalid and was ignored.`,
                SCOPE)
                remove.splice(i, 1)
                i--
            }
        }
        // Sort both the ranges to remove and the ranges to rearrange.
        rearrange.sort((a, b) => a.range[0] - b.range[0])
        remove.sort((a, b) => a[0] - b[0])
        // Combine possible consecutive removable ranges.
        for (let i=1; i<remove.length; i++) {
            if (remove[i][0] === remove[i - 1][1]) {
                remove[i][0] = remove[i - 1][0]
                remove.splice(i - 1, 1)
                i--
            }
        }
        // Every retained range shifts down by the total size of the removed regions before it. The shift amount
        // must accumulate over ALL removed regions preceding the range — shifting by only the nearest removed
        // region's size would leave the recorded range diverged from where the bytes were actually copied.
        const shifts = [] as number[]
        let removedBefore = 0
        let removeIdx = 0
        for (const toRetain of rearrange) {
            while (removeIdx < remove.length && remove[removeIdx][1] <= toRetain.range[0]) {
                removedBefore += remove[removeIdx][1] - remove[removeIdx][0]
                removeIdx++
            }
            shifts.push(removedBefore)
        }
        // The lock cell of a region is its first element. No new lock is taken on it while the buffer seqlock is
        // held, so a cell that has reached zero stays there.
        const deadline = Date.now() + drainTimeout
        for (let i=0; i<rearrange.length; i++) {
            if (!shifts[i]) {
                continue
            }
            const lockCell = rearrange[i].range[0]
            let held = Atomics.load(this._view, lockCell)
            while (held !== 0) {
                const remaining = deadline - Date.now()
                if (remaining <= 0) {
                    Log.warn(
                        `The region at ${lockCell} was not released in ${drainTimeout} ms; nothing was rearranged.`,
                    SCOPE)
                    this._releaseSeqlock()
                    return false
                }
                Atomics.wait(this._view, lockCell, held, remaining)
                held = Atomics.load(this._view, lockCell)
            }
        }
        // Retained ranges are processed in ascending start order, so each leftward copy lands in space that is
        // already vacated (removed, or previously shifted out of), and no source region is clobbered before it
        // has been copied.
        for (let i=0; i<rearrange.length; i++) {
            if (!shifts[i]) {
                continue
            }
            const range = rearrange[i].range
            this._view.set(this._view.subarray(range[0], range[1]), range[0] - shifts[i])
            range[0] -= shifts[i]
            range[1] -= shifts[i]
        }
        return true
    }

    /**
     * Release the buffer seqlock and wake every thread parked on it — without the notify a waiter sleeps its full
     * timeout even though the lock cleared immediately.
     */
    protected _releaseSeqlock () {
        if (!this._view) {
            return
        }
        Atomics.add(this._view, 0, 1)
        Atomics.notify(this._view, 0)
    }

    async releaseAndRearrange (msgData: WorkerMessage['data']) {
        const data = this._validate(
            msgData as MemoryManagerWorkerCommission['release-and-rearrange'],
            {
                rearrange: 'Array',
                release: 'Array',
                timeout: 'Number?',
            }
        )
        if (!data) {
            return this._failure(msgData)
        }
        const sequence = this._view ? Atomics.load(this._view, 0) : 0
        let rearranged = false
        try {
            rearranged = this._removeAndRearrange(data.release, data.rearrange, data.timeout)
        } catch (e) {
            // A range outside the buffer, for one. The buffer seqlock must not outlive the attempt: held, it stops
            // every mutex in the buffer for good.
            Log.error(`Remove and rearrange threw: ${(e as Error)?.message ?? e}.`, SCOPE)
            if (this._view && Atomics.load(this._view, 0) === sequence + 1) {
                this._releaseSeqlock()
            }
        }
        if (rearranged) {
            return this._success(msgData, { result: { rearrange: data.rearrange } })
        } else {
            return this._failure(msgData, `Remove and rearrange action failed.`)
        }
    }

    async setBuffer (msgData: WorkerMessage['data']) {
        const data = this._validate(
            msgData as MemoryManagerWorkerCommission['set-buffer'],
            {
                buffer: 'SharedArrayBuffer',
            }
        )
        if (!data) {
            return this._failure(msgData)
        }
        const buffer = data.buffer as SharedArrayBuffer
        if (data.buffer) {
            this._buffer = buffer
            this._view = new Int32Array(buffer)
            return this._success(msgData)
        } else {
            return this._failure(msgData, `Commission 'set-buffer' did not contain a value for the buffer.`)
        }
    }
    // Dropping the views needs no await, but the signature is the action map's.
    // eslint-disable-next-line @typescript-eslint/require-await
    async shutdown (msgData: WorkerMessage['data']) {
        // The manager unloads every service it holds before commissioning this, so the buffer this
        // drops is one nothing is reading any more. Answer before closing: `close()` stops the
        // thread, and a reply posted after it never leaves.
        this._buffer = null
        this._view = null
        const result = this._success(msgData)
        this._close()
        return result
    }
}
