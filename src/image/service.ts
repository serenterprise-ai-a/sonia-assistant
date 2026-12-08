/**
 * `ImageService` — the queue and the render lifecycle of local text-to-image (CHO-1527).
 *
 * One job at a time (a single serial worker), at most `IMAGE_QUEUE_MAX` jobs pending:
 * the GPU cannot hold the 21 GB chat model and the ~17 GB image pipeline at once, so a
 * render runs under `gpu-run` (the shared GPU lock), which unloads every Ollama model
 * once it holds the lock — that *is* the "unload the LLM" step, and it is why nothing
 * here calls `unloadModel` before the lock: that would empty the GPU while another job
 * still owns it.
 *
 * Every job ends — success, ComfyUI error, lock timeout, render timeout — in the same
 * `finally`: the whole gpu-run/ComfyUI process group is killed, the pid file deleted,
 * `imageGpuBusy` dropped and the chat model re-warmed, so voice mode answers again
 * without a silent cold load. Everything runs on the box; no cloud service is called.
 *
 * All side effects are injected (`ImageServiceDeps`): tests drive the full lifecycle
 * with a fake ComfyUI `fetch`, a fake process layer and a temp store — no GPU needed.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Config } from "../config";
import type { ImageErrorCode, ImageMeta, ServerEvent } from "../events";
import { gpuLockHolder } from "../gpu-lock";
import { abortableSleep } from "../harness/queues";
import { t } from "../i18n";
import { sleep, which } from "../util";
import {
  type ComfyClient,
  type ComfyHistoryEntry,
  executionErrorOf,
  firstImageOf,
} from "./comfy-client";
import {
  type ChildHandle,
  GPU_BUSY_LINE,
  GPU_LOCK_LINE,
  LOCK_TIMEOUT_EXIT,
  type ProcLayer,
  realProc,
  removePidFile,
  setActiveComfyPgid,
  stopComfyGroup,
  sweepOrphanComfy,
  writePidFile,
} from "./comfy-process";
import { type ImageRequest, newImageId, parseImageRequest } from "./protocol";
import { getImage, listImages, type SidecarMeta, saveImage } from "./store";
import { buildWorkflow, pngSize } from "./workflow";

/** Pending jobs (the running one not counted): a 4th `image_request` gets `queue_full`. */
export const IMAGE_QUEUE_MAX = 3;

/** A render that failed with a wire code: `code` goes into the `image_status`, the
 *  message (English, with the stderr/HTTP detail) into the log only. */
export class ImageFail extends Error {
  override name = "ImageFail";
  constructor(
    readonly code: ImageErrorCode,
    message?: string,
  ) {
    super(message ?? code);
  }
}

/** The user-visible `reason` of each error code (the log keeps the English detail). */
const CODE_KEY: Record<ImageErrorCode, Parameters<typeof t>[1]> = {
  invalid_request: "img.invalid",
  disabled: "img.disabled",
  call_active: "img.callActive",
  queue_full: "img.queueFull",
  lock_timeout: "img.lockTimeout",
  render_timeout: "img.renderTimeout",
  comfy_failed: "img.comfyFailed",
  not_found: "img.notFound",
};

// ── availability (Business Rule 8) ──────────────────────────────────────────

export type ImageAvailability = { available: boolean; reason: string };

/**
 * Whether this machine can render at all: the master switch, `gpu-run` in PATH, and a
 * ComfyUI checkout with its venv python. Computed once at startup; the reason of a
 * "no" is logged once (a dev Mac has no gpu-run and needs none).
 */
export function imageGenAvailability(cfg: Config): ImageAvailability {
  if (!cfg.imageGenEnabled) return { available: false, reason: "IMAGE_GEN_ENABLED=0" };
  if (which(cfg.gpuRunCmd) === null) {
    return { available: false, reason: `${cfg.gpuRunCmd} not found in PATH (GPU_RUN_CMD)` };
  }
  const dir = cfg.comfyDirResolved;
  if (!fs.existsSync(path.join(dir, "main.py"))) {
    return { available: false, reason: `no main.py in ${dir} (COMFY_DIR)` };
  }
  if (!fs.existsSync(path.join(dir, ".venv", "bin", "python"))) {
    return { available: false, reason: `no .venv/bin/python in ${dir} (COMFY_DIR)` };
  }
  return { available: true, reason: "" };
}

// ── injected dependencies ───────────────────────────────────────────────────

export type ImageStoreApi = {
  save(meta: SidecarMeta, png: Uint8Array): void;
  list(limit: number): ImageMeta[];
  get(imageId: string): { meta: ImageMeta; png: Uint8Array } | null;
};

/** The real store, bound to `<DATA_DIR>/images`. */
export function diskStore(dir: string): ImageStoreApi {
  return {
    save: (meta, png) => saveImage(dir, meta, png),
    list: (limit) => listImages(dir, limit),
    get: (imageId) => getImage(dir, imageId),
  };
}

export type ImageServiceDeps = {
  cfg: Config;
  /** The ComfyUI HTTP client (its own `fetch` is injectable). */
  client: ComfyClient;
  /** Process layer (spawn/kill); defaults to the real one. */
  proc?: ProcLayer;
  /** Image store; defaults to `<DATA_DIR>/images` on disk. */
  store?: ImageStoreApi;
  /** Business Rule 2: a call is active (mic frames flowing, or the assistant busy). */
  isCallActive: () => boolean;
  emit: (ev: ServerEvent) => void;
  log: (msg: string) => void;
  /** Mirrors the GPU-busy flag onto the assistant (`imageGpuBusy`, Business Rule 6). */
  onGpuBusy: (busy: boolean) => void;
  /** Re-warm the chat model after a render (gpu-run unloaded it). Fire-and-forget. */
  rewarm: () => void | Promise<void>;
  /** Test hook: skip the PATH/filesystem probe and force the availability. */
  available?: boolean;
  /** Test hook: the hard JS-side cap on the lock wait (default `imageLockWaitS + 30`). */
  lockWaitCapS?: number;
};

type Job = { req: ImageRequest; imageId: string; seed: number };

/** `image_list`'s limit: default 50, clamped to 1–200, junk → the default. */
export function clampLimit(raw: unknown): number {
  const n = typeof raw === "number" && Number.isFinite(raw) ? Math.trunc(raw) : 50;
  return Math.min(200, Math.max(1, n));
}

export class ImageService {
  /** `hello.image_gen`: computed once at construction (Business Rule 8). */
  readonly available: boolean;
  private readonly proc: ProcLayer;
  private readonly store: ImageStoreApi;
  private readonly queue: Job[] = [];
  private running = false;
  /** The group currently alive (for `close()`); also mirrored into the module-level
   *  signal-handler net (`setActiveComfyPgid`). */
  private current: ChildHandle | null = null;
  private readonly idleWaiters: (() => void)[] = [];

  constructor(private readonly deps: ImageServiceDeps) {
    this.proc = deps.proc ?? realProc;
    this.store = deps.store ?? diskStore(path.join(deps.cfg.dataDir, "images"));
    if (deps.available !== undefined) {
      this.available = deps.available;
    } else {
      const a = imageGenAvailability(deps.cfg);
      this.available = a.available;
      if (a.available) this.deps.log(`🖼 image generation ready: ${deps.cfg.comfyDirResolved}`);
      else this.deps.log(`🖼 image generation unavailable: ${a.reason}`);
    }
    // Business Rule 5: a previous Sonia life may have left a ComfyUI holding the lock
    void sweepOrphanComfy(deps.cfg.dataDir, { kill: this.proc.kill, log: deps.log }).catch((e) =>
      this.deps.log(`⚠ orphan ComfyUI sweep failed: ${e instanceof Error ? e.message : e}`),
    );
  }

  // ── inbound commands ──────────────────────────────────────────────────────

  /** `image_request`: validate → refuse (disabled / call_active / queue_full) → enqueue. */
  request(raw: unknown): void {
    const parsed = parseImageRequest(raw);
    if (!parsed.ok) {
      // with a usable id the refusal is answerable; without one only the log knows
      this.deps.log(
        `🖼 image request rejected: ${parsed.reason}${parsed.id !== null ? ` (id ${parsed.id})` : ""}`,
      );
      if (parsed.id !== null) this.fail(parsed.id, "invalid_request");
      return;
    }
    const req = parsed.req;
    if (!this.available) {
      this.fail(req.id, "disabled");
      return;
    }
    // Business Rule 2: never unload the LLM mid-call — refused before anything happens
    if (this.deps.isCallActive()) {
      this.fail(req.id, "call_active");
      return;
    }
    if (this.queue.length >= IMAGE_QUEUE_MAX) {
      this.fail(req.id, "queue_full");
      return;
    }
    const job: Job = { req, imageId: newImageId(), seed: crypto.randomInt(0, 2 ** 31) };
    this.queue.push(job);
    this.deps.log(
      `🖼 image ${job.imageId} queued: «${req.prompt.slice(0, 80)}» ${req.width}x${req.height}`,
    );
    // `queued` goes out immediately, even when the job starts right away
    this.emitStatus(req.id, "queued", { position: this.queue.length });
    this.pump();
  }

  /** `image_list`: metadata only, newest first. Works while generation is disabled. */
  list(limitRaw?: unknown): void {
    this.deps.emit({ type: "image_list", images: this.store.list(clampLimit(limitRaw)) });
  }

  /** `image_get`: one stored image as a full `image_result` (its id echoes `image_id`). */
  get(imageIdRaw: unknown): void {
    const imageId = String(imageIdRaw ?? "").slice(0, 128);
    const found = imageId ? this.store.get(imageId) : null;
    if (found === null) {
      this.fail(imageId, "not_found");
      return;
    }
    this.deps.emit({
      type: "image_result",
      id: imageId,
      ...found.meta,
      mime: "image/png",
      data: Buffer.from(found.png).toString("base64"),
    });
  }

  /** Resolves once nothing is queued or running (tests, `close()`). */
  idle(): Promise<void> {
    if (!this.running && this.queue.length === 0) return Promise.resolve();
    return new Promise((res) => this.idleWaiters.push(res));
  }

  /**
   * Server shutdown: queued jobs never start, the running render's group gets a
   * synchronous SIGTERM (its own `finally` then does the full cleanup), and we wait a
   * bounded time for it. The cli.ts signal handler additionally calls
   * `killActiveComfySync` before any of this — cleanup here is the orderly second leg.
   */
  async close(): Promise<void> {
    this.queue.length = 0;
    const child = this.current;
    if (child) {
      try {
        this.proc.kill(-child.pid, "SIGTERM");
      } catch {
        /* ESRCH: already gone */
      }
    }
    await Promise.race([this.idle(), sleep(15_000)]);
  }

  // ── the serial worker ─────────────────────────────────────────────────────

  private pump(): void {
    if (this.running) return;
    const job = this.queue.shift();
    if (!job) {
      for (const w of this.idleWaiters.splice(0)) w();
      return;
    }
    this.running = true;
    void this.run(job)
      // run() reports every failure itself; this is belt-and-braces so a bug in the
      // error path can neither kill the worker nor surface as an unhandled rejection
      .catch((e) => this.deps.log(`⚠ image ${job.imageId}: ${e instanceof Error ? e.message : e}`))
      .finally(() => {
        this.running = false;
        this.pump();
      });
  }

  /** The whole render lifecycle of one job — every step inside one try/finally. */
  private async run(job: Job): Promise<void> {
    const { cfg } = this.deps;
    const t0 = Date.now();
    let child: ChildHandle | null = null;
    let gpuBusy = false;
    try {
      // Business Rule 2, second check: a call may have started while the job waited in
      // the queue — fail it rather than unload the LLM mid-call
      if (this.deps.isCallActive()) throw new ImageFail("call_active");

      // 1. spawn under the lock, without a shell: the pid is gpu-run itself, and
      //    `detached` makes it the group leader (pgid === pid) — one kill(-pgid)
      //    reaches gpu-run and python alike
      const dir = cfg.comfyDirResolved;
      const spawned = this.proc.spawn(
        cfg.gpuRunCmd,
        [
          "-w",
          String(cfg.imageLockWaitS),
          path.join(dir, ".venv", "bin", "python"),
          "main.py",
          "--listen",
          "127.0.0.1",
          "--port",
          String(cfg.comfyPort),
        ],
        dir,
      );
      // a failed spawn (pid ≤ 0) must never reach the cleanup kill: -(-1) is pid 1
      if (spawned.pid <= 0) throw new ImageFail("comfy_failed", "spawn gave no pid");
      child = spawned;
      this.current = child;
      setActiveComfyPgid(child.pid);
      writePidFile(cfg.dataDir, child.pid);

      // 2. queued until the gpu-run lock line; `generating` from then on
      await this.waitForLock(child, job);

      // 3. the render owns the GPU now: chat turns are refused (Business Rule 6)
      gpuBusy = true;
      this.deps.onGpuBusy(true);

      // 4–7. ready → submit → poll → fetch → verify, under the render deadline
      const renderStart = Date.now();
      const png = await this.renderWithDeadline(child, job);
      const seconds = Math.round((Date.now() - renderStart) / 100) / 10;

      // 8. save (PNG first, sidecar after — a listed sidecar always has its PNG)
      const meta: SidecarMeta = {
        id: job.imageId,
        prompt: job.req.prompt,
        seed: job.seed,
        width: job.req.width,
        height: job.req.height,
        seconds,
        created_at: new Date().toISOString(),
      };
      this.store.save(meta, png);
      this.removeComfyCopy(job);

      this.deps.emit({
        type: "image_result",
        id: job.req.id,
        image_id: job.imageId,
        prompt: meta.prompt,
        seed: meta.seed,
        width: meta.width,
        height: meta.height,
        seconds: meta.seconds,
        created_at: meta.created_at,
        mime: "image/png",
        data: Buffer.from(png).toString("base64"),
      });
      this.emitStatus(job.req.id, "done");
      this.deps.log(`🖼 image ${job.imageId} done in ${seconds.toFixed(1)} s`);
    } catch (e) {
      const fail = e instanceof ImageFail ? e : new ImageFail("comfy_failed", String(e));
      this.fail(job.req.id, fail.code);
      this.deps.log(
        `🖼 image ${job.imageId} failed (${fail.code}) after ` +
          `${((Date.now() - t0) / 1000).toFixed(1)} s: ${fail.message}`,
      );
    } finally {
      // 9. cleanup on success, every error, and timeout alike: the whole group dies,
      //    the pid file goes, the GPU-busy flag drops, the chat model warms again
      if (child) {
        try {
          const how = await stopComfyGroup(child.pid, {
            exited: child.exited,
            kill: this.proc.kill,
          });
          if (how === "kill") {
            this.deps.log(
              `⚠ ComfyUI group ${child.pid} needed SIGKILL — gpu-run's exit trap did not ` +
                `run, so a stale gpu.owner file may linger (the flock itself is free)`,
            );
          }
        } catch (e) {
          this.deps.log(
            `⚠ stopping the ComfyUI group failed: ${e instanceof Error ? e.message : e}`,
          );
        }
        removePidFile(cfg.dataDir);
        // never touch lock files — but say it loudly when the lock outlived the kill
        const holder = gpuLockHolder(cfg.gpuLockDir);
        if (holder?.includes(`main.py --listen 127.0.0.1 --port ${cfg.comfyPort}`)) {
          this.deps.log(`⚠ GPU lock still held after ComfyUI stop: ${holder}`);
        }
        this.current = null;
        setActiveComfyPgid(null);
      }
      if (gpuBusy) {
        this.deps.onGpuBusy(false);
        // API leg only, fire-and-forget: without it the first voice turn after a render
        // pays the 21 GB cold load in silence
        void Promise.resolve()
          .then(() => this.deps.rewarm())
          .catch((e) =>
            this.deps.log(`⚠ chat model re-warm failed: ${e instanceof Error ? e.message : e}`),
          );
      }
    }
  }

  /**
   * Phase 1 — from the spawn to the gpu-run lock line on stderr. Until then the job is
   * `queued` (a `[gpu-run] GPU busy` line re-emits it with what the GPU is waiting for);
   * the lock line flips it to `generating`. gpu-run's exit 75 is `lock_timeout`, any
   * other exit before the line `comfy_failed`, and a hard JS-side cap
   * (`imageLockWaitS + 30` s) covers a hung gpu-run with the same `lock_timeout`.
   */
  private waitForLock(child: ChildHandle, job: Job): Promise<void> {
    const { cfg } = this.deps;
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const settle = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(cap);
        fn();
      };
      const capS = this.deps.lockWaitCapS ?? cfg.imageLockWaitS + 30;
      const cap = setTimeout(
        () => settle(() => reject(new ImageFail("lock_timeout", `no GPU lock within ${capS} s`))),
        capS * 1000,
      );
      child.onStderrLine((line) => {
        if (settled) return;
        if (line.includes(GPU_LOCK_LINE)) {
          settle(() => {
            this.emitStatus(job.req.id, "generating");
            resolve();
          });
        } else if (line.includes(GPU_BUSY_LINE)) {
          const holder = gpuLockHolder(cfg.gpuLockDir)?.replace(/^GPU busy:\s*/, "") || "?";
          this.emitStatus(job.req.id, "queued", {
            reason: t(cfg.locale, "img.waitingGpu", { holder }),
          });
        }
      });
      void child.exited.then((code) => {
        settle(() => {
          if (code === LOCK_TIMEOUT_EXIT) {
            reject(new ImageFail("lock_timeout", `gpu-run gave up waiting for the lock (exit 75)`));
          } else {
            reject(
              new ImageFail(
                "comfy_failed",
                `gpu-run exited (code ${code ?? "?"}) before ComfyUI was ready: ` +
                  child.stderrTail().slice(-300),
              ),
            );
          }
        });
      });
    });
  }

  /**
   * Phase 2 — steps 4–6 under one deadline: the abort kills every in-flight HTTP call,
   * and a dying ComfyUI aborts them too (its exit would otherwise surface as a plain
   * fetch error and mislabel the failure).
   */
  private async renderWithDeadline(child: ChildHandle, job: Job): Promise<Uint8Array> {
    const { cfg } = this.deps;
    const ctl = new AbortController();
    let ended: "timeout" | "died" | null = null;
    const timer = setTimeout(() => {
      ended = "timeout";
      ctl.abort();
    }, cfg.imageRenderTimeoutS * 1000);
    void child.exited.then(() => {
      if (ended === null) {
        ended = "died";
        ctl.abort();
      }
    });
    try {
      return await this.render(job, ctl.signal);
    } catch (e) {
      if (ended === "timeout") {
        throw new ImageFail(
          "render_timeout",
          `no PNG within ${cfg.imageRenderTimeoutS} s of the GPU lock`,
        );
      }
      if (ended === "died") {
        throw new ImageFail(
          "comfy_failed",
          `ComfyUI exited mid-render: ${child.stderrTail().slice(-300)}`,
        );
      }
      throw e;
    } finally {
      clearTimeout(timer);
    }
  }

  /** Steps 4–6 themselves: wait for ComfyUI, submit the graph, poll, fetch, verify. */
  private async render(job: Job, signal: AbortSignal): Promise<Uint8Array> {
    const { cfg } = this.deps;
    const client = this.deps.client;
    // 4. wait for ComfyUI to answer
    for (;;) {
      if (await client.up(signal)) break;
      await abortableSleep(1000, signal);
    }
    // 5. submit the graph
    const graph = buildWorkflow(
      {
        prompt: job.req.prompt,
        seed: job.seed,
        width: job.req.width,
        height: job.req.height,
        imageId: job.imageId,
      },
      cfg,
    );
    const promptId = await client.submit(graph, "sonia", signal);
    // 6. poll the history until the entry exists, then verify status and PNG
    let entry: ComfyHistoryEntry | null = null;
    for (;;) {
      entry = await client.history(promptId, signal);
      if (entry !== null) break;
      await abortableSleep(1500, signal);
    }
    if (entry.status?.status_str !== "success") {
      throw new ImageFail("comfy_failed", `render failed: ${executionErrorOf(entry)}`);
    }
    const ref = firstImageOf(entry);
    if (ref === null) {
      throw new ImageFail("comfy_failed", "the render succeeded but no image is in the outputs");
    }
    const png = await client.view(ref, signal);
    const size = pngSize(png);
    if (size === null) {
      throw new ImageFail("comfy_failed", `the rendered file is not a PNG (${png.length} bytes)`);
    }
    if (size.width !== job.req.width || size.height !== job.req.height) {
      throw new ImageFail(
        "comfy_failed",
        `rendered ${size.width}x${size.height}, requested ${job.req.width}x${job.req.height}`,
      );
    }
    return png;
  }

  /**
   * ComfyUI's own copy under `<comfyDir>/output/sonia/` is deleted after our save, so
   * the output dir does not grow without bound. A failure is a warning, never a job
   * failure — the image is already safe under `data/images/`.
   */
  private removeComfyCopy(job: Job): void {
    const dir = path.join(this.deps.cfg.comfyDirResolved, "output", "sonia");
    let files: string[];
    try {
      files = fs.readdirSync(dir);
    } catch {
      return; // no output dir (nothing rendered here, or a test double) — nothing to do
    }
    for (const f of files) {
      if (!f.startsWith(job.imageId)) continue;
      try {
        fs.unlinkSync(path.join(dir, f));
      } catch (e) {
        this.deps.log(
          `⚠ could not delete ComfyUI's copy ${f}: ${e instanceof Error ? e.message : e}`,
        );
      }
    }
  }

  // ── events ────────────────────────────────────────────────────────────────

  private emitStatus(
    id: string,
    status: "queued" | "generating" | "done" | "error",
    extra: { code?: ImageErrorCode; reason?: string; position?: number } = {},
  ): void {
    this.deps.emit({ type: "image_status", id, status, ...extra });
  }

  private fail(id: string, code: ImageErrorCode): void {
    this.emitStatus(id, "error", { code, reason: t(this.deps.cfg.locale, CODE_KEY[code]) });
  }
}
