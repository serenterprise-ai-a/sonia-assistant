/**
 * `OfflineTranscription` (Qwen3-ASR, `ASR_MODE=offline`) against a fake HTTP server —
 * no audio.cpp needed. The client buffers the utterance and POSTs one multipart WAV to
 * `/v1/audio/transcriptions` at `finish()`; failures set `failed` and resolve `""` so
 * the harness can speak its fallback line.
 */

import { afterEach, describe, expect, test } from "bun:test";
import {
  createAsrSession,
  LiveTranscription,
  OfflineTranscription,
} from "../../src/clients/audiocpp";
import { Config } from "../../src/config";

type Captured = {
  model: string | null;
  language: string | null;
  filename: string;
  type: string;
  /** The file part's raw headers: Bun's formData parser normalises the MIME type
   *  (audio/wav → audio/x-wav), so the wire format is asserted here instead. */
  partHeaders: string;
  wav: Buffer;
};

/** A fake `/v1/audio/transcriptions`: captures the multipart, answers `answer`. */
function startFake(handler?: (req: Request) => Response | Promise<Response>): {
  url: string;
  captured: Captured[];
  requests: number;
  stop: () => void;
} {
  const captured: Captured[] = [];
  const state = { requests: 0 };
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      state.requests++;
      if (handler) return handler(req);
      const raw = Buffer.from(await req.arrayBuffer());
      const fd = await new Request("http://fake/", {
        method: "POST",
        headers: { "content-type": req.headers.get("content-type") ?? "" },
        body: raw,
      }).formData();
      const file = fd.get("file") as File;
      const at = raw.indexOf("utterance.wav");
      captured.push({
        model: fd.get("model") === null ? null : String(fd.get("model")),
        language: fd.get("language") === null ? null : String(fd.get("language")),
        filename: file.name,
        type: file.type,
        partHeaders: raw.subarray(Math.max(0, at - 200), at + 200).toString("latin1"),
        wav: Buffer.from(await file.arrayBuffer()),
      });
      return Response.json({ text: " Guten Tag " });
    },
  });
  return {
    url: `http://127.0.0.1:${server.port}`,
    captured,
    get requests() {
      return state.requests;
    },
    stop: () => server.stop(true),
  };
}

/** A handler that never answers (the timeout/abort tests' dead server). */
const hang = (): Promise<Response> => new Promise<Response>(() => {});

describe("OfflineTranscription", () => {
  let fake: ReturnType<typeof startFake> | null = null;
  afterEach(() => {
    fake?.stop();
    fake = null;
  });

  test("posts one WAV at finish(): RIFF/WAVE, 16 kHz mono s16, data = the bytes sent", async () => {
    fake = startFake();
    const asr = new OfflineTranscription(fake.url, "qwen3-asr", "de");
    await asr.open();
    const pcm = new Uint8Array(32000).fill(7); // 1 s of 16 kHz s16
    asr.send(pcm.subarray(0, 10000)); // split sends must concatenate
    asr.send(pcm.subarray(10000));
    await asr.finish(0, 2000);

    expect(fake.captured).toHaveLength(1);
    const { wav, filename, partHeaders } = fake.captured[0]!;
    expect(filename).toBe("utterance.wav");
    expect(partHeaders).toContain('filename="utterance.wav"');
    expect(partHeaders).toContain("Content-Type: audio/wav");
    expect(wav.subarray(0, 4).toString("latin1")).toBe("RIFF");
    expect(wav.subarray(8, 12).toString("latin1")).toBe("WAVE");
    expect(wav.readUInt16LE(22)).toBe(1); // channels
    expect(wav.readUInt32LE(24)).toBe(16000); // sample rate
    expect(wav.readUInt16LE(34)).toBe(16); // bits per sample
    expect(wav.readUInt32LE(40)).toBe(pcm.length); // data chunk length
    expect(wav.subarray(44).equals(pcm)).toBe(true);
  });

  test("finish() resolves the trimmed text, sets text, failed stays false, no partials", async () => {
    fake = startFake();
    const partials: string[] = [];
    const asr = new OfflineTranscription(fake.url, "qwen3-asr", "", (t) => partials.push(t));
    await asr.open();
    asr.send(new Uint8Array(32000));
    const text = await asr.finish(0, 2000);

    expect(text).toBe("Guten Tag"); // the fake answers " Guten Tag "
    expect(asr.text).toContain("Guten Tag");
    expect(asr.failed).toBe(false);
    expect(partials).toEqual([]); // onPartial is accepted, never called
  });

  test("the language hint goes out as ISO-639-1, and only when non-empty", async () => {
    fake = startFake();
    const de = new OfflineTranscription(fake.url, "qwen3-asr", "de");
    await de.open();
    de.send(new Uint8Array(32000));
    await de.finish(0, 2000);
    expect(fake.captured[0]!.model).toBe("qwen3-asr");
    expect(fake.captured[0]!.language).toBe("de");

    const auto = new OfflineTranscription(fake.url, "qwen3-asr", "");
    await auto.open();
    auto.send(new Uint8Array(32000));
    await auto.finish(0, 2000);
    expect(fake.captured[1]!.language).toBeNull(); // no language field at all
  });

  test('an empty buffer resolves "" without a request, and is not a failure', async () => {
    fake = startFake();
    const asr = new OfflineTranscription(fake.url, "qwen3-asr", "");
    await asr.open();
    expect(await asr.finish(0, 2000)).toBe("");
    expect(asr.failed).toBe(false);
    expect(fake.requests).toBe(0);
  });

  test('a dead server: finish(0, 300) resolves "" in ~300 ms, failed, onError once', async () => {
    fake = startFake(hang);
    const errors: string[] = [];
    const asr = new OfflineTranscription(fake.url, "qwen3-asr", "", null, (m) => errors.push(m));
    await asr.open();
    asr.send(new Uint8Array(32000));
    const t0 = performance.now();
    const text = await asr.finish(0, 300);
    const elapsed = performance.now() - t0;

    expect(text).toBe("");
    expect(asr.failed).toBe(true);
    expect(errors).toHaveLength(1);
    expect(elapsed).toBeGreaterThanOrEqual(200); // the 300 ms timeout fired…
    expect(elapsed).toBeLessThan(2000); // …and nothing waited beyond it + slack
  });

  test("HTTP 500 → failed, and the error names the status", async () => {
    fake = startFake(() => new Response("boom", { status: 500 }));
    const errors: string[] = [];
    const asr = new OfflineTranscription(fake.url, "qwen3-asr", "", null, (m) => errors.push(m));
    await asr.open();
    asr.send(new Uint8Array(32000));
    expect(await asr.finish(0, 2000)).toBe("");
    expect(asr.failed).toBe(true);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("500");
  });

  test("a cancelled caller signal rejects with an AbortError — failed stays false", async () => {
    fake = startFake(hang);
    const asr = new OfflineTranscription(fake.url, "qwen3-asr", "");
    await asr.open();
    asr.send(new Uint8Array(32000));
    const ctl = new AbortController();
    const p = asr.finish(0, 5000, ctl.signal);
    setTimeout(() => ctl.abort(), 50);
    const err = await p.catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).name).toBe("AbortError");
    expect(asr.failed).toBe(false);
  });

  test("the buffer caps at 60 s: the newest audio is kept, the drop warns once", async () => {
    fake = startFake();
    const errors: string[] = [];
    const asr = new OfflineTranscription(fake.url, "qwen3-asr", "", null, (m) => errors.push(m));
    await asr.open();
    const CHUNK = 32000; // 1 s
    for (let i = 0; i < 63; i++) asr.send(new Uint8Array(CHUNK).fill(i)); // 63 s
    expect(errors).toHaveLength(1); // one warning per utterance, not one per chunk

    await asr.finish(0, 2000);
    const { wav } = fake.captured[0]!;
    expect(wav.readUInt32LE(40)).toBe(1_920_000); // exactly the newest 60 s
    expect(wav[44]).toBe(3); // chunks 0–2 fell off the front, chunk 3 leads
    expect(wav[wav.length - 1]).toBe(62); // …and the last chunk is still there
  });
});

describe("createAsrSession", () => {
  test("offline → OfflineTranscription, streaming (default) → LiveTranscription", () => {
    const cfg = new Config();
    expect(cfg.asrMode).toBe("streaming"); // the default keeps Voxtral
    expect(createAsrSession(cfg)).toBeInstanceOf(LiveTranscription);
    cfg.asrMode = "offline";
    expect(createAsrSession(cfg)).toBeInstanceOf(OfflineTranscription);
  });

  test("streaming guard: a th/ja pick is not sent to the live endpoint (sent as auto)", () => {
    const cfg = new Config();
    cfg.asrLanguage = "th";
    const th = createAsrSession(cfg) as unknown as { path: string };
    expect(th.path).not.toContain("language=");
    cfg.asrLanguage = "ja";
    const ja = createAsrSession(cfg) as unknown as { path: string };
    expect(ja.path).not.toContain("language=");
    cfg.asrLanguage = "de"; // a language Voxtral has still goes out
    const de = createAsrSession(cfg) as unknown as { path: string };
    expect(de.path).toContain("language=de");
  });

  test("offline mode sends every code, th/ja included", () => {
    const cfg = new Config();
    cfg.asrMode = "offline";
    cfg.asrLanguage = "th";
    const asr = createAsrSession(cfg) as unknown as { language: string };
    expect(asr.language).toBe("th");
  });
});
