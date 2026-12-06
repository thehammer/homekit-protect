import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { PortAllocator } from '../media/ports.ts'

describe('PortAllocator', () => {
  it('hands out unique ports while they are held', () => {
    const ports = new PortAllocator({ min: 40000, max: 40100 })
    const held = new Set<number>()
    for (let i = 0; i < 20; i++) held.add(ports.allocate())
    assert.equal(held.size, 20)
    assert.equal(ports.inUse, 20)
  })

  it('only hands out ports inside the configured range', () => {
    const ports = new PortAllocator({ min: 40000, max: 40009 })
    for (let i = 0; i < 9; i++) {
      const port = ports.allocate()
      assert.ok(port >= 40000 && port <= 40009, `port ${port} outside range`)
    }
  })

  it('makes a released port available again', () => {
    const ports = new PortAllocator({ min: 40000, max: 40002 })
    const held: number[] = []
    try {
      for (let i = 0; i < 10; i++) held.push(ports.allocate())
    } catch {
      // exhausted: expected
    }
    assert.ok(held.length >= 2)
    const victim = held[0]!
    ports.release(victim)
    assert.equal(ports.inUse, held.length - 1)
    assert.doesNotThrow(() => ports.allocate())
    assert.equal(ports.inUse, held.length)
  })

  it('throws a clear error when the range is exhausted', () => {
    const ports = new PortAllocator({ min: 40000, max: 40003 })
    let allocated = 0
    assert.throws(
      () => {
        for (let i = 0; i < 50; i++) {
          ports.allocate()
          allocated++
        }
      },
      (err: unknown) => err instanceof Error && /port/i.test(err.message),
    )
    assert.ok(allocated >= 3 && allocated <= 4, `allocated ${allocated} ports from a 4-port range`)
  })

  it('tracks how many ports are in use', () => {
    const ports = new PortAllocator({ min: 40000, max: 40100 })
    assert.equal(ports.inUse, 0)
    const a = ports.allocate()
    const b = ports.allocate()
    assert.equal(ports.inUse, 2)
    ports.release(a)
    assert.equal(ports.inUse, 1)
    ports.release(b)
    assert.equal(ports.inUse, 0)
  })

  it('works with default options', () => {
    const ports = new PortAllocator()
    const port = ports.allocate()
    assert.ok(Number.isInteger(port) && port > 1024 && port <= 65535)
  })
})
