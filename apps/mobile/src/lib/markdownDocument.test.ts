import { describe, expect, it } from "vite-plus/test";

import { ENRICHED_INLINE_FILE_LINK_REGEX } from "./enrichedLinkPresentation";
import {
  markdownForNativeRendering,
  markdownWithFileEmbeds,
  markdownWithTextDirection,
  parseMarkdownDocument,
} from "./markdownDocument";
import { parseEnrichedMarkdown } from "./parseEnrichedMarkdown.test-support";

const BOM = "\uFEFF";
const render = (markdown: string) =>
  markdownForNativeRendering(markdown, ENRICHED_INLINE_FILE_LINK_REGEX);
const embed = (markdown: string) =>
  markdownWithFileEmbeds(markdown, (href) => (href.endsWith(".pdf") ? "report.pdf" : null))
    .markdown;

it.each([
  ["LF", "\n"],
  ["CRLF", "\r\n"],
])("links an inline file path split by %s", async (_name, separator) => {
  const markdown = "`/home/alice/my" + separator + "report.pdf`";
  const tree = await parseEnrichedMarkdown(render(markdown));
  expect(tree.children?.[0]?.children?.[0]).toMatchObject({
    type: "Link",
    attributes: { url: "/home/alice/my report.pdf" },
  });
});

it("links an inline file path after an unmatched backtick", async () => {
  const tree = await parseEnrichedMarkdown(render("a ` b\n\n`/home/alice/my\nreport.pdf`"));
  expect(tree.children?.[1]?.children?.[0]).toMatchObject({
    type: "Link",
    attributes: { url: "/home/alice/my report.pdf" },
  });
});

it("links an inline file path split across blockquote lines", async () => {
  const tree = await parseEnrichedMarkdown(render("> `/home/alice/my\n> report.pdf`"));
  expect(tree.children?.[0]?.children?.[0]?.children?.[0]).toMatchObject({
    type: "Link",
    attributes: { url: "/home/alice/my report.pdf" },
  });
});

describe("a leading byte-order mark", () => {
  it.each([
    ["HTML links", render, 'Hello <a href="https://example.com">world</a>!'],
    ["HTML link labels", render, '<a href="https://example.com">a[b]</a>'],
    ["HTML links after a bang", render, '!<a href="https://example.com">world</a>'],
    ["inline file links", render, "See `src/app.ts` now"],
    ["prose file paths", render, "See /tmp/notes.md"],
    ["table breaks", render, "Intro\n| a | b |\n| - | - |\n| 1 | 2 |"],
    ["Windows path destinations", render, "Open [app](C:\\work\\app.ts) now"],
    ["angled Windows path destinations", render, "Open [app](<C:\\work\\app.ts>) now"],
    ["image paragraphs", render, "Caption\n![shot](https://example.com/a.png)"],
    ["file embeds", embed, "See ![doc](files/report.pdf) now"],
    ["CJK-bounded autolinks", render, "参考链接：https://example.com/a"],
    ["text direction", markdownWithTextDirection, "Hello مرحبا بالعالم كيف حالك\n\nOK مرحبا بكم"],
  ])("leaves %s where they are", (_name, transform, markdown) => {
    expect(transform(markdown)).not.toBe(markdown);
    expect(transform(`${BOM}${markdown}`)).toBe(`${BOM}${transform(markdown)}`);
  });

  it("is kept when the rewrite ends in a second table-break pass", () => {
    const markdown = "Intro text\n| a | c |\n|---|---|\n| `./a\\|b.ts` | b |";
    const rendered = render(markdown);
    expect(rendered).toContain("Intro text\n\n| a | c |");
    const table = parseMarkdownDocument(rendered).children[1];
    expect(table?.type === "table" && table.children[1]?.children).toMatchObject([
      { children: [{ type: "link", url: "./a|b.ts", children: [{ value: "./a|b.ts" }] }] },
      { children: [{ type: "text", value: "b" }] },
    ]);
    expect(render(`${BOM}${markdown}`)).toBe(`${BOM}${rendered}`);
  });
});

describe("bare URLs next to CJK text", () => {
  it.each([
    [
      "参考链接：https://github.com/pingdotgg/t3code",
      "参考链接：<https://github.com/pingdotgg/t3code>",
    ],
    ["（https://github.com/pingdotgg/t3code）", "（<https://github.com/pingdotgg/t3code>）"],
    [
      "详见 https://github.com/pingdotgg/t3code，这里有说明",
      "详见 <https://github.com/pingdotgg/t3code>，这里有说明",
    ],
    ["见https://example.com/a?b=1。", "见<https://example.com/a?b=1>。"],
    [
      "**https://example.com**，和 https://a.com，https://b.com",
      "**https://example.com**，和 <https://a.com>，<https://b.com>",
    ],
    [
      "| 链接 |\n| - |\n| 见：https://example.com |",
      "| 链接 |\n| - |\n| 见：<https://example.com> |",
    ],
  ])("are wrapped for the native renderer: %s", (markdown, expected) => {
    expect(render(markdown)).toBe(expected);
  });

  it.each([
    "Control: see https://github.com/pingdotgg/t3code here",
    "中文 https://example.com 中文",
    "参考：<https://example.com>",
    "参考：[link](https://example.com)",
    "参考：`https://example.com`",
    "参考：www.example.com",
    "$参考：https://example.com$",
    "$$\n参考：https://example.com\n$$",
    "| 价格 |\n| - |\n| $参考：https://example.com$ |",
    "\\(\\text{参考：https://example.com } + x\\)",
    "\\[\\text{参考：https://example.com } + x\\]",
    "\\[\n\\text{参考：https://example.com } + x\n\\]",
  ])("are left alone when md4c already decides them: %s", (markdown) => {
    expect(render(markdown)).toBe(markdown);
  });
});

function collectMathFromEnrichedAst(
  node: Awaited<ReturnType<typeof parseEnrichedMarkdown>>,
  formulas: Array<{ type: string; tex: string }> = [],
) {
  if (node.type === "LatexMathInline" || node.type === "LatexMathDisplay") {
    const tex =
      node.content ??
      (node.children ?? []).map((child) => child.content ?? "").join("");
    formulas.push({ type: node.type, tex });
  }
  for (const child of node.children ?? []) {
    collectMathFromEnrichedAst(child, formulas);
  }
  return formulas;
}

describe("LaTeX formulas next to CJK punctuation and letters", () => {
  it("parses all inline and display formulas surrounded by Chinese full-width punctuation", async () => {
    const shmetroExcerpt = [
      "- 按《地铁设计规范》(GB 50157) 与《市域（郊）铁路设计规范》(TB 10624) 未被平衡横向加速度与超高包络（$V_{\\max}(R) = 3.6\\sqrt{a_{\\text{lat,eff}} R}$，$a_{\\text{lat,eff}} \\approx 0.80\\sim0.88\\text{ m/s}^2$）：",
      "  - $R = 300\\sim400\\text{ m}$：$V_{\\max} \\approx 58\\sim68\\text{ km/h}$（连 `80A` 普线都需制动降速）；",
      "  - $R \\ge 1,300\\sim1,600\\text{ m}$：$V_{\\max} \\ge 140\\sim160\\text{ km/h}$（`160 km/h` 市域快铁不限速门槛）。",
      "  - 实测走廊折线存在 32~43 处 $R \\approx 285\\sim523\\text{ m}$ 的路口折弯。",
    ].join("\n");
    const tree = await parseEnrichedMarkdown(render(shmetroExcerpt), { latexMath: true });
    expect(collectMathFromEnrichedAst(tree)).toEqual([
      { type: "LatexMathInline", tex: "V_{\\max}(R) = 3.6\\sqrt{a_{\\text{lat,eff}} R}" },
      { type: "LatexMathInline", tex: "a_{\\text{lat,eff}} \\approx 0.80\\sim0.88\\text{ m/s}^2" },
      { type: "LatexMathInline", tex: "R = 300\\sim400\\text{ m}" },
      { type: "LatexMathInline", tex: "V_{\\max} \\approx 58\\sim68\\text{ km/h}" },
      { type: "LatexMathInline", tex: "R \\ge 1,300\\sim1,600\\text{ m}" },
      { type: "LatexMathInline", tex: "V_{\\max} \\ge 140\\sim160\\text{ km/h}" },
      { type: "LatexMathInline", tex: "R \\approx 285\\sim523\\text{ m}" },
    ]);
  });

  it("normalizes formulas directly adjacent to CJK letters for md4c while leaving currency prose and disabled math untouched", async () => {
    const cjkProse = [
      "其中距离$D_{\\text{ad}}$分别为610m，列车以$0.42\\text{ m/s}^2$重加速回$160\\text{ km/h}$净损，跨$\\ge 3$站直达。",
      "",
      "| 指标 | 公式 |",
      "| - | - |",
      "| 限速 | 阈值$V_{\\max}(R)$内 |",
      "",
      "价格是$5和$10美元。",
    ].join("\n");
    const rendered = render(cjkProse);
    expect(render(`${BOM}${cjkProse}`)).toBe(`${BOM}${rendered}`);
    expect(
      markdownForNativeRendering(cjkProse, ENRICHED_INLINE_FILE_LINK_REGEX, { latexMath: false }),
    ).toContain("其中距离$D_{\\text{ad}}$分别为610m");

    const tree = await parseEnrichedMarkdown(rendered, { latexMath: true });
    expect(collectMathFromEnrichedAst(tree)).toEqual([
      { type: "LatexMathInline", tex: "D_{\\text{ad}}" },
      { type: "LatexMathInline", tex: "0.42\\text{ m/s}^2" },
      { type: "LatexMathInline", tex: "160\\text{ km/h}" },
      { type: "LatexMathInline", tex: "\\ge 3" },
      { type: "LatexMathInline", tex: "V_{\\max}(R)" },
    ]);
    expect(JSON.stringify(tree)).toContain("价格是$5和$10美元");
  });
});
