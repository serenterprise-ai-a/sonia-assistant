/**
 * CHO-1491: the Silero VAD download is pinned to upstream v6.2 (snakers4/silero-vad commit
 * bfdc019302) plus a sha256 — the unpinned master-branch URL served v6.3 from 2026-11-20,
 * which breaks the turn-taking timing in harness-frames.test.ts. The default-path /
 * hash-match decision lives in scripts/lib/model-checksum.ts (the script ends in
 * `process.exit(await main())` and cannot be imported) and is unit-tested here directly;
 * the script itself is spawned — the way audio-servers-script.test.ts does — for the
 * overridden-path warning, which must never delete or overwrite the user's file. The last
 * test asserts the fetched models/silero/silero_vad.onnx against the pinned hash: CI's
 * unit job fetches it before the tests, so that is the assertion that tells CI the v6.2
 * file is really in use.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { checksumVerdict, SILERO_SHA256, sha256File } from "../../scripts/lib/model-checksum";
import { ROOT } from "../../src/config";

const SCRIPT = path.join(ROOT, "scripts", "models-download.ts");
const VAD_DEFAULT = path.join(ROOT, "models", "silero", "silero_vad.onnx");
/** A well-formed sha256 that is not the pinned one. */
const WRONG = "0".repeat(64);

describe("checksumVerdict", () => {
  test("no pinned sha256 → ok, whatever the bytes", () => {
    expect(checksumVerdict({ expected: undefined, actual: WRONG, isDefaultPath: true })).toBe("ok");
  });

  test("matching hash → ok, at the default path and at an overridden one", () => {
    for (const isDefaultPath of [true, false]) {
      expect(
        checksumVerdict({ expected: SILERO_SHA256, actual: SILERO_SHA256, isDefaultPath }),
      ).toBe("ok");
    }
  });

  test("mismatch at the default path → treat-as-missing (re-fetch / fail the check)", () => {
    expect(checksumVerdict({ expected: SILERO_SHA256, actual: WRONG, isDefaultPath: true })).toBe(
      "treat-as-missing",
    );
  });

  test("mismatch at an overridden path → warn-only (the user's own file)", () => {
    expect(checksumVerdict({ expected: SILERO_SHA256, actual: WRONG, isDefaultPath: false })).toBe(
      "warn-only",
    );
  });
});

describe("models-download with an overridden VAD_MODEL", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vad-checksum-"));
  const vad = path.join(dir, "x.onnx");
  const bytes = Buffer.from("not a model");
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

  /** `--only vad` against the wrong-bytes file; hermetic — an existing file at an
   *  overridden path is never re-fetched, so the network is never touched. */
  function run(args: string[]) {
    fs.writeFileSync(vad, bytes); // reset, so each run starts from the same wrong bytes
    return spawnSync(process.execPath, [SCRIPT, ...args], {
      encoding: "utf-8",
      env: { ...process.env, VAD_MODEL: vad },
    });
  }

  test("--check warns about the checksum and exits 0 (not counted as missing)", () => {
    const r = run(["--check", "--only", "vad"]);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("checksum");
    expect(fs.readFileSync(vad)).toEqual(bytes); // never deleted
  });

  test("a normal run warns too and never overwrites the file", () => {
    const r = run(["--only", "vad"]);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("checksum");
    expect(fs.readFileSync(vad)).toEqual(bytes); // same bytes, still there
  });
});

describe("the fetched Silero VAD file", () => {
  test.skipIf(!fs.existsSync(VAD_DEFAULT))("matches the pinned v6.2 sha256", () => {
    expect(sha256File(VAD_DEFAULT)).toBe(SILERO_SHA256);
  });
});
