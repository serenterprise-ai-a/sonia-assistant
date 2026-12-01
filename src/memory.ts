/**
 * `data/memory.db` — Sonia's long-term memory: every finished exchange (the user's line,
 * the reply, the tools that ran) is appended here the moment it completes, so a later
 * `fitHistory` trim never loses it for good. The archive is a local SQLite file with an
 * FTS5 index (`bun:sqlite`, no dependency, no cloud, no embedding API): nothing leaves
 * the machine it was recorded on.
 *
 * The `recall` tool (`Tools.call`) is the read side: a keyword search over the archive,
 * ranked by bm25 with a mild recency boost and clipped hard, so a hit can never flood
 * the context it was fetched to help.
 *
 * One archive per install: the file under `cfg.dataDir` is the only one ever opened —
 * there is no path argument anywhere past this constructor, which is the "only this
 * user's own archive" guarantee.
 */

import { Database } from "bun:sqlite";
import fs from "node:fs";
import path from "node:path";
import { ChatStore, type RestoredChat } from "./harness/chat-store";
import { type Locale, t } from "./i18n";

/** One `recall` line never exceeds this many chars (user and reply share what is left
 *  after the date and the labels, proportionally, cut at a word boundary). */
export const RECALL_SNIPPET_MAX = 300;
/** The whole `recall` answer never exceeds this: lines are added until the next one
 *  would cross it — a search result must never flood the context window it feeds. */
export const RECALL_TOTAL_MAX = 2000;

export type ArchivedExchange = {
  ts: number; // unix ms when the exchange finished
  userText: string;
  replyText: string;
  tools: string[]; // tool names, in call order (deduped on the way in)
  interrupted?: boolean;
  msgId?: number | null; // the user line's checkpoint id (Assistant.ids), when known
  tsApprox?: boolean; // true = backfilled from chat.json (the real time is unknown)
  source?: "live" | "backfill";
};

/** Bumped when the layout changes (PRAGMA user_version); the DDL itself is idempotent. */
const SCHEMA_VERSION = 1;

const DDL = `
CREATE TABLE IF NOT EXISTS exchanges (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  ts          INTEGER NOT NULL,
  ts_approx   INTEGER NOT NULL DEFAULT 0,
  session     TEXT    NOT NULL,
  msg_id      INTEGER,
  user_text   TEXT    NOT NULL,
  reply_text  TEXT    NOT NULL,
  tools       TEXT    NOT NULL DEFAULT '',
  interrupted INTEGER NOT NULL DEFAULT 0,
  source      TEXT    NOT NULL DEFAULT 'live'
);
CREATE INDEX IF NOT EXISTS exchanges_ts ON exchanges(ts);
CREATE VIRTUAL TABLE IF NOT EXISTS exchanges_fts USING fts5(
  user_text, reply_text,
  content='exchanges', content_rowid='id',
  tokenize='unicode61 remove_diacritics 2'
);
CREATE TRIGGER IF NOT EXISTS exchanges_ai AFTER INSERT ON exchanges BEGIN
  INSERT INTO exchanges_fts(rowid, user_text, reply_text) VALUES (new.id, new.user_text, new.reply_text);
END;
CREATE TRIGGER IF NOT EXISTS exchanges_ad AFTER DELETE ON exchanges BEGIN
  INSERT INTO exchanges_fts(exchanges_fts, rowid, user_text, reply_text) VALUES('delete', old.id, old.user_text, old.reply_text);
END;
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
`;

type ExchangeRow = {
  id: number;
  ts: number;
  ts_approx: number;
  user_text: string;
  reply_text: string;
  tools: string;
  interrupted: number;
  rank: number;
};

/** Whitespace (newlines included) collapsed to single spaces — a hit is one line. */
function flat(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** `s` clipped to at most `max` chars, at a word boundary when there is one, `…` added. */
function clipWords(s: string, max: number): string {
  if (max <= 0) return "";
  if (s.length <= max) return s;
  const cut = s.slice(0, Math.max(1, max - 1)); // room for the ellipsis
  const at = cut.lastIndexOf(" ");
  const head = at >= Math.floor(max / 2) ? cut.slice(0, at) : cut;
  return `${head.trimEnd()}…`;
}

/**
 * The user's line and the reply share the room the line's fixed parts leave: each gets
 * a slice proportional to its length (a short question must not starve the answer, nor
 * the other way round), with a floor so both stay readable when both are long.
 */
function shareClip(user: string, reply: string, avail: number): [string, string] {
  const u = flat(user);
  const r = flat(reply);
  if (u.length + r.length <= avail) return [u, r];
  const total = u.length + r.length;
  let uBudget = Math.round((avail * u.length) / total);
  let rBudget = avail - uBudget;
  const min = Math.min(40, Math.floor(avail / 2));
  if (u.length > uBudget && uBudget < min) {
    rBudget -= min - uBudget;
    uBudget = min;
  }
  if (r.length > rBudget && rBudget < min) {
    uBudget -= min - rBudget;
    rBudget = min;
  }
  return [clipWords(u, uBudget), clipWords(r, rBudget)];
}

/**
 * The MATCH expression for a free-text query. Never pass the raw query to FTS5: `"`, `-`,
 * `:`, `*`, `(` are syntax there and a user question is full of them. Lowercase, split on
 * anything that is not a letter/digit (Unicode-aware), drop 1-char tokens, cap the list,
 * quote each token, join with OR — the tokenizer does the rest (unicode61 folds case and,
 * with remove_diacritics, accents, so «città» matches «citta»).
 */
function ftsQuery(query: string): string | null {
  const tokens = (query.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])
    .filter((w) => w.length >= 2)
    .slice(0, 12);
  if (!tokens.length) return null;
  return tokens.map((tok) => `"${tok}"`).join(" OR ");
}

/** `YYYY-MM-DD HH:mm` in the given zone (the hit line's stamp — locale-independent). */
function fmtDate(ts: number, timeZone: string | undefined): string {
  try {
    const parts = new Intl.DateTimeFormat("en", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).formatToParts(new Date(ts));
    const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "00";
    return `${get("year")}-${get("month")}-${get("day")} ${get("hour")}:${get("minute")}`;
  } catch {
    return new Date(ts).toISOString().slice(0, 16).replace("T", " ");
  }
}

/** The zone's offset from UTC at one instant, in ms (via Intl — no tz database here). */
function tzOffsetMs(timeZone: string, atMs: number): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(new Date(atMs));
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
  return (
    Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"), get("second")) -
    atMs
  );
}

/**
 * `since` as unix ms: the start of that calendar day in the user's zone. `null` for
 * anything that is not a real `YYYY-MM-DD` — an invalid value is ignored, never an error.
 */
function startOfDayMs(date: string, timeZone: string | undefined): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date.trim());
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const probe = new Date(Date.UTC(y, mo - 1, d)); // catches 2026-02-31 & friends
  if (probe.getUTCFullYear() !== y || probe.getUTCMonth() !== mo - 1 || probe.getUTCDate() !== d)
    return null;
  if (!timeZone) return new Date(y, mo - 1, d).getTime(); // system zone
  try {
    const guess = Date.UTC(y, mo - 1, d);
    let ts = guess - tzOffsetMs(timeZone, guess);
    const off = tzOffsetMs(timeZone, ts); // the offset can differ across the boundary (DST)
    if (guess - ts !== off) ts = guess - off;
    return ts;
  } catch {
    return null; // an unknown zone behaves like an invalid date: ignored
  }
}

/**
 * Pair each `user` line of a restored chat with the next `assistant` line that has text,
 * collecting the tool names of the exchange in between. A user line nobody answered is
 * skipped — it is not an exchange.
 */
function pairExchanges(
  saved: RestoredChat,
): { user: string; reply: string; tools: string[]; msgId: number }[] {
  const entries = saved.entries;
  const pairs: { user: string; reply: string; tools: string[]; msgId: number }[] = [];
  for (let i = 0; i < entries.length; i++) {
    const { id, msg } = entries[i]!;
    if (msg.role !== "user" || typeof msg.content !== "string" || !msg.content.trim()) continue;
    const tools: string[] = [];
    let reply: string | null = null;
    for (let j = i + 1; j < entries.length; j++) {
      const m = entries[j]!.msg;
      if (m.role === "user") break; // the next question: this one went unanswered
      if (m.role === "assistant" && m.tool_calls) {
        for (const c of m.tool_calls) {
          const name = c.function?.name;
          if (name && !tools.includes(name)) tools.push(name);
        }
      }
      if (m.role === "assistant" && typeof m.content === "string" && m.content.trim()) {
        reply = m.content;
        break;
      }
    }
    if (reply !== null) pairs.push({ user: msg.content, reply, tools, msgId: id });
  }
  return pairs;
}

export class MemoryStore {
  private readonly db: Database;
  /** One run of the harness ("call id"): the process-start ISO timestamp. */
  private readonly session: string;
  private readonly now: () => number;

  constructor(file: string, opts?: { session?: string; now?: () => number }) {
    this.session = opts?.session ?? new Date().toISOString();
    this.now = opts?.now ?? (() => Date.now());
    fs.mkdirSync(path.dirname(file), { recursive: true });
    this.db = new Database(file);
    this.db.run("PRAGMA journal_mode = WAL");
    this.db.run(`PRAGMA user_version = ${SCHEMA_VERSION}`);
    this.db.run(DDL);
  }

  /** Append one finished exchange. Synchronous (`bun:sqlite` is), called once per turn. */
  add(ex: ArchivedExchange): void {
    const tools: string[] = [];
    for (const name of ex.tools) if (name && !tools.includes(name)) tools.push(name);
    this.db
      .query(
        `INSERT INTO exchanges (ts, ts_approx, session, msg_id, user_text, reply_text, tools, interrupted, source)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        Math.round(ex.ts),
        ex.tsApprox ? 1 : 0,
        this.session,
        ex.msgId ?? null,
        ex.userText,
        ex.replyText,
        tools.join(","),
        ex.interrupted ? 1 : 0,
        ex.source ?? "live",
      );
  }

  /**
   * The one-time import of the live `chat.json`: pairs of user line + answer, in order.
   * `chat.json` carries no timestamps, so each pair is dated just before the file's own
   * mtime (one second apart, order kept) and marked `ts_approx`/`backfill`. Runs once —
   * `meta.backfilled` is set in the same transaction as the inserts, even when there is
   * nothing to import, so neither a restart nor a later 🧹-and-clear re-imports.
   */
  backfillFromChat(chatFile: string): number {
    const done = this.db.query(`SELECT value FROM meta WHERE key = 'backfilled'`).get();
    if (done) return 0;
    let pairs: ReturnType<typeof pairExchanges> = [];
    let mtime = this.now();
    try {
      const saved = new ChatStore(chatFile).load(); // validates and prunes
      try {
        mtime = fs.statSync(chatFile).mtimeMs;
      } catch {
        /* no file to stat → "now" is as good an approximation */
      }
      if (saved) pairs = pairExchanges(saved);
    } catch {
      pairs = []; // a missing or garbage chat.json imports nothing, and never throws
    }
    const n = pairs.length;
    this.db.transaction(() => {
      for (let i = 0; i < n; i++) {
        const p = pairs[i]!;
        this.add({
          ts: mtime - (n - i) * 1000, // order kept, all just before the file's last write
          userText: p.user,
          replyText: p.reply,
          tools: p.tools,
          msgId: p.msgId,
          tsApprox: true,
          source: "backfill",
        });
      }
      this.db.run(`INSERT INTO meta (key, value) VALUES ('backfilled', '1')
                   ON CONFLICT(key) DO UPDATE SET value = '1'`);
    })();
    return n;
  }

  /**
   * The `recall` tool's read side: the best-matching past exchanges as short dated
   * snippets, best first. FTS5 bm25 (the user's words weigh more than the reply's)
   * pre-selects the 50 candidates; the final score adds only a mild recency boost, so an
   * exact old match still outranks a newer partial one — recency breaks near-ties.
   */
  recall(
    query: string,
    opts?: { limit?: number; since?: string; timeZone?: string; locale?: Locale },
  ): string {
    const locale = opts?.locale ?? "it";
    const none = () => t(locale, "memory.none", { q: flat(query) });
    const rawLimit = Number(opts?.limit ?? 5);
    const limit = Math.min(10, Math.max(1, Number.isFinite(rawLimit) ? Math.trunc(rawLimit) : 5));
    const match = ftsQuery(query);
    if (match === null) return none();
    const sinceTs = opts?.since ? startOfDayMs(opts.since, opts.timeZone) : null;
    const rows = this.db
      .query<ExchangeRow, [string, number | null, number | null]>(
        `SELECT e.id, e.ts, e.ts_approx, e.user_text, e.reply_text, e.tools, e.interrupted,
                bm25(exchanges_fts, 1.0, 0.7) AS rank
           FROM exchanges_fts
           JOIN exchanges e ON e.id = exchanges_fts.rowid
          WHERE exchanges_fts MATCH ?
            AND (? IS NULL OR e.ts >= ?)
          ORDER BY rank
          LIMIT 50`,
      )
      .all(match, sinceTs, sinceTs);
    if (!rows.length) return none();

    const nowMs = this.now();
    const scored = rows.map((r) => {
      const ageDays = Math.max(0, (nowMs - r.ts) / 86_400_000);
      const score = Math.max(0, -r.rank) * (1 + 0.3 / (1 + ageDays / 30));
      return { r, score };
    });
    scored.sort((a, b) => b.score - a.score || b.r.ts - a.r.ts);

    const you = t(locale, "memory.you");
    const sonia = t(locale, "memory.sonia");
    const lines: string[] = [];
    let total = 0;
    for (const { r } of scored.slice(0, limit)) {
      const when = `${r.ts_approx ? "~" : ""}${fmtDate(r.ts, opts?.timeZone)}`;
      const tools = r.tools ? ` (tools: ${r.tools.split(",").join(", ")})` : "";
      const head = `${when} · ${you}: `;
      const mid = ` · ${sonia}: `;
      const avail = Math.max(40, RECALL_SNIPPET_MAX - head.length - mid.length - tools.length);
      const [u, reply] = shareClip(r.user_text, r.reply_text, avail);
      let line = `${head}${u}${mid}${reply}${tools}`;
      if (line.length > RECALL_SNIPPET_MAX) line = clipWords(line, RECALL_SNIPPET_MAX); // belt & braces
      if (lines.length && total + 1 + line.length > RECALL_TOTAL_MAX) break;
      lines.push(line);
      total += (lines.length > 1 ? 1 : 0) + line.length;
    }
    return lines.length ? lines.join("\n") : none();
  }

  /** How many exchanges the archive holds (the settings drawer's count). */
  count(): number {
    const row = this.db.query<{ c: number }, []>(`SELECT count(*) AS c FROM exchanges`).get();
    return row?.c ?? 0;
  }

  /**
   * "Clear long-term memory": every exchange goes, the FTS index is rebuilt and the file
   * VACUUMed so no deleted text survives in free pages. The WAL is then checkpointed
   * (TRUNCATE): without it the deleted text would keep sitting in `memory.db-wal` for as
   * long as the process runs — checkpoints normally happen only on close. `meta` stays —
   * the backfill must not re-run after a clear. Returns how many exchanges were deleted.
   */
  clear(): number {
    const n = this.count();
    this.db.run(`DELETE FROM exchanges`);
    this.db.run(`INSERT INTO exchanges_fts(exchanges_fts) VALUES('rebuild')`);
    this.db.run(`VACUUM`);
    this.db.run(`PRAGMA wal_checkpoint(TRUNCATE)`);
    return n;
  }

  close(): void {
    this.db.close();
  }
}
