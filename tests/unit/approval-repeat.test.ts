/**
 * A refused command is asked about once per turn — never re-asked.
 *
 * sr-zh-1, 7 Dec 06:08–06:10 UTC: the approval for a `run_command` timed out, and the
 * model re-sent the identical call eight seconds later. Sonia asked again — "May I run
 * the command you see on screen?" — and again, until TOOL_ROUNDS ran out, six spoken
 * questions for one command.
 *
 * The fix is per-turn memory (`Response.refusedCommands`): a repeat of a refused
 * command is refused without asking (no `command_request`, no spoken question, no
 * `pendingApproval`), the tool loop stops without another LLM request, and the turn
 * ends on a fixed spoken line. A new turn starts with an empty map, so "yes, run it"
 * there asks again.
 *
 * These tests pin the fixed behaviour:
 *
 *   - a timed-out approval is not re-asked: the identical call is refused, the turn
 *     ends on the "I didn't get an answer" line, and no third request is made
 *   - the same for an explicit "no", ending on "Okay, I won't run that command."
 *   - a new turn asks again (the memory is per-turn)
 *   - a *different* command in the same turn is still asked normally
 *   - text the model already spoke stays; the fixed line comes after it
 */
import { afterAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ChatMessage, StreamItem } from "../../src/clients/llm";
import { Config } from "../../src/config";
import type { ServerEvent } from "../../src/events";
import { Assistant } from "../../src/harness/assistant";
import { t } from "../../src/i18n";
import { Tools } from "../../src/tools";

type Plan = { calls?: { name: string; args: string }[]; text?: string };

/** Non-safe (it has a redirect → it asks in "ask" mode), harmless when run. */
const COMMAND = "echo cho1514 > /tmp/cho1514-approval.txt";
const COMMAND_B = "echo cho1514-b > /tmp/cho1514-approval-b.txt";
const call = (command: string): Plan => ({
  calls: [{ name: "run_command", args: JSON.stringify({ command, reason: "test" }) }],
});

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
});

/**
 * An `Assistant` wired to a scripted LLM / TTS / Player: no network, no audio, no mic.
 * `cmdMode: "ask"` and the production approve wiring (the per-turn repeat guard around
 * `requestApproval`, exactly what `start()` passes to Tools).
 */
function scripted(plans: Plan[], opts: { cmdApprovalTimeoutS?: number } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "fd-repeat-"));
  dirs.push(tmp);

  const cfg = Config.fromEnv();
  cfg.llmEnableTools = true;
  cfg.llmViaPi = false;
  cfg.toolGate = false; // the gate is a network judge: this file tests the approval loop
  cfg.locale = "it";
  cfg.asrLanguage = "it"; // no per-turn reply-language note on the wire
  if (opts.cmdApprovalTimeoutS !== undefined) cfg.cmdApprovalTimeoutS = opts.cmdApprovalTimeoutS;
  const a = new Assistant(cfg, null, "null");
  const logs: string[] = [];
  a.log = (line: string) => logs.push(line);
  a.tools = new Tools({
    dataDir: path.join(tmp, "data"),
    announce: () => {},
    cmdMode: "ask",
    history: () => a.history,
    approve: (c, r) => a["approveWithMemory"](c, r), // the same callback start() wires
  });

  const requests: ChatMessage[][] = [];
  const events: ServerEvent[] = [];
  const segments: string[] = [];
  a.emit = (ev) => events.push(ev);

  const stub = a as unknown as { llm: unknown; tts: unknown; player: unknown };
  stub.llm = {
    stream: async function* (
      messages: ChatMessage[],
      _tools: Record<string, unknown>[] | null,
    ): AsyncGenerator<StreamItem> {
      requests.push(structuredClone(messages)); // exactly what would go on the wire
      const plan = plans.shift();
      if (plan?.text) yield { kind: "text", text: plan.text };
      if (plan?.calls?.length) {
        yield {
          kind: "tool_calls",
          calls: plan.calls.map((c, i) => ({
            id: `c${requests.length}-${i}`,
            type: "function",
            function: { name: c.name, arguments: c.args },
          })),
        };
      }
    },
    resetSession: () => {},
  };
  stub.tts = { stream: async function* (): AsyncGenerator<Uint8Array> {} };
  stub.player = {
    busy: false,
    paused: false,
    audible: false,
    flush: () => {},
    beginSegment: (s: string) => segments.push(s),
    endSegment: () => {},
    enqueue: () => {},
  };
  return { a, requests, events, segments, logs };
}

/** Poll until `cond` holds — the turn runs on its own task, events land asynchronously. */
async function until(cond: () => boolean, what: string, ms = 5_000): Promise<void> {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error(`timeout waiting for: ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

const toolResults = (a: Assistant): string[] =>
  a.history.filter((m) => m.role === "tool").map((m) => String(m.content ?? ""));
const requestsOf = (events: ServerEvent[], type: string): ServerEvent[] =>
  events.filter((e) => e.type === type);

describe("a refused command is not re-asked in the same turn", () => {
  test("approval timeout: the identical retry is refused, the turn ends on the fixed line", async () => {
    const { a, requests, events, segments, logs } = scripted(
      [call(COMMAND), call(COMMAND), { text: "Questa risposta non deve mai partire." }],
      { cmdApprovalTimeoutS: 1 },
    );

    a.startResponse("scrivi quel file", Date.now());
    await a.resp?.task;

    expect(requestsOf(events, "command_request")).toHaveLength(1); // asked once…
    expect(requestsOf(events, "command_resolved")).toHaveLength(1); // …and resolved once
    expect(requests).toHaveLength(2); // …and no third LLM request was made
    const results = toolResults(a);
    expect(results).toHaveLength(2);
    expect(results[0]).toBe(t("it", "cmd.approvalTimeout")); // round 1: the question timed out
    expect(results[1]).toBe(t("it", "cmd.notApprovedNoRetry")); // round 2: refused as a repeat
    expect(a.history.at(-1)!.role).toBe("assistant");
    expect(a.history.at(-1)!.content).toBe(t("it", "spoken.approvalTimeout"));
    expect(segments).toContain(t("it", "spoken.approvalTimeout")); // it reached the TTS
    expect(logs.some((l) => l.includes("🔁 approval already refused this turn (timeout)"))).toBe(
      true,
    );
    expect(a.resp).toBeNull(); // the turn really finished
  });

  test("an explicit no: the identical retry is refused, the turn ends on the fixed line", async () => {
    const { a, requests, events, segments, logs } = scripted([
      call(COMMAND),
      call(COMMAND),
      { text: "Questa risposta non deve mai partire." },
    ]);

    a.startResponse("scrivi quel file", Date.now());
    const done = a.resp!.task!;
    await until(() => requestsOf(events, "command_request").length === 1, "the approval question");
    a.resolveApproval(false, null, null, "«no»"); // the user says no
    await done;

    expect(requestsOf(events, "command_request")).toHaveLength(1);
    expect(requestsOf(events, "command_resolved")).toHaveLength(1);
    expect(requests).toHaveLength(2);
    const results = toolResults(a);
    expect(results[0]).toBe(`${t("it", "cmd.denied")} ${t("it", "cmd.noRetry")}`);
    expect(results[1]).toBe(t("it", "cmd.notApprovedNoRetry"));
    expect(a.history.at(-1)!.content).toBe(t("it", "spoken.commandNotRun"));
    expect(segments).toContain(t("it", "spoken.commandNotRun"));
    expect(logs.some((l) => l.includes("🔁 approval already refused this turn (denied)"))).toBe(
      true,
    );
  });

  test("the exchange stays whole: the repeated call and its result are both in the history", async () => {
    const { a } = scripted([call(COMMAND), call(COMMAND)], { cmdApprovalTimeoutS: 1 });

    a.startResponse("scrivi quel file", Date.now());
    await a.resp?.task;

    expect(a.history.map((m) => m.role)).toEqual([
      "user",
      "assistant", // the round-1 call
      "tool", // its refusal
      "assistant", // the round-2 call
      "tool", // the repeat refusal
      "assistant", // the fixed closing line
    ]);
    expect(a.history[1]!.tool_calls).toHaveLength(1);
    expect(a.history[3]!.tool_calls).toHaveLength(1);
  });

  test("text the model already spoke stays; the fixed line comes after it", async () => {
    const { a } = scripted(
      [{ text: "Controllo subito.", calls: call(COMMAND).calls }, call(COMMAND)],
      { cmdApprovalTimeoutS: 1 },
    );

    a.startResponse("scrivi quel file", Date.now());
    await a.resp?.task;

    expect(a.history.at(-1)!.content).toBe(
      `Controllo subito. ${t("it", "spoken.approvalTimeout")}`,
    );
  });
});

describe("the memory is per turn", () => {
  test("a new turn asks again — «sì, eseguilo» runs the command", async () => {
    const { a, events } = scripted([
      call(COMMAND),
      call(COMMAND),
      call(COMMAND), // the new turn's proposal…
      { text: "Fatto." },
    ]);

    a.startResponse("scrivi quel file", Date.now());
    const first = a.resp!.task!;
    await until(() => requestsOf(events, "command_request").length === 1, "the first question");
    a.resolveApproval(false, null, null, "«no»"); // refused in turn one
    await first;
    expect(toolResults(a)[1]).toBe(t("it", "cmd.notApprovedNoRetry"));

    // turn two: the same command, but the map is empty — the user is asked again
    a.startResponse("sì, eseguilo", Date.now());
    const second = a.resp!.task!;
    await until(() => requestsOf(events, "command_request").length === 2, "the second question");
    a.resolveApproval(true, null, null, "«sì, eseguilo»"); // approved this time
    await second;

    expect(requestsOf(events, "command_request")).toHaveLength(2);
    expect(toolResults(a).at(-1)).toContain("exit code 0"); // the command really ran
    expect(a.history.at(-1)!.content).toBe("Fatto."); // …and the turn ended on the model's text
  });

  test("a different command in the same turn is still asked normally", async () => {
    const { a, events } = scripted([call(COMMAND), call(COMMAND_B), { text: "Va bene." }]);

    a.startResponse("scrivi i file", Date.now());
    const first = a.resp!.task!;
    await until(() => requestsOf(events, "command_request").length === 1, "the first question");
    a.resolveApproval(false, null, null, "«no»");
    await until(() => requestsOf(events, "command_request").length === 2, "the second question");
    expect(a.pendingApproval?.command).toBe(COMMAND_B); // the new command is asked, not auto-refused
    a.resolveApproval(false, null, null, "«no»");
    await first;

    const results = toolResults(a);
    expect(results[0]).toContain(t("it", "cmd.denied")); // round 1: refused…
    expect(results[1]).toContain(t("it", "cmd.denied")); // round 2: …and the *different* command asked + refused too
    expect(a.history.at(-1)!.content).toBe("Va bene."); // no repeat: the loop ran its normal course
  });
});
