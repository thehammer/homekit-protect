import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { SnapshotCache } from '../protect/snapshot-cache.ts'
import { deferred, fakeClock, SECOND } from './helpers.ts'

function counter(prefix = 'jpeg') {
  const state = {
    calls: 0,
    fetch: async (): Promise<Buffer> => {
      state.calls++
      return Buffer.from(`${prefix}-${state.calls}`)
    },
  }
  return state
}

describe('SnapshotCache', () => {
  it('fetches on the first get', async () => {
    const cache = new SnapshotCache({ now: fakeClock().now })
    const src = counter()
    assert.equal((await cache.get('cam-1', src.fetch)).toString(), 'jpeg-1')
    assert.equal(src.calls, 1)
  })

  it('serves the cached buffer inside the TTL without fetching again', async () => {
    const clock = fakeClock()
    const cache = new SnapshotCache({ now: clock.now })
    const src = counter()
    const first = await cache.get('cam-1', src.fetch)
    clock.advance(10 * SECOND)
    const second = await cache.get('cam-1', src.fetch)
    assert.equal(src.calls, 1)
    assert.deepEqual(second, first)
  })

  it('defaults to a 15 second TTL', async () => {
    const clock = fakeClock()
    const cache = new SnapshotCache({ now: clock.now })
    const src = counter()
    await cache.get('cam-1', src.fetch)
    clock.advance(14 * SECOND)
    await cache.get('cam-1', src.fetch)
    assert.equal(src.calls, 1)
    clock.advance(2 * SECOND)
    await cache.get('cam-1', src.fetch)
    assert.equal(src.calls, 2)
  })

  it('refetches after the TTL and returns the fresh buffer', async () => {
    const clock = fakeClock()
    const cache = new SnapshotCache({ ttlMs: 5000, now: clock.now })
    const src = counter()
    await cache.get('cam-1', src.fetch)
    clock.advance(6 * SECOND)
    const fresh = await cache.get('cam-1', src.fetch)
    assert.equal(src.calls, 2)
    assert.equal(fresh.toString(), 'jpeg-2')
  })

  it('keeps cameras independent', async () => {
    const clock = fakeClock()
    const cache = new SnapshotCache({ now: clock.now })
    const a = counter('a')
    const b = counter('b')
    assert.equal((await cache.get('cam-a', a.fetch)).toString(), 'a-1')
    assert.equal((await cache.get('cam-b', b.fetch)).toString(), 'b-1')
    assert.equal((await cache.get('cam-a', a.fetch)).toString(), 'a-1')
    assert.equal((await cache.get('cam-b', b.fetch)).toString(), 'b-1')
    assert.equal(a.calls, 1)
    assert.equal(b.calls, 1)
  })

  it('shares one in-flight fetch between concurrent gets for the same key', async () => {
    const cache = new SnapshotCache({ now: fakeClock().now })
    const gate = deferred<Buffer>()
    let calls = 0
    const fetch = (): Promise<Buffer> => {
      calls++
      return gate.promise
    }
    const first = cache.get('cam-1', fetch)
    const second = cache.get('cam-1', fetch)
    const third = cache.get('cam-1', fetch)
    gate.resolve(Buffer.from('shared'))
    assert.equal((await first).toString(), 'shared')
    assert.equal((await second).toString(), 'shared')
    assert.equal((await third).toString(), 'shared')
    assert.equal(calls, 1)
  })

  it('does not share in-flight fetches across different keys', async () => {
    const cache = new SnapshotCache({ now: fakeClock().now })
    const a = counter('a')
    const b = counter('b')
    const first = cache.get('cam-a', a.fetch)
    const second = cache.get('cam-b', b.fetch)
    assert.equal((await first).toString(), 'a-1')
    assert.equal((await second).toString(), 'b-1')
  })

  it('propagates a failed fetch to every waiter and does not cache the failure', async () => {
    const cache = new SnapshotCache({ now: fakeClock().now })
    const gate = deferred<Buffer>()
    const first = cache.get('cam-1', () => gate.promise)
    const second = cache.get('cam-1', () => gate.promise)
    gate.reject(new Error('protect timeout'))
    await assert.rejects(first, /protect timeout/)
    await assert.rejects(second, /protect timeout/)

    const src = counter()
    assert.equal((await cache.get('cam-1', src.fetch)).toString(), 'jpeg-1')
    assert.equal(src.calls, 1)
  })

  it('does not serve a stale snapshot when the refresh fails: the error propagates', async () => {
    const clock = fakeClock()
    const cache = new SnapshotCache({ ttlMs: 5000, now: clock.now })
    await cache.get('cam-1', async () => Buffer.from('old'))
    clock.advance(6 * SECOND)
    await assert.rejects(
      cache.get('cam-1', async () => {
        throw new Error('camera offline')
      }),
      /camera offline/,
    )
  })

  it('recovers with a fresh fetch after a failed refresh', async () => {
    const clock = fakeClock()
    const cache = new SnapshotCache({ ttlMs: 5000, now: clock.now })
    await cache.get('cam-1', async () => Buffer.from('old'))
    clock.advance(6 * SECOND)
    await assert.rejects(
      cache.get('cam-1', async () => {
        throw new Error('camera offline')
      }),
    )
    assert.equal((await cache.get('cam-1', async () => Buffer.from('new'))).toString(), 'new')
  })
})
