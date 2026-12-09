import { describe, expect, it } from "vite-plus/test";

import { formatMarkdownForClipboard } from "./markdownFormattedCopy.ts";

describe("formatMarkdownForClipboard", () => {
  it("converts bullet lists with bold labels and inline code into clean plain text and inline-styled HTML", () => {
    const markdown = [
      "- **运行目录与数据目录**：应用代码位于 ECS `/opt/eco-audit`（已安装 `pdfjs-dist@6.3.289`），业务数据与上传文件持久化在 `/var/lib/eco-audit`。",
      "- **常驻服务**：已配置并启用 `eco-audit.service`（`/etc/systemd/system/eco-audit.service`，由 `/usr/bin/bun run /opt/eco-audit/server.mjs` 托管，异常自动重启），仅绑定内网网桥 `172.17.0.1:13038`，不直接对公网暴露端口。",
      "- **HTTPS 反向代理**：已备份 `/clouddream/nginx-proxy-manage/data/nginx/proxy_host/3.conf`（至 `3.conf.bak-pre-eco-audit-20261209`）并追加 `/eco-audit/` 反代规则，支持 80MB 大文件上传与 SSE 实时进度推送，经 `nginx -t` 校验并热重载。",
    ].join("\n");

    const payload = formatMarkdownForClipboard(markdown);

    expect(payload.text).toBe(
      [
        "• 运行目录与数据目录：应用代码位于 ECS /opt/eco-audit（已安装 pdfjs-dist@6.3.289），业务数据与上传文件持久化在 /var/lib/eco-audit。",
        "• 常驻服务：已配置并启用 eco-audit.service（/etc/systemd/system/eco-audit.service，由 /usr/bin/bun run /opt/eco-audit/server.mjs 托管，异常自动重启），仅绑定内网网桥 172.17.0.1:13038，不直接对公网暴露端口。",
        "• HTTPS 反向代理：已备份 /clouddream/nginx-proxy-manage/data/nginx/proxy_host/3.conf（至 3.conf.bak-pre-eco-audit-20261209）并追加 /eco-audit/ 反代规则，支持 80MB 大文件上传与 SSE 实时进度推送，经 nginx -t 校验并热重载。",
      ].join("\n"),
    );
    expect(payload.text).not.toContain("**");
    expect(payload.text).not.toContain("`");

    expect(payload.html).toContain('<meta charset="utf-8">');
    expect(payload.html).toContain("<ul ");
    expect(payload.html).toContain("<li ");
    expect(payload.html).toContain('<strong style="font-weight:600">运行目录与数据目录</strong>');
    expect(payload.html).toContain("background-color:#f0f2f5");
    expect(payload.html).toContain(">/opt/eco-audit</code>");
    expect(payload.html).toContain(">pdfjs-dist@6.3.289</code>");
    // Single paragraph inside <li> should be unwrapped so Word/WPS/Feishu do not double-space.
    expect(payload.html).not.toContain("<li style=\"margin:2px 0\"><p");
  });

  it("handles headings, nested lists, ordered lists, task lists, code blocks, links, blockquotes, and tables", () => {
    const markdown = [
      "## 部署清单",
      "",
      "1. 第一步：检查 [文档](https://example.com/docs) 与 https://example.com",
      "   - [x] 已完成",
      "   - [ ] 待确认",
      "",
      "> [!NOTE]",
      "> 仅绑定内网端口",
      "",
      "```bash",
      "nginx -t && nginx -s reload",
      "```",
      "",
      "| 服务 | 端口 |",
      "| --- | ---: |",
      "| eco-audit | 13038 |",
    ].join("\n");

    const payload = formatMarkdownForClipboard(markdown);

    expect(payload.text).toBe(
      [
        "部署清单",
        "",
        "1. 第一步：检查 文档 (https://example.com/docs) 与 https://example.com",
        "  ◦ ☑ 已完成",
        "  ◦ ☐ 待确认",
        "",
        "│ Note",
        "│ 仅绑定内网端口",
        "",
        "nginx -t && nginx -s reload",
        "",
        "服务 | 端口",
        "eco-audit | 13038",
      ].join("\n"),
    );
    expect(payload.text).not.toContain("```");
    expect(payload.text).not.toContain("##");

    expect(payload.html).toContain("<h2 ");
    expect(payload.html).toContain('<a href="https://example.com/docs"');
    expect(payload.html).toContain("☑ 已完成");
    expect(payload.html).toContain("☐ 待确认");
    expect(payload.html).toContain("<blockquote ");
    expect(payload.html).toContain("<pre ");
    expect(payload.html).toContain("nginx -t &amp;&amp; nginx -s reload");
    expect(payload.html).toContain("<table ");
    expect(payload.html).toContain("text-align:right");
  });

  it("strips local file hrefs while keeping readable text in both HTML and plain text", () => {
    const markdown = "查看 [server.mjs](/opt/eco-audit/server.mjs) 和 /var/lib/eco-audit";
    const payload = formatMarkdownForClipboard(markdown);

    expect(payload.text).toBe("查看 server.mjs 和 /var/lib/eco-audit");
    expect(payload.html).not.toContain("<a ");
    expect(payload.html).toContain("server.mjs");
    expect(payload.html).toContain("/var/lib/eco-audit");
  });

  it("returns empty strings for blank input", () => {
    expect(formatMarkdownForClipboard("   \n  ")).toEqual({ text: "", html: "" });
  });
});
