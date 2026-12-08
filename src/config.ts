/**
 * Runtime configuration — every knob can be overridden from the environment:
 * field name, upper-cased = env var name (`llmBaseUrl` → `LLM_BASE_URL`).
 */

import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { type Locale, normalizeLocale } from "./i18n";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** pi's model when PI_MODEL is not set: the default assistant model, served by the
 *  same llama-server — 2.7 GiB Q4_K_M with MTP speculative decoding. */
export const PI_DEFAULT_MODEL = "llamacpp/Qwen3.5-4B-MTP-Q4_K_M";

/** The values CMD_MODE/DECISION_MODE accept — the exact literals `tools.ts` and `turn.ts`
 *  pattern-match on. An unvalidated env value would silently skip the approval gate in
 *  `runCommand` (anything but exactly "off"/"ask" behaves as "auto" there), so unknown
 *  spellings must never pass through. */
export const CMD_MODES = ["off", "ask", "auto"] as const;
export type CmdMode = (typeof CMD_MODES)[number];
/** The spoken languages the ASR hint accepts ("" = let the ASR detect per utterance).
 *  `th`/`ja` are honoured in `ASR_MODE=offline` only: Voxtral (streaming) has neither,
 *  so there they stream as auto-detect (see `createAsrSession`). */
export const ASR_LANGUAGES = ["", "en", "de", "fr", "it", "es", "th", "ja"] as const;
export type AsrLanguage = (typeof ASR_LANGUAGES)[number];

/** `auto|en|de|…` — the picker warning's list, derived so a new code can't be missing. */
export function asrLanguageList(): string {
  return ["auto", ...ASR_LANGUAGES.filter(Boolean)].join("|");
}

/** Exact match after trim + lowercase; `null` = not an allowed value (or not a string). */
export function parseAsrLanguage(raw: unknown): AsrLanguage | null {
  if (typeof raw !== "string") return null;
  const v = raw.trim().toLowerCase();
  return (ASR_LANGUAGES as readonly string[]).includes(v) ? (v as AsrLanguage) : null;
}

export const DECISION_MODES = ["off", "auto", "always"] as const;
export type DecisionMode = (typeof DECISION_MODES)[number];

/** How the ASR server is talked to: Voxtral's live stream, or one WAV per utterance
 *  (Qwen3-ASR — the live endpoint refuses it, "mode=streaming" required there). */
export const ASR_MODES = ["streaming", "offline"] as const;
export type AsrMode = (typeof ASR_MODES)[number];

/**
 * Normalise one mode value. Case-insensitive on purpose ("ASK", "Auto" are fine).
 *
 * An unknown spelling falls back to the mode the *user can see what it does*: `ask` for
 * CMD_MODE, where the first non-read-only command knocks on the screen — the safest of
 * the three, and the one where a typo stops hiding (the previous behaviour risked exactly
 * the silent widening a mistake wants: `CMD_MODE=Ask2` looked like "never run" and ran
 * like `auto`). With stderr telling the user, the fallback is visible either way.
 */
export function normalizeCmdMode(raw: string, log = console.warn): CmdMode {
  const v = raw.trim().toLowerCase();
  for (const m of CMD_MODES) if (v === m) return m;
  if ((raw ?? "").trim())
    log(`⚠ CMD_MODE=${raw} is not one of off|ask|auto — using "ask" (safest)`);
  return "ask";
}

/** The same for DECISION_MODE: no safety implication, the class default ("auto") wins. */
export function normalizeDecisionMode(raw: string, log = console.warn): DecisionMode {
  const v = raw.trim().toLowerCase();
  for (const m of DECISION_MODES) if (v === m) return m;
  if ((raw ?? "").trim())
    log(`⚠ DECISION_MODE=${raw} is not one of off|auto|always — using "auto"`);
  return "auto";
}

/** The same for ASR_MODE: a typo must not silently switch the ASR engine — "streaming"
 *  (Voxtral) is the default and the rollback, so it is what an unknown value falls to. */
export function normalizeAsrMode(raw: string, log = console.warn): AsrMode {
  const v = raw.trim().toLowerCase();
  for (const m of ASR_MODES) if (v === m) return m;
  if ((raw ?? "").trim())
    log(`⚠ ASR_MODE=${raw} is not one of streaming|offline — using "streaming"`);
  return "streaming";
}

/** The Pocket TTS packs `models-download` knows (a custom TTS_VOICE_DIR needs none). */
export const TTS_LANGS = ["italian", "english", "german", "portuguese", "spanish"] as const;

/** `llmBaseUrl` → `LLM_BASE_URL` — the one spelling rule the env and `.env.example` share. */
export function envName(key: string): string {
  return key.replace(/([A-Z])/g, "_$1").toUpperCase();
}

/**
 * Sanity ranges for the numeric knobs, keyed by the `Config` field name.
 *
 * `env()` already rejects junk (`TURN_CHECK_MS=abc` throws); these catch the *plausible*
 * typo instead — a negative millisecond count, a threshold outside 0…1, a temperature
 * above the sampler's max. A value outside its range is clamped, not thrown away, and a
 * warning names the variable: the app keeps running on a sane value while the typo is
 * still visible in the log (the same spirit as the boolean and enum handling).
 */
const RANGES: Record<string, { min?: number; max?: number }> = {
  llmMaxTokens: { min: 1 },
  llmTemperature: { min: 0, max: 2 },
  llmReasoningBudget: { min: 0 },
  llmContextWindow: { min: 0 },
  piTimeoutS: { min: 1 },
  cmdTimeoutS: { min: 1 },
  cmdApprovalTimeoutS: { min: 1 },
  asrFlushPadMs: { min: 0 },
  asrOfflineTimeoutMs: { min: 500 },
  healthPollMs: { min: 0 },
  playbackLatencyMs: { min: 0 },
  vadStartThreshold: { min: 0, max: 1 },
  vadEndThreshold: { min: 0, max: 1 },
  vadMinSpeechMs: { min: 0 },
  prerollMs: { min: 0 },
  turnCheckMs: { min: 1 },
  minSilenceMs: { min: 0 },
  silenceMs: { min: 0 },
  maxSilenceMs: { min: 0 },
  smartTurnThreshold: { min: 0, max: 1 },
  bargeVadThreshold: { min: 0, max: 1 },
  bargeMinMs: { min: 0 },
  bargeConfirmWords: { min: 0 },
  bargeTalkOverMs: { min: 0 },
  echoOverlap: { min: 0, max: 1 },
  comfyPort: { min: 1, max: 65535 },
  imageLockWaitS: { min: 1 },
  imageRenderTimeoutS: { min: 10 },
  imageCallIdleMs: { min: 500 },
};

/**
 * Clamp a numeric knob to its range, warning when it moved. Exported so a test (and any
 * other reader) can pin the ranges without going through the environment.
 */
export function clampNumeric(
  key: string,
  value: number,
  log: (msg: string) => void = console.warn,
): number {
  const range = RANGES[key];
  if (!range) return value;
  const out = Math.min(range.max ?? Infinity, Math.max(range.min ?? -Infinity, value));
  if (out !== value) {
    const bound = out === range.min ? `minimum ${range.min}` : `maximum ${range.max}`;
    log(`⚠ ${envName(key)}=${value} is out of range — using ${out} (${bound})`);
  }
  return out;
}

type Default = string | number | boolean;

/** The spellings a boolean env var accepts — anything else is a typo, not a value. */
const BOOL_TRUE = new Set(["1", "true", "yes", "on"]);
const BOOL_FALSE = new Set(["0", "false", "no", "off"]);

/**
 * Read one knob from the environment, coerced to the type of its default.
 *
 * Numbers throw on junk and enums warn (see `normalizeCmdMode`); booleans used to do
 * neither — `BARGE_IN=flase` silently became `false`, flipping a behaviour the user
 * thought they had set. Unknown spellings now warn and fall back to the field's own
 * **default** (the value its author chose), so a typo is visible and never quietly
 * disables something.
 */
export function env(
  name: string,
  def: Default,
  log: (msg: string) => void = console.warn,
): Default {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return def;
  const trimmed = raw.trim();
  if (typeof def === "boolean") {
    const v = trimmed.toLowerCase();
    if (BOOL_TRUE.has(v)) return true;
    if (BOOL_FALSE.has(v)) return false;
    log(
      `⚠ ${name}=${raw} is not a boolean (1/true/yes/on | 0/false/no/off) — using the default ${def}`,
    );
    return def;
  }
  if (typeof def === "number") {
    if (Number.isNaN(Number(trimmed))) throw new Error(`env ${name}: not a number: ${raw}`);
    return Number.isInteger(def) ? Math.trunc(Number(trimmed)) : Number(trimmed);
  }
  return raw;
}

export class Config {
  // ── LLM leg: external OpenAI-compatible endpoint (an already-running llama-server) ──
  llmBaseUrl = "http://127.0.0.1:8080/v1";
  llmApiKey = "";
  llmModel = "Qwen3.5-4B-MTP-Q4_K_M";
  /**
   * The `LLM_MODEL` value `.env` gave us, captured by `fromEnv()` *before* `settings.json`
   * may override `llmModel` — the "back to the default" target when a saved model pick is
   * no longer installed, and the comparison that decides whether a pick is worth
   * persisting at all. Not an env knob itself: `declare` keeps it out of the
   * `fromEnv()` loop (and out of `.env.example`) until `fromEnv()` sets it.
   */
  declare llmModelDefault: string;
  llmMaxTokens = 400;
  llmTemperature = 0.7;
  llmEnableTools = true;
  /** Master switch (the "ragionamento" checkbox): with thinking off — the default, since
   *  this model needs tens of seconds of reasoning per answer — there is nothing to show. */
  llmDisableThinking = true;
  /** Token headroom added to LLM_MAX_TOKENS while thinking is on: reasoning and answer
   *  share one budget, so the plain 400-token cap would be eaten by the thinking alone. */
  llmReasoningBudget = 1536;
  /** n_ctx of the LLM, for the header's context bar. 0 = read it from the model list
   *  (`/v1/models`, `pi --list-models`); set it when neither endpoint reports one. */
  llmContextWindow = 0;

  // ── LLM leg alternative: the `pi` CLI (checkbox "pi CLI" in the UI) ──
  llmViaPi = false;
  piCmd = "pi -c";
  piModel = PI_DEFAULT_MODEL;
  /** pi's `--thinking` level while thinking is on (LLM_DISABLE_THINKING=1 forces "off"). */
  piThinking = "medium";
  piCwd = path.join(ROOT, "data", "pi");
  piTimeoutS = 300;

  /** Directory of the GPU lock files (`gpu.owner`, `gpu.owner.d/`) `gpu-run` writes on the
   *  GPU host: a model switch is refused while a job holds the GPU (see `src/gpu-lock.ts`).
   *  Empty = no lock check. */
  gpuLockDir = "/run/lock";

  // ── local shell commands (run_command tool) ──
  cmdMode: "off" | "ask" | "auto" = "auto";
  cmdTimeoutS = 30;
  cmdApprovalTimeoutS = 60;

  // ── audio.cpp servers (ASR / TTS / Smart Turn) ──
  asrUrl = "http://127.0.0.1:8091";
  asrModel = "voxtral";
  /** "streaming" = Voxtral's live endpoint (partials, early barge-in confirmation);
   *  "offline" = buffer the utterance, POST one WAV at end of turn (Qwen3-ASR — set
   *  ASR_MODEL=qwen3-asr and start the server with ASR_FAMILY=qwen3_asr). */
  asrMode: AsrMode = "streaming";
  asrLanguage: AsrLanguage = "";
  asrFlushPadMs = 640;
  /** Offline ASR's request timeout: past it the turn gives up and speaks the
   *  "didn't catch that" fallback line instead of waiting on a dead server. */
  asrOfflineTimeoutMs = 8000;
  ttsUrl = "http://127.0.0.1:8092";
  ttsModel = "pocket-it";
  /** Which Pocket TTS language pack (`TTS_LANG`): `english` | `german` | `italian` |
   *  `portuguese` | `spanish`. It picks the GGUF under `<MODELS_DIR>/PocketTTS-GGUF/<lang>/`
   *  that `bun run models-download` fetches, the voices of `ttsVoicesDir`, and the
   *  `language` load option audio.cpp's TTS server is started with. */
  ttsLang = "italian";
  ttsVoice = "eponine";
  /** Voice presets of the TTS pack (`<dir>/<voice>.safetensors`) — the list behind the
   *  voice selector in the settings drawer. Empty → the Italian pack under MODELS_DIR. */
  ttsVoiceDir = "";
  // ── second TTS server (Qwen3-TTS voice cloning, native-accent de/ja replies) ──
  /** Master switch (`TTS2_ENABLED`): off → every reply stays on Pocket, nothing else
   *  changes (no voice files read, no tts2 server started, no extra log lines). */
  tts2Enabled = false;
  tts2Url = "http://127.0.0.1:8094";
  tts2Model = "qwen";
  /** Reference voices for tts2 (`<lang>.wav` + `<lang>.txt` pairs — see
   *  `assets/voices/README.md`). Empty → `<ROOT>/assets/voices`; a relative path
   *  resolves against ROOT, as MODELS_DIR does. */
  tts2VoicesDir = "";
  turnUrl = "http://127.0.0.1:8093";
  turnModel = "smart-turn";
  /** How often those servers are re-checked, in ms (`src/health.ts`): a dead ASR, TTS or
   *  LLM leg puts the header orb on `offline` and logs which one went away, a dead Smart
   *  Turn is only logged (turn-taking then falls back to the silence gap). The mic source
   *  is not polled — it signals the same `offline` on its own (`Assistant.setMicDown`).
   *  `0` turns the poller off. */
  healthPollMs = 10_000;

  // ── audio devices (PipeWire) ──
  micTarget = "";
  spkTarget = "";
  playbackLatencyMs = 60;

  // ── VAD (Silero) ──
  vadModel = path.join(ROOT, "models", "silero", "silero_vad.onnx");
  vadStartThreshold = 0.5;
  vadEndThreshold = 0.35;
  vadMinSpeechMs = 96;
  prerollMs = 480;

  // ── turn-taking (route R2: VAD + Smart Turn + silence gap + prompt decision) ──
  turnCheckMs = 200;
  minSilenceMs = 300;
  silenceMs = 900;
  maxSilenceMs = 2500;
  smartTurnThreshold = 0.5;
  decisionMode: "off" | "auto" | "always" = "auto";
  /** Optional *dedicated* endpoint for the 4-token LISTEN/REPLY judge (a second,
   *  smaller llama-server, so a pause never queues behind a streaming answer).
   *  Empty → the judge shares LLM_BASE_URL, exactly as before. */
  decisionBaseUrl = "";
  /** Model the judge runs on. Empty → LLM_MODEL. */
  decisionModel = "";
  /** Tool gate: the judge re-checks, once per round of tool calls, which of the proposed
   *  tools the user's latest message actually asks for. A small model offered tools
   *  re-runs the previous turn's tool for any vague follow-up ("prova" after an
   *  interrupted answer → get_datetime), and no wording of the system prompt stops it.
   *  Judge failures let every call through (never block an action on a hiccup).
   *  The read-only skill tools (`read_skill`, `list_skills`) are never judged: they load
   *  context and act on nothing, while the `run_command` using them is gated as usual. */
  toolGate = true;

  // ── barge-in / echo handling ──
  bargeIn = true;
  bargeVadThreshold = 0.7;
  bargeMinMs = 250;
  bargeConfirmWords = 3;
  /** CHO-1448: while a barge-in holds the assistant paused, this much user VAD speech
   *  (`Utterance.speechMs` — accumulated frames ≥ vadEndThreshold, not wall-clock) cancels
   *  the old reply outright, even when the echo guard flags every partial (a barge
   *  utterance always sits in the echo window). A long talk-over is a real interruption.
   *  0 disables the rule — only the word-based confirmation (bargeConfirmWords) remains. */
  bargeTalkOverMs = 1200;
  echoOverlap = 0.6;
  halfDuplex = false;

  // ── skills (SKILL.md packages; the user activates them in the UI, they reach the
  //    context only through the prompt addendum + the list_skills / read_skill tools) ──
  /** pi's own folder by default, so one skill set serves both legs. `~` is expanded. */
  skillsDir = path.join(os.homedir(), ".pi", "agent", "skills");

  // ── image generation (CHO-1527: ComfyUI + Qwen-Image on the GPU host, over /ws) ──
  /** Master switch (`IMAGE_GEN_ENABLED`): off → every `image_request` answers `disabled`
   *  (the stored images stay listable/gettable), and nothing is spawned. */
  imageGenEnabled = true;
  /** The ComfyUI checkout on the GPU host (`COMFY_DIR`); empty → `~/ai/comfyui`.
   *  A leading `~` is expanded — see `comfyDirResolved`. */
  comfyDir = "";
  comfyPort = 8188;
  /** The Qwen-Image-2.1 pipeline files, as ComfyUI's loaders name them (INT8 safetensors
   *  only: the GGUF loader does not support the `qwen_image21` architecture). */
  comfyClipModel = "qwen3vl_8b_int8_convrot.safetensors";
  comfyVaeModel = "qwen_image_2.1_vae_bf16.safetensors";
  comfyUnetModel = "qwen-image-2.1-step90000-INT8-ConvRot-comfy.safetensors";
  comfyLoraModel = "chatrlabs-omni-turbo-8step-fp32.safetensors";
  /** The GPU-lock wrapper every render runs under (`gpu-run -w …`), resolved in PATH. */
  gpuRunCmd = "gpu-run";
  /** `gpu-run -w`: how long a render may wait for the GPU lock before `lock_timeout`. */
  imageLockWaitS = 300;
  /** Lock-line → PNG deadline: past it the job fails `render_timeout` and is stopped. */
  imageRenderTimeoutS = 300;
  /** A call counts as active while mic frames arrived within this window (the app keeps
   *  streaming zero frames for the whole call, CHO-1424) — `image_request` then answers
   *  `call_active` instead of unloading the LLM mid-call. */
  imageCallIdleMs = 5000;

  // ── misc ──
  /** UI language (`LOCALE`): `it` or `en`. It drives every user-visible string — the
   *  page, the event lines, the spoken sentences, a tool's result (the card shows it).
   *  Written as a POSIX locale (`it_IT.UTF-8`) the base language wins; anything unknown
   *  falls back to English. `it` is the default, the language the app was written in. */
  locale: Locale = "it";
  /** Keep the conversation across restarts: the transcript, the model's history and the
   *  ⟲ checkpoint ids are written to `<DATA_DIR>/chat.json` (0 = always start empty). */
  chatPersist = true;
  systemPromptFile = path.join(ROOT, "prompts", "system.txt");
  decisionPromptFile = path.join(ROOT, "prompts", "decision.txt");
  toolGatePromptFile = path.join(ROOT, "prompts", "tool-gate.txt");
  dataDir = path.join(ROOT, "data");
  debug = false;

  /** Models live in this repo (a real copy, never a symlink). */
  modelsDir = path.join(ROOT, "models");

  /** Where the selectable voices live (a dir of `<voice>.safetensors` files).
   *  A getter, so MODELS_DIR stays the single source of truth for the default — and
   *  TTS_LANG, since every pack ships its own `embeddings/` (same 26 voice ids). */
  get ttsVoicesDir(): string {
    return (
      this.ttsVoiceDir || path.join(this.modelsDir, "PocketTTS-GGUF", this.ttsLang, "embeddings")
    );
  }

  /** The tts2 reference-voice dir, resolved: TTS2_VOICES_DIR or `<ROOT>/assets/voices`.
   *  A getter for the same reason as `ttsVoicesDir` — and so `fromEnv()` only ever sees
   *  the raw `tts2VoicesDir` string. */
  get tts2VoicesDirResolved(): string {
    const d = this.tts2VoicesDir.trim();
    return d ? path.resolve(ROOT, d) : path.join(ROOT, "assets", "voices");
  }

  /** The ComfyUI checkout, resolved: COMFY_DIR (a leading `~` expanded) or `~/ai/comfyui`.
   *  A getter, so `fromEnv()` only ever sees the raw `comfyDir` string. */
  get comfyDirResolved(): string {
    const d = this.comfyDir.trim();
    if (!d) return path.join(os.homedir(), "ai", "comfyui");
    if (d === "~") return os.homedir();
    if (d.startsWith("~/")) return path.join(os.homedir(), d.slice(2));
    return d;
  }

  static fromEnv(log: (msg: string) => void = console.warn): Config {
    const cfg = new Config();
    const defaults: Record<string, Default> = {};
    for (const [key, value] of Object.entries(cfg)) defaults[key] = value as Default;
    for (const [key, def] of Object.entries(defaults)) {
      const name = envName(key); // llmBaseUrl → LLM_BASE_URL
      const val = env(name, def, log);
      if (typeof def === "boolean") {
        (cfg as unknown as Record<string, Default>)[key] = val as boolean;
      } else if (typeof def === "number") {
        (cfg as unknown as Record<string, Default>)[key] = clampNumeric(key, val as number, log);
      } else {
        (cfg as unknown as Record<string, Default>)[key] = String(val);
      }
    }
    // The enum modes get the one check their consumers cannot afford to miss: every
    // non-literal value acts as "auto" in `runCommand`'s `===` dispatch (and as "always
    // ask the judge" in the turn rules), so this is the only place the typo can be caught.
    cfg.cmdMode = normalizeCmdMode(cfg.cmdMode, log);
    cfg.decisionMode = normalizeDecisionMode(cfg.decisionMode, log);
    cfg.asrMode = normalizeAsrMode(cfg.asrMode, log);
    const asr = parseAsrLanguage(cfg.asrLanguage);
    if (asr === null) {
      log(`⚠ ASR_LANGUAGE=${cfg.asrLanguage} is none of ${asrLanguageList()} — using auto-detect`);
      cfg.asrLanguage = "";
    } else cfg.asrLanguage = asr;
    // Voxtral has no Thai/Japanese: in streaming mode the pick is *kept* (offline mode
    // honours it) but streams as auto-detect — say so once, here at startup, and once
    // per change in web.ts, not silently per utterance.
    if (cfg.asrMode === "streaming" && (cfg.asrLanguage === "th" || cfg.asrLanguage === "ja")) {
      log(`⚠ ASR language ${cfg.asrLanguage} is only honoured in ASR_MODE=offline — sending auto`);
    }
    // A typo'd pack name silently serves no GGUF (the audio server starts with an
    // unknown `language`, the voices dir resolves to nothing). Named packs only; a
    // custom TTS_VOICE_DIR may want whatever it wants.
    if (!TTS_LANGS.includes(cfg.ttsLang as (typeof TTS_LANGS)[number])) {
      log(
        `⚠ TTS_LANG=${cfg.ttsLang} is none of ${TTS_LANGS.join("|")} — ` +
          `set TTS_VOICE_DIR if the pack under <MODELS_DIR>/PocketTTS-GGUF/custom/ is yours`,
      );
    }
    // PI_MODEL is also pi's *own* ambient variable: a bare "name" next to PI_PROVIDER must
    // not hijack ours (ours is always the full "provider/id").
    if (cfg.piModel && !cfg.piModel.includes("/")) cfg.piModel = PI_DEFAULT_MODEL;
    // The .env default of the chat model, captured before SettingsStore.apply() may
    // override `llmModel` with a saved pick (a `declare`d field: the loop above never saw it).
    cfg.llmModelDefault = cfg.llmModel;
    // LOCALE may be `it_IT.UTF-8` and may be junk: `locale` is one of ours either way
    cfg.locale = normalizeLocale(cfg.locale);
    return cfg;
  }
}
