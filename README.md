# homekit-protect

A native HomeKit bridge for UniFi Protect. One HAP bridge, one pairing, and every Protect camera shows up in Apple Home with live
view, snapshots, motion, occupancy and smart-detect sensors. It also exposes the doorbell (ring, message switches, two-way
audio), the UP Chime, UP Sense window/door sensors, Protect liveviews as scenes, and optional camera operating-mode controls.

It talks to Protect directly (`unifi-protect`) and to HomeKit through HAP-NodeJS, so there is no Homebridge in between. It runs as
a single container and was built as a replacement for `homebridge-unifi-protect`, whose approach to the RTP pipeline it follows.

* Live views are re-encoded by default with the profile and level HomeKit asks for (copying the camera stream is opt-in per
  camera); transcodes are CPU libx264 and capped.
* Never hammers your UDM: logins are rationed and survive restarts (see "UDM login safety").
* Optional status JSON on `GET /health` and, if you run a broker, MQTT.

## Quick start

```bash
cp .env.example .env                       # fill in PROTECT_HOST, the Protect user, HOMEKIT_PIN, HOMEKIT_USERNAME, HOMEKIT_BIND
cp docker-compose.example.yml docker-compose.yml
docker compose up -d
```

Then in the Home app: **Add Accessory → More options**, pick the bridge (or enter `HOMEKIT_PIN`). Host networking is required
(mDNS). The first discovery after a restart can take a few minutes; if adding spins, wait and retry once rather than adding
repeatedly.

Build locally instead of pulling the image: `docker build -t homekit-protect .`

Releases are published to `ghcr.io/thehammer/homekit-protect` when a `vX.Y.Z` tag is pushed.

## Runtime decisions

| | |
|---|---|
| Runtime | Node >= 22.20, not Bun. `node src/index.ts` runs the TypeScript directly (type stripping): no enums, no parameter properties, no `namespace`, `import type` for types, explicit `.ts` import extensions. |
| Tests | `node --test` (`npm test` in this directory). **Bun cannot import `@homebridge/hap-nodejs`**: it asserts that `chacha20-poly1305` is available from `crypto`, which Bun does not report. This package therefore uses `node:test`, with test files named `*.node-test.ts` so a Bun test run does not pick them up. |
| HAP | `@homebridge/hap-nodejs` **2.3.1**. homebridge 2.5.1 (latest) pins 2.3.1, and it is the newest stable 2.x; homebridge-unifi-protect itself does not pin hap-nodejs. Bump together with a re-run of the hardware checklist. |
| undici | **8.14.0**, exact-pinned as a direct dependency. `src/protect/gated-dispatcher.ts` (the login-safety choke point) imports it, so it must not rely on npm/bun hoisting it from `unifi-protect`. It must stay on the same major as the version `unifi-protect` pins, or the dispatcher API won't match; bump both together. |
| Protect protocol | `unifi-protect` 5.7.2, used only from `src/protect/source.ts`. |
| ffmpeg | `ffmpeg-for-homebridge` 2.2.2: static build with `libfdk_aac` (AAC-ELD). No NVENC; transcoding is CPU libx264, capped. |

## Layout

```
src/index.ts                  wiring only (config, source, runner, signals)
src/app.ts                    startApp(): the testable main; never throws because of Protect trouble
src/config.ts                 Zod-validated env + /config/homekit-protect.json
src/health.ts                 GET /health
src/protect/types.ts          ProtectSource interface + domain types (the test boundary)
src/protect/source.ts         real ProtectSource over unifi-protect
src/protect/login-gate.ts     login safety (persisted, see below)
src/protect/gated-dispatcher.ts  undici interceptor that puts the gate in front of POST /api/auth/login
src/protect/queue.ts          concurrency-1 FIFO for our REST calls
src/protect/snapshot-cache.ts 15 s snapshot cache
src/protect/realtime.ts       unifi-protect realtime events -> domain ProtectUpdate (malformed events logged, never thrown)
src/hap/identity.ts           accessory UUID namespace (HOMEKIT_UUID_NAMESPACE)
src/hap/bridge.ts             bridge + reconcile (add / rename / remove cameras without a restart), applyUpdate()
src/hap/camera-accessory.ts   one camera: streaming controller + faults
src/hap/doorbell-accessory.ts ring (debounced) + LCD message switches for a doorbell camera
src/hap/chime-accessory.ts    UP Chime: volume Lightbulb + play switches
src/hap/camera-sensors.ts     motion, occupancy, smart-detect, motion switch, tamper, ambient light
src/hap/camera-controls.ts    opt-in recording-mode and status-light switches
src/hap/liveview-accessories.ts  liveview scenes: security system + switches
src/hap/motion-switch-store.ts  persisted "Motion Events" switch state (/data/motion-switch.json)
src/media/channel-select.ts   which Protect channel feeds a live view, and when to transcode (pure)
src/media/ffmpeg-args.ts      SRTP ffmpeg arguments (pure)
src/media/ffmpeg-runner.ts    spawn boundary (live views, plus one-shot convert for snapshot downscaling)
src/media/resolutions.ts      resolutions advertised to HomeKit per camera
src/media/snapshot.ts         one snapshot fetch; ffmpeg downscale only if Protect ignored the size
src/media/stream-delegate.ts  HAP CameraStreamingDelegate
src/media/talkback.ts         two-way audio relay: UDP return port -> ffmpeg (AAC-ELD decode) -> Protect talkback channel
src/media/ports.ts            UDP return-port allocator
```

## UDM login safety

The UDM Pro allows roughly 2 logins per 10-15 minutes and a failed one resets the window. `unifi-protect` 5.7.2
logs in on `connect()` **and silently re-logs in whenever any request meets a 401** (`AuthSession.reauthenticate`,
wired as the transport's `onUnauthorized`; it cannot be disabled). Every login is a `POST /api/auth/login` on the
undici dispatcher we inject, so `LoginGate` sits in that dispatcher: it decides about the first login and every
automatic re-login alike.

* after a failed attempt (or one that never settled, i.e. a crash mid-login): nothing for 30 minutes
* at most 2 attempts in any rolling 30 minutes, whatever the outcome
* one attempt in flight at a time
* state persists in `/data/login-state.json`, so a restarting container cannot become a login loop
* an attempt that never reached the controller (`ECONNREFUSED`, `ENOTFOUND`, `EHOSTUNREACH`, `ENETUNREACH`) is
  forgotten rather than counted, so a UDM reboot does not cost 30 minutes of cooldown
* the dispatcher uses one connection, which serialises the library's own REST calls (bootstrap refresh etc.);
  our calls go through `SerialQueue` as well. There is no `Promise.all` in `src/` (enforced by a test).
* when Protect is unavailable the process stays up: accessories read as "No Response", `/health` reports
  `protect: "cooldown" | "auth_failed" | "unreachable"`, bootstrap is retried (30 s; after the cooldown; 6 h for bad
  credentials). The last known camera list is cached in `/data/cameras.json` so a restart while the UDM is down
  still publishes the bridge with faulted cameras.

Never run this service against the real UDM from a laptop; tests use a mock `ProtectSource`.

## Configuration

Environment (see `.env.example`): `PROTECT_HOST`, `HOMEKIT_PROTECT_USERNAME`, `HOMEKIT_PROTECT_PASSWORD`,
`PROTECT_VERIFY_TLS` (default false: the UDM certificate is self-signed on the LAN), `HOMEKIT_PIN` (`XXX-XX-XXX`),
`HOMEKIT_USERNAME` (bridge id, MAC style), `HOMEKIT_PORT` (51830), `HOMEKIT_BIND` (LAN IP), `HEALTH_PORT` (5057),
`DATA_DIR` (`/data`), `HOMEKIT_BRIDGE_NAME` (default `Protect Bridge`), `HOMEKIT_UUID_NAMESPACE` (default `homekit-protect`),
`HOMEKIT_MQTT_PASSWORD` (empty disables the MQTT status topic), `HOMEKIT_MQTT_HOST` / `HOMEKIT_MQTT_PORT` (default
`127.0.0.1` / `1883`).

**`HOMEKIT_UUID_NAMESPACE` is identity, not a label.** Every accessory UUID is derived from it, and Home keys rooms, names and
automations on those UUIDs. Choose it once. Changing it on a paired bridge makes HomeKit treat every accessory as new. The default
suits a fresh install; set it explicitly (for example to the value an earlier setup used) if you are replacing a bridge and want
HomeKit to recognise its accessories.

Optional JSON file at `/config/homekit-protect.json` (or `HOMEKIT_PROTECT_CONFIG`; see `homekit-protect.example.json`): `enabledDevices`
(camera names, MACs or Protect ids; empty or absent exposes everything), `cameras.<name>.{hidden,maxWidth,forceTranscode,motionSwitch,recordingSwitches,statusLightSwitch}`,
`liveviewPrefix` (default `Protect-`), `sceneOnMode` (`detections` default, or `always`), `maxTranscodes` (default 4),
`motionSwitch` (default false), `motionResetSeconds` (default 30), `occupancyTimeoutSeconds` (default 300).
`recordingSwitches` and `statusLightSwitch` write to Protect, so they default off.

## Services per camera

| Service | When | Driven by |
|---|---|---|
| MotionSensor ("<camera> Motion") | always | realtime `motionDetected` / `isMotionDetected` patches; clears when Protect says motion ended, or `motionResetSeconds` after the last event |
| OccupancySensor | always | occupied on any motion or smart detect, clears `occupancyTimeoutSeconds` after the last one |
| MotionSensor `smartDetect.<type>` | per type in `featureFlags.smartDetectTypes` that is person, vehicle, animal or package | realtime `smartDetect`; clears `motionResetSeconds` after the last event |
| Switch "Motion Events" | `motionSwitch` on (global or per camera) | off = motion, smart and occupancy events are ignored; persisted per MAC |
| `StatusTampered` on the motion sensor | `featureFlags.hasTamperDetection` | realtime `tamperDetected`; clears after 60 s |
| LightSensor | `featureFlags.hasLuxCheck` | on-demand `camera.lux()` through the REST queue, cached 60 s |

A rename in Protect changes the HomeKit names but not the accessory UUID (derived from the MAC). Cameras added to or
removed from Protect appear and disappear without a restart. An offline camera (or Protect being unavailable) makes every
sensor read fail with a communication error, which the Home app shows as "No Response".

## Services per UP Sense

One accessory per sensor in bootstrap (`src/hap/sensor-accessory.ts`), UUID from the MAC. Values come from bootstrap,
then a realtime `devicePatched` for the sensor (mapped to a full-state `sensor` update; patches that change nothing we
expose are dropped).

| Service | When | Driven by |
|---|---|---|
| ContactSensor | always | `isOpened` (open = `CONTACT_NOT_DETECTED`; no report yet = closed) |
| `StatusTampered` on the contact sensor | always | a new `tamperingDetectedAt`; clears after 60 s; an old tamper at startup is ignored |
| TemperatureSensor | always | `stats.temperature.value` (deg C, clamped -270..100) |
| HumiditySensor | always | `stats.humidity.value` (clamped 0..100) |
| LightSensor | always | `stats.light.value` (lux, clamped 0.0001..100000) |
| Battery | always | `batteryStatus.percentage` -> BatteryLevel; `batteryStatus.isLow` -> StatusLowBattery; not chargeable |
| MotionSensor | `motionSettings.isEnabled` | `isMotionDetected`; added/removed live as the setting changes |

No reading from Protect (`null`) keeps the last value. An offline sensor, or Protect being unavailable, fails every read
with a communication error ("No Response"). Sensors are in the offline cache (`cameras.json`) so a restart while Protect
is down still publishes them. `enabledDevices` / `cameras.*` config filter cameras only; sensors are always exposed.

## Liveview scenes and camera controls

The convention lives in Protect, as in homebridge-unifi-protect.
Liveviews named `Protect-Away`, `Protect-Home`, `Protect-Night`, `Protect-Off` become ONE "Protect" security system;
any other `Protect-<Name>` becomes a switch named `Protect-<Name>` (accessory name is the full liveview name).
Liveviews without the prefix ("Default", "Back Yard") are ignored. To pick a different prefix, set `liveviewPrefix`;
An explicit name-to-scene mapping in the config file is not built.

| You do in Home | Written to Protect (one PATCH per camera, in order) |
|---|---|
| Security system -> Away / Home / Night | `recordingSettings.mode = sceneOnMode` on the cameras of that liveview only (cameras already there are skipped) |
| Security system -> Off | `mode = never` on the cameras of every state liveview |
| Scene switch on / off | `sceneOnMode` / `never` on that liveview's cameras |

* The first failed PATCH stops the sequence (remaining cameras are left alone) and the scene reports a fault
  (`StatusFault` on the security system, "No Response" on a switch) until a later write succeeds or Protect shows the
  requested state. Scenes never write while Protect is unavailable.
* Shown state comes from the cameras' realtime config, never from the request: a scene is "on" when every camera in its
  liveview records (`mode != never`).
* Liveviews added, renamed or removed in Protect reconcile live. Writes need a Protect role that can edit cameras (Full Management).
* Per camera, opt in with `cameras.<name>.recordingSwitches` (three exclusive switches: Always / Detections / Never) and
  `statusLightSwitch`. Both default off because they write to Protect.

## Doorbell, chime and two-way audio

* **Ring.** A camera with `featureFlags.isDoorbell` (Front Door, G4 Doorbell) is built with hap-nodejs' `DoorbellController`
  (Doorbell service as primary, plus the usual streaming service). A realtime `doorbellRing` becomes one
  `ProgrammableSwitchEvent` SINGLE_PRESS; further rings within 2 s are dropped (`RING_DEBOUNCE_MS`).
* **Doorbell messages.** One Switch per LCD message in `nvr.doorbellSettings.allMessages` ("Do not disturb", "Leave package
  at door", custom ones). On sets the message (one queued `camera.update({ lcdMessage })`), Off clears it
  (`lcdMessage: {}`). The switches show what Protect reports (the next realtime packet), not what was written.
* **Chime.** One accessory per UP Chime: a Lightbulb whose Brightness is the ring volume 0-100 (On = volume > 0; turning it
  on restores the last non-zero volume, default 50) and two momentary Switches, "Play Chime" (ringtone) and "Play Buzzer".
  Volume is written to the chime's `volume` and to every `ringSettings` entry, since Protect plays a doorbell's ring at the
  per-camera setting.
* **Two-way audio.** Advertised only for cameras with `featureFlags.hasSpeaker` (Loft, Hiro's Room, Front Door). The Home
  app's AAC-ELD arrives on the audio return port we announce. `TalkbackRelay` accepts only RTP version 2 datagrams from
  the controller address of that session (anything else on the LAN cannot open a talkback channel), drops the RTCP
  multiplexed on that port,
  and on the first RTP packet opens the Protect talkback channel (`camera.talkback({ audio: 'aac' })`) and an ffmpeg that
  reads an SDP on stdin (libfdk_aac decode), encodes ADTS AAC at the camera's talkback rate and pipes it to the channel.
  Nothing is opened until the user speaks. It never retries; when Protect is down it ends quietly (ffmpeg killed, socket and
  ports released) and the live view keeps playing. There is no echo cancellation.

## Behaviour notes

* The camera's codec decides how a live view is built: H.264 and HEVC sources are both re-encoded to what HomeKit asked for; the
  optional per-camera copy mode passes H.264 through and, for 1080p copies, rewrites the declared level to 4.0 (HomeKit's maximum)
  without re-encoding.
* Services are created from the camera's feature flags when its accessory is built and re-evaluated whenever Protect reports a
  change; advertised stream resolutions are fixed when the accessory is built (a restart picks up channel changes).
* First start of a live view waits for a keyframe; there is no keyframe buffer.

## Operations

**Ports.** HAP `51830` (`HOMEKIT_PORT`, TCP + mDNS, host network), health `5057` (`GET /health`, always 200 while the process lives).

**Status surfaces.**
* `GET /health`: `{status, protect:{state,cooldownSeconds}, hap:{paired,port}, accessories, accessoriesNotResponding, activeStreams}`.
  `status` is `ok` only while Protect is connected.
* MQTT (optional): the same JSON, retained, on `home/homekit/protect/status`, on change and every 60 s, as broker user `homekit`.
  A missing broker never affects HomeKit. Give the account write access to `home/homekit/#` only.

**Backups.** The data volume holds the HomeKit pairings (`/data/persist`) and the login cooldown (`/data/login-state.json`).
Losing the pairings means re-pairing and rebuilding rooms and automations; back the volume up.

**Pairing reset.** Remove the bridge from Apple Home, stop the container, delete `/data/persist` in the volume
(for example `docker run --rm -v <volume>:/data alpine rm -rf /data/persist`), start it and pair again with `HOMEKIT_PIN`.
Keep `/data/login-state.json`: it is the login cooldown.

**Restarts.** Every start performs one UniFi login, and the gate allows at most two per 30 minutes. Restarting more often than
that puts the bridge into a cooldown during which every camera shows "No Response" until it ends (it recovers by itself).

## Migrating from homebridge-unifi-protect

1. List the Home automations and scenes that reference the old cameras, doorbell or sensors, and note their rooms.
2. Remove the old bridge from Home, or disable the plugin. Keep it for a couple of weeks as a rollback.
3. Pair this bridge (`HOMEKIT_PIN`), assign rooms and rebuild the automations from your list.
4. Check the doorbell ring on iPhone **and** Apple TV, a live view on each camera, the sensors and scenes, and remote access.
5. Reboot the UDM, then the host, and confirm there is no re-pairing and accessories recover within a couple of minutes.

## Attribution

`src/media/ffmpeg-args.ts` follows the RTP/SRTP argument shape used by homebridge-unifi-protect
(ISC, hjdhjd, v8.5.1). No code is copied from homebridge-plugin-utils.
