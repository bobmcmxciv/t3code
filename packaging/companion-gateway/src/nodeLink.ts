import type { ServerWebSocket } from "bun";
import type { T3EnvironmentConfig } from "./config";

/**
 * Companion Native Outbound WSS Reverse Proxy (Plan A)
 *
 * Allows any satellite node (e.g. corporate Windows laptops where TCP/22 is blocked
 * and third-party tunnel binaries like chisel.exe are disallowed) to establish a single
 * standard HTTPS/WSS 443 outbound connection to `/_portal/api/node-link?envId=<id>`
 * using native Node.js/Bun, multiplexing both streaming HTTP requests and WebSockets
 * with zero Base64 overhead (5-byte binary framing, <=64 KB chunks).
 *
 * Fully backward-compatible: environments without an active node-link fall back
 * transparently to `env.upstreamUrl` (chisel / OpenSSH / localhost).
 */

export const FRAME_HTTP_REQ_META = 0x01;
export const FRAME_HTTP_REQ_CHUNK = 0x02;
export const FRAME_HTTP_REQ_END = 0x03;
export const FRAME_HTTP_REQ_ABORT = 0x04;

export const FRAME_HTTP_RES_META = 0x11;
export const FRAME_HTTP_RES_CHUNK = 0x12;
export const FRAME_HTTP_RES_END = 0x13;
export const FRAME_HTTP_RES_ERROR = 0x14;

export const FRAME_WS_OPEN = 0x21;
export const FRAME_WS_OPENED = 0x22;
export const FRAME_WS_TEXT = 0x23;
export const FRAME_WS_BIN = 0x24;
export const FRAME_WS_CLOSE = 0x25;
export const FRAME_WS_ERROR = 0x26;
export const FRAME_WS_TEXT_PART = 0x27;
export const FRAME_WS_BIN_PART = 0x28;

export const FRAME_PING = 0x30;
export const FRAME_PONG = 0x31;

const MAX_CHUNK_BYTES = 48 * 1024;
const PING_INTERVAL_MS = 20_000;
const STALE_TIMEOUT_MS = 55_000;
const DEFAULT_HTTP_META_TIMEOUT_MS = 60_000;

const enc = new TextEncoder();
const dec = new TextDecoder();

export function encodeFrame(streamId: number, type: number, payload?: Uint8Array | string): Uint8Array {
  const body =
    payload === undefined
      ? new Uint8Array(0)
      : typeof payload === "string"
        ? enc.encode(payload)
        : payload;
  const out = new Uint8Array(5 + body.byteLength);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  view.setUint32(0, streamId >>> 0, false);
  out[4] = type & 0xff;
  if (body.byteLength > 0) out.set(body, 5);
  return out;
}

function toUint8Array(msg: string | ArrayBuffer | Uint8Array | Buffer): Uint8Array | null {
  if (msg instanceof Uint8Array) return msg;
  if (msg instanceof ArrayBuffer) return new Uint8Array(msg);
  if (typeof msg === "string") return null;
  return new Uint8Array(msg);
}

interface PendingHttpStream {
  streamId: number;
  resolveMeta: (res: Response) => void;
  rejectMeta: (err: Error) => void;
  metaSettled: boolean;
  metaTimer: ReturnType<typeof setTimeout>;
  bodyController: ReadableStreamDefaultController<Uint8Array> | null;
  bodyClosed: boolean;
  onAbortCleanup?: () => void;
}

export interface UpstreamWsHandle {
  readonly readyState: number;
  send(data: string | Uint8Array): void;
  close(code?: number, reason?: string): void;
  onopen: (() => void) | null;
  onmessage: ((data: string | Uint8Array) => void) | null;
  onclose: ((code: number, reason: string) => void) | null;
  onerror: ((err: string) => void) | null;
}

class NodeLinkWsStream implements UpstreamWsHandle {
  private _readyState = 0; // 0=CONNECTING, 1=OPEN, 2=CLOSING, 3=CLOSED
  private _rxTextParts: Uint8Array[] = [];
  private _rxBinParts: Uint8Array[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((data: string | Uint8Array) => void) | null = null;
  onclose: ((code: number, reason: string) => void) | null = null;
  onerror: ((err: string) => void) | null = null;

  constructor(
    private readonly session: NodeLinkSession,
    readonly streamId: number,
  ) {}

  get readyState(): number {
    return this._readyState;
  }

  send(data: string | Uint8Array): void {
    if (this._readyState !== 1) return;
    const isText = typeof data === "string";
    const bytes = isText ? enc.encode(data) : data;
    const partType = isText ? FRAME_WS_TEXT_PART : FRAME_WS_BIN_PART;
    const finalType = isText ? FRAME_WS_TEXT : FRAME_WS_BIN;
    if (bytes.byteLength <= MAX_CHUNK_BYTES) {
      this.session.sendFrame(this.streamId, finalType, bytes);
      return;
    }
    for (let off = 0; off < bytes.byteLength; off += MAX_CHUNK_BYTES) {
      const end = Math.min(bytes.byteLength, off + MAX_CHUNK_BYTES);
      const isLast = end >= bytes.byteLength;
      this.session.sendFrame(this.streamId, isLast ? finalType : partType, bytes.subarray(off, end));
    }
  }

  _handlePart(isBin: boolean, chunk: Uint8Array): void {
    if (this._readyState !== 1) return;
    (isBin ? this._rxBinParts : this._rxTextParts).push(new Uint8Array(chunk));
  }

  _handleFinal(isBin: boolean, chunk: Uint8Array): void {
    if (this._readyState !== 1) return;
    const parts = isBin ? this._rxBinParts : this._rxTextParts;
    let full: Uint8Array;
    if (parts.length === 0) {
      full = isBin ? new Uint8Array(chunk) : chunk;
    } else {
      parts.push(new Uint8Array(chunk));
      const total = parts.reduce((sum, p) => sum + p.byteLength, 0);
      full = new Uint8Array(total);
      let off = 0;
      for (const p of parts) {
        full.set(p, off);
        off += p.byteLength;
      }
      parts.length = 0;
    }
    this._handleMessage(isBin ? full : dec.decode(full));
  }

  close(code = 1000, reason = ""): void {
    if (this._readyState >= 2) return;
    this._readyState = 2;
    const safeCode = code >= 1000 && code <= 4999 && code !== 1005 && code !== 1006 ? code : 1000;
    const reasonBytes = enc.encode(reason.slice(0, 120));
    const payload = new Uint8Array(2 + reasonBytes.byteLength);
    new DataView(payload.buffer).setUint16(0, safeCode, false);
    payload.set(reasonBytes, 2);
    this.session.sendFrame(this.streamId, FRAME_WS_CLOSE, payload);
    this.session.wsStreams.delete(this.streamId);
    this._readyState = 3;
  }

  _handleOpened(): void {
    if (this._readyState !== 0) return;
    this._readyState = 1;
    try {
      this.onopen?.();
    } catch {}
  }

  _handleMessage(data: string | Uint8Array): void {
    if (this._readyState !== 1) return;
    try {
      this.onmessage?.(data);
    } catch {}
  }

  _handleError(msg: string): void {
    if (this._readyState === 3) return;
    this._readyState = 3;
    this.session.wsStreams.delete(this.streamId);
    try {
      this.onerror?.(msg);
    } catch {}
  }

  _handleClose(code: number, reason: string): void {
    if (this._readyState === 3) return;
    this._readyState = 3;
    this.session.wsStreams.delete(this.streamId);
    try {
      this.onclose?.(code, reason);
    } catch {}
  }
}

class NativeWsWrapper implements UpstreamWsHandle {
  onopen: (() => void) | null = null;
  onmessage: ((data: string | Uint8Array) => void) | null = null;
  onclose: ((code: number, reason: string) => void) | null = null;
  onerror: ((err: string) => void) | null = null;
  private readonly ws: WebSocket;

  constructor(url: string, opts: { headers?: Record<string, string>; protocols?: string[] }) {
    this.ws = new WebSocket(url, {
      ...(opts.headers ? { headers: opts.headers } : {}),
      ...(opts.protocols && opts.protocols.length > 0 ? { protocols: opts.protocols } : {}),
    } as any);
    this.ws.binaryType = "arraybuffer";
    this.ws.addEventListener("open", () => {
      try { this.onopen?.(); } catch {}
    });
    this.ws.addEventListener("message", (ev) => {
      try {
        if (typeof ev.data === "string") {
          this.onmessage?.(ev.data);
        } else if (ev.data instanceof ArrayBuffer) {
          this.onmessage?.(new Uint8Array(ev.data));
        } else {
          this.onmessage?.(String(ev.data));
        }
      } catch {}
    });
    this.ws.addEventListener("close", (ev) => {
      const code = ev.code >= 1000 && ev.code <= 4999 && ev.code !== 1005 && ev.code !== 1006 ? ev.code : 1000;
      try { this.onclose?.(code, ev.reason || ""); } catch {}
    });
    this.ws.addEventListener("error", () => {
      try { this.onerror?.("upstream websocket error"); } catch {}
    });
  }

  get readyState(): number {
    return this.ws.readyState;
  }

  send(data: string | Uint8Array): void {
    this.ws.send(data);
  }

  close(code = 1000, reason = ""): void {
    try {
      const safeCode = code >= 1000 && code <= 4999 && code !== 1005 && code !== 1006 ? code : 1000;
      this.ws.close(safeCode, reason);
    } catch {}
  }
}

interface NodeLinkSession {
  envId: string;
  ws: ServerWebSocket<any>;
  connectedAt: number;
  lastSeenAt: number;
  agentInfo: string;
  nextStreamId: number;
  httpStreams: Map<number, PendingHttpStream>;
  wsStreams: Map<number, NodeLinkWsStream>;
  pingTimer: ReturnType<typeof setInterval>;
  sendFrame(streamId: number, type: number, payload?: Uint8Array | string): boolean;
  allocStreamId(): number;
}

const activeLinks = new Map<string, NodeLinkSession>();
const wsToSession = new WeakMap<object, NodeLinkSession>();
let stateChangeListener: ((envId: string, connected: boolean) => void) | null = null;

export function setNodeLinkStateListener(fn: (envId: string, connected: boolean) => void): void {
  stateChangeListener = fn;
}

export function hasNodeLink(envId: string): boolean {
  const s = activeLinks.get(envId);
  return !!s && s.ws.readyState === 1;
}

export function getNodeLinkStats(): Record<
  string,
  { connectedAt: number; lastSeenAt: number; activeHttpStreams: number; activeWsStreams: number; agentInfo: string }
> {
  const out: Record<
    string,
    { connectedAt: number; lastSeenAt: number; activeHttpStreams: number; activeWsStreams: number; agentInfo: string }
  > = {};
  for (const [envId, s] of activeLinks.entries()) {
    out[envId] = {
      connectedAt: s.connectedAt,
      lastSeenAt: s.lastSeenAt,
      activeHttpStreams: s.httpStreams.size,
      activeWsStreams: s.wsStreams.size,
      agentInfo: s.agentInfo,
    };
  }
  return out;
}

function teardownSession(session: NodeLinkSession, reason: string): void {
  clearInterval(session.pingTimer);
  for (const st of session.httpStreams.values()) {
    clearTimeout(st.metaTimer);
    st.onAbortCleanup?.();
    if (!st.metaSettled) {
      st.metaSettled = true;
      st.rejectMeta(new Error(`node-link disconnected: ${reason}`));
    } else if (!st.bodyClosed && st.bodyController) {
      st.bodyClosed = true;
      try { st.bodyController.error(new Error(`node-link disconnected: ${reason}`)); } catch {}
    }
  }
  session.httpStreams.clear();

  for (const wsSt of session.wsStreams.values()) {
    wsSt._handleClose(1011, reason);
  }
  session.wsStreams.clear();
}

export function registerNodeLink(envId: string, ws: ServerWebSocket<any>, agentInfo = ""): void {
  const prev = activeLinks.get(envId);
  if (prev && prev.ws !== ws) {
    activeLinks.delete(envId);
    teardownSession(prev, "replaced by newer connection");
    try { prev.ws.close(4001, "replaced by newer connection"); } catch {}
  }

  const now = Date.now();
  const session: NodeLinkSession = {
    envId,
    ws,
    connectedAt: now,
    lastSeenAt: now,
    agentInfo,
    nextStreamId: 1,
    httpStreams: new Map(),
    wsStreams: new Map(),
    pingTimer: setInterval(() => {
      if (Date.now() - session.lastSeenAt > STALE_TIMEOUT_MS) {
        console.warn(`[node-link] ${envId} heartbeat timeout (${Math.round((Date.now() - session.lastSeenAt) / 1000)}s), closing`);
        try { ws.close(4000, "heartbeat timeout"); } catch {}
        return;
      }
      session.sendFrame(0, FRAME_PING);
    }, PING_INTERVAL_MS),
    sendFrame(streamId: number, type: number, payload?: Uint8Array | string): boolean {
      try {
        if (ws.readyState !== 1) return false;
        ws.sendBinary(encodeFrame(streamId, type, payload));
        return true;
      } catch {
        return false;
      }
    },
    allocStreamId(): number {
      let id = this.nextStreamId;
      this.nextStreamId = id >= 0x7ffffff0 ? 1 : id + 1;
      while (this.httpStreams.has(id) || this.wsStreams.has(id)) {
        id = id >= 0x7ffffff0 ? 1 : id + 1;
      }
      return id;
    },
  };

  activeLinks.set(envId, session);
  wsToSession.set(ws, session);
  console.log(`[node-link] connected envId=${envId} (${agentInfo || "agent"})`);
  try {
    stateChangeListener?.(envId, true);
  } catch {}
}

export function handleNodeLinkMessage(ws: ServerWebSocket<any>, msg: string | Buffer | Uint8Array): void {
  const session = wsToSession.get(ws);
  if (!session) return;
  session.lastSeenAt = Date.now();

  const bytes = toUint8Array(msg);
  if (!bytes || bytes.byteLength < 5) return;

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const streamId = view.getUint32(0, false);
  const type = bytes[4]!;
  const payload = bytes.subarray(5);

  if (type === FRAME_PING) {
    session.sendFrame(0, FRAME_PONG, payload);
    return;
  }
  if (type === FRAME_PONG) {
    return;
  }

  // HTTP response frames
  if (type === FRAME_HTTP_RES_META || type === FRAME_HTTP_RES_CHUNK || type === FRAME_HTTP_RES_END || type === FRAME_HTTP_RES_ERROR) {
    const st = session.httpStreams.get(streamId);
    if (!st) return;

    if (type === FRAME_HTTP_RES_META) {
      if (st.metaSettled) return;
      st.metaSettled = true;
      clearTimeout(st.metaTimer);
      let meta: { status?: number; statusText?: string; headers?: Array<[string, string]> };
      try {
        meta = JSON.parse(dec.decode(payload));
      } catch {
        session.httpStreams.delete(streamId);
        st.onAbortCleanup?.();
        st.rejectMeta(new Error("node-link invalid HTTP response metadata"));
        return;
      }
      const status = typeof meta.status === "number" && meta.status >= 100 && meta.status <= 599 ? meta.status : 502;
      const headers = new Headers();
      if (Array.isArray(meta.headers)) {
        for (const pair of meta.headers) {
          if (Array.isArray(pair) && typeof pair[0] === "string" && typeof pair[1] === "string") {
            try { headers.append(pair[0], pair[1]); } catch {}
          }
        }
      }
      const isNullBody = status === 101 || status === 204 || status === 205 || status === 304;
      if (isNullBody) {
        st.bodyClosed = true;
        session.httpStreams.delete(streamId);
        st.onAbortCleanup?.();
        st.resolveMeta(new Response(null, { status, statusText: meta.statusText || "", headers }));
        return;
      }
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          st.bodyController = controller;
        },
        cancel() {
          st.bodyClosed = true;
          session.httpStreams.delete(streamId);
          st.onAbortCleanup?.();
          session.sendFrame(streamId, FRAME_HTTP_REQ_ABORT);
        },
      });
      st.resolveMeta(new Response(body, { status, statusText: meta.statusText || "", headers }));
      return;
    }

    if (type === FRAME_HTTP_RES_CHUNK) {
      if (!st.bodyClosed && st.bodyController && payload.byteLength > 0) {
        // Copy out of shared WS receive buffer
        st.bodyController.enqueue(new Uint8Array(payload));
      }
      return;
    }

    if (type === FRAME_HTTP_RES_END) {
      session.httpStreams.delete(streamId);
      st.onAbortCleanup?.();
      if (!st.bodyClosed && st.bodyController) {
        st.bodyClosed = true;
        try { st.bodyController.close(); } catch {}
      }
      return;
    }

    if (type === FRAME_HTTP_RES_ERROR) {
      const errText = dec.decode(payload) || "upstream request failed";
      clearTimeout(st.metaTimer);
      session.httpStreams.delete(streamId);
      st.onAbortCleanup?.();
      if (!st.metaSettled) {
        st.metaSettled = true;
        st.rejectMeta(new Error(errText));
      } else if (!st.bodyClosed && st.bodyController) {
        st.bodyClosed = true;
        try { st.bodyController.error(new Error(errText)); } catch {}
      }
      return;
    }
  }

  // WebSocket stream frames
  if (
    type === FRAME_WS_OPENED ||
    type === FRAME_WS_TEXT ||
    type === FRAME_WS_BIN ||
    type === FRAME_WS_TEXT_PART ||
    type === FRAME_WS_BIN_PART ||
    type === FRAME_WS_CLOSE ||
    type === FRAME_WS_ERROR
  ) {
    const wsSt = session.wsStreams.get(streamId);
    if (!wsSt) return;
    if (type === FRAME_WS_OPENED) {
      wsSt._handleOpened();
    } else if (type === FRAME_WS_TEXT_PART) {
      wsSt._handlePart(false, payload);
    } else if (type === FRAME_WS_BIN_PART) {
      wsSt._handlePart(true, payload);
    } else if (type === FRAME_WS_TEXT) {
      wsSt._handleFinal(false, payload);
    } else if (type === FRAME_WS_BIN) {
      wsSt._handleFinal(true, payload);
    } else if (type === FRAME_WS_CLOSE) {
      const code = payload.byteLength >= 2 ? new DataView(payload.buffer, payload.byteOffset, 2).getUint16(0, false) : 1000;
      const reason = payload.byteLength > 2 ? dec.decode(payload.subarray(2)) : "";
      wsSt._handleClose(code, reason);
    } else if (type === FRAME_WS_ERROR) {
      wsSt._handleError(dec.decode(payload) || "upstream ws error");
    }
  }
}

export function handleNodeLinkClose(ws: ServerWebSocket<any>, code: number, reason: string): void {
  const session = wsToSession.get(ws);
  if (!session) return;
  wsToSession.delete(ws);
  const wasCurrent = activeLinks.get(session.envId)?.ws === ws;
  if (wasCurrent) {
    activeLinks.delete(session.envId);
  }
  teardownSession(session, reason || `closed (${code})`);
  console.log(`[node-link] disconnected envId=${session.envId} code=${code} reason=${reason || "-"}`);
  if (wasCurrent) {
    try {
      stateChangeListener?.(session.envId, false);
    } catch {}
  }
}

function headersToPairs(h?: HeadersInit): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  if (h) {
    const headers = new Headers(h);
    for (const [k, v] of headers.entries()) {
      // Request uncompressed body from local 127.0.0.1 T3 so Bun's Response consumers
      // (overlay injection, descriptor rewrite, JSON parsing) match native fetch behavior;
      // ECS Nginx still compresses public responses with gzip.
      if (k.toLowerCase() === "accept-encoding") continue;
      out.push([k, v]);
    }
  }
  out.push(["accept-encoding", "identity"]);
  return out;
}

async function streamBodyToLink(
  session: NodeLinkSession,
  streamId: number,
  body: BodyInit | null | undefined,
  signal?: AbortSignal | null,
): Promise<void> {
  if (body === null || body === undefined) {
    session.sendFrame(streamId, FRAME_HTTP_REQ_END);
    return;
  }

  const sendBytes = (bytes: Uint8Array) => {
    for (let off = 0; off < bytes.byteLength; off += MAX_CHUNK_BYTES) {
      if (signal?.aborted || !session.httpStreams.has(streamId)) return;
      const end = Math.min(bytes.byteLength, off + MAX_CHUNK_BYTES);
      session.sendFrame(streamId, FRAME_HTTP_REQ_CHUNK, bytes.subarray(off, end));
    }
  };

  if (typeof body === "string") {
    sendBytes(enc.encode(body));
    session.sendFrame(streamId, FRAME_HTTP_REQ_END);
    return;
  }
  if (body instanceof Uint8Array) {
    sendBytes(body);
    session.sendFrame(streamId, FRAME_HTTP_REQ_END);
    return;
  }
  if (body instanceof ArrayBuffer) {
    sendBytes(new Uint8Array(body));
    session.sendFrame(streamId, FRAME_HTTP_REQ_END);
    return;
  }
  if (ArrayBuffer.isView(body)) {
    sendBytes(new Uint8Array(body.buffer, body.byteOffset, body.byteLength));
    session.sendFrame(streamId, FRAME_HTTP_REQ_END);
    return;
  }
  if (typeof Blob !== "undefined" && body instanceof Blob) {
    const reader = body.stream().getReader();
    try {
      while (true) {
        if (signal?.aborted || !session.httpStreams.has(streamId)) {
          try { await reader.cancel(); } catch {}
          return;
        }
        const { done, value } = await reader.read();
        if (done) break;
        if (value && value.byteLength > 0) sendBytes(value);
      }
      session.sendFrame(streamId, FRAME_HTTP_REQ_END);
    } finally {
      reader.releaseLock();
    }
    return;
  }
  if (typeof (body as ReadableStream<Uint8Array>).getReader === "function") {
    const reader = (body as ReadableStream<Uint8Array>).getReader();
    try {
      while (true) {
        if (signal?.aborted || !session.httpStreams.has(streamId)) {
          try { await reader.cancel(); } catch {}
          return;
        }
        const { done, value } = await reader.read();
        if (done) break;
        if (value && value.byteLength > 0) {
          sendBytes(value instanceof Uint8Array ? value : new Uint8Array(value));
        }
      }
      session.sendFrame(streamId, FRAME_HTTP_REQ_END);
    } catch {
      session.sendFrame(streamId, FRAME_HTTP_REQ_ABORT);
    } finally {
      reader.releaseLock();
    }
    return;
  }

  // Fallback for URLSearchParams / FormData
  const fallbackRes = new Response(body);
  const buf = new Uint8Array(await fallbackRes.arrayBuffer());
  sendBytes(buf);
  session.sendFrame(streamId, FRAME_HTTP_REQ_END);
}

/**
 * Unified HTTP fetch to a T3 environment:
 * - Uses the active outbound WSS node-link if connected
 * - Otherwise falls back to direct HTTP fetch against `env.upstreamUrl`
 */
export async function fetchEnvUpstream(
  env: T3EnvironmentConfig,
  pathAndQuery: string,
  init?: {
    method?: string;
    headers?: HeadersInit;
    body?: BodyInit | null;
    signal?: AbortSignal;
    redirect?: RequestRedirect;
  },
): Promise<Response> {
  const normalizedPath = pathAndQuery.startsWith("/") ? pathAndQuery : `/${pathAndQuery}`;
  const session = activeLinks.get(env.id);
  if (!session || session.ws.readyState !== 1) {
    const targetUrl = new URL(normalizedPath, env.upstreamUrl).toString();
    return fetch(targetUrl, {
      method: init?.method,
      headers: init?.headers,
      body: init?.body,
      signal: init?.signal,
      redirect: init?.redirect ?? "manual",
    });
  }

  const signal = init?.signal;
  if (signal?.aborted) {
    throw signal.reason instanceof Error ? signal.reason : new DOMException("Aborted", "AbortError");
  }

  const streamId = session.allocStreamId();
  const method = (init?.method || "GET").toUpperCase();
  const headers = headersToPairs(init?.headers);

  return new Promise<Response>((resolve, reject) => {
    const onAbort = () => {
      const st = session.httpStreams.get(streamId);
      if (!st) return;
      clearTimeout(st.metaTimer);
      session.httpStreams.delete(streamId);
      session.sendFrame(streamId, FRAME_HTTP_REQ_ABORT);
      const err = signal?.reason instanceof Error ? signal.reason : new DOMException("Aborted", "AbortError");
      if (!st.metaSettled) {
        st.metaSettled = true;
        st.rejectMeta(err);
      } else if (!st.bodyClosed && st.bodyController) {
        st.bodyClosed = true;
        try { st.bodyController.error(err); } catch {}
      }
    };

    const metaTimer = setTimeout(() => {
      const st = session.httpStreams.get(streamId);
      if (!st || st.metaSettled) return;
      st.metaSettled = true;
      session.httpStreams.delete(streamId);
      st.onAbortCleanup?.();
      session.sendFrame(streamId, FRAME_HTTP_REQ_ABORT);
      st.rejectMeta(new Error("node-link HTTP response timeout"));
    }, DEFAULT_HTTP_META_TIMEOUT_MS);

    const stream: PendingHttpStream = {
      streamId,
      resolveMeta: resolve,
      rejectMeta: reject,
      metaSettled: false,
      metaTimer,
      bodyController: null,
      bodyClosed: false,
      onAbortCleanup: signal
        ? () => {
            signal.removeEventListener("abort", onAbort);
          }
        : undefined,
    };

    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }

    session.httpStreams.set(streamId, stream);
    const metaSent = session.sendFrame(
      streamId,
      FRAME_HTTP_REQ_META,
      JSON.stringify({ method, path: normalizedPath, headers }),
    );
    if (!metaSent) {
      clearTimeout(metaTimer);
      session.httpStreams.delete(streamId);
      stream.onAbortCleanup?.();
      reject(new Error("node-link send failed"));
      return;
    }

    void streamBodyToLink(session, streamId, init?.body, signal).catch(() => {
      session.sendFrame(streamId, FRAME_HTTP_REQ_ABORT);
    });
  });
}

/**
 * Unified WebSocket connector to a T3 environment:
 * - Uses the active outbound WSS node-link if connected
 * - Otherwise opens a direct WebSocket to `env.upstreamUrl`
 */
export function openEnvUpstreamWs(
  env: T3EnvironmentConfig,
  pathAndQuery: string,
  opts: {
    headers?: Record<string, string>;
    protocols?: string[];
  } = {},
): UpstreamWsHandle {
  const normalizedPath = pathAndQuery.startsWith("/") ? pathAndQuery : `/${pathAndQuery}`;
  const session = activeLinks.get(env.id);
  if (session && session.ws.readyState === 1) {
    const streamId = session.allocStreamId();
    const wsStream = new NodeLinkWsStream(session, streamId);
    session.wsStreams.set(streamId, wsStream);
    const ok = session.sendFrame(
      streamId,
      FRAME_WS_OPEN,
      JSON.stringify({
        path: normalizedPath,
        headers: opts.headers || {},
        protocols: opts.protocols,
      }),
    );
    if (!ok) {
      queueMicrotask(() => wsStream._handleError("node-link ws open failed"));
    }
    return wsStream;
  }

  const wsUrl = new URL(normalizedPath, env.upstreamUrl);
  wsUrl.protocol = wsUrl.protocol === "https:" ? "wss:" : "ws:";
  return new NativeWsWrapper(wsUrl.toString(), opts);
}
