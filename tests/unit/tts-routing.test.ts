/**
 * `RoutedTTS` (CHO-1438): Pocket stays the default voice; the optional Qwen3-TTS server
 * (tts2) speaks only `de`/`ja` sentences that have a reference voice, and every failure
 * mode falls back to Pocket without ever dropping or repeating a sentence.
 *
 * Both servers are faked with `node:http` (the pattern of `tests/unit/tts.test.ts`); the
 * breaker clock is injected, so the 60 s window is fast-forwarded, not waited out.
 */
import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { RoutedTTS, TTS } from "../../src/clients/audiocpp";
import { sseData } from "../../src/clients/sse";
import { loadTts2Voices } from "../../src/clients/tts-voices";
import { ROOT } from "../../src/config";
import { isAbortError } from "../../src/harness/queues";

// ── fakes ────────────────────────────────────────────────────────────────────

type Respond = (res: http.ServerResponse, body: string) => void;
type Recorded = { body: string; headers: http.IncomingHttpHeaders };

const servers: Fake[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => s.close()));
});

type Fake = {
  url: string;
  requests: Recorded[];
  close: () => Promise<void>;
};

/** A fake audio.cpp `/v1/audio/speech`: records every request, answers via `respond`. */
async function fakeTts(respond: Respond): Promise<Fake> {
  const requests: Recorded[] = [];
  const srv = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c: Buffer) => (body += c.toString("utf-8")));
    req.on("end", () => {
      requests.push({ body, headers: req.headers });
      respond(res, body);
    });
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const { port } = srv.address() as AddressInfo;
  const fake: Fake = {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () =>
      new Promise<void>((r) => {
        srv.closeAllConnections(); // a hung request must not stall the teardown
        srv.close(() => r());
      }),
  };
  servers.push(fake);
  return fake;
}

const POCKET_PCM = [Buffer.from([0xaa, 0xbb]), Buffer.from([0xcc, 0xdd])];
const QWEN_PCM = [Buffer.from([0x01, 0x02, 0x03]), Buffer.from([0x04, 0x05, 0x06])];

function sseBody(pcm: Buffer[]): string {
  const ev = (o: unknown) => `data: ${JSON.stringify(o)}\n\n`;
  return (
    pcm.map((c) => ev({ type: "speech.audio.delta", audio: c.toString("base64") })).join("") +
    ev({ type: "speech.audio.done" })
  );
}

function sendSse(res: http.ServerResponse, payload: string): void {
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  res.end(payload);
}

const healthyPocket = (res: http.ServerResponse) => sendSse(res, sseBody(POCKET_PCM));
const healthyQwen = (res: http.ServerResponse) => sendSse(res, sseBody(QWEN_PCM));

/** A port nothing listens on (the connect-refused case). */
async function refusedUrl(): Promise<string> {
  const srv = http.createServer();
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const { port } = srv.address() as AddressInfo;
  await new Promise<void>((r) => srv.close(() => r()));
  return `http://127.0.0.1:${port}`;
}

function voicesDir(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tts2-route-"));
  for (const [name, content] of Object.entries(files))
    fs.writeFileSync(path.join(dir, name), content);
  return dir;
}

const FULL_VOICES = {
  "de.wav": "RIFF fake de",
  "de.txt": "Morgen wird es in Zürich mild.",
  "ja.wav": "RIFF fake ja",
  "ja.txt": "明日の福岡は晴れです。",
};

function router(
  pocket: Fake,
  tts2: { url: string; voices?: Map<string, { wav: string; text: string }> },
  extra: { logs?: string[]; now?: () => number } = {},
): RoutedTTS {
  return new RoutedTTS(pocket.url, "pocket-it", "eponine", {
    url: tts2.url,
    model: "qwen",
    voices: tts2.voices ?? loadTts2Voices(voicesDir(FULL_VOICES), () => {}),
    log: (m) => extra.logs?.push(m),
    ...(extra.now ? { now: extra.now } : {}),
  });
}

async function collect(g: AsyncGenerator<Uint8Array, void, unknown>): Promise<Buffer> {
  const parts: Buffer[] = [];
  for await (const c of g) parts.push(Buffer.from(c));
  return Buffer.concat(parts);
}

const cat = (parts: Buffer[]) => Buffer.concat(parts);

// ── routing ──────────────────────────────────────────────────────────────────

describe("RoutedTTS — where a sentence goes", () => {
  test("en / null / unknown / no hint → Pocket; de / ja → Qwen", async () => {
    const pocket = await fakeTts(healthyPocket);
    const qwen = await fakeTts(healthyQwen);
    const tts = router(pocket, { url: qwen.url });

    expect(await collect(tts.stream("Tomorrow it will rain.", undefined, "en"))).toEqual(
      cat(POCKET_PCM),
    );
    expect(await collect(tts.stream("Ok.", undefined, null))).toEqual(cat(POCKET_PCM));
    expect(await collect(tts.stream("Bonjour.", undefined, "fr"))).toEqual(cat(POCKET_PCM));
    expect(await collect(tts.stream("Ciao."))).toEqual(cat(POCKET_PCM)); // no hint at all
    expect(await collect(tts.stream("Morgen wird es mild.", undefined, "de"))).toEqual(
      cat(QWEN_PCM),
    );
    expect(await collect(tts.stream("明日は晴れです。", undefined, "ja"))).toEqual(cat(QWEN_PCM));

    expect(pocket.requests).toHaveLength(4);
    expect(qwen.requests).toHaveLength(2);
  });

  test("de with de.wav missing, or de.txt empty → Pocket", async () => {
    const pocket = await fakeTts(healthyPocket);
    const qwen = await fakeTts(healthyQwen);

    const noWav = router(pocket, {
      url: qwen.url,
      voices: loadTts2Voices(voicesDir({ "de.txt": "Morgen wird es mild." }), () => {}),
    });
    expect(await collect(noWav.stream("Morgen wird es mild.", undefined, "de"))).toEqual(
      cat(POCKET_PCM),
    );

    const emptyTxt = router(pocket, {
      url: qwen.url,
      voices: loadTts2Voices(voicesDir({ "de.wav": "RIFF fake", "de.txt": "  " }), () => {}),
    });
    expect(await collect(emptyTxt.stream("Morgen wird es mild.", undefined, "de"))).toEqual(
      cat(POCKET_PCM),
    );
    expect(qwen.requests).toHaveLength(0);
    expect(pocket.requests).toHaveLength(2);
  });

  test("the tts2 request matches the verified shape field for field", async () => {
    const pocket = await fakeTts(healthyPocket);
    const qwen = await fakeTts(healthyQwen);
    const dir = voicesDir(FULL_VOICES);
    const tts = router(pocket, { url: qwen.url, voices: loadTts2Voices(dir, () => {}) });

    await collect(tts.stream("Morgen wird es mild.", undefined, "de"));

    expect(qwen.requests).toHaveLength(1);
    const req = qwen.requests[0]!;
    expect(req.headers["content-type"]).toBe("application/json");
    expect(req.headers.accept).toBe("text/event-stream");
    const wav = path.resolve(dir, "de.wav");
    expect(JSON.parse(req.body)).toEqual({
      model: "qwen",
      input: "Morgen wird es mild.",
      voice: wav,
      voice_ref: wav,
      reference_text: "Morgen wird es in Zürich mild.",
      response_format: "pcm",
      stream_format: "sse",
      options: {
        language: "de",
        voice_ref: wav,
        reference_text: "Morgen wird es in Zürich mild.",
      },
    });
  });

  test("tts2 disabled: a German sentence goes to Pocket with the exact current body", async () => {
    const pocket = await fakeTts(healthyPocket);
    const tts = new TTS(pocket.url, "pocket-it", "eponine");

    await collect(tts.stream("Morgen wird es mild.", undefined, "de"));

    expect(pocket.requests).toHaveLength(1);
    expect(JSON.parse(pocket.requests[0]!.body)).toEqual({
      model: "pocket-it",
      input: "Morgen wird es mild.",
      voice: "eponine",
      response_format: "pcm",
      stream_format: "sse",
    });
  });

  test("Pocket at a rate other than 24 kHz disables tts2 for the session", async () => {
    const wav = Buffer.alloc(44);
    wav.write("RIFF", 0, "latin1");
    wav.writeUInt32LE(16000, 24); // the rate detectRate() reads out of the warmup WAV
    const pocket = await fakeTts((res, body) => {
      // the warmup ("Pronto.") gets the off-rate WAV, real sentences get SSE
      if (JSON.parse(body).input === "Pronto.") {
        res.writeHead(200, { "Content-Type": "audio/wav" });
        res.end(wav);
      } else {
        healthyPocket(res);
      }
    });
    const qwen = await fakeTts(healthyQwen);
    const logs: string[] = [];
    const tts = router(pocket, { url: qwen.url }, { logs });

    expect(await tts.detectRate()).toBe(16000);
    expect(logs).toEqual(["⚠ tts2 disabled: Pocket runs at 16000 Hz, Qwen3-TTS at 24000 Hz"]);
    expect(await collect(tts.stream("Morgen wird es mild.", undefined, "de"))).toEqual(
      cat(POCKET_PCM),
    );
    expect(qwen.requests).toHaveLength(0);
  });
});

// ── failure fallback + breaker ───────────────────────────────────────────────

describe("RoutedTTS — tts2 failures never drop a sentence", () => {
  test("connect refused → the same sentence out of Pocket, one log line", async () => {
    const pocket = await fakeTts(healthyPocket);
    const logs: string[] = [];
    const url = await refusedUrl();
    const tts = router(pocket, { url }, { logs });

    expect(await collect(tts.stream("Morgen wird es mild.", undefined, "de"))).toEqual(
      cat(POCKET_PCM),
    );
    expect(pocket.requests).toHaveLength(1);
    expect(JSON.parse(pocket.requests[0]!.body).input).toBe("Morgen wird es mild.");
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain(`⚠ tts2 ${url} failed (`);
    expect(logs[0]).toContain("speaking via Pocket for 60 s");
  });

  test("HTTP 500 → Pocket; the breaker skips tts2, and 60 s later it is tried again", async () => {
    const pocket = await fakeTts(healthyPocket);
    let qwenRespond: Respond = (res) => {
      res.writeHead(500);
      res.end("boom");
    };
    const qwen = await fakeTts((res, body) => qwenRespond(res, body));
    let nowMs = 1_000_000;
    const logs: string[] = [];
    const tts = router(pocket, { url: qwen.url }, { logs, now: () => nowMs });

    // pre-audio failure: the same sentence is replayed on Pocket
    expect(await collect(tts.stream("Morgen wird es mild.", undefined, "de"))).toEqual(
      cat(POCKET_PCM),
    );
    expect(qwen.requests).toHaveLength(1);
    expect(pocket.requests).toHaveLength(1);
    expect(logs).toHaveLength(1);

    // the breaker routes the next sentences straight to Pocket — tts2 is not contacted
    expect(await collect(tts.stream("Und übermorgen?", undefined, "de"))).toEqual(cat(POCKET_PCM));
    expect(await collect(tts.stream("Noch ein Satz.", undefined, "de"))).toEqual(cat(POCKET_PCM));
    expect(qwen.requests).toHaveLength(1);
    expect(pocket.requests).toHaveLength(3);
    expect(logs).toHaveLength(1); // no log spam while the breaker is open

    // 60 s later the next eligible sentence tries tts2 again — healthy again now
    nowMs += 61_000;
    qwenRespond = healthyQwen;
    expect(await collect(tts.stream("Und am Mittwoch?", undefined, "de"))).toEqual(cat(QWEN_PCM));
    expect(qwen.requests).toHaveLength(2);
    expect(pocket.requests).toHaveLength(3);
  });

  test("an error event before audio → the same sentence out of Pocket", async () => {
    const pocket = await fakeTts(healthyPocket);
    const qwen = await fakeTts((res) =>
      sendSse(res, `data: ${JSON.stringify({ type: "error", message: "no voice" })}\n\n`),
    );
    const tts = router(pocket, { url: qwen.url });

    expect(await collect(tts.stream("Morgen wird es mild.", undefined, "de"))).toEqual(
      cat(POCKET_PCM),
    );
    expect(pocket.requests).toHaveLength(1);
  });

  test("a failure after the first chunk ends the sentence — never replayed — and opens the breaker", async () => {
    const pocket = await fakeTts(healthyPocket);
    const qwen = await fakeTts((res) =>
      sendSse(
        res,
        `data: ${JSON.stringify({ type: "speech.audio.delta", audio: QWEN_PCM[0]!.toString("base64") })}\n\n` +
          `data: ${JSON.stringify({ type: "error", message: "gpu gone" })}\n\n`,
      ),
    );
    const logs: string[] = [];
    const tts = router(pocket, { url: qwen.url }, { logs });

    // only the audio that was already out: no Pocket replay of the same sentence
    expect(await collect(tts.stream("Morgen wird es mild.", undefined, "de"))).toEqual(
      QWEN_PCM[0]!,
    );
    expect(pocket.requests).toHaveLength(0);
    expect(logs).toHaveLength(1);

    // the next sentence goes to Pocket (breaker), tts2 stays untouched
    expect(await collect(tts.stream("Der nächste Satz.", undefined, "de"))).toEqual(
      cat(POCKET_PCM),
    );
    expect(qwen.requests).toHaveLength(1);
    expect(pocket.requests).toHaveLength(1);
  });

  test("an abort mid-tts2-stream is a barge-in: AbortError, no Pocket, no log, no breaker", async () => {
    const pocket = await fakeTts(healthyPocket);
    let hang = true;
    const qwen = await fakeTts((res) => {
      if (hang) {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write(
          `data: ${JSON.stringify({ type: "speech.audio.delta", audio: QWEN_PCM[0]!.toString("base64") })}\n\n`,
        );
        // …and then silence: only the abort can end this stream
      } else {
        healthyQwen(res);
      }
    });
    const logs: string[] = [];
    const tts = router(pocket, { url: qwen.url }, { logs });
    const ctl = new AbortController();

    const it = tts.stream("Morgen wird es mild.", ctl.signal, "de");
    const first = await it.next(); // the first chunk made it out
    expect(first.done).toBe(false);
    const pending = it.next();
    setTimeout(() => ctl.abort(), 20);
    let err: unknown = null;
    try {
      await pending;
    } catch (e) {
      err = e;
    }
    expect(err).not.toBeNull();
    expect(isAbortError(err)).toBe(true);
    expect(pocket.requests).toHaveLength(0); // no fallback replay
    expect(logs).toHaveLength(0); // not a failure: nothing logged

    // …and no breaker either: the next eligible sentence tries tts2 again
    hang = false;
    expect(await collect(tts.stream("Noch ein Versuch.", undefined, "de"))).toEqual(cat(QWEN_PCM));
    expect(qwen.requests).toHaveLength(2);
  });

  test("repeated failures log at most once per 60 s", async () => {
    const pocket = await fakeTts(healthyPocket);
    const qwen = await fakeTts((res) => {
      res.writeHead(500);
      res.end("boom");
    });
    let nowMs = 0;
    const logs: string[] = [];
    const tts = router(pocket, { url: qwen.url }, { logs, now: () => nowMs });

    await collect(tts.stream("Erster Satz.", undefined, "de")); // failure 1 → log 1
    nowMs += 61_000;
    await collect(tts.stream("Zweiter Satz.", undefined, "de")); // failure 2 → log 2
    nowMs += 30_000;
    await collect(tts.stream("Dritter Satz.", undefined, "de")); // breaker: no attempt
    nowMs += 31_000;
    await collect(tts.stream("Vierter Satz.", undefined, "de")); // failure 3 → log 3
    expect(qwen.requests).toHaveLength(3);
    expect(logs).toHaveLength(3);
    for (const line of logs) expect(line).toContain("speaking via Pocket for 60 s");
  });
});

// ── SSE decoding (recorded fixture, mis-aligned chunks) ─────────────────────

/** The events of `tests/fixtures/qwen3-tts-sse.txt`, decoded the way streamQwen does. */
async function decodePcm(chunks: AsyncIterable<Uint8Array>): Promise<Buffer> {
  const parts: Buffer[] = [];
  for await (const data of sseData(chunks)) {
    const payload = data.trim();
    if (payload === "[DONE]") break;
    let ev: Record<string, unknown>;
    try {
      ev = JSON.parse(payload);
    } catch {
      continue;
    }
    if (ev.type === "speech.audio.delta") parts.push(Buffer.from(ev.audio as string, "base64"));
    if (ev.type === "speech.audio.done") break;
  }
  return Buffer.concat(parts);
}

async function* chunked(buf: Buffer, sizes: number[]): AsyncGenerator<Uint8Array> {
  let off = 0;
  let i = 0;
  while (off < buf.length) {
    const n = sizes[i++ % sizes.length]!;
    yield buf.subarray(off, off + n);
    off += n;
  }
}

describe("Qwen3-TTS SSE decoding", () => {
  const fixture = fs.readFileSync(path.join(ROOT, "tests", "fixtures", "qwen3-tts-sse.txt"));
  // AAEC + AwQFBgc= + CQoL + DA0ODw==
  const expectedPcm = Buffer.from([0, 1, 2, 3, 4, 5, 6, 7, 9, 10, 11, 12, 13, 14, 15]);

  test("the fixture decodes to the exact concatenated PCM", async () => {
    expect(await decodePcm(chunked(fixture, [fixture.length]))).toEqual(expectedPcm);
  });

  test("mis-aligned chunks — a data: line and a base64 token split mid-way — lose nothing", async () => {
    // 1/2/3-byte slices cut the "data:" prefix and the base64 payloads mid-token; the
    // pre-sseData parser (split each raw chunk on "\n", no carry-over) dropped exactly those
    expect(await decodePcm(chunked(fixture, [1, 2, 3, 5, 7, 11]))).toEqual(expectedPcm);
  });

  test("the same fixture served in mis-aligned writes streams through RoutedTTS intact", async () => {
    const pocket = await fakeTts(healthyPocket);
    const qwen = await fakeTts((res) => {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      let off = 0;
      let i = 0;
      const sizes = [1, 2, 3, 5, 7, 11];
      while (off < fixture.length) {
        const n = sizes[i++ % sizes.length]!;
        res.write(fixture.subarray(off, off + n));
        off += n;
      }
      res.end();
    });
    const tts = router(pocket, { url: qwen.url });

    expect(await collect(tts.stream("Morgen wird es mild.", undefined, "de"))).toEqual(expectedPcm);
    expect(pocket.requests).toHaveLength(0);
  });
});
