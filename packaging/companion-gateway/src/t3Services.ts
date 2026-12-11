import fs from "node:fs";
import path from "node:path";

/**
 * Self-hosted ECS replacement for all official T3 Code cloud/static services:
 * - /t3/model-manifest.json       (replaces raw.githubusercontent.com/pingdotgg/t3code/.../model-manifest.json)
 * - /t3/releases/index.json       (GitHub releases API shape, newest first, ?page=&per_page=)
 * - /t3/releases/latest           (GitHub "latest release" JSON: newest stable)
 * - /t3/releases.atom             (GitHub releases Atom feed)
 * - /t3/releases/meta/:spec       (replaces registry.npmjs.org/t3/:spec)
 * - /t3/releases/v<ver>/<file>    (replaces github.com/pingdotgg/t3code/releases/download/v<ver>/<file>)
 * - /t3/releases/<channel>[-mac|-linux|-linux-arm64].yml  (update-mirror feed for managed updates)
 * - /t3/install.sh, /t3/install.ps1 (the fork's scripts/install.{sh,ps1}, published beside releases)
 * - /t3/schema/t3.json            (replaces https://t3.codes/schema/t3.json)
 * - /t3/privacy-policy            (replaces https://t3.codes/privacy-policy)
 *
 * A release is published when `releases/v<version>/SHA256SUMS` exists; `release.json` beside it
 * may carry `{ "databaseMigration": <migration head> }` for track-switch checks.
 */

const SAFE_SEGMENT = /^[A-Za-z0-9._-]+$/;

function json(data: unknown, status = 200, extraHeaders?: Record<string, string>): Response {
  // Pretty-printed like the GitHub API: install.sh reads tag names line by line.
  return new Response(`${JSON.stringify(data, null, 2)}\n`, {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      ...(extraHeaders || {}),
    },
  });
}

function contentTypeForFile(name: string): string {
  const lower = name.toLowerCase();
  if (lower.endsWith(".json")) return "application/json; charset=utf-8";
  if (lower.endsWith(".yml") || lower.endsWith(".yaml")) return "text/yaml; charset=utf-8";
  if (lower.endsWith(".zip")) return "application/zip";
  if (lower.endsWith(".gz") || lower.endsWith(".tgz")) return "application/gzip";
  if (lower.endsWith(".dmg")) return "application/x-apple-diskimage";
  if (lower.endsWith(".apk")) return "application/vnd.android.package-archive";
  if (lower.endsWith(".exe")) return "application/vnd.microsoft.portable-executable";
  if (lower === "sha256sums" || lower.endsWith(".txt")) return "text/plain; charset=utf-8";
  return "application/octet-stream";
}

function serveFileWithRange(req: Request, filePath: string, downloadName?: string): Response {
  const stat = fs.statSync(filePath);
  const total = stat.size;
  const ct = contentTypeForFile(path.basename(filePath));
  const baseHeaders: Record<string, string> = {
    "content-type": ct,
    "accept-ranges": "bytes",
    "cache-control": "public, max-age=300",
    ...(downloadName ? { "content-disposition": `attachment; filename="${downloadName}"` } : {}),
  };

  if (req.method === "HEAD") {
    return new Response(null, {
      status: 200,
      headers: { ...baseHeaders, "content-length": String(total) },
    });
  }

  const rangeHeader = req.headers.get("range");
  if (rangeHeader && rangeHeader.startsWith("bytes=")) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
    if (match) {
      const start = match[1] ? Number(match[1]) : 0;
      const end = match[2] ? Math.min(Number(match[2]), total - 1) : total - 1;
      if (Number.isFinite(start) && Number.isFinite(end) && start >= 0 && start <= end && end < total) {
        const chunk = Bun.file(filePath).slice(start, end + 1);
        return new Response(chunk, {
          status: 206,
          headers: {
            ...baseHeaders,
            "content-range": `bytes ${start}-${end}/${total}`,
            "content-length": String(end - start + 1),
          },
        });
      }
      return new Response("Range Not Satisfiable", {
        status: 416,
        headers: { "content-range": `bytes */${total}` },
      });
    }
  }

  return new Response(Bun.file(filePath), {
    status: 200,
    headers: { ...baseHeaders, "content-length": String(total) },
  });
}

interface PublishedRelease {
  tag: string;
  version: string;
  dir: string;
  publishedMs: number;
  databaseMigration: number | undefined;
  assets: Array<{ name: string; size: number; mtimeMs: number }>;
}

type ReleaseChannel = "stable" | "nightly" | "preview";

function releaseChannel(version: string): ReleaseChannel | undefined {
  if (!version.includes("-")) return "stable";
  if (/-nightly\./.test(version)) return "nightly";
  if (/-preview\./.test(version)) return "preview";
  return undefined;
}

function compareIdentifiers(left: string, right: string): number {
  const leftNumeric = /^\d+$/.test(left);
  const rightNumeric = /^\d+$/.test(right);
  if (leftNumeric && rightNumeric) return Number(left) - Number(right);
  if (leftNumeric) return -1;
  if (rightNumeric) return 1;
  return left < right ? -1 : left > right ? 1 : 0;
}

/** SemVer precedence: a prerelease sorts below its release. */
function compareVersions(left: string, right: string): number {
  const split = (version: string) => {
    const dash = version.indexOf("-");
    return dash < 0 ? [version, ""] : [version.slice(0, dash), version.slice(dash + 1)];
  };
  const [coreLeft = "", preLeft = ""] = split(left);
  const [coreRight = "", preRight = ""] = split(right);
  const numbersLeft = coreLeft.split(".").map(Number);
  const numbersRight = coreRight.split(".").map(Number);
  for (let index = 0; index < 3; index++) {
    const difference = (numbersLeft[index] ?? 0) - (numbersRight[index] ?? 0);
    if (difference !== 0) return difference;
  }
  if (!preLeft || !preRight) return preLeft ? -1 : preRight ? 1 : 0;
  const identifiersLeft = preLeft.split(".");
  const identifiersRight = preRight.split(".");
  for (let index = 0; index < Math.max(identifiersLeft.length, identifiersRight.length); index++) {
    const a = identifiersLeft[index];
    const b = identifiersRight[index];
    if (a === undefined) return -1;
    if (b === undefined) return 1;
    const difference = compareIdentifiers(a, b);
    if (difference !== 0) return difference;
  }
  return 0;
}

/** Published releases, newest version first. A directory without SHA256SUMS is still uploading. */
function listPublishedReleases(releasesDir: string): PublishedRelease[] {
  if (!fs.existsSync(releasesDir)) return [];
  const out: PublishedRelease[] = [];
  for (const entry of fs.readdirSync(releasesDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const match = /^v(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/.exec(entry.name);
    if (!match?.[1] || releaseChannel(match[1]) === undefined) continue;
    const dir = path.join(releasesDir, entry.name);
    const sumsPath = path.join(dir, "SHA256SUMS");
    if (!fs.existsSync(sumsPath)) continue;
    let databaseMigration: number | undefined;
    try {
      const meta = JSON.parse(fs.readFileSync(path.join(dir, "release.json"), "utf8")) as {
        databaseMigration?: unknown;
      };
      if (Number.isInteger(meta.databaseMigration)) databaseMigration = meta.databaseMigration as number;
    } catch {}
    const assets = fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((f) => f.isFile() && SAFE_SEGMENT.test(f.name) && f.name !== "release.json")
      .map((f) => {
        const st = fs.statSync(path.join(dir, f.name));
        return { name: f.name, size: st.size, mtimeMs: st.mtimeMs };
      })
      .sort((a, b) => a.name.localeCompare(b.name));
    out.push({
      tag: entry.name,
      version: match[1],
      dir,
      publishedMs: fs.statSync(sumsPath).mtimeMs,
      databaseMigration,
      assets,
    });
  }
  return out.sort((a, b) => compareVersions(b.version, a.version));
}

function releaseJson(release: PublishedRelease, publicUrl: string) {
  const base = publicUrl.replace(/\/+$/, "");
  return {
    tag_name: release.tag,
    name: release.tag,
    draft: false,
    prerelease: releaseChannel(release.version) !== "stable",
    published_at: new Date(release.publishedMs).toISOString(),
    html_url: `${base}/t3/releases/${encodeURIComponent(release.tag)}/`,
    assets: release.assets.map((a) => ({
      name: a.name,
      size: a.size,
      browser_download_url: `${base}/t3/releases/${encodeURIComponent(release.tag)}/${encodeURIComponent(a.name)}`,
    })),
  };
}

function xmlEscape(value: string): string {
  return value.replace(/[<>&"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

/** GitHub's releases Atom feed shape; clients read `tag:github.com,2008:Repository/<n>/<tag>` ids. */
function renderReleasesAtom(releases: PublishedRelease[], publicUrl: string): string {
  const base = publicUrl.replace(/\/+$/, "");
  const updated = new Date(releases[0]?.publishedMs ?? 0).toISOString();
  const entries = releases
    .slice(0, 10)
    .map(
      (r) =>
        `  <entry>\n    <id>tag:github.com,2008:Repository/0/${xmlEscape(r.tag)}</id>\n    <updated>${new Date(r.publishedMs).toISOString()}</updated>\n    <link rel="alternate" type="text/html" href="${xmlEscape(`${base}/t3/releases/${r.tag}/`)}"/>\n    <title>${xmlEscape(r.tag)}</title>\n  </entry>\n`,
    )
    .join("");
  return `<?xml version="1.0" encoding="UTF-8"?>\n<feed xmlns="http://www.w3.org/2005/Atom">\n  <id>tag:github.com,2008:${xmlEscape(`${base}/t3/releases`)}</id>\n  <title>T3 Code releases</title>\n  <updated>${updated}</updated>\n${entries}</feed>\n`;
}

/** Archives a client on each update-mirror feed file can install. */
const FEED_ARCHIVES: Record<string, RegExp> = {
  "": /-win32-(?:x64|arm64)\.zip$/,
  "-mac": /-darwin-arm64\.tar\.gz$/,
  "-linux": /-linux-x64\.tar\.gz$/,
  "-linux-arm64": /-linux-arm64\.tar\.gz$/,
};

function renderPrivacyPolicyHtml(publicUrl: string): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>自部署 T3 Fork 隐私与安全策略</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; max-width: 760px; margin: 40px auto; padding: 0 20px; line-height: 1.65; color: #1f2937; }
    h1 { font-size: 1.6rem; }
    code { background: #f3f4f6; padding: 2px 6px; border-radius: 4px; }
    ul { padding-left: 1.4rem; }
  </style>
</head>
<body>
  <h1>自部署 T3 Code Fork 隐私与安全声明</h1>
  <p>本系统完全部署并运行在私有 ECS 节点（<code>${publicUrl}</code>）及个人主机网络内，已彻底移除与官方 T3 Code 服务的所有关联：</p>
  <ul>
    <li><strong>零遥测与零追踪</strong>：已彻底移除并默认禁用 PostHog（<code>ingest.t3.codes</code>）、Axiom OTLP（<code>api.axiom.co</code>）、Google Favicon 代理与本地第三方凭证读取（<code>~/.codex/auth.json</code>、<code>~/.claude.json</code>、<code>anonymous-id</code>）。</li>
    <li><strong>零官方云中继</strong>：不使用官方 T3 Connect（<code>relay.t3.codes</code>）、Clerk 认证与官方 Cloudflare Tunnel，全部远程访问经由自有 ECS TLS 加密隧道（Chisel / OpenSSH）与多用户隔离网关完成。</li>
    <li><strong>自有更新与清单服务</strong>：模型清单、版本发布包、校验和及安装脚本均托管于本 ECS（<code>${publicUrl}/t3/</code>）。</li>
    <li><strong>本地真删除与权限安全</strong>：删除会话同步清理 SQLite 内容记录；Claude Auto 模式高危操作强制触发人工审批；已移除服务端 GitHub 自动点星能力。</li>
  </ul>
</body>
</html>`;
}

export function handleSelfHostedT3ServiceRequest(
  req: Request,
  pathname: string,
  dataDir: string,
  publicUrl: string,
): Response | null {
  if (!pathname.startsWith("/t3/")) return null;
  if (req.method !== "GET" && req.method !== "HEAD") {
    return json({ error: "method_not_allowed" }, 405);
  }

  const servicesDir = path.join(dataDir, "t3-services");
  const releasesDir = path.join(servicesDir, "releases");

  if (pathname === "/t3/model-manifest.json") {
    const manifestPath = path.join(servicesDir, "model-manifest.json");
    if (!fs.existsSync(manifestPath)) {
      return json({ error: "model_manifest_not_published" }, 404);
    }
    return serveFileWithRange(req, manifestPath);
  }

  if (pathname === "/t3/schema/t3.json") {
    const schemaPath = path.join(servicesDir, "t3.schema.json");
    if (fs.existsSync(schemaPath)) {
      return serveFileWithRange(req, schemaPath);
    }
    return json({
      $schema: "https://json-schema.org/draft/2020-12/schema",
      title: "T3 Code Project Configuration (Self-Hosted)",
      type: "object",
    });
  }

  if (pathname === "/t3/privacy-policy") {
    return new Response(renderPrivacyPolicyHtml(publicUrl), {
      status: 200,
      headers: { "content-type": "text/html; charset=utf-8", "cache-control": "public, max-age=300" },
    });
  }

  const installer = /^\/t3\/install\.(sh|ps1)$/.exec(pathname)?.[1];
  if (installer) {
    const installerPath = path.join(servicesDir, `install.${installer}`);
    if (!fs.existsSync(installerPath)) return json({ error: "installer_not_published" }, 404);
    return new Response(fs.readFileSync(installerPath), {
      status: 200,
      headers: {
        "content-type":
          installer === "sh" ? "text/x-shellscript; charset=utf-8" : "text/plain; charset=utf-8",
        "cache-control": "no-cache",
      },
    });
  }

  if (pathname === "/t3/releases/index.json") {
    const url = new URL(req.url);
    const page = Math.max(1, Number.parseInt(url.searchParams.get("page") ?? "1", 10) || 1);
    const perPage = Math.min(
      100,
      Math.max(1, Number.parseInt(url.searchParams.get("per_page") ?? "100", 10) || 100),
    );
    const releases = listPublishedReleases(releasesDir)
      .slice((page - 1) * perPage, page * perPage)
      .map((rel) => releaseJson(rel, publicUrl));
    return json(releases, 200, { "cache-control": "public, max-age=60" });
  }

  if (pathname === "/t3/releases/latest") {
    const latest = listPublishedReleases(releasesDir).find((r) => releaseChannel(r.version) === "stable");
    if (!latest) return json({ message: "Not Found" }, 404);
    return json(releaseJson(latest, publicUrl), 200, { "cache-control": "public, max-age=60" });
  }

  if (pathname === "/t3/releases.atom") {
    return new Response(renderReleasesAtom(listPublishedReleases(releasesDir), publicUrl), {
      status: 200,
      headers: {
        "content-type": "application/atom+xml; charset=utf-8",
        "cache-control": "public, max-age=60",
      },
    });
  }

  if (pathname.startsWith("/t3/releases/meta/")) {
    const spec = decodeURIComponent(pathname.slice("/t3/releases/meta/".length)).trim();
    if (!spec || !SAFE_SEGMENT.test(spec)) {
      return json({ error: "invalid_release_spec" }, 400);
    }
    const releases = listPublishedReleases(releasesDir);
    const matched =
      spec === "latest"
        ? releases.find((r) => releaseChannel(r.version) === "stable")
        : spec === "nightly"
          ? releases.find((r) => releaseChannel(r.version) === "nightly")
          : releases.find((r) => r.version === spec);
    if (!matched) {
      return json({ error: "release_not_found", spec }, 404);
    }
    return json(
      {
        version: matched.version,
        ...(matched.databaseMigration === undefined
          ? {}
          : { t3code: { databaseMigration: matched.databaseMigration } }),
      },
      200,
      { "cache-control": "public, max-age=60" },
    );
  }

  // Update-mirror feeds: the newest release on the channel with an archive for that platform.
  const feedMatch = /^\/t3\/releases\/(latest|nightly)(-mac|-linux|-linux-arm64)?\.yml$/.exec(pathname);
  if (feedMatch?.[1]) {
    const channel = feedMatch[1] === "latest" ? "stable" : "nightly";
    const archive = FEED_ARCHIVES[feedMatch[2] ?? ""]!;
    const release = listPublishedReleases(releasesDir).find(
      (r) => releaseChannel(r.version) === channel && r.assets.some((a) => archive.test(a.name)),
    );
    if (!release) return json({ error: "feed_not_found" }, 404);
    return new Response(
      `version: ${release.version}\nreleaseDate: '${new Date(release.publishedMs).toISOString()}'\n`,
      {
        status: 200,
        headers: { "content-type": "text/yaml; charset=utf-8", "cache-control": "public, max-age=60" },
      },
    );
  }

  // Versioned release assets: /t3/releases/v<version>/<fileName>
  const assetMatch = /^\/t3\/releases\/(v[0-9A-Za-z._-]+)\/([A-Za-z0-9._-]+)$/.exec(pathname);
  if (assetMatch?.[1] && assetMatch?.[2]) {
    const tag = assetMatch[1];
    const fileName = assetMatch[2];
    const targetPath = path.resolve(releasesDir, tag, fileName);
    const expectedBase = path.resolve(releasesDir) + path.sep;
    if (!targetPath.startsWith(expectedBase) || !fs.existsSync(targetPath)) {
      return json({ error: "asset_not_found" }, 404);
    }
    const isDownloadable = /\.(?:zip|gz|tgz|dmg|apk|exe)$/i.test(fileName);
    return serveFileWithRange(req, targetPath, isDownloadable ? fileName : undefined);
  }

  return json({ error: "unknown_t3_service_endpoint" }, 404);
}
