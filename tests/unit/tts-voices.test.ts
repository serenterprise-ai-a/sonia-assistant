/**
 * `loadTts2Voices` — the `<lang>.wav` + `<lang>.txt` registry behind tts2 routing.
 * The contract (assets/voices/README.md): a language is on only when both files exist
 * and the transcript is non-empty; everything else is one warning and Pocket.
 */
import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadTts2Voices } from "../../src/clients/tts-voices";
import { Config, ROOT } from "../../src/config";

function tmpVoices(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tts2-voices-"));
  for (const [name, content] of Object.entries(files)) {
    fs.writeFileSync(path.join(dir, name), content);
  }
  return dir;
}

describe("loadTts2Voices", () => {
  test("a complete pair is in, a lone .txt is out — with one warning", () => {
    const dir = tmpVoices({
      "de.wav": "RIFF fake wav",
      "de.txt": "Morgen wird es mild.\n", // trimmed on read
      "ja.txt": "明日は晴れです。", // no ja.wav → ja stays on Pocket
    });
    const logs: string[] = [];
    const voices = loadTts2Voices(dir, (m) => logs.push(m));
    expect([...voices.keys()]).toEqual(["de"]);
    expect(voices.get("de")).toEqual({
      wav: path.resolve(dir, "de.wav"), // absolute: the server resolves it on its side
      text: "Morgen wird es mild.",
    });
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain("⚠ tts2 voice ja:");
    expect(logs[0]).toContain("ja stays on Pocket");
  });

  test("an empty transcript counts as missing", () => {
    const dir = tmpVoices({ "de.wav": "RIFF fake wav", "de.txt": "  \n" });
    const logs: string[] = [];
    const voices = loadTts2Voices(dir, (m) => logs.push(m));
    expect(voices.size).toBe(0);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain("de.txt is empty");
  });

  test("a missing dir is an empty map, not a throw", () => {
    const logs: string[] = [];
    const voices = loadTts2Voices(path.join(os.tmpdir(), "tts2-no-such-dir"), (m) => logs.push(m));
    expect(voices.size).toBe(0);
    expect(logs).toHaveLength(0);
  });
});

describe("Config.tts2VoicesDirResolved", () => {
  test("empty → <ROOT>/assets/voices; relative → ROOT; absolute → as written", () => {
    const cfg = new Config();
    expect(cfg.tts2VoicesDirResolved).toBe(path.join(ROOT, "assets", "voices"));
    cfg.tts2VoicesDir = "assets/voices";
    expect(cfg.tts2VoicesDirResolved).toBe(path.join(ROOT, "assets", "voices"));
    cfg.tts2VoicesDir = path.join(os.tmpdir(), "my-voices");
    expect(cfg.tts2VoicesDirResolved).toBe(path.join(os.tmpdir(), "my-voices"));
  });
});
