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
  video: {
    target: SrtpTarget
    width: number
    height: number
    fps: number
    maxBitrateKbps: number
    mtu: number
    /** HAP H264Profile: 0 baseline, 1 main, 2 high (what HomeKit asked for). */
    profile: number
    /** HAP H264Level: 0 = 3.1, 1 = 3.2, 2 = 4.0. */
    level: number
    /** Frame rate of the source channel, to decide where the fps filter goes. */
    inputFps: number
    /** Pad the fitted picture with black to exactly width x height, so the stream is the size HomeKit asked for. */
    padToRequested?: boolean
  }
  // packetTimeMs is what HomeKit asked for; AAC-ELD fixes its own frame length, so ffmpeg needs no option for it.
  audio?: { target: SrtpTarget; sampleRateKHz: number; packetTimeMs: number; bitrateKbps: number; channels: number }
}

/*
 * RTP packet sizes, as used by the reference pipeline (homebridge-unifi-protect). Without a limit ffmpeg's rtp muxer packs
 * ~0.35 s of AAC-ELD into every audio packet (measured: 54 packets of ~1.2 KB in 20 s instead of ~1000 of ~90 B) and HomeKit
 * cannot play the aggregated form. Audio stays below the 480-sample block HomeKit expects; video stays under the
 * livestreaming MTU (1378 IPv4 / 1228 IPv6).
 */
const AUDIO_PKT_SIZE = 384
const VIDEO_PKT_SIZE = 1200

/** Seconds between keyframes; the GOP length is fps * this (the reference's `-g:v`). */
const IDR_INTERVAL_SECONDS = 2

const H264_PROFILES = ['baseline', 'main', 'high'] as const
const H264_LEVELS = ['3.1', '3.2', '4.0'] as const

/** Copied channels taller than this get their declared H.264 level capped at 4.0 (720p channels are already 3.1). */
const COPY_LEVEL_FIX_ABOVE_HEIGHT = 720

function srtpOutput(target: SrtpTarget, mtu?: number): string[] {
  const params = Buffer.concat([target.srtp.key, target.srtp.salt]).toString('base64')
  const query = `rtcpport=${target.port}${mtu !== undefined ? `&pkt_size=${mtu}` : ''}`
  return [
    '-payload_type', String(target.payloadType),
    // HomeKit hands us an unsigned 32-bit SSRC (e.g. 4125238403) but ffmpeg's rtp muxer only accepts a signed
    // 32-bit int. `| 0` reinterprets the same 32 bits as signed, so the RTP header still carries the exact value.
    '-ssrc', String(target.ssrc | 0),
    // Flush the muxer after every packet instead of letting ffmpeg buffer and burst (the reference does the same).
    '-flush_packets', '1',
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
    // HomeKit only plays H.264 up to level 4.0, but the G3 Flex cameras declare level 4.1 on their 1080p channel and
    // iOS then refuses the stream without an error (packets arrive, the live view spins, then restarts every ~30 s;
    // observed: G3 Instant cameras declare level 4.0 and work, G3 Flex cameras declare 4.1 and did not). A 1080p channel at the
    // frame rates Protect uses fits level 4.0, so rewrite the SPS level in place; this is not a re-encode.
    if (plan.channel.height > COPY_LEVEL_FIX_ABOVE_HEIGHT) args.push('-bsf:v', 'h264_metadata=level=40')
  } else {
    // The reference plugin's software encoder for HomeKit live views: the profile and level HomeKit asked for, no
    // B-frames ("occasionally finicky HomeKit clients"), the picture fitted inside the requested size at even dimensions
    // and never larger than the source, a keyframe every IDR_INTERVAL_SECONDS, and a capped constant-quality rate control
    // (-crf 20 limited by -maxrate/-bufsize at the bitrate HomeKit asked for).
    const bitrate = video.maxBitrateKbps
    const fit = `scale=w='min(${video.width},iw)':h='min(${video.height},ih)':force_original_aspect_ratio=decrease:force_divisible_by=2`
    const sized = video.padToRequested ? `${fit},pad=${video.width}:${video.height}:(ow-iw)/2:(oh-ih)/2:black` : fit
    const fps = `fps=${video.fps}`
    const filters = video.fps < video.inputFps ? [fps, sized] : video.fps > video.inputFps ? [sized, fps] : [sized]
    args.push(
      '-c:v', 'libx264',
      '-preset', 'veryfast',
      '-profile:v', H264_PROFILES[video.profile] ?? 'main',
      '-level:v', H264_LEVELS[video.level] ?? '4.0',
      '-pix_fmt', 'yuv420p',
      '-noautoscale',
      '-bf', '0',
      '-filter:v', filters.join(','),
      '-g:v', String(video.fps * IDR_INTERVAL_SECONDS),
      '-bufsize', `${2 * bitrate}k`,
      '-maxrate', `${bitrate}k`,
      '-crf', '20',
    )
  }
  if (!audio) args.push('-an')
  args.push(...srtpOutput(video.target, Math.min(video.mtu, VIDEO_PKT_SIZE)))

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
      ...srtpOutput(audio.target, AUDIO_PKT_SIZE),
    )
  }
  return args
}
