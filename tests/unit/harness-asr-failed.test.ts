/**
 * `finishTurn` with an offline-ASR failure (`u.asr.failed === true`, no audio.cpp, no
 * VAD model — the turn end is driven directly). The contract (CHO-1433 §4):
 *
 *   plain turn    → the canned `spoken.asrFailed` line goes to the TTS, nothing reaches
 *                   the LLM or the history, the state returns to listening;
 *   barge-in      → the live answer resumes instead of the fallback talking over it;
 *   an approval   → no fallback over the question: resume and keep waiting.
 */

import { describe, expect, test } from "bun:test";
import { Player } from "../../src/audio/player";
import { Config } from "../../src/config";
import type { ServerEvent } from "../../src/events";
import type { Response, Utterance } from "../../src/harness/assistant";
import { Harness } from "../../src/harness/harness";
import { t } from "../../src/i18n";

/** An utterance whose ASR session failed (or not), with everything else quiet. */
function fakeUtt(failed: boolean, over: Partial<Utterance> = {}): Utterance {
  return {
    gen: 1,
    asr: {
      text: "",
      tOpen: 0,
      failed,
      open: async () => {},
      send: () => {},
      finish: async () => "",
      abort: () => {},
    },
    tStart: 0,
    lastSpeech: 0,
    audio: [],
    speechMs: 0,
    pauseChecked: false,
    turnProb: null,
    decision: null,
    decisionText: "",
    listenUntil: 0,
    barge: false,
    partial: "",
    ...over,
  };
}

async function makeHarness(): Promise<{
  a: Harness;
  spoken: string[];
  events: ServerEvent[];
  finishTurn: (u: Utterance, reason: string, signal: AbortSignal) => Promise<void>;
}> {
  const cfg = new Config();
  const a = new Harness(cfg, null, "null"); // no start(): no sockets, no loops
  a.player = new Player(24_000, "", 60, "null", null);
  await a.player.start();
  const spoken: string[] = [];
  const events: ServerEvent[] = [];
  a.emit = (ev) => events.push(ev);
  (a as unknown as { tts: unknown }).tts = {
    stream: (text: string) =>
      (async function* (): AsyncGenerator<Uint8Array> {
        spoken.push(text);
        yield new Uint8Array(480); // 10 ms of audio — the player paces it out
      })(),
  };
  const finishTurn = (
    a as unknown as {
      finishTurn: (u: Utterance, reason: string, signal: AbortSignal) => Promise<void>;
    }
  ).finishTurn.bind(a);
  return { a, spoken, events, finishTurn };
}

describe("finishTurn: offline ASR failed", () => {
  test("the fallback line is spoken, nothing reaches the LLM history, state → listening", async () => {
    const { a, spoken, events, finishTurn } = await makeHarness();
    a.setState("thinking"); // what endTurn() did before spawning this finishTurn
    await finishTurn(fakeUtt(true), "silence", new AbortController().signal);

    expect(spoken).toEqual([t(a.cfg.locale, "spoken.asrFailed")]);
    expect(a.history).toEqual([]); // not an assistant message: the LLM never saw the turn
    expect(
      events.some((e) => e.type === "event" && e.text === t(a.cfg.locale, "evt.asrFailed")),
    ).toBe(true);
    expect(a.state).toBe("listening"); // the turn ended normally
  });

  test("a barge-in over a live answer resumes it instead of speaking the fallback", async () => {
    const { a, spoken, finishTurn } = await makeHarness();
    a.resp = {
      spoken: [],
      controller: new AbortController(),
    } as unknown as Response;
    a.player.pause(); // what startUtterance did when the barge-in began
    await finishTurn(fakeUtt(true, { barge: true }), "silence", new AbortController().signal);

    expect(spoken).toEqual([]); // no fallback over the answer
    expect(a.player.paused).toBe(false); // the answer resumed
    expect(a.history).toEqual([]);
  });

  test("a pending approval keeps waiting: resume, no fallback over the question", async () => {
    const { a, spoken, finishTurn } = await makeHarness();
    a.pendingApproval = { id: 1, command: "ls", resolve: () => {} };
    await finishTurn(fakeUtt(true), "silence", new AbortController().signal);

    expect(spoken).toEqual([]);
    expect(a.pendingApproval).not.toBeNull(); // still waiting for the yes/no
    expect(a.state).toBe("confirm");
    expect(a.history).toEqual([]);
  });
});
