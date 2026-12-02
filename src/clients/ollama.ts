/**
 * Ollama legs of the model catalog (`models.catalog` in the `/ws` protocol): which of the
 * installed models can chat, what the app should call them, and how to unload one before
 * a switch — the 32 GB card cannot hold two 17–22 GB models.
 *
 * Everything here degrades to "not Ollama" without throwing: a plain llama-server (or a
 * timeout) answers no `/api/tags`, and the caller falls back to the `/v1/models` id list
 * with today's behaviour (no unload on a switch).
 */

import type { Config } from "../config";
import type { LlmModelInfo } from "../events";

/** Like `LLM.check()`: a stalled Ollama must never hang a refresh or a switch. */
const TIMEOUT_MS = 10_000;

/** The Ollama root of an OpenAI-compatible base URL: one trailing `/v1` comes off.
 *  `http://127.0.0.1:11434/v1` → `http://127.0.0.1:11434` (where `/api/tags` lives). */
export function ollamaRoot(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, "").replace(/\/v1$/, "");
}

function headers(cfg: Config): Record<string, string> {
  const h: Record<string, string> = { "Content-Type": "application/json" };
  if (cfg.llmApiKey) h.Authorization = `Bearer ${cfg.llmApiKey}`;
  return h;
}

/** One row of `GET /api/tags` (the fields the catalog reads). */
export type OllamaTag = {
  name?: string;
  model?: string;
  size?: number;
  digest?: string;
  details?: { family?: string; parameter_size?: string };
};

/** The abliterated/uncensored builds the operator asked to be able to pick. */
export function isUncensored(id: string): boolean {
  return /abliterated|uncensored/i.test(id);
}

/**
 * Chat-capable = `/api/show` reports `completion` and not `embedding`. When the show
 * lookup failed (`capabilities === null`) a name/family heuristic stands in: embedding,
 * ASR/TTS and reranker builds are not conversation partners.
 */
export function isChatModel(
  tag: { name?: string; details?: { family?: string } },
  capabilities: string[] | null,
): boolean {
  if (capabilities !== null) {
    return capabilities.includes("completion") && !capabilities.includes("embedding");
  }
  const hay = `${tag.name ?? ""} ${tag.details?.family ?? ""}`;
  return !/embed|bert|whisper|asr|tts|clip|rerank/i.test(hay);
}

/** Friendly names for the models installed on sr-zh-1 (ids exactly as `/api/tags` has them). */
const LABELS: Record<string, string> = {
  "qwen3:30b-a3b-instruct-2507-q4_K_M": "Qwen3 30B (fast)",
  "qwen3:30b": "Qwen3 30B",
  "qwen3:32b": "Qwen3 32B",
  "granite4.2:30b": "Granite 4.2 30B",
  "hf.co/mradermacher/Huihui-Qwen3.6-27B-abliterated-i1-GGUF:i1-Q4_K_M": "Qwen3.6 27B · uncensored",
  "hf.co/mradermacher/Huihui-Qwen3.6-35B-A3B-abliterated-GGUF:Q4_K_M":
    "Qwen3.6 35B-A3B · uncensored",
  "hf.co/AtomicChat/Inkling-2-Mini-Uncensored-GGUF:Inkling-2-Mini-Uncensored-AD-Q4_K.gguf":
    "Inkling 2 Mini · uncensored",
};

/**
 * The picker's label for one model id: the built-in table for the known installs, else a
 * deterministic fallback. Never throws — an id it cannot parse is shown as itself.
 *
 * Fallback for a repo-style id (`hf.co/org/Some-Repo-GGUF:tag`): the last `/`-segment
 * before the `:`, minus a `-GGUF` suffix, a leading `Huihui-` and the words
 * `abliterated` / `uncensored` / `i1`, with `-`/`_` read as spaces; ` · uncensored` is
 * appended when the id says so. A plain `name:tag` id becomes `<name> <tag>`.
 */
export function modelLabel(id: string): string {
  const known = LABELS[id];
  if (known) return known;
  if (id.includes("/")) {
    const repo = (id.split(":")[0] ?? "").split("/").pop() ?? "";
    const words = repo
      .replace(/-GGUF$/i, "")
      .replace(/^Huihui-/i, "")
      .split(/[-_\s]+/)
      .filter((w) => w !== "" && !/^(abliterated|uncensored|i1)$/i.test(w));
    let label = words.join(" ").replace(/\s+/g, " ").trim();
    if (!label) label = id;
    if (isUncensored(id)) label += " · uncensored";
    return label;
  }
  const at = id.indexOf(":");
  if (at > 0 && at < id.length - 1) return `${id.slice(0, at)} ${id.slice(at + 1)}`;
  return id;
}

/** The non-Ollama fallback: the bare `/v1/models` ids, labelled by themselves. */
function fallbackInfo(id: string): LlmModelInfo {
  return { id, label: id, size_gb: null, uncensored: isUncensored(id), thinking: false };
}

/** Current model first (it is what Sonia runs on), then by label ascending. */
function orderCatalog(models: LlmModelInfo[], current: string): LlmModelInfo[] {
  return models.sort((a, b) => {
    if (a.id === current) return b.id === current ? 0 : -1;
    if (b.id === current) return 1;
    return a.label.localeCompare(b.label);
  });
}

/**
 * `/api/show` capabilities, cached in memory per `root + id` and reused while the
 * tag's `digest` is unchanged — a reconnect (`models_refresh {force:true}` re-reads
 * `/api/tags`) must not cost one round trip per installed model. Failures are not
 * cached: the next refresh retries them.
 */
const showCache = new Map<string, { digest: string; capabilities: string[] }>();

async function showCapabilities(
  cfg: Config,
  root: string,
  id: string,
  digest: string,
): Promise<string[] | null> {
  const key = `${root}\n${id}`;
  const hit = showCache.get(key);
  if (hit && hit.digest === digest) return hit.capabilities;
  try {
    const r = await fetch(`${root}/api/show`, {
      method: "POST",
      headers: headers(cfg),
      body: JSON.stringify({ model: id }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!r.ok) return null;
    const js = (await r.json()) as { capabilities?: unknown };
    if (!Array.isArray(js.capabilities)) return null;
    const capabilities = js.capabilities.map(String);
    showCache.set(key, { digest, capabilities });
    return capabilities;
  } catch {
    return null;
  }
}

export type Catalog = {
  /** True when `{root}/api/tags` answered with a model list — the unload step exists. */
  ollama: boolean;
  models: LlmModelInfo[];
};

/**
 * The chat-capable models the app may switch to. Ollama leg: `/api/tags` filtered by
 * `/api/show` capabilities (the current `LLM_MODEL` is always listed, even when its own
 * lookup failed — it is what Sonia runs on). Anything else: the `/v1/models` ids as-is.
 */
export async function fetchCatalog(cfg: Config, ids: string[]): Promise<Catalog> {
  const root = ollamaRoot(cfg.llmBaseUrl);
  let tags: OllamaTag[] | null = null;
  try {
    const r = await fetch(`${root}/api/tags`, {
      headers: headers(cfg),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (r.ok) {
      const js = (await r.json()) as { models?: unknown };
      if (Array.isArray(js.models)) tags = js.models as OllamaTag[];
    }
  } catch {
    tags = null;
  }
  if (tags === null) {
    return { ollama: false, models: orderCatalog(ids.map(fallbackInfo), cfg.llmModel) };
  }
  const rows = await Promise.all(
    tags.map(async (tag): Promise<LlmModelInfo | null> => {
      const id = tag.name ?? tag.model ?? "";
      if (!id) return null;
      const capabilities = await showCapabilities(cfg, root, id, tag.digest ?? "");
      // the current model stays listed even when the filter would drop it
      if (id !== cfg.llmModel && !isChatModel({ name: id, details: tag.details }, capabilities)) {
        return null;
      }
      return {
        id,
        label: modelLabel(id),
        size_gb: typeof tag.size === "number" ? Math.round(tag.size / 1e8) / 10 : null,
        uncensored: isUncensored(id),
        thinking: capabilities?.includes("thinking") ?? false,
      };
    }),
  );
  const models = rows.filter((m): m is LlmModelInfo => m !== null);
  if (cfg.llmModel && !models.some((m) => m.id === cfg.llmModel)) {
    // the current model is always listed, even when /api/tags lost it
    models.push({
      id: cfg.llmModel,
      label: modelLabel(cfg.llmModel),
      size_gb: null,
      uncensored: isUncensored(cfg.llmModel),
      thinking: false,
    });
  }
  return { ollama: true, models: orderCatalog(models, cfg.llmModel) };
}

/**
 * Unload one model from VRAM (`keep_alive: 0` — Ollama answers `done_reason: "unload"`).
 * Called before a switch so the old and the new model never share the card. Throws on
 * HTTP failure; the caller downgrades that to a warning (Ollama would evict anyway).
 */
export async function unloadModel(cfg: Config, id: string): Promise<void> {
  const root = ollamaRoot(cfg.llmBaseUrl);
  const r = await fetch(`${root}/api/generate`, {
    method: "POST",
    headers: headers(cfg),
    body: JSON.stringify({ model: id, keep_alive: 0 }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!r.ok) throw new Error(`unload ${id}: HTTP ${r.status}`);
  await r.arrayBuffer(); // drain the `done_reason: "unload"` body
}
