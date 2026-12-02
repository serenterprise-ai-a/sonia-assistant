/**
 * CHO-1448: a long talk-over cancels the old reply — never "she finished the old answer
 * over the user's question" (sr-zh-1, 29 Nov 18:23). Drives the real `processFrame` /
 * `finishTurn` loop with a stubbed VAD (no Silero model, see CHO-1442), a stubbed player,
 * a stubbed Smart Turn and a stubbed transcript on the loop's own seams — exactly the
 * pattern of harness-frames.test.ts, minus the ONNX model.
 *
 * Frame accounting: 32 ms per frame. A barge utterance opens after bargeMinMs (250 ms)
 * of VAD ≥ bargeVadThreshold; from then on `u.speechMs` grows 32 ms per frame with
 * p ≥ vadEndThreshold, so 38 speech frames cross the default bargeTalkOverMs (1200 ms).
 */

import { describe, expect, test } from "bun:test";
import { Config } from "../../src/config";
import { Harness } from "../../src/harness/harness";
import { sleep } from "../../src/util";

/** One 32 ms frame of 16 kHz int16 audio; the stubbed VAD never looks at the bytes. */
const FRAME = new Uint8Array(512 * 2);

type StubVad = { p: number; process: (frame: Uint8Array) => Promise<number>; reset: () => void };

type StubPlayer = {
  audible: boolean;
  paused: boolean;
  queue: unknown[];
  pauses: number;
  resumes: number;
  flushes: number;
  pause: () => void;
  resume: () => void;
  flush: () => void;
};

function stubPlayer(): StubPlayer {
  const p: StubPlayer = {
    audible: true, // Sonia is mid-answer when the user talks over her
    paused: false,
    queue: [],
    pauses: 0,
    resumes: 0,
    flushes: 0,
    pause() {
      p.pauses += 1;
      p.paused = true;
    },
    resume() {
      p.resumes += 1;
      p.paused = false;
    },
    flush() {
      p.flushes += 1;
      p.queue.length = 0;
      p.paused = false;
    },
  };
  return p;
}

type Ctx = {
  a: Harness;
  vad: StubVad;
  player: StubPlayer;
  cancelled: boolean[];
  logs: string[];
  responses: string[];
  /** Pump `frames` frames at VAD probability `p`. */
  drive: (p: number, frames: number) => Promise<void>;
};

function makeHarness(opts: {
  talkOverMs?: number;
  partial?: string;
  finalText?: string;
  spoken?: string[];
}): Ctx {
  const cfg = new Config();
  cfg.locale = "en"; // the history marker assertion pins the English wording
  if (opts.talkOverMs !== undefined) cfg.bargeTalkOverMs = opts.talkOverMs;
  const a = new Harness(cfg, null, "null"); // no start(): no sockets, no loops

  const player = stubPlayer();
  (a as unknown as { player: unknown }).player = player;
  const vad: StubVad = { p: 0, process: async () => vad.p, reset: () => {} };
  (a as unknown as { vad: unknown }).vad = vad;
  (a as unknown as { turn: unknown }).turn = { probability: async () => 0.99 };

  const cancelled: boolean[] = [];
  const origCancel = a.cancelResponse.bind(a);
  (a as unknown as { cancelResponse: (i: boolean, d?: boolean) => void }).cancelResponse = (
    interrupted: boolean,
    dropUser?: boolean,
  ) => {
    cancelled.push(interrupted);
    origCancel(interrupted, dropUser);
  };

  const logs: string[] = [];
  a.log = (m: string) => {
    logs.push(m);
  };

  const responses: string[] = [];
  (
    a as unknown as { startResponse: (text: string, t: number, info?: string) => void }
  ).startResponse = (text: string) => {
    responses.push(text);
    a.setState("thinking"); // the real one would stream the LLM; here: stay thinking
  };

  // The answer the user talks over: alive, already producing audio.
  const spoken = opts.spoken ?? ["Ich prüfe das Wetter auf dem Titlis"];
  (a as unknown as { resp: unknown }).resp = {
    userText: "Wie ist das Wetter auf dem Titlis",
    tUserDone: 0,
    controller: new AbortController(),
    task: null,
    spoken,
    fullText: spoken.join(" "),
    audioStarted: true,
    generationDone: false,
    historyIndex: null,
    userIndex: null,
    tFirstToken: null,
    denied: new Map(),
    gateAllowed: new Set(),
  };

  // The transcript stub is rented in right after the real startUtterance ran, on the same
  // seam harness-frames.test.ts uses (the real LiveTranscription fails calmly offline).
  const h = a as unknown as { startUtterance: (t: number) => void };
  h.startUtterance = (t: number) => {
    (Harness.prototype.startUtterance as (t: number) => void).call(a, t);
    const u = a.utt as unknown as { asr: unknown; partial: string };
    u.asr = {
      send: () => {},
      open: async () => {},
      abort: () => {},
      finish: async (_pad?: number, _timeout?: number, _signal?: AbortSignal) =>
        opts.finalText ?? "",
    };
    u.partial = opts.partial ?? "";
  };

  let tMs = 0;
  const drive = async (p: number, frames: number): Promise<void> => {
    vad.p = p;
    for (let i = 0; i < frames; i++) {
      await a.processFrame(FRAME, (tMs += 32) / 1000);
    }
  };

  return { a, vad, player, cancelled, logs, responses, drive };
}

async function waitFor(cond: () => boolean, ms = 3000): Promise<void> {
  for (let i = 0; i < ms / 20; i++) {
    if (cond()) return;
    await sleep(20);
  }
}

const log = (ctx: Ctx, needle: string): boolean => ctx.logs.some((l) => l.includes(needle));

describe("barge-in: long talk-over cancels the old reply (CHO-1448)", () => {
  test("talk-over > 1.2 s with an empty partial cancels before the turn end", async () => {
    const ctx = makeHarness({ partial: "" });
    await ctx.drive(0.9, 48); // 8 frames open the utterance, 40 × 32 ms = 1280 ms of speech

    expect(ctx.a.utt?.barge, "the utterance must be a barge").toBe(true);
    expect(ctx.cancelled).toEqual([true]);
    expect(ctx.cancelled[0], "cancelResponse(interrupted=true)").toBe(true);
    expect(log(ctx, "✋ interrupted by user (long talk-over)")).toBe(true);
    expect(ctx.player.resumes, "a cancel must never resume").toBe(0);
    expect(ctx.player.flushes).toBe(1);
    expect(ctx.player.queue).toHaveLength(0);
    expect(ctx.a.resp).toBeNull();

    // history: only the spoken part, marked interrupted — the unspoken rest is gone
    const last = ctx.a.history[ctx.a.history.length - 1];
    expect(last?.role).toBe("assistant");
    expect(last?.content).toBe("Ich prüfe das Wetter auf dem Titlis … [interrupted by the user]");
  });

  test("an echo-flagged partial no longer suppresses the cancel", async () => {
    // "Thanks for watching." is on the echo guard's hallucination list: the old early
    // return in checkBargeConfirm suppressed every confirmation for the whole utterance.
    const ctx = makeHarness({ partial: "Thanks for watching." });
    await ctx.drive(0.9, 30); // 22 counted frames = 704 ms: below the threshold, shielded
    expect(ctx.cancelled).toEqual([]);
    await ctx.drive(0.9, 18); // 40 counted frames = 1280 ms: the talk-over fires
    expect(ctx.cancelled).toEqual([true]);
    expect(log(ctx, "✋ interrupted by user (long talk-over): «Thanks for watching.»")).toBe(true);
    expect(ctx.player.resumes).toBe(0);
  });

  test("a short talk-over ending in «mhm» still resumes the reply (unchanged)", async () => {
    const ctx = makeHarness({ partial: "mhm", finalText: "mhm" });
    await ctx.drive(0.9, 20); // 12 counted frames = 384 ms of speech — under 1200
    expect(ctx.cancelled).toEqual([]);
    await ctx.drive(0, 40); // silence: Smart Turn (0.99) ends the turn
    await waitFor(() => ctx.player.resumes > 0 || ctx.cancelled.length > 0);

    expect(ctx.cancelled).toEqual([]);
    expect(ctx.player.resumes).toBe(1);
    expect(log(ctx, "▶ resuming")).toBe(true);
    expect(log(ctx, "long talk-over")).toBe(false);
  });

  test("a real question at turn end cancels the old reply and starts the new response", async () => {
    const question = "Warum redest du noch immer weiter wenn ich unterbrochen habe";
    const ctx = makeHarness({ partial: "warum redest", finalText: question });
    await ctx.drive(0.9, 20); // 384 ms of speech, a 2-word partial: mid-turn stays quiet
    expect(ctx.cancelled).toEqual([]);
    await ctx.drive(0, 40);
    await waitFor(() => ctx.responses.length > 0 || ctx.cancelled.length > 0);

    expect(ctx.cancelled).toEqual([true]);
    expect(ctx.responses).toEqual([question]);
    expect(ctx.player.resumes, "a real question must never resume the old reply").toBe(0);
  });

  test("incident replay: talk-over cancels mid-utterance, the question then starts a new reply", async () => {
    const question = "Warum redest du noch immer weiter wenn ich schon lange unterbrochen habe";
    const ctx = makeHarness({ partial: "mhm", finalText: question });
    await ctx.drive(0.9, 48); // the talk-over cancels at ~1.2 s, like 18:23:09 → 18:23:26
    expect(ctx.cancelled).toEqual([true]);
    await ctx.drive(0, 40);
    await waitFor(() => ctx.responses.length > 0);

    expect(ctx.responses).toEqual([question]);
    expect(ctx.player.resumes).toBe(0);
  });
});

describe("barge-in: turn end after a talk-over (rule 4)", () => {
  // A talk-over whose mid-utterance cancel never fired (e.g. the reply sat in a tool
  // round, or a command approval suppressed the frame-loop check) must still land as an
  // interrupt at turn end — never as a backchannel/echo resume. The disabled
  // checkBargeConfirm simulates "(1) did not fire" while u.speechMs keeps counting.
  function noMidTurnCancel(ctx: Ctx): void {
    (ctx.a as unknown as { checkBargeConfirm: (u: unknown) => void }).checkBargeConfirm = () => {};
  }

  test("final ASR text empty → cancel, never resume", async () => {
    const ctx = makeHarness({ partial: "", finalText: "" });
    noMidTurnCancel(ctx);
    await ctx.drive(0.9, 48); // 1280 ms of speech, nothing cancels mid-turn
    expect(ctx.cancelled).toEqual([]);
    await ctx.drive(0, 40);
    await waitFor(() => ctx.cancelled.length > 0 || ctx.player.resumes > 0);

    expect(ctx.cancelled).toEqual([true]);
    expect(ctx.player.resumes).toBe(0);
    expect(log(ctx, "✋ interrupted by user (long talk-over)")).toBe(true);
  });

  test("final text reads as echo → cancel, never resume", async () => {
    // "wetter titlis" is word-for-word the spoken reply: bargeVerdict scores it
    // resume-echo — only the talk-over override turns it into an interrupt.
    const ctx = makeHarness({ partial: "", finalText: "wetter titlis" });
    noMidTurnCancel(ctx);
    await ctx.drive(0.9, 48);
    await ctx.drive(0, 40);
    await waitFor(() => ctx.cancelled.length > 0 || ctx.player.resumes > 0);

    expect(ctx.cancelled).toEqual([true]);
    expect(ctx.player.resumes).toBe(0);
    expect(log(ctx, "🔁 echo dropped")).toBe(false);
    expect(log(ctx, "✋ interrupted by user (long talk-over)")).toBe(true);
  });
});

describe("barge-in: bargeTalkOverMs = 0 disables the talk-over rule", () => {
  test("long speech with «mhm» resumes at turn end, as before", async () => {
    const ctx = makeHarness({ talkOverMs: 0, partial: "mhm", finalText: "mhm" });
    await ctx.drive(0.9, 60); // 52 counted frames = 1664 ms — would fire with the default
    expect(ctx.cancelled).toEqual([]);
    await ctx.drive(0, 40);
    await waitFor(() => ctx.player.resumes > 0 || ctx.cancelled.length > 0);

    expect(ctx.cancelled).toEqual([]);
    expect(ctx.player.resumes).toBe(1);
    expect(log(ctx, "long talk-over")).toBe(false);
  });

  test("the word-based confirmation still cancels", async () => {
    const ctx = makeHarness({ talkOverMs: 0, partial: "bitte antworte mir jetzt" });
    await ctx.drive(0.9, 12); // 4 real words ≥ bargeConfirmWords → cancel mid-utterance
    expect(ctx.cancelled).toEqual([true]);
    expect(log(ctx, "✋ interrupted by user: «bitte antworte mir jetzt»")).toBe(true);
  });
});
