import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { SerialQueue } from '../protect/queue.ts'
import { deferred, sleep } from './helpers.ts'

describe('SerialQueue', () => {
  it('returns each task result to the caller that submitted it', async () => {
    const queue = new SerialQueue()
    const a = queue.run(async () => 'a')
    const b = queue.run(async () => 42)
    const c = queue.run(async () => ({ ok: true }))
    assert.equal(await a, 'a')
    assert.equal(await b, 42)
    assert.deepEqual(await c, { ok: true })
  })

  it('runs tasks in submission order', async () => {
    const queue = new SerialQueue()
    const order: number[] = []
    const jobs: Array<Promise<void>> = []
    for (let i = 0; i < 6; i++) {
      jobs.push(
        queue.run(async () => {
          // Earlier tasks take longer: order must still be FIFO.
          await sleep((6 - i) * 3)
          order.push(i)
        }),
      )
    }
    for (const job of jobs) await job
    assert.deepEqual(order, [0, 1, 2, 3, 4, 5])
  })

  it('never runs two tasks at the same time', async () => {
    const queue = new SerialQueue()
    let running = 0
    let maxRunning = 0
    const jobs: Array<Promise<void>> = []
    for (let i = 0; i < 8; i++) {
      jobs.push(
        queue.run(async () => {
          running++
          maxRunning = Math.max(maxRunning, running)
          await sleep(2)
          running--
        }),
      )
    }
    for (const job of jobs) await job
    assert.equal(maxRunning, 1)
  })

  it('does not start the next task until the current one has settled', async () => {
    const queue = new SerialQueue()
    const gate = deferred()
    let secondStarted = false
    const first = queue.run(() => gate.promise)
    const second = queue.run(async () => {
      secondStarted = true
    })
    await sleep(20)
    assert.equal(secondStarted, false)
    gate.resolve()
    await first
    await second
    assert.equal(secondStarted, true)
  })

  it('propagates a rejection to its own caller without blocking later tasks', async () => {
    const queue = new SerialQueue()
    const failing = queue.run(async () => {
      throw new Error('protect said no')
    })
    const after = queue.run(async () => 'still works')
    await assert.rejects(failing, /protect said no/)
    assert.equal(await after, 'still works')
  })

  it('keeps working after many rejections in a row', async () => {
    const queue = new SerialQueue()
    const outcomes: string[] = []
    const jobs: Array<Promise<void>> = []
    for (let i = 0; i < 5; i++) {
      jobs.push(
        queue
          .run(async () => {
            if (i % 2 === 0) throw new Error(`fail ${i}`)
            return `ok ${i}`
          })
          .then(
            (v) => void outcomes.push(v),
            (e: Error) => void outcomes.push(e.message),
          ),
      )
    }
    for (const job of jobs) await job
    assert.deepEqual(outcomes, ['fail 0', 'ok 1', 'fail 2', 'ok 3', 'fail 4'])
  })

  it('handles a task that throws synchronously', async () => {
    const queue = new SerialQueue()
    const failing = queue.run(() => {
      throw new Error('sync boom')
    })
    const after = queue.run(async () => 7)
    await assert.rejects(failing, /sync boom/)
    assert.equal(await after, 7)
  })

  it('reports pending work while busy and none once drained', async () => {
    const queue = new SerialQueue()
    assert.equal(queue.pending, 0)
    const gate = deferred()
    const first = queue.run(() => gate.promise)
    const second = queue.run(async () => {})
    assert.ok(queue.pending > 0)
    gate.resolve()
    await first
    await second
    await sleep(0)
    assert.equal(queue.pending, 0)
  })

  it('accepts new work after it has gone idle', async () => {
    const queue = new SerialQueue()
    assert.equal(await queue.run(async () => 1), 1)
    await sleep(5)
    assert.equal(await queue.run(async () => 2), 2)
  })
})
