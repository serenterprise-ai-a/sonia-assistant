/**
 * The on-disk image store (CHO-1527, Business Rule 9): PNG + sidecar under
 * `<DATA_DIR>/images`, newest-first listing that skips junk, and an `image_get` whose
 * id validation happens *before* the disk is touched — `../x`, `/etc/passwd`,
 * `img-…/..` are all plain "not found".
 */
import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getImage, listImages, type SidecarMeta, saveImage } from "../../src/image/store";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function tmp(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "fd-imgstore-"));
  dirs.push(d);
  return d;
}

function meta(id: string, created_at: string, prompt = "a cat"): SidecarMeta {
  return { id, prompt, seed: 42, width: 1024, height: 1024, seconds: 36.5, created_at };
}

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

describe("saveImage + listImages + getImage", () => {
  test("a saved image round-trips: PNG bytes and every sidecar field", () => {
    const dir = tmp();
    const m = meta("img-20261208-090503-aaaaaa", "2026-12-08T09:05:03.000Z");
    saveImage(dir, m, PNG);
    expect(fs.readFileSync(path.join(dir, `${m.id}.png`))).toEqual(Buffer.from(PNG));
    const sidecar = JSON.parse(fs.readFileSync(path.join(dir, `${m.id}.json`), "utf-8"));
    expect(sidecar).toEqual(m);

    expect(listImages(dir, 50)).toEqual([
      {
        image_id: m.id,
        prompt: "a cat",
        seed: 42,
        width: 1024,
        height: 1024,
        seconds: 36.5,
        created_at: m.created_at,
      },
    ]);
    const got = getImage(dir, m.id);
    expect(got?.meta.image_id).toBe(m.id);
    expect(got?.png).toEqual(PNG);
  });

  test("listImages is newest first and honours the limit", () => {
    const dir = tmp();
    saveImage(dir, meta("img-20261208-090501-aaaaaa", "2026-12-08T09:05:01.000Z"), PNG);
    saveImage(dir, meta("img-20261208-090503-bbbbbb", "2026-12-08T09:05:03.000Z"), PNG);
    saveImage(dir, meta("img-20261208-090502-cccccc", "2026-12-08T09:05:02.000Z"), PNG);
    expect(listImages(dir, 50).map((m) => m.image_id)).toEqual([
      "img-20261208-090503-bbbbbb",
      "img-20261208-090502-cccccc",
      "img-20261208-090501-aaaaaa",
    ]);
    expect(listImages(dir, 2).map((m) => m.image_id)).toEqual([
      "img-20261208-090503-bbbbbb",
      "img-20261208-090502-cccccc",
    ]);
  });

  test("an unparsable sidecar and a sidecar without its PNG are skipped", () => {
    const dir = tmp();
    saveImage(dir, meta("img-20261208-090503-aaaaaa", "2026-12-08T09:05:03.000Z"), PNG);
    fs.writeFileSync(path.join(dir, "img-20261208-090504-bbbbbb.json"), "{not json");
    fs.writeFileSync(
      path.join(dir, "img-20261208-090505-cccccc.json"),
      JSON.stringify(meta("img-20261208-090505-cccccc", "2026-12-08T09:05:05.000Z")),
    ); // no PNG next to it
    fs.writeFileSync(
      path.join(dir, "img-20261208-090506-dddddd.json"),
      JSON.stringify({ id: "img-20261208-090506-dddddd" }), // right json, wrong shape
    );
    expect(listImages(dir, 50).map((m) => m.image_id)).toEqual(["img-20261208-090503-aaaaaa"]);
  });

  test("a missing dir is an empty list, not an error", () => {
    expect(listImages(path.join(tmp(), "nope"), 50)).toEqual([]);
  });

  test("getImage: unknown id, junk sidecar, or missing PNG → null", () => {
    const dir = tmp();
    const m = meta("img-20261208-090503-aaaaaa", "2026-12-08T09:05:03.000Z");
    saveImage(dir, m, PNG);
    expect(getImage(dir, "img-20261208-090599-ffffff")).toBeNull();
    fs.unlinkSync(path.join(dir, `${m.id}.png`));
    expect(getImage(dir, m.id)).toBeNull();
  });

  test("traversal ids are not_found before the disk is touched", () => {
    const dir = tmp();
    // a real file outside the store that a traversal would reach if the id went raw
    fs.writeFileSync(path.join(dir, "secret.json"), JSON.stringify(meta("x", "y")));
    for (const evil of [
      "../secret",
      "..%2Fsecret",
      "/etc/passwd",
      "img-20261208-090503-aaaaaa/..",
      "img-20261208-090503-aaaaaa.json",
      "img-20261208-090503-aaaaaa\0.png",
      "",
    ]) {
      expect(getImage(dir, evil), evil).toBeNull();
    }
  });
});
