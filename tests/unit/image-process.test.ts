/**
 * `src/image/comfy-process.ts` (CHO-1527): the pieces that touch real processes and the
 * pid file — the orphan sweep of Business Rule 5 (a stale `comfyui.pid` from a previous
 * Sonia life), the pgid guard of the group kill, and one real (harmless) spawn proving
 * that `detached: true` makes the pid a process-group id one `kill(-pgid)` reaches.
 */
import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  pidFilePath,
  readOrphanPid,
  realSpawn,
  stopComfyGroup,
  sweepOrphanComfy,
} from "../../src/image/comfy-process";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function tmp(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "fd-imgproc-"));
  dirs.push(d);
  return d;
}

function withPidFile(pid: string): string {
  const d = tmp();
  fs.mkdirSync(path.join(d, "run"), { recursive: true });
  fs.writeFileSync(pidFilePath(d), pid);
  return d;
}

/** A kill recorder whose "process" dies on the first real signal. */
function fakeKill() {
  const calls: string[] = [];
  let dead = false;
  const kill = (pid: number, signal: string | number) => {
    calls.push(`${pid}:${String(signal)}`);
    if (signal === 0) {
      if (dead) {
        const e = new Error("ESRCH") as NodeJS.ErrnoException;
        e.code = "ESRCH";
        throw e;
      }
      return;
    }
    dead = true;
  };
  return { calls, kill };
}

describe("readOrphanPid", () => {
  test("one positive integer or nothing", () => {
    expect(readOrphanPid(withPidFile("4242\n"))).toBe(4242);
    expect(readOrphanPid(withPidFile("  4242  "))).toBe(4242);
    expect(readOrphanPid(withPidFile("junk"))).toBeNull();
    expect(readOrphanPid(withPidFile("-5"))).toBeNull();
    expect(readOrphanPid(withPidFile("0"))).toBeNull();
    expect(readOrphanPid(tmp())).toBeNull(); // no file at all
  });
});

describe("sweepOrphanComfy", () => {
  test("a live gpu-run/ComfyUI group is killed, the pid file always removed", async () => {
    const d = withPidFile("4242\n");
    const { calls, kill } = fakeKill();
    const logs: string[] = [];
    const pid = await sweepOrphanComfy(d, {
      kill,
      cmdline: () => "gpu-run\0.venv/bin/python\0main.py\0--listen\0",
      log: (m) => logs.push(m),
    });
    expect(pid).toBe(4242);
    expect(calls[0]).toBe("-4242:SIGTERM"); // the whole group, via the negative pid
    expect(fs.existsSync(pidFilePath(d))).toBe(false);
    expect(logs.some((l) => l.includes("stale ComfyUI"))).toBe(true);
  });

  test("a dead pid (no cmdline): no kill, file removed", async () => {
    const d = withPidFile("4243\n");
    const { calls, kill } = fakeKill();
    expect(await sweepOrphanComfy(d, { kill, cmdline: () => null })).toBe(4243);
    expect(calls).toEqual([]);
    expect(fs.existsSync(pidFilePath(d))).toBe(false);
  });

  test("a recycled pid (innocent cmdline) is never killed", async () => {
    const d = withPidFile("4244\n");
    const { calls, kill } = fakeKill();
    expect(await sweepOrphanComfy(d, { kill, cmdline: () => "nginx: worker process" })).toBe(4244);
    expect(calls).toEqual([]);
    expect(fs.existsSync(pidFilePath(d))).toBe(false);
  });

  test("a junk pid file is removed too; no file is a no-op", async () => {
    const d = withPidFile("not-a-pid\n");
    expect(await sweepOrphanComfy(d, {})).toBeNull();
    expect(fs.existsSync(pidFilePath(d))).toBe(false);
    expect(await sweepOrphanComfy(tmp(), {})).toBeNull();
  });
});

describe("stopComfyGroup", () => {
  test("a non-positive pgid is never signalled (pid 1 / own group protection)", async () => {
    const { calls, kill } = fakeKill();
    expect(await stopComfyGroup(0, { kill })).toBe("gone");
    expect(await stopComfyGroup(-1, { kill })).toBe("gone");
    expect(calls).toEqual([]);
  });

  test("SIGTERM, then the group is gone", async () => {
    const { calls, kill } = fakeKill();
    expect(await stopComfyGroup(4242, { kill, waitMs: 500, pollMs: 10 })).toBe("term");
    expect(calls[0]).toBe("-4242:SIGTERM");
    expect(calls).not.toContain("-4242:SIGKILL");
  });
});

describe("realSpawn (a real, harmless process)", () => {
  test("no shell, detached: pid === pgid, one kill(-pgid) reaches the group", async () => {
    const child = realSpawn("sleep", ["30"], tmp());
    expect(child.pid).toBeGreaterThan(0);
    // detached: the pid is a process-group id — probing the group succeeds
    expect(() => process.kill(-child.pid, 0)).not.toThrow();
    const how = await stopComfyGroup(child.pid, { exited: child.exited, waitMs: 3000 });
    expect(how).toBe("term");
    await child.exited; // reaped
    expect(() => process.kill(-child.pid, 0)).toThrow();
  });

  test("a failing spawn resolves `exited` instead of hanging", async () => {
    const child = realSpawn("definitely-not-a-real-command-xyz", [], tmp());
    expect(await child.exited).toBeNull();
  });
});
