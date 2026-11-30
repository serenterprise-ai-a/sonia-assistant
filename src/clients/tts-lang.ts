/**
 * Interim reply-language detection for TTS routing (`TTS2_ENABLED`): which language a
 * reply *sentence* should be spoken in, decided from the text alone.
 *
 * TODO(CHO-1437): once the harness decides the reply language itself (its
 * `detectLanguage` covers en/de/fr/it/es), prefer that decision and delete this file.
 * It lives in `src/clients/` — not `src/harness/` — so the two never collide, and it
 * knows `ja`, which the harness detector does not.
 *
 * Deliberately small and dependency-free: kana script for Japanese, a French/Spanish/
 * Italian stop-word guard (the spec keeps those replies on Pocket), then a German vs
 * English score from umlauts/ß plus two function-word sets. Everything uncertain
 * returns `null`, which routes to Pocket — the safe default voice.
 */

export type TtsLang = "ja" | "de" | "en";

const KANA = /\p{Script=Hiragana}|\p{Script=Katakana}/u;
const HAN = /\p{Script=Han}/u;

/** ≈40 high-frequency German function words (kept clear of English and Romance
 *  look-alikes — "es"/"du" are Spanish/French words too, so they are out).
 *  "des" stays IN although it is also the French plural article: it is a core
 *  German genitive ("im Laufe des Tages"), and French sentences are caught by
 *  other, unambiguous guard words anyway. */
const DE_WORDS = new Set([
  "der",
  "die",
  "das",
  "den",
  "dem",
  "des",
  "und",
  "ist",
  "sind",
  "nicht",
  "ich",
  "wir",
  "ihr",
  "er",
  "sie",
  "ein",
  "eine",
  "einen",
  "mit",
  "auf",
  "für",
  "von",
  "zu",
  "morgen",
  "heute",
  "gestern",
  "bitte",
  "danke",
  "ja",
  "nein",
  "auch",
  "noch",
  "schon",
  "sehr",
  "wie",
  "wo",
  "jetzt",
  "aber",
  "weil",
]);

/** ≈40 high-frequency English function words. */
const EN_WORDS = new Set([
  "the",
  "and",
  "is",
  "are",
  "not",
  "you",
  "we",
  "it",
  "a",
  "an",
  "with",
  "on",
  "for",
  "of",
  "to",
  "tomorrow",
  "today",
  "yesterday",
  "please",
  "thanks",
  "yes",
  "no",
  "also",
  "still",
  "very",
  "how",
  "what",
  "where",
  "now",
  "but",
  "or",
  "if",
  "because",
  "will",
  "would",
  "can",
  "could",
  "this",
  "that",
  "there",
]);

/**
 * High-frequency French/Spanish/Italian function words. The spec routes those replies
 * to Pocket, so one hit forces `null` — without the guard a Romance word that looks
 * German ("es", "du") drags the whole sentence onto the German voice, and per-reply
 * stickiness keeps it there. Only unambiguous words qualify: anything that is also a
 * German or English word stays out — "es"/"du"/"des" (French article, German genitive),
 * "je"/"tu"/"au"/"mais"/"elle" (French, but German too), "los"/"las" (German as well),
 * "sei"/"per"/"come"/"no" (Italian, but German/English too) — and so do accented
 * spellings ("très", "mañana"), which the tokenizer below never produces. Real
 * fr/es/it sentences using those dropped words still carry a guard word here
 * ("le/la/est/et/il/el/y/…"), so the guard fires anyway.
 */
const ROMANCE_WORDS = new Set([
  // French
  "le",
  "les",
  "une",
  "est",
  "et",
  "dans",
  "pour",
  "avec",
  "il",
  "nous",
  "vous",
  "pas",
  "ce",
  "cette",
  "qui",
  "que",
  "aux",
  "ou",
  "donc",
  "mon",
  "mes",
  "ses",
  "sont",
  "ont",
  "fait",
  "vais",
  // Spanish
  "el",
  "la",
  "un",
  "una",
  "y",
  "por",
  "para",
  "con",
  "pero",
  "hoy",
  "ayer",
  "muy",
  "todo",
  "esta",
  "este",
  "eso",
  "yo",
  "ella",
  "como",
  "cuando",
  "donde",
  "porque",
  "siempre",
  "ahora",
  "nada",
  "gracias",
  "voy",
  // Italian
  "gli",
  "che",
  "non",
  "di",
  "oggi",
  "domani",
  "ieri",
  "sono",
  "molto",
  "tutto",
  "questo",
  "questa",
  "io",
  "lui",
  "lei",
  "anche",
  "ancora",
  "sempre",
  "bene",
  "grazie",
  "posso",
  "vuoi",
  "della",
]);

/**
 * The language a sentence should be *spoken* in, or `null` when unsure (→ Pocket).
 *
 *  - any hiragana/katakana → `ja`; Han without kana → `null` (could be Chinese);
 *  - a French/Spanish/Italian function word → `null` (those replies stay on Pocket);
 *  - otherwise German vs English: `ß` scores 2, each `ä/ö/ü` 1, plus one point per
 *    function word; fewer than 2 words with no umlaut/ß, a zero top score, or a tie
 *    all mean `null`.
 */
export function ttsLanguageOf(text: string): TtsLang | null {
  if (KANA.test(text)) return "ja";
  if (HAN.test(text)) return null;
  const words = text.toLowerCase().match(/[a-zäöüß]+/g) ?? [];
  if (words.some((w) => ROMANCE_WORDS.has(w))) return null;
  let de = text.includes("ß") ? 2 : 0;
  de += (text.match(/[äöüÄÖÜ]/g) ?? []).length;
  let en = 0;
  for (const w of words) {
    if (DE_WORDS.has(w)) de++;
    if (EN_WORDS.has(w)) en++;
  }
  if (words.length < 2 && !/[äöüß]/i.test(text)) return null;
  if (de === en) return null; // covers the zero top score too
  return de > en ? "de" : "en";
}

/**
 * Per-reply stickiness: one reply is one `ttsWorker` run, and its short follow-up
 * sentences ("Gerne!", "Ja.") must keep the voice the reply started with instead of
 * falling back to Pocket for one sentence. Each new reply starts from `null` again.
 */
export class ReplyLang {
  private lang: TtsLang | null = null;

  /** The language for this sentence: its own detection, else the reply's so far. */
  next(sentence: string): TtsLang | null {
    this.lang = ttsLanguageOf(sentence) ?? this.lang;
    return this.lang;
  }
}
