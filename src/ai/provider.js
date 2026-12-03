// Multi-provider LLM call layer (browser-direct; the key is the user's own,
// stored locally). Vendored from prior flashcard work and adapted (SPEC §10:
// "AI provider/caching layer" is reused, not rewritten).
//
// Providers: claude (Anthropic), openai, gemini, and OpenAI-compatible ones
// (deepseek, moonshot, mistral). Some providers may block direct browser CORS;
// if so, switch provider or run a batch path. Defaults favor quality — these
// are interactive, you-want-it-good calls.
//
// On top of the raw text call this exposes callJSON(), which asks for a strict
// JSON object and parses it. We stay provider-agnostic (prompt-for-JSON +
// tolerant parse) so all six providers work; provider-native structured output
// (Anthropic output_config, OpenAI response_format) can be layered on later.

import { getSettings } from "./settings.js";
import { resolveModel } from "./models.js";
import { getCached, setCached } from "../db/index.js";

// Which companies we can call. WHICH MODEL of a company a call runs on is not
// pinned here — each provider exposes five graded tiers (frontier → fastest) in
// ai/models.js, and the user picks a tier per provider in Settings.
export const PROVIDERS = [
  { id: "claude", label: "Claude" },
  { id: "openai", label: "ChatGPT" },
  { id: "gemini", label: "Gemini" },
  { id: "deepseek", label: "DeepSeek" },
  { id: "moonshot", label: "Moonshot" },
  { id: "mistral", label: "Mistral" },
];

const OPENAI_COMPAT = {
  openai: "https://api.openai.com/v1/chat/completions",
  deepseek: "https://api.deepseek.com/v1/chat/completions",
  moonshot: "https://api.moonshot.cn/v1/chat/completions",
  mistral: "https://api.mistral.ai/v1/chat/completions",
};

export function providerMeta(id) {
  return PROVIDERS.find((p) => p.id === id) || PROVIDERS[0];
}

// Strong, English-native-corpus providers eligible for proper-noun pronunciation
// (v4 §1c). The respelling consensus runs on these only — DeepSeek/Moonshot are
// excluded because the step-0 test showed them weak on English phonetics
// (mis-stressing names). Shared by pronounce.js (consensus) and Settings (the
// pronunciation routing list, so a non-strong provider can't be picked there).
export const PRONUNCIATION_PROVIDER_IDS = ["claude", "openai", "gemini"];
export const PRONUNCIATION_PROVIDERS = PROVIDERS.filter((p) => PRONUNCIATION_PROVIDER_IDS.includes(p.id));

// The chat scenarios that route to a provider independently (SPEC v2 §12).
// Embedding routes via embedProvider (a different, embed-capable list).
export const SCENARIOS = [
  { id: "enrich", label: "Enrich (capture)" },
  { id: "deepdive", label: "Deep-dive" },
  { id: "reassign", label: "Reassign naming" },
  // Proper-noun pronunciation (v4 §1c) — must run on a STRONG, English-native
  // model (verification showed DeepSeek mis-stresses names), so it's routed
  // separately. The respelling consensus (pronounce.js) picks two strong
  // providers; this is the primary one.
  { id: "pronunciation", label: "Pronunciation (names)" },
];

// Resolve which provider a call should use: the scenario's pick if set, else the
// global fallback. Keeps old single-provider configs working unchanged.
function resolveProvider(s, scenario) {
  return (scenario && s.scenarioProvider && s.scenarioProvider[scenario]) || s.provider || "claude";
}

async function postJSON(url, headers, body) {
  const res = await fetch(url, { method: "POST", headers, body: JSON.stringify(body) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = data?.error?.message || data?.error || data?.message || `HTTP ${res.status}`;
    throw new Error(typeof msg === "string" ? msg : `HTTP ${res.status}`);
  }
  return data;
}

// Every call reports whether the model stopped because it hit the output limit
// (Anthropic stop_reason "max_tokens", OpenAI-compatible finish_reason "length",
// Gemini finishReason "MAX_TOKENS"). A cut-off reply must never be parsed as if
// complete, and never cached — otherwise the same input fails forever.
async function callProvider(pid, key, model, prompt, { system, maxTokens = 1024 } = {}) {
  if (pid === "claude") {
    const data = await postJSON(
      "https://api.anthropic.com/v1/messages",
      {
        "content-type": "application/json",
        "x-api-key": key,
        "anthropic-version": "2023-06-01",
        "anthropic-dangerous-direct-browser-access": "true",
      },
      {
        model,
        max_tokens: maxTokens,
        ...(system ? { system } : {}),
        messages: [{ role: "user", content: prompt }],
      },
    );
    return {
      text: (data.content || []).filter((b) => b.type === "text").map((b) => b.text).join("\n").trim(),
      truncated: data.stop_reason === "max_tokens",
    };
  }

  if (pid === "gemini") {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(key)}`;
    const data = await postJSON(
      url,
      { "content-type": "application/json" },
      {
        ...(system ? { systemInstruction: { parts: [{ text: system }] } } : {}),
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: { maxOutputTokens: maxTokens },
      },
    );
    const cand = data?.candidates?.[0];
    const parts = cand?.content?.parts || [];
    // Gemini "thinking" models spend maxOutputTokens on thoughts too, so a tight
    // budget can end in MAX_TOKENS with little or no visible text.
    return {
      text: parts.filter((p) => !p.thought).map((p) => p.text || "").join("").trim(),
      truncated: cand?.finishReason === "MAX_TOKENS",
    };
  }

  // OpenAI-compatible: openai / deepseek / moonshot / mistral
  const url = OPENAI_COMPAT[pid];
  const messages = [];
  if (system) messages.push({ role: "system", content: system });
  messages.push({ role: "user", content: prompt });
  const data = await postJSON(
    url,
    { "content-type": "application/json", authorization: `Bearer ${key}` },
    { model, max_tokens: maxTokens, messages },
  );
  const choice = data?.choices?.[0];
  return { text: (choice?.message?.content || "").trim(), truncated: choice?.finish_reason === "length" };
}

// Output budget ceiling for the automatic retry below. 8192 is accepted by every
// provider/tier we route to; tokens are billed as generated, so a high ceiling
// costs nothing unless the reply actually needs it.
const MAX_OUTPUT_TOKENS = 8192;

// Resolve the active provider config and run one text completion. Identical
// (provider, model, system, prompt) calls are served from the local cache so a
// repeated lookup / ask / deep-dive doesn't re-bill the user's key (SPEC §10).
export async function callText(prompt, opts = {}) {
  const s = getSettings();
  // opts.provider pins a specific provider (used by the pronunciation consensus,
  // which calls two named strong models); otherwise route by scenario / fallback.
  const pid = opts.provider || resolveProvider(s, opts.scenario);
  const key = (s.apiKeys && s.apiKeys[pid]) || "";
  if (!key) throw new Error("NO_KEY");
  // opts.model pins an exact id; otherwise the provider's chosen tier decides.
  const model = opts.model || resolveModel(pid, s);
  if (!model) throw new Error(`No model set for ${providerMeta(pid).label} — pick a tier in Settings → Providers → Models.`);

  const cacheKey = `${pid}:${model}:${opts.system || ""}:${prompt}`;
  if (!opts.fresh) {
    const cached = await getCached(cacheKey);
    if (cached != null) return cached;
  }

  // Cut off at the output limit → retry with double the budget (reasoning /
  // thinking models and Chinese-heavy replies run long) up to the ceiling.
  let maxTokens = opts.maxTokens || 1024;
  let res = await callProvider(pid, key, model, prompt, { ...opts, maxTokens });
  while (res.truncated && maxTokens < MAX_OUTPUT_TOKENS) {
    maxTokens = Math.min(maxTokens * 2, MAX_OUTPUT_TOKENS);
    res = await callProvider(pid, key, model, prompt, { ...opts, maxTokens });
  }
  if (res.truncated) {
    throw new Error(`${providerMeta(pid).label} reply was cut off at the ${maxTokens}-token output limit — try a shorter input.`);
  }
  if (!res.text) throw new Error("Empty response");
  // Only cache what the caller accepts (callJSON passes a parse check), so a
  // malformed reply is retried next time instead of being replayed forever.
  if (opts.validate) opts.validate(res.text);
  await setCached(cacheKey, res.text);
  return res.text;
}

// --- embeddings (SPEC v2 §8 reassign / §11 graph) ---------------------------
// One vector per word, used by the reassign clustering and (later) the graph.
// OpenAI-compatible embeddings for openai/mistral; Gemini's batch endpoint
// otherwise. DeepSeek/Moonshot have no embedding API — pick an embed-capable
// provider in settings. The provider is chosen independently of the chat one.
const EMBED_OPENAI_COMPAT = {
  openai: "https://api.openai.com/v1/embeddings",
  mistral: "https://api.mistral.ai/v1/embeddings",
};
export const EMBED_PROVIDERS = [
  { id: "openai", label: "OpenAI", defaultModel: "text-embedding-3-small" },
  { id: "gemini", label: "Gemini", defaultModel: "text-embedding-004" },
  { id: "mistral", label: "Mistral", defaultModel: "mistral-embed" },
];

export function embedProviderMeta(id) {
  return EMBED_PROVIDERS.find((p) => p.id === id) || EMBED_PROVIDERS[0];
}

// Embed an array of texts → array of number[] vectors (input order preserved).
export async function embedTexts(texts) {
  if (!texts.length) return [];
  const s = getSettings();
  const pid = s.embedProvider || "openai";
  const key = (s.apiKeys && s.apiKeys[pid]) || "";
  if (!key) throw new Error("NO_EMBED_KEY");
  const model = (s.embedModels && s.embedModels[pid]) || embedProviderMeta(pid).defaultModel;

  if (pid === "gemini") {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:batchEmbedContents?key=${encodeURIComponent(key)}`;
    const data = await postJSON(url, { "content-type": "application/json" }, {
      requests: texts.map((t) => ({ model: `models/${model}`, content: { parts: [{ text: t }] } })),
    });
    return (data.embeddings || []).map((e) => e.values);
  }

  const url = EMBED_OPENAI_COMPAT[pid];
  if (!url) throw new Error(`Provider "${pid}" has no embedding endpoint — pick OpenAI, Gemini, or Mistral.`);
  const data = await postJSON(url, { "content-type": "application/json", authorization: `Bearer ${key}` }, {
    model,
    input: texts,
  });
  return (data.data || []).map((d) => d.embedding);
}

// Pull the first JSON object/array out of a model reply (tolerates ```json
// fences and stray prose around it).
export function extractJSON(text) {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const body = fenced ? fenced[1] : text;
  const start = body.search(/[[{]/);
  if (start === -1) throw new Error("No JSON found in response");
  // Walk to the matching closing bracket so trailing prose is ignored. String
  // literals are skipped (with their escapes) so a bracket inside a value —
  // e.g. "engage one's [body part]" — can't end or deepen the scan.
  let depth = 0;
  let inStr = false;
  for (let i = start; i < body.length; i++) {
    const ch = body[i];
    if (inStr) {
      if (ch === "\\") i++;
      else if (ch === '"') inStr = false;
    } else if (ch === '"') inStr = true;
    else if (ch === "{" || ch === "[") depth++;
    else if ((ch === "}" || ch === "]") && --depth === 0) {
      return JSON.parse(body.slice(start, i + 1));
    }
  }
  throw new Error("Unterminated JSON in response");
}

// Ask for a strict JSON object and parse it. The default budget is generous —
// multi-card replies (idiomatic / Q&A, each card with examples + relations) run
// well past 1.5k tokens, and unused budget isn't billed.
export async function callJSON(prompt, opts = {}) {
  const o = { maxTokens: 4096, ...opts };
  let parsed;
  const validate = (t) => { parsed = extractJSON(t); };
  const text = await callText(prompt, { ...o, validate });
  if (parsed !== undefined) return parsed;
  // Served from cache: re-check it. An entry cached before truncation was
  // detected can be cut off — refetch fresh, which overwrites the bad entry.
  try {
    return extractJSON(text);
  } catch {
    await callText(prompt, { ...o, validate, fresh: true });
    return parsed;
  }
}
