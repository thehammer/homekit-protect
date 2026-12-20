// The return ports announced to HomeKit must stay bound while a live view runs: an Apple TV sends its RTCP reports there and
// treats an ICMP "port unreachable" as the stream being gone. Sockets are faked at the boundary.

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { ReturnPortListener } from '../media/return-ports.ts'
import { fakeUdpFactory, fakeUdpSocket, recordingLog } from './helpers.ts'

describe('ReturnPortListener', () => {
  it('binds every port it is given', () => {
    const udp = fakeUdpFactory()
    new ReturnPortListener([40010, 40011], { createSocket: udp.create }).start()
    assert.deepEqual(udp.sockets.map((s) => s.bound).sort(), [40010, 40011])
  })

  it('reads and drops what the controller sends, without errors', () => {
    const udp = fakeUdpFactory()
    new ReturnPortListener([40010], { createSocket: udp.create }).start()
    const rtcpReceiverReport = Buffer.from([0x81, 0xc9, 0x00, 0x07, 0, 0, 0, 1])
    assert.doesNotThrow(() => udp.sockets[0]!.emitMessage(rtcpReceiverReport))
    assert.equal(udp.sockets[0]!.sent.length, 0, 'it never answers')
  })

  it('closes every socket on stop, and stop is idempotent', () => {
    const udp = fakeUdpFactory()
    const listener = new ReturnPortListener([40010, 40011], { createSocket: udp.create })
    listener.start()
    listener.stop()
    listener.stop()
    assert.equal(udp.open.length, 0)
    assert.deepEqual(udp.sockets.map((s) => s.closeCalls), [1, 1])
  })

  it('logs and skips a port it cannot bind, and still binds the others', () => {
    const log = recordingLog()
    const good = fakeUdpSocket()
    const bad = fakeUdpSocket()
    bad.bind = () => {
      throw new Error('EADDRINUSE')
    }
    const queue = [bad, good]
    new ReturnPortListener([40010, 40011], { createSocket: () => queue.shift()!, log, label: 'Front Door' }).start()
    assert.equal(good.bound, 40011)
    assert.match(log.messages.warn.join('\n'), /Front Door.*40010.*EADDRINUSE/)
  })

  it('closes a socket that reports an error and keeps the rest', () => {
    const log = recordingLog()
    const udp = fakeUdpFactory()
    new ReturnPortListener([40010, 40011], { createSocket: udp.create, log }).start()
    udp.sockets[0]!.emitError(new Error('boom'))
    assert.equal(udp.sockets[0]!.closed, true)
    assert.equal(udp.sockets[1]!.closed, false)
    assert.match(log.messages.warn.join('\n'), /40010.*boom/)
  })
})
