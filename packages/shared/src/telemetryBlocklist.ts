const BLOCKED_TELEMETRY_HOST_SUFFIXES = [
  "t3.codes",
  "ping.gg",
  "axiom.co",
  "posthog.com",
  "sentry.io",
] as const;

/** Hard-blocks third-party/official telemetry hosts across OTLP, relay tracing, and probes. */
export function isBlockedTelemetryUrl(rawUrl: string | undefined | null): boolean {
  const trimmed = rawUrl?.trim();
  if (!trimmed) return false;
  try {
    const host = new URL(trimmed).hostname.toLowerCase();
    return BLOCKED_TELEMETRY_HOST_SUFFIXES.some(
      (blocked) => host === blocked || host.endsWith(`.${blocked}`),
    );
  } catch {
    return false;
  }
}
