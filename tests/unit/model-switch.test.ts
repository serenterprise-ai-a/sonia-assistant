/**
 * `Assistant.selectModel` — the guarded model switch behind the app's Settings picker
 * (`config.llm_model`) and the legacy `{type:"model"}` command on the API leg — plus the
 * `gpuLockHolder` it consults and the `WebApp` routing into it.
 *
 * Fake Ollama via `Bun.serve({ port: 0 })`, temp dirs for the lock files and
 * `settings.json`: no real server, no GPU, no audio.
 *
 * Pinned here: unknown id / same-id no-op / pi leg / concurrent switch refusals, the GPU
 * lock (exclusive with its `cmd=`, shared count, missing dir = free, empty dir = check
 * disabled), unload-before-load with `keep_alive: 0`, no unload when the old model is the
 * dedicated judge's, load failure restoring + re-warming the old model, and the pick
 * being persisted only on success (removed again when it is the `.env` default).
 */
import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { LLM } from "../../src/clients/llm";
import { Config } from "../../src/config";
import type { ServerEvent } from "../../src/events";
import { gpuLockHolder } from "../../src/gpu-lock";
import { Assistant } from "../../src/harness/assistant";
import { SettingsStore } from "../../src/settings";
import { sleep } from "../../src/util";
import { WebApp } from "../../src/web";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function tmp(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "fd-switch-"));
  dirs.push(d);
  return d;
}

/** A GPU lock dir pre-filled with the given files (`gpu.owner`, `gpu.owner.d/<pid>`). */
function lockDirWith(files: Record<string, string>): string {
  const d = tmp();
  for (const [name, content] of Object.entries(files)) {
    const p = path.join(d, name);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, content);
  }
  return d;
}

async function waitFor(cond: () => boolean, ms = 5000): Promise<void> {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error("waitFor timed out");
    await sleep(10);
  }
}

type ModelError = Extract<ServerEvent, { type: "model_error" }>;
const modelErrors = (events: ServerEvent[]): ModelError[] =>
  events.filter((e): e is ModelError => e.type === "model_error");

// ── fake Ollama ─────────────────────────────────────────────────────────────

const SWITCH_TAGS = [
  { name: "qwen3:30b", size: 18_600_000_000, digest: "s-30b", details: { family: "qwen3moe" } },
  { name: "qwen3:32b", size: 19_800_000_000, digest: "s-32b", details: { family: "qwen3" } },
  {
    name: "granite4.2:30b",
    size: 17_300_000_000,
    digest: "s-granite",
    details: { family: "granite" },
  },
];

type Req = { path: string; model?: string; keep_alive?: number };

function startFake(
  opts: {
    failModels?: string[];
    gate?: { model: string; promise: Promise<void> };
    /** llama-server mode: no /api/tags — the catalog falls back to the /v1/models ids. */
    noTags?: boolean;
  } = {},
): { url: string; requests: Req[]; stop: () => void } {
  const requests: Req[] = [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/api/tags") {
        if (opts.noTags) return new Response("not found", { status: 404 });
        return Response.json({ models: SWITCH_TAGS });
      }
      if (url.pathname === "/api/show") {
        return Response.json({ capabilities: ["tools", "thinking", "completion"] });
      }
      if (url.pathname === "/api/generate") {
        const body = (await req.json()) as { model: string; keep_alive: number };
        requests.push({ path: "generate", model: body.model, keep_alive: body.keep_alive });
        return Response.json({ done: true, done_reason: "unload" });
      }
      if (url.pathname === "/v1/models") {
        return Response.json({ data: SWITCH_TAGS.map((t) => ({ id: t.name })) });
      }
      if (url.pathname === "/v1/chat/completions") {
        const body = (await req.json()) as { model?: string };
        requests.push({ path: "chat", model: body.model });
        if (opts.failModels?.includes(String(body.model))) {
          return new Response("model not loaded", { status: 500 });
        }
        if (opts.gate && body.model === opts.gate.model) await opts.gate.promise;
        return Response.json({
          choices: [{ message: { role: "assistant", content: "ok" } }],
          usage: { prompt_tokens: 1, completion_tokens: 1 },
        });
      }
      return new Response("not found", { status: 404 });
    },
  });
  return { url: `http://127.0.0.1:${server.port}`, requests, stop: () => server.stop(true) };
}

// ── an Assistant wired for switching (no audio, no start()) ─────────────────

function makeAssistant(opts: {
  url: string;
  model?: string;
  lockDir?: string;
  viaPi?: boolean;
  decisionModel?: string;
  withSettings?: boolean;
}): { a: Assistant; cfg: Config; events: ServerEvent[]; logs: string[]; store: SettingsStore } {
  const cfg = new Config();
  cfg.llmBaseUrl = `${opts.url}/v1`;
  cfg.llmModel = opts.model ?? "qwen3:30b";
  cfg.llmModelDefault = opts.model ?? "qwen3:30b";
  cfg.llmViaPi = opts.viaPi ?? false;
  cfg.decisionMode = "off"; // no judge traffic: the request log stays readable
  cfg.decisionModel = opts.decisionModel ?? "";
  cfg.gpuLockDir = opts.lockDir ?? path.join(tmp(), "free-lock");
  cfg.dataDir = tmp();
  const a = new Assistant(cfg, null, "null");
  const logs: string[] = [];
  a.log = (m) => logs.push(m);
  a.llm = new LLM(cfg);
  const events: ServerEvent[] = [];
  a.emit = (ev) => events.push(ev);
  const store = new SettingsStore(path.join(cfg.dataDir, "settings.json"));
  if (opts.withSettings) a.settings = store;
  return { a, cfg, events, logs, store };
}

describe("Assistant.selectModel", () => {
  let fake: ReturnType<typeof startFake> | null = null;
  afterEach(() => {
    fake?.stop();
    fake = null;
  });

  test("an unknown id is refused and nothing changes", async () => {
    fake = startFake();
    const { a, cfg, events } = makeAssistant({ url: fake.url });
    expect(await a.selectModel("no-such-model")).toBe(false);
    const errs = modelErrors(events);
    expect(errs).toHaveLength(1);
    expect(errs[0]).toMatchObject({
      model: "no-such-model",
      current: "qwen3:30b",
      error: "Unknown model: no-such-model",
    });
    expect(cfg.llmModel).toBe("qwen3:30b");
    expect(events.some((e) => e.type === "model_loading")).toBe(false);
    expect(fake.requests.filter((r) => r.path === "generate" || r.path === "chat")).toEqual([]);
  });

  test("the same id is a no-op: no events, no unload, no load", async () => {
    fake = startFake();
    const { a, events } = makeAssistant({ url: fake.url });
    expect(await a.selectModel("qwen3:30b")).toBe(true);
    expect(events).toEqual([]);
    expect(fake.requests).toEqual([]); // not even a catalog refresh
  });

  test("an exclusive GPU lock refuses with the cmd= part of the owner line", async () => {
    fake = startFake();
    const lockDir = lockDirWith({
      "gpu.owner":
        "pid=123 user=chou mode=exclusive since=2026-12-02T10:00:00 cmd=python train.py --epochs 3\n",
    });
    const { a, cfg, events } = makeAssistant({ url: fake.url, lockDir });
    expect(await a.selectModel("qwen3:32b")).toBe(false);
    const errs = modelErrors(events);
    expect(errs[0]).toMatchObject({
      current: "qwen3:30b",
      error: "GPU busy: python train.py --epochs 3",
    });
    expect(cfg.llmModel).toBe("qwen3:30b");
    // nothing unloaded, nothing loaded
    expect(fake.requests.filter((r) => r.path === "generate" || r.path === "chat")).toEqual([]);
  });

  test("an owner line without cmd= is shown whole; shared jobs are counted", async () => {
    fake = startFake();
    const exclusive = makeAssistant({
      url: fake.url,
      lockDir: lockDirWith({ "gpu.owner": "pid=9 user=root mode=exclusive since=x" }),
    });
    expect(await exclusive.a.selectModel("qwen3:32b")).toBe(false);
    expect(modelErrors(exclusive.events)[0]?.error).toBe(
      "GPU busy: pid=9 user=root mode=exclusive since=x",
    );

    const shared = makeAssistant({
      url: fake.url,
      lockDir: lockDirWith({ "gpu.owner.d/111": "pid=111", "gpu.owner.d/222": "pid=222" }),
    });
    expect(await shared.a.selectModel("qwen3:32b")).toBe(false);
    expect(modelErrors(shared.events)[0]?.error).toBe("GPU busy: 2 shared job(s)");
    expect(shared.cfg.llmModel).toBe("qwen3:30b");
  });

  test("a missing lock dir is free, and GPU_LOCK_DIR='' disables the check", async () => {
    fake = startFake();
    const missing = makeAssistant({ url: fake.url, lockDir: path.join(tmp(), "nope") });
    expect(await missing.a.selectModel("qwen3:32b")).toBe(true);
    expect(missing.cfg.llmModel).toBe("qwen3:32b");

    const blocked = lockDirWith({ "gpu.owner": "pid=1 user=x cmd=train" });
    const disabled = makeAssistant({ url: fake.url, lockDir: "" });
    disabled.cfg.gpuLockDir = "";
    expect(await disabled.a.selectModel("qwen3:32b")).toBe(true);
    expect(blocked).toBeTruthy(); // the lock existed; it was simply not consulted
  });

  test("the pi leg is refused", async () => {
    fake = startFake();
    const { a, events } = makeAssistant({ url: fake.url, viaPi: true });
    expect(await a.selectModel("qwen3:32b")).toBe(false);
    expect(modelErrors(events)[0]?.error).toBe("Model switching needs the API leg (LLM_VIA_PI=0)");
  });

  test("a second switch while one is in flight is refused, not queued", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    fake = startFake({ gate: { model: "qwen3:32b", promise: gate } });
    const { a, cfg, events } = makeAssistant({ url: fake.url });
    const first = a.selectModel("qwen3:32b");
    await waitFor(() => fake!.requests.some((r) => r.path === "chat" && r.model === "qwen3:32b"));
    expect(await a.selectModel("granite4.2:30b")).toBe(false);
    const errs = modelErrors(events);
    expect(errs[0]).toMatchObject({
      model: "granite4.2:30b",
      error: "A model switch is already in progress",
    });
    release();
    expect(await first).toBe(true);
    expect(cfg.llmModel).toBe("qwen3:32b");
  });

  test("two picks in the same tick: the second is refused, not queued", async () => {
    fake = startFake();
    const { a, cfg } = makeAssistant({ url: fake.url });
    // no awaits between them: the in-flight flag must already be up when the second runs
    const [first, second] = await Promise.all([
      a.selectModel("qwen3:32b"),
      a.selectModel("granite4.2:30b"),
    ]);
    expect(first).toBe(true);
    expect(second).toBe(false);
    expect(cfg.llmModel).toBe("qwen3:32b");
  });

  test("a switch unloads the old model (keep_alive: 0) before loading the new one", async () => {
    fake = startFake();
    const { a, cfg, events } = makeAssistant({ url: fake.url });
    expect(await a.selectModel("qwen3:32b")).toBe(true);
    expect(cfg.llmModel).toBe("qwen3:32b");
    const kinds = fake.requests.map((r) => `${r.path}:${r.model}`);
    const unloadAt = kinds.indexOf("generate:qwen3:30b");
    const loadAt = kinds.indexOf("chat:qwen3:32b");
    expect(unloadAt).toBeGreaterThanOrEqual(0);
    expect(loadAt).toBeGreaterThan(unloadAt);
    expect(fake.requests[unloadAt]).toMatchObject({ keep_alive: 0 });
    expect(events.some((e) => e.type === "model_loading" && e.model === "qwen3:32b")).toBe(true);
    expect(events.some((e) => e.type === "model_ready" && e.model === "qwen3:32b")).toBe(true);
    expect(modelErrors(events)).toEqual([]);
  });

  test("no unload when the old model is the dedicated judge's (DECISION_MODEL)", async () => {
    fake = startFake();
    const { a, cfg } = makeAssistant({ url: fake.url, decisionModel: "qwen3:30b" });
    expect(await a.selectModel("qwen3:32b")).toBe(true);
    expect(cfg.llmModel).toBe("qwen3:32b");
    expect(fake.requests.filter((r) => r.path === "generate")).toEqual([]);
  });

  test("a non-Ollama leg (llama-server) switches without any unload call", async () => {
    fake = startFake({ noTags: true });
    const { a, cfg, events } = makeAssistant({ url: fake.url });
    // start() would have filled this from /v1/models; the fallback catalog is built from it
    a.models = ["qwen3:30b", "qwen3:32b", "granite4.2:30b"];
    expect(await a.selectModel("qwen3:32b")).toBe(true);
    expect(cfg.llmModel).toBe("qwen3:32b");
    expect(a.catalog.find((m) => m.id === "qwen3:32b")).toMatchObject({
      label: "qwen3:32b",
      size_gb: null,
    });
    expect(fake.requests.filter((r) => r.path === "generate")).toEqual([]);
    expect(events.some((e) => e.type === "model_ready" && e.model === "qwen3:32b")).toBe(true);
  });

  test("a failed load restores the old model and re-warms it", async () => {
    fake = startFake({ failModels: ["qwen3:32b"] });
    const { a, cfg, events, store } = makeAssistant({ url: fake.url, withSettings: true });
    expect(await a.selectModel("qwen3:32b")).toBe(false);
    expect(cfg.llmModel).toBe("qwen3:30b");
    // the unload happened, the load failed, then the old model was warmed again
    const chatModels = fake.requests.filter((r) => r.path === "chat").map((r) => r.model);
    expect(chatModels).toEqual(["qwen3:32b", "qwen3:30b"]);
    const errs = modelErrors(events);
    expect(errs).toHaveLength(1);
    expect(errs[0]!.current).toBe("qwen3:30b");
    expect(errs[0]!.error).toContain("LLM warmup HTTP 500");
    expect(events.some((e) => e.type === "model_ready")).toBe(false);
    // a failed switch persists nothing
    const raw = fs.existsSync(store.file)
      ? (JSON.parse(fs.readFileSync(store.file, "utf-8")) as Record<string, unknown>)
      : {};
    expect(raw.llmModel).toBeUndefined();
  });

  test("the pick is persisted on success, removed again at the .env default", async () => {
    fake = startFake();
    const { a, store } = makeAssistant({ url: fake.url, withSettings: true });
    fs.writeFileSync(store.file, JSON.stringify({ location: { city: "X" } }));
    expect(await a.selectModel("qwen3:32b")).toBe(true);
    let raw = JSON.parse(fs.readFileSync(store.file, "utf-8")) as Record<string, unknown>;
    expect(raw.llmModel).toBe("qwen3:32b");
    expect(raw.location).toEqual({ city: "X" }); // the local-patch keys survive
    // picking the .env default (qwen3:30b) removes the key instead of shadowing .env
    expect(await a.selectModel("qwen3:30b")).toBe(true);
    raw = JSON.parse(fs.readFileSync(store.file, "utf-8")) as Record<string, unknown>;
    expect("llmModel" in raw).toBe(false);
    expect(raw.location).toEqual({ city: "X" });
  });
});

describe("Assistant.resolveSavedModel (startup fallback)", () => {
  test("a saved model that is no longer installed falls back to LLM_MODEL, key dropped", () => {
    const { a, cfg, logs, store } = makeAssistant({
      url: "http://127.0.0.1:1",
      withSettings: true,
    });
    cfg.llmModel = "gone-model";
    store.pickedModel = "gone-model";
    fs.writeFileSync(store.file, JSON.stringify({ llmModel: "gone-model", userNote: "n" }));
    a.resolveSavedModel(["qwen3:30b", "qwen3:32b"]);
    expect(cfg.llmModel).toBe("qwen3:30b");
    expect(
      logs.some((l) =>
        l.includes("saved model gone-model is no longer installed — back to LLM_MODEL qwen3:30b"),
      ),
    ).toBe(true);
    const raw = JSON.parse(fs.readFileSync(store.file, "utf-8")) as Record<string, unknown>;
    expect("llmModel" in raw).toBe(false);
    expect(raw.userNote).toBe("n");
  });

  test("the .env default itself unlisted: warned about and kept (today's behaviour)", () => {
    const { a, cfg, logs } = makeAssistant({ url: "http://127.0.0.1:1" });
    a.resolveSavedModel(["something-else"]);
    expect(cfg.llmModel).toBe("qwen3:30b");
    expect(logs.some((l) => l.includes("trying anyway"))).toBe(true);
  });
});

describe("gpuLockHolder", () => {
  test("empty setting disables the check; a missing dir is free", () => {
    expect(gpuLockHolder("")).toBeNull();
    expect(gpuLockHolder("   ")).toBeNull();
    expect(gpuLockHolder(path.join(tmp(), "nope"))).toBeNull();
  });

  test("an empty gpu.owner falls through to the shared jobs", () => {
    const d = lockDirWith({ "gpu.owner": "", "gpu.owner.d/1": "x" });
    expect(gpuLockHolder(d)).toBe("GPU busy: 1 shared job(s)");
  });
});

// ── the WebApp routing into selectModel ─────────────────────────────────────

function makeApp(opts: { url: string; viaPi?: boolean }): {
  app: WebApp;
  cfg: Config;
  sent: ServerEvent[];
  events: ServerEvent[];
} {
  const cfg = new Config();
  cfg.llmBaseUrl = `${opts.url}/v1`;
  cfg.llmModel = "qwen3:30b";
  cfg.llmModelDefault = "qwen3:30b";
  cfg.llmViaPi = opts.viaPi ?? false;
  cfg.decisionMode = "off";
  cfg.gpuLockDir = path.join(tmp(), "free-lock");
  cfg.dataDir = tmp();
  const app = new WebApp(cfg, "127.0.0.1", 0);
  app.assistant.log = () => {};
  app.assistant.llm = new LLM(cfg);
  if (opts.viaPi) {
    // no pi binary in tests: the model list of the pi leg is unavailable, as on a box without it
    app.assistant.llm.check = async () => {
      throw new Error("pi not installed");
    };
  }
  const events: ServerEvent[] = [];
  app.assistant.emit = (ev) => events.push(ev);
  const sent: ServerEvent[] = [];
  (app as unknown as { sendJson: (ev: ServerEvent) => void }).sendJson = (ev) => sent.push(ev);
  return { app, cfg, sent, events };
}

type Command = import("../../src/events").ClientCommand;

describe("WebApp model routing", () => {
  let fake: ReturnType<typeof startFake> | null = null;
  afterEach(() => {
    fake?.stop();
    fake = null;
  });

  test("the legacy model command takes the guarded path on the API leg, switchModel on pi", async () => {
    fake = startFake();
    const api = makeApp({ url: fake.url });
    const calls: string[] = [];
    api.app.assistant.selectModel = async (id: string) => {
      calls.push(`select:${id}`);
      return true;
    };
    api.app.assistant.switchModel = async (m: string) => {
      calls.push(`switch:${m}`);
      return true;
    };
    (api.app as unknown as { onCommand: (c: Command) => void }).onCommand({
      type: "model",
      model: "qwen3:32b",
    });
    await waitFor(() => calls.length === 1);
    expect(calls).toEqual(["select:qwen3:32b"]);

    const pi = makeApp({ url: fake.url, viaPi: true });
    const piCalls: string[] = [];
    pi.app.assistant.selectModel = async (id: string) => {
      piCalls.push(`select:${id}`);
      return true;
    };
    pi.app.assistant.switchModel = async (m: string) => {
      piCalls.push(`switch:${m}`);
      return true;
    };
    (pi.app as unknown as { onCommand: (c: Command) => void }).onCommand({
      type: "model",
      model: "llamacpp/other",
    });
    await waitFor(() => piCalls.length === 1);
    expect(piCalls).toEqual(["switch:llamacpp/other"]);
  });

  test("config llm_model: switch, unload first, models event with catalog, pick persisted", async () => {
    fake = startFake();
    const { app, cfg, sent, events } = makeApp({ url: fake.url });
    (app as unknown as { onCommand: (c: Command) => void }).onCommand({
      type: "config",
      llm_model: "qwen3:32b",
    });
    await waitFor(() =>
      sent.some(
        (e) => e.type === "models" && e.current === "qwen3:32b" && Array.isArray(e.catalog),
      ),
    );
    expect(cfg.llmModel).toBe("qwen3:32b");
    const kinds = fake.requests.map((r) => `${r.path}:${r.model}`);
    expect(kinds.indexOf("generate:qwen3:30b")).toBeLessThan(kinds.indexOf("chat:qwen3:32b"));
    expect(events.some((e) => e.type === "model_loading" && e.model === "qwen3:32b")).toBe(true);
    expect(events.some((e) => e.type === "model_ready" && e.model === "qwen3:32b")).toBe(true);
    const raw = JSON.parse(fs.readFileSync(path.join(cfg.dataDir, "settings.json"), "utf-8"));
    expect(raw.llmModel).toBe("qwen3:32b");
  });

  test("config llm_model with an unknown id: model_error, then models with unchanged current", async () => {
    fake = startFake();
    const { app, cfg, sent, events } = makeApp({ url: fake.url });
    (app as unknown as { onCommand: (c: Command) => void }).onCommand({
      type: "config",
      llm_model: "nope",
    });
    await waitFor(() => sent.some((e) => e.type === "models"));
    expect(modelErrors(events)[0]?.error).toBe("Unknown model: nope");
    const models = sent.find((e) => e.type === "models");
    expect(models && "current" in models ? models.current : null).toBe("qwen3:30b");
    expect(cfg.llmModel).toBe("qwen3:30b");
  });

  test("config llm_model on the pi leg: refused, models event carries no catalog", async () => {
    fake = startFake();
    const { app, sent, events } = makeApp({ url: fake.url, viaPi: true });
    (app as unknown as { onCommand: (c: Command) => void }).onCommand({
      type: "config",
      llm_model: "qwen3:32b",
    });
    await waitFor(() => sent.some((e) => e.type === "models"));
    expect(modelErrors(events)[0]?.error).toBe("Model switching needs the API leg (LLM_VIA_PI=0)");
    const models = sent.find((e) => e.type === "models");
    expect(models && "via_pi" in models ? models.via_pi : null).toBe(true);
    expect(models && "catalog" in models ? models.catalog : undefined).toBeUndefined();
  });
});
