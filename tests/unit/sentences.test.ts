/**
 * `src/harness/sentences.ts` — the splitter between the LLM's stream and the TTS:
 * what the user hears first is whatever this decides is one speakable chunk.
 */
import { describe, expect, test } from "bun:test";
import { SentenceDedupe, SentenceSplitter } from "../../src/harness/sentences";
import { normalizeSentence } from "../../src/harness/text";

const feedAll = (s: SentenceSplitter, text: string): string[] => s.feed(text);

describe("SentenceSplitter.feed", () => {
  test("cuts on . ! ? … ; : and keeps the punctuation", () => {
    const s = new SentenceSplitter();
    expect(feedAll(s, "Ciao. Come stai? ")).toEqual(["Ciao.", "Come stai?"]);
    expect(s.flush()).toEqual([]); // nothing left over
  });

  test("a sentence with nothing after its period waits: the model may still be typing", () => {
    const s = new SentenceSplitter();
    expect(s.feed("Ciao.")).toEqual([]); // no space yet → hold it
    expect(s.feed(" Va")).toEqual(["Ciao."]);
    expect(s.flush()).toEqual(["Va"]);
  });

  test("flush() hands back the tail so a turn never ends with text unspoken", () => {
    const s = new SentenceSplitter();
    expect(s.feed("l'ultima frase senza punto")).toEqual([]);
    expect(s.flush()).toEqual(["l'ultima frase senza punto"]);
    expect(s.flush()).toEqual([]); // second flush is empty, not a repeat
  });

  test("a newline always cuts — markdown lists and paragraphs", () => {
    const s = new SentenceSplitter();
    expect(feedAll(s, "riga uno\nriga due")).toEqual(["riga uno"]);
    expect(s.flush()).toEqual(["riga due"]);
  });

  test("the FIRST sentence is cut early on a comma: something to say within ~40 chars", () => {
    const s = new SentenceSplitter();
    const out = feedAll(
      s,
      "Questa è una frase abbastanza lunga, che continua qui e non finisce mai",
    );
    expect(out[0]).toBe("Questa è una frase abbastanza lunga,");
    expect(s.flush()[0]?.startsWith("che continua")).toBe(true);
  });

  test("later text waits for 220 chars before cutting on a comma (the first-sentence rule is over)", () => {
    const s = new SentenceSplitter();
    expect(s.feed("Prima frase. ")).toEqual(["Prima frase."]); // one piece already: `first` is spent
    const long = "una frase lunghissima senza punti, ".repeat(10); // comma at 135, 340 chars
    const out = s.feed(long);
    expect(out).toHaveLength(1);
    expect(out[0]!.endsWith(",")).toBe(true);
    expect(out[0]!.length).toBeGreaterThan(120); // the comma at ≥120, not the one at 33
    expect(s.flush()[0]).toContain("senza punti");
  });

  test("pieces that carry no word (a separator line, a lone emoji) are dropped", () => {
    const s = new SentenceSplitter();
    expect(feedAll(s, "---\nvia")).toEqual([]); // `---` alone: no word
    expect(s.flush()).toEqual(["via"]);
  });
});

describe("SentenceSplitter.clean", () => {
  test("strips markdown emphasis, headings and quotes", () => {
    expect(SentenceSplitter.clean("**grassetto** e _corsivo_")).toBe("grassetto e corsivo");
    expect(SentenceSplitter.clean("## titolo")).toBe("titolo");
    expect(SentenceSplitter.clean("`codice` > citazione")).toBe("codice citazione");
  });

  test("keeps the link text, drops the URL", () => {
    expect(SentenceSplitter.clean("leggi [il post](https://esempio.it/x)")).toBe("leggi il post");
  });

  test("drops emoji and collapses whitespace", () => {
    expect(SentenceSplitter.clean("ciao 🎉  mondo   !")).toBe("ciao mondo !");
  });
});

/**
 * CHO-1437 — one reply end to end, simulated the way `speak()` in
 * src/harness/assistant.ts runs it: the raw stream (newlines still in it) is fed to a
 * SentenceSplitter — char by char, the finest a token stream can arrive — every piece
 * goes through the reply's one SentenceDedupe, and the pieces kept are both what the
 * voice says and, joined with " ", exactly the text the bubble and the history store:
 * assistant.ts builds the final text from those kept pieces, never a re-split of
 * fullText, so the two cannot disagree.
 */
const reply = (raw: string): { spoken: string[]; text: string } => {
  const splitter = new SentenceSplitter();
  const dedupe = new SentenceDedupe();
  const spoken: string[] = [];
  const speak = (p: string): void => {
    const kept = dedupe.keep(p);
    if (kept !== null) spoken.push(kept);
  };
  for (const ch of raw) for (const p of splitter.feed(ch)) speak(p);
  for (const p of splitter.flush()) speak(p);
  return { spoken, text: spoken.join(" ") };
};

/**
 * CHO-1437 — one reply never says the same sentence twice (journal sr-zh-1 07:23–07:25:
 * the same two sentences, twice in one answer). Exact repeats only, case/whitespace-
 * insensitive; the first occurrence is always kept; the scope is one reply.
 */
describe("dedupeRepeatedSentences", () => {
  test("an exact repeat is dropped, case/whitespace-insensitive", () => {
    const { spoken, text } = reply("Es ist sonnig. Morgen regnet es. es ist  sonnig.");
    expect(text).toBe("Es ist sonnig. Morgen regnet es.");
    expect(spoken).toHaveLength(2);
  });

  test("a sentence that appears only once is never dropped", () => {
    const text = "Es ist sonnig. Morgen regnet es.";
    expect(reply(text)).toEqual({ spoken: ["Es ist sonnig.", "Morgen regnet es."], text });
  });

  test("the same text again is a new reply — nothing carries over", () => {
    const text = "Va bene, arrivo subito.";
    expect(reply(text).text).toBe(text);
    expect(reply(text).text).toBe(text); // a second call: still kept
  });

  test("near-duplicates with different wording both stay", () => {
    const text = "Es ist sonnig. Es ist heute sonnig.";
    expect(reply(text).text).toBe(text);
  });

  test("normalizeSentence is the repeat key: lowercase, collapsed whitespace", () => {
    expect(normalizeSentence("  Es ist   SONNIG. ")).toBe("es ist sonnig.");
    expect(normalizeSentence("es ist sonnig.")).toBe(normalizeSentence("Es ist  sonnig."));
  });
});

/**
 * CHO-1437 review — the dedupe must drop repeated *sentences*, never repeated
 * fragments. The splitter cuts at ":", ";" and newlines, so a 7-day forecast arrives
 * as "Monday:" / "sunny." / "Tuesday:" / "sunny." and a piece that follows a label is
 * that label's value, not a standalone sentence: it is keyed together with the label,
 * so the same condition under a different day is a different sentence and always
 * stays. Whatever the condition's length or shape, no day's forecast may be lost —
 * and the text the bubble/history keep is exactly what the voice said.
 */
describe("SentenceDedupe — label values are never repeat candidates", () => {
  test("a 7-day forecast keeps every day's condition, however often it repeats", () => {
    const en = "Monday: sunny. Tuesday: sunny. Wednesday: rain, chance of rain 80%.";
    expect(reply(en)).toEqual({
      spoken: [
        "Monday:",
        "sunny.",
        "Tuesday:",
        "sunny.",
        "Wednesday:",
        "rain, chance of rain 80%.",
      ],
      text: en,
    });
    const de = "Montag: sonnig. Dienstag: sonnig. Mittwoch: Regen.";
    expect(reply(de).text).toBe(de);
    expect(reply(de).spoken.join(" ")).toBe(de);
  });

  test("a 3-word condition after a day label stays (review round 2, input 1)", () => {
    const text = "Montag: Es bleibt trocken. Dienstag: Es bleibt trocken. Mittwoch: Regen.";
    const { spoken } = reply(text);
    expect(spoken.join(" ")).toBe(text); // Tuesday keeps its forecast
    expect(spoken).toContain("Dienstag:");
    expect(spoken).toContain("Es bleibt trocken."); // twice: once per label
  });

  test("bulleted EN week with 5-word conditions: voice and bubble agree (review input 2)", () => {
    const raw =
      "Here's the week:\n- Monday: partly cloudy with light rain\n- Tuesday: partly cloudy with light rain\n- Wednesday: clear";
    const { spoken, text } = reply(raw);
    expect(spoken.join(" ")).toBe(text); // no day's condition lost…
    expect(spoken).toContain("partly cloudy with light rain"); // …twice
    expect(text).toBe(
      "Here's the week: - Monday: partly cloudy with light rain - Tuesday: partly cloudy with light rain - Wednesday: clear",
    );
  });

  test("bulleted DE week with a comma condition: voice and bubble agree (review input 3)", () => {
    const raw =
      "- Montag: leicht bewölkt, kein Regen\n- Dienstag: leicht bewölkt, kein Regen\n- Mittwoch: Regen";
    const { spoken, text } = reply(raw);
    expect(spoken.join(" ")).toBe(text);
    expect(spoken).toContain("leicht bewölkt, kein Regen"); // twice
    expect(text).toBe(
      "- Montag: leicht bewölkt, kein Regen - Dienstag: leicht bewölkt, kein Regen - Mittwoch: Regen",
    );
  });

  test("bulleted list: the voice speaks every piece the bubble keeps", () => {
    const raw = "Die Woche in Zürich:\n- Montag: sonnig\n- Dienstag: sonnig\n- Mittwoch: bewölkt";
    const { spoken, text } = reply(raw);
    expect(spoken).toEqual([
      "Die Woche in Zürich:",
      "- Montag:",
      "sonnig",
      "- Dienstag:",
      "sonnig",
      "- Mittwoch:",
      "bewölkt",
    ]);
    expect(text).toBe(spoken.join(" "));
  });

  test("the same labelled sentence twice is still dropped", () => {
    const raw =
      "Weather in Zürich: sunny all day. Traffic in Zürich: smooth. Weather in Zürich: sunny all day.";
    const { spoken, text } = reply(raw);
    expect(spoken).toEqual([
      "Weather in Zürich:",
      "sunny all day.",
      "Traffic in Zürich:",
      "smooth.",
    ]);
    expect(text).toBe("Weather in Zürich: sunny all day. Traffic in Zürich: smooth.");
  });

  test("the journal repeat is still dropped — on the voice and in the text alike", () => {
    const raw = "Es ist sonnig. Morgen regnet es. Es ist sonnig. Morgen regnet es.";
    const { spoken, text } = reply(raw);
    expect(spoken).toEqual(["Es ist sonnig.", "Morgen regnet es."]);
    expect(text).toBe("Es ist sonnig. Morgen regnet es.");
  });
});
