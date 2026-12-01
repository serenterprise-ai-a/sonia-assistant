/**
 * Reference voices for the second TTS server (Qwen3-TTS voice cloning, `TTS2_ENABLED`).
 *
 * A language is available to the router when `<dir>/<lang>.wav` (24 kHz mono 16-bit PCM)
 * and `<dir>/<lang>.txt` (its exact transcript) both exist — see `assets/voices/README.md`
 * for the contract. Anything incomplete is skipped with one warning, and that language's
 * replies simply stay on Pocket, so a half-installed voice can never silence a reply.
 */

import fs from "node:fs";
import path from "node:path";

/** One usable reference voice: the absolute path the tts2 server is told to clone, and
 *  the transcript it is given as `reference_text`. */
export type Tts2Voice = { wav: string; text: string };

/**
 * Scan `dir` for `<lang>.wav` + `<lang>.txt` pairs. Runs once at startup; a missing dir
 * is an empty map, never a throw (tts2 is optional — Pocket covers every language).
 */
export function loadTts2Voices(
  dir: string,
  log: (msg: string) => void = console.warn,
): Map<string, Tts2Voice> {
  const voices = new Map<string, Tts2Voice>();
  let entries: string[];
  try {
    entries = fs.readdirSync(dir);
  } catch {
    return voices;
  }
  const langs = new Set<string>();
  for (const e of entries) {
    const m = /^([a-z][a-z0-9_-]*)\.(wav|txt)$/i.exec(e);
    if (m) langs.add(m[1]!);
  }
  for (const lang of [...langs].sort()) {
    const wav = path.join(dir, `${lang}.wav`);
    const txt = path.join(dir, `${lang}.txt`);
    if (!fs.existsSync(wav)) {
      log(`⚠ tts2 voice ${lang}: ${lang}.wav missing — ${lang} stays on Pocket`);
      continue;
    }
    let text = "";
    try {
      text = fs.readFileSync(txt, "utf-8").trim();
    } catch {
      log(`⚠ tts2 voice ${lang}: ${lang}.txt missing — ${lang} stays on Pocket`);
      continue;
    }
    if (!text) {
      log(`⚠ tts2 voice ${lang}: ${lang}.txt is empty — ${lang} stays on Pocket`);
      continue;
    }
    // absolute: the server resolves the path on its side of the process boundary
    voices.set(lang, { wav: path.resolve(wav), text });
  }
  return voices;
}
