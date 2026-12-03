/**
 * Offline reply-language detection (CHO-1437).
 *
 * The ASR (`LiveTranscription`) only *sends* a language hint and returns plain text —
 * there is no detected-language field to read (see `src/clients/audiocpp.ts`). So with
 * the spoken language on Auto (`ASR_LANGUAGE=""`) the harness guesses the language of
 * the user's own words here: a stopword/function-word scorer for en/de/fr/it/es plus a
 * few cheap orthographic signals (German ß/umlauts, Spanish ñ/¿/¡, French ç/œ and
 * apostrophe elisions like l'/d'). No dependencies, no network, no model.
 *
 * Deliberately conservative: under 3 words, or no clear winner, means `null` — "no
 * instruction" — and the system prompt's default still applies. A wrong guess would
 * order the model into the wrong language; no guess never does.
 */

import type { AsrLanguage } from "../config";
import type { Locale } from "../i18n";

/** The languages the detector can name — `AsrLanguage` without the "auto" empty string. */
export type DetectedLanguage = Exclude<AsrLanguage, "">;

/** The languages the stopword scorer can tell apart (Latin script). The picker also
 *  offers th/ja (CHO-1433); those are never *detected* here, only named below. */
type StopwordLanguage = "en" | "de" | "fr" | "it" | "es";
const LANGS: StopwordLanguage[] = ["en", "de", "fr", "it", "es"];

/**
 * Very common function words per language. Collisions are left in on purpose ("in" is
 * en/de/it, "la" fr/it/es, "si" fr/es): a shared word votes for every language that owns
 * it, so it can pad a score but never break a tie unfairly. Accented forms are kept
 * distinct ("sì" it ≠ "si" fr/es, "è" it ≠ "est" fr) — they are the strong signals.
 */
const STOPWORDS: Record<StopwordLanguage, ReadonlySet<string>> = {
  en: new Set([
    "the",
    "and",
    "is",
    "are",
    "was",
    "were",
    "to",
    "of",
    "a",
    "an",
    "in",
    "on",
    "for",
    "with",
    "at",
    "as",
    "or",
    "but",
    "if",
    "not",
    "no",
    "this",
    "that",
    "it",
    "i",
    "you",
    "he",
    "she",
    "we",
    "they",
    "me",
    "him",
    "her",
    "us",
    "them",
    "my",
    "your",
    "do",
    "does",
    "have",
    "has",
    "will",
    "would",
    "can",
    "could",
    "what",
    "who",
    "when",
    "where",
    "why",
    "how",
    "here",
    "there",
    "today",
    "tomorrow",
    "please",
    "thanks",
    "thank",
    "yes",
    "like",
  ]),
  de: new Set([
    "der",
    "die",
    "das",
    "den",
    "dem",
    "des",
    "ein",
    "eine",
    "einen",
    "und",
    "oder",
    "aber",
    "ist",
    "sind",
    "war",
    "sein",
    "hat",
    "haben",
    "hatte",
    "wird",
    "werden",
    "ich",
    "du",
    "er",
    "sie",
    "es",
    "wir",
    "ihr",
    "nicht",
    "kein",
    "keine",
    "mit",
    "für",
    "auf",
    "zu",
    "von",
    "bei",
    "nach",
    "über",
    "in",
    "wie",
    "was",
    "wer",
    "wo",
    "wann",
    "warum",
    "welche",
    "heute",
    "morgen",
    "gestern",
    "bitte",
    "danke",
    "ja",
    "nein",
    "sehr",
    "auch",
    "nur",
    "hier",
    "jetzt",
    "wenn",
    "dann",
    "weil",
    "dass",
    "kann",
    "muss",
  ]),
  fr: new Set([
    "le",
    "la",
    "les",
    "des",
    "du",
    "de",
    "un",
    "une",
    "et",
    "ou",
    "mais",
    "est",
    "sont",
    "était",
    "être",
    "a",
    "ont",
    "avoir",
    "ai",
    "je",
    "tu",
    "il",
    "elle",
    "nous",
    "vous",
    "ils",
    "elles",
    "ne",
    "pas",
    "non",
    "oui",
    "avec",
    "pour",
    "sur",
    "dans",
    "par",
    "au",
    "aux",
    "en",
    "ce",
    "cette",
    "ces",
    "qui",
    "que",
    "où",
    "quand",
    "comment",
    "pourquoi",
    "quel",
    "quelle",
    "demain",
    "hier",
    "merci",
    "bonjour",
    "très",
    "bien",
    "aussi",
    "maintenant",
    "si",
    "tout",
    "fait",
    "temps",
    "à",
  ]),
  it: new Set([
    "il",
    "lo",
    "la",
    "i",
    "gli",
    "le",
    "un",
    "uno",
    "una",
    "di",
    "del",
    "dello",
    "della",
    "dei",
    "degli",
    "delle",
    "e",
    "o",
    "ma",
    "è",
    "sono",
    "era",
    "essere",
    "ha",
    "hanno",
    "avere",
    "io",
    "tu",
    "lui",
    "lei",
    "noi",
    "voi",
    "loro",
    "non",
    "sì",
    "con",
    "per",
    "su",
    "tra",
    "fra",
    "in",
    "da",
    "a",
    "come",
    "dove",
    "quando",
    "cosa",
    "chi",
    "quale",
    "oggi",
    "domani",
    "ieri",
    "grazie",
    "ciao",
    "molto",
    "bene",
    "anche",
    "solo",
    "adesso",
    "sempre",
    "se",
    "tempo",
    "più",
    "tutto",
    "questo",
    "questa",
    "che",
    "mi",
    "ti",
    "ci",
    "al",
    "alla",
    "nel",
    "nella",
    "fa",
  ]),
  es: new Set([
    "el",
    "la",
    "los",
    "las",
    "del",
    "al",
    "un",
    "una",
    "unos",
    "unas",
    "y",
    "o",
    "pero",
    "es",
    "son",
    "era",
    "ser",
    "está",
    "están",
    "estoy",
    "fue",
    "ha",
    "han",
    "hay",
    "yo",
    "tú",
    "usted",
    "él",
    "ella",
    "nosotros",
    "ellos",
    "no",
    "sí",
    "con",
    "por",
    "para",
    "en",
    "sobre",
    "entre",
    "hasta",
    "desde",
    "donde",
    "cuando",
    "como",
    "qué",
    "quién",
    "cuál",
    "hoy",
    "mañana",
    "ayer",
    "gracias",
    "hola",
    "muy",
    "bien",
    "también",
    "ahora",
    "siempre",
    "si",
    "tiempo",
    "día",
    "más",
    "todo",
    "este",
    "esta",
    "esto",
    "ese",
    "esa",
    "eso",
    "que",
    "a",
    "hace",
    "aquí",
  ]),
};

/** Letters only — "morgen?" and "l'amour" tokenize to countable words ("l", "amour"). */
const WORD = /[\p{L}]+/gu;

const count = (text: string, re: RegExp): number => text.match(re)?.length ?? 0;

/**
 * The language of one user utterance, or `null` for "no instruction": fewer than 3
 * words (split on whitespace after stripping punctuation), a zero top score, or a tie
 * for the top. The journal case this exists for: «Wie ist das Wetter in Zürich morgen?»
 * must come back `de` (sr-zh-1, 07:23–07:25 UTC — it was answered in English).
 */
export function detectLanguage(text: string): AsrLanguage | null {
  const words = text.toLowerCase().match(WORD) ?? [];
  if (words.length < 3) return null;
  const score: Record<StopwordLanguage, number> = { en: 0, de: 0, fr: 0, it: 0, es: 0 };
  for (const w of words) {
    for (const lang of LANGS) if (STOPWORDS[lang].has(w)) score[lang]++;
  }
  // Orthographic giveaways: one umlaut is worth a stopword, ß/ñ/¿/¡/ç/œ two.
  const lower = text.toLowerCase();
  score.de += 2 * count(lower, /ß/g) + count(lower, /[äöü]/g);
  score.es += 2 * count(lower, /[ñ¿¡]/g);
  score.fr += 2 * count(lower, /[çœ]/g);
  // French word-initial elisions (l', d', j', qu'…): the letter starts the word, which
  // English contractions ("don't", "it's") never do.
  score.fr += count(lower, /(?:^|[^\p{L}])[cdjlmnqst]u?'/gu);
  let best: StopwordLanguage | null = null;
  let top = 0;
  let tie = false;
  for (const lang of LANGS) {
    if (score[lang] > top) {
      best = lang;
      top = score[lang];
      tie = false;
    } else if (score[lang] === top) {
      tie = true;
    }
  }
  return top === 0 || tie ? null : best;
}

/**
 * The language's name as the prompt instruction says it, per catalogue locale: the `en`
 * catalogue says "German", the `it` one "tedesco" — the instruction is written in the
 * catalogue's own language, exactly like `prompt.langDefault` above it.
 */
const LANGUAGE_NAMES: Record<Locale, Record<DetectedLanguage, string>> = {
  en: {
    en: "English",
    de: "German",
    fr: "French",
    it: "Italian",
    es: "Spanish",
    ja: "Japanese",
    th: "Thai",
  },
  it: {
    en: "inglese",
    de: "tedesco",
    fr: "francese",
    it: "italiano",
    es: "spagnolo",
    ja: "giapponese",
    th: "tailandese",
  },
};

export function languageName(locale: Locale, lang: DetectedLanguage): string {
  return LANGUAGE_NAMES[locale][lang];
}
