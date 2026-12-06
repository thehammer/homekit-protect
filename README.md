# @maisie/homekit-protect

A native HomeKit bridge for UniFi Protect. One HAP bridge ("Maisie Protect"), one pairing, every Protect camera
exposed as a HomeKit camera. Runs as its own container on Tokyo. This is a service, not a `PluginAction` plugin
(HomeKit is not a REST/AI/dashboard surface), so the Three Surfaces rule does not apply to it.

Status: **W1** (skeleton, pairing, live view for the cameras in `enabledDevices`, default `["Loft"]`).

## Runtime decisions

| | |
|---|---|
| Runtime | Node >= 22.20 (B1), not Bun. `node src/index.ts` runs the TypeScript directly (type stripping): no enums, no parameter properties, no `namespace`, `import type` for types, explicit `.ts` import extensions. |
| Tests | `node --test` (`npm test` in this directory). **Bun cannot import `@homebridge/hap-nodejs`**: it asserts that `chacha20-poly1305` is available from `crypto`, which Bun does not report. Per B1 this package therefore uses `node:test`, and its test files are named `*.node-test.ts` so the repo-wide `bun test` does not discover them. |
| HAP | `@homebridge/hap-nodejs` **2.3.1** (B3). homebridge 2.5.1 (latest) pins 2.3.1, and it is the newest stable 2.x; homebridge-unifi-protect itself does not pin hap-nodejs. Bump together with a re-run of the hardware checklist. |
| undici | **8.14.0**, exact-pinned as a direct dependency. `src/protect/gated-dispatcher.ts` (the login-safety choke point) imports it, so it must not rely on npm/bun hoisting it from `unifi-protect`. It must stay on the same major as the version `unifi-protect` pins, or the dispatcher API won't match; bump both together. |
| Protect protocol | `unifi-protect` 5.7.2 (B2), used only from `src/protect/source.ts`. |
| ffmpeg | `ffmpeg-for-homebridge` 2.2.2 (B4): static build with `libfdk_aac` (AAC-ELD). No NVENC; transcoding is CPU libx264, capped (B6). |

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
src/hap/bridge.ts, camera-accessory.ts
src/media/channel-select.ts   B6 channel choice (pure)
src/media/ffmpeg-args.ts      SRTP ffmpeg arguments (pure)
src/media/ffmpeg-runner.ts    spawn boundary
src/media/stream-delegate.ts  HAP CameraStreamingDelegate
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
`DATA_DIR` (`/data`).

`config/homekit-protect.json` (mounted read-only): `enabledDevices` (camera names, MACs or Protect ids; empty/absent
exposes everything), `cameras.<name>.{hidden,maxWidth,forceTranscode}`, `maxTranscodes` (default 2).

## Attribution

`src/media/ffmpeg-args.ts` follows the RTP/SRTP argument shape used by homebridge-unifi-protect
(ISC, hjdhjd, v8.5.1). No code is copied from homebridge-plugin-utils (B5).
