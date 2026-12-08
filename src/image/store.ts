/**
 * The on-disk image store (CHO-1527): `<DATA_DIR>/images/<id>.png` plus a JSON sidecar
 * `<id>.json` (`{"id","prompt","seed","width","height","seconds","created_at"}`).
 *
 * The PNG is written first and the sidecar through `writeJsonAtomic` after it, so a
 * listed sidecar always has its PNG — a crash between the two leaves an unlisted PNG,
 * never a listed ghost. `image_get` validates the id against `IMAGE_ID_RE` *before*
 * touching the disk: `../x`, `/etc/passwd`, `img-…/..` are all simply "not found".
 */

import fs from "node:fs";
import path from "node:path";
import type { ImageMeta } from "../events";
import { writeJsonAtomic } from "../util";
import { IMAGE_ID_RE } from "./protocol";

/** The sidecar shape on disk (the wire's `ImageMeta` with `image_id` spelled `id`). */
export type SidecarMeta = {
  id: string;
  prompt: string;
  seed: number;
  width: number;
  height: number;
  seconds: number;
  created_at: string;
};

export function saveImage(dir: string, meta: SidecarMeta, png: Uint8Array): void {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${meta.id}.png`), png);
  writeJsonAtomic(path.join(dir, `${meta.id}.json`), meta, 1);
}

/** A parsed sidecar, or null when it is junk (unparsable, wrong shape, bad id). */
function readSidecar(file: string): SidecarMeta | null {
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(file, "utf-8"));
  } catch {
    return null;
  }
  if (typeof raw !== "object" || raw === null) return null;
  const m = raw as Record<string, unknown>;
  if (typeof m.id !== "string" || !IMAGE_ID_RE.test(m.id)) return null;
  if (typeof m.prompt !== "string") return null;
  if (typeof m.seed !== "number" || typeof m.width !== "number" || typeof m.height !== "number") {
    return null;
  }
  if (typeof m.seconds !== "number" || typeof m.created_at !== "string") return null;
  return m as SidecarMeta;
}

const toMeta = (s: SidecarMeta): ImageMeta => ({
  image_id: s.id,
  prompt: s.prompt,
  seed: s.seed,
  width: s.width,
  height: s.height,
  seconds: s.seconds,
  created_at: s.created_at,
});

/**
 * The stored images, newest first (ISO-8601 UTC sorts lexicographically). Sidecars that
 * do not parse and sidecars whose PNG is gone are skipped; a missing dir is an empty
 * list (no image was ever rendered on this machine).
 */
export function listImages(dir: string, limit: number): ImageMeta[] {
  let files: string[];
  try {
    files = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const out: ImageMeta[] = [];
  for (const f of files) {
    if (!f.endsWith(".json")) continue;
    const meta = readSidecar(path.join(dir, f));
    if (meta === null) continue;
    if (!fs.existsSync(path.join(dir, `${meta.id}.png`))) continue;
    out.push(toMeta(meta));
  }
  out.sort((a, b) => b.created_at.localeCompare(a.created_at));
  return out.slice(0, limit);
}

/** One stored image (meta + PNG bytes), or null: unknown id, junk id, missing files. */
export function getImage(
  dir: string,
  imageId: string,
): { meta: ImageMeta; png: Uint8Array } | null {
  // the id regex is the traversal guard: nothing outside `<dir>/img-…` is ever touched
  if (!IMAGE_ID_RE.test(imageId)) return null;
  const meta = readSidecar(path.join(dir, `${imageId}.json`));
  if (meta === null || meta.id !== imageId) return null;
  let png: Uint8Array;
  try {
    png = fs.readFileSync(path.join(dir, `${imageId}.png`));
  } catch {
    return null;
  }
  return { meta: toMeta(meta), png };
}
