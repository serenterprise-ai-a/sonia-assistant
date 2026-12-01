/**
 * `scripts/start-audio-servers.sh` and the optional tts2 server (CHO-1438): the tts2
 * config is written only while TTS2_ENABLED=1, it carries the exact Qwen3-TTS model
 * entry, and an explicit `start tts2` without the GGUF dies with the download hint.
 *
 * No server is ever started here: `start bogus` runs `write_configs` and then dies on
 * the unknown name, and `start tts2` dies on the missing GGUF before `start_one`. The
 * `data/run/*.json` files the runs touch are snapshotted and restored.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ROOT } from "../../src/config";

const SCRIPT = path.join(ROOT, "scripts", "start-audio-servers.sh");
const RUN = path.join(ROOT, "data", "run");
const CONFIGS = ["asr.json", "tts.json", "turn.json", "tts2.json"].map((f) => path.join(RUN, f));
const TTS2_JSON = path.join(RUN, "tts2.json");

const modelsDir = fs.mkdtempSync(path.join(os.tmpdir(), "tts2-models-"));
const TTS2_GGUF_PATH = path.join(
  modelsDir,
  "Qwen3-TTS-12Hz-1.7B-Base-GGUF",
  "qwen3-tts-12hz-1.7b-base-q8_0_v2.gguf",
);

let saved: (string | null)[] = [];
beforeAll(() => {
  saved = CONFIGS.map((f) => (fs.existsSync(f) ? fs.readFileSync(f, "utf-8") : null));
});
afterAll(() => {
  CONFIGS.forEach((f, i) => {
    if (saved[i] !== null) fs.writeFileSync(f, saved[i]!);
    else fs.rmSync(f, { force: true });
  });
});

/** `start <name>` far enough to run write_configs, never far enough to start a server. */
function runStart(args: string[], env: Record<string, string>) {
  for (const f of CONFIGS) fs.rmSync(f, { force: true });
  return spawnSync("bash", [SCRIPT, "start", ...args], {
    encoding: "utf-8",
    env: {
      ...process.env,
      // passes the script's executable check without being an audio.cpp server
      // (its `--version` output in print_version is harmless; /bin/true is not
      // portable — macOS has no /bin/true)
      AUDIOCPP_SERVER: process.execPath,
      MODELS_DIR: modelsDir,
      ...env,
    },
  });
}

describe("start-audio-servers.sh + tts2", () => {
  test("bash -n passes", () => {
    expect(spawnSync("bash", ["-n", SCRIPT]).status).toBe(0);
  });

  test("TTS2_ENABLED=1 writes tts2.json with the exact Qwen3-TTS model entry", () => {
    const r = runStart(["bogus"], { TTS2_ENABLED: "1" });
    expect(r.status).toBe(1); // died on the unknown name, after write_configs
    const cfg = JSON.parse(fs.readFileSync(TTS2_JSON, "utf-8"));
    expect(cfg).toEqual({
      host: "127.0.0.1",
      port: 8094,
      backend: "vulkan",
      device: 0,
      threads: 8,
      lazy_load: false,
      models: [
        {
          id: "qwen",
          family: "qwen3_tts",
          path: TTS2_GGUF_PATH,
          task: "tts",
          mode: "streaming",
        },
      ],
    });
  });

  test("TTS2_ENABLED unset writes no tts2.json (the default set is unchanged)", () => {
    const r = runStart(["bogus"], { TTS2_ENABLED: "0" });
    expect(r.status).toBe(1);
    expect(fs.existsSync(TTS2_JSON)).toBe(false);
    expect(fs.existsSync(path.join(RUN, "asr.json"))).toBe(true); // the rest is written
  });

  test("the script accepts the same truthy spellings as src/config.ts", () => {
    for (const v of ["1", "true", "TRUE", "yes", "on"]) {
      const r = runStart(["bogus"], { TTS2_ENABLED: v });
      expect(r.status).toBe(1);
      expect(fs.existsSync(TTS2_JSON)).toBe(true); // v enables tts2
    }
    for (const v of ["0", "false", "no", "off", "enabled"]) {
      runStart(["bogus"], { TTS2_ENABLED: v });
      expect(fs.existsSync(TTS2_JSON)).toBe(false); // v does not
    }
  });

  test("an explicit `start tts2` without the GGUF dies with the download hint", () => {
    const r = runStart(["tts2"], { TTS2_ENABLED: "1" });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(`missing ${TTS2_GGUF_PATH}`);
    expect(r.stderr).toContain("TTS2_ENABLED=1 bun run models-download");
  });
});
