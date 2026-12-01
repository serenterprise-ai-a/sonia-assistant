/**
 * `data/memory.db` — the long-term archive (CHO-1450): every finished exchange is appended
 * the moment it completes, so a later `fitHistory` trim loses nothing, and the `recall`
 * tool searches the archive over FTS5. Pinned here:
 *
 *  - the store: add / recall ranking / clipping / since / clear, backfill from chat.json;
 *  - the archive hooks: a completed turn is stored once, an interrupted one with its
 *    spoken part, a dropped one not at all — and 🧹 / ⟲ never touch the archive;
 *  - the tool: gate-exempt, in the schemas, localized empty/unavailable answers;
 *  - the wire: memory_info / memory_clear over the WebSocket command handler.
 *
 * Everything runs against tmp dataDirs — no real data/, no network, no audio.
 */

import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { StreamItem } from "../../src/clients/llm";
import { Config } from "../../src/config";
import type { ClientCommand, ServerEvent } from "../../src/events";
import { Assistant } from "../../src/harness/assistant";
import { t } from "../../src/i18n";
import { MemoryStore, RECALL_SNIPPET_MAX, RECALL_TOTAL_MAX } from "../../src/memory";
import { GATE_EXEMPT_TOOLS, Tools } from "../../src/tools";
import { WebApp } from "../../src/web";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
});

function tmp(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "fd-mem-"));
  dirs.push(d);
  return d;
}

const NOW = Date.UTC(2026, 10, 29, 12, 0, 0); // 2026-11-29 12:00 UTC, fixed for the store
const DAY = 86_400_000;

type Row = {
  ts: number;
  ts_approx: number;
  msg_id: number | null;
  user_text: string;
  reply_text: string;
  tools: string;
  interrupted: number;
  source: string;
};

/** Raw rows of one archive, read through a second connection (WAL allows it). */
function rowsOf(dataDir: string): Row[] {
  const db = new Database(path.join(dataDir, "memory.db"));
  try {
    return db
      .query<Row, []>(
        `SELECT ts, ts_approx, msg_id, user_text, reply_text, tools, interrupted, source
           FROM exchanges ORDER BY id`,
      )
      .all();
  } finally {
    db.close();
  }
}

describe("MemoryStore", () => {
  test("add → count → recall → clear: the FTS index goes with the rows", () => {
    const dir = tmp();
    const store = new MemoryStore(path.join(dir, "memory.db"), { now: () => NOW });
    expect(store.count()).toBe(0);
    store.add({
      ts: NOW - DAY,
      userText: "Wetter in Wildhaus",
      replyText: "A Wildhaus ha piovuto tutto il weekend.",
      tools: ["get_weather", "get_weather", "web_search"], // deduped on the way in
    });
    expect(store.count()).toBe(1);
    expect(rowsOf(dir)[0]!.tools).toBe("get_weather,web_search");

    const hit = store.recall("wildhaus", { locale: "en", timeZone: "UTC" });
    expect(hit).toContain("Wildhaus");
    expect(hit).toContain("(tools: get_weather, web_search)");
    expect(hit.startsWith("2026-11-28")).toBe(true); // dated, in the asked zone

    expect(store.clear()).toBe(1);
    expect(store.count()).toBe(0);
    expect(store.recall("wildhaus", { locale: "en" })).toBe(
      t("en", "memory.none", { q: "wildhaus" }),
    );
    store.close();
  });

  test("clear() wipes the deleted text from memory.db AND the live WAL", () => {
    const dir = tmp();
    const store = new MemoryStore(path.join(dir, "memory.db"), { now: () => NOW });
    const marker = "cho1450-marker-xq9f-il-segreto-di-wildhaus";
    for (let i = 0; i < 20; i++) {
      store.add({
        ts: NOW - i * 1000,
        userText: `${marker} domanda ${i}`,
        replyText: `${marker} risposta ${i} ${"su ".repeat(200)}`,
        tools: [],
      });
    }
    expect(store.clear()).toBe(20);

    // the process (and the store) is still running: the deleted text must not linger
    // in the main file's free pages NOR in memory.db-wal until some later checkpoint
    const dbFile = fs.readFileSync(path.join(dir, "memory.db"));
    expect(dbFile.includes(Buffer.from(marker))).toBe(false);
    const walFile = path.join(dir, "memory.db-wal");
    const wal = fs.existsSync(walFile) ? fs.readFileSync(walFile) : Buffer.alloc(0);
    expect(wal.length).toBe(0);
    expect(wal.includes(Buffer.from(marker))).toBe(false);

    // …and the store is still fully usable afterwards
    store.add({
      ts: NOW,
      userText: "Wetter in Wildhaus",
      replyText: "Pioggia.",
      tools: [],
    });
    expect(store.recall("Wildhaus", { locale: "en" })).toContain("Wildhaus");
    expect(store.count()).toBe(1);
    store.close();
  });

  test("ranking: an exact old match outranks newer partial ones", () => {
    const dir = tmp();
    const store = new MemoryStore(path.join(dir, "memory.db"), { now: () => NOW });
    store.add({
      ts: NOW - 90 * DAY, // two terms, but three months old
      userText: "Wetter in Wildhaus",
      replyText: "A Wildhaus ha piovuto tutto il weekend.",
      tools: [],
    });
    store.add({
      ts: NOW - DAY, // one term, much newer
      userText: "Wetterbericht von gestern",
      replyText: "Gestern war es sonnig.",
      tools: [],
    });
    store.add({
      ts: NOW - 3_600_000, // no term at all: never in the results
      userText: "Ricette con la zucca",
      replyText: "La zucca al forno è buonissima.",
      tools: [],
    });
    const lines = store.recall("Wildhaus Wetter", { locale: "en", timeZone: "UTC" }).split("\n");
    expect(lines[0]).toContain("Wildhaus"); // the exact two-term match wins
    expect(lines[0]!.startsWith("2026-08-31")).toBe(true); // …and it is the old one
    expect(lines.some((l) => l.includes("zucca"))).toBe(false);
    store.close();
  });

  test("clipping: lines ≤ 300, total ≤ 2000, limit respected and clamped to 1-10", () => {
    const dir = tmp();
    const store = new MemoryStore(path.join(dir, "memory.db"), { now: () => NOW });
    const long = "parola ".repeat(200); // ~1400 chars per side
    for (let i = 0; i < 12; i++) {
      store.add({
        ts: NOW - i * DAY,
        userText: `domanda ${i}\n${long}`,
        replyText: `risposta ${i}\t${long}`,
        tools: [],
      });
    }
    const out = store.recall("domanda", { limit: 10, locale: "en", timeZone: "UTC" });
    const lines = out.split("\n");
    expect(lines.length).toBeLessThanOrEqual(10);
    expect(lines.length).toBeGreaterThan(1);
    for (const line of lines) {
      expect(line.length).toBeLessThanOrEqual(RECALL_SNIPPET_MAX);
      expect(line).not.toContain("\n"); // newlines collapsed to spaces
    }
    expect(out.length).toBeLessThanOrEqual(RECALL_TOTAL_MAX);
    expect(out.length).toBeGreaterThan(RECALL_TOTAL_MAX - RECALL_SNIPPET_MAX); // really filled

    expect(store.recall("domanda", { limit: 2, locale: "en" }).split("\n")).toHaveLength(2);
    expect(store.recall("domanda", { limit: 0, locale: "en" }).split("\n")).toHaveLength(1);
    expect(store.recall("domanda", { limit: -5, locale: "en" }).split("\n")).toHaveLength(1);
    const clamped = store.recall("domanda", { limit: 99, locale: "en" }).split("\n");
    expect(clamped.length).toBeLessThanOrEqual(10);
    store.close();
  });

  test("no match → the localized empty message; FTS syntax never throws", () => {
    const dir = tmp();
    const store = new MemoryStore(path.join(dir, "memory.db"), { now: () => NOW });
    store.add({
      ts: NOW,
      userText: "parliamo di pasta",
      replyText: "La carbonara è buona.",
      tools: [],
    });
    expect(store.recall("zinconia", { locale: "it" })).toBe(
      t("it", "memory.none", { q: "zinconia" }),
    );
    expect(store.recall("zinconia", { locale: "en" })).toBe(
      t("en", "memory.none", { q: "zinconia" }),
    );
    // a query made only of FTS5 syntax characters: no usable tokens → the same message
    expect(store.recall('"*-:(', { locale: "en" })).toBe(t("en", "memory.none", { q: '"*-:(' }));
    // 1-char tokens are dropped too
    expect(store.recall("a b", { locale: "en" })).toBe(t("en", "memory.none", { q: "a b" }));
    store.close();
  });

  test("since: start of that day in the user's zone; an invalid value is ignored", () => {
    const dir = tmp();
    const store = new MemoryStore(path.join(dir, "memory.db"), { now: () => NOW });
    store.add({
      ts: NOW - 10 * DAY,
      userText: "wetter von vor zehn Tagen",
      replyText: "alt",
      tools: [],
    });
    store.add({ ts: NOW - 3_600_000, userText: "wetter von heute", replyText: "neu", tools: [] });
    // 2026-11-28 23:30 UTC is already Nov 29 in Zurich (UTC+1): the zone decides
    store.add({
      ts: Date.UTC(2026, 10, 28, 23, 30),
      userText: "wetter mitternacht",
      replyText: "x",
      tools: [],
    });

    const utc = store.recall("wetter", { since: "2026-11-29", timeZone: "UTC", locale: "en" });
    expect(utc).toContain("heute");
    expect(utc).not.toContain("zehn");
    expect(utc).not.toContain("mitternacht");
    const zurich = store.recall("wetter", {
      since: "2026-11-29",
      timeZone: "Europe/Zurich",
      locale: "en",
    });
    expect(zurich).toContain("mitternacht");

    // invalid values are ignored, not errors: both old rows come back
    for (const bad of ["not-a-date", "2026-13-45", "29.11.2026"]) {
      const out = store.recall("wetter", { since: bad, timeZone: "UTC", locale: "en" });
      expect(out).toContain("zehn");
    }
    store.close();
  });
});

describe("backfill from chat.json", () => {
  function chatFixture(file: string): void {
    const entries = [
      { id: 1, msg: { role: "user", content: "prima domanda" } },
      { id: 2, msg: { role: "assistant", content: "prima risposta" } },
      { id: 3, msg: { role: "user", content: "che ore sono" } },
      {
        id: 4,
        msg: {
          role: "assistant",
          content: null,
          tool_calls: [
            { id: "c1", type: "function", function: { name: "get_datetime", arguments: "{}" } },
          ],
        },
      },
      { id: 5, msg: { role: "tool", tool_call_id: "c1", content: "Sono le 15:00." } },
      { id: 6, msg: { role: "assistant", content: "Sono le tre." } },
      { id: 7, msg: { role: "user", content: "terza domanda" } },
      { id: 8, msg: { role: "assistant", content: "terza risposta" } },
      { id: 9, msg: { role: "user", content: "rimasta senza risposta" } },
    ];
    fs.writeFileSync(file, JSON.stringify({ v: 1, entries }));
  }

  test("answered pairs only, in order, marked approximate, tool names captured", () => {
    const dir = tmp();
    const chatFile = path.join(dir, "chat.json");
    chatFixture(chatFile);
    const store = new MemoryStore(path.join(dir, "memory.db"));
    expect(store.backfillFromChat(chatFile)).toBe(3);
    expect(store.count()).toBe(3);

    const rows = rowsOf(dir);
    expect(rows.map((r) => r.user_text)).toEqual([
      "prima domanda",
      "che ore sono",
      "terza domanda",
    ]);
    expect(rows.map((r) => r.reply_text)).toEqual([
      "prima risposta",
      "Sono le tre.",
      "terza risposta",
    ]);
    expect(rows.every((r) => r.source === "backfill" && r.ts_approx === 1)).toBe(true);
    expect(rows[1]!.tools).toBe("get_datetime"); // the tool_calls round in between
    expect(rows.map((r) => r.msg_id)).toEqual([1, 3, 7]); // the user line's checkpoint id

    // chat.json has no timestamps: order kept, all just before the file's mtime
    const mtime = fs.statSync(chatFile).mtimeMs;
    expect(rows[0]!.ts).toBeLessThan(rows[1]!.ts);
    expect(rows[1]!.ts).toBeLessThan(rows[2]!.ts);
    expect(rows[2]!.ts).toBeLessThanOrEqual(mtime);

    // approximate dates show with a ~ prefix in recall
    const hit = store.recall("prima", { locale: "en", timeZone: "UTC" });
    expect(hit.startsWith("~")).toBe(true);

    // runs once: a second call imports nothing
    expect(store.backfillFromChat(chatFile)).toBe(0);
    expect(store.count()).toBe(3);

    // …and a clear does not re-arm it (meta survives)
    expect(store.clear()).toBe(3);
    expect(store.backfillFromChat(chatFile)).toBe(0);
    expect(store.count()).toBe(0);
    store.close();
  });

  test("a missing or garbage chat.json imports 0 and never throws — and still latches", () => {
    const dir = tmp();
    const store = new MemoryStore(path.join(dir, "memory.db"));
    expect(store.backfillFromChat(path.join(dir, "nope.json"))).toBe(0);
    // the flag is set even with nothing imported: a later valid chat.json is NOT imported
    chatFixture(path.join(dir, "chat.json"));
    expect(store.backfillFromChat(path.join(dir, "chat.json"))).toBe(0);
    expect(store.count()).toBe(0);
    store.close();

    const dir2 = tmp();
    const store2 = new MemoryStore(path.join(dir2, "memory.db"));
    fs.writeFileSync(path.join(dir2, "chat.json"), "this is not json {");
    expect(store2.backfillFromChat(path.join(dir2, "chat.json"))).toBe(0);
    expect(store2.count()).toBe(0);
    store2.close();
  });
});

// ── the Assistant's archive hooks ──────────────────────────────────────────

type Plan = { calls?: { name: string; args: string }[]; text?: string; hang?: boolean };

/**
 * An `Assistant` wired to a scripted LLM / TTS / Player (no network, no audio, no mic),
 * with the long-term memory armed on a tmp dataDir — the same pattern fit-history.test.ts
 * uses, plus `openMemory()` (which is what a test calls to arm the store).
 */
function scripted(
  plans: Plan[],
  opts?: { busy?: boolean; logs?: string[]; mutateCfg?: (cfg: Config) => void },
): { a: Assistant; segments: string[]; events: ServerEvent[] } {
  const dir = tmp();
  const cfg = Config.fromEnv();
  cfg.dataDir = dir;
  cfg.chatPersist = false;
  cfg.llmEnableTools = true;
  cfg.llmViaPi = false;
  cfg.toolGate = false; // the gate is a network judge: not what this file tests
  cfg.locale = "it";
  opts?.mutateCfg?.(cfg);
  const a = new Assistant(cfg, null, "null");
  a.log = (m) => opts?.logs?.push(m);
  a.tools = new Tools({
    dataDir: dir,
    announce: () => {},
    cmdMode: "auto",
    history: () => a.history,
  });
  const segments: string[] = [];
  const events: ServerEvent[] = [];
  a.emit = (ev) => events.push(ev);
  const stub = a as unknown as { llm: unknown; tts: unknown; player: unknown };
  stub.llm = {
    stream: async function* (): AsyncGenerator<StreamItem> {
      const plan = plans.shift();
      if (plan?.calls?.length) {
        yield {
          kind: "tool_calls",
          calls: plan.calls.map((c, i) => ({
            id: `c${i}`,
            type: "function",
            function: { name: c.name, arguments: c.args },
          })),
        };
      }
      if (plan?.text) yield { kind: "text", text: plan.text };
      if (plan?.hang) await new Promise(() => {}); // the turn is cut while streaming
    },
    resetSession: () => {},
    rewindSession: () => {},
  };
  stub.tts = { stream: async function* (): AsyncGenerator<Uint8Array> {} };
  stub.player = {
    busy: opts?.busy ?? false,
    paused: false,
    audible: false,
    flush: () => {},
    beginSegment: (s: string) => {
      segments.push(s);
      a.onSegmentStart(s); // the real Player reports speech this way → resp.spoken
    },
    endSegment: () => {},
    enqueue: () => {},
  };
  a.openMemory(); // arms <dataDir>/memory.db and attaches it to a.tools
  return { a, segments, events };
}

async function turn(a: Assistant, text: string): Promise<void> {
  a.startResponse(text, Date.now());
  await a.resp?.task;
}

async function waitFor(cond: () => boolean, ms = 2000): Promise<void> {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error("waitFor timed out");
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe("the archive hooks", () => {
  test("a completed exchange is stored exactly once, tools and all", async () => {
    const { a } = scripted([
      { calls: [{ name: "get_datetime", args: "{}" }] },
      { text: "Sono le tre." },
    ]);
    await turn(a, "che ore sono?");
    const rows = rowsOf(a.cfg.dataDir);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.user_text).toBe("che ore sono?");
    expect(rows[0]!.reply_text).toBe("Sono le tre.");
    expect(rows[0]!.tools).toBe("get_datetime");
    expect(rows[0]!.interrupted).toBe(0);
    expect(rows[0]!.source).toBe("live");
    expect(rows[0]!.ts_approx).toBe(0);
    expect(rows[0]!.msg_id).not.toBeNull(); // the user line's checkpoint id
  });

  test("an interrupted reply with spoken text is stored with interrupted=1", async () => {
    const { a, segments } = scripted([{ text: "Sto per dirti una cosa lunga. ", hang: true }]);
    a.startResponse("raccontami", Date.now());
    await waitFor(() => segments.length > 0);
    a.cancelResponse(true);
    const rows = rowsOf(a.cfg.dataDir);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.interrupted).toBe(1);
    expect(rows[0]!.user_text).toBe("raccontami");
    expect(rows[0]!.reply_text).toContain("Sto per dirti una cosa lunga.");
    expect(rows[0]!.reply_text).not.toContain("interrott"); // the marker is never stored
  });

  test("an interrupted reply with nothing spoken yet stores nothing", async () => {
    const { a } = scripted([{ hang: true }]);
    a.startResponse("raccontami", Date.now());
    await new Promise((r) => setTimeout(r, 50));
    a.cancelResponse(true);
    expect(rowsOf(a.cfg.dataDir)).toHaveLength(0);
  });

  test("a dropUser cancel stores nothing — the turn is withdrawn", async () => {
    const { a, segments } = scripted([{ text: "Sto per dirti una cosa lunga. ", hang: true }]);
    a.startResponse("raccontami", Date.now());
    await waitFor(() => segments.length > 0);
    a.cancelResponse(true, true); // dropUser: the turn never happened
    expect(rowsOf(a.cfg.dataDir)).toHaveLength(0);
  });

  test("a 🧹 mid-turn (not interrupted) archives nothing either", async () => {
    const { a, segments } = scripted([{ text: "Sto per dirti una cosa lunga. ", hang: true }]);
    a.startResponse("raccontami", Date.now());
    await waitFor(() => segments.length > 0);
    a.cancelResponse(false); // resetConversation's cancel: erased chat stays erased
    expect(rowsOf(a.cfg.dataDir)).toHaveLength(0);
  });

  test("a cancel after assistant_done does not write the exchange a second time", async () => {
    const { a } = scripted([{ text: "Risposta completa." }], { busy: true });
    await turn(a, "domanda");
    expect(rowsOf(a.cfg.dataDir)).toHaveLength(1);
    expect(a.resp).not.toBeNull(); // the player is still "busy": the turn is not finished
    a.cancelResponse(true);
    const rows = rowsOf(a.cfg.dataDir);
    expect(rows).toHaveLength(1); // resp.archived held
    expect(rows[0]!.interrupted).toBe(0); // the one row is the completed exchange
  });

  test("🧹 reset and ⟲ rewind leave the archive untouched", async () => {
    const { a } = scripted([{ text: "uno" }, { text: "due" }]);
    await turn(a, "prima");
    expect(rowsOf(a.cfg.dataDir)).toHaveLength(1);

    a.resetConversation(); // 🧹 wipes the chat, not the long-term memory
    expect(rowsOf(a.cfg.dataDir)).toHaveLength(1);

    await turn(a, "seconda");
    expect(rowsOf(a.cfg.dataDir)).toHaveLength(2);
    const first = a.chatLines()[0]!;
    expect(a.rewindTo(first.id!)).toBe(true); // ⟲ cuts the chat…
    expect(a.history.some((m) => m.content === "due")).toBe(false);
    expect(rowsOf(a.cfg.dataDir)).toHaveLength(2); // …but never the archive
  });

  test("a turn trimmed out of the history is still recallable", async () => {
    const plans: Plan[] = [{ text: "ok" }];
    for (let i = 0; i < 8; i++) plans.push({ text: "ok" });
    const { a } = scripted(plans);
    a.contextTotal = 8192; // budget ≈ (8192-4000)×3 ≈ 12.6k chars
    await turn(a, "parliamo di Wildhaus");
    for (let i = 0; i < 8; i++) await turn(a, `riempitivo ${i} ${"x".repeat(3000)}`);

    // fitHistory really dropped the oldest turn…
    expect(
      a.history.some((m) => typeof m.content === "string" && m.content.includes("Wildhaus")),
    ).toBe(false);
    // …but the archive still has it, and the recall tool finds it
    const out = await a.tools.call("recall", JSON.stringify({ query: "Wildhaus" }));
    expect(out).toContain("Wildhaus");
  });

  test("an unwritable dataDir: one warning, and Sonia keeps working without memory", async () => {
    const blocker = path.join(tmp(), "blocker");
    fs.writeFileSync(blocker, "a file, not a directory");
    const logs: string[] = [];
    const { a } = scripted([{ text: "ok" }], {
      logs,
      mutateCfg: (cfg) => {
        cfg.dataDir = path.join(blocker, "data"); // mkdirSync must fail here
      },
    });
    expect(logs.filter((m) => m.includes("memory unavailable"))).toHaveLength(1);
    expect(a.memoryCount()).toBe(0);
    expect(a.clearMemory()).toBe(0);
    expect(a.tools.memory).toBeNull(); // recall answers memory.unavailable
    await turn(a, "ciao"); // …and the turn still completes
    expect(a.history.at(-1)!.content).toBe("ok");
  });

  test("a corrupt memory.db: one warning, no crash, turns still work", async () => {
    const dir = tmp();
    fs.writeFileSync(
      path.join(dir, "memory.db"),
      "this is definitely not a sqlite database file at all. ".repeat(10),
    );
    const logs: string[] = [];
    const { a } = scripted([{ text: "va bene" }], {
      logs,
      mutateCfg: (cfg) => {
        cfg.dataDir = dir; // openMemory inside scripted() hits the corrupt file
      },
    });
    expect(logs.filter((m) => m.includes("memory unavailable"))).toHaveLength(1);
    expect(a.memoryCount()).toBe(0);
    await turn(a, "ciao"); // the turn completes regardless
    expect(a.history.at(-1)!.content).toBe("va bene");
  });
});

// ── the tool ───────────────────────────────────────────────────────────────

describe("the recall tool", () => {
  test("is in the schemas and exempt from the tool gate", () => {
    expect(GATE_EXEMPT_TOOLS.has("recall")).toBe(true);
    const tools = new Tools({ dataDir: tmp(), announce: () => {}, cmdMode: "off" });
    const names = tools.schemas().map((s) => (s as { function: { name: string } }).function.name);
    expect(names).toContain("recall");
  });

  test("with no store attached it answers memory.unavailable, never throws", async () => {
    const tools = new Tools({ dataDir: tmp(), announce: () => {} });
    expect(await tools.call("recall", '{"query":"wildhaus"}')).toBe(t("it", "memory.unavailable"));
    const en = new Tools({ dataDir: tmp(), announce: () => {}, locale: "en" });
    expect(await en.call("recall", '{"query":"wildhaus"}')).toBe(t("en", "memory.unavailable"));
  });

  test("with a store it returns dated snippets with the en/it labels", async () => {
    const dir = tmp();
    const store = new MemoryStore(path.join(dir, "memory.db"), { now: () => NOW });
    store.add({
      ts: NOW - DAY,
      userText: "Wetter in Wildhaus",
      replyText: "Pioggia tutto il weekend.",
      tools: ["get_weather"],
    });
    const tools = new Tools({ dataDir: dir, announce: () => {}, locale: "en", memory: store });
    const out = await tools.call("recall", '{"query":"wildhaus"}');
    expect(out).toContain("you:");
    expect(out).toContain("Sonia:");
    expect(out).toContain("Wildhaus");
    expect(out).toContain("(tools: get_weather)");
    store.close();
  });
});

describe("the system prompt", () => {
  test("tells the model to recall before answering about earlier conversations", () => {
    const text = fs.readFileSync(new Config().systemPromptFile, "utf-8");
    expect(text).toMatch(/call recall with a few keywords before answering/);
    expect(text).toMatch(/never invent what was said/);
  });
});

// ── the wire ───────────────────────────────────────────────────────────────

describe("the websocket commands", () => {
  test("memory_info answers the count; memory_clear empties and answers cleared", () => {
    const dir = tmp();
    const dbFile = path.join(dir, "memory.db");
    const seed = new MemoryStore(dbFile);
    seed.add({ ts: Date.now(), userText: "Wetter in Wildhaus", replyText: "Pioggia.", tools: [] });
    seed.close();

    const cfg = Config.fromEnv();
    cfg.dataDir = dir;
    cfg.chatPersist = false;
    const app = new WebApp(cfg, "127.0.0.1", 0);
    app.assistant.log = () => {};
    app.assistant.openMemory();
    const sent: Record<string, unknown>[] = [];
    (app as unknown as { ws: unknown }).ws = {
      readyState: 1,
      OPEN: 1,
      send: (s: string) => sent.push(JSON.parse(s) as Record<string, unknown>),
    };
    const onCommand = (cmd: ClientCommand): void =>
      (app as unknown as { onCommand(c: ClientCommand): void }).onCommand(cmd);

    onCommand({ type: "memory_info" });
    expect(sent.at(-1)).toEqual({ type: "memory", count: 1 });

    onCommand({ type: "memory_clear" });
    expect(sent.at(-1)).toEqual({ type: "memory", count: 0, cleared: 1 });
    expect(app.assistant.memoryCount()).toBe(0);

    // the FTS index went with the rows: a previously matching query finds nothing
    const check = new MemoryStore(dbFile);
    expect(check.recall("Wildhaus", { locale: "en" })).toBe(
      t("en", "memory.none", { q: "Wildhaus" }),
    );
    check.close();
  });
});
