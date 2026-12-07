// W3 on the Protect side: UnifiProtectSource against the fake `unifi-protect` client (the library boundary, via the
// `connect` seam). Covers what bootstrap now returns (chimes, doorbell messages, doorbell flags), the four new write
// methods (LCD message, chime volume, chime play, talkback), their serialisation through the one REST queue, and the
// realtime events for rings and chimes.

import { after, afterEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import type { ProtectClient } from 'unifi-protect'
import { LoginGate } from '../protect/login-gate.ts'
import { UnifiProtectSource } from '../protect/source.ts'
import { ProtectUnavailableError } from '../protect/types.ts'
import type { CameraInfo, ChimeInfo, DoorbellMessage, ProtectUpdate } from '../protect/types.ts'
import {
  chimeFixture,
  cleanupTempDirs,
  doorbellMessageFixtures,
  fakeClock,
  fakeProtectClient,
  frontDoorG4Doorbell,
  loftG3Instant,
  makeChime,
  makeTempDir,
  recordingLog,
  waitFor,
} from './helpers.ts'
import type { FakeProtectClient } from './helpers.ts'

after(cleanupTempDirs)

const AT = 1_780_000_000_000

const sources: UnifiProtectSource[] = []
afterEach(async () => {
  for (const source of sources.splice(0)) await source.close().catch(() => {})
})

function setup(
  opts: { cameras?: CameraInfo[]; chimes?: ChimeInfo[]; doorbellMessages?: DoorbellMessage[] | undefined } = {},
) {
  const client: FakeProtectClient = fakeProtectClient(opts.cameras ?? [loftG3Instant, frontDoorG4Doorbell], [], {
    chimes: opts.chimes ?? [chimeFixture],
    ...('doorbellMessages' in opts ? { doorbellMessages: opts.doorbellMessages } : { doorbellMessages: doorbellMessageFixtures }),
  })
  const log = recordingLog()
  const gate = new LoginGate({ dataDir: makeTempDir(), now: fakeClock().now })
  const source = new UnifiProtectSource({
    protect: { host: '192.168.1.1', username: 'svc', password: 'not-a-real-password', verifyTls: false },
    gate,
    log,
    connect: async () => client as unknown as ProtectClient,
  })
  sources.push(source)
  const updates: ProtectUpdate[] = []
  source.onUpdate((u) => updates.push(u))
  return { client, source, log, updates }
}

async function connected(opts?: Parameters<typeof setup>[0]) {
  const t = setup(opts)
  await t.source.bootstrap()
  return t
}

const doorbell = frontDoorG4Doorbell

describe('UnifiProtectSource (W3: doorbell, chime, talkback)', () => {
  describe('bootstrap', () => {
    it('returns the chimes with their MAC, name, firmware, online state and volume', async () => {
      const { source } = setup({ chimes: [makeChime({ volume: 35 }), makeChime({ id: 'chime-2', mac: 'AA:BB:CC:00:01:02', name: 'Hall Chime', isOnline: false })] })
      const chimes = (await source.bootstrap()).chimes ?? []
      assert.equal(chimes.length, 2)
      const first = chimes.find((c) => c.id === 'chime-1')!
      assert.equal(first.mac, 'AA:BB:CC:00:01:01')
      assert.equal(first.name, 'Doorbell Chime')
      assert.equal(first.volume, 35)
      assert.equal(first.isOnline, true)
      assert.equal(typeof first.firmware, 'string')
      assert.equal(typeof first.model, 'string')
      const second = chimes.find((c) => c.id === 'chime-2')!
      assert.equal(second.name, 'Hall Chime')
      assert.equal(second.isOnline, false)
    })

    it('returns no chimes when the controller has none', async () => {
      const { source } = setup({ chimes: [] })
      assert.deepEqual((await source.bootstrap()).chimes, [])
    })

    it('returns the doorbell messages Protect offers', async () => {
      const { source } = setup()
      assert.deepEqual((await source.bootstrap()).doorbellMessages, doorbellMessageFixtures)
    })

    it('returns an empty message list when the controller has no doorbell settings', async () => {
      const { source } = setup({ doorbellMessages: undefined })
      assert.deepEqual((await source.bootstrap()).doorbellMessages, [])
    })

    it('flags a doorbell as isDoorbell and a plain camera as not', async () => {
      const { source } = setup()
      const { cameras } = await source.bootstrap()
      assert.equal(cameras.find((c) => c.id === doorbell.id)!.isDoorbell, true)
      assert.equal(cameras.find((c) => c.id === loftG3Instant.id)!.isDoorbell, false)
    })

    it('reports the message on the doorbell LCD, and null when it shows its default screen', async () => {
      const showing = { ...doorbell, lcdMessage: { type: 'DO_NOT_DISTURB', text: 'DO NOT DISTURB' } }
      const { source } = setup({ cameras: [showing, loftG3Instant] })
      const { cameras } = await source.bootstrap()
      assert.deepEqual(cameras.find((c) => c.id === doorbell.id)!.lcdMessage, { type: 'DO_NOT_DISTURB', text: 'DO NOT DISTURB' })
      assert.equal(cameras.find((c) => c.id === loftG3Instant.id)!.lcdMessage, null)
    })

    it('reports a cleared LCD (an empty message object) as null', async () => {
      const { source } = setup()
      const { cameras } = await source.bootstrap()
      assert.equal(cameras.find((c) => c.id === doorbell.id)!.lcdMessage, null)
    })
  })

  describe('setLcdMessage', () => {
    it('shows the message on the doorbell through one camera update', async () => {
      const { client, source } = await connected()
      await source.setLcdMessage(doorbell.id, { type: 'CUSTOM_MESSAGE', text: 'Back in 5 minutes' })
      assert.deepEqual(client.camera(doorbell.id)!.updates, [
        { lcdMessage: { type: 'CUSTOM_MESSAGE', text: 'Back in 5 minutes', resetAt: null } },
      ])
    })

    it('clears the LCD with an empty message object when given null', async () => {
      const { client, source } = await connected()
      await source.setLcdMessage(doorbell.id, null)
      assert.deepEqual(client.camera(doorbell.id)!.updates, [{ lcdMessage: {} }])
    })

    it('does not touch other cameras', async () => {
      const { client, source } = await connected()
      await source.setLcdMessage(doorbell.id, { type: 'DO_NOT_DISTURB', text: 'DO NOT DISTURB' })
      assert.deepEqual(client.camera(loftG3Instant.id)!.updates, [])
    })

    it('throws ProtectUnavailableError before it has ever connected', async () => {
      const { source } = setup()
      await assert.rejects(source.setLcdMessage(doorbell.id, null), (err) => err instanceof ProtectUnavailableError)
    })

    it('throws ProtectUnavailableError for a camera it does not know', async () => {
      const { source } = await connected()
      await assert.rejects(source.setLcdMessage('cam-nope', null), (err) => err instanceof ProtectUnavailableError)
    })

    it('lets a library failure reach the caller', async () => {
      const { client, source } = await connected()
      client.failCalls(new Error('protect said no'))
      await assert.rejects(source.setLcdMessage(doorbell.id, null), /protect said no/)
    })

    it('never runs two writes at the same time (one REST call at a time against the UDM)', async () => {
      const { client, source } = await connected()
      client.callDelayMs = 15
      // Start all three before awaiting any: Promise.all is forbidden here, and the overlap is the point.
      const first = source.setLcdMessage(doorbell.id, { type: 'DO_NOT_DISTURB', text: 'DO NOT DISTURB' })
      const second = source.setChimeVolume(chimeFixture.id, 10)
      const third = source.setLcdMessage(doorbell.id, null)
      await first
      await second
      await third
      assert.equal(client.maxConcurrentCalls, 1)
      assert.equal(client.camera(doorbell.id)!.updates.length, 2)
      assert.equal(client.chime(chimeFixture.id)!.updateCalls.length, 1)
    })

    it('keeps serving writes after one failed', async () => {
      const { client, source } = await connected()
      client.failCalls(new Error('transient'))
      await assert.rejects(source.setLcdMessage(doorbell.id, null))
      client.failCalls(undefined)
      await assert.doesNotReject(source.setLcdMessage(doorbell.id, { type: 'DO_NOT_DISTURB', text: 'DO NOT DISTURB' }))
    })
  })

  describe('setChimeVolume', () => {
    it('sets the chime volume and every per-camera ring volume to the same value', async () => {
      const { client, source } = await connected()
      const chime = client.chime(chimeFixture.id)!
      const rings = chime.config.ringSettings
      await source.setChimeVolume(chimeFixture.id, 30)

      assert.equal(chime.updateCalls.length, 1)
      const patch = chime.updateCalls[0] as { volume: number; ringSettings: typeof rings }
      assert.equal(patch.volume, 30)
      assert.equal(patch.ringSettings.length, rings.length)
      for (const ring of patch.ringSettings) assert.equal(ring.volume, 30)
      assert.deepEqual(
        patch.ringSettings.map(({ volume: _v, ...rest }) => rest),
        rings.map(({ volume: _v, ...rest }) => rest),
        'everything but the volume of each ring setting is preserved',
      )
    })

    it('can mute (0) and can go to 100', async () => {
      const { client, source } = await connected()
      await source.setChimeVolume(chimeFixture.id, 0)
      await source.setChimeVolume(chimeFixture.id, 100)
      const patches = client.chime(chimeFixture.id)!.updateCalls as Array<{ volume: number }>
      assert.deepEqual(patches.map((p) => p.volume), [0, 100])
    })

    it('throws ProtectUnavailableError before connecting and for an unknown chime', async () => {
      const cold = setup()
      await assert.rejects(cold.source.setChimeVolume(chimeFixture.id, 10), (err) => err instanceof ProtectUnavailableError)
      const { source } = await connected()
      await assert.rejects(source.setChimeVolume('chime-nope', 10), (err) => err instanceof ProtectUnavailableError)
    })

    it('lets a library failure reach the caller', async () => {
      const { client, source } = await connected()
      client.failCalls(new Error('chime unreachable'))
      await assert.rejects(source.setChimeVolume(chimeFixture.id, 10), /chime unreachable/)
    })
  })

  describe('playChime', () => {
    it('plays the speaker ringtone', async () => {
      const { client, source } = await connected()
      await source.playChime(chimeFixture.id, 'speaker')
      const chime = client.chime(chimeFixture.id)!
      assert.equal(chime.speakerCalls, 1)
      assert.equal(chime.buzzerCalls, 0)
    })

    it('plays the buzzer', async () => {
      const { client, source } = await connected()
      await source.playChime(chimeFixture.id, 'buzzer')
      const chime = client.chime(chimeFixture.id)!
      assert.equal(chime.buzzerCalls, 1)
      assert.equal(chime.speakerCalls, 0)
    })

    it('throws ProtectUnavailableError before connecting and for an unknown chime', async () => {
      const cold = setup()
      await assert.rejects(cold.source.playChime(chimeFixture.id, 'speaker'), (err) => err instanceof ProtectUnavailableError)
      const { source } = await connected()
      await assert.rejects(source.playChime('chime-nope', 'buzzer'), (err) => err instanceof ProtectUnavailableError)
    })

    it('lets a library failure reach the caller', async () => {
      const { client, source } = await connected()
      client.failCalls(new Error('no sound for you'))
      await assert.rejects(source.playChime(chimeFixture.id, 'speaker'), /no sound for you/)
    })
  })

  describe('openTalkback', () => {
    it('opens an AAC talkback session on that camera and exposes its sampling rate', async () => {
      const { client, source } = await connected()
      const channel = await source.openTalkback(doorbell.id)
      const camera = client.camera(doorbell.id)!
      assert.equal(camera.talkbackCalls.length, 1)
      assert.equal(camera.talkbackCalls[0]!.audio, 'aac')
      assert.ok(camera.talkbackCalls[0]!.signal instanceof AbortSignal, 'the session is tied to the source lifetime')
      assert.equal(channel.samplingRate, camera.talkbackSessions[0]!.samplingRate)
    })

    it('sends the audio it is given down the Protect session', async () => {
      const { client, source } = await connected()
      const channel = await source.openTalkback(doorbell.id)
      async function* audio() {
        yield new Uint8Array([1, 2, 3])
        yield new Uint8Array([4, 5])
      }
      await channel.send(audio())
      const session = client.camera(doorbell.id)!.talkbackSessions[0]!
      assert.deepEqual(session.sent.map((c) => [...c]), [[1, 2, 3], [4, 5]])
    })

    it('closes the Protect session when the channel is closed', async () => {
      const { client, source } = await connected()
      const channel = await source.openTalkback(doorbell.id)
      await channel.close()
      assert.equal(client.camera(doorbell.id)!.talkbackSessions[0]!.closeCalls, 1)
    })

    it('throws ProtectUnavailableError before it has ever connected', async () => {
      const { source } = setup()
      await assert.rejects(source.openTalkback(doorbell.id), (err) => err instanceof ProtectUnavailableError)
    })

    it('throws ProtectUnavailableError for a camera it does not know', async () => {
      const { source } = await connected()
      await assert.rejects(source.openTalkback('cam-nope'), (err) => err instanceof ProtectUnavailableError)
    })

    it('goes through the same single REST queue as every other call', async () => {
      const { client, source } = await connected()
      client.callDelayMs = 15
      const lcd = source.setLcdMessage(doorbell.id, null)
      const talk = source.openTalkback(doorbell.id)
      await lcd
      await talk
      assert.equal(client.maxConcurrentCalls, 1)
    })
  })

  describe('realtime: rings and chimes', () => {
    it('delivers a doorbell ring', async () => {
      const { client, updates } = await connected()
      client.push({ kind: 'doorbellRing', cameraId: doorbell.id, eventId: 'r1', at: AT })
      await waitFor(() => updates.length === 1, { what: 'the ring update' })
      assert.deepEqual(updates[0], { kind: 'ring', cameraId: doorbell.id, at: AT })
    })

    it('delivers a chime volume change with the new volume', async () => {
      const { client, updates } = await connected()
      client.setChimeVolume(chimeFixture.id, 15)
      client.push({ kind: 'devicePatched', modelKey: 'chime', id: chimeFixture.id, patch: { volume: 15 } })
      await waitFor(() => updates.length === 1, { what: 'the chime update' })
      const update = updates[0]!
      assert.ok(update.kind === 'chime')
      assert.equal(update.chime.id, chimeFixture.id)
      assert.equal(update.chime.mac, chimeFixture.mac)
      assert.equal(update.chime.volume, 15)
    })

    it('delivers a newly adopted chime as chimeAdded and a removed one as chimeRemoved', async () => {
      const { client, updates } = await connected()
      const added = makeChime({ id: 'chime-2', mac: 'AA:BB:CC:00:01:02', name: 'Hall Chime' })
      client.addChime(added)
      client.push({ kind: 'deviceAdded', modelKey: 'chime', id: added.id })
      await waitFor(() => updates.length === 1, { what: 'chimeAdded' })
      client.removeChime(added.id)
      client.push({ kind: 'deviceRemoved', modelKey: 'chime', id: added.id })
      await waitFor(() => updates.length === 2, { what: 'both chime updates' })
      assert.equal(updates[0]!.kind, 'chimeAdded')
      assert.deepEqual(updates[1], { kind: 'chimeRemoved', chimeId: added.id })
    })

    it('reports the doorbell LCD message changing as a camera update', async () => {
      const { client, updates } = await connected()
      const camera = client.camera(doorbell.id)!
      camera.config.lcdMessage = { type: 'DO_NOT_DISTURB', text: 'DO NOT DISTURB' }
      client.push({ kind: 'devicePatched', modelKey: 'camera', id: doorbell.id, patch: { lcdMessage: { type: 'DO_NOT_DISTURB' } } })
      await waitFor(() => updates.length === 1, { what: 'the camera update' })
      const update = updates[0]!
      assert.ok(update.kind === 'camera')
      assert.deepEqual(update.camera.lcdMessage, { type: 'DO_NOT_DISTURB', text: 'DO NOT DISTURB' })
    })
  })
})
