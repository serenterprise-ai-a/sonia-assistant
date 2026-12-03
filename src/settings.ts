/**
 * `data/settings.json` — the handful of knobs the UI settings drawer changes at runtime,
 * remembered across restarts.
 *
 * `Config.fromEnv()` is the environment-derived baseline and stays the source of truth
 * for everything that is *not* a drawer switch. The drawer only ever overrides seven of its
 * fields (half-duplex, barge-in, the two mode selects, the pi/API leg, thinking, the ASR
 * spoken language; precedence: settings.json, else .env ASR_LANGUAGE, else auto), and
 * those overrides used to be lost on restart: the drawer wrote straight into the live
 * `Config`, nothing persisted them, and the next process came back on the `.env` value.
 * An eighth key, `llmModel`, is the chat model the user explicitly picked in the app —
 * it is *not* one of the drawer's toggles: only a successful `selectModel` writes it
 * (see `pickedModel`), and picking the `.env` default removes it again.
 *
 * Every runtime write now goes through this store, which is the one place that knows
 * *which* fields are runtime-overridable — so `Config` stays honest about what the
 * environment owns, and the ws handler's effects are visible in one small module.
 */

import fs from "node:fs";
import path from "node:path";
import {
  type AsrLanguage,
  type CmdMode,
  type Config,
  type DecisionMode,
  normalizeCmdMode,
  normalizeDecisionMode,
  parseAsrLanguage,
} from "./config";
import { writeJsonAtomic } from "./util";

/** The `Config` fields the settings drawer may override — and only those. */
export type RuntimeSettings = {
  halfDuplex: boolean;
  bargeIn: boolean;
  decisionMode: DecisionMode;
  cmdMode: CmdMode;
  llmViaPi: boolean;
  llmDisableThinking: boolean;
  asrLanguage: AsrLanguage;
  /** The chat model the user explicitly picked (`config.llm_model`); absent = follow `.env`. */
  llmModel?: string;
};

const BOOL_KEYS = ["halfDuplex", "bargeIn", "llmViaPi", "llmDisableThinking"] as const;

/** The current value of every runtime knob, as the store persists it. */
export function captureSettings(cfg: Config): RuntimeSettings {
  return {
    halfDuplex: cfg.halfDuplex,
    bargeIn: cfg.bargeIn,
    decisionMode: cfg.decisionMode,
    cmdMode: cfg.cmdMode,
    llmViaPi: cfg.llmViaPi,
    llmDisableThinking: cfg.llmDisableThinking,
    asrLanguage: parseAsrLanguage(cfg.asrLanguage) ?? "",
  };
}

export class SettingsStore {
  constructor(readonly file: string) {}

  /**
   * The stored overrides. Anything unreadable (no file yet, hand-edited garbage, an older
   * shape) yields none of them: an empty settings object beats a startup crash, exactly
   * as `skills.json` and `chat.json` treat their own file.
   */
  load(): Partial<RuntimeSettings> {
    let data: unknown;
    try {
      data = JSON.parse(fs.readFileSync(this.file, "utf-8"));
    } catch {
      return {};
    }
    const obj = data as Record<string, unknown> | null;
    if (typeof obj !== "object" || obj === null) return {};
    const out: Partial<RuntimeSettings> = {};
    for (const key of BOOL_KEYS) {
      if (typeof obj[key] === "boolean") out[key] = obj[key] as boolean;
    }
    if (typeof obj.decisionMode === "string")
      out.decisionMode = normalizeDecisionMode(obj.decisionMode, () => {});
    if (typeof obj.cmdMode === "string") out.cmdMode = normalizeCmdMode(obj.cmdMode, () => {});
    const lang = parseAsrLanguage(obj.asrLanguage);
    if (lang !== null) out.asrLanguage = lang;
    if (typeof obj.llmModel === "string" && obj.llmModel.trim()) out.llmModel = obj.llmModel;
    return out;
  }

  /**
   * Apply the stored overrides to `cfg` — call this *before* the `Harness` reads them, so
   * a restart resumes on the settings the user last picked rather than on `.env`.
   */
  apply(cfg: Config): void {
    const s = this.load();
    if (typeof s.halfDuplex === "boolean") cfg.halfDuplex = s.halfDuplex;
    if (typeof s.bargeIn === "boolean") cfg.bargeIn = s.bargeIn;
    if (s.decisionMode !== undefined) cfg.decisionMode = s.decisionMode;
    if (s.cmdMode !== undefined) cfg.cmdMode = s.cmdMode;
    if (s.asrLanguage !== undefined) cfg.asrLanguage = s.asrLanguage;
    if (typeof s.llmViaPi === "boolean") cfg.llmViaPi = s.llmViaPi;
    if (typeof s.llmDisableThinking === "boolean") cfg.llmDisableThinking = s.llmDisableThinking;
    if (s.llmModel !== undefined) {
      this.pickedModel = s.llmModel;
      cfg.llmModel = s.llmModel;
    }
  }

  /**
   * The chat model the user explicitly picked in the app (`config.llm_model`), as last
   * persisted — `null` = follow `.env`'s `LLM_MODEL`. This, never the live `cfg.llmModel`,
   * is what `save()` writes: a drawer toggle must not turn the *current* model (possibly
   * the `.env` default itself) into a stored override that shadows a later `.env` edit.
   */
  pickedModel: string | null = null;

  /**
   * Record the user's model pick and persist it. A pick equal to the `.env` default
   * (`cfg.llmModelDefault`) *removes* the key instead, so `.env` stays the default;
   * `null` forgets the pick (a saved model that is no longer installed).
   */
  setPickedModel(cfg: Config, id: string | null): void {
    this.pickedModel = id && id !== cfg.llmModelDefault ? id : null;
    this.save(cfg);
  }

  /**
   * Persist the current snapshot. Best-effort on purpose: a read-only `data/` must cost a
   * silently-unremembered setting, never the turn the user is in the middle of.
   */
  save(cfg: Config): void {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      // local patch: keep the keys this store does not own (`location`, set by voice)
      const next: Record<string, unknown> = { ...readRaw(this.file), ...captureSettings(cfg) };
      if (this.pickedModel) next.llmModel = this.pickedModel;
      else delete next.llmModel;
      writeJsonAtomic(this.file, next, 1);
    } catch {
      /* the setting holds for this session; the file survives as it was */
    }
  }
}

// ── local patch (sr-zh-1, 2026-11-26): the user's location ─────────────────────────────
// Lives in the same `data/settings.json` under `location`; `set_user_location` writes it,
// the system prompt, `get_weather` and `get_datetime` read it.

export type UserLocation = {
  city: string;
  country: string;
  timezone: string;
  lat: number;
  lon: number;
};

/** Default location when none is saved (data/settings.json `location`). */
export const DEFAULT_LOCATION: UserLocation = {
  city: "Bangkok",
  country: "Thailand",
  timezone: "Asia/Bangkok",
  lat: 13.75398,
  lon: 100.50144,
};

function readRaw(file: string): Record<string, unknown> {
  try {
    const v: unknown = JSON.parse(fs.readFileSync(file, "utf-8"));
    return typeof v === "object" && v !== null && !Array.isArray(v)
      ? (v as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function validTimezone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** The saved location, or the default when none (or an unusable one) is stored. */
export function loadLocation(file: string): UserLocation {
  const l = readRaw(file).location as Record<string, unknown> | undefined;
  if (
    l &&
    typeof l.city === "string" &&
    l.city.trim() &&
    typeof l.lat === "number" &&
    typeof l.lon === "number" &&
    Number.isFinite(l.lat) &&
    Number.isFinite(l.lon) &&
    typeof l.timezone === "string" &&
    validTimezone(l.timezone)
  ) {
    return {
      city: l.city,
      country: typeof l.country === "string" ? l.country : "",
      timezone: l.timezone,
      lat: l.lat,
      lon: l.lon,
    };
  }
  return { ...DEFAULT_LOCATION };
}

/** Persist the location, keeping every other key of the file as it is. */
export function saveLocation(file: string, loc: UserLocation): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeJsonAtomic(file, { ...readRaw(file), location: loc }, 1);
}

/** Free-text personal context for the prompt (data/settings.json `userNote`); empty when unset. */
export function userNote(file: string): string {
  const v = readRaw(file).userNote;
  return typeof v === "string" ? v.trim() : "";
}
