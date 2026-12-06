import type { StreamPlan } from './channel-select.ts'

/*
 * Builds the ffmpeg argument list for one HomeKit live view: RTSPS in, SRTP out (video + AAC-ELD audio).
 * The argument shape (RTP/SRTP muxer options, AAC-ELD via libfdk_aac, x264 settings HomeKit accepts) follows the
 * well-trodden Homebridge camera pipeline as used by homebridge-unifi-protect (ISC, hjdhjd). B5: nothing is imported
 * from homebridge-plugin-utils; this is our own implementation of the same wire contract.
 */

export interface SrtpTarget {
  address: string
  port: number
  ssrc: number
  payloadType: number
  srtp: { key: Buffer; salt: Buffer }
}

export interface FfmpegStreamOptions {
  input: string
  plan: StreamPlan
  video: { target: SrtpTarget; width: number; height: number; fps: number; maxBitrateKbps: number; mtu: number }
  // packetTimeMs is what HomeKit asked for; AAC-ELD fixes its own frame length, so ffmpeg needs no option for it.
  audio?: { target: SrtpTarget; sampleRateKHz: number; packetTimeMs: number; bitrateKbps: number; channels: number }
}

function srtpOutput(target: SrtpTarget, mtu?: number): string[] {
  const params = Buffer.concat([target.srtp.key, target.srtp.salt]).toString('base64')
  const query = `rtcpport=${target.port}${mtu !== undefined ? `&pkt_size=${mtu}` : ''}`
  return [
    '-payload_type', String(target.payloadType),
    // HomeKit hands us an unsigned 32-bit SSRC (e.g. 4125238403) but ffmpeg's rtp muxer only accepts a signed
    // 32-bit int. `| 0` reinterprets the same 32 bits as signed, so the RTP header still carries the exact value.
    '-ssrc', String(target.ssrc | 0),
    '-f', 'rtp',
    '-srtp_out_suite', 'AES_CM_128_HMAC_SHA1_80',
    '-srtp_out_params', params,
    `srtp://${target.address}:${target.port}?${query}`,
  ]
}

export function buildFfmpegArgs(opts: FfmpegStreamOptions): string[] {
  const { plan, video, audio } = opts
  const args: string[] = ['-hide_banner', '-nostats', '-loglevel', 'warning', '-fflags', '+discardcorrupt', '-i', opts.input]

  // Video output
  args.push('-map', '0:v:0')
  if (plan.mode === 'copy') {
    args.push('-c:v', 'copy')
  } else {
    const bitrate = `${video.maxBitrateKbps}k`
    args.push(
      '-c:v', 'libx264',
      '-preset', 'veryfast',
      '-tune', 'zerolatency',
      '-pix_fmt', 'yuv420p',
      '-profile:v', 'high',
      '-level:v', '4.0',
      '-bf', '0',
      '-r', String(video.fps),
      '-s', `${video.width}x${video.height}`,
      '-b:v', bitrate,
      '-maxrate', bitrate,
      '-bufsize', `${video.maxBitrateKbps * 2}k`,
    )
  }
  if (!audio) args.push('-an')
  args.push(...srtpOutput(video.target, video.mtu))

  // Audio output (the camera may have no audio track, hence the optional map)
  if (audio) {
    args.push(
      '-map', '0:a:0?',
      '-vn',
      '-c:a', 'libfdk_aac',
      '-profile:a', 'aac_eld',
      '-flags', '+global_header',
      '-ar', `${audio.sampleRateKHz}k`,
      '-b:a', `${audio.bitrateKbps}k`,
      '-ac', String(audio.channels),
      '-bufsize', `${audio.bitrateKbps * 2}k`,
      ...srtpOutput(audio.target),
    )
  }
  return args
}
