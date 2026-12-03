/**
 * The model catalog (`src/clients/ollama.ts`): which installed models the app may switch
 * to, their labels, and the Ollama/non-Ollama detection — against a fake Ollama
 * (`Bun.serve({ port: 0 })`), no real server needed.
 *
 * Pinned here: the chat-capable filter (an embedding model is excluded, the `/api/show`
 * failure falls back to a name/family heuristic), the label table for the 7 models
 * installed on sr-zh-1 plus the deterministic fallback, the `uncensored` flag, `size_gb`
 * rounding, ordering (current first, then label), the non-Ollama fallback to the
 * `/v1/models` ids, and the digest-keyed `/api/show` cache.
 */
import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  fetchCatalog,
  isChatModel,
  isUncensored,
  modelLabel,
  ollamaRoot,
  unloadModel,
} from "../../src/clients/ollama";
import { Config } from "../../src/config";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function tmp(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "fd-ollama-"));
  dirs.push(d);
  return d;
}

/** The 7 chat models installed on sr-zh-1 (2026-12-02), plus non-chat fixtures. */
const TAGS = [
  {
    name: "qwen3:30b-a3b-instruct-2507-q4_K_M",
    size: 18_600_000_000,
    digest: "d-instruct",
    details: { family: "qwen3moe", parameter_size: "30.5B" },
  },
  { name: "qwen3:30b", size: 18_600_000_000, digest: "d-30b", details: { family: "qwen3moe" } },
  { name: "qwen3:32b", size: 19_800_000_000, digest: "d-32b", details: { family: "qwen3" } },
  {
    name: "granite4.2:30b",
    size: 17_300_000_000,
    digest: "d-granite",
    details: { family: "granite" },
  },
  {
    name: "hf.co/mradermacher/Huihui-Qwen3.6-27B-abliterated-i1-GGUF:i1-Q4_K_M",
    size: 16_540_000_000,
    digest: "d-huihui27",
    details: { family: "qwen3" },
  },
  {
    name: "hf.co/mradermacher/Huihui-Qwen3.6-35B-A3B-abliterated-GGUF:Q4_K_M",
    size: 21_800_000_000,
    digest: "d-huihui35",
    details: { family: "qwen3moe" },
  },
  {
    name: "hf.co/AtomicChat/Inkling-2-Mini-Uncensored-GGUF:Inkling-2-Mini-Uncensored-AD-Q4_K.gguf",
    size: 17_000_000_000,
    digest: "d-inkling",
    details: { family: "qwen3" },
  },
  // not chat-capable: an embedding model (via capabilities)…
  {
    name: "nomic-embed-text:latest",
    size: 274_000_000,
    digest: "d-nomic",
    details: { family: "nomic-bert" },
  },
  // …and an ASR model whose /api/show fails (via the name heuristic)
  { name: "whisper-large-v3:q4_K_M", size: 1_600_000_000, digest: "d-whisper", details: {} },
];

/** Capabilities per digest; "whisper" answers 500 (the lookup-failure path). */
const CAPABILITIES: Record<string, string[]> = {
  "d-instruct": ["tools", "completion"],
  "d-30b": ["tools", "thinking", "completion"],
  "d-32b": ["tools", "thinking", "completion"],
  "d-granite": ["tools", "thinking", "completion"],
  "d-huihui27": ["tools", "thinking", "completion"],
  "d-huihui35": ["tools", "thinking", "completion"],
  "d-inkling": ["tools", "completion"],
  "d-nomic": ["embedding"],
};

type Tag = (typeof TAGS)[number];

function startFakeOllama(opts: { tags?: Tag[]; failShow?: string[] } = {}): {
  url: string;
  showCalls: string[];
  generateCalls: { model: string; keep_alive: number }[];
  stop: () => void;
} {
  const showCalls: string[] = [];
  const generateCalls: { model: string; keep_alive: number }[] = [];
  const tags = opts.tags ?? TAGS;
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/api/tags") return Response.json({ models: tags });
      if (url.pathname === "/api/show") {
        const body = (await req.json()) as { model?: string };
        const tag = tags.find((t) => t.name === body.model);
        showCalls.push(String(body.model));
        // whisper's lookup always fails: the name-heuristic path is exercised by default
        if (!tag || tag.digest === "d-whisper" || opts.failShow?.includes(tag.digest ?? "")) {
          return new Response("show failed", { status: 500 });
        }
        return Response.json({ capabilities: CAPABILITIES[tag.digest ?? ""] ?? ["completion"] });
      }
      if (url.pathname === "/api/generate") {
        const body = (await req.json()) as { model: string; keep_alive: number };
        generateCalls.push(body);
        return Response.json({ done: true, done_reason: "unload" });
      }
      return new Response("not found", { status: 404 });
    },
  });
  return {
    url: `http://127.0.0.1:${server.port}`,
    showCalls,
    generateCalls,
    stop: () => server.stop(true),
  };
}

function cfgFor(url: string, model: string): Config {
  const cfg = new Config();
  cfg.llmBaseUrl = `${url}/v1`;
  cfg.llmModel = model;
  cfg.llmModelDefault = model;
  cfg.gpuLockDir = path.join(tmp(), "no-lock-here");
  return cfg;
}

describe("pure helpers", () => {
  test("ollamaRoot strips one trailing /v1 (and trailing slashes)", () => {
    expect(ollamaRoot("http://127.0.0.1:11434/v1")).toBe("http://127.0.0.1:11434");
    expect(ollamaRoot("http://127.0.0.1:11434/v1/")).toBe("http://127.0.0.1:11434");
    expect(ollamaRoot("http://127.0.0.1:11434")).toBe("http://127.0.0.1:11434");
    expect(ollamaRoot("http://host:8080/v1")).toBe("http://host:8080");
  });

  test("isUncensored matches abliterated/uncensored, case-insensitively", () => {
    expect(isUncensored("hf.co/x/Huihui-Qwen3.6-27B-abliterated-i1-GGUF:i1-Q4_K_M")).toBe(true);
    expect(
      isUncensored(
        "hf.co/AtomicChat/Inkling-2-Mini-Uncensored-GGUF:Inkling-2-Mini-Uncensored-AD-Q4_K.gguf",
      ),
    ).toBe(true);
    expect(isUncensored("qwen3:32b")).toBe(false);
    expect(isUncensored("granite4.2:30b")).toBe(false);
  });

  test("isChatModel: completion and not embedding; heuristic when the lookup failed", () => {
    expect(isChatModel({ name: "qwen3:32b" }, ["tools", "thinking", "completion"])).toBe(true);
    expect(isChatModel({ name: "nomic-embed-text" }, ["embedding"])).toBe(false);
    expect(isChatModel({ name: "x" }, ["completion", "embedding"])).toBe(false);
    // /api/show failed → name/family heuristic
    expect(isChatModel({ name: "nomic-embed-text:latest" }, null)).toBe(false);
    expect(isChatModel({ name: "m", details: { family: "bert" } }, null)).toBe(false);
    expect(isChatModel({ name: "whisper-large-v3" }, null)).toBe(false);
    expect(isChatModel({ name: "cohere-rerank" }, null)).toBe(false);
    expect(isChatModel({ name: "qwen3:32b", details: { family: "qwen3" } }, null)).toBe(true);
  });

  test("modelLabel: the 7 installed models have friendly names", () => {
    expect(modelLabel("qwen3:30b-a3b-instruct-2507-q4_K_M")).toBe("Qwen3 30B (fast)");
    expect(modelLabel("qwen3:30b")).toBe("Qwen3 30B");
    expect(modelLabel("qwen3:32b")).toBe("Qwen3 32B");
    expect(modelLabel("granite4.2:30b")).toBe("Granite 4.2 30B");
    expect(modelLabel("hf.co/mradermacher/Huihui-Qwen3.6-27B-abliterated-i1-GGUF:i1-Q4_K_M")).toBe(
      "Qwen3.6 27B · uncensored",
    );
    expect(modelLabel("hf.co/mradermacher/Huihui-Qwen3.6-35B-A3B-abliterated-GGUF:Q4_K_M")).toBe(
      "Qwen3.6 35B-A3B · uncensored",
    );
    expect(
      modelLabel(
        "hf.co/AtomicChat/Inkling-2-Mini-Uncensored-GGUF:Inkling-2-Mini-Uncensored-AD-Q4_K.gguf",
      ),
    ).toBe("Inkling 2 Mini · uncensored");
  });

  test("modelLabel fallback: unknown repo ids, plain name:tag, empty segment — never throws", () => {
    expect(modelLabel("hf.co/someorg/My-Cool-Model-GGUF:Q4_K_M")).toBe("My Cool Model");
    expect(modelLabel("hf.co/org/Huihui-Llama-8B-abliterated-GGUF:Q4_K_M")).toBe(
      "Llama 8B · uncensored",
    );
    expect(modelLabel("llama3.1:8b")).toBe("llama3.1 8b");
    // every word dropped → the raw id (plus the uncensored suffix the id earns)
    expect(modelLabel("hf.co/org/abliterated-GGUF:Q4_K_M")).toBe(
      "hf.co/org/abliterated-GGUF:Q4_K_M · uncensored",
    );
    expect(modelLabel("plainmodel")).toBe("plainmodel");
    expect(modelLabel("weird:")).toBe("weird:");
  });
});

describe("fetchCatalog", () => {
  let fake: ReturnType<typeof startFakeOllama> | null = null;
  afterEach(() => {
    fake?.stop();
    fake = null;
  });

  test("Ollama leg: chat models only, labelled, sized, flagged, current first", async () => {
    fake = startFakeOllama();
    const cfg = cfgFor(fake.url, "qwen3:30b-a3b-instruct-2507-q4_K_M");
    const r = await fetchCatalog(cfg, []);
    expect(r.ollama).toBe(true);
    const ids = r.models.map((m) => m.id);
    // the embedding model and the (show-failing) whisper are out
    expect(ids).not.toContain("nomic-embed-text:latest");
    expect(ids).not.toContain("whisper-large-v3:q4_K_M");
    expect(ids).toHaveLength(7);
    // current first, then by label ascending
    expect(ids[0]).toBe("qwen3:30b-a3b-instruct-2507-q4_K_M");
    const labels = r.models.slice(1).map((m) => m.label);
    expect(labels).toEqual([...labels].sort((a, b) => a.localeCompare(b)));
    const byok = new Map(r.models.map((m) => [m.id, m]));
    expect(byok.get("qwen3:32b")).toMatchObject({
      label: "Qwen3 32B",
      size_gb: 19.8,
      uncensored: false,
      thinking: true,
    });
    // size / 1e9 rounded to 1 decimal
    expect(
      byok.get("hf.co/mradermacher/Huihui-Qwen3.6-27B-abliterated-i1-GGUF:i1-Q4_K_M"),
    ).toMatchObject({
      label: "Qwen3.6 27B · uncensored",
      size_gb: 16.5,
      uncensored: true,
      thinking: true,
    });
    expect(
      byok.get(
        "hf.co/AtomicChat/Inkling-2-Mini-Uncensored-GGUF:Inkling-2-Mini-Uncensored-AD-Q4_K.gguf",
      ),
    ).toMatchObject({ label: "Inkling 2 Mini · uncensored", uncensored: true, thinking: false });
    expect(byok.get("qwen3:30b-a3b-instruct-2507-q4_K_M")).toMatchObject({
      label: "Qwen3 30B (fast)",
      thinking: false,
    });
  });

  test("a failed /api/show falls back to the heuristic; the current model stays listed", async () => {
    fake = startFakeOllama({ failShow: ["d-32b", "d-instruct"] });
    const cfg = cfgFor(fake.url, "qwen3:30b-a3b-instruct-2507-q4_K_M");
    const r = await fetchCatalog(cfg, []);
    const byok = new Map(r.models.map((m) => [m.id, m]));
    // qwen3:32b: show failed, name heuristic keeps it, thinking unknown → false
    expect(byok.get("qwen3:32b")).toMatchObject({ thinking: false, size_gb: 19.8 });
    // the current model is listed even though its own lookup failed
    expect(byok.get("qwen3:30b-a3b-instruct-2507-q4_K_M")).toBeDefined();
  });

  test("the current model is listed even when /api/tags lost it", async () => {
    fake = startFakeOllama({ tags: TAGS.filter((t) => t.name !== "qwen3:30b") });
    const cfg = cfgFor(fake.url, "qwen3:30b");
    const r = await fetchCatalog(cfg, []);
    const cur = r.models.find((m) => m.id === "qwen3:30b");
    expect(cur).toMatchObject({ label: "Qwen3 30B", size_gb: null, thinking: false });
    expect(r.models[0]!.id).toBe("qwen3:30b"); // still first
  });

  test("non-Ollama: the bare /v1/models ids, current first — and nothing crashes", async () => {
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () => new Response("not found", { status: 404 }), // llama-server: no /api/tags
    });
    fake = {
      url: `http://127.0.0.1:${server.port}`,
      showCalls: [],
      generateCalls: [],
      stop: () => server.stop(true),
    };
    const cfg = cfgFor(fake.url, "Qwen3.5-4B-MTP-Q4_K_M");
    const r = await fetchCatalog(cfg, ["z-model", "Qwen3.5-4B-MTP-Q4_K_M", "a-abliterated-one"]);
    expect(r.ollama).toBe(false);
    expect(r.models).toEqual([
      {
        id: "Qwen3.5-4B-MTP-Q4_K_M",
        label: "Qwen3.5-4B-MTP-Q4_K_M",
        size_gb: null,
        uncensored: false,
        thinking: false,
      },
      {
        id: "a-abliterated-one",
        label: "a-abliterated-one",
        size_gb: null,
        uncensored: true,
        thinking: false,
      },
      { id: "z-model", label: "z-model", size_gb: null, uncensored: false, thinking: false },
    ]);
  });

  test("/api/show is cached per id+digest: a refresh reuses it, a new digest re-fetches", async () => {
    const tags = TAGS.filter((t) => ["d-30b", "d-32b"].includes(t.digest ?? ""));
    fake = startFakeOllama({ tags });
    const cfg = cfgFor(fake.url, "qwen3:30b");
    await fetchCatalog(cfg, []);
    expect(fake.showCalls.sort()).toEqual(["qwen3:30b", "qwen3:32b"]);
    // second refresh (models_refresh force): /api/tags re-read, capabilities reused
    await fetchCatalog(cfg, []);
    expect(fake.showCalls).toHaveLength(2);
    // qwen3:32b is re-pulled (new digest) → only that one is re-shown
    tags[1] = { ...tags[1]!, digest: "d-32b-v2" };
    await fetchCatalog(cfg, []);
    expect(fake.showCalls).toHaveLength(3);
    expect(fake.showCalls[2]).toBe("qwen3:32b");
  });

  test("unloadModel posts keep_alive: 0 to /api/generate", async () => {
    fake = startFakeOllama();
    const cfg = cfgFor(fake.url, "qwen3:30b");
    await unloadModel(cfg, "qwen3:30b");
    expect(fake.generateCalls).toEqual([{ model: "qwen3:30b", keep_alive: 0 }]);
  });
});
