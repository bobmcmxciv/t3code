import type { Element, ElementContent, Root as HastRoot } from "hast";
import remarkParse from "remark-parse";
import remarkRehype from "remark-rehype";
import { unified } from "unified";

import {
  CHAT_MARKDOWN_REHYPE_PLUGINS,
  CHAT_MARKDOWN_REMARK_PLUGINS,
  CHAT_MARKDOWN_REMARK_PLUGINS_WITH_BREAKS,
  remarkAssistantInsights,
} from "./markdownPipeline.ts";

export interface FormattedMarkdownClipboardPayload {
  /** Clean readable plain text without raw Markdown syntax (for WeChat/QQ/plain-text inputs). */
  readonly text: string;
  /** Theme-independent inline-styled HTML (for Word/WPS/Feishu/Notion/Apple Notes/Mail). */
  readonly html: string;
}

export interface FormatMarkdownForClipboardOptions {
  readonly lineBreaks?: boolean;
  readonly renderInsights?: boolean;
  /** When true and the parsed Markdown is a single paragraph, emit inline HTML without block `<p>`/`<div>` wrappers. */
  readonly inline?: boolean;
}

const ALERT_LABELS: Readonly<Record<string, string>> = {
  note: "Note",
  tip: "Tip",
  important: "Important",
  warning: "Warning",
  caution: "Caution",
  insight: "Insight",
};

const HEADING_FONT_SIZES: Readonly<Record<string, string>> = {
  h1: "20px",
  h2: "18px",
  h3: "16px",
  h4: "15px",
  h5: "14px",
  h6: "14px",
};

const ROOT_STYLE =
  "font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,'PingFang SC','Hiragino Sans GB','Microsoft YaHei',sans-serif;font-size:14px;line-height:1.6;color:#1f2328";
const INLINE_CODE_STYLE =
  "font-family:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace;font-size:0.9em;background-color:#f0f2f5;color:#1f2328;padding:1px 5px;border-radius:4px";
const PRE_STYLE =
  "font-family:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace;font-size:13px;line-height:1.5;background-color:#f6f8fa;color:#1f2328;padding:10px 12px;border-radius:6px;border:1px solid #d0d7de;white-space:pre-wrap;margin:8px 0";
const PRE_CODE_STYLE = "font-family:inherit;font-size:inherit;background:none;padding:0";
const LINK_STYLE = "color:#0969da;text-decoration:underline";
const BLOCKQUOTE_STYLE = "margin:8px 0;padding:4px 12px;border-left:3px solid #d0d7de;color:#57606a";
const TABLE_STYLE = "border-collapse:collapse;margin:8px 0";
const TD_STYLE = "border:1px solid #d0d7de;padding:6px 12px;vertical-align:top";
const TH_STYLE = `${TD_STYLE};background-color:#f6f8fa;color:#1f2328;font-weight:600`;
const HR_STYLE = "border:none;border-top:1px solid #d0d7de;margin:12px 0";
const UL_STYLES = [
  "margin:0 0 8px;padding-left:20px;list-style-type:disc",
  "margin:2px 0 4px;padding-left:20px;list-style-type:circle",
  "margin:2px 0 4px;padding-left:20px;list-style-type:square",
] as const;
const OL_ROOT_STYLE = "margin:0 0 8px;padding-left:22px;list-style-type:decimal";
const OL_NESTED_STYLE = "margin:2px 0 4px;padding-left:22px;list-style-type:decimal";

const BULLET_MARKERS = ["• ", "◦ ", "▪ "] as const;

type MarkdownProcessor = ReturnType<typeof createProcessor>;

function createProcessor(lineBreaks: boolean, renderInsights: boolean) {
  return unified()
    .use(remarkParse)
    .use(renderInsights ? [remarkAssistantInsights] : [])
    .use(lineBreaks ? CHAT_MARKDOWN_REMARK_PLUGINS_WITH_BREAKS : CHAT_MARKDOWN_REMARK_PLUGINS)
    .use(remarkRehype, { allowDangerousHtml: true })
    .use(CHAT_MARKDOWN_REHYPE_PLUGINS)
    .freeze();
}

const processorCache = new Map<string, MarkdownProcessor>();

function getProcessor(lineBreaks: boolean, renderInsights: boolean): MarkdownProcessor {
  const key = `${lineBreaks ? "1" : "0"}:${renderInsights ? "1" : "0"}`;
  let processor = processorCache.get(key);
  if (!processor) {
    processor = createProcessor(lineBreaks, renderInsights);
    processorCache.set(key, processor);
  }
  return processor;
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function isExternalHref(href: string): boolean {
  return /^(?:https?:\/\/|mailto:)/i.test(href.trim());
}

function isSafeImageSrc(src: string): boolean {
  return /^(?:https?:\/\/|data:image\/)/i.test(src.trim());
}

function stringProp(element: Element, key: string): string {
  const value = element.properties?.[key];
  if (typeof value === "string") return value;
  if (typeof value === "number") return String(value);
  return "";
}

function classNamesOf(element: Element): string[] {
  const value: unknown = element.properties?.className;
  if (Array.isArray(value)) return value.map(String);
  if (typeof value === "string") return value.split(/\s+/).filter(Boolean);
  return [];
}

function isCheckboxInput(node: ElementContent): boolean {
  return (
    node.type === "element" &&
    node.tagName === "input" &&
    stringProp(node, "type").toLowerCase() === "checkbox"
  );
}

function isCheckedCheckbox(element: Element): boolean {
  const checked = element.properties?.checked;
  return checked === true || checked === "" || checked === "checked";
}

function extractLeadingTaskCheckbox(children: ReadonlyArray<ElementContent>): {
  checked: boolean | null;
  rest: ReadonlyArray<ElementContent>;
} {
  let index = 0;
  while (index < children.length) {
    const current = children[index];
    if (current?.type === "text" && current.value.trim() === "") {
      index += 1;
      continue;
    }
    break;
  }
  const first = children[index];
  if (!first) return { checked: null, rest: children };
  if (first.type === "element" && isCheckboxInput(first)) {
    const rest = children.slice(index + 1);
    const firstRest = rest[0];
    if (firstRest?.type === "text") {
      return {
        checked: isCheckedCheckbox(first),
        rest: [{ ...firstRest, value: firstRest.value.replace(/^[ \t]+/, "") }, ...rest.slice(1)],
      };
    }
    return { checked: isCheckedCheckbox(first), rest };
  }
  if (first.type === "element" && first.tagName === "p") {
    const inner = extractLeadingTaskCheckbox(first.children);
    if (inner.checked !== null) {
      const updatedP: Element = { ...first, children: [...inner.rest] };
      return {
        checked: inner.checked,
        rest: [...children.slice(0, index), updatedP, ...children.slice(index + 1)],
      };
    }
  }
  return { checked: null, rest: children };
}

function collectPlainTextRaw(nodes: ReadonlyArray<ElementContent>): string {
  let out = "";
  for (const node of nodes) {
    if (node.type === "text") out += node.value;
    else if (node.type === "element") {
      if (node.tagName === "br") out += "\n";
      else out += collectPlainTextRaw(node.children);
    }
  }
  return out;
}

function meaningfulChildren(nodes: ReadonlyArray<ElementContent>): ElementContent[] {
  return nodes.filter((node) => !(node.type === "text" && node.value.trim() === ""));
}

function parseListStart(list: Element): number {
  const raw = Number.parseInt(stringProp(list, "start") || "1", 10);
  return Number.isNaN(raw) ? 1 : raw;
}

function numberedItems(list: Element): Array<{ item: Element; number: number }> {
  let next = parseListStart(list);
  const items: Array<{ item: Element; number: number }> = [];
  for (const child of list.children) {
    if (child.type !== "element" || child.tagName !== "li") continue;
    const rawValue = Number.parseInt(stringProp(child, "value"), 10);
    if (!Number.isNaN(rawValue)) next = rawValue;
    items.push({ item: child, number: next });
    next += 1;
  }
  return items;
}

function tableRowsOf(table: Element): Element[] {
  const bodyRows: Element[] = [];
  const footerRows: Element[] = [];
  for (const child of table.children) {
    if (child.type !== "element") continue;
    if (child.tagName === "tr") {
      bodyRows.push(child);
    } else if (child.tagName === "thead" || child.tagName === "tbody") {
      for (const row of child.children) {
        if (row.type === "element" && row.tagName === "tr") bodyRows.push(row);
      }
    } else if (child.tagName === "tfoot") {
      for (const row of child.children) {
        if (row.type === "element" && row.tagName === "tr") footerRows.push(row);
      }
    }
  }
  return [...bodyRows, ...footerRows];
}

function renderHtmlChildren(
  nodes: ReadonlyArray<ElementContent>,
  context: { inPre: boolean; listDepth: number },
): string {
  return nodes.map((node) => renderHtmlNode(node, context)).join("");
}

function renderHtmlTableSection(
  tagName: string,
  rows: ReadonlyArray<Element>,
  context: { inPre: boolean; listDepth: number },
): string {
  const renderedRows = rows
    .map((row) => {
      const cells = row.children.filter(
        (child): child is Element =>
          child.type === "element" && (child.tagName === "th" || child.tagName === "td"),
      );
      if (cells.length === 0) return "";
      const cellsHtml = cells
        .map((cell) => {
          const isHeader = cell.tagName === "th";
          const align = stringProp(cell, "align");
          const alignStyle =
            align === "left" || align === "center" || align === "right"
              ? `;text-align:${align}`
              : isHeader
                ? ";text-align:left"
                : "";
          const colspan = stringProp(cell, "colSpan") || stringProp(cell, "colspan");
          const rowspan = stringProp(cell, "rowSpan") || stringProp(cell, "rowspan");
          const attrs =
            (colspan && colspan !== "1" ? ` colspan="${escapeHtml(colspan)}"` : "") +
            (rowspan && rowspan !== "1" ? ` rowspan="${escapeHtml(rowspan)}"` : "");
          return `<${cell.tagName} style="${isHeader ? TH_STYLE : TD_STYLE}${alignStyle}"${attrs}>${renderHtmlChildren(cell.children, context)}</${cell.tagName}>`;
        })
        .join("");
      return `<tr>${cellsHtml}</tr>`;
    })
    .filter(Boolean);
  if (renderedRows.length === 0) return "";
  return `<${tagName}>${renderedRows.join("")}</${tagName}>`;
}

function renderHtmlNode(
  node: ElementContent,
  context: { inPre: boolean; listDepth: number },
): string {
  if (node.type === "text") {
    return escapeHtml(node.value);
  }
  if (node.type !== "element") return "";

  const tag = node.tagName.toLowerCase();
  if (tag === "script" || tag === "style" || tag === "button" || tag === "svg") return "";
  if (tag === "input") {
    if (isCheckboxInput(node)) {
      return isCheckedCheckbox(node) ? "☑ " : "☐ ";
    }
    return "";
  }

  const headingSize = HEADING_FONT_SIZES[tag];
  if (headingSize) {
    return `<${tag} style="font-size:${headingSize};font-weight:600;line-height:1.35;margin:12px 0 6px">${renderHtmlChildren(node.children, context)}</${tag}>`;
  }

  switch (tag) {
    case "br":
      return "<br>";
    case "hr":
      return `<hr style="${HR_STYLE}">`;
    case "p":
      return `<p style="margin:0 0 8px">${renderHtmlChildren(node.children, context)}</p>`;
    case "strong":
    case "b":
      return `<strong style="font-weight:600">${renderHtmlChildren(node.children, context)}</strong>`;
    case "em":
    case "i":
      return `<em>${renderHtmlChildren(node.children, context)}</em>`;
    case "del":
    case "s":
      return `<del>${renderHtmlChildren(node.children, context)}</del>`;
    case "pre": {
      const inner = collectPlainTextRaw(node.children).replace(/\n$/, "");
      return `<pre style="${PRE_STYLE}"><code style="${PRE_CODE_STYLE}">${escapeHtml(inner)}</code></pre>`;
    }
    case "code": {
      if (context.inPre) return escapeHtml(collectPlainTextRaw(node.children));
      return `<code style="${INLINE_CODE_STYLE}">${escapeHtml(collectPlainTextRaw(node.children))}</code>`;
    }
    case "a": {
      const href = stringProp(node, "href").trim();
      const inner = renderHtmlChildren(node.children, context);
      if (isExternalHref(href)) {
        return `<a href="${escapeHtml(href)}" style="${LINK_STYLE}">${inner || escapeHtml(href)}</a>`;
      }
      // Local file paths / internal links are not valid external URLs in Word/WPS/Feishu.
      return inner;
    }
    case "img": {
      const src = stringProp(node, "src").trim();
      const alt = stringProp(node, "alt").trim();
      if (isSafeImageSrc(src)) {
        return `<img src="${escapeHtml(src)}" alt="${escapeHtml(alt)}" style="max-width:100%">`;
      }
      return alt ? escapeHtml(alt) : "";
    }
    case "ul": {
      const style = UL_STYLES[Math.min(context.listDepth, UL_STYLES.length - 1)]!;
      const nextCtx = { ...context, listDepth: context.listDepth + 1 };
      return `<ul style="${style}">${renderHtmlChildren(node.children, nextCtx)}</ul>`;
    }
    case "ol": {
      const start = parseListStart(node);
      const startAttr = start !== 1 ? ` start="${start}"` : "";
      const style = context.listDepth === 0 ? OL_ROOT_STYLE : OL_NESTED_STYLE;
      const nextCtx = { ...context, listDepth: context.listDepth + 1 };
      return `<ol${startAttr} style="${style}">${renderHtmlChildren(node.children, nextCtx)}</ol>`;
    }
    case "li": {
      const { checked, rest } = extractLeadingTaskCheckbox(node.children);
      const prefix = checked === null ? "" : checked ? "☑ " : "☐ ";
      const meaningful = meaningfulChildren(rest);
      const valueAttr = stringProp(node, "value")
        ? ` value="${escapeHtml(stringProp(node, "value"))}"`
        : "";
      // Unwrap a single <p> inside <li> so Word/WPS/Feishu do not insert extra vertical gaps.
      if (meaningful.length === 1 && meaningful[0]?.type === "element" && meaningful[0].tagName === "p") {
        return `<li${valueAttr} style="margin:2px 0">${prefix}${renderHtmlChildren(meaningful[0].children, context)}</li>`;
      }
      // Also unwrap leading <p> followed by a nested list.
      const rendered = rest
        .map((child, idx) => {
          if (idx === 0 && child.type === "element" && child.tagName === "p") {
            return renderHtmlChildren(child.children, context);
          }
          return renderHtmlNode(child, context);
        })
        .join("");
      return `<li${valueAttr} style="margin:2px 0">${prefix}${rendered}</li>`;
    }
    case "blockquote": {
      const alertType = stringProp(node, "dataAlert").toLowerCase();
      const alertLabel = ALERT_LABELS[alertType];
      const labelHtml = alertLabel
        ? `<p style="margin:0 0 4px;font-weight:600;color:#1f2328">${escapeHtml(alertLabel)}</p>`
        : "";
      return `<blockquote style="${BLOCKQUOTE_STYLE}">${labelHtml}${renderHtmlChildren(node.children, context)}</blockquote>`;
    }
    case "table": {
      const sections: string[] = [];
      let looseRows: Element[] = [];
      const flushLoose = () => {
        if (looseRows.length > 0) {
          sections.push(renderHtmlTableSection("tbody", looseRows, context));
          looseRows = [];
        }
      };
      for (const child of node.children) {
        if (child.type !== "element") continue;
        if (child.tagName === "tr") {
          looseRows.push(child);
        } else if (
          child.tagName === "thead" ||
          child.tagName === "tbody" ||
          child.tagName === "tfoot"
        ) {
          flushLoose();
          const rows = child.children.filter(
            (row): row is Element => row.type === "element" && row.tagName === "tr",
          );
          sections.push(renderHtmlTableSection(child.tagName, rows, context));
        }
      }
      flushLoose();
      const body = sections.filter(Boolean).join("");
      return body ? `<table style="${TABLE_STYLE}">${body}</table>` : "";
    }
    case "details":
      return `<div style="margin:8px 0">${renderHtmlChildren(node.children, context)}</div>`;
    case "summary":
      return `<p style="margin:0 0 4px;font-weight:600">${renderHtmlChildren(node.children, context)}</p>`;
    case "div":
    case "section":
    case "article":
    case "span": {
      if (classNamesOf(node).includes("sr-only")) return "";
      return renderHtmlChildren(node.children, context);
    }
    default:
      return renderHtmlChildren(node.children, context);
  }
}

interface PlainContext {
  readonly listDepth: number;
  readonly inTableCell: boolean;
}

function renderPlainChildren(
  nodes: ReadonlyArray<ElementContent>,
  context: PlainContext,
): string {
  return nodes.map((node) => renderPlainNode(node, context)).join("");
}

function renderPlainList(
  list: Element,
  ordered: boolean,
  context: PlainContext,
): string {
  const items = numberedItems(list);
  if (items.length === 0) return "";
  const indent = "  ".repeat(context.listDepth);
  const nextContext: PlainContext = { ...context, listDepth: context.listDepth + 1 };
  const lines = items.map(({ item, number }) => {
    const { checked, rest } = extractLeadingTaskCheckbox(item.children);
    const bullet = ordered
      ? `${number}. `
      : BULLET_MARKERS[Math.min(context.listDepth, BULLET_MARKERS.length - 1)]!;
    const taskPrefix = checked === null ? "" : checked ? "☑ " : "☐ ";
    const marker = `${indent}${bullet}${taskPrefix}`;
    const bodyParts: string[] = [];
    let nestedBlocks = "";
    for (const child of rest) {
      if (child.type === "element" && (child.tagName === "ul" || child.tagName === "ol")) {
        nestedBlocks += `\n${renderPlainNode(child, nextContext).trimEnd()}`;
      } else {
        bodyParts.push(renderPlainNode(child, nextContext));
      }
    }
    const textBody = bodyParts
      .join("")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
    const continuationIndent = " ".repeat(indent.length + bullet.length);
    const [firstLine = "", ...restLines] = textBody.split("\n");
    const formattedBody = [
      `${marker}${firstLine}`,
      ...restLines.map((line) => (line.length > 0 ? `${continuationIndent}${line}` : "")),
    ].join("\n");
    return `${formattedBody}${nestedBlocks}`;
  });
  return `${lines.join("\n")}\n\n`;
}

function renderPlainTable(table: Element, context: PlainContext): string {
  const rows = tableRowsOf(table);
  if (rows.length === 0) return "";
  const cellContext: PlainContext = { ...context, inTableCell: true };
  const rendered = rows
    .map((row) => {
      const cells = row.children.filter(
        (child): child is Element =>
          child.type === "element" && (child.tagName === "th" || child.tagName === "td"),
      );
      if (cells.length === 0) return "";
      return cells
        .map((cell) =>
          renderPlainChildren(cell.children, cellContext)
            .replace(/\s+/g, " ")
            .trim(),
        )
        .join(" | ");
    })
    .filter(Boolean);
  return rendered.length > 0 ? `${rendered.join("\n")}\n\n` : "";
}

function renderPlainNode(node: ElementContent, context: PlainContext): string {
  if (node.type === "text") {
    return node.value;
  }
  if (node.type !== "element") return "";

  const tag = node.tagName.toLowerCase();
  if (tag === "script" || tag === "style" || tag === "button" || tag === "svg") return "";
  if (tag === "input") {
    if (isCheckboxInput(node)) {
      return isCheckedCheckbox(node) ? "☑ " : "☐ ";
    }
    return "";
  }
  if (/^h[1-6]$/.test(tag)) {
    const content = renderPlainChildren(node.children, context).trim();
    return content ? `${content}\n\n` : "";
  }

  switch (tag) {
    case "br":
      return "\n";
    case "hr":
      return "────────\n\n";
    case "p": {
      const content = renderPlainChildren(node.children, context).trim();
      return content ? `${content}\n\n` : "";
    }
    case "pre": {
      const code = collectPlainTextRaw(node.children).replace(/\n$/, "");
      return code ? `${code}\n\n` : "";
    }
    case "code":
      return collectPlainTextRaw(node.children);
    case "a": {
      const label = renderPlainChildren(node.children, context).trim();
      const href = stringProp(node, "href").trim();
      if (!isExternalHref(href)) return label;
      if (!label) return href;
      const comparableHref = href.replace(/^mailto:/i, "");
      if (label === href || label === comparableHref) return label;
      return `${label} (${href})`;
    }
    case "img": {
      const alt = stringProp(node, "alt").trim();
      return alt;
    }
    case "ul":
      return renderPlainList(node, false, context);
    case "ol":
      return renderPlainList(node, true, context);
    case "blockquote": {
      const alertType = stringProp(node, "dataAlert").toLowerCase();
      const alertLabel = ALERT_LABELS[alertType];
      const body = renderPlainChildren(node.children, context)
        .replace(/\n{3,}/g, "\n\n")
        .trim();
      const combined = alertLabel && body ? `${alertLabel}\n${body}` : alertLabel || body;
      if (!combined) return "";
      const quoted = combined
        .split("\n")
        .map((line) => (line.length > 0 ? `│ ${line}` : "│"))
        .join("\n");
      return `${quoted}\n\n`;
    }
    case "table":
      return renderPlainTable(node, context);
    case "summary": {
      const content = renderPlainChildren(node.children, context).trim();
      return content ? `${content}\n` : "";
    }
    case "div":
    case "section":
    case "article":
    case "details": {
      if (classNamesOf(node).includes("sr-only")) return "";
      const content = renderPlainChildren(node.children, context);
      return content && !content.endsWith("\n") ? `${content}\n` : content;
    }
    default:
      return renderPlainChildren(node.children, context);
  }
}

function tidyPlainText(value: string): string {
  return value
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t]+(?=\n)/g, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * Converts Markdown source into a formatted clipboard payload:
 * - `html`: clean, theme-independent inline-styled HTML for rich-text targets (Word/WPS/Feishu/Notion/Notes).
 * - `text`: clean readable plain text without Markdown punctuation (for WeChat/QQ/plain-text inputs).
 */
export function formatMarkdownForClipboard(
  markdown: string,
  options?: FormatMarkdownForClipboardOptions,
): FormattedMarkdownClipboardPayload {
  if (!markdown || !markdown.trim()) {
    return { text: "", html: "" };
  }
  const processor = getProcessor(options?.lineBreaks ?? false, options?.renderInsights ?? false);
  const tree = processor.runSync(processor.parse(markdown)) as HastRoot;
  const children = tree.children.filter(
    (node): node is ElementContent => node.type === "element" || node.type === "text",
  );
  const meaningful = meaningfulChildren(children);
  const unwrapSingleParagraph =
    options?.inline === true &&
    meaningful.length === 1 &&
    meaningful[0]?.type === "element" &&
    meaningful[0].tagName === "p";
  const htmlBody = unwrapSingleParagraph
    ? renderHtmlChildren((meaningful[0] as Element).children, { inPre: false, listDepth: 0 }).trim()
    : renderHtmlChildren(children, { inPre: false, listDepth: 0 }).trim();
  const text = tidyPlainText(renderPlainChildren(children, { listDepth: 0, inTableCell: false }));
  const html = htmlBody
    ? unwrapSingleParagraph
      ? `<meta charset="utf-8"><span style="${ROOT_STYLE}">${htmlBody}</span>`
      : `<meta charset="utf-8"><div style="${ROOT_STYLE}">${htmlBody}</div>`
    : "";
  return { text, html };
}
