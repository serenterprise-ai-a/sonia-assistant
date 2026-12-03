/**
 * The GPU lock files `gpu-run` writes on the GPU host (`GPU_LOCK_DIR`, `/run/lock` on
 * sr-zh-1): an exclusive job leaves one line in `gpu.owner`
 * (`pid=… user=… mode=exclusive since=… cmd=<command>`), shared jobs each leave a file in
 * `gpu.owner.d/`. `gpu-status` reads the same files.
 *
 * Sonia never *takes* the lock — she only reads it, and refuses to load a model while a
 * job holds the GPU: the 32 GB card cannot fit a 17–22 GB chat model next to them. A
 * missing directory or unreadable file is *free* (a dev Mac has no `/run/lock`).
 */

import fs from "node:fs";
import path from "node:path";

/**
 * `null` = the GPU is free (or the check is disabled); otherwise the `GPU busy: …` text
 * a refused model switch reports verbatim (`model_error.error`).
 */
export function gpuLockHolder(dir: string): string | null {
  const d = (dir ?? "").trim();
  if (!d) return null; // GPU_LOCK_DIR="" disables the check
  let line = "";
  try {
    line = fs.readFileSync(path.join(d, "gpu.owner"), "utf-8").trim();
  } catch {
    /* no exclusive owner file (or unreadable) → no exclusive holder */
  }
  if (line) {
    // `cmd=` is written last and the command itself may contain spaces (and `=`)
    const at = line.indexOf("cmd=");
    const cmd = at >= 0 ? line.slice(at + 4).trim() : "";
    return `GPU busy: ${cmd || line}`;
  }
  let shared = 0;
  try {
    shared = fs.readdirSync(path.join(d, "gpu.owner.d")).length;
  } catch {
    /* no shared-jobs dir → none */
  }
  return shared > 0 ? `GPU busy: ${shared} shared job(s)` : null;
}
