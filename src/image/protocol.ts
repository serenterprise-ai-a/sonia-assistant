/**
 * The `image_request` wire validation (CHO-1527): one pure function, no I/O, so every
 * reject case is unit-testable without a server.
 *
 * The client's `id` is a correlation id only — it is never used as a file name (the
 * server mints its own `img-…` id, see `IMAGE_ID_RE`); the prompt and the size are the
 * only inputs the renderer ever sees. Junk never throws: a request that cannot be
 * correlated (no usable id) is answered with a log line alone.
 */

import type { ImageSize } from "../events";

/** The server-generated image id: `img-<yyyyMMdd-HHmmss>-<6 hex>`. Also the traversal
 *  guard of `image_get` — anything not matching this never touches the disk. */
export const IMAGE_ID_RE = /^img-\d{8}-\d{6}-[0-9a-f]{6}$/;

/** The client's correlation id: 1–64 chars, no path or shell metacharacters. */
export const REQUEST_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

export const PROMPT_MAX = 2000;

/** width×height per accepted `size` literal: square, portrait, landscape. */
export const IMAGE_SIZES: Record<ImageSize, { width: number; height: number }> = {
  "1024x1024": { width: 1024, height: 1024 },
  "1024x1536": { width: 1024, height: 1536 },
  "1536x1024": { width: 1536, height: 1024 },
};

export const DEFAULT_SIZE: ImageSize = "1024x1024";

/** A validated render request: the correlation id plus the resolved pixel size. */
export type ImageRequest = { id: string; prompt: string; width: number; height: number };

export type ParsedImageRequest =
  | { ok: true; req: ImageRequest }
  /** `id` is set when the request carried a usable correlation id (→ an `invalid_request`
   *  status can be answered); `reason` is the English log detail, never user-visible. */
  | { ok: false; id: string | null; reason: string };

/**
 * Validate one raw `image_request` payload. Never throws — any shape of junk comes back
 * as `{ok:false}`. The usable-id rule: a string matching `REQUEST_ID_RE`; anything else
 * means there is nothing to correlate a reply to.
 */
export function parseImageRequest(raw: unknown): ParsedImageRequest {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { ok: false, id: null, reason: "not an object" };
  }
  const msg = raw as Record<string, unknown>;
  const id = typeof msg.id === "string" && REQUEST_ID_RE.test(msg.id) ? msg.id : null;
  if (id === null) {
    return { ok: false, id: null, reason: "missing or malformed id" };
  }
  if (typeof msg.prompt !== "string") {
    return { ok: false, id, reason: "prompt is not a string" };
  }
  const prompt = msg.prompt.trim();
  if (!prompt) {
    return { ok: false, id, reason: "prompt is empty" };
  }
  if (prompt.length > PROMPT_MAX) {
    return { ok: false, id, reason: `prompt over ${PROMPT_MAX} chars` };
  }
  let size: ImageSize = DEFAULT_SIZE;
  if (msg.size !== undefined) {
    if (typeof msg.size !== "string" || !(msg.size in IMAGE_SIZES)) {
      return { ok: false, id, reason: `size is none of ${Object.keys(IMAGE_SIZES).join("|")}` };
    }
    size = msg.size as ImageSize;
  }
  const { width, height } = IMAGE_SIZES[size];
  return { ok: true, req: { id, prompt, width, height } };
}

/**
 * Mint the server-side image id: `img-<yyyyMMdd-HHmmss>-<6 hex>` (UTC). The timestamp
 * keeps the files sortable, the random suffix makes collisions a non-event even for two
 * requests in the same second.
 */
export function newImageId(nowMs = Date.now()): string {
  const d = new Date(nowMs);
  const pad = (n: number) => String(n).padStart(2, "0");
  const stamp =
    `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}` +
    `-${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`;
  const rand = Math.floor(Math.random() * 0xffffff)
    .toString(16)
    .padStart(6, "0");
  return `img-${stamp}-${rand}`;
}
