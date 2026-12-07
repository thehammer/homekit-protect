import { errorMessage } from '../errors.ts'
import { silentLog } from '../protect/types.ts'
import type { CameraInfo, Log, ProtectSource } from '../protect/types.ts'
import type { FfmpegRunner } from './ffmpeg-runner.ts'

/*
 * One snapshot fetch (uncached: the per-camera 15 s cache is `SnapshotCache`, safeguard 6, wrapped around this by the
 * streaming delegate). Protect sizes snapshots itself; ffmpeg only steps in when it handed back something much wider
 * than HomeKit asked for (an oversized 4K JPEG is slow to push through HAP).
 */

export interface SnapshotDeps {
  source: ProtectSource
  runner: FfmpegRunner
  log?: Log
}

/** Protect's image may exceed the requested width by this much before we bother downscaling it. */
const OVERSIZE_TOLERANCE = 1.1

export async function fetchSnapshot(deps: SnapshotDeps, camera: CameraInfo, width: number, height: number): Promise<Buffer> {
  const log = deps.log ?? silentLog
  const jpeg = await deps.source.snapshot(camera.id, width, height)

  const size = jpegSize(jpeg)
  if (!size || size.width <= width * OVERSIZE_TOLERANCE) return jpeg

  try {
    return await deps.runner.convert(snapshotResizeArgs(width), jpeg)
  } catch (err) {
    log.warn(`${camera.name}: snapshot downscale failed, sending the original: ${errorMessage(err)}`)
    return jpeg
  }
}

/** ffmpeg arguments for JPEG on stdin -> JPEG on stdout, scaled to `width` (height follows, kept even). */
export function snapshotResizeArgs(width: number): string[] {
  return ['-hide_banner', '-loglevel', 'error', '-i', 'pipe:0', '-vf', `scale=${width}:-2`, '-frames:v', '1', '-f', 'mjpeg', 'pipe:1']
}

/** Dimensions from the first JPEG start-of-frame marker, or undefined if `buf` is not a parsable JPEG. */
export function jpegSize(buf: Buffer): { width: number; height: number } | undefined {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return undefined
  let i = 2
  while (i + 4 <= buf.length) {
    if (buf[i] !== 0xff) return undefined
    const marker = buf[i + 1]!
    if (marker === 0xff) {
      i++ // fill byte
      continue
    }
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      i += 2 // standalone markers carry no length
      continue
    }
    if (marker === 0xd9 || marker === 0xda) return undefined // end of image / start of scan before any frame header
    const length = buf.readUInt16BE(i + 2)
    const isFrameHeader = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc
    if (isFrameHeader) {
      if (i + 9 > buf.length) return undefined
      const height = buf.readUInt16BE(i + 5)
      const width = buf.readUInt16BE(i + 7)
      return width > 0 && height > 0 ? { width, height } : undefined
    }
    i += 2 + length
  }
  return undefined
}
