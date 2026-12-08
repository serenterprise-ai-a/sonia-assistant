/**
 * `parseImageRequest` (CHO-1527, Business Rule 1): the pure validation of an
 * `image_request` payload. Junk never throws; a reject carries the usable correlation
 * id (when there is one) so the service can answer `invalid_request`, and an English
 * log reason. Also `newImageId`: the server-side id format and its collision suffix.
 */
import { describe, expect, test } from "bun:test";
import {
  DEFAULT_SIZE,
  IMAGE_ID_RE,
  IMAGE_SIZES,
  newImageId,
  PROMPT_MAX,
  parseImageRequest,
  REQUEST_ID_RE,
} from "../../src/image/protocol";

describe("parseImageRequest", () => {
  test("a minimal valid request defaults to 1024x1024", () => {
    const r = parseImageRequest({ type: "image_request", id: "req-1", prompt: "a cat" });
    expect(r).toEqual({
      ok: true,
      req: { id: "req-1", prompt: "a cat", width: 1024, height: 1024 },
    });
  });

  test("every advertised size maps to its pixel dimensions", () => {
    for (const [size, dims] of Object.entries(IMAGE_SIZES)) {
      const r = parseImageRequest({ id: "x", prompt: "p", size });
      expect(r.ok && r.req.width).toBe(dims.width);
      expect(r.ok && r.req.height).toBe(dims.height);
    }
    expect(IMAGE_SIZES["1024x1536"]).toEqual({ width: 1024, height: 1536 }); // portrait
    expect(IMAGE_SIZES["1536x1024"]).toEqual({ width: 1536, height: 1024 }); // landscape
    expect(DEFAULT_SIZE).toBe("1024x1024");
  });

  test("the prompt is trimmed; surrounding whitespace is not part of it", () => {
    const r = parseImageRequest({ id: "x", prompt: "  a red fox \n" });
    expect(r.ok && r.req.prompt).toBe("a red fox");
  });

  test("a prompt of exactly PROMPT_MAX chars passes, one more fails", () => {
    const ok = parseImageRequest({ id: "x", prompt: "a".repeat(PROMPT_MAX) });
    expect(ok.ok).toBe(true);
    const over = parseImageRequest({ id: "x", prompt: "a".repeat(PROMPT_MAX + 1) });
    expect(over).toMatchObject({ ok: false, id: "x" });
  });

  test("the id charset and length are enforced", () => {
    expect(REQUEST_ID_RE.test("a".repeat(64))).toBe(true);
    expect(REQUEST_ID_RE.test("a".repeat(65))).toBe(false);
    expect(REQUEST_ID_RE.test("with space")).toBe(false);
    expect(REQUEST_ID_RE.test("../etc")).toBe(false);
    expect(REQUEST_ID_RE.test("under_score-dash")).toBe(true);
  });

  test("rejects: missing/malformed id → no correlation id in the answer", () => {
    for (const raw of [
      { prompt: "p" },
      { id: 42, prompt: "p" },
      { id: "", prompt: "p" },
      { id: "a".repeat(65), prompt: "p" },
      { id: "bad id!", prompt: "p" },
    ]) {
      const r = parseImageRequest(raw);
      expect(r).toMatchObject({ ok: false, id: null });
    }
  });

  test("rejects: prompt missing, not a string, empty, or blank — id is kept", () => {
    for (const raw of [
      { id: "x" },
      { id: "x", prompt: 42 },
      { id: "x", prompt: null },
      { id: "x", prompt: "" },
      { id: "x", prompt: "   \n " },
      { id: "x", prompt: ["a"] },
    ]) {
      const r = parseImageRequest(raw);
      expect(r).toMatchObject({ ok: false, id: "x" });
    }
  });

  test("rejects: a size outside the three allowed values", () => {
    for (const size of ["512x512", "1024x1024 ", 1024, null, ["1024x1024"], "2048x1024"]) {
      const r = parseImageRequest({ id: "x", prompt: "p", size });
      expect(r).toMatchObject({ ok: false, id: "x" });
    }
  });

  test("junk never throws", () => {
    for (const raw of [null, undefined, 42, "image_request", [], [1, 2], true, () => {}]) {
      expect(() => parseImageRequest(raw)).not.toThrow();
      expect(parseImageRequest(raw)).toMatchObject({ ok: false, id: null });
    }
  });
});

describe("newImageId", () => {
  test("matches the server id format, UTC-stamped", () => {
    const id = newImageId(Date.UTC(2026, 11, 8, 9, 5, 3));
    expect(id).toMatch(IMAGE_ID_RE);
    expect(id.startsWith("img-20261208-090503-")).toBe(true);
  });

  test("the random suffix keeps two ids of the same second apart", () => {
    const ids = new Set(Array.from({ length: 200 }, () => newImageId(1_800_000_000_000)));
    expect(ids.size).toBeGreaterThan(190); // collisions are a non-event, not impossible
  });
});
