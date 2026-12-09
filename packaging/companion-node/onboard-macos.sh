#!/usr/bin/env bash
set -euo pipefail

ENV_ID="${1:-}"
GATEWAY_URL="${T3_GATEWAY_URL:-https://t3.bobmcmxciv.xin}"
GATEWAY_URL="${GATEWAY_URL%/}"
GATEWAY_TOKEN="${T3_GATEWAY_TOKEN:-}"
LOCAL_PORT="${T3_LOCAL_PORT:-3773}"
TRANSPORT="${T3_TRANSPORT:-node-link}"
INSTALL_ROOT="${HOME}/.t3-companion"
BIN_DIR="${INSTALL_ROOT}/bin"
BASE_DIR="${INSTALL_ROOT}/state"
LOG_DIR="${INSTALL_ROOT}/logs"
BACKUP_DIR="${INSTALL_ROOT}/backups"

if [ -z "$ENV_ID" ]; then
  echo "Usage: onboard-macos.sh <envId>" >&2
  exit 1
fi
ENV_ID="$(echo "$ENV_ID" | tr '[:upper:]' '[:lower:]')"
TRANSPORT="$(echo "$TRANSPORT" | tr '[:upper:]' '[:lower:]')"

if [ -z "$GATEWAY_TOKEN" ] && [ -f "${HOME}/.hapi/settings.json" ]; then
  GATEWAY_TOKEN="$(python3 -c "import json, os; print(json.load(open(os.path.expanduser('~/.hapi/settings.json'))).get('cliApiToken', '').strip())" 2>/dev/null || true)"
fi
if [ -z "$GATEWAY_TOKEN" ]; then
  echo "Missing T3_GATEWAY_TOKEN and no cliApiToken in ~/.hapi/settings.json" >&2
  exit 1
fi

xml_escape() {
  python3 -c 'import sys, xml.sax.saxutils as x; sys.stdout.write(x.escape(sys.argv[1]))' "$1"
}

resolve_node_runtime() {
  local candidate=""
  for cmd in node bun; do
    if candidate="$(command -v "$cmd" 2>/dev/null)" && [ -x "$candidate" ]; then
      printf '%s' "$candidate"
      return 0
    fi
  done
  for p in /opt/homebrew/bin/node /usr/local/bin/node "${HOME}/.bun/bin/bun" /opt/homebrew/bin/bun /usr/local/bin/bun; do
    if [ -x "$p" ]; then
      printf '%s' "$p"
      return 0
    fi
  done
  if [ -d "${HOME}/.nvm/versions/node" ]; then
    candidate="$(ls -1d "${HOME}/.nvm/versions/node"/*/bin/node 2>/dev/null | sort -V | tail -n 1 || true)"
    if [ -n "$candidate" ] && [ -x "$candidate" ]; then
      printf '%s' "$candidate"
      return 0
    fi
  fi
  return 1
}

build_user_path() {
  local raw="${PATH:-/usr/bin:/bin:/usr/sbin:/sbin}"
  local extra="${BIN_DIR}:${HOME}/.local/bin:${HOME}/.bun/bin:/opt/homebrew/bin:/opt/homebrew/sbin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
  local node_bin=""
  if node_bin="$(resolve_node_runtime 2>/dev/null || true)" && [ -n "$node_bin" ]; then
    extra="$(dirname "$node_bin"):${extra}"
  fi
  python3 - "$raw" "$extra" <<'PY'
import sys
seen = []
for part in (sys.argv[1] + ":" + sys.argv[2]).split(":"):
    p = part.strip()
    if p and p not in seen:
        seen.append(p)
sys.stdout.write(":".join(seen))
PY
}

mkdir -p "$BIN_DIR" "$BASE_DIR" "$LOG_DIR" "$BACKUP_DIR" "${HOME}/Library/LaunchAgents"
printf '%s' "$GATEWAY_TOKEN" > "${INSTALL_ROOT}/token"
chmod 600 "${INSTALL_ROOT}/token"
printf '%s' "$GATEWAY_URL" > "${INSTALL_ROOT}/gateway_url"

echo "[1/6] Fetching bootstrap config for ${ENV_ID}..."
BOOT_JSON="$(curl -fsSL -H "Authorization: Bearer ${GATEWAY_TOKEN}" "${GATEWAY_URL}/_portal/api/admin/node-bootstrap?envId=${ENV_ID}")"
ECS_PORT="$(echo "$BOOT_JSON" | python3 -c "import sys,json; print(json.load(sys.stdin)['port'])")"
if [ "$TRANSPORT" = "ssh" ]; then
  SSH_USER="$(echo "$BOOT_JSON" | python3 -c "import sys,json; print(json.load(sys.stdin)['sshUser'])")"
  SSH_HOST="$(echo "$BOOT_JSON" | python3 -c "import sys,json; print(json.load(sys.stdin)['sshHost'])")"
  SSH_PORT="$(echo "$BOOT_JSON" | python3 -c "import sys,json; print(json.load(sys.stdin)['sshPort'])")"
  echo "$BOOT_JSON" | python3 -c "import sys,json; open(sys.argv[1],'w').write(json.load(sys.stdin)['sshPrivateKey'])" "${INSTALL_ROOT}/tunnel.key"
  chmod 600 "${INSTALL_ROOT}/tunnel.key"
  echo "  ECS port=${ECS_PORT} via OpenSSH ${SSH_USER}@${SSH_HOST}"
else
  echo "  ECS port=${ECS_PORT} via native 443 WSS node-link"
fi

echo "[2/6] Installing hardened t3 through the gateway's checksum-verified installer..."
# Never reuse a t3 found on PATH: it may be an official build that phones home.
T3_VERSION="$(curl -fsSL "${GATEWAY_URL}/t3/releases/meta/latest" | python3 -c "import sys,json; print(json.load(sys.stdin)['version'])")"
curl -fsSL --retry 3 -o "${INSTALL_ROOT}/install-t3.sh" "${GATEWAY_URL}/t3/install.sh"
T3CODE_HOME="${INSTALL_ROOT}/t3home" T3CODE_INSTALL_BIN_DIR="$BIN_DIR" \
  T3CODE_RELEASE_BASE_URL="${GATEWAY_URL}/t3/releases" T3CODE_VERSION="$T3_VERSION" \
  sh "${INSTALL_ROOT}/install-t3.sh"
T3_BIN="${INSTALL_ROOT}/t3home/runtime/versions/${T3_VERSION}/t3"
[ -x "$T3_BIN" ] || { echo "Failed to locate the installed t3 at ${T3_BIN}" >&2; exit 1; }
echo "  t3: ${T3_BIN} ($("$T3_BIN" --version 2>&1 || true))"

# Detect if port 3773 is already held by T3 Desktop; if so use port 3775 or reuse existing base-dir
EXISTING_T3="0"
if curl -fsS "http://127.0.0.1:${LOCAL_PORT}/api/auth/session" >/dev/null 2>&1; then
  if [ -d "${HOME}/.t3" ]; then
    BASE_DIR="${HOME}/.t3"
    EXISTING_T3="1"
    echo "  Reusing active T3 Desktop on port ${LOCAL_PORT} (base-dir: ${BASE_DIR})"
  else
    LOCAL_PORT="3775"
    echo "  Port 3773 busy; launching dedicated companion t3 serve on port ${LOCAL_PORT}"
  fi
fi

echo "[3/6] Installing LaunchAgents for t3 serve & ${TRANSPORT} transport..."
SERVE_PLIST="${HOME}/Library/LaunchAgents/com.t3companion.serve.${ENV_ID}.plist"
CHISEL_PLIST="${HOME}/Library/LaunchAgents/com.t3companion.chisel.${ENV_ID}.plist"
TUNNEL_PLIST="${HOME}/Library/LaunchAgents/com.t3companion.tunnel.${ENV_ID}.plist"
NODELINK_PLIST="${HOME}/Library/LaunchAgents/com.t3companion.nodelink.${ENV_ID}.plist"
USER_PATH="$(build_user_path)"
USER_PATH_XML="$(xml_escape "$USER_PATH")"

launchctl unload "$CHISEL_PLIST" 2>/dev/null || true
rm -f "$CHISEL_PLIST"
pkill -f "172\.17\.0\.1:${ECS_PORT}:" 2>/dev/null || true
launchctl unload "$SERVE_PLIST" 2>/dev/null || true

if [ "$EXISTING_T3" = "0" ]; then
cat > "$SERVE_PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>com.t3companion.serve.${ENV_ID}</string>
  <key>ProgramArguments</key><array>
    <string>${T3_BIN}</string><string>serve</string><string>--port</string><string>${LOCAL_PORT}</string><string>--base-dir</string><string>${BASE_DIR}</string>
  </array>
  <key>EnvironmentVariables</key><dict>
    <key>PATH</key><string>${USER_PATH_XML}</string>
    <key>T3CODE_TELEMETRY_ENABLED</key><string>false</string>
    <key>T3CODE_OTEL_SDK_DISABLED</key><string>true</string>
    <key>T3CODE_MODEL_MANIFEST_URL</key><string>${GATEWAY_URL}/t3/model-manifest.json</string>
    <key>T3CODE_RELEASE_BASE_URL</key><string>${GATEWAY_URL}/t3/releases</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>5</integer>
  <key>StandardOutPath</key><string>${LOG_DIR}/t3-serve.log</string>
  <key>StandardErrorPath</key><string>${LOG_DIR}/t3-serve.err.log</string>
</dict></plist>
EOF
  launchctl load -w "$SERVE_PLIST"
fi

if [ "$TRANSPORT" = "ssh" ]; then
  launchctl unload "$NODELINK_PLIST" 2>/dev/null || true
  rm -f "$NODELINK_PLIST"
cat > "$TUNNEL_PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>com.t3companion.tunnel.${ENV_ID}</string>
  <key>ProgramArguments</key><array>
    <string>/usr/bin/ssh</string>
    <string>-N</string><string>-T</string>
    <string>-o</string><string>StrictHostKeyChecking=accept-new</string>
    <string>-o</string><string>UserKnownHostsFile=${INSTALL_ROOT}/known_hosts</string>
    <string>-o</string><string>ServerAliveInterval=15</string>
    <string>-o</string><string>ServerAliveCountMax=3</string>
    <string>-o</string><string>ExitOnForwardFailure=yes</string>
    <string>-i</string><string>${INSTALL_ROOT}/tunnel.key</string>
    <string>-R</string><string>172.17.0.1:${ECS_PORT}:127.0.0.1:${LOCAL_PORT}</string>
    <string>-p</string><string>${SSH_PORT}</string>
    <string>${SSH_USER}@${SSH_HOST}</string>
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>5</integer>
  <key>StandardOutPath</key><string>${LOG_DIR}/t3-tunnel.log</string>
  <key>StandardErrorPath</key><string>${LOG_DIR}/t3-tunnel.err.log</string>
</dict></plist>
EOF
  launchctl unload "$TUNNEL_PLIST" 2>/dev/null || true
  launchctl load -w "$TUNNEL_PLIST"
else
  NODE_BIN="$(resolve_node_runtime || true)"
  if [ -z "$NODE_BIN" ] || [ ! -x "$NODE_BIN" ]; then
    echo "Neither node nor bun was found; install Node.js >=18 or Bun, or re-run with T3_TRANSPORT=ssh" >&2
    exit 1
  fi
  AGENT_PATH="${INSTALL_ROOT}/node-link-agent.mjs"
  PID_FILE="${INSTALL_ROOT}/node-link-${ENV_ID}.pid"
  curl -fsSL --retry 3 -H "Authorization: Bearer ${GATEWAY_TOKEN}" \
    -o "$AGENT_PATH" "${GATEWAY_URL}/_portal/downloads/node-link-agent.mjs"
  if [ -f "$TUNNEL_PLIST" ]; then
    launchctl unload "$TUNNEL_PLIST" 2>/dev/null || true
    mv -f "$TUNNEL_PLIST" "${BACKUP_DIR}/com.t3companion.tunnel.${ENV_ID}.plist.bak-nodelink"
  fi
cat > "$NODELINK_PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>com.t3companion.nodelink.${ENV_ID}</string>
  <key>ProgramArguments</key><array>
    <string>${NODE_BIN}</string>
    <string>${AGENT_PATH}</string>
    <string>--env</string><string>${ENV_ID}</string>
    <string>--local-port</string><string>${LOCAL_PORT}</string>
    <string>--url</string><string>${GATEWAY_URL}</string>
    <string>--log-file</string><string>${LOG_DIR}/node-link.log</string>
    <string>--pid-file</string><string>${PID_FILE}</string>
  </array>
  <key>EnvironmentVariables</key><dict>
    <key>PATH</key><string>${USER_PATH_XML}</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>5</integer>
  <key>StandardOutPath</key><string>${LOG_DIR}/node-link.stdout.log</string>
  <key>StandardErrorPath</key><string>${LOG_DIR}/node-link.err.log</string>
</dict></plist>
EOF
  launchctl unload "$NODELINK_PLIST" 2>/dev/null || true
  launchctl load -w "$NODELINK_PLIST"
fi

for i in $(seq 1 30); do
  if curl -fsS "http://127.0.0.1:${LOCAL_PORT}/api/auth/session" >/dev/null 2>&1; then
    break
  fi
  sleep 1
done

echo "[4/6] Issuing 365d T3 session token & registering on ECS..."
T3_TOK="$("$T3_BIN" auth session issue --base-dir "$BASE_DIR" --ttl 365d --label "ecs-${ENV_ID}" --json | python3 -c "import sys,json; print(json.load(sys.stdin)['token'])")"
T3_ENV_ID="$(curl -fsS -H "Authorization: Bearer ${T3_TOK}" "http://127.0.0.1:${LOCAL_PORT}/.well-known/t3/environment" 2>/dev/null | python3 -c "import sys,json; print(json.load(sys.stdin).get('environmentId',''))" 2>/dev/null || true)"
curl -fsSL -X POST -H "Authorization: Bearer ${GATEWAY_TOKEN}" -H "Content-Type: application/json" \
  -d "{\"envId\":\"${ENV_ID}\",\"token\":\"${T3_TOK}\",\"environmentId\":\"${T3_ENV_ID}\"}" \
  "${GATEWAY_URL}/_portal/api/admin/register-env-token"
echo ""

echo "[5/6] Installing 2-minute telemetry heartbeat (Python metrics + curl HTTPS)..."
command -v curl > "${INSTALL_ROOT}/curl_bin"
cat > "${INSTALL_ROOT}/heartbeat.py" <<'PYEOF'
import json, os, platform, shutil, socket, subprocess, time

ROOT = os.path.expanduser("~/.t3-companion")
ENV_ID = open(os.path.join(ROOT, "env_id")).read().strip()
TOKEN = open(os.path.join(ROOT, "token")).read().strip()
T3_VERSION = open(os.path.join(ROOT, "t3_version")).read().strip()
GATEWAY_URL_FILE = os.path.join(ROOT, "gateway_url")
GATEWAY_URL = (
    open(GATEWAY_URL_FILE).read().strip().rstrip("/")
    if os.path.isfile(GATEWAY_URL_FILE)
    else "https://t3.bobmcmxciv.xin"
)
URL = f"{GATEWAY_URL}/_portal/api/nodes/telemetry"

cpu_count = os.cpu_count() or 1
try:
    load1 = os.getloadavg()[0]
    cpu_pct = round(min(100.0, (load1 / cpu_count) * 100.0), 1)
except Exception:
    cpu_pct = None

mem_tot = mem_used = mem_pct = None
try:
    tot_b = int(subprocess.check_output(["sysctl", "-n", "hw.memsize"]).decode().strip())
    vm = subprocess.check_output(["vm_stat"]).decode()
    page = 16384
    if "page size of " in vm:
        page = int(vm.split("page size of ")[1].split(" ")[0])
    vals = {}
    for line in vm.splitlines():
        if ":" in line:
            k, v = line.split(":", 1)
            v = v.strip().rstrip(".")
            if v.isdigit():
                vals[k.strip()] = int(v)
    used_pages = vals.get("Pages active", 0) + vals.get("Pages wired down", 0) + vals.get("Pages occupied by compressor", 0)
    used_b = used_pages * page
    mem_tot = round(tot_b / 1073741824.0, 1)
    mem_used = round(used_b / 1073741824.0, 1)
    mem_pct = round(min(100.0, (used_b / max(1, tot_b)) * 100.0), 1)
except Exception:
    pass

du = shutil.disk_usage("/")
disk_free = round(du.free / 1073741824.0, 1)
disk_tot = round(du.total / 1073741824.0, 1)

uptime_s = None
try:
    bt = subprocess.check_output(["sysctl", "-n", "kern.boottime"]).decode()
    sec = int(bt.split("sec = ")[1].split(",")[0])
    uptime_s = max(0, int(time.time()) - sec)
except Exception:
    pass

payload = {
    "envId": ENV_ID,
    "host": socket.gethostname(),
    "platform": "darwin",
    "arch": platform.machine(),
    "cpuCount": cpu_count,
    "cpuPercent": cpu_pct,
    "memoryTotalGb": mem_tot,
    "memoryUsedGb": mem_used,
    "memoryPercent": mem_pct,
    "diskFreeGb": disk_free,
    "diskTotalGb": disk_tot,
    "uptimeSeconds": uptime_s,
    "t3Version": "v" + T3_VERSION,
}
curl_path_file = os.path.join(ROOT, "curl_bin")
curl_bin = open(curl_path_file).read().strip() if os.path.isfile(curl_path_file) else "/usr/bin/curl"
# Pass the credential through stdin rather than the process arguments.
curl_config = "header = " + json.dumps("Authorization: Bearer " + TOKEN) + "\n"
r = subprocess.run([
    curl_bin, "--fail", "--silent", "--show-error",
    "--connect-timeout", "10", "--max-time", "20", "--config", "-",
    "--header", "Content-Type: application/json",
    "--data-binary", json.dumps(payload),
    "--output", "/dev/null", "--write-out", "%{http_code}", URL,
], input=curl_config, stdout=subprocess.PIPE, stderr=subprocess.PIPE, universal_newlines=True)
if r.returncode:
    raise SystemExit("[heartbeat] curl failed: " + r.stderr.strip())
print(f"[heartbeat] {ENV_ID} status={r.stdout.strip()} cpu={cpu_pct}% mem={mem_pct}% free={disk_free}GB")
PYEOF
printf '%s' "$ENV_ID" > "${INSTALL_ROOT}/env_id"
printf '%s' "$T3_VERSION" > "${INSTALL_ROOT}/t3_version"
/usr/bin/python3 "${INSTALL_ROOT}/heartbeat.py" || true

HB_PLIST="${HOME}/Library/LaunchAgents/com.t3companion.heartbeat.${ENV_ID}.plist"
cat > "$HB_PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>com.t3companion.heartbeat.${ENV_ID}</string>
  <key>ProgramArguments</key><array>
    <string>/usr/bin/python3</string><string>${INSTALL_ROOT}/heartbeat.py</string>
  </array>
  <key>StartInterval</key><integer>120</integer>
  <key>RunAtLoad</key><true/>
  <key>StandardOutPath</key><string>${LOG_DIR}/heartbeat.log</string>
  <key>StandardErrorPath</key><string>${LOG_DIR}/heartbeat.err.log</string>
</dict></plist>
EOF
launchctl unload "$HB_PLIST" 2>/dev/null || true
launchctl load -w "$HB_PLIST"

echo "ONBOARD_MACOS_OK envId=${ENV_ID} transport=${TRANSPORT} port=${ECS_PORT} localPort=${LOCAL_PORT}"
