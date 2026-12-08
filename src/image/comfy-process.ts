/**
 * The ComfyUI process group under `gpu-run` (CHO-1527): spawn, the lock-line protocol on
 * stderr, the group kill, the pid file, and the orphan sweep.
 *
 * Safety rules this module exists to enforce (the box hung for 20 days on 2026-10-22
 * when a GPU job ran outside the lock, and an orphaned ComfyUI held it for 10 min on
 * 2026-12-08):
 *
 *  - the spawn never goes through a shell (`sh -c`, `cd … &&`, `&`): the spawned pid
 *    must be `gpu-run` itself, and `detached: true` makes it the leader of a new process
 *    group, so `pgid === child.pid` and one `kill(-pgid)` reaches gpu-run *and* python;
 *  - stopping means killing the whole group — the flock lives on an fd gpu-run's child
 *    inherits, so once both are dead the kernel releases it. Lock *files* are never
 *    touched: gpu-run's EXIT trap removes `gpu.owner` on SIGTERM, and a stale file after
 *    SIGKILL is gpu-run's business, not ours (the flock itself is already free then);
 *  - the pid (= pgid) is written to `<DATA_DIR>/run/comfyui.pid` the moment the spawn
 *    returns, so a Sonia restart can find and stop a ComfyUI its previous life left
 *    behind (`sweepOrphanComfy`).
 *
 * The layer is injectable (`ProcLayer`): tests drive the whole lifecycle with a fake
 * spawn/kill and never start a process.
 */

import { type ChildProcess, spawn as nodeSpawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { parsePidFile } from "../../scripts/proc";
import { appendCapped, sleep } from "../util";

// Literals of /usr/local/bin/gpu-run on sr-zh-1 (read 2026-12-08): the stderr line
// printed once the exclusive lock is held and the VRAM was freed, the stderr line
// printed while it waits, and the exit code `-w SECONDS` gives up with.
export const GPU_LOCK_LINE = "[gpu-run] (exclusive) VRAM used before start";
export const GPU_BUSY_LINE = "[gpu-run] GPU busy";
export const LOCK_TIMEOUT_EXIT = 75;

/** `process.kill` shape (`signal: 0` probes existence without signalling). */
export type KillFn = (pid: number, signal: NodeJS.Signals | 0) => void;

/** A spawned gpu-run/ComfyUI group. `pid` is the process-group id (`detached: true`). */
export type ChildHandle = {
  pid: number;
  /** Resolves with the exit code once the process is gone (`null` when unknowable —
   *  a spawn failure or a signal death). Never rejects. */
  exited: Promise<number | null>;
  /** Register a stderr line callback. Lines that arrived before the first registration
   *  are replayed, so a fast `gpu-run` exit cannot lose the lock/busy lines. */
  onStderrLine(cb: (line: string) => void): void;
  /** The last ~4 KB of stderr, for the log (English diagnostics). */
  stderrTail(): string;
};

/** The injectable process layer: how the service spawns and signals ComfyUI. */
export type ProcLayer = {
  spawn(cmd: string, args: string[], cwd: string): ChildHandle;
  kill: KillFn;
};

/** The real layer: node spawn without a shell, `detached` so pid === pgid. */
export function realSpawn(cmd: string, args: string[], cwd: string): ChildHandle {
  const child: ChildProcess = nodeSpawn(cmd, args, {
    cwd,
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let tail = "";
  let buf = "";
  let cbs: ((line: string) => void)[] | null = null; // null = nobody registered yet
  const pending: string[] = [];
  child.stderr!.setEncoding("utf-8");
  child.stderr!.on("data", (chunk: string) => {
    tail = appendCapped(tail, chunk, 4096);
    buf += chunk;
    let idx: number;
    while ((idx = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, idx);
      buf = buf.slice(idx + 1);
      if (cbs) for (const cb of cbs) cb(line);
      else pending.push(line);
    }
  });
  // stdout is drained, never read: a full pipe would stall ComfyUI mid-render
  child.stdout!.resume();
  const exited = new Promise<number | null>((resolve) => {
    // on a spawn failure (ENOENT) 'error' fires and 'exit' may not — resolve either way
    child.once("error", () => resolve(null));
    child.once("exit", (code) => resolve(code));
  });
  return {
    pid: child.pid ?? -1,
    exited,
    onStderrLine(cb) {
      if (cbs === null) {
        cbs = [];
        for (const line of pending.splice(0)) cb(line);
      }
      cbs.push(cb);
    },
    stderrTail: () => tail,
  };
}

export const realProc: ProcLayer = {
  spawn: realSpawn,
  kill: (pid, signal) => process.kill(pid, signal),
};

const isEsrch = (e: unknown): boolean => (e as NodeJS.ErrnoException)?.code === "ESRCH";

/**
 * SIGTERM the whole group, wait up to `waitMs` for it to go, then SIGKILL. `ESRCH` is
 * ignored everywhere (the group may already be gone). Returns how it ended so the
 * caller can log the SIGKILL case (gpu-run's EXIT trap did not run → a stale
 * `gpu.owner` file may linger even though the flock itself is free).
 */
export async function stopComfyGroup(
  pgid: number,
  opts: { exited?: Promise<unknown>; kill?: KillFn; waitMs?: number; pollMs?: number } = {},
): Promise<"term" | "kill" | "gone"> {
  // a non-positive pgid would turn kill(-pgid) into a signal to pid 1 or to *our own*
  // group — a spawn failure reports pid -1, and it must never reach the kill
  if (pgid <= 0) return "gone";
  const kill = opts.kill ?? realProc.kill;
  const waitMs = opts.waitMs ?? 10_000;
  const pollMs = opts.pollMs ?? 100;
  const alive = (): boolean => {
    try {
      kill(-pgid, 0);
      return true;
    } catch {
      return false;
    }
  };
  const waitGone = async (ms: number): Promise<boolean> => {
    if (opts.exited) {
      // the service holds the child's exit promise: the precise signal
      return await Promise.race([opts.exited.then(() => true), sleep(ms).then(() => false)]);
    }
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
      if (!alive()) return true;
      await sleep(pollMs);
    }
    return !alive();
  };
  try {
    kill(-pgid, "SIGTERM");
  } catch (e) {
    if (isEsrch(e)) return "gone";
    throw e;
  }
  if (await waitGone(waitMs)) return "term";
  try {
    kill(-pgid, "SIGKILL");
  } catch (e) {
    if (isEsrch(e)) return "gone";
    throw e;
  }
  // SIGKILL cannot be caught or ignored; give the kernel a moment to reap
  await waitGone(2000);
  return "kill";
}

// ── the pid file (`<DATA_DIR>/run/comfyui.pid`) ─────────────────────────────

export function pidFilePath(dataDir: string): string {
  return path.join(dataDir, "run", "comfyui.pid");
}

/** Written the moment the spawn returns: the pid is also the process-group id. */
export function writePidFile(dataDir: string, pid: number): void {
  const p = pidFilePath(dataDir);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, `${pid}\n`);
}

export function removePidFile(dataDir: string): void {
  try {
    fs.unlinkSync(pidFilePath(dataDir));
  } catch {
    /* already gone */
  }
}

/** The pid a previous Sonia life left behind, or null (no file, or junk in it). */
export function readOrphanPid(dataDir: string): number | null {
  let text: string;
  try {
    text = fs.readFileSync(pidFilePath(dataDir), "utf-8");
  } catch {
    return null;
  }
  return parsePidFile(text); // the same rules scripts/stop.ts applies to its pid files
}

/** `/proc/<pid>/cmdline` (NUL-separated) of a live process, or null. */
function readCmdline(pid: number): string | null {
  try {
    return fs.readFileSync(`/proc/${pid}/cmdline`, "utf-8");
  } catch {
    return null; // gone, or not Linux (a dev Mac has no /proc — nothing to sweep there)
  }
}

/**
 * Startup sweep: a `comfyui.pid` left behind by a previous Sonia that died mid-render
 * names a process group that may still hold the GPU lock. Kill it when the pid is alive
 * AND its cmdline is a gpu-run/ComfyUI one (the pid may have been recycled by an
 * innocent process — never kill on the number alone). The file is deleted in every
 * case. Returns the swept pid, or null when there was nothing to do.
 */
export async function sweepOrphanComfy(
  dataDir: string,
  opts: {
    kill?: KillFn;
    cmdline?: (pid: number) => string | null;
    log?: (msg: string) => void;
  } = {},
): Promise<number | null> {
  const pid = readOrphanPid(dataDir);
  try {
    if (pid !== null) {
      const cmdline = (opts.cmdline ?? readCmdline)(pid);
      if (cmdline !== null && (cmdline.includes("gpu-run") || cmdline.includes("main.py"))) {
        opts.log?.(`⚠ stale ComfyUI process group from a previous run — stopping it (pgid ${pid})`);
        await stopComfyGroup(pid, { kill: opts.kill });
      }
    }
  } finally {
    removePidFile(dataDir); // deleted in every case: live-killed, dead, recycled, or junk
  }
  return pid;
}

// ── the signal-handler safety net ───────────────────────────────────────────

/**
 * The pgid of the ComfyUI group currently running, if any — module state on purpose:
 * `src/cli.ts` registers `killActiveComfySync` on SIGINT/SIGTERM, where no async cleanup
 * is guaranteed to run. The service sets it on spawn and clears it after the group is
 * stopped; null the rest of the time, so the handler is a no-op without a render.
 */
let activePgid: number | null = null;

export function setActiveComfyPgid(pgid: number | null): void {
  activePgid = pgid;
}

/** Synchronous SIGTERM to the active group — safe to call from a signal handler. */
export function killActiveComfySync(kill: KillFn = realProc.kill): void {
  if (activePgid === null) return;
  try {
    kill(-activePgid, "SIGTERM");
  } catch {
    /* ESRCH: already gone */
  }
}
