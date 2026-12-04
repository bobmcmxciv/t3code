const CJK_RUN_RE = /[\p{scx=Han}\p{scx=Hiragana}\p{scx=Katakana}\p{scx=Hangul}]+/gu;
const CJK_CHAR_RE = /[\p{scx=Han}\p{scx=Hiragana}\p{scx=Katakana}\p{scx=Hangul}]/u;

// One ideograph or syllable block already reads as a compact mark; two look bulky.
const SINGLE_GLYPH_SCRIPT = /^[\p{scx=Han}\p{scx=Hiragana}\p{scx=Katakana}\p{scx=Hangul}]/u;
const TAI_THAM_CONSONANT = "[\u1A20-\u1A54]";
const TAI_THAM_EXTEND = "[\u1A56\u1A58-\u1A5E\u1A62\u1A65-\u1A6C\u1A73-\u1A7C\u1A7F\u200D]";
const TAI_THAM_CONJUNCT = `\u1A60${TAI_THAM_EXTEND}*${TAI_THAM_CONSONANT}`;
const TAI_THAM_STACK = `(${TAI_THAM_CONSONANT})(?:${TAI_THAM_EXTEND}*${TAI_THAM_CONJUNCT})+`;
const taiThamStack = new RegExp(TAI_THAM_STACK, "gu");

// A Brahmic virama or Khmer coeng joins the next consonant of its own script into one conjunct (क्ष, ক্ষ, ខ្ម, က္က, ᬓ᭄ᬱ, ꦏ꧀ꦱ).
// Malayalam virama + ZWJ spells a legacy chillu (ര്\u200D = ർ), not a conjunct, so it takes no optional ZWJ.
const INDIC_CONJUNCTS = [
  ["Devanagari", "\u094D\u200D?[\u0915-\u0939\u0958-\u095F\u0978-\u097F]"],
  ["Bengali", "\u09CD\u200D?[\u0995-\u09B9\u09DC-\u09DF\u09F0\u09F1]"],
  ["Gurmukhi", "\u0A4D\u200D?[\u0A15-\u0A39\u0A59-\u0A5E]"],
  ["Gujarati", "\u0ACD\u200D?[\u0A95-\u0AB9\u0AF9]"],
  ["Oriya", "\u0B4D\u200D?[\u0B15-\u0B39\u0B5C-\u0B5F\u0B71]"],
  ["Telugu", "\u0C4D\u200D?[\u0C15-\u0C39\u0C58-\u0C5A\u0C5D]"],
  ["Kannada", "\u0CCD\u200D?[\u0C95-\u0CB9\u0CDD\u0CDE]"],
  ["Malayalam", "\u0D4D[\u0D15-\u0D3A]"],
] as const;
const STACKED_CONJUNCT =
  "\u0DCA\u200D[\u0D9A-\u0DC6]|\u1039[\u1000-\u1021]|\u1B44[\u1B0B\u1B0C\u1B13-\u1B33\u1B45-\u1B4C]|\uA9C0[\uA989-\uA98B\uA98F-\uA9B2]";
const INDIC_CONJUNCT = INDIC_CONJUNCTS.map(([, pattern]) => pattern).join("|");
const CONJUNCT = `${INDIC_CONJUNCT}|\u17D2[\u1780-\u17A2]|${STACKED_CONJUNCT}`;
const LONE_INDIC_CONJUNCT = INDIC_CONJUNCTS.map(
  ([script, pattern]) => `^\\p{sc=${script}}\\p{M}*${pattern}`,
).join("|");
const LONE_STACK = new RegExp(
  `\u17D2|${STACKED_CONJUNCT}|${TAI_THAM_STACK}|${LONE_INDIC_CONJUNCT}`,
  "u",
);
const GLYPH = new RegExp(`${TAI_THAM_STACK}\\p{M}*|\\P{M}(?:${CONJUNCT}|\\p{M})*`, "gu");
const WORD = new RegExp(
  `(?:${TAI_THAM_STACK}|[\\p{L}\\p{N}])(?:${TAI_THAM_STACK}|(?=${CONJUNCT})\\p{M}\u200D|[\\p{L}\\p{N}\\p{M}])*`,
  "gu",
);
const COMPLEX_SCRIPT_RE =
  /[\p{sc=Devanagari}\p{sc=Bengali}\p{sc=Gurmukhi}\p{sc=Gujarati}\p{sc=Oriya}\p{sc=Telugu}\p{sc=Kannada}\p{sc=Malayalam}\p{sc=Sinhala}\p{sc=Myanmar}\p{sc=Khmer}\p{sc=Balinese}\p{sc=Javanese}\p{sc=Tai_Tham}]/u;

// Older ICU versions split a sakot stack into two graphemes; count it as one on every runtime.
export function countProjectMonogramGraphemes(text: string, segmenter: Intl.Segmenter): number {
  return Array.from(segmenter.segment(text.replace(taiThamStack, "$1"))).length;
}

function splitGlyphs(value: string) {
  return value.match(GLYPH) ?? [];
}

// Some letters uppercase to several (ß → SS); keep one per slot so neither initial is lost.
function upperInitial(glyph: string) {
  return splitGlyphs(glyph.toUpperCase())[0] ?? glyph;
}

function complexScriptMonogram(normalized: string): string {
  const words = normalized.match(WORD) ?? [];
  const firstWord = words[0];
  if (!firstWord) return "PR";

  const glyphs = splitGlyphs(firstWord);
  const first = glyphs[0] ?? "P";
  if (SINGLE_GLYPH_SCRIPT.test(first)) return first;
  // A lone conjunct cluster (श्री, ថ្មី, က္က) already holds two consonants; repeating it would double the name.
  if (words.length === 1 && glyphs.length === 1 && LONE_STACK.test(first)) return first;
  const second =
    glyphs.slice(1).find((glyph) => /\p{N}/u.test(glyph)) ??
    (words.length > 1 ? splitGlyphs(words.at(-1) ?? "")[0] : glyphs.at(-1)) ??
    first;
  return `${upperInitial(first)}${upperInitial(second)}`;
}

const LEADING_NOISE_WORDS = new Set(["vircs", "my", "the", "proj", "project", "repo", "workspace"]);

const GENERIC_DESCRIPTOR_WORDS = new Set([
  "agent",
  "app",
  "api",
  "bench",
  "bot",
  "cli",
  "client",
  "code",
  "core",
  "demo",
  "desktop",
  "helper",
  "hub",
  "infra",
  "lab",
  "mobile",
  "project",
  "repo",
  "sdk",
  "server",
  "service",
  "studio",
  "test",
  "tool",
  "tools",
  "ui",
  "web",
]);

const ROMAN_DIGIT: Record<string, string> = {
  ii: "2",
  iii: "3",
  iv: "4",
};

function splitLatinWords(input: string): string[] {
  const rawTokens = input.match(/[\p{L}\p{N}]+/gu) ?? [];
  const words: string[] = [];
  for (const token of rawTokens) {
    if (CJK_CHAR_RE.test(token)) continue;
    // Split camelCase / PascalCase boundaries (e.g. OpenLess -> Open, Less; web2App -> web2, App)
    const parts = token
      .replace(/([\p{Ll}\p{N}])([\p{Lu}])/gu, "$1 $2")
      .replace(/([\p{Lu}]+)([\p{Lu}][\p{Ll}])/gu, "$1 $2")
      .split(/\s+/)
      .filter(Boolean);
    words.push(...parts);
  }
  return words;
}

function initialForWord(word: string): string {
  const lower = word.toLowerCase();
  const roman = ROMAN_DIGIT[lower];
  if (roman) return roman;
  return (Array.from(word)[0] ?? "").toUpperCase();
}

export function isCjkMonogram(text: string): boolean {
  return CJK_CHAR_RE.test(text);
}

/**
 * Computes a short badge for a project name: up to 2 CJK chars for CJK/mixed names,
 * or 2–3 uppercase Latin initials/acronyms after stripping noisy prefixes like `vircs-`.
 */
export function projectMonogram(projectName: string): string {
  const normalized = projectName.normalize("NFKC").trim();
  if (!normalized) return "PR";

  // 1. Prefer meaningful CJK phrases (>= 2 chars) or leading CJK characters.
  const cjkRuns = normalized.match(CJK_RUN_RE) ?? [];
  const multiCharCjk = cjkRuns.find((run) => Array.from(run).length >= 2);
  if (multiCharCjk) {
    return Array.from(multiCharCjk).slice(0, 2).join("");
  }
  const firstGlyph = Array.from(normalized.replace(/^[^\p{L}\p{N}]+/u, ""))[0] ?? "";
  if (firstGlyph && CJK_CHAR_RE.test(firstGlyph)) {
    const joinedCjk = cjkRuns.join("");
    return Array.from(joinedCjk).slice(0, 2).join("") || firstGlyph;
  }

  // 1.5. Brahmic / Khmer / Tai Tham scripts: keep stacked conjuncts intact per upstream rules.
  if (COMPLEX_SCRIPT_RE.test(normalized)) {
    return complexScriptMonogram(normalized);
  }

  // 2. Latin / alphanumeric words.
  let words = splitLatinWords(normalized);
  if (words.length === 0) return "PR";

  while (words.length > 1 && LEADING_NOISE_WORDS.has(words[0]!.toLowerCase())) {
    words = words.slice(1);
  }

  const firstWord = words[0]!;
  const firstGlyphs = Array.from(firstWord);

  if (words.length === 1) {
    const digit = firstGlyphs.slice(1).find((g) => /\p{N}/u.test(g));
    if (digit) {
      return `${firstGlyphs[0]!.toUpperCase()}${digit}`;
    }
    if (firstGlyphs.length <= 3) {
      return firstWord.toUpperCase();
    }
    return firstGlyphs.slice(0, 2).join("").toUpperCase();
  }

  // Two or more words: keep crisp 2-3 char first token when followed by a generic descriptor
  // (e.g. t3-code -> T3, ECS-infra -> ECS, llm-bench -> LLM, fgo-agent -> FGO, maa-agent -> MAA)
  const secondLower = words[1]!.toLowerCase();
  if (
    words.length === 2 &&
    firstGlyphs.length >= 2 &&
    firstGlyphs.length <= 3 &&
    GENERIC_DESCRIPTOR_WORDS.has(secondLower)
  ) {
    const digit = firstGlyphs.slice(1).find((g) => /\p{N}/u.test(g));
    if (digit && firstGlyphs.length > 3) {
      return `${firstGlyphs[0]!.toUpperCase()}${digit}`;
    }
    return firstWord.toUpperCase();
  }

  // If first word contains a digit (e.g. "web2 app", "t3 code"), keep letter+digit ("W2", "T3")
  const firstDigit = firstGlyphs.slice(1).find((g) => /\p{N}/u.test(g));
  if (firstDigit && firstGlyphs.length <= 4) {
    return `${firstGlyphs[0]!.toUpperCase()}${firstDigit}`;
  }

  // 3+ words: up to 3 leading-word initials (with roman numerals ii/iii/iv -> 2/3/4)
  if (words.length >= 3) {
    return words.slice(0, 3).map(initialForWord).join("").slice(0, 3);
  }

  // 2 words: first initial of word 1 + first initial of word 2
  return `${initialForWord(words[0]!)}${initialForWord(words[1]!)}`;
}
