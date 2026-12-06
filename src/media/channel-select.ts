import type { ChannelInfo } from '../protect/types.ts'

export interface StreamPlan {
  channel: ChannelInfo
  mode: 'copy' | 'transcode'
}

export interface SelectStreamOptions {
  channels: ChannelInfo[]
  /** Camera-wide codec from Protect ("h264" / "h265"). */
  videoCodec: string
  requestedWidth: number
  /** Width cap, default 1920 (B6). */
  maxWidth?: number
  forceTranscode?: boolean
  /** False once the concurrent-transcode budget is spent. */
  transcodeAvailable: boolean
}

const DEFAULT_MAX_WIDTH = 1920

/**
 * B6: pick the channel with the smallest width >= the requested width, capped at maxWidth; if none, the largest
 * within the cap. H.264 is copied; anything else (or forceTranscode) transcodes while the budget allows, and
 * otherwise falls back to copying the lowest channel.
 */
export function selectStream(opts: SelectStreamOptions): StreamPlan {
  if (opts.channels.length === 0) throw new Error('camera has no video channels')

  const cap = opts.maxWidth ?? DEFAULT_MAX_WIDTH
  const byWidth = [...opts.channels].sort((a, b) => a.width - b.width)
  const lowest = byWidth[0]!

  const capped = byWidth.filter((c) => c.width <= cap)
  const channel =
    capped.length === 0
      ? lowest
      : (capped.find((c) => c.width >= opts.requestedWidth) ?? capped[capped.length - 1]!)

  const needsTranscode = opts.forceTranscode === true || opts.videoCodec.toLowerCase() !== 'h264'
  if (!needsTranscode) return { channel, mode: 'copy' }
  if (opts.transcodeAvailable) return { channel, mode: 'transcode' }
  return { channel: lowest, mode: 'copy' }
}
