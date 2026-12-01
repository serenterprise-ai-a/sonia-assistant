/**
 * `src/harness/sentences.ts` — the splitter between the LLM's stream and the TTS:
 * what the user hears first is whatever this decides is one speakable chunk.
 */
import { describe, expect, test } from "bun:test";
import {
  dedupeRepeatedSentences,
  SentenceDedupe,
  SentenceSplitter,
} from "../../src/harness/sentences";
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
 * CHO-1437 — one reply never says the same sentence twice (journal sr-zh-1 07:23–07:25:
 * the same two sentences, twice in one answer). Exact repeats only, case/whitespace-
 * insensitive; the first occurrence is always kept; the scope is one reply.
 */
describe("dedupeRepeatedSentences", () => {
  test("an exact repeat is dropped, case/whitespace-insensitive", () => {
    const out = dedupeRepeatedSentences("Es ist sonnig. Morgen regnet es. es ist  sonnig.");
    expect(out.text).toBe("Es ist sonnig. Morgen regnet es.");
    expect(out.dropped).toHaveLength(1);
  });

  test("a sentence that appears only once is never dropped", () => {
    const text = "Es ist sonnig. Morgen regnet es.";
    expect(dedupeRepeatedSentences(text)).toEqual({ text, dropped: [] });
  });

  test("the same text again is a new reply — nothing carries over", () => {
    const text = "Va bene, arrivo subito.";
    expect(dedupeRepeatedSentences(text).text).toBe(text);
    expect(dedupeRepeatedSentences(text).text).toBe(text); // a second call: still kept
  });

  test("near-duplicates with different wording both stay", () => {
    const text = "Es ist sonnig. Es ist heute sonnig.";
    expect(dedupeRepeatedSentences(text).text).toBe(text);
  });

  test("normalizeSentence is the repeat key: lowercase, collapsed whitespace", () => {
    expect(normalizeSentence("  Es ist   SONNIG. ")).toBe("es ist sonnig.");
    expect(normalizeSentence("es ist sonnig.")).toBe(normalizeSentence("Es ist  sonnig."));
  });
});

/**
 * The TTS path of one reply, simulated the way `speak()` in src/harness/assistant.ts
 * runs it: the raw stream (newlines still in it) goes through a SentenceSplitter —
 * char by char, the finest a token stream can arrive — and every piece through the
 * reply's one SentenceDedupe. What comes out is what the voice would say.
 */
const spokenPieces = (text: string): string[] => {
  const splitter = new SentenceSplitter();
  const dedupe = new SentenceDedupe();
  const out: string[] = [];
  const speak = (p: string): void => {
    const kept = dedupe.keep(p);
    if (kept !== null) out.push(kept);
  };
  for (const ch of text) for (const p of splitter.feed(ch)) speak(p);
  for (const p of splitter.flush()) speak(p);
  return out;
};

/** The bubble/history text of a reply: cleaned first, then deduped (assistant.ts). */
const finalText = (raw: string): { text: string; dropped: string[] } =>
  dedupeRepeatedSentences(SentenceSplitter.clean(raw));

/**
 * CHO-1437 review — the dedupe must drop repeated *sentences*, never repeated
 * fragments: the splitter also cuts at ":" and newlines, so a 7-day forecast arrives
 * as "Monday:" / "sunny." / "Tuesday:" / "sunny." and the repeated one-word condition
 * is a list item, not a repeated sentence. A piece needs at least 3 words
 * (`MIN_SENTENCE_WORDS`) to be a repeat candidate at all.
 */
describe("SentenceDedupe — fragments are never repeat candidates", () => {
  test("a 7-day forecast keeps every day's condition, however often it repeats", () => {
    const en = "Monday: sunny. Tuesday: sunny. Wednesday: rain, chance of rain 80%.";
    expect(finalText(en)).toEqual({ text: en, dropped: [] });
    expect(spokenPieces(en).join(" ")).toBe(en);
    const de = "Montag: sonnig. Dienstag: sonnig. Mittwoch: Regen.";
    expect(finalText(de)).toEqual({ text: de, dropped: [] });
    expect(spokenPieces(de).join(" ")).toBe(de);
  });

  test("two-word conditions are list items too: 'partly cloudy.' is never dropped", () => {
    const text = "Monday: partly cloudy. Tuesday: partly cloudy. Wednesday: sunny.";
    expect(finalText(text)).toEqual({ text, dropped: [] });
    expect(spokenPieces(text).join(" ")).toBe(text);
  });

  test("bulleted list: voice, bubble and history keep the same content", () => {
    const raw = "Die Woche in Zürich:\n- Montag: sonnig\n- Dienstag: sonnig\n- Mittwoch: bewölkt";
    const spoken = spokenPieces(raw);
    // the newline cuts make "sonnig" a piece of its own twice — both are spoken
    expect(spoken).toEqual([
      "Die Woche in Zürich:",
      "- Montag:",
      "sonnig",
      "- Dienstag:",
      "sonnig",
      "- Mittwoch:",
      "bewölkt",
    ]);
    const final = finalText(raw);
    expect(final.dropped).toEqual([]);
    expect(spoken.join(" ")).toBe(final.text);
  });

  test("the journal repeat is still dropped — on the voice and in the text alike", () => {
    const raw = "Es ist sonnig. Morgen regnet es. Es ist sonnig. Morgen regnet es.";
    const spoken = spokenPieces(raw);
    expect(spoken).toEqual(["Es ist sonnig.", "Morgen regnet es."]);
    const final = finalText(raw);
    expect(final.text).toBe("Es ist sonnig. Morgen regnet es.");
    expect(final.dropped).toEqual(["Es ist sonnig.", "Morgen regnet es."]);
    expect(spoken.join(" ")).toBe(final.text);
  });
});
