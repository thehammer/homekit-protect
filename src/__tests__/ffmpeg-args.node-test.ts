import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { buildFfmpegArgs } from '../media/ffmpeg-args.ts'
import type { SrtpTarget } from '../media/ffmpeg-args.ts'
import type { StreamPlan } from '../media/channel-select.ts'
import { hasFlagValue, loftG3Instant, valuesAfter } from './helpers.ts'

const INPUT = 'rtsps://unifi.test:7441/loftalias1?enableSrtp'

const videoKey = Buffer.alloc(16, 0xa1)
const videoSalt = Buffer.alloc(14, 0xb2)
const audioKey = Buffer.alloc(16, 0xc3)
const audioSalt = Buffer.alloc(14, 0xd4)

const videoTarget: SrtpTarget = {
  address: '192.168.1.50',
  port: 51000,
  ssrc: 1111,
  payloadType: 99,
  srtp: { key: videoKey, salt: videoSalt },
}
const audioTarget: SrtpTarget = {
  address: '192.168.1.50',
  port: 51002,
  ssrc: 2222,
  payloadType: 110,
  srtp: { key: audioKey, salt: audioSalt },
}

const copyPlan: StreamPlan = { channel: loftG3Instant.channels[1]!, mode: 'copy' }
const transcodePlan: StreamPlan = { channel: loftG3Instant.channels[0]!, mode: 'transcode' }

const video = { target: videoTarget, width: 1280, height: 720, fps: 24, maxBitrateKbps: 1234, mtu: 1316, profile: 2, level: 2, inputFps: 30 }
const audio = { target: audioTarget, sampleRateKHz: 16, packetTimeMs: 30, bitrateKbps: 24, channels: 1 }

function build(plan: StreamPlan, withAudio = true): string[] {
  return buildFfmpegArgs({ input: INPUT, plan, video, ...(withAudio ? { audio } : {}) })
}

describe('buildFfmpegArgs', () => {
  describe('input', () => {
    it('reads the RTSPS URL given', () => {
      const args = build(copyPlan)
      assert.deepEqual(valuesAfter(args, '-i'), [INPUT])
    })
  })

  describe('copy mode (h264 source)', () => {
    const args = build(copyPlan)

    it('copies the video stream untouched', () => {
      assert.ok(hasFlagValue(args, '-c:v', 'copy'))
    })

    it('does not run an encoder or touch the pixel format', () => {
      assert.ok(!args.includes('libx264'))
      assert.ok(!args.includes('-pix_fmt'))
    })
  })

  describe('transcode mode (HEVC or forced)', () => {
    const args = build(transcodePlan)

    it('encodes with software x264 and no copy', () => {
      assert.ok(hasFlagValue(args, '-c:v', 'libx264'))
      assert.ok(!hasFlagValue(args, '-c:v', 'copy'))
    })

    it('uses the veryfast preset and yuv420p so HomeKit can decode it', () => {
      assert.ok(hasFlagValue(args, '-preset', 'veryfast'))
      assert.ok(hasFlagValue(args, '-pix_fmt', 'yuv420p'))
    })

    it('applies the requested size, frame rate and bitrate', () => {
      const joined = args.join(' ')
      assert.match(joined, /min\(1280,iw\).*min\(720,ih\)/, 'fits inside the requested size, never upscaling')
      assert.match(joined, /(^|\s)-r 24(\s|$)|fps=24/, 'requested frame rate')
      assert.match(joined, /1234/, 'requested max bitrate')
    })
  })

  describe('SRTP delivery to the HomeKit controller', () => {
    for (const [label, plan] of [
      ['copy', copyPlan],
      ['transcode', transcodePlan],
    ] as const) {
      describe(`${label} mode`, () => {
        const args = build(plan)

        it('sends RTP', () => {
          assert.ok(hasFlagValue(args, '-f', 'rtp'))
        })

        it('targets the controller address and port with the requested MTU', () => {
          assert.ok(args.includes('srtp://192.168.1.50:51000?rtcpport=51000&pkt_size=1200'))
        })

        it('encrypts with AES_CM_128_HMAC_SHA1_80 using base64(key + salt)', () => {
          assert.ok(hasFlagValue(args, '-srtp_out_suite', 'AES_CM_128_HMAC_SHA1_80'))
          const expected = Buffer.concat([videoKey, videoSalt]).toString('base64')
          assert.ok(hasFlagValue(args, '-srtp_out_params', expected))
        })

        it('uses the negotiated payload type and ssrc for video', () => {
          assert.ok(hasFlagValue(args, '-payload_type', '99'))
          assert.ok(hasFlagValue(args, '-ssrc', '1111'))
        })
      })
    }

    it('uses a reduced MTU when the controller asks for one', () => {
      const args = buildFfmpegArgs({ input: INPUT, plan: copyPlan, video: { ...video, mtu: 1000 } })
      assert.ok(args.includes('srtp://192.168.1.50:51000?rtcpport=51000&pkt_size=1000'))
    })
  })

  describe('audio', () => {
    it('transcodes to AAC-ELD with libfdk_aac when audio is requested', () => {
      const args = build(copyPlan)
      assert.ok(hasFlagValue(args, '-c:a', 'libfdk_aac'))
      assert.ok(hasFlagValue(args, '-profile:a', 'aac_eld'))
      assert.ok(!args.includes('-an'))
    })

    it('sends audio to its own SRTP target with its own key, payload type and ssrc', () => {
      const args = build(copyPlan)
      assert.ok(args.some((a) => a.startsWith('srtp://192.168.1.50:51002?rtcpport=51002')))
      assert.ok(hasFlagValue(args, '-srtp_out_params', Buffer.concat([audioKey, audioSalt]).toString('base64')))
      assert.ok(hasFlagValue(args, '-payload_type', '110'))
      assert.ok(hasFlagValue(args, '-ssrc', '2222'))
    })

    it('passes the requested sample rate, bitrate and channel count', () => {
      const joined = build(copyPlan).join(' ')
      assert.match(joined, /(^|\s)-ar 16(k|000)?(\s|$)/, 'sample rate')
      assert.match(joined, /(^|\s)-b:a 24k?(\s|$)/, 'audio bitrate')
      assert.match(joined, /(^|\s)-ac 1(\s|$)/, 'channels')
    })

    it('disables audio with -an and emits no audio output when audio is omitted', () => {
      const args = build(copyPlan, false)
      assert.ok(args.includes('-an'))
      assert.ok(!args.includes('libfdk_aac'))
      assert.ok(!args.some((a) => a.includes(':51002')))
      assert.ok(!hasFlagValue(args, '-ssrc', '2222'))
    })

    it('also works in transcode mode', () => {
      const args = build(transcodePlan)
      assert.ok(hasFlagValue(args, '-c:a', 'libfdk_aac'))
      assert.ok(hasFlagValue(args, '-c:v', 'libx264'))
    })
  })

  describe('never uses GPU encoding', () => {
    for (const [label, plan] of [
      ['copy', copyPlan],
      ['transcode', transcodePlan],
    ] as const) {
      it(`${label} mode contains no nvenc`, () => {
        assert.ok(!build(plan).join(' ').toLowerCase().includes('nvenc'))
      })
    }
  })

  it('returns only strings (safe to pass straight to spawn)', () => {
    for (const a of build(transcodePlan)) assert.equal(typeof a, 'string')
  })
})

describe('buildFfmpegArgs SSRC range', () => {
  // iOS picks the SSRC as an unsigned 32-bit number; ffmpeg's rtp muxer rejects anything above 2147483647.
  const bigSsrc = 4125238403

  it('passes an SSRC above the signed 32-bit range as the equivalent signed value', () => {
    const args = buildFfmpegArgs({
      input: INPUT,
      plan: copyPlan,
      video: { ...video, target: { ...videoTarget, ssrc: bigSsrc } },
      audio: { ...audio, target: { ...audioTarget, ssrc: bigSsrc } },
    })
    const values = valuesAfter(args, '-ssrc').map(Number)
    assert.equal(values.length, 2)
    for (const v of values) {
      assert.ok(v >= -2147483648 && v <= 2147483647, `ffmpeg would reject ${v}`)
      assert.equal(v >>> 0, bigSsrc, 'the same 32 bits must reach the RTP header')
    }
  })

  it('leaves an SSRC already in range unchanged', () => {
    const args = build(copyPlan)
    assert.ok(hasFlagValue(args, '-ssrc', '1111'))
    assert.ok(hasFlagValue(args, '-ssrc', '2222'))
  })
})

describe('buildFfmpegArgs RTP packet sizes', () => {
  const args = build(copyPlan)
  const urls = args.filter((a) => a.startsWith('srtp://'))

  it('caps audio RTP packets at 384 bytes so HomeKit gets one frame per packet', () => {
    const audioUrl = urls.find((u) => u.includes(`:${audioTarget.port}?`))
    assert.ok(audioUrl, 'audio SRTP url present')
    assert.match(audioUrl!, /[?&]pkt_size=384(&|$)/)
  })

  it('caps video packets at 1200 bytes even when HomeKit allows a larger MTU', () => {
    const videoUrl = urls.find((u) => u.includes(`:${videoTarget.port}?`))
    assert.ok(videoUrl, 'video SRTP url present')
    assert.match(videoUrl!, /[?&]pkt_size=1200(&|$)/)
  })
})

describe('buildFfmpegArgs H.264 level cap for copied streams', () => {
  const channel = copyPlan.channel
  const copy = (width: number, height: number): string[] =>
    build({ channel: { ...channel, width, height }, mode: 'copy' })

  it('rewrites the declared level to 4.0 on a 1080p copy so iOS accepts level-4.1 cameras', () => {
    const args = copy(1920, 1080)
    assert.ok(hasFlagValue(args, '-bsf:v', 'h264_metadata=level=40'))
    assert.ok(hasFlagValue(args, '-c:v', 'copy'), 'still a pure copy, no re-encode')
    assert.ok(!args.includes('libx264'))
  })

  it('also covers non-16:9 channels taller than 720p (the doorbell)', () => {
    assert.ok(hasFlagValue(copy(1600, 1200), '-bsf:v', 'h264_metadata=level=40'))
  })

  it('leaves 720p copies untouched (they are already level 3.1)', () => {
    assert.ok(!copy(1280, 720).includes('-bsf:v'))
  })

  it('does not add the filter when transcoding (the encoder already sets level 4.0)', () => {
    const args = build(transcodePlan)
    assert.ok(!args.includes('-bsf:v'))
    assert.ok(hasFlagValue(args, '-level:v', '4.0'))
  })
})

describe('buildFfmpegArgs reference-style transcode settings', () => {
  const args = build(transcodePlan)

  it('uses the profile and level HomeKit asked for', () => {
    assert.ok(hasFlagValue(args, '-profile:v', 'high'))
    assert.ok(hasFlagValue(build(transcodePlan), '-level:v', '4.0'))
    const baseline = buildFfmpegArgs({ input: INPUT, plan: transcodePlan, video: { ...video, profile: 0, level: 0 } })
    assert.ok(hasFlagValue(baseline, '-profile:v', 'baseline'))
    assert.ok(hasFlagValue(baseline, '-level:v', '3.1'))
  })

  it('has no B-frames, a two-second GOP, and a capped constant-quality rate', () => {
    assert.ok(hasFlagValue(args, '-bf', '0'))
    assert.ok(hasFlagValue(args, '-g:v', '48'))
    assert.ok(hasFlagValue(args, '-crf', '20'))
    assert.ok(hasFlagValue(args, '-maxrate', '1234k'))
    assert.ok(hasFlagValue(args, '-bufsize', '2468k'))
  })

  it('flushes every RTP packet', () => {
    assert.equal(args.filter((a) => a === '-flush_packets').length, 2)
  })

  describe('padToRequested', () => {
    const filter = (padToRequested: boolean): string =>
      valuesAfter(buildFfmpegArgs({ input: INPUT, plan: transcodePlan, video: { ...video, ...(padToRequested && { padToRequested }) } }), '-filter:v')[0]!

    it('pads the fitted picture to exactly the requested size, centred, when asked', () => {
      assert.match(filter(true), /force_divisible_by=2,pad=1280:720:\(ow-iw\)\/2:\(oh-ih\)\/2:black/)
    })

    it('leaves the picture at its natural fitted size by default', () => {
      assert.ok(!filter(false).includes('pad='))
    })
  })
})
