#!/usr/bin/env node
/**
 * T3 Companion Native Outbound WSS Node Link Agent (Plan A)
 *
 * Zero-dependency ESM script for Node.js (>=18) and Bun (>=1.0).
 * Establishes a standard HTTPS/WSS 443 outbound connection to
 *   wss://t3.bobmcmxciv.xin/_portal/api/node-link?envId=<id>
 * and multiplexes streaming HTTP + WebSocket traffic to local 127.0.0.1:<localPort>
 * using 5-byte binary framing (<=64 KB chunks, zero Base64 overhead).
 *
 * Usage:
 *   node node-link-agent.mjs --env peter-work --local-port 3773
 *   bun  node-link-agent.mjs --env peter-work --local-port 3773
 */
import net from "node:net";
import tls from "node:tls";
import http from "node:http";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const FRAME_HTTP_REQ_META = 0x01;
const FRAME_HTTP_REQ_CHUNK = 0x02;
const FRAME_HTTP_REQ_END = 0x03;
const FRAME_HTTP_REQ_ABORT = 0x04;

const FRAME_HTTP_RES_META = 0x11;
const FRAME_HTTP_RES_CHUNK = 0x12;
const FRAME_HTTP_RES_END = 0x13;
const FRAME_HTTP_RES_ERROR = 0x14;

const FRAME_WS_OPEN = 0x21;
const FRAME_WS_OPENED = 0x22;
const FRAME_WS_TEXT = 0x23;
const FRAME_WS_BIN = 0x24;
const FRAME_WS_CLOSE = 0x25;
const FRAME_WS_ERROR = 0x26;
const FRAME_WS_TEXT_PART = 0x27;
const FRAME_WS_BIN_PART = 0x28;

const FRAME_PING = 0x30;
const FRAME_PONG = 0x31;

const MAX_CHUNK_BYTES = 48 * 1024;
const PING_INTERVAL_MS = 20_000;
const STALE_TIMEOUT_MS = 55_000;
const HANDSHAKE_TIMEOUT_MS = 20_000;
const TCP_KEEPALIVE_DELAY_MS = 15_000;
const CLOCK_JUMP_THRESHOLD_MS = Math.max(PING_INTERVAL_MS * 1.75, 35_000);
const PID_HANDOFF_WAIT_MS = 2_000;
const PID_HANDOFF_POLL_MS = 100;

function arg(name, fallback = "") {
  const idx = process.argv.indexOf(`--${name}`);
  return idx >= 0 && process.argv[idx + 1] ? process.argv[idx + 1] : fallback;
}

function resolveToken() {
  const fromArg = arg("token", "").trim();
  if (fromArg) return fromArg;
  if (process.env.T3_GATEWAY_TOKEN?.trim()) return process.env.T3_GATEWAY_TOKEN.trim();
  const candidates = [
    path.join(os.homedir(), ".t3-companion", "token"),
    path.join(os.homedir(), ".hapi", "settings.json"),
  ];
  for (const p of candidates) {
    if (!fs.existsSync(p)) continue;
    try {
      const raw = fs.readFileSync(p, "utf8").trim();
      if (p.endsWith(".json")) {
        const j = JSON.parse(raw);
        if (j?.cliApiToken) return String(j.cliApiToken).trim();
      } else if (raw) {
        return raw;
      }
    } catch {}
  }
  return "";
}

function encodeMuxFrame(streamId, type, payload) {
  const body =
    payload === undefined
      ? Buffer.alloc(0)
      : typeof payload === "string"
        ? Buffer.from(payload, "utf8")
        : Buffer.isBuffer(payload)
          ? payload
          : Buffer.from(payload);
  const out = Buffer.allocUnsafe(5 + body.length);
  out.writeUInt32BE(streamId >>> 0, 0);
  out[4] = type & 0xff;
  if (body.length > 0) body.copy(out, 5);
  return out;
}

// --- Minimal zero-dependency RFC 6455 WebSocket Client (Node 18..24 & Bun) ---

function buildWsClientFrame(opcode, payloadBuf) {
  const body = Buffer.isBuffer(payloadBuf) ? payloadBuf : Buffer.from(payloadBuf || []);
  const len = body.length;
  let headerLen = 6;
  if (len >= 126 && len <= 65535) headerLen = 8;
  else if (len > 65535) headerLen = 14;

  const out = Buffer.allocUnsafe(headerLen + len);
  out[0] = 0x80 | (opcode & 0x0f); // FIN=1
  let offset = 2;
  if (len < 126) {
    out[1] = 0x80 | len;
  } else if (len <= 65535) {
    out[1] = 0x80 | 126;
    out.writeUInt16BE(len, 2);
    offset = 4;
  } else {
    out[1] = 0x80 | 127;
    out.writeUInt32BE(Math.floor(len / 0x100000000), 2);
    out.writeUInt32BE(len >>> 0, 6);
    offset = 10;
  }
  const mask = crypto.randomBytes(4);
  mask.copy(out, offset);
  offset += 4;
  for (let i = 0; i < len; i++) {
    out[offset + i] = body[i] ^ mask[i & 3];
  }
  return out;
}

function enableSocketOptions(sock) {
  try { sock.setNoDelay?.(true); } catch {}
  try { sock.setKeepAlive?.(true, TCP_KEEPALIVE_DELAY_MS); } catch {}
}

function connectRawSocket(targetHost, targetPort, isTls, rejectUnauthorized = true, signal = null) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error("socket connect aborted"));
      return;
    }

    let settled = false;
    let activeSock = null;
    const cleanup = () => {
      if (signal) signal.removeEventListener("abort", onAbort);
    };
    const finishResolve = (sock) => {
      if (settled) {
        try { sock?.destroy(); } catch {}
        return;
      }
      settled = true;
      cleanup();
      enableSocketOptions(sock);
      resolve(sock);
    };
    const finishReject = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      try { activeSock?.destroy(); } catch {}
      reject(err);
    };
    const onAbort = () => finishReject(new Error("socket connect aborted"));
    if (signal) signal.addEventListener("abort", onAbort, { once: true });

    const proxyEnv = isTls
      ? process.env.HTTPS_PROXY || process.env.https_proxy || process.env.ALL_PROXY
      : "";
    const noProxy = (process.env.NO_PROXY || process.env.no_proxy || "")
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
    const skipProxy =
      targetHost === "127.0.0.1" ||
      targetHost === "localhost" ||
      noProxy.some((np) => np === "*" || targetHost.toLowerCase() === np || targetHost.toLowerCase().endsWith(np));

    if (proxyEnv && !skipProxy && /^https?:\/\//i.test(proxyEnv)) {
      let proxyUrl;
      try {
        proxyUrl = new URL(proxyEnv);
      } catch {}
      if (proxyUrl) {
        const pPort = Number(proxyUrl.port) || (proxyUrl.protocol === "https:" ? 443 : 80);
        const raw = net.connect(pPort, proxyUrl.hostname);
        activeSock = raw;
        enableSocketOptions(raw);
        let buf = Buffer.alloc(0);
        const onErr = (err) => finishReject(err);
        raw.once("error", onErr);
        raw.once("connect", () => {
          if (settled) return;
          let authLine = "";
          if (proxyUrl.username || proxyUrl.password) {
            const cred = Buffer.from(
              `${decodeURIComponent(proxyUrl.username)}:${decodeURIComponent(proxyUrl.password)}`,
            ).toString("base64");
            authLine = `Proxy-Authorization: Basic ${cred}\r\n`;
          }
          raw.write(
            `CONNECT ${targetHost}:${targetPort} HTTP/1.1\r\nHost: ${targetHost}:${targetPort}\r\n${authLine}\r\n`,
          );
        });
        const onData = (chunk) => {
          buf = Buffer.concat([buf, chunk]);
          const idx = buf.indexOf("\r\n\r\n");
          if (idx < 0) return;
          raw.off("data", onData);
          raw.off("error", onErr);
          const head = buf.subarray(0, idx).toString("latin1");
          if (!/^HTTP\/1\.[01]\s+200\b/i.test(head)) {
            finishReject(new Error(`proxy CONNECT failed: ${head.split("\r\n")[0]}`));
            return;
          }
          const tlsSock = tls.connect({
            socket: raw,
            servername: targetHost,
            rejectUnauthorized,
          });
          activeSock = tlsSock;
          tlsSock.once("secureConnect", () => finishResolve(tlsSock));
          tlsSock.once("error", finishReject);
        };
        raw.on("data", onData);
        return;
      }
    }

    if (isTls) {
      const sock = tls.connect({
        host: targetHost,
        port: targetPort,
        servername: targetHost,
        rejectUnauthorized,
      });
      activeSock = sock;
      enableSocketOptions(sock);
      sock.once("secureConnect", () => finishResolve(sock));
      sock.once("error", finishReject);
    } else {
      const sock = net.connect({ host: targetHost, port: targetPort });
      activeSock = sock;
      enableSocketOptions(sock);
      sock.once("connect", () => finishResolve(sock));
      sock.once("error", finishReject);
    }
  });
}

function connectRawWs(urlStr, customHeaders = {}, protocols = []) {
  const u = new URL(urlStr);
  const isTls = u.protocol === "wss:" || u.protocol === "https:";
  const port = Number(u.port) || (isTls ? 443 : 80);
  const reqPath = `${u.pathname || "/"}${u.search || ""}`;

  const handlers = {
    open: null,
    message: null,
    close: null,
    error: null,
  };
  let socket = null;
  let closed = false;
  let opened = false;
  let selectedProtocol = "";
  const abortController = new AbortController();
  let handshakeTimer = null;
  const clearHandshakeTimer = () => {
    if (handshakeTimer) {
      clearTimeout(handshakeTimer);
      handshakeTimer = null;
    }
  };

  const client = {
    get readyState() {
      if (closed) return 3;
      return opened ? 1 : 0;
    },
    get protocol() {
      return selectedProtocol;
    },
    set onopen(fn) { handlers.open = fn; },
    set onmessage(fn) { handlers.message = fn; },
    set onclose(fn) { handlers.close = fn; },
    set onerror(fn) { handlers.error = fn; },
    sendText(text) {
      if (!socket || closed || !opened) return;
      socket.write(buildWsClientFrame(0x01, Buffer.from(text, "utf8")));
    },
    sendBinary(buf) {
      if (!socket || closed || !opened) return;
      socket.write(buildWsClientFrame(0x02, buf));
    },
    close(code = 1000, reason = "") {
      if (closed) return;
      closed = true;
      clearHandshakeTimer();
      abortController.abort();
      if (socket && opened) {
        const safeCode = code >= 1000 && code <= 4999 && code !== 1005 && code !== 1006 ? code : 1000;
        const rBuf = Buffer.from(String(reason || "").slice(0, 120), "utf8");
        const p = Buffer.allocUnsafe(2 + rBuf.length);
        p.writeUInt16BE(safeCode, 0);
        rBuf.copy(p, 2);
        try { socket.write(buildWsClientFrame(0x08, p)); } catch {}
      }
      try { socket?.end(); } catch {}
      setTimeout(() => { try { socket?.destroy(); } catch {} }, 250).unref();
      try { handlers.close?.(code, reason); } catch {}
    },
  };

  let handshakeDone = false;
  let rxBuf = Buffer.alloc(0);
  let fragOpcode = 0;
  let fragChunks = [];

  const fail = (err) => {
    if (closed) return;
    closed = true;
    clearHandshakeTimer();
    abortController.abort();
    try { socket?.destroy(); } catch {}
    try { handlers.error?.(err instanceof Error ? err : new Error(String(err))); } catch {}
    try { handlers.close?.(1006, err instanceof Error ? err.message : String(err)); } catch {}
  };

  handshakeTimer = setTimeout(() => {
    fail(new Error(`WS connect/handshake timeout after ${HANDSHAKE_TIMEOUT_MS}ms`));
  }, HANDSHAKE_TIMEOUT_MS);
  if (typeof handshakeTimer.unref === "function") handshakeTimer.unref();

  const processFrames = () => {
    while (rxBuf.length >= 2) {
      const b0 = rxBuf[0];
      const b1 = rxBuf[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let offset = 2;

      if (len === 126) {
        if (rxBuf.length < 4) return;
        len = rxBuf.readUInt16BE(2);
        offset = 4;
      } else if (len === 127) {
        if (rxBuf.length < 10) return;
        const hi = rxBuf.readUInt32BE(2);
        const lo = rxBuf.readUInt32BE(6);
        len = hi * 0x100000000 + lo;
        offset = 10;
      }
      if (masked) offset += 4;
      if (rxBuf.length < offset + len) return;

      let payload = rxBuf.subarray(offset, offset + len);
      if (masked) {
        const mask = rxBuf.subarray(offset - 4, offset);
        const unmasked = Buffer.allocUnsafe(len);
        for (let i = 0; i < len; i++) unmasked[i] = payload[i] ^ mask[i & 3];
        payload = unmasked;
      } else {
        payload = Buffer.from(payload);
      }
      rxBuf = rxBuf.subarray(offset + len);

      if (opcode === 0x09) {
        // Ping -> Pong
        if (!closed && socket) {
          try { socket.write(buildWsClientFrame(0x0a, payload)); } catch {}
        }
        continue;
      }
      if (opcode === 0x0a) continue; // Pong
      if (opcode === 0x08) {
        const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1000;
        const reason = payload.length > 2 ? payload.subarray(2).toString("utf8") : "";
        if (!closed) {
          closed = true;
          clearHandshakeTimer();
          try { socket?.end(); } catch {}
          try { handlers.close?.(code, reason); } catch {}
        }
        return;
      }

      if (opcode === 0x01 || opcode === 0x02) {
        if (fin) {
          try { handlers.message?.(opcode === 0x01 ? payload.toString("utf8") : payload, opcode === 0x02); } catch {}
        } else {
          fragOpcode = opcode;
          fragChunks = [payload];
        }
      } else if (opcode === 0x00 && fragOpcode) {
        fragChunks.push(payload);
        if (fin) {
          const full = Buffer.concat(fragChunks);
          const op = fragOpcode;
          fragOpcode = 0;
          fragChunks = [];
          try { handlers.message?.(op === 0x01 ? full.toString("utf8") : full, op === 0x02); } catch {}
        }
      }
    }
  };

  connectRawSocket(u.hostname, port, isTls, true, abortController.signal)
    .then((sock) => {
      if (closed) {
        sock.destroy();
        return;
      }
      socket = sock;
      const wsKey = crypto.randomBytes(16).toString("base64");
      const expectedAccept = crypto
        .createHash("sha1")
        .update(`${wsKey}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
        .digest("base64");

      const headerLines = [`GET ${reqPath} HTTP/1.1`];
      let hasHost = false;
      for (const [k, v] of Object.entries(customHeaders || {})) {
        if (v === undefined || v === null) continue;
        const lk = k.toLowerCase();
        if (lk === "upgrade" || lk === "connection" || lk === "sec-websocket-key" || lk === "sec-websocket-version" || lk === "sec-websocket-protocol") {
          continue;
        }
        if (lk === "host") hasHost = true;
        headerLines.push(`${k}: ${String(v)}`);
      }
      if (!hasHost) {
        headerLines.push(`Host: ${u.host}`);
      }
      headerLines.push("Upgrade: websocket");
      headerLines.push("Connection: Upgrade");
      headerLines.push(`Sec-WebSocket-Key: ${wsKey}`);
      headerLines.push("Sec-WebSocket-Version: 13");
      if (Array.isArray(protocols) && protocols.length > 0) {
        headerLines.push(`Sec-WebSocket-Protocol: ${protocols.join(", ")}`);
      }

      sock.on("data", (chunk) => {
        rxBuf = rxBuf.length ? Buffer.concat([rxBuf, chunk]) : Buffer.from(chunk);
        if (!handshakeDone) {
          const idx = rxBuf.indexOf("\r\n\r\n");
          if (idx < 0) return;
          const headStr = rxBuf.subarray(0, idx).toString("latin1");
          rxBuf = rxBuf.subarray(idx + 4);
          const lines = headStr.split("\r\n");
          const statusLine = lines[0] || "";
          if (!/^HTTP\/1\.1\s+101\b/i.test(statusLine)) {
            fail(new Error(`WS handshake rejected: ${statusLine}`));
            return;
          }
          const respHeaders = {};
          for (let i = 1; i < lines.length; i++) {
            const sep = lines[i].indexOf(":");
            if (sep > 0) {
              respHeaders[lines[i].slice(0, sep).trim().toLowerCase()] = lines[i].slice(sep + 1).trim();
            }
          }
          if (respHeaders["sec-websocket-accept"] !== expectedAccept) {
            fail(new Error("WS handshake invalid Sec-WebSocket-Accept"));
            return;
          }
          selectedProtocol = respHeaders["sec-websocket-protocol"] || "";
          handshakeDone = true;
          clearHandshakeTimer();
          opened = true;
          try { handlers.open?.(); } catch {}
        }
        if (rxBuf.length > 0) processFrames();
      });

      sock.on("error", fail);
      sock.on("close", () => {
        clearHandshakeTimer();
        if (!closed) {
          closed = true;
          try { handlers.close?.(1006, "socket closed"); } catch {}
        }
      });

      sock.write(`${headerLines.join("\r\n")}\r\n\r\n`);
    })
    .catch(fail);

  return client;
}

// --- Main Multiplexed Node Link Loop ---

const envId = arg("env", process.env.T3_ENV_ID || "").trim().toLowerCase();
const gatewayUrl = arg("url", process.env.T3_GATEWAY_URL || "https://t3.bobmcmxciv.xin").replace(/\/+$/, "");
const localPort = Number(arg("local-port", process.env.T3_LOCAL_PORT || "3773"));
const logFile = arg("log-file", process.env.T3_NODE_LINK_LOG || "").trim();
const token = resolveToken();
const DEBUG = process.env.T3_NODE_LINK_DEBUG === "1";

function logLine(level, msg) {
  const line = `[${new Date().toISOString()}] [${level}] ${msg}`;
  if (logFile) {
    try {
      fs.mkdirSync(path.dirname(logFile), { recursive: true });
      fs.appendFileSync(logFile, line + "\n", "utf8");
    } catch {}
  }
  if (level === "ERR") console.error(line);
  else if (level === "WARN") console.warn(line);
  else console.log(line);
}

if (!envId || !token || !Number.isFinite(localPort) || localPort <= 0) {
  console.error("Usage: node node-link-agent.mjs --env <envId> [--local-port 3773] [--url https://t3.bobmcmxciv.xin] [--token <token>] [--log-file <path>]");
  process.exit(1);
}

// Single-instance PID file guard (avoids duplicate agents without needing a PowerShell Mutex wrapper)
const pidFile = arg("pid-file", "").trim();

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

function sleepSync(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) {}
  }
}

function cleanupPidFile() {
  if (!pidFile) return;
  try {
    if (fs.existsSync(pidFile) && fs.readFileSync(pidFile, "utf8").trim() === String(process.pid)) {
      fs.unlinkSync(pidFile);
    }
  } catch {}
}

if (pidFile) {
  try {
    if (fs.existsSync(pidFile)) {
      const oldPid = Number(fs.readFileSync(pidFile, "utf8").trim());
      if (Number.isInteger(oldPid) && oldPid > 0 && oldPid !== process.pid && isPidAlive(oldPid)) {
        logLine("INFO", `stopping previous node-link-agent PID ${oldPid}`);
        try { process.kill(oldPid, "SIGTERM"); } catch {}
        const deadline = Date.now() + PID_HANDOFF_WAIT_MS;
        while (Date.now() < deadline && isPidAlive(oldPid)) {
          sleepSync(PID_HANDOFF_POLL_MS);
        }
        if (isPidAlive(oldPid)) {
          logLine("WARN", `previous node-link-agent PID ${oldPid} still alive after ${PID_HANDOFF_WAIT_MS}ms; taking over pidfile`);
        }
      }
    }
    fs.mkdirSync(path.dirname(pidFile), { recursive: true });
    fs.writeFileSync(pidFile, String(process.pid), "utf8");
  } catch {}
}

process.on("uncaughtException", (err) => {
  logLine("ERR", `uncaughtException: ${err?.stack || err}`);
});
process.on("unhandledRejection", (err) => {
  logLine("ERR", `unhandledRejection: ${err?.stack || err}`);
});

const wsGatewayUrl = `${gatewayUrl.replace(/^http/i, "ws")}/_portal/api/node-link?envId=${encodeURIComponent(envId)}`;
const agentInfo = `${os.hostname()}/${process.platform}/${process.versions.bun ? `bun-${process.versions.bun}` : `node-${process.versions.node}`}`;

let backoffMs = 1000;
let shuttingDown = false;
let activeWs = null;

function connectOnce() {
  if (shuttingDown) return;
  const httpStreams = new Map();
  const wsStreams = new Map();
  let lastSeenAt = Date.now();
  let pingTimer = null;

  const ws = connectRawWs(wsGatewayUrl, {
    Authorization: `Bearer ${token}`,
    "X-T3-Node-Agent": agentInfo,
    "User-Agent": `T3NodeLink/1.0 (${agentInfo})`,
  });
  activeWs = ws;

  const sendMux = (streamId, type, payload) => {
    if (ws.readyState === 1) {
      ws.sendBinary(encodeMuxFrame(streamId, type, payload));
    }
  };

  const sendMuxWsMessage = (streamId, isBin, data) => {
    const buf = isBin
      ? Buffer.isBuffer(data) ? data : Buffer.from(data)
      : Buffer.from(String(data), "utf8");
    const partType = isBin ? FRAME_WS_BIN_PART : FRAME_WS_TEXT_PART;
    const finalType = isBin ? FRAME_WS_BIN : FRAME_WS_TEXT;
    if (buf.length <= MAX_CHUNK_BYTES) {
      sendMux(streamId, finalType, buf);
      return;
    }
    for (let off = 0; off < buf.length; off += MAX_CHUNK_BYTES) {
      const end = Math.min(buf.length, off + MAX_CHUNK_BYTES);
      const isLast = end >= buf.length;
      sendMux(streamId, isLast ? finalType : partType, buf.subarray(off, end));
    }
  };

  const cleanupAllStreams = () => {
    if (pingTimer) {
      clearInterval(pingTimer);
      pingTimer = null;
    }
    for (const req of httpStreams.values()) {
      try { req.destroy(); } catch {}
    }
    httpStreams.clear();
    for (const localWs of wsStreams.values()) {
      try { localWs.close(1001, "node-link closed"); } catch {}
    }
    wsStreams.clear();
  };

  ws.onopen = () => {
    backoffMs = 1000;
    lastSeenAt = Date.now();
    let lastTickAt = lastSeenAt;
    logLine("INFO", `node-link connected envId=${envId} -> ${wsGatewayUrl} (local 127.0.0.1:${localPort})`);
    pingTimer = setInterval(() => {
      const now = Date.now();
      const elapsedSinceTick = now - lastTickAt;
      lastTickAt = now;
      if (elapsedSinceTick > CLOCK_JUMP_THRESHOLD_MS) {
        logLine(
          "WARN",
          `system sleep/wake clock jump detected (${elapsedSinceTick}ms); resetting backoff and reconnecting`,
        );
        clearInterval(pingTimer);
        pingTimer = null;
        backoffMs = 1000;
        ws.close(4001, "clock jump wake");
        return;
      }
      if (now - lastSeenAt > STALE_TIMEOUT_MS) {
        logLine("WARN", "node-link heartbeat timeout, reconnecting");
        clearInterval(pingTimer);
        pingTimer = null;
        ws.close(4000, "heartbeat timeout");
        return;
      }
      sendMux(0, FRAME_PING);
    }, PING_INTERVAL_MS);
  };

  ws.onmessage = (data, isBinary) => {
    lastSeenAt = Date.now();
    if (!isBinary || !Buffer.isBuffer(data) || data.length < 5) return;

    const streamId = data.readUInt32BE(0);
    const type = data[4];
    const payload = data.subarray(5);
    if (DEBUG) console.log(`[debug rx] stream=${streamId} type=0x${type.toString(16)} len=${payload.length}`);

    if (type === FRAME_PING) {
      sendMux(0, FRAME_PONG, payload);
      return;
    }
    if (type === FRAME_PONG) return;

    // --- HTTP stream ---
    if (type === FRAME_HTTP_REQ_META) {
      let meta;
      try {
        meta = JSON.parse(payload.toString("utf8"));
      } catch {
        sendMux(streamId, FRAME_HTTP_RES_ERROR, "invalid request metadata");
        return;
      }
      const reqHeaders = {};
      if (Array.isArray(meta.headers)) {
        for (const pair of meta.headers) {
          if (!Array.isArray(pair) || typeof pair[0] !== "string") continue;
          const k = pair[0];
          const v = String(pair[1] ?? "");
          const lk = k.toLowerCase();
          if (lk === "transfer-encoding" || lk === "connection" || lk === "keep-alive" || lk === "upgrade") continue;
          if (reqHeaders[k] === undefined) reqHeaders[k] = v;
          else if (Array.isArray(reqHeaders[k])) reqHeaders[k].push(v);
          else reqHeaders[k] = [reqHeaders[k], v];
        }
      }
      const req = http.request(
        {
          host: "127.0.0.1",
          port: localPort,
          method: meta.method || "GET",
          path: typeof meta.path === "string" && meta.path.startsWith("/") ? meta.path : "/",
          headers: reqHeaders,
        },
        (res) => {
          const outHeaders = [];
          for (let i = 0; i < res.rawHeaders.length; i += 2) {
            const hk = res.rawHeaders[i];
            const hv = res.rawHeaders[i + 1] ?? "";
            const lhk = hk.toLowerCase();
            if (lhk === "transfer-encoding" || lhk === "connection" || lhk === "keep-alive") continue;
            outHeaders.push([hk, hv]);
          }
          sendMux(
            streamId,
            FRAME_HTTP_RES_META,
            JSON.stringify({
              status: res.statusCode || 502,
              statusText: res.statusMessage || "",
              headers: outHeaders,
            }),
          );
          res.on("data", (chunk) => {
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            for (let off = 0; off < buf.length; off += MAX_CHUNK_BYTES) {
              sendMux(streamId, FRAME_HTTP_RES_CHUNK, buf.subarray(off, Math.min(buf.length, off + MAX_CHUNK_BYTES)));
            }
          });
          res.on("end", () => {
            httpStreams.delete(streamId);
            sendMux(streamId, FRAME_HTTP_RES_END);
          });
          res.on("error", (err) => {
            httpStreams.delete(streamId);
            sendMux(streamId, FRAME_HTTP_RES_ERROR, err.message || String(err));
          });
        },
      );
      req.on("error", (err) => {
        httpStreams.delete(streamId);
        sendMux(streamId, FRAME_HTTP_RES_ERROR, err.message || String(err));
      });
      httpStreams.set(streamId, req);
      return;
    }

    if (type === FRAME_HTTP_REQ_CHUNK) {
      const req = httpStreams.get(streamId);
      if (req && payload.length > 0) req.write(payload);
      return;
    }

    if (type === FRAME_HTTP_REQ_END) {
      const req = httpStreams.get(streamId);
      if (req) req.end();
      return;
    }

    if (type === FRAME_HTTP_REQ_ABORT) {
      const req = httpStreams.get(streamId);
      if (req) {
        httpStreams.delete(streamId);
        try { req.destroy(); } catch {}
      }
      return;
    }

    // --- WebSocket stream ---
    if (type === FRAME_WS_OPEN) {
      let meta;
      try {
        meta = JSON.parse(payload.toString("utf8"));
      } catch {
        sendMux(streamId, FRAME_WS_ERROR, "invalid ws open metadata");
        return;
      }
      const wsPath = typeof meta.path === "string" && meta.path.startsWith("/") ? meta.path : "/";
      const localWs = connectRawWs(`ws://127.0.0.1:${localPort}${wsPath}`, meta.headers || {}, meta.protocols || []);
      localWs._rxTextParts = [];
      localWs._rxBinParts = [];
      wsStreams.set(streamId, localWs);
      localWs.onopen = () => {
        if (DEBUG) console.log(`[debug localWs open] stream=${streamId} path=${wsPath}`);
        sendMux(streamId, FRAME_WS_OPENED, JSON.stringify({ protocol: localWs.protocol || "" }));
      };
      localWs.onmessage = (msg, msgIsBin) => {
        if (DEBUG) console.log(`[debug localWs msg] stream=${streamId} bin=${msgIsBin} len=${msg.length}`);
        sendMuxWsMessage(streamId, msgIsBin, msg);
      };
      localWs.onerror = (err) => {
        if (DEBUG) console.log(`[debug localWs err] stream=${streamId} err=${err?.message || err}`);
        wsStreams.delete(streamId);
        sendMux(streamId, FRAME_WS_ERROR, err.message || String(err));
      };
      localWs.onclose = (code, reason) => {
        if (DEBUG) console.log(`[debug localWs close] stream=${streamId} code=${code} reason=${reason}`);
        wsStreams.delete(streamId);
        const rBuf = Buffer.from(String(reason || "").slice(0, 120), "utf8");
        const p = Buffer.allocUnsafe(2 + rBuf.length);
        p.writeUInt16BE(code >= 1000 && code <= 4999 ? code : 1000, 0);
        rBuf.copy(p, 2);
        sendMux(streamId, FRAME_WS_CLOSE, p);
      };
      return;
    }

    if (type === FRAME_WS_TEXT_PART) {
      const localWs = wsStreams.get(streamId);
      if (localWs) localWs._rxTextParts.push(Buffer.from(payload));
      return;
    }

    if (type === FRAME_WS_BIN_PART) {
      const localWs = wsStreams.get(streamId);
      if (localWs) localWs._rxBinParts.push(Buffer.from(payload));
      return;
    }

    if (type === FRAME_WS_TEXT) {
      const localWs = wsStreams.get(streamId);
      if (localWs) {
        const full = localWs._rxTextParts.length
          ? Buffer.concat([...localWs._rxTextParts, payload])
          : payload;
        localWs._rxTextParts = [];
        localWs.sendText(full.toString("utf8"));
      }
      return;
    }

    if (type === FRAME_WS_BIN) {
      const localWs = wsStreams.get(streamId);
      if (localWs) {
        const full = localWs._rxBinParts.length
          ? Buffer.concat([...localWs._rxBinParts, payload])
          : payload;
        localWs._rxBinParts = [];
        localWs.sendBinary(full);
      }
      return;
    }

    if (type === FRAME_WS_CLOSE) {
      const localWs = wsStreams.get(streamId);
      if (localWs) {
        wsStreams.delete(streamId);
        const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1000;
        const reason = payload.length > 2 ? payload.subarray(2).toString("utf8") : "";
        localWs.close(code, reason);
      }
    }
  };

  let reconnecting = false;
  const scheduleReconnect = (label) => {
    if (reconnecting || shuttingDown) return;
    reconnecting = true;
    cleanupAllStreams();
    const jitter = Math.floor(Math.random() * 500);
    const delay = backoffMs + jitter;
    logLine("WARN", `node-link closed (${label}); reconnecting in ${delay}ms`);
    backoffMs = Math.min(15_000, backoffMs * 2);
    setTimeout(connectOnce, delay);
  };

  ws.onerror = (err) => {
    logLine("ERR", `node-link error: ${err?.message || err}`);
  };
  ws.onclose = (code, reason) => {
    scheduleReconnect(`code=${code} reason=${reason || "-"}`);
  };
}

process.on("SIGINT", () => {
  shuttingDown = true;
  try { activeWs?.close(1000, "shutdown"); } catch {}
  cleanupPidFile();
  process.exit(0);
});
process.on("SIGTERM", () => {
  shuttingDown = true;
  try { activeWs?.close(1000, "shutdown"); } catch {}
  cleanupPidFile();
  process.exit(0);
});

connectOnce();
