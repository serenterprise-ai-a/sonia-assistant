/**
 * The `/ws` JSON protocol, typed.
 *
 * Two directions:
 *  - ServerEvent  : harness → browser (text frames; audio is binary frames)
 *  - ClientCommand: browser → harness (text frames)
 *
 * Derived from every `emit()` / `_send_json()` call in `src/harness/`, `src/web.ts`,
 * `src/tools.ts` and the `switch (ev.type)` in `static/index.html` (the UI that consumes
 * them) — keep both sides in sync: a `ServerEvent.type` without its `case` is silently
 * dropped by the UI.
 */

// ── shared shapes ──────────────────────────────────────────────────────────

export type StateName =
  | "listening"
  | "user"
  | "thinking"
  | "speaking"
  | "confirm"
  | "paused"
  | "offline";

/**
 * One line of the transcript as the `hello` (and every `chat_rewound`) hands it over.
 *
 * `id` is the **checkpoint** the ⟲ button on that line points at: a handle the page can
 * send back (`{type:"rewind", id}`) to say "cut the conversation here". It is minted per
 * history message by the harness and is *not* the message's index — indexes shift under
 * the page's feet (`fitHistory` drops the oldest turn), an id never does. Tool calls and
 * their results are never in this list: a `tool_calls` payload must not leak into the
 * transcript.
 */
export type HistoryMessage = {
  role: "user" | "assistant" | "system" | "tool";
  content: string;
  /** Checkpoint handle (`Assistant.rewindTo`); absent when the harness has none to give. */
  id?: number;
};

/** A skill as the UI renders it (checkbox list in the settings drawer). */
export type SkillInfo = { name: string; description: string; active: boolean };

/**
 * The banner above the chat: a timer still to ring, a command still running, a watch
 * still checking — the things the harness started and the user may want to stop.
 *
 * `due_in_ms` is *relative to the moment the frame is received*, never an absolute
 * timestamp: the browser then counts it down on its own clock, so a page whose clock
 * differs from the server's still shows the right number (and a reload re-sends it).
 */
export type TaskInfo = {
  /** Unique while it lives (`timer-1`, `cmd-3`): what a `task_cancel` refers to. */
  id: string;
  kind: "timer" | "command" | "watch";
  /** What the chip says: the timer's label, the command line itself, the watch's name. */
  label: string;
  /** ms until it ends by itself (rings / hits the command timeout / checks again); none =
   *  no deadline. A watch counts down to its NEXT check, so its chip is never stuck. */
  due_in_ms?: number;
};

/**
 * One entry of the model picker's catalog (`models.catalog`): a chat-capable LLM the app
 * may switch to. `id` is the exact Ollama model name — what `config.llm_model` sends back.
 */
export type LlmModelInfo = {
  id: string;
  /** Friendly name, e.g. "Qwen3 30B (fast)", "Qwen3.6 27B · uncensored". */
  label: string;
  /** Ollama `/api/tags` `size` / 1e9, rounded to 1 decimal; null when unknown. */
  size_gb: number | null;
  /** The id says abliterated/uncensored (`/abliterated|uncensored/i`). */
  uncensored: boolean;
  /** Ollama `/api/show` capabilities include "thinking". */
  thinking: boolean;
};

export type HelloConfig = {
  half_duplex: boolean;
  barge_in: boolean;
  decision_mode: "off" | "auto" | "always";
  cmd_mode: "off" | "ask" | "auto";
  /** Spoken-language hint for the ASR: "" = auto-detect, else en|de|fr|it|es. */
  asr_language: string;
  llm_via_pi: boolean;
  thinking: boolean;
};

// ── image generation (CHO-1527: ComfyUI on the GPU host, outside the voice call) ──

/** The three render sizes `image_request` accepts (width×height). */
export type ImageSize = "1024x1024" | "1024x1536" | "1536x1024";

/** Why an `image_status` of `error` happened — the app keys its error UI off this. */
export type ImageErrorCode =
  | "invalid_request"
  | "disabled"
  | "call_active"
  | "queue_full"
  | "lock_timeout"
  | "render_timeout"
  | "comfy_failed"
  | "not_found";

/** One stored image's metadata: the `image_list` rows, the `image_result` fields. */
export type ImageMeta = {
  /** Server-generated (`img-<yyyyMMdd-HHmmss>-<6 hex>`), never the client's request id. */
  image_id: string;
  prompt: string;
  seed: number;
  width: number;
  height: number;
  /** Render wall time (lock held → PNG saved), one decimal. */
  seconds: number;
  /** ISO-8601 UTC. */
  created_at: string;
};

// ── server → browser ───────────────────────────────────────────────────────

export type ServerEvent =
  | {
      type: "hello";
      rate: number;
      model: string;
      voice: string;
      /** The voices the TTS pack ships — the settings drawer's selector. */
      voices: string[];
      state: StateName;
      history: HistoryMessage[];
      models: string[];
      config: HelloConfig;
      /** Context meter (tokens used / n_ctx) so the header bar is right from the first frame. */
      context: { used: number; total: number };
      pending_command: { id: number; command: string } | null;
      /** The banner over the chat, as it stands when this page connects. */
      tasks: TaskInfo[];
      /** Skills found in SKILLS_DIR, with the user's active/inactive choice. */
      skills_dir: string;
      skills: SkillInfo[];
      /** Local image generation (CHO-1527): the app shows its "Image" mode only when
       *  true. Computed once at startup (IMAGE_GEN_ENABLED + gpu-run + ComfyUI present);
       *  when false, `image_request` answers `disabled` while `image_list`/`image_get`
       *  keep working on the stored images. */
      image_gen: boolean;
    }
  | { type: "state"; state: StateName }
  | { type: "partial"; text: string }
  /** `id` = the checkpoint of the history line this text became (none if it never did,
   *  e.g. an answer given to a pending command approval). */
  | { type: "user"; text: string; info?: string; id?: number }
  | { type: "reasoning"; text: string } // 💭 thinking delta → collapsed block in the UI
  | { type: "assistant"; text: string }
  /** The line is in the history now: `id` is its checkpoint (what ⟲ on it points at). */
  | { type: "assistant_done"; text: string; id?: number }
  | { type: "assistant_cancel" }
  | { type: "latency"; first_token_ms: number; first_audio_ms: number }
  | { type: "context"; used: number; total: number } // context bar: tokens used / n_ctx
  | { type: "flush" }
  | { type: "playback"; action: "pause" | "resume" }
  | { type: "chat_reset" } // 🧹 ack: everything sent before this belongs to the erased chat
  /**
   * Another window opened the app and took the single client slot: this page is now a
   * spectator — the server is about to close it, it must stop reconnecting (or the two
   * windows would kick each other every 1.5 s forever) and say so instead of leaving a
   * text box that quietly goes nowhere.
   */
  | { type: "session_taken" }
  /**
   * ⟲ ack for `{type:"rewind"}`: `ok=false` = that checkpoint is not in the history
   * (stale page, or the turn was trimmed away) and nothing was touched. `history` is the
   * transcript as the server really kept it — the page cuts its own DOM from the first
   * line missing from it, so the two stay in step whatever had been rendered.
   */
  | { type: "chat_rewound"; ok: boolean; history: HistoryMessage[] }
  /** The settings drawer's long-term-memory row: how many exchanges the archive holds;
   *  `cleared` answers a `memory_clear` (how many were just deleted, count is then 0). */
  | { type: "memory"; count: number; cleared?: number }
  | { type: "event"; text: string }
  | { type: "tasks"; tasks: TaskInfo[] } // the banner: sent whole, on every change
  | ToolEvent
  | { type: "command_request"; id: number; command: string; reason?: string }
  | { type: "command_resolved"; id: number }
  | { type: "command_start"; id: number; command: string; auto: boolean }
  | { type: "command_result"; id: number; command: string; status: string; output: string }
  | {
      type: "models";
      models: string[];
      current: string;
      via_pi?: boolean;
      /** Chat-capable LLMs the app may switch to (API leg only). Absent on the pi leg and on older servers. */
      catalog?: LlmModelInfo[];
    }
  | { type: "voices"; voices: string[]; current: string; rate?: number } // voice selector
  | { type: "skills"; dir: string; skills: SkillInfo[] } // rescan / after a toggle
  | { type: "model_loading"; model: string }
  | { type: "model_ready"; model: string; seconds: number }
  | { type: "model_error"; model: string; current: string; error: string }
  /**
   * Progress of one `image_request` (CHO-1527). Order for a successful request:
   * `queued` (immediately, even when it starts right away) → `generating` (the GPU lock
   * is held) → `image_result` → `done`. On failure the terminal event is `error` with
   * `code` + a localized `reason`, and no `image_result` follows. Exactly one terminal
   * status (`done` | `error`) per accepted or refused request id.
   *
   * `position` rides `queued` (1 = next in line); `reason` on `queued` may say what the
   * GPU is waiting for. `id` is the request's correlation id, or the `image_id` for the
   * `not_found` answer to an `image_get`.
   */
  | {
      type: "image_status";
      id: string;
      status: "queued" | "generating" | "done" | "error";
      code?: ImageErrorCode;
      reason?: string;
      position?: number;
    }
  /**
   * The rendered PNG (or a stored one, answering `image_get`): `data` is the base64 of
   * the file exactly as ComfyUI wrote it. `id` echoes the request's correlation id (for
   * `image_get` it echoes the `image_id`); `image_id` names the stored file.
   */
  | ({ type: "image_result"; id: string; mime: "image/png"; data: string } & ImageMeta)
  /** Answer to `image_list`: metadata only, newest first. */
  | { type: "image_list"; images: ImageMeta[] };

/** A tool call (harness' own or pi's) rendered as a collapsible card. */
export type ToolEvent = {
  type: "tool";
  phase: "start" | "end";
  origin: "harness" | "pi" | string;
  id: string;
  tool: string;
  summary?: string;
  args?: unknown;
  result?: string;
  info?: string;
  error?: boolean;
  /** Refused by the tool gate (guardrail), never executed — not a success, not an error. */
  blocked?: boolean;
};

// ── browser → server ───────────────────────────────────────────────────────

export type ClientCommand =
  | { type: "text"; text: string }
  | { type: "reset" }
  /** ⟲ keep this history message and everything before it, drop the rest (`hello` ids). */
  | { type: "rewind"; id: number }
  | { type: "stop" }
  | { type: "approve"; id: number; ok: boolean }
  | { type: "model"; model: string }
  | { type: "models_refresh"; force?: boolean }
  | { type: "skills_refresh" } // rescan SKILLS_DIR (a skill may have been installed)
  | { type: "memory_info" } // the drawer's memory row wants the stored-exchanges count
  | { type: "memory_clear" } // "Clear long-term memory" (the page confirmed already)
  | { type: "task_cancel"; id: string } // ✕ on one chip of the banner
  | { type: "skills_set"; active: string[] } // the checkbox list the user just picked
  | {
      type: "config";
      half_duplex?: boolean;
      barge_in?: boolean;
      decision_mode?: "off" | "auto" | "always";
      cmd_mode?: "off" | "ask" | "auto";
      llm_via_pi?: boolean;
      thinking?: boolean;
      /** "" (auto) | en | de | fr | it | es; anything else is ignored with a warning. */
      asr_language?: string;
      /** TTS voice preset picked in the settings drawer. */
      tts_voice?: string;
      /** Chat model picked in the app's Settings: an id from `models.catalog`. */
      llm_model?: string;
    }
  /**
   * Image mode (CHO-1527): render `prompt` with the local ComfyUI. `id` is the client's
   * correlation id (1–64 chars of `[A-Za-z0-9_-]`) — never a file name; `prompt` 1–2000
   * chars after trimming; `size` one of `ImageSize` (default `"1024x1024"`). Answered by
   * `image_status`/`image_result` events (see above); refused while a call is active.
   */
  | { type: "image_request"; id: string; prompt: string; size?: ImageSize }
  /** Stored images, metadata only, newest first (`limit` default 50, clamped 1–200). */
  | { type: "image_list"; limit?: number }
  /** One stored image, answered with a full `image_result` (or `not_found`). */
  | { type: "image_get"; image_id: string };
