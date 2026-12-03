/**
 * Unit tests for SignalReadQueue: which waiting read is displaced, which goes next, and what a read that is never
 * dispatched is answered with.
 * @package    epicurrents/core
 * @copyright  2026 Sampsa Lohi
 * @license    Apache-2.0
 */

import { describe, expect, it } from 'vitest'
import SignalReadQueue from '../../src/assets/biosignal/service/SignalReadQueue'

const PINNED = { displaceable: false }

const makeQueue = () => new SignalReadQueue<{ displaceable?: boolean }, string>(() => 'unanswered')

/** Take every waiting read in turn and return the start of each one's range. */
const drain = (queue: ReturnType<typeof makeQueue>) => {
    const starts = [] as number[]
    for (let read = queue.take(); read; read = queue.take()) {
        starts.push(read.range[0])
        read.resolve('answered')
    }
    return starts
}

describe('SignalReadQueue', () => {
    it('holds nothing to take when no read was added', () => {
        const queue = makeQueue()
        expect(queue.take()).toBeNull()
        expect(queue.hasDisplaceableRead).toBe(false)
    })

    it('keeps the newest displaceable read and answers the one it displaced', async () => {
        const queue = makeQueue()
        const displaced = queue.add([1, 2])
        const newest = queue.add([3, 4])
        expect(await displaced).toBe('unanswered')
        expect(queue.hasDisplaceableRead).toBe(true)
        expect(drain(queue)).toEqual([3])
        expect(await newest).toBe('answered')
        expect(queue.hasDisplaceableRead).toBe(false)
    })

    it('keeps every pinned read, in arrival order', async () => {
        const queue = makeQueue()
        const reads = [1, 2, 3].map(start => queue.add([start, start + 1], PINNED))
        expect(queue.hasDisplaceableRead).toBe(false)
        expect(drain(queue)).toEqual([1, 2, 3])
        expect(await Promise.all(reads)).toEqual(['answered', 'answered', 'answered'])
    })

    it('lets neither kind displace the other', async () => {
        const queue = makeQueue()
        const view = queue.add([1, 2])
        const pinned = queue.add([3, 4], PINNED)
        expect(drain(queue)).toEqual([3, 1])
        expect(await Promise.all([view, pinned])).toEqual(['answered', 'answered'])
    })

    it('gives a waiting displaceable read the turn after a pinned one', () => {
        const queue = makeQueue()
        queue.add([1, 2], PINNED)
        queue.add([2, 3], PINNED)
        queue.add([3, 4], PINNED)
        queue.add([9, 10])
        expect(drain(queue)).toEqual([1, 9, 2, 3])
    })

    it('gives a displaceable read that arrives during a pinned read the next turn', () => {
        const queue = makeQueue()
        queue.add([1, 2], PINNED)
        queue.add([2, 3], PINNED)
        expect(queue.take()?.range).toEqual([1, 2])
        queue.add([9, 10])
        expect(drain(queue)).toEqual([9, 2])
    })

    it('answers every waiting read when dropped', async () => {
        const queue = makeQueue()
        const reads = [queue.add([1, 2]), queue.add([3, 4], PINNED), queue.add([5, 6], PINNED)]
        queue.drop()
        expect(await Promise.all(reads)).toEqual(['unanswered', 'unanswered', 'unanswered'])
        expect(queue.take()).toBeNull()
    })

    it('does not share one config between the reads of a caller', () => {
        const queue = makeQueue()
        queue.add([1, 2], PINNED)
        queue.add([3, 4], PINNED)
        expect(queue.take()?.config).toBe(PINNED)
        expect(PINNED).toEqual({ displaceable: false })
    })
})
