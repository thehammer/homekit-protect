// The return ports announced to HomeKit must stay bound while a live view runs: an Apple TV sends its RTCP reports there and
// treats an ICMP "port unreachable" as the stream being gone. Sockets are faked at the boundary.

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { MediaRelay, ReturnPortListener } from '../media/return-ports.ts'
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

describe('MediaRelay', () => {
  const config = { announcedPort: 40020, localPort: 40021, destination: { address: '192.168.1.9', port: 60926 } }
  const media = Buffer.from([0x80, 0x63, 0x00, 0x01, 0, 0, 0, 0, 0, 0, 0, 1, 0xaa])

  it('listens on the announced port and on the local port ffmpeg sends to', () => {
    const udp = fakeUdpFactory()
    assert.equal(new MediaRelay(config, { createSocket: udp.create }).start(), true)
    assert.deepEqual(udp.sockets.map((s) => s.bound).sort(), [40020, 40021])
  })

  it('forwards what ffmpeg sends to the controller, from the announced port socket, byte for byte', () => {
    const udp = fakeUdpFactory()
    new MediaRelay(config, { createSocket: udp.create }).start()
    const [announced, local] = [udp.sockets.find((s) => s.bound === 40020)!, udp.sockets.find((s) => s.bound === 40021)!]
    local.emitMessage(media, '127.0.0.1')
    assert.equal(local.sent.length, 0, 'nothing leaves from the local socket')
    assert.equal(announced.sent.length, 1)
    assert.deepEqual(announced.sent[0], { buf: media, port: 60926, address: '192.168.1.9' })
  })

  it('ignores anything on the local port that is not from this host', () => {
    const udp = fakeUdpFactory()
    new MediaRelay(config, { createSocket: udp.create }).start()
    udp.sockets.find((s) => s.bound === 40021)!.emitMessage(media, '192.168.1.50')
    assert.equal(udp.sockets.find((s) => s.bound === 40020)!.sent.length, 0)
  })

  it('reads and drops the controller\'s RTCP on the announced port without answering', () => {
    const udp = fakeUdpFactory()
    new MediaRelay(config, { createSocket: udp.create }).start()
    const announced = udp.sockets.find((s) => s.bound === 40020)!
    announced.emitMessage(Buffer.from([0x81, 0xc9, 0, 7, 0, 0, 0, 1]))
    assert.equal(announced.sent.length, 0)
  })

  it('closes both sockets on stop, idempotently', () => {
    const udp = fakeUdpFactory()
    const relay = new MediaRelay(config, { createSocket: udp.create })
    relay.start()
    relay.stop()
    relay.stop()
    assert.equal(udp.open.length, 0)
    assert.deepEqual(udp.sockets.map((s) => s.closeCalls), [1, 1])
  })

  it('reports failure and leaves nothing open when a socket cannot be set up', () => {
    const log = recordingLog()
    const udp = fakeUdpFactory()
    const create = () => {
      const socket = udp.create()
      socket.bind = () => {
        throw new Error('EADDRINUSE')
      }
      return socket
    }
    assert.equal(new MediaRelay(config, { createSocket: create, log }).start(), false)
    assert.equal(udp.open.length, 0)
    assert.ok(log.messages.warn.some((l) => /media relay/.test(l)))
  })
})
