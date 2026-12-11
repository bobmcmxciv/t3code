# Companion Node Scripts (Client / Satellite Side)

Client-side onboarding, outbound tunnel, telemetry heartbeat, and satellite OMP harness scripts used by macOS and Windows T3 Code nodes connecting to a self-hosted Companion Gateway.

> The central Companion Gateway server lives in [`../companion-gateway/`](../companion-gateway/) with deployment-specific host lists externalized to `data/environments.json` and `data/companion.env`.

## Files

- `onboard-macos.sh` — macOS node onboarding script: installs the hardened `t3` runtime, injects user-space `PATH` into `com.t3companion.serve.<envId>.plist`, configures native outbound 443 WSS `node-link` (`T3_TRANSPORT=node-link`, default, with `KeepAlive` + `ThrottleInterval: 5`; optional `T3_TRANSPORT=ssh` fallback), and schedules a 2-minute telemetry heartbeat using `curl --config -` (passing credentials via stdin to avoid macOS Python LibreSSL TLS issues and CLI argument exposure).
- `onboard-windows.ps1` — Windows node onboarding script with windowless VBS Scheduled Task launchers for `t3 serve`, reverse tunnel, and host telemetry heartbeat.
- `node-link-agent.mjs` — Zero-dependency ESM 443 WSS multiplexed reverse-tunnel agent for Node.js (>=18) and Bun (>=1.0), with wall-clock sleep/wake jump detection for immediate reconnect on laptop resume and clean `pidFile` handoff waiting.
- `install-node-link.ps1` — Windows Scheduled Task installer for `node-link-agent.mjs`.
- `node-heartbeat.ts` — Cross-platform host telemetry reporter (CPU, RAM, disk, uptime, T3 version).
- `omp-pi-shim-satellite.ts` — T3 Pi-driver <-> OMP RPC shim with satellite provider allowlist enforcement, `T3_STATE_DIR`-aligned `patched-ext` cache (`~/.t3-companion/state/tools/omp-pi-shim/patched-ext`), and `OMP_CONFIG_PATH` / `--config` isolation support.
- `satellite-provider-guard.ts` — OMP extension guard blocking direct upstream subscription requests on satellite hosts.
- `refresh-t3-provider.ts` — Local T3 WebSocket RPC helper for triggering `server.refreshProviders`.
