import * as Mime from "effect/http/Mime";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthProvidersManageScope,
  EnvironmentHttpApi,
} from "@t3tools/contracts";
import { isDevProxiedPath } from "@t3tools/shared/devProxy";
import {
  injectMcpAppCookieBootstrap,
  injectMcpAppDocumentBootstrap,
  injectMcpAppThemeBootstrap,
} from "@t3tools/shared/mcpApp";
import { FILE_PREVIEW_SCROLL_SCRIPT } from "@t3tools/shared/htmlRender";
import { hostPreviewMimeTypeFromExtension } from "@t3tools/shared/filePreview";
import {
  DESKTOP_READINESS_CHALLENGE_MAX_LENGTH,
  DESKTOP_READINESS_CHALLENGE_PARAM,
  DESKTOP_READINESS_PROOF_PATH,
  desktopReadinessProof,
} from "@t3tools/shared/desktopReadinessProof";
import { decodeOtlpTraceRecords } from "@t3tools/shared/observability";
import { isBlockedTelemetryUrl } from "@t3tools/shared/otelEnvironment";
import * as ByteSize from "effect/ByteSize";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Tracer from "effect/Tracer";
import { cast, pipe } from "effect/Function";
import {
  HttpClient,
  HttpClientResponse,
  HttpEffect,
  HttpMiddleware,
  HttpRouter,
  HttpServerResponse,
  HttpServerRequest,
  HttpServerRespondable,
} from "effect/http";
import * as HttpIncomingMessage from "effect/http/HttpIncomingMessage";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import { OtlpTracer, OtlpSerialization } from "effect/observability";

import * as ServerConfig from "./config.ts";
import { ASSET_ROUTE_PREFIX, readMcpAppHtml, resolveAsset } from "./assets/AssetAccess.ts";
import { sourceControlMediaResponse } from "./assets/sourceControlMediaResponse.ts";
import { statMediaFile, streamMediaFile, type OpenMediaFile } from "./assets/MediaFile.ts";
import {
  ATTACHMENT_UPLOAD_ROUTE_PREFIX,
  completeAttachmentUploadChunks,
  storeAttachmentUpload,
  storeAttachmentUploadChunk,
  validateAttachmentUploadToken,
} from "./assets/AttachmentUpload.ts";
import * as BrowserTraceCollector from "./observability/BrowserTraceCollector.ts";
import * as EnvironmentAuth from "./auth/EnvironmentAuth.ts";
import { traceRelayRequest } from "./cloud/traceRelayRequest.ts";
import {
  annotateEnvironmentRequest,
  failEnvironmentScopeRequired,
  failEnvironmentAuthInvalid,
  failEnvironmentInternal,
  requireEnvironmentScope,
} from "./auth/http.ts";
import * as ServerEnvironment from "./environment/ServerEnvironment.ts";
import * as ProviderSessionManager from "./orchestration-v2/ProviderSessionManager.ts";
import * as ProviderRegistry from "./provider/ProviderRegistry.ts";
import {
  browserApiCorsAllowedHeaders,
  browserApiCorsAllowedMethods,
  DESKTOP_RENDERER_ORIGINS,
  MCP_HTTP_PATH,
} from "./httpCors.ts";
import { requestUrl } from "./requestUrl.ts";
import {
  hashStaticContent,
  selectStaticEncoding,
  STATIC_ASSET_CACHE_MAX_ENTRY_BYTES,
  STATIC_BROTLI_QUALITY,
  STATIC_GZIP_LEVEL,
  StaticAssetCache,
  StaticBuildManifestCache,
  type StaticCompressionEncoding,
} from "./staticAssetCache.ts";

const OTLP_TRACES_PROXY_PATH = "/api/observability/v1/traces";
const LOOPBACK_HOSTNAMES = new Set(["127.0.0.1", "::1", "localhost"]);
const SVG_CONTENT_SECURITY_POLICY = "default-src 'none'; style-src 'unsafe-inline'; sandbox";
// Opaque origin blocks cookies, storage and API access while allowing scripts.
// Agent HTML can open without a click, so disallow blocking modals.
const HTML_CONTENT_SECURITY_POLICY =
  "sandbox allow-scripts allow-forms allow-popups allow-downloads";

const XML_DOCUMENT_MIME_TYPE_PATTERN = /(?:\/xml(?:$|-)|\+xml$)/i;
// Proxies may strip disposition; force document-capable downloads to octet-stream.
const DOWNLOAD_MIME_TYPE_PATTERN = /^[\w!#$&^.+-]+\/[\w!#$&^.+-]+$/;
const isSafeDownloadMimeType = (mimeType: string): boolean =>
  DOWNLOAD_MIME_TYPE_PATTERN.test(mimeType) &&
  !/^text\/html$/i.test(mimeType.trim()) &&
  !XML_DOCUMENT_MIME_TYPE_PATTERN.test(mimeType.trim());

// The served type and its sandbox policy come from this one answer, so they cannot disagree.
const inlineAssetMimeType = (filePath: string, claimed: string | undefined): string => {
  const claimedType = claimed?.split(";", 1)[0]?.trim().toLowerCase();
  if (claimedType !== undefined && DOWNLOAD_MIME_TYPE_PATTERN.test(claimedType)) return claimedType;
  return (
    hostPreviewMimeTypeFromExtension(/\.[^./\\]+$/.exec(filePath)?.[0] ?? "") ??
    Option.getOrElse(Mime.getType(filePath), () => "application/octet-stream")
  );
};

export function downloadContentDisposition(fileName?: string): string {
  if (fileName === undefined) {
    return "attachment";
  }
  // toWellFormed: encodeURIComponent throws URIError on unpaired surrogates.
  const sanitized = fileName.toWellFormed().replace(/[\p{Cc}"\\]/gu, "_");
  const asciiFallback = sanitized.replace(/[^\u0020-\u007e]/g, "_");
  const needsExtended = asciiFallback !== sanitized;
  const extendedName = encodeURIComponent(sanitized).replace(
    /['()*]/g,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `attachment; filename="${asciiFallback}"${
    needsExtended ? `; filename*=UTF-8''${extendedName}` : ""
  }`;
}

export function assetResponseHeaders(
  filePath: string,
  options?: {
    readonly download?: boolean;
    readonly fileName?: string;
    readonly mimeType?: string;
  },
): Record<string, string> {
  const base = { "Cache-Control": "private, max-age=3600", "X-Content-Type-Options": "nosniff" };
  if (options?.download) {
    return {
      ...base,
      "Content-Disposition": downloadContentDisposition(options.fileName),
      "Content-Security-Policy": "default-src 'none'; sandbox",
      "Content-Type":
        options.mimeType !== undefined && isSafeDownloadMimeType(options.mimeType)
          ? options.mimeType
          : "application/octet-stream",
    };
  }
  const mimeType = inlineAssetMimeType(filePath, options?.mimeType);
  if (mimeType === "text/html") {
    return {
      ...base,
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy": HTML_CONTENT_SECURITY_POLICY,
    };
  }
  return {
    ...base,
    "Content-Type": mimeType,
    // XML types render as documents, so they get the same policy as SVG.
    ...(XML_DOCUMENT_MIME_TYPE_PATTERN.test(mimeType)
      ? { "Content-Security-Policy": SVG_CONTENT_SECURITY_POLICY }
      : {}),
  };
}

function assetByteRange(header: string, size: bigint) {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(header.trim());
  if (!match || (!match[1] && !match[2])) return null;
  const first = match[1] ? BigInt(match[1]) : null;
  const last = match[2] ? BigInt(match[2]) : null;
  if (first !== null && last !== null && last < first) return null;
  if (size === 0n || (first !== null && first >= size) || (first === null && last === 0n)) {
    return { _tag: "Unsatisfiable" as const };
  }
  const start = first ?? (last! >= size ? 0n : size - last!);
  const end = first === null || last === null || last >= size ? size - 1n : last;
  if (!Number.isSafeInteger(Number(start)) || !Number.isSafeInteger(Number(end))) {
    return { _tag: "Unsatisfiable" as const };
  }
  return {
    _tag: "Range" as const,
    offset: start,
    bytesToRead: end - start + 1n,
    contentRange: `bytes ${start}-${end}/${size}`,
  };
}

export const assetFileResponse = Effect.fn("assetFileResponse")(function* (
  asset: {
    readonly path: string;
    readonly download?: boolean;
    readonly fileName?: string;
    readonly mimeType?: string;
    readonly file?: OpenMediaFile;
    readonly renderIntent?: "mcp-app" | "file-preview";
  },
  rangeHeader?: string,
  ifRangeHeader?: string,
  method: "GET" | "HEAD" = "GET",
) {
  const headers = assetResponseHeaders(asset.path, asset);
  if (asset.renderIntent === "file-preview") {
    // The signed URL stays the same while the workspace file changes, so a reload must revalidate.
    headers["Cache-Control"] = "private, no-cache";
  }
  if (
    asset.renderIntent === "mcp-app" &&
    !asset.download &&
    headers["Content-Type"] === "text/html; charset=utf-8"
  ) {
    const bytes = yield* readMcpAppHtml(asset.path);
    if (bytes === null) {
      return HttpServerResponse.text("MCP app is too large to preview.", { status: 413 });
    }
    const body = pipe(
      new TextDecoder().decode(bytes),
      injectMcpAppThemeBootstrap,
      injectMcpAppCookieBootstrap,
      // Applied last so it is the document's first script.
      injectMcpAppDocumentBootstrap,
      (html) => new TextEncoder().encode(html),
    );
    headers["Content-Length"] = String(body.byteLength);
    return method === "HEAD"
      ? HttpServerResponse.empty({ status: 200, headers })
      : HttpServerResponse.uint8Array(body, { headers });
  }
  if (
    asset.renderIntent === "file-preview" &&
    !asset.download &&
    headers["Content-Type"] === "text/html; charset=utf-8"
  ) {
    const bytes = yield* readMcpAppHtml(asset.path);
    // A page too large to buffer is served as is, without scroll restoration.
    if (bytes !== null) {
      const script = new TextEncoder().encode(FILE_PREVIEW_SCROLL_SCRIPT);
      const body = new Uint8Array(bytes.byteLength + script.byteLength);
      body.set(bytes);
      body.set(script, bytes.byteLength);
      headers["Content-Length"] = String(body.byteLength);
      return method === "HEAD"
        ? HttpServerResponse.empty({ status: 200, headers })
        : HttpServerResponse.uint8Array(body, { headers });
    }
  }
  const mediaFile = asset.file;
  const mediaInfo = mediaFile ? yield* statMediaFile(asset.path, mediaFile) : undefined;
  const isMedia = /^(?:audio|video)\//i.test(asset.mimeType ?? "");
  if (isMedia) {
    // Without file identity, validators cannot guarantee byte equality; attachments must also expire with their URL.
    headers["Cache-Control"] = "private, no-store";
  }
  let status = 200;
  let offset = 0n;
  let bytesToRead: bigint | undefined;
  {
    headers["Accept-Ranges"] = "bytes";
    // If-Range requires a matching validator. A full response is safe when we cannot validate it.
    if (method === "GET" && rangeHeader && ifRangeHeader === undefined) {
      const fs = yield* FileSystem.FileSystem;
      const info = mediaInfo ?? (yield* fs.stat(asset.path));
      const range = assetByteRange(rangeHeader, info.size);
      if (range?._tag === "Unsatisfiable") {
        return HttpServerResponse.empty({
          status: 416,
          headers: { ...headers, "Content-Range": `bytes */${info.size}` },
        });
      }
      if (range?._tag === "Range") {
        status = 206;
        offset = range.offset;
        bytesToRead = range.bytesToRead;
        headers["Content-Range"] = range.contentRange;
      }
    }
  }
  if (mediaFile && mediaInfo) {
    const size = bytesToRead ?? mediaInfo.size;
    headers["Content-Length"] = String(size);
    if (!isMedia) {
      headers["Last-Modified"] = mediaInfo.mtime.toUTCString();
      headers.ETag = `W/"${mediaInfo.size.toString(16)}-${mediaInfo.mtimeMs.toString(16)}"`;
    }
    if (method === "HEAD" || size === 0n) {
      return HttpServerResponse.empty({ status, headers });
    }
    const body = streamMediaFile(mediaFile, offset, size);
    if (!body) {
      return HttpServerResponse.text("File is too large to preview.", { status: 413 });
    }
    return HttpServerResponse.stream(body, {
      status,
      headers,
    });
  }
  return yield* HttpServerResponse.file(asset.path, { status, offset, bytesToRead, headers });
});

// The default body limit for API routes. Routes that take more set their own limit.
export const API_MAX_BODY_BYTES = 1024 * 1024;
export const layerApiBodyLimit = HttpRouter.middleware(
  Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(API_MAX_BODY_BYTES)),
).layer;

export const layerHttpCompression = HttpRouter.middleware(
  HttpMiddleware.compression({
    levels: {
      br: STATIC_BROTLI_QUALITY,
      gzip: STATIC_GZIP_LEVEL,
    },
  }),
  {
    global: true,
  },
);

function withVaryOrigin(
  response: HttpServerResponse.HttpServerResponse,
): HttpServerResponse.HttpServerResponse {
  const existing = response.headers.vary;
  if (
    existing !== undefined &&
    existing.split(",").some((token) => token.trim().toLowerCase() === "origin")
  ) {
    return response;
  }
  return HttpServerResponse.setHeader(
    response,
    "vary",
    existing ? `${existing}, Origin` : "Origin",
  );
}

export const layerBrowserApiCors = Layer.unwrap(
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const devOrigin = config.devUrl?.origin;
    // Credentialed dev requests need explicit Vite/Electron origins; originless desktop/native
    // requests and packaged servers use the non-credentialed wildcard.
    const wildcardCors = HttpMiddleware.cors({
      allowedMethods: browserApiCorsAllowedMethods,
      allowedHeaders: browserApiCorsAllowedHeaders,
      maxAge: 600,
    });
    const devCors = devOrigin
      ? HttpMiddleware.cors({
          allowedOrigins: [devOrigin, ...DESKTOP_RENDERER_ORIGINS, ...config.devAllowedOrigins],
          credentials: true,
          allowedMethods: browserApiCorsAllowedMethods,
          allowedHeaders: browserApiCorsAllowedHeaders,
          maxAge: 600,
        })
      : undefined;
    return HttpRouter.middleware(
      (httpEffect) => {
        const withWildcardCors = wildcardCors(httpEffect);
        const withDevCors = devCors ? devCors(httpEffect) : undefined;
        return Effect.flatMap(HttpServerRequest.HttpServerRequest, (request) => {
          if (request.url.split("?", 1)[0] === MCP_HTTP_PATH) return httpEffect;
          if (!withDevCors) return withWildcardCors;
          if (request.headers.origin !== undefined) return withDevCors;
          if (request.method === "OPTIONS") {
            return Effect.map(withWildcardCors, withVaryOrigin);
          }
          return HttpEffect.appendPreResponseHandler((_request, response) =>
            Effect.succeed(withVaryOrigin(response)),
          ).pipe(Effect.andThen(withWildcardCors));
        });
      },
      { global: true },
    );
  }),
);

function isLoopbackHostname(hostname: string): boolean {
  const normalizedHostname = hostname
    .trim()
    .toLowerCase()
    .replace(/^\[(.*)\]$/, "$1");
  return LOOPBACK_HOSTNAMES.has(normalizedHostname);
}

function resolveDevRedirectUrl(devUrl: URL, requestUrl: URL): string {
  const redirectUrl = new URL(devUrl.toString());
  redirectUrl.pathname = requestUrl.pathname;
  redirectUrl.search = requestUrl.search;
  redirectUrl.hash = requestUrl.hash;
  return redirectUrl.toString();
}

const authenticateRawRouteWithScope =
  /* Request instrumentation already owns the span; keep this helper in that context. */
  Effect.fnUntraced(function* (
    scope: typeof AuthOrchestrationReadScope | typeof AuthOrchestrationOperateScope,
  ) {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
    const session = yield* serverAuth.authenticateHttpRequest(request).pipe(
      Effect.catchIf(EnvironmentAuth.isServerAuthCredentialError, (error) =>
        failEnvironmentAuthInvalid(
          EnvironmentAuth.serverAuthCredentialReason(error),
          EnvironmentAuth.serverAuthDpopFailureReason(error),
        ),
      ),
      Effect.catchIf(EnvironmentAuth.isServerAuthInternalError, (error) =>
        failEnvironmentInternal("internal_error", error),
      ),
    );
    if (!session.scopes.includes(scope)) {
      return yield* failEnvironmentScopeRequired(scope);
    }
  });

export const layerServerEnvironmentHttpApi = HttpApiBuilder.group(
  EnvironmentHttpApi,
  "metadata",
  Effect.fnUntraced(function* (handlers) {
    const serverEnvironment = yield* ServerEnvironment.ServerEnvironment;
    return handlers.handle(
      "descriptor",
      Effect.fn("environment.metadata.descriptor")(function* (args) {
        yield* annotateEnvironmentRequest(args.endpoint.name);
        return yield* serverEnvironment.getDescriptor;
      }, traceRelayRequest),
    );
  }),
);

export const layerProviderControlHttpApi = HttpApiBuilder.group(
  EnvironmentHttpApi,
  "providers",
  Effect.fnUntraced(function* (handlers) {
    const providerSessionManager = yield* ProviderSessionManager.ProviderSessionManagerV2;
    const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
    return handlers.handle(
      "restart",
      Effect.fn("environment.providers.restart")(function* (args) {
        yield* annotateEnvironmentRequest(args.endpoint.name);
        yield* requireEnvironmentScope(AuthProvidersManageScope);
        const outcome = yield* providerSessionManager
          .restartInstance({
            instanceId: args.payload.instanceId,
            mode: args.payload.mode ?? "when_idle",
          })
          .pipe(Effect.catch((cause) => failEnvironmentInternal("internal_error", cause)));
        let refreshed = false;
        if (args.payload.refresh !== false) {
          yield* providerRegistry.refreshInstance(args.payload.instanceId);
          refreshed = true;
        }
        return {
          instanceId: args.payload.instanceId,
          status: outcome.status,
          releasedCount: outcome.releasedCount,
          busyThreadIds: outcome.busyThreadIds,
          refreshed,
        };
      }, traceRelayRequest),
    );
  }),
);

// Answers only for a launch that was handed a readiness secret, so the desktop app can tell the
// backend it started from any other listener at the same address.
export const layerDesktopReadinessProofRoute = HttpRouter.add(
  "GET",
  DESKTOP_READINESS_PROOF_PATH,
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const request = yield* HttpServerRequest.HttpServerRequest;
    const secret = config.desktopReadinessSecret;
    const challenge = Option.getOrUndefined(requestUrl(request))?.searchParams.get(
      DESKTOP_READINESS_CHALLENGE_PARAM,
    );
    if (
      secret === undefined ||
      !challenge ||
      challenge.length > DESKTOP_READINESS_CHALLENGE_MAX_LENGTH
    ) {
      return HttpServerResponse.empty({ status: 404 });
    }
    return HttpServerResponse.text(yield* desktopReadinessProof(secret, challenge));
  }),
);

class DecodeOtlpTraceRecordsError extends Schema.TaggedError<DecodeOtlpTraceRecordsError>()(
  "DecodeOtlpTraceRecordsError",
  { cause: Schema.Defect() },
) {}

// Tracing once-per-second renderer exports would create more spans than it forwards.
export const layerOtlpTracesProxyRoute = HttpRouter.add(
  "POST",
  OTLP_TRACES_PROXY_PATH,
  Effect.gen(function* () {
    yield* authenticateRawRouteWithScope(AuthOrchestrationOperateScope);
    const request = yield* HttpServerRequest.HttpServerRequest;
    const config = yield* ServerConfig.ServerConfig;
    const otlpTracesUrl = config.otlpTracesUrl;
    const otlpHeaders = config.otlpTracesExport.headers;
    const browserTraceCollector = yield* BrowserTraceCollector.BrowserTraceCollector;
    const httpClient = yield* HttpClient.HttpClient;
    const serialization = yield* OtlpSerialization.OtlpSerialization;
    const bodyJson = cast<unknown, OtlpTracer.TraceData>(yield* request.json);

    yield* Effect.try({
      try: () => decodeOtlpTraceRecords(bodyJson),
      catch: (cause) => new DecodeOtlpTraceRecordsError({ cause }),
    }).pipe(
      Effect.flatMap((records) => browserTraceCollector.record(records)),
      Effect.catch((cause) => Effect.logWarning("Failed to decode browser OTLP traces", { cause })),
    );

    if (otlpTracesUrl === undefined || isBlockedTelemetryUrl(otlpTracesUrl)) {
      return HttpServerResponse.empty({ status: 204 });
    }

    return yield* httpClient
      .post(otlpTracesUrl, {
        body: serialization.traces(bodyJson),
        headers: otlpHeaders,
      })
      .pipe(
        Effect.flatMap(HttpClientResponse.filterStatusOk),
        Effect.as(HttpServerResponse.empty({ status: 204 })),
        Effect.tapError((cause) =>
          Effect.logWarning("Failed to export browser OTLP traces", {
            cause,
            otlpTracesUrl,
          }),
        ),
        Effect.orElseSucceed(() =>
          HttpServerResponse.text("Trace export failed.", { status: 502 }),
        ),
      );
  }).pipe(
    Effect.catchTags({
      EnvironmentAuthInvalidError: HttpServerRespondable.toResponse,
      EnvironmentInternalError: HttpServerRespondable.toResponse,
      EnvironmentScopeRequiredError: HttpServerRespondable.toResponse,
    }),
    Effect.withTracerEnabled(false),
  ),
);

const UNTRACED_REQUEST_PATHS: ReadonlySet<string> = new Set([OTLP_TRACES_PROXY_PATH]);

// HttpRouter.serve builds routes privately; provide the server-wide TracerDisabledWhen to the served layer.
const layerUntracedRequests = Layer.succeed(HttpMiddleware.TracerDisabledWhen)((request) => {
  const queryIndex = request.url.indexOf("?");
  return UNTRACED_REQUEST_PATHS.has(
    queryIndex === -1 ? request.url : request.url.slice(0, queryIndex),
  );
});

// Signed URLs carry their bearer token in the path; spans and request logs record it as REDACTED.
const SIGNED_URL_ROUTE_OPTIONS = { redactedParams: ["*"] };

export const withUntracedRequests = Layer.provide(layerUntracedRequests);

// Request spans otherwise parent to the server's lifetime span, so every request shares one trace id.
export const withRootRequestSpans = <A, E, R>(layer: Layer.Layer<A, E, R>) =>
  Layer.fromBuild((memoMap, scope) =>
    Layer.buildWithMemoMap(layer, memoMap, scope).pipe(
      // ParentSpan is optional to every reader, so removing it leaves R satisfied.
      Effect.updateContext(
        (context: Context.Context<R>) =>
          Context.omit(Tracer.ParentSpan)(context) as Context.Context<R>,
      ),
    ),
  );

export const layerAssetRoute = HttpRouter.add(
  "GET",
  `${ASSET_ROUTE_PREFIX}/*`,
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const url = requestUrl(request);
    if (Option.isNone(url)) {
      return HttpServerResponse.text("Bad Request", { status: 400 });
    }

    const suffix = url.value.pathname.slice(`${ASSET_ROUTE_PREFIX}/`.length);
    const separatorIndex = suffix.indexOf("/");
    if (separatorIndex <= 0) {
      return HttpServerResponse.text("Not Found", { status: 404 });
    }

    const asset = yield* resolveAsset(
      suffix.slice(0, separatorIndex),
      suffix.slice(separatorIndex + 1),
    );
    if (!asset) {
      return HttpServerResponse.text("Not Found", { status: 404 });
    }
    if (asset.kind === "bytes") {
      return HttpServerResponse.uint8Array(asset.bytes, {
        contentType: asset.mimeType,
        headers: { "cache-control": "private, max-age=3600", "x-content-type-options": "nosniff" },
      });
    }
    if (asset.kind === "source-control-media") {
      return yield* sourceControlMediaResponse(asset, request.headers).pipe(
        Effect.tapError((cause) =>
          // The URL can carry a token in its query string, and the error keeps the request it
          // failed on; the host and the failure kind are enough to diagnose.
          Effect.logWarning("Failed to fetch source control media.", {
            host: URL.canParse(asset.url) ? new URL(asset.url).host : undefined,
            reason: cause.reason._tag,
          }),
        ),
        Effect.orElseSucceed(() =>
          HttpServerResponse.empty({
            status: 502,
            headers: { "cache-control": "private, no-store", "x-content-type-options": "nosniff" },
          }),
        ),
      );
    }
    return yield* assetFileResponse(
      asset,
      request.method === "GET" ? request.headers.range : undefined,
      request.headers["if-range"],
      request.method === "HEAD" ? "HEAD" : "GET",
    ).pipe(
      Effect.orElseSucceed(() => HttpServerResponse.text("Internal Server Error", { status: 500 })),
    );
  }),
  SIGNED_URL_ROUTE_OPTIONS,
);

const layerAttachmentUploadPostRoute = HttpRouter.add(
  "POST",
  `${ATTACHMENT_UPLOAD_ROUTE_PREFIX}/*`,
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const url = requestUrl(request);
    if (Option.isNone(url)) {
      return HttpServerResponse.text("Bad Request", { status: 400 });
    }

    const token = url.value.pathname.slice(`${ATTACHMENT_UPLOAD_ROUTE_PREFIX}/`.length);
    if (!token) {
      return HttpServerResponse.text("Not Found", { status: 404 });
    }
    const claims = yield* validateAttachmentUploadToken(token);
    if (!claims) {
      return HttpServerResponse.text("Not Found", { status: 404 });
    }

    if (url.value.searchParams.get("complete") === "1") {
      const totalChunks = Number(url.value.searchParams.get("chunks"));
      const completed = yield* completeAttachmentUploadChunks(claims, { totalChunks });
      return completed.ok
        ? HttpServerResponse.empty({ status: 204 })
        : HttpServerResponse.text(completed.detail, { status: completed.status });
    }

    const contentLengthHeader = request.headers["content-length"];
    if (
      contentLengthHeader !== undefined &&
      (!Number.isInteger(Number(contentLengthHeader)) ||
        Number(contentLengthHeader) !== claims.sizeBytes)
    ) {
      return HttpServerResponse.text("Content-Length must match the upload size.", {
        status: 400,
      });
    }

    // Keep the request stream in the route scope until the response is sent.
    const bodyPull = yield* Stream.toPull(request.stream);
    const stored = yield* storeAttachmentUpload(claims, Stream.fromPull(Effect.succeed(bodyPull)));
    return stored.ok
      ? HttpServerResponse.empty({ status: 204 })
      : HttpServerResponse.text(stored.detail, { status: stored.status });
  }),
  SIGNED_URL_ROUTE_OPTIONS,
);

const layerAttachmentUploadChunkRoute = HttpRouter.add(
  "PUT",
  `${ATTACHMENT_UPLOAD_ROUTE_PREFIX}/*`,
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const url = requestUrl(request);
    if (Option.isNone(url)) {
      return HttpServerResponse.text("Bad Request", { status: 400 });
    }

    const token = url.value.pathname.slice(`${ATTACHMENT_UPLOAD_ROUTE_PREFIX}/`.length);
    if (!token) {
      return HttpServerResponse.text("Not Found", { status: 404 });
    }
    const claims = yield* validateAttachmentUploadToken(token);
    if (!claims) {
      return HttpServerResponse.text("Not Found", { status: 404 });
    }

    const chunkIndex = Number(url.value.searchParams.get("chunk"));
    const totalChunks = Number(url.value.searchParams.get("chunks"));
    const offset = Number(url.value.searchParams.get("offset"));

    const bodyPull = yield* Stream.toPull(request.stream);
    const stored = yield* storeAttachmentUploadChunk(
      claims,
      { chunkIndex, totalChunks, offset },
      Stream.fromPull(Effect.succeed(bodyPull)),
    );
    return stored.ok
      ? HttpServerResponse.empty({ status: 204 })
      : HttpServerResponse.text(stored.detail, { status: stored.status });
  }),
  SIGNED_URL_ROUTE_OPTIONS,
);

export const layerAttachmentUploadRoute = Layer.mergeAll(
  layerAttachmentUploadPostRoute,
  layerAttachmentUploadChunkRoute,
);

const openStaticFile = Effect.fn("openStaticFile")(function* (filePath: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const pathInfo = yield* fileSystem.stat(filePath).pipe(Effect.orElseSucceed(() => null));
  if (pathInfo?.type !== "File") return null;
  const file = yield* fileSystem.open(filePath, { flag: "r" }).pipe(
    Effect.catchTags({
      PlatformError: (error) =>
        error.reason._tag === "NotFound" ? Effect.succeed(null) : Effect.fail(error),
    }),
  );
  // Electron asar can stat and read files even when opening a handle returns NotFound.
  // Refresh path metadata because the file may have been replaced since the first stat.
  const info = yield* file === null ? fileSystem.stat(filePath) : file.stat;
  return info.type === "File" ? { file, info } : null;
});

const streamStaticFile = (file: FileSystem.File, size: bigint) =>
  Stream.unfold(
    0n,
    Effect.fnUntraced(function* (offset: bigint) {
      if (offset >= size) return;
      const remaining = size - offset;
      const bytes = yield* file.readAlloc(Number(remaining < 65_536n ? remaining : 65_536n));
      if (Option.isNone(bytes)) return;
      return [bytes.value, offset + BigInt(bytes.value.byteLength)] as const;
    }),
  );

const readOpenedStaticFile = Effect.fn("readOpenedStaticFile")(function* (
  file: FileSystem.File,
  size: bigint,
) {
  const total = Number(size);
  if (total === 0) return new Uint8Array(0);
  const out = new Uint8Array(total);
  let offset = 0;
  while (offset < total) {
    const remaining = total - offset;
    const chunk = yield* file.readAlloc(remaining < 65_536 ? remaining : 65_536);
    if (Option.isNone(chunk)) break;
    out.set(chunk.value, offset);
    offset += chunk.value.byteLength;
  }
  return offset === total ? out : out.subarray(0, offset);
});

const withCachedEncodingHeaders = (
  headers: Record<string, string>,
  encoding: StaticCompressionEncoding,
): Record<string, string> => ({
  ...headers,
  Vary: "Accept-Encoding",
  // "identity" tells Effect's compression middleware to opt out and strip the header.
  "Content-Encoding": encoding,
});

const isUnchangedRequest = (
  request: HttpServerRequest.HttpServerRequest,
  etag: string | undefined,
  lastModified: string | undefined,
): boolean => {
  // If-None-Match precedes dates and uses weak GET/HEAD comparison even across compression.
  const ifNoneMatch = request.headers["if-none-match"];
  const ifModifiedSince = request.headers["if-modified-since"];
  return ifNoneMatch !== undefined
    ? ifNoneMatch.split(",").some((value) => {
        const candidate = value.trim();
        return (
          candidate === "*" ||
          (etag !== undefined && candidate.replace(/^W\//i, "") === etag.slice(2))
        );
      })
    : ifModifiedSince !== undefined &&
        lastModified !== undefined &&
        Date.parse(lastModified) <= Date.parse(ifModifiedSince);
};

// The app can approve agents and start threads in one click, so no other site may frame it.
const SPA_FRAME_HEADERS = {
  "Content-Security-Policy": "frame-ancestors 'none'",
  "X-Frame-Options": "DENY",
};

const handleStaticAndDevRequest = Effect.fn("handleStaticAndDevRequest")(
  function* (assetCache: StaticAssetCache, manifestCache: StaticBuildManifestCache) {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const url = requestUrl(request);

    if (Option.isNone(url)) {
      return HttpServerResponse.text("Bad Request", { status: 400 });
    }

    const config = yield* ServerConfig.ServerConfig;
    if (config.devUrl && isDevProxiedPath(url.value.pathname)) {
      return HttpServerResponse.text("Not Found", { status: 404 });
    }

    if (config.devUrl && isLoopbackHostname(url.value.hostname)) {
      return HttpServerResponse.redirect(resolveDevRedirectUrl(config.devUrl, url.value), {
        status: 302,
      });
    }

    const staticDir =
      config.staticDir ?? (config.devUrl ? yield* ServerConfig.resolveStaticDir() : undefined);
    if (!staticDir && config.devUrl) {
      // `vp run dev --share --built` prints the pairing URL before its first
      // web build lands in apps/web/dist. Reload until it does.
      return HttpServerResponse.text(
        '<!doctype html><meta http-equiv="refresh" content="2"><p>Waiting for the first web build. This page reloads by itself.</p>',
        { status: 503, contentType: "text/html", headers: { "Retry-After": "2" } },
      );
    }
    if (!staticDir) {
      return HttpServerResponse.text("No static directory configured and no dev URL set.", {
        status: 503,
      });
    }

    const path = yield* Path.Path;
    const staticRoot = path.resolve(staticDir);
    const staticRequestPath = url.value.pathname === "/" ? "/index.html" : url.value.pathname;
    const rawStaticRelativePath = staticRequestPath.replace(/^[/\\]+/, "");
    const hasRawLeadingParentSegment = rawStaticRelativePath.startsWith("..");
    const staticRelativePath = path.normalize(rawStaticRelativePath).replace(/^[/\\]+/, "");
    const hasPathTraversalSegment = staticRelativePath.startsWith("..");
    if (
      staticRelativePath.length === 0 ||
      hasRawLeadingParentSegment ||
      hasPathTraversalSegment ||
      staticRelativePath.includes("\0")
    ) {
      return HttpServerResponse.text("Invalid static file path", { status: 400 });
    }

    const isWithinStaticRoot = (candidate: string) =>
      candidate === staticRoot ||
      candidate.startsWith(staticRoot.endsWith(path.sep) ? staticRoot : `${staticRoot}${path.sep}`);

    let filePath = path.resolve(staticRoot, staticRelativePath);
    if (!isWithinStaticRoot(filePath)) {
      return HttpServerResponse.text("Invalid static file path", { status: 400 });
    }

    const ext = path.extname(filePath);
    if (!ext) {
      filePath = path.resolve(filePath, "index.html");
      if (!isWithinStaticRoot(filePath)) {
        return HttpServerResponse.text("Invalid static file path", { status: 400 });
      }
    }

    const acceptEncoding = request.headers["accept-encoding"];
    const manifestSnapshot = yield* manifestCache.getSnapshot(staticRoot);
    const initialRelativePath = path.relative(staticRoot, filePath).replaceAll("\\", "/");
    const initialMimeType = Option.getOrElse(Mime.getType(filePath), () => "application/octet-stream");
    const initialImmutable =
      initialMimeType !== "text/html" && manifestSnapshot.isImmutable(initialRelativePath);

    // Zero-syscall fast path for content-hashed immutable Vite build assets already in memory LRU.
    if (initialImmutable) {
      const cached = assetCache.getImmutable(filePath, acceptEncoding);
      if (cached) {
        const cachedHeaders: Record<string, string> = {
          "Cache-Control": "public, max-age=31536000, immutable",
          ...(cached.etag ? { ETag: cached.etag } : {}),
          ...(cached.lastModified ? { "Last-Modified": cached.lastModified } : {}),
        };
        if (isUnchangedRequest(request, cached.etag, cached.lastModified)) {
          return HttpServerResponse.empty({
            status: 304,
            headers: { ...cachedHeaders, Vary: "Accept-Encoding" },
          });
        }
        const encodedHeaders = withCachedEncodingHeaders(cachedHeaders, cached.encoding);
        if (request.method === "HEAD") {
          return HttpServerResponse.empty({
            status: 200,
            headers: {
              ...encodedHeaders,
              "Content-Type": cached.contentType,
              "Content-Length": String(cached.bytes.byteLength),
            },
          });
        }
        return HttpServerResponse.uint8Array(cached.bytes, {
          headers: encodedHeaders,
          contentType: cached.contentType,
        });
      }
    }

    let opened = yield* openStaticFile(filePath);
    if (!opened) {
      filePath = path.resolve(staticRoot, "index.html");
      opened = yield* openStaticFile(filePath);
      if (!opened) {
        return HttpServerResponse.text("Not Found", { status: 404 });
      }
    }
    const fileInfo = opened.info;
    const mimeType = Option.getOrElse(Mime.getType(filePath), () => "application/octet-stream");
    const isHtml = mimeType === "text/html";

    // A hash-like name is only trusted when staticRoot carries a Vite build manifest.
    const relativePath = path.relative(staticRoot, filePath).replaceAll("\\", "/");
    const immutable = !isHtml && manifestSnapshot.isImmutable(relativePath);
    const cacheControl = immutable ? "public, max-age=31536000, immutable" : "no-cache";
    const validators = (info: FileSystem.File.Info) => {
      // Deployments can preserve HTML size and mtime while changing its bundle URLs.
      const modifiedAt = isHtml ? undefined : Option.getOrUndefined(info.mtime);
      return modifiedAt
        ? {
            ETag: `W/"${info.size.toString(16)}-${modifiedAt.getTime().toString(16)}"`,
            "Last-Modified": modifiedAt.toUTCString(),
          }
        : {};
    };
    const headers: Record<string, string> = {
      "Cache-Control": cacheControl,
      ...(isHtml ? SPA_FRAME_HEADERS : {}),
      ...validators(fileInfo),
    };
    const etag = headers.ETag;
    const lastModified = headers["Last-Modified"];

    if (!isHtml && isUnchangedRequest(request, etag, lastModified)) {
      return HttpServerResponse.empty({
        status: 304,
        headers: { ...headers, Vary: "Accept-Encoding" },
      });
    }

    const contentType = isHtml ? "text/html; charset=utf-8" : mimeType;
    if (opened.file === null && request.method !== "HEAD") {
      const fileSystem = yield* FileSystem.FileSystem;
      // Complete fallback reads before success headers; stream errors arrive too late for a 500.
      const bytes = yield* fileSystem.readFile(filePath);
      const info = yield* fileSystem.stat(filePath);
      const fallbackHeaders: Record<string, string> = {
        "Cache-Control": cacheControl,
        ...(isHtml ? SPA_FRAME_HEADERS : {}),
        ...validators({ ...info, size: ByteSize.bytes(bytes.byteLength) }),
      };
      if (bytes.byteLength <= STATIC_ASSET_CACHE_MAX_ENTRY_BYTES) {
        const encoding = selectStaticEncoding(acceptEncoding, contentType, bytes.byteLength);
        const key = isHtml
          ? `html\0${filePath}\0${hashStaticContent(bytes)}\0${encoding}`
          : `${filePath}\0${bytes.byteLength}\0${Option.match(info.mtime, { onNone: () => 0, onSome: (d) => d.getTime() })}\0${encoding}`;
        const entry = yield* Effect.promise(() =>
          assetCache.getOrCompress({
            key,
            encoding,
            contentType,
            rawSize: bytes.byteLength,
            etag: fallbackHeaders.ETag,
            lastModified: fallbackHeaders["Last-Modified"],
            immutable,
            immutableFilePath: immutable ? filePath : undefined,
            loadRaw: () => Promise.resolve(bytes),
          }),
        );
        return HttpServerResponse.uint8Array(entry.bytes, {
          headers: withCachedEncodingHeaders(fallbackHeaders, entry.encoding),
          contentType,
        });
      }
      return HttpServerResponse.uint8Array(bytes, {
        headers: fallbackHeaders,
        contentType,
      });
    }

    if (
      opened.file !== null &&
      request.method === "GET" &&
      fileInfo.size <= BigInt(STATIC_ASSET_CACHE_MAX_ENTRY_BYTES)
    ) {
      const rawSize = Number(fileInfo.size);
      const encoding = selectStaticEncoding(acceptEncoding, contentType, rawSize);
      if (isHtml) {
        const rawBytes = yield* readOpenedStaticFile(opened.file, fileInfo.size);
        const htmlKey = `html\0${filePath}\0${hashStaticContent(rawBytes)}\0${encoding}`;
        const entry = yield* Effect.promise(() =>
          assetCache.getOrCompress({
            key: htmlKey,
            encoding,
            contentType,
            rawSize: rawBytes.byteLength,
            immutable: false,
            loadRaw: () => Promise.resolve(rawBytes),
          }),
        );
        return HttpServerResponse.uint8Array(entry.bytes, {
          headers: withCachedEncodingHeaders(headers, entry.encoding),
          contentType,
        });
      }
      const mtimeMs = Option.match(fileInfo.mtime, {
        onNone: () => 0,
        onSome: (date) => date.getTime(),
      });
      const statKey = `${filePath}\0${rawSize}\0${mtimeMs}\0${encoding}`;
      const existing = assetCache.get(statKey);
      if (existing) {
        return HttpServerResponse.uint8Array(existing.bytes, {
          headers: withCachedEncodingHeaders(headers, existing.encoding),
          contentType,
        });
      }
      const rawBytes = yield* readOpenedStaticFile(opened.file, fileInfo.size);
      const entry = yield* Effect.promise(() =>
        assetCache.getOrCompress({
          key: statKey,
          encoding,
          contentType,
          rawSize: rawBytes.byteLength,
          etag,
          lastModified,
          immutable,
          immutableFilePath: immutable ? filePath : undefined,
          loadRaw: () => Promise.resolve(rawBytes),
        }),
      );
      return HttpServerResponse.uint8Array(entry.bytes, {
        headers: withCachedEncodingHeaders(headers, entry.encoding),
        contentType,
      });
    }

    // The request scope closes the handle for GET, HEAD, 304, errors, and cancellation.
    // HEAD still passes through compression, which selects headers without reading the stream.
    return HttpServerResponse.stream(
      opened.file === null ? Stream.empty : streamStaticFile(opened.file, fileInfo.size),
      {
        headers,
        contentType,
        contentLength: Number(fileInfo.size),
      },
    );
  },
  Effect.catchTags({
    PlatformError: () =>
      Effect.succeed(HttpServerResponse.text("Internal Server Error", { status: 500 })),
  }),
);

export const layerStaticAndDevRoute = Layer.unwrap(
  Effect.sync(() => {
    const assetCache = new StaticAssetCache();
    const manifestCache = new StaticBuildManifestCache(() => assetCache.clear());
    return HttpRouter.add("GET", "*", handleStaticAndDevRequest(assetCache, manifestCache));
  }),
);
