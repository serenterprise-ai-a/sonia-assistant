/**
 * `ImageService` (CHO-1527): the queue and the whole render lifecycle, driven with a
 * fake ComfyUI `fetch` and a fake process layer — no GPU, no real server.
 *
 * Pinned here: the event order of a successful render (queued → generating → result →
 * done) with the PNG + sidecar on disk and ComfyUI's own copy deleted; the spawn argv
 * (no shell, `gpu-run -w … python main.py …`) and the group kill via the negative pid;
 * the serial queue with positions and `queue_full`; the call-active refusal at request
 * time and at dequeue time; every cleanup path (submit HTTP error, history
 * `execution_error`, size mismatch, non-PNG bytes, render deadline, exit 75, the
 * process dying early, a hung gpu-run) ending with the group stopped, the pid file
 * gone, `imageGpuBusy` dropped and the chat model re-warmed; the orphan sweep; and the
 * `startResponse` refusal and the skipped turn-end judge while the GPU is busy.
 */
import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Config } from "../../src/config";
import type { ServerEvent } from "../../src/events";
import { Assistant, type Utterance } from "../../src/harness/assistant";
import { Harness } from "../../src/harness/harness";
import { t } from "../../src/i18n";
import { ComfyClient, type FetchLike } from "../../src/image/comfy-client";
import {
  type ChildHandle,
  GPU_BUSY_LINE,
  GPU_LOCK_LINE,
  type ProcLayer,
  pidFilePath,
} from "../../src/image/comfy-process";
import { IMAGE_ID_RE } from "../../src/image/protocol";
import {
  clampLimit,
  ImageService,
  type ImageServiceDeps,
  imageGenAvailability,
} from "../../src/image/service";
import { saveImage } from "../../src/image/store";
import { pngSize } from "../../src/image/workflow";
import { sleep } from "../../src/util";
import { WebApp } from "../../src/web";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function tmp(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "fd-imgsvc-"));
  dirs.push(d);
  return d;
}

async function waitFor(cond: () => boolean, ms = 5000): Promise<void> {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error("waitFor timed out");
    await sleep(5);
  }
}

function pngBytes(width: number, height: number): Uint8Array<ArrayBuffer> {
  const buf = new Uint8Array(33);
  buf.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  const view = new DataView(buf.buffer);
  buf.set([0x49, 0x48, 0x44, 0x52], 12); // "IHDR"
  view.setUint32(16, width);
  view.setUint32(20, height);
  return buf;
}

// ── fake process layer ──────────────────────────────────────────────────────

type FakeChild = {
  pid: number;
  dead: boolean;
  handle: ChildHandle;
  emitStderr(line: string): void;
  lock(): void;
  exit(code: number | null): void;
};

function fakeProc(opts: { autoLock?: boolean; onSpawn?: (child: FakeChild) => void } = {}) {
  /** spawn/kill interleaving, to prove the serial "kill before next spawn" order. */
  const timeline: string[] = [];
  const spawns: { cmd: string; args: string[]; cwd: string; pid: number }[] = [];
  const children: FakeChild[] = [];
  let nextPid = 4000;
  const proc: ProcLayer = {
    spawn(cmd, args, cwd) {
      const pid = nextPid++;
      spawns.push({ cmd, args, cwd, pid });
      timeline.push(`spawn:${pid}`);
      let cbs: ((line: string) => void)[] | null = null;
      const pending: string[] = [];
      let tail = "";
      let resolveExit!: (code: number | null) => void;
      const exited = new Promise<number | null>((r) => {
        resolveExit = r;
      });
      const child: FakeChild = {
        pid,
        dead: false,
        handle: {
          pid,
          exited,
          onStderrLine(cb) {
            if (cbs === null) {
              cbs = [];
              for (const l of pending.splice(0)) cb(l);
            }
            cbs.push(cb);
          },
          stderrTail: () => tail,
        },
        emitStderr(line) {
          tail += `${line}\n`;
          if (cbs) for (const cb of cbs) cb(line);
          else pending.push(line);
        },
        lock() {
          child.emitStderr(`${GPU_LOCK_LINE} 21011 MiB`);
        },
        exit(code) {
          if (child.dead) return;
          child.dead = true;
          resolveExit(code);
        },
      };
      children.push(child);
      if (opts.autoLock) child.lock();
      opts.onSpawn?.(child);
      return child.handle;
    },
    kill(pid, signal) {
      timeline.push(`kill:${pid}:${String(signal)}`);
      const child = children.find((c) => c.pid === -pid);
      if (signal === 0) {
        if (!child || child.dead) {
          const e = new Error("kill ESRCH") as NodeJS.ErrnoException;
          e.code = "ESRCH";
          throw e;
        }
        return;
      }
      // SIGTERM/SIGKILL to the group: the fake group dies at once
      if (child && !child.dead) child.exit(null);
    },
  };
  return { proc, spawns, children, timeline };
}

// ── fake ComfyUI (fetch) ────────────────────────────────────────────────────

type ComfyKnobs = {
  up?: boolean;
  submitStatus?: number;
  submitErrorBody?: string;
  /** Hold the `POST /prompt` answer until it resolves (abort-aware). */
  submitGate?: Promise<void>;
  /** The history entry; undefined → a default success, null → stay pending. */
  history?: unknown;
  png?: Uint8Array<ArrayBuffer>;
  /** When set, `/view` first materializes ComfyUI's own SaveImage copy under it. */
  comfyDir?: string;
};

function abortable(p: Promise<void>, signal?: AbortSignal | null): Promise<void> {
  if (!signal) return p;
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new Error("aborted"));
    const onAbort = () => reject(new Error("aborted"));
    signal.addEventListener("abort", onAbort, { once: true });
    p.then(
      () => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      },
      (e) => {
        signal.removeEventListener("abort", onAbort);
        reject(e);
      },
    );
  });
}

const okEntry = {
  status: { status_str: "success", messages: [] },
  outputs: { "16": { images: [{ filename: "x_00001_.png", subfolder: "sonia" }] } },
};

function fakeComfy(knobs: ComfyKnobs = {}) {
  const calls: { path: string; body?: Record<string, unknown> }[] = [];
  let graph: Record<string, { inputs: Record<string, unknown> }> | null = null;
  const fetchImpl: FetchLike = async (url, init) => {
    const u = new URL(url);
    if (u.pathname === "/system_stats") {
      calls.push({ path: "system_stats" });
      return new Response("{}", { status: knobs.up === false ? 503 : 200 });
    }
    if (u.pathname === "/prompt") {
      const body = JSON.parse(String(init?.body)) as {
        prompt: Record<string, { inputs: Record<string, unknown> }>;
        client_id: string;
      };
      calls.push({ path: "prompt", body: body as unknown as Record<string, unknown> });
      graph = body.prompt;
      if (knobs.submitGate) await abortable(knobs.submitGate, init?.signal);
      if (knobs.submitStatus !== undefined && knobs.submitStatus !== 200) {
        return new Response(knobs.submitErrorBody ?? "bad graph", {
          status: knobs.submitStatus,
        });
      }
      return Response.json({ prompt_id: "p-1" });
    }
    if (u.pathname.startsWith("/history/")) {
      calls.push({ path: "history" });
      const id = decodeURIComponent(u.pathname.slice("/history/".length));
      const entry = knobs.history === undefined ? okEntry : knobs.history;
      return Response.json(entry === null ? {} : { [id]: entry });
    }
    if (u.pathname === "/view") {
      calls.push({ path: "view" });
      // SaveImage's own copy, which the service must delete after its save
      if (knobs.comfyDir && graph) {
        const prefix = String(graph["16"]!.inputs.filename_prefix); // "sonia/<imageId>"
        const dir = path.join(knobs.comfyDir, "output", "sonia");
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(
          path.join(dir, `${prefix.slice("sonia/".length)}_00001_.png`),
          pngBytes(8, 8),
        );
      }
      return new Response(knobs.png ?? pngBytes(1024, 1024));
    }
    return new Response("not found", { status: 404 });
  };
  return { fetchImpl, calls };
}

// ── the service harness ─────────────────────────────────────────────────────

function makeService(
  opts: {
    comfy?: ComfyKnobs;
    procOpts?: { autoLock?: boolean; onSpawn?: (child: FakeChild) => void };
    available?: boolean;
    callActive?: () => boolean;
    cfgMut?: (cfg: Config) => void;
    deps?: Partial<ImageServiceDeps>;
  } = {},
) {
  const cfg = new Config();
  cfg.locale = "en";
  cfg.dataDir = tmp();
  cfg.comfyDir = tmp();
  cfg.gpuLockDir = path.join(tmp(), "lock"); // missing → the GPU is free
  cfg.imageLockWaitS = 1;
  cfg.imageRenderTimeoutS = 30;
  opts.cfgMut?.(cfg);
  const events: ServerEvent[] = [];
  const logs: string[] = [];
  const busy: boolean[] = [];
  let rewarms = 0;
  const comfy = fakeComfy({ comfyDir: cfg.comfyDirResolved, ...opts.comfy });
  const fp = fakeProc(opts.procOpts);
  const svc = new ImageService({
    cfg,
    client: new ComfyClient("http://comfy.test", comfy.fetchImpl),
    proc: fp.proc,
    isCallActive: opts.callActive ?? (() => false),
    emit: (ev) => events.push(ev),
    log: (m) => logs.push(m),
    onGpuBusy: (b) => busy.push(b),
    rewarm: () => {
      rewarms++;
    },
    available: opts.available ?? true,
    ...opts.deps,
  });
  return { svc, cfg, events, logs, busy, rewarms: () => rewarms, comfy, fp };
}

type StatusEvent = Extract<ServerEvent, { type: "image_status" }>;
const statuses = (events: ServerEvent[], id: string): StatusEvent[] =>
  events.filter((e): e is StatusEvent => e.type === "image_status" && e.id === id);

// ── the happy path ──────────────────────────────────────────────────────────

describe("ImageService: a successful render", () => {
  test("queued → generating → result → done, saved to disk, group killed, GPU freed", async () => {
    const h = makeService({ procOpts: { autoLock: true } });
    h.svc.request({ type: "image_request", id: "r1", prompt: "a red fox" });
    await h.svc.idle();

    // the exact event order of the contract
    expect(h.events.map((e) => e.type)).toEqual([
      "image_status",
      "image_status",
      "image_result",
      "image_status",
    ]);
    const st = statuses(h.events, "r1");
    expect(st.map((s) => s.status)).toEqual(["queued", "generating", "done"]);
    expect(st[0]).toMatchObject({ position: 1 });

    const result = h.events[2]!;
    if (result.type !== "image_result") throw new Error("expected image_result");
    expect(result.id).toBe("r1");
    expect(result.image_id).toMatch(IMAGE_ID_RE);
    expect(result).toMatchObject({
      prompt: "a red fox",
      width: 1024,
      height: 1024,
      mime: "image/png",
    });
    expect(Number.isInteger(result.seed)).toBe(true);
    expect(typeof result.seconds).toBe("number");
    expect(Number.isNaN(Date.parse(result.created_at))).toBe(false);
    const png = Buffer.from(result.data, "base64");
    expect(pngSize(new Uint8Array(png))).toEqual({ width: 1024, height: 1024 });

    // PNG + sidecar under data/images/
    const imgDir = path.join(h.cfg.dataDir, "images");
    expect(fs.readFileSync(path.join(imgDir, `${result.image_id}.png`))).toEqual(png);
    const sidecar = JSON.parse(
      fs.readFileSync(path.join(imgDir, `${result.image_id}.json`), "utf-8"),
    ) as Record<string, unknown>;
    expect(sidecar).toMatchObject({
      id: result.image_id,
      prompt: "a red fox",
      seed: result.seed,
      width: 1024,
      height: 1024,
      created_at: result.created_at,
    });
    expect(typeof sidecar.seconds).toBe("number");

    // ComfyUI's own copy under <comfyDir>/output/sonia is gone
    expect(
      fs.existsSync(
        path.join(h.cfg.comfyDirResolved, "output", "sonia", `${result.image_id}_00001_.png`),
      ),
    ).toBe(false);

    // spawned without a shell, argv exactly as gpu-run wants it
    expect(h.fp.spawns).toHaveLength(1);
    const s = h.fp.spawns[0]!;
    expect(s.cmd).toBe("gpu-run");
    expect(s.args).toEqual([
      "-w",
      "1",
      path.join(h.cfg.comfyDirResolved, ".venv", "bin", "python"),
      "main.py",
      "--listen",
      "127.0.0.1",
      "--port",
      "8188",
    ]);
    expect(s.cwd).toBe(h.cfg.comfyDirResolved);
    // …and the whole group was killed via the negative pid
    expect(h.fp.timeline).toContain(`kill:-${s.pid}:SIGTERM`);
    expect(h.fp.children[0]!.dead).toBe(true);
    // the pid file is gone
    expect(fs.existsSync(pidFilePath(h.cfg.dataDir))).toBe(false);
    // the GPU-busy flag flipped on then off, and the chat model was re-warmed once
    expect(h.busy).toEqual([true, false]);
    expect(h.rewarms()).toBe(1);
    // the start and end log lines
    expect(
      h.logs.some(
        (l) =>
          l.includes(`🖼 image ${result.image_id} queued:`) &&
          l.includes("«a red fox»") &&
          l.includes("1024x1024"),
      ),
    ).toBe(true);
    expect(h.logs.some((l) => l.includes(`🖼 image ${result.image_id} done in`))).toBe(true);
  });

  test("all three sizes render and verify", async () => {
    for (const [size, w, hgt] of [
      ["1024x1024", 1024, 1024],
      ["1024x1536", 1024, 1536],
      ["1536x1024", 1536, 1024],
    ] as const) {
      const h = makeService({ procOpts: { autoLock: true }, comfy: { png: pngBytes(w, hgt) } });
      h.svc.request({ id: `r-${size}`, prompt: "p", size });
      await h.svc.idle();
      const result = h.events.find((e) => e.type === "image_result");
      expect(result, size).toMatchObject({ width: w, height: hgt });
      expect(statuses(h.events, `r-${size}`).at(-1)).toMatchObject({ status: "done" });
    }
  });

  test("a [gpu-run] GPU busy line re-emits queued with the holder from gpuLockHolder", async () => {
    const lockDir = path.join(tmp(), "lock");
    fs.mkdirSync(lockDir, { recursive: true });
    fs.writeFileSync(
      path.join(lockDir, "gpu.owner"),
      "pid=9 user=chou mode=exclusive since=x cmd=python train.py --epochs 3\n",
    );
    const h = makeService({
      cfgMut: (cfg) => {
        cfg.gpuLockDir = lockDir;
      },
      procOpts: {
        onSpawn: (c) => {
          c.emitStderr(`${GPU_BUSY_LINE} — waiting`);
          c.lock();
        },
      },
    });
    h.svc.request({ id: "r1", prompt: "p" });
    await h.svc.idle();
    const st = statuses(h.events, "r1");
    expect(st.map((s) => s.status)).toEqual(["queued", "queued", "generating", "done"]);
    expect(st[1]!.reason).toBe("waiting for the GPU: python train.py --epochs 3");
  });
});

// ── the queue ───────────────────────────────────────────────────────────────

describe("ImageService: the queue", () => {
  test("serial execution, positions, and queue_full at the 4th pending job", async () => {
    const h = makeService(); // no autoLock: each job holds at the lock wait
    for (const id of ["r1", "r2", "r3", "r4", "r5"]) {
      h.svc.request({ id, prompt: `p-${id}` });
    }
    // r1 is running (spawned), r2–r4 pending with positions, r5 refused
    expect(h.fp.spawns).toHaveLength(1);
    expect(statuses(h.events, "r1")[0]).toMatchObject({ status: "queued", position: 1 });
    expect(statuses(h.events, "r2")[0]).toMatchObject({ status: "queued", position: 1 });
    expect(statuses(h.events, "r3")[0]).toMatchObject({ status: "queued", position: 2 });
    expect(statuses(h.events, "r4")[0]).toMatchObject({ status: "queued", position: 3 });
    expect(statuses(h.events, "r5")).toEqual([
      expect.objectContaining({
        status: "error",
        code: "queue_full",
        reason: t("en", "img.queueFull"),
      }),
    ]);

    // drive the four accepted jobs to completion, one lock at a time
    for (let i = 0; i < 4; i++) {
      await waitFor(() => h.fp.children.length > i);
      h.fp.children[i]!.lock();
      await waitFor(() => h.fp.children[i]!.dead);
    }
    await h.svc.idle();

    // strictly serial: every spawn after the first follows the previous group's kill
    const tl = h.fp.timeline;
    for (let i = 1; i < 4; i++) {
      expect(tl.indexOf(`kill:-${4000 + i - 1}:SIGTERM`)).toBeLessThan(
        tl.indexOf(`spawn:${4000 + i}`),
      );
    }
    expect(tl.filter((l) => l.startsWith("spawn:"))).toHaveLength(4); // r5 never spawned

    // exactly one terminal status per accepted request id
    for (const id of ["r1", "r2", "r3", "r4"]) {
      const terminal = statuses(h.events, id).filter(
        (s) => s.status === "done" || s.status === "error",
      );
      expect(terminal, id).toHaveLength(1);
      expect(terminal[0]!.status, id).toBe("done");
    }
  });
});

// ── the call-active refusal (Business Rule 2) ───────────────────────────────

describe("ImageService: call-active refusal", () => {
  test("a request during a call: call_active, no spawn, the LLM untouched", async () => {
    const h = makeService({ callActive: () => true });
    h.svc.request({ id: "r1", prompt: "p" });
    await h.svc.idle();
    expect(statuses(h.events, "r1")).toEqual([
      expect.objectContaining({
        status: "error",
        code: "call_active",
        reason: t("en", "img.callActive"),
      }),
    ]);
    expect(h.fp.spawns).toEqual([]);
    expect(h.busy).toEqual([]);
    expect(h.rewarms()).toBe(0);
  });

  test("a call starting while a job waits in the queue fails it at dequeue", async () => {
    let callActive = false;
    let releaseSubmit!: () => void;
    const gate = new Promise<void>((r) => {
      releaseSubmit = r;
    });
    const h = makeService({ callActive: () => callActive, comfy: { submitGate: gate } });
    h.svc.request({ id: "r1", prompt: "p1" });
    h.svc.request({ id: "r2", prompt: "p2" });
    await waitFor(() => h.fp.children.length === 1);
    h.fp.children[0]!.lock();
    await waitFor(() => h.comfy.calls.some((c) => c.path === "prompt")); // r1 mid-render
    callActive = true; // the call starts while r2 waits
    releaseSubmit();
    await h.svc.idle();

    expect(statuses(h.events, "r1").at(-1)).toMatchObject({ status: "done" });
    expect(statuses(h.events, "r2")).toEqual([
      expect.objectContaining({ status: "queued", position: 1 }),
      expect.objectContaining({ status: "error", code: "call_active" }),
    ]);
    expect(h.fp.spawns).toHaveLength(1); // r2 never spawned
  });
});

// ── validation, disabled, list/get ──────────────────────────────────────────

describe("ImageService: validation, disabled, list/get", () => {
  test("invalid requests: with a usable id → invalid_request, without → log only", async () => {
    const h = makeService();
    h.svc.request(null);
    h.svc.request({ id: "bad id!", prompt: "p" });
    h.svc.request({ id: "ok1", prompt: "   " });
    h.svc.request({ id: "ok2", prompt: "p", size: "512x512" });
    await h.svc.idle();
    expect(statuses(h.events, "ok1")).toEqual([
      expect.objectContaining({ status: "error", code: "invalid_request" }),
    ]);
    expect(statuses(h.events, "ok2")).toEqual([
      expect.objectContaining({ status: "error", code: "invalid_request" }),
    ]);
    expect(h.events.filter((e) => e.type === "image_status")).toHaveLength(2); // only the usable ids
    expect(h.logs.filter((l) => l.includes("image request rejected"))).toHaveLength(4); // all four
    expect(h.fp.spawns).toEqual([]);
  });

  test("disabled: every request refused, list/get keep working", async () => {
    const h = makeService({ available: false });
    h.svc.request({ id: "r1", prompt: "p" });
    await h.svc.idle();
    expect(statuses(h.events, "r1")).toEqual([
      expect.objectContaining({
        status: "error",
        code: "disabled",
        reason: t("en", "img.disabled"),
      }),
    ]);
    expect(h.fp.spawns).toEqual([]);

    const m = {
      id: "img-20261208-090503-aaaaaa",
      prompt: "stored",
      seed: 7,
      width: 1024,
      height: 1024,
      seconds: 1.5,
      created_at: "2026-12-08T09:05:03.000Z",
    };
    saveImage(path.join(h.cfg.dataDir, "images"), m, pngBytes(1024, 1024));
    h.svc.list(10);
    expect(h.events.at(-1)).toEqual({
      type: "image_list",
      images: [
        {
          image_id: m.id,
          prompt: "stored",
          seed: 7,
          width: 1024,
          height: 1024,
          seconds: 1.5,
          created_at: m.created_at,
        },
      ],
    });
    h.svc.get(m.id);
    const got = h.events.at(-1)!;
    if (got.type !== "image_result") throw new Error("expected image_result");
    expect(got.id).toBe(m.id); // image_get echoes the image_id as the correlation id
    expect(got.image_id).toBe(m.id);
    expect(pngSize(new Uint8Array(Buffer.from(got.data, "base64")))).toEqual({
      width: 1024,
      height: 1024,
    });
  });

  test("image_get: unknown and traversal ids are not_found, id echoed", async () => {
    const h = makeService();
    h.svc.get("img-20261208-090599-ffffff");
    expect(h.events.at(-1)).toMatchObject({
      type: "image_status",
      id: "img-20261208-090599-ffffff",
      status: "error",
      code: "not_found",
      reason: t("en", "img.notFound"),
    });
    h.svc.get("../etc/passwd");
    expect(h.events.at(-1)).toMatchObject({
      type: "image_status",
      id: "../etc/passwd",
      status: "error",
      code: "not_found",
    });
  });

  test("clampLimit: default 50, clamped to 1–200, junk to the default", () => {
    expect(clampLimit(undefined)).toBe(50);
    expect(clampLimit(null)).toBe(50);
    expect(clampLimit("junk")).toBe(50);
    expect(clampLimit(Number.NaN)).toBe(50);
    expect(clampLimit(0)).toBe(1);
    expect(clampLimit(-5)).toBe(1);
    expect(clampLimit(3.9)).toBe(3);
    expect(clampLimit(500)).toBe(200);
  });
});

// ── cleanup on every failure path (Business Rule 4.9) ───────────────────────

describe("ImageService: cleanup on failure", () => {
  /** The invariants every failed job must leave behind. */
  function expectCleanedUp(h: ReturnType<typeof makeService>, opts: { heldGpu: boolean }) {
    expect(fs.existsSync(pidFilePath(h.cfg.dataDir))).toBe(false); // pid file gone
    for (const c of h.fp.children) expect(c.dead).toBe(true); // the whole group is dead
    if (opts.heldGpu) {
      expect(h.busy).toEqual([true, false]); // imageGpuBusy reset
      expect(h.rewarms()).toBe(1); // the chat model warms again
    } else {
      expect(h.busy).toEqual([]); // never held the GPU → nothing to reset or re-warm
      expect(h.rewarms()).toBe(0);
    }
  }

  test("a submit HTTP error is comfy_failed (body in the log), group stopped", async () => {
    const h = makeService({
      procOpts: { autoLock: true },
      comfy: { submitStatus: 400, submitErrorBody: '{"error":"graph validation failed"}' },
    });
    h.svc.request({ id: "r1", prompt: "p" });
    await h.svc.idle();
    expect(statuses(h.events, "r1").at(-1)).toMatchObject({
      status: "error",
      code: "comfy_failed",
      reason: t("en", "img.comfyFailed"),
    });
    expect(h.events.some((e) => e.type === "image_result")).toBe(false);
    expect(h.logs.some((l) => l.includes("graph validation failed"))).toBe(true);
    expect(h.fp.timeline).toContain("kill:-4000:SIGTERM");
    expectCleanedUp(h, { heldGpu: true });
  });

  test("a history execution_error is comfy_failed with the exception in the log", async () => {
    const h = makeService({
      procOpts: { autoLock: true },
      comfy: {
        history: {
          status: {
            status_str: "error",
            messages: [
              [
                "execution_error",
                { exception_message: "CUDA out of memory", node_type: "KSampler" },
              ],
            ],
          },
          outputs: {},
        },
      },
    });
    h.svc.request({ id: "r1", prompt: "p" });
    await h.svc.idle();
    expect(statuses(h.events, "r1").at(-1)).toMatchObject({
      status: "error",
      code: "comfy_failed",
    });
    expect(h.logs.some((l) => l.includes("KSampler: CUDA out of memory"))).toBe(true);
    expectCleanedUp(h, { heldGpu: true });
  });

  test("a PNG of the wrong size is comfy_failed", async () => {
    const h = makeService({ procOpts: { autoLock: true }, comfy: { png: pngBytes(512, 512) } });
    h.svc.request({ id: "r1", prompt: "p" });
    await h.svc.idle();
    expect(statuses(h.events, "r1").at(-1)).toMatchObject({
      status: "error",
      code: "comfy_failed",
    });
    expect(h.logs.some((l) => l.includes("rendered 512x512, requested 1024x1024"))).toBe(true);
    expectCleanedUp(h, { heldGpu: true });
  });

  test("bytes that are not a PNG are comfy_failed", async () => {
    const h = makeService({
      procOpts: { autoLock: true },
      comfy: { png: new TextEncoder().encode("<html>not a png</html>") },
    });
    h.svc.request({ id: "r1", prompt: "p" });
    await h.svc.idle();
    expect(statuses(h.events, "r1").at(-1)).toMatchObject({
      status: "error",
      code: "comfy_failed",
    });
    expect(h.logs.some((l) => l.includes("is not a PNG"))).toBe(true);
    expectCleanedUp(h, { heldGpu: true });
  });

  test("a render past IMAGE_RENDER_TIMEOUT_S is render_timeout", async () => {
    const h = makeService({
      procOpts: { autoLock: true },
      comfy: { submitGate: new Promise(() => {}) }, // never answers
      cfgMut: (cfg) => {
        cfg.imageRenderTimeoutS = 0.2;
      },
    });
    h.svc.request({ id: "r1", prompt: "p" });
    await h.svc.idle();
    expect(statuses(h.events, "r1").at(-1)).toMatchObject({
      status: "error",
      code: "render_timeout",
      reason: t("en", "img.renderTimeout"),
    });
    expect(h.fp.timeline).toContain("kill:-4000:SIGTERM");
    expectCleanedUp(h, { heldGpu: true });
  });

  test("gpu-run exit 75 is lock_timeout — the GPU was never held", async () => {
    const h = makeService({ procOpts: { onSpawn: (c) => c.exit(75) } });
    h.svc.request({ id: "r1", prompt: "p" });
    await h.svc.idle();
    expect(statuses(h.events, "r1").at(-1)).toMatchObject({
      status: "error",
      code: "lock_timeout",
      reason: t("en", "img.lockTimeout"),
    });
    expectCleanedUp(h, { heldGpu: false });
  });

  test("a hung gpu-run hits the JS-side cap: lock_timeout", async () => {
    const h = makeService({ deps: { lockWaitCapS: 0.1 } }); // no lock line, no exit
    h.svc.request({ id: "r1", prompt: "p" });
    await h.svc.idle();
    expect(statuses(h.events, "r1").at(-1)).toMatchObject({
      status: "error",
      code: "lock_timeout",
    });
    expectCleanedUp(h, { heldGpu: false });
  });

  test("the process dying before the lock is comfy_failed with its stderr tail", async () => {
    const h = makeService({
      procOpts: {
        onSpawn: (c) => {
          c.emitStderr("Traceback: ModuleNotFoundError: no module named 'torch'");
          c.exit(1);
        },
      },
    });
    h.svc.request({ id: "r1", prompt: "p" });
    await h.svc.idle();
    expect(statuses(h.events, "r1").at(-1)).toMatchObject({
      status: "error",
      code: "comfy_failed",
    });
    expect(h.logs.some((l) => l.includes("ModuleNotFoundError"))).toBe(true);
    expectCleanedUp(h, { heldGpu: false });
  });

  test("the process dying mid-render is comfy_failed, group reaped", async () => {
    let releaseGate!: () => void;
    const gate = new Promise<void>((r) => {
      releaseGate = r;
    });
    const h = makeService({ comfy: { submitGate: gate } });
    h.svc.request({ id: "r1", prompt: "p" });
    await waitFor(() => h.fp.children.length === 1);
    h.fp.children[0]!.lock();
    await waitFor(() => h.comfy.calls.some((c) => c.path === "prompt"));
    h.fp.children[0]!.exit(null); // ComfyUI dies mid-render
    releaseGate();
    await h.svc.idle();
    expect(statuses(h.events, "r1").at(-1)).toMatchObject({
      status: "error",
      code: "comfy_failed",
    });
    expect(h.logs.some((l) => l.includes("exited mid-render"))).toBe(true);
    expectCleanedUp(h, { heldGpu: true });
  });

  test("a lock that outlives the stop is logged loudly (the files are never touched)", async () => {
    const lockDir = path.join(tmp(), "lock");
    fs.mkdirSync(lockDir, { recursive: true });
    // gpu-run's trap did not remove gpu.owner — and it names *our* ComfyUI command
    fs.writeFileSync(
      path.join(lockDir, "gpu.owner"),
      "pid=9 user=chou mode=exclusive since=x cmd=.venv/bin/python main.py --listen 127.0.0.1 --port 8188\n",
    );
    const h = makeService({
      procOpts: { autoLock: true },
      cfgMut: (cfg) => {
        cfg.gpuLockDir = lockDir;
      },
    });
    h.svc.request({ id: "r1", prompt: "p" });
    await h.svc.idle();
    expect(statuses(h.events, "r1").at(-1)).toMatchObject({ status: "done" });
    expect(h.logs.some((l) => l.includes("⚠ GPU lock still held after ComfyUI stop:"))).toBe(true);
    // the lock file itself is untouched — Sonia never deletes lock files
    expect(fs.existsSync(path.join(lockDir, "gpu.owner"))).toBe(true);
  });
});

// ── availability (Business Rule 8) ──────────────────────────────────────────

describe("imageGenAvailability", () => {
  test("the master switch wins", () => {
    const cfg = new Config();
    cfg.imageGenEnabled = false;
    expect(imageGenAvailability(cfg)).toEqual({
      available: false,
      reason: "IMAGE_GEN_ENABLED=0",
    });
  });

  test("a missing gpu-run is named (a dev Mac has none)", () => {
    const cfg = new Config();
    cfg.gpuRunCmd = "definitely-not-a-real-command-xyz";
    const r = imageGenAvailability(cfg);
    expect(r.available).toBe(false);
    expect(r.reason).toContain("definitely-not-a-real-command-xyz");
  });

  test("gpu-run + main.py + .venv/bin/python → available", () => {
    const binDir = tmp();
    fs.writeFileSync(path.join(binDir, "gpu-run"), "#!/bin/sh\n", { mode: 0o755 });
    const comfyDir = tmp();
    fs.writeFileSync(path.join(comfyDir, "main.py"), "");
    fs.mkdirSync(path.join(comfyDir, ".venv", "bin"), { recursive: true });
    fs.writeFileSync(path.join(comfyDir, ".venv", "bin", "python"), "");
    const cfg = new Config();
    cfg.gpuRunCmd = "gpu-run";
    cfg.comfyDir = comfyDir;
    const oldPath = process.env.PATH;
    process.env.PATH = `${binDir}:${oldPath ?? ""}`;
    try {
      expect(imageGenAvailability(cfg)).toEqual({ available: true, reason: "" });
      fs.unlinkSync(path.join(comfyDir, "main.py"));
      expect(imageGenAvailability(cfg).reason).toContain("no main.py");
    } finally {
      if (oldPath === undefined) delete process.env.PATH;
      else process.env.PATH = oldPath;
    }
  });

  test("comfyDirResolved: empty → ~/ai/comfyui, ~ expanded, absolute kept", () => {
    const cfg = new Config();
    expect(cfg.comfyDirResolved).toBe(path.join(os.homedir(), "ai", "comfyui"));
    cfg.comfyDir = "~/ai/comfyui";
    expect(cfg.comfyDirResolved).toBe(path.join(os.homedir(), "ai", "comfyui"));
    cfg.comfyDir = "/opt/comfyui";
    expect(cfg.comfyDirResolved).toBe("/opt/comfyui");
  });
});

// ── Business Rule 6: chat turns while the image job holds the GPU ───────────

describe("Assistant.startResponse while imageGpuBusy", () => {
  test("the turn is refused before the history, with evt.imageBusy", () => {
    const cfg = new Config();
    cfg.locale = "en";
    cfg.dataDir = tmp();
    cfg.decisionMode = "off";
    const a = new Assistant(cfg, null, "null");
    const logs: string[] = [];
    a.log = (m) => logs.push(m);
    const events: ServerEvent[] = [];
    a.emit = (ev) => events.push(ev);
    a.imageGpuBusy = true;
    const started = a.startResponse("hello there", Date.now());
    expect(started).toBe(false);
    expect(a.resp).toBeNull(); // the LLM was never called
    expect(a.history).toEqual([]); // nothing entered the history
    expect(events).toEqual([{ type: "event", text: t("en", "evt.imageBusy") }]);
    expect(logs).toContain("🖼 turn refused: image generation holds the GPU");
    expect(a.state).toBe("listening"); // refreshState() restored the idle state
  });
});

describe("Harness.decide while imageGpuBusy", () => {
  /** An utterance paused mid-sentence: words pending, so the judge *would* be asked. */
  function fakeUtt(over: Partial<Utterance> = {}): Utterance {
    return {
      gen: 1,
      asr: {
        text: "",
        tOpen: 0,
        failed: false,
        open: async () => {},
        send: () => {},
        finish: async () => "",
        abort: () => {},
      },
      tStart: 0,
      lastSpeech: 1,
      audio: [],
      speechMs: 0,
      pauseChecked: false,
      turnProb: null,
      decision: null,
      decisionText: "",
      listenUntil: 0,
      barge: false,
      partial: "dimmi una cosa",
      ...over,
    };
  }

  function makeHarness(busy: boolean) {
    const cfg = new Config();
    cfg.locale = "en";
    cfg.dataDir = tmp();
    cfg.decisionMode = "auto";
    const h = new Harness(cfg, null, "null"); // no start(): no sockets, no loops
    h.log = () => {};
    let judgeCalls = 0;
    (h as unknown as { llm: unknown }).llm = {
      decide: async () => {
        judgeCalls += 1;
        return "listen";
      },
    };
    h.imageGpuBusy = busy;
    const decide = (
      h as unknown as {
        decide: (u: Utterance, atSpeech: number, signal: AbortSignal) => Promise<void>;
      }
    ).decide.bind(h);
    return { h, decide, judgeCalls: () => judgeCalls };
  }

  test("the turn-end judge never reaches the LLM: no call, verdict «speak»", async () => {
    const { h, decide, judgeCalls } = makeHarness(true);
    const u = fakeUtt();
    h.utt = u;
    await decide(u, u.lastSpeech, new AbortController().signal);
    expect(judgeCalls()).toBe(0); // asking it would reload the LLM next to ComfyUI (BR6)
    expect(u.decision).toBe("speak"); // endTurn → startResponse refuses with evt.imageBusy
    expect(u.listenUntil).toBe(0);
  });

  test("not busy: the judge is asked (the busy flag is what gates it)", async () => {
    const { h, decide, judgeCalls } = makeHarness(false);
    const u = fakeUtt();
    h.utt = u;
    await decide(u, u.lastSpeech, new AbortController().signal);
    expect(judgeCalls()).toBe(1);
    expect(u.decision).toBe("listen");
    expect(u.listenUntil).toBeGreaterThan(0);
  });
});

// ── the WebApp wiring ───────────────────────────────────────────────────────

describe("WebApp image wiring", () => {
  function makeApp(imageDeps: Partial<ImageServiceDeps> = {}) {
    const cfg = new Config();
    cfg.locale = "en";
    cfg.dataDir = tmp();
    cfg.comfyDir = tmp();
    cfg.gpuLockDir = path.join(tmp(), "lock");
    cfg.imageLockWaitS = 1;
    const app = new WebApp(cfg, "127.0.0.1", 0, { available: true, ...imageDeps });
    app.assistant.log = () => {};
    const sent: ServerEvent[] = [];
    (app as unknown as { sendJson: (ev: ServerEvent) => void }).sendJson = (ev) => sent.push(ev);
    return { app, cfg, sent };
  }

  type Command = import("../../src/events").ClientCommand;
  const onCommand = (app: WebApp, c: Command) =>
    (app as unknown as { onCommand: (c: Command) => void }).onCommand(c);

  test("callActive: a recent mic frame, or a non-idle assistant state", () => {
    const { app } = makeApp();
    expect(app.callActive()).toBe(false);
    app.noteMicFrame(); // a binary frame just arrived → a call is streaming
    expect(app.callActive()).toBe(true);

    const { app: app2 } = makeApp();
    app2.assistant.setState("thinking");
    expect(app2.callActive()).toBe(true);
    app2.assistant.setState("paused");
    expect(app2.callActive()).toBe(true);
    app2.assistant.setState("listening");
    expect(app2.callActive()).toBe(false);
  });

  test("image_request while frames flow: call_active, nothing spawned", async () => {
    const fp = fakeProc();
    const comfy = fakeComfy();
    const { app, sent } = makeApp({
      proc: fp.proc,
      client: new ComfyClient("http://x", comfy.fetchImpl),
    });
    app.noteMicFrame();
    onCommand(app, { type: "image_request", id: "r1", prompt: "a cat" });
    await app.images.idle();
    expect(sent).toEqual([
      expect.objectContaining({
        type: "image_status",
        id: "r1",
        status: "error",
        code: "call_active",
      }),
    ]);
    expect(fp.spawns).toEqual([]);
  });

  test("the full flow through onCommand, with imageGpuBusy mirrored on the assistant", async () => {
    let releaseSubmit!: () => void;
    const gate = new Promise<void>((r) => {
      releaseSubmit = r;
    });
    const fp = fakeProc({ autoLock: true });
    const comfy = fakeComfy({ submitGate: gate });
    const { app, sent } = makeApp({
      proc: fp.proc,
      client: new ComfyClient("http://x", comfy.fetchImpl),
    });
    onCommand(app, { type: "image_request", id: "r1", prompt: "a cat" });
    await waitFor(() => comfy.calls.some((c) => c.path === "prompt"));
    expect(app.assistant.imageGpuBusy).toBe(true); // chat turns refuse from here
    releaseSubmit();
    await app.images.idle();
    expect(app.assistant.imageGpuBusy).toBe(false);
    expect(sent.map((e) => e.type)).toEqual([
      "image_status",
      "image_status",
      "image_result",
      "image_status",
    ]);
    expect(sent[0]).toMatchObject({ status: "queued" });
    expect(sent[1]).toMatchObject({ status: "generating" });
    expect(sent[2]).toMatchObject({ type: "image_result", id: "r1", mime: "image/png" });
    expect(sent[3]).toMatchObject({ status: "done" });
  });

  test("image_list and image_get route to the store", async () => {
    const { app, sent } = makeApp();
    onCommand(app, { type: "image_list", limit: 5 });
    expect(sent.at(-1)).toEqual({ type: "image_list", images: [] });
    onCommand(app, { type: "image_get", image_id: "nope" });
    expect(sent.at(-1)).toMatchObject({
      type: "image_status",
      id: "nope",
      status: "error",
      code: "not_found",
    });
  });
});
