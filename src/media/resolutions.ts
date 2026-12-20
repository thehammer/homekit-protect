import type { CameraInfo } from '../protect/types.ts'

/** [width, height, fps], the shape HAP-NodeJS wants for `CameraStreamingOptions.video.resolutions`. */
export type Resolution = [number, number, number]

/** The set every HomeKit client knows how to ask for (mirrors homebridge-unifi-protect's `src/media/resolution.ts`). */
const STANDARD: readonly Resolution[] = [
  [320, 180, 30],
  [320, 240, 15],
  [320, 240, 30],
  [480, 270, 30],
  [480, 360, 30],
  [640, 360, 30],
  [640, 480, 30],
  [1280, 720, 30],
  [1280, 960, 30],
  [1920, 1080, 30],
]

const DEFAULT_MAX_WIDTH = 1920

/**
 * The resolutions advertised to HomeKit for one camera: the standard set plus the camera's own channel sizes up to
 * `maxWidth` (so a G4 Doorbell's 1600x1200 is offered but a 4K channel is not: B6 never streams above 1920 wide).
 */
export function advertisedResolutions(camera: CameraInfo, opts: { maxWidth?: number; wholeMacroblocksOnly?: boolean } = {}): Resolution[] {
  const maxWidth = opts.maxWidth ?? DEFAULT_MAX_WIDTH
  // 16 pixel macroblocks: a height that is not a multiple of 16 (360, 270, 180) needs cropping in the decoder.
  const allowed = (height: number): boolean => !opts.wholeMacroblocksOnly || height % 16 === 0 || height === 1080
  const out: Resolution[] = STANDARD.filter((r) => r[0] <= maxWidth && allowed(r[1]))
  for (const { width, height, fps } of camera.channels) {
    if (width > maxWidth || !allowed(height) || out.some((r) => r[0] === width && r[1] === height)) continue
    out.push([width, height, Math.min(30, fps)])
  }
  return out.sort((a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2])
}
