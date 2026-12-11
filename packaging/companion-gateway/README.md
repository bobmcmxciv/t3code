# T3 Companion Gateway

Self-hosted Bun HTTP/WebSocket sidecar gateway and management portal for T3 Code. Unifies multi-machine reverse tunnels (Chisel, restricted OpenSSH, and outbound 443 WSS `node-link`), multi-user RBAC isolation, unified token usage accounting, Web Push (VAPID), mobile/desktop pairing, optional voice services, and self-hosted T3 static/release endpoints (`/t3/*`).

> Client/satellite node scripts (`node-link-agent.mjs`, `onboard-macos.sh`, `onboard-windows.ps1`, `node-heartbeat.ts`, etc.) live in [`../companion-node/`](../companion-node/).

## Quick Start

1. Install dependencies with Bun:

   ```bash
   cd packaging/companion-gateway
   bun install
   ```

2. Create runtime configuration under your data directory (default `./data`, or set `COMPANION_DATA_DIR`):

   ```bash
   mkdir -p data
   cp config.example/companion.env.example data/companion.env
   cp config.example/environments.example.json data/environments.json
   ```

3. Edit `data/companion.env` (set `COMPANION_PUBLIC_URL`, `COMPANION_LISTEN_HOST`, optional tunnel bootstrap settings, and API keys) and `data/environments.json` (declare your admin and user T3 environments).

4. Start the gateway:

   ```bash
   bun run start
   ```

5. Run checks:

   ```bash
   bun test
   bun run typecheck
   ```

## Layout

- `src/server.ts` — Main Bun HTTP/WS server, per-host `<envId>.<publicHost>` subdomain passthrough, RBAC, Portal/Admin APIs, and fleet watcher
- `src/config.ts` — Environment loader (`data/environments.json`, `data/companion.env`, `data/env-tokens.json`)
- `src/auth.ts` — Scrypt + SHA-256 session & API token authentication (plus optional legacy HAPI store adapter)
- `src/store.ts` — SQLite state (`companion-state.sqlite`: bindings, briefings, usage ledger, push subscriptions, CLI grants, audit events)
- `src/proxy.ts` — HTTP/WS reverse proxy with CSP rewriting and edge static asset caching
- `src/nodeLink.ts` — Outbound 443 WSS multiplexed reverse-proxy hub (`/_portal/api/node-link`) paired with `../companion-node/node-link-agent.mjs`
- `src/portalUi.ts` — Login, User Status Panel (`/_portal/`), and Admin Console (`/_admin/`)
- `src/t3Services.ts` — Self-hosted `/t3/*` release index, installers, schema, and model manifest endpoints
- `src/assetCache.ts` & `src/staticEdgeCache.ts` — Disk/memory revalidating asset & static edge caches
- `src/machines.ts`, `src/t3Client.ts`, `src/webClient.ts`, `src/push.ts`, `src/briefing.ts`, `src/voice.ts`, `src/hapiLegacy.ts` — Supporting services
- `scripts/` — Server/admin operations scripts (`usage-collector.ts`, `run-briefing.ts`, `sync-cli-grants.ps1`, `install-omp-auth-broker.ps1`, `share-project-threads.ts`, `touch-shared-threads.ts`, `import-hapi-usage.ts`, `import-host-history.ts`, `configure-satellite-node.ts`)
- `config.example/` — Example `environments.example.json` and `companion.env.example` templates (real config files and runtime data are gitignored)
