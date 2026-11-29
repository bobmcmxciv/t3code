/** Accepts only inline data: URIs so browsers never leak hostnames or fetch third-party favicons. */
function explicitFaviconUrl(rawUrl: string | null | undefined): string | null {
  if (!rawUrl || rawUrl.length > 4096) return null;
  try {
    const url = new URL(rawUrl);
    return url.protocol === "data:" ? url.href : null;
  } catch {
    return null;
  }
}

export function toolActivityFaviconUrl(
  icon: {
    readonly pageUrl: string;
    readonly faviconUrl?: string | undefined;
    readonly faviconUrlDark?: string | undefined;
  },
  appearance: "light" | "dark",
  _size = 32,
): string | null {
  if (appearance === "dark") {
    return explicitFaviconUrl(icon.faviconUrlDark) ?? explicitFaviconUrl(icon.faviconUrl);
  }
  return explicitFaviconUrl(icon.faviconUrl);
}

export function faviconUrlForOrigin(_rawUrl: string | null | undefined, _size = 32): string | null {
  // Never leak local/intranet hostnames to Google's or any third-party favicon service.
  return null;
}
