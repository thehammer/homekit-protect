// Exercises the REAL runner against `node -e ...` children (ffmpegPath = process.execPath), so the process lifecycle
// guarantees (exit reporting, stop, escalation, lifetime cap) are verified without needing ffmpeg installed.

import { after, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { createFfmpegRunner } from '../media/ffmpeg-runner.ts'
import type { ExitInfo } from '../media/ffmpeg-runner.ts'
import { cleanupTempDirs, deferred, makeTempDir, sleep, waitFor } from './helpers.ts'

after(cleanupTempDirs)

const LONG_RUNNING = `setInterval(() => {}, 1000)`

function exitCollector() {
  const exits: ExitInfo[] = []
  const first = deferred<ExitInfo>()
  return {
    exits,
    first: first.promise,
    onExit(info: ExitInfo) {
      exits.push(info)
      first.resolve(info)
    },
  }
}

function newRunner(opts: { maxLifetimeMs?: number } = {}) {
  return createFfmpegRunner({ ffmpegPath: process.execPath, killGraceMs: 150, ...opts })
}

describe('createFfmpegRunner', () => {
  it('reports a clean exit code', async () => {
    const hooks = exitCollector()
    newRunner().start(['-e', 'process.exit(0)'], hooks)
    const info = await hooks.first
    assert.equal(info.code, 0)
  })

  it('reports the exit code and stderr of a failing child', async () => {
    const hooks = exitCollector()
    newRunner().start(['-e', `console.error('rtsp connection refused'); process.exit(3)`], hooks)
    const info = await hooks.first
    assert.equal(info.code, 3)
    assert.match(info.stderrTail, /rtsp connection refused/)
  })

  it('keeps only the tail of stderr, not the whole log', async () => {
    const hooks = exitCollector()
    const script = `for (let i = 0; i < 500; i++) console.error('stderr line ' + i); process.exitCode = 1`
    newRunner().start(['-e', script], hooks)
    const info = await hooks.first
    assert.match(info.stderrTail, /stderr line 499/)
    assert.doesNotMatch(info.stderrTail, /stderr line 0\b/)
  })

  it('exposes the child pid', () => {
    const hooks = exitCollector()
    const proc = newRunner().start(['-e', LONG_RUNNING], hooks)
    assert.equal(typeof proc.pid, 'number')
    proc.stop()
  })

  it('stop() terminates a long-running child', async () => {
    const hooks = exitCollector()
    const proc = newRunner().start(['-e', LONG_RUNNING], hooks)
    await sleep(100)
    proc.stop()
    const info = await hooks.first
    assert.ok(info.signal !== null || info.code !== 0, 'child must have been terminated, not exited cleanly')
  })

  it('escalates to SIGKILL when the child ignores SIGTERM', async () => {
    const ready = join(makeTempDir(), 'ready')
    const script = `
      process.on('SIGTERM', () => {})
      process.getBuiltinModule('node:fs').writeFileSync(process.argv[1], 'x')
      setInterval(() => {}, 1000)
    `
    const hooks = exitCollector()
    const proc = newRunner().start(['-e', script, ready], hooks)
    await waitFor(() => existsSync(ready), { what: 'child to install its SIGTERM handler' })

    proc.stop()
    const info = await Promise.race([hooks.first, sleep(5000).then(() => undefined)])
    assert.ok(info, 'child ignoring SIGTERM must still be killed')
    assert.equal(info.signal, 'SIGKILL')
  })

  it('fires onExit exactly once, even when stop() is called repeatedly', async () => {
    const hooks = exitCollector()
    const proc = newRunner().start(['-e', LONG_RUNNING], hooks)
    await sleep(100)
    proc.stop()
    proc.stop()
    proc.stop()
    await hooks.first
    await sleep(300)
    assert.equal(hooks.exits.length, 1)
  })

  it('fires onExit exactly once for a child that exits by itself', async () => {
    const hooks = exitCollector()
    newRunner().start(['-e', 'process.exit(2)'], hooks)
    await hooks.first
    await sleep(200)
    assert.equal(hooks.exits.length, 1)
  })

  it('stop() on an already-exited process is a harmless no-op', async () => {
    const hooks = exitCollector()
    const proc = newRunner().start(['-e', 'process.exit(0)'], hooks)
    await hooks.first
    assert.doesNotThrow(() => proc.stop())
    await sleep(100)
    assert.equal(hooks.exits.length, 1)
  })

  it('kills a runaway child once maxLifetimeMs elapses', async () => {
    const hooks = exitCollector()
    newRunner({ maxLifetimeMs: 300 }).start(['-e', LONG_RUNNING], hooks)
    const info = await Promise.race([hooks.first, sleep(5000).then(() => undefined)])
    assert.ok(info, 'the lifetime cap must terminate the child')
    assert.ok(info.signal !== null || info.code !== 0)
  })

  it('does not kill a child that finishes inside its lifetime', async () => {
    const hooks = exitCollector()
    newRunner({ maxLifetimeMs: 5000 }).start(['-e', 'setTimeout(() => process.exit(0), 50)'], hooks)
    const info = await hooks.first
    assert.equal(info.code, 0)
    assert.equal(info.signal, null)
  })

  it('runs several children independently', async () => {
    const a = exitCollector()
    const b = exitCollector()
    const runner = newRunner()
    const procA = runner.start(['-e', LONG_RUNNING], a)
    runner.start(['-e', 'process.exit(5)'], b)
    assert.equal((await b.first).code, 5)
    assert.equal(a.exits.length, 0, 'the long-running sibling must be unaffected')
    procA.stop()
    await a.first
  })

  it('reports a missing ffmpeg binary through onExit instead of throwing', async () => {
    const hooks = exitCollector()
    const runner = createFfmpegRunner({ ffmpegPath: '/definitely/not/a/real/ffmpeg-binary', killGraceMs: 100 })
    let proc: ReturnType<typeof runner.start> | undefined
    assert.doesNotThrow(() => {
      proc = runner.start(['-version'], hooks)
    })
    const info = await Promise.race([hooks.first, sleep(3000).then(() => undefined)])
    assert.ok(info, 'onExit must fire when the binary cannot be spawned')
    assert.doesNotThrow(() => proc?.stop())
    await sleep(100)
    assert.equal(hooks.exits.length, 1)
  })
})

describe('createFfmpegRunner.startPiped', () => {
  // The child is `node -e`: it echoes stdin (the SDP stand-in) to stdout in upper case, so the test sees both directions.
  const ECHO_UPPER = `process.stdin.on('data', (d) => process.stdout.write(String(d).toUpperCase()))`

  async function collect(output: AsyncIterable<Uint8Array>): Promise<string> {
    const chunks: Buffer[] = []
    for await (const chunk of output) chunks.push(Buffer.from(chunk))
    return Buffer.concat(chunks).toString('utf8')
  }

  it('writes the stdin text to the child and exposes the child stdout as `output`', async () => {
    const hooks = exitCollector()
    const proc = newRunner().startPiped(['-e', `process.stdin.once('data', (d) => { process.stdout.write('got:' + d); process.exit(0) })`], {
      stdin: 'v=0 sdp text',
      ...hooks,
    })
    assert.equal(await collect(proc.output), 'got:v=0 sdp text')
    assert.equal((await hooks.first).code, 0)
  })

  it('keeps streaming output while the child runs', async () => {
    const hooks = exitCollector()
    const proc = newRunner().startPiped(['-e', ECHO_UPPER], { stdin: 'abc', ...hooks })
    const iterator = proc.output[Symbol.asyncIterator]()
    const first = await iterator.next()
    assert.equal(first.done, false)
    assert.equal(Buffer.from(first.value as Uint8Array).toString('utf8'), 'ABC')
    proc.stop()
    await hooks.first
  })

  it('exposes the child pid', () => {
    const hooks = exitCollector()
    const proc = newRunner().startPiped(['-e', LONG_RUNNING], { stdin: '', ...hooks })
    assert.equal(typeof proc.pid, 'number')
    proc.stop()
  })

  it('reports the exit code and stderr of a failing child', async () => {
    const hooks = exitCollector()
    const proc = newRunner().startPiped(['-e', `console.error('bad sdp'); process.exit(4)`], { stdin: 'x', ...hooks })
    const info = await hooks.first
    assert.equal(info.code, 4)
    assert.match(info.stderrTail, /bad sdp/)
    await collect(proc.output) // the stream ends once the child is gone
  })

  it('stop() terminates the child and ends `output`', async () => {
    const hooks = exitCollector()
    const proc = newRunner().startPiped(['-e', LONG_RUNNING], { stdin: 'x', ...hooks })
    const drained = collect(proc.output)
    await sleep(100)
    proc.stop()
    const info = await hooks.first
    assert.ok(info.signal !== null || info.code !== 0, 'terminated, not a clean exit')
    await drained
    assert.equal(hooks.exits.length, 1)
  })

  it('stop() on an already-exited child is a harmless no-op that still reports exit only once', async () => {
    const hooks = exitCollector()
    const proc = newRunner().startPiped(['-e', 'process.exit(0)'], { stdin: '', ...hooks })
    await hooks.first
    assert.doesNotThrow(() => proc.stop())
    await sleep(100)
    assert.equal(hooks.exits.length, 1)
  })

  it('reports a missing binary through onExit instead of throwing', async () => {
    const hooks = exitCollector()
    const runner = createFfmpegRunner({ ffmpegPath: '/definitely/not/a/real/ffmpeg-binary', killGraceMs: 100 })
    assert.doesNotThrow(() => runner.startPiped(['-version'], { stdin: 'x', ...hooks }))
    const info = await Promise.race([hooks.first, sleep(3000).then(() => undefined)])
    assert.ok(info, 'onExit must fire when the binary cannot be spawned')
  })

  it('a child that exits before reading stdin does not crash the process', async () => {
    const hooks = exitCollector()
    newRunner().startPiped(['-e', 'process.exit(0)'], { stdin: 'x'.repeat(1_000_000), ...hooks })
    await hooks.first
    await sleep(100)
  })
})

