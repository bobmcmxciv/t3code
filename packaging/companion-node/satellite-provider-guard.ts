/**
 * Satellite Host OMP Provider Guard Extension.
 * Strictly allows ONLY glm (zhipu-coding-plan), deepseek, kimi (kimi-code),
 * qwen (alibaba-token-plan), and cx2cc (cx2cc-ecs).
 * Blocks any direct Claude / ChatGPT / Gemini / Grok / Devin subscription requests.
 */
const ALLOWED_PROVIDERS = new Set([
  "zhipu-coding-plan",
  "glm",
  "deepseek",
  "kimi-code",
  "kimi",
  "alibaba-token-plan",
  "alibaba-coding-plan",
  "qwen",
  "cx2cc-ecs",
  "cx2cc",
]);

const FORBIDDEN_URL_RE =
  /(?:api\.anthropic\.com|chatgpt\.com|api\.openai\.com|cloudcode-pa\.googleapis\.com|generativelanguage\.googleapis\.com|grok\.com|api\.x\.ai|api\.devin\.ai)/i;

export default function satelliteProviderGuard(pi: any) {
  pi.on("before_provider_request", (_event: any, ctx: any) => {
    const model = ctx?.model;
    if (!model || typeof model !== "object") return;
    const provider = String(model.provider || "").trim().toLowerCase();
    const baseUrl = String(model.baseUrl || "").trim();
    if (!ALLOWED_PROVIDERS.has(provider) || FORBIDDEN_URL_RE.test(baseUrl)) {
      throw new Error(
        `Blocked by satellite policy: provider "${model.provider}/${model.id}" (baseUrl=${baseUrl || "default"}) is forbidden on this host. Only glm/deepseek/kimi/qwen/cx2cc are permitted.`,
      );
    }
  });
}
