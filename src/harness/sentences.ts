/** Cuts streamed LLM text into speakable chunks; the first one is cut early. */

import { hasWords, normalizeSentence, words } from "./text";

const END = /([.!?…;:]+["»)\]]?)(\s+|$)/;
const MARKDOWN = /[*_#`>|~]+/g;
const LINK = /\[(.*?)\]\(.*?\)/g;
const EMOJI = /[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}]/gu;

export class SentenceSplitter {
  private buf = "";
  private first = true;

  static clean(text: string): string {
    let t = text.replace(MARKDOWN, "");
    t = t.replace(LINK, "$1");
    t = t.replace(EMOJI, "");
    return t.replace(/\s+/g, " ").trim();
  }

  feed(delta: string): string[] {
    this.buf += delta;
    const out: string[] = [];
    for (;;) {
      const m = END.exec(this.buf);
      let cut = -1;
      if (m && (m[2] || this.buf.length > m.index + m[0].length)) {
        cut = m.index + m[0].length;
      } else {
        const nl = this.buf.indexOf("\n");
        if (nl >= 0) {
          cut = nl + 1;
        } else if (this.first && this.buf.length > 40 && this.buf.includes(",", 20)) {
          cut = this.buf.indexOf(",", 20) + 1; // speak sooner on the first clause
        } else if (this.buf.length > 220 && this.buf.includes(",", 120)) {
          cut = this.buf.indexOf(",", 120) + 1;
        }
      }
      if (cut < 0) break;
      const piece = SentenceSplitter.clean(this.buf.slice(0, cut));
      this.buf = this.buf.slice(cut);
      if (piece && hasWords(piece)) {
        out.push(piece);
        this.first = false;
      }
    }
    return out;
  }

  flush(): string[] {
    const piece = SentenceSplitter.clean(this.buf);
    this.buf = "";
    return piece && hasWords(piece) ? [piece] : [];
  }
}

/**
 * Fewest words a piece needs before it may count as a repeated sentence (CHO-1437
 * review): the splitter also cuts at ":", ";" and newlines, so forecast text arrives
 * as fragments ("sunny.", "sonnig", "Ja.") that repeat across the days without any
 * *sentence* being repeated, and dropping them mangled exactly the weather summaries
 * this reply shape produces. Label-keying (below) already guards the list case; this
 * floor keeps tiny standalone noise out of the repeat set too.
 */
const MIN_SENTENCE_WORDS = 3;

/**
 * Per-reply dedupe (CHO-1437): the first occurrence of a sentence is kept, a later exact
 * repeat — case- and whitespace-insensitive, see `normalizeSentence` — is dropped. One
 * instance per reply: the same sentence in a *later* reply is fine, and near-duplicates
 * (different wording) are out of scope. A piece shorter than `MIN_SENTENCE_WORDS` is a
 * fragment, never a repeat candidate — and it is never entered into the set, so it
 * cannot make a later piece "repeated" either.
 *
 * The splitter cuts at ":", so a day label and its condition arrive as two pieces
 * ("Dienstag:" / "Es bleibt trocken."). A piece that directly follows a label is that
 * label's *value*, not a standalone sentence: it is keyed together with the label —
 * labels stack across a list header ("Woche:" "- Montag:" "sonnig" keys as
 * "woche: - montag: sonnig") — so "Montag: Es bleibt trocken." and "Dienstag: Es
 * bleibt trocken." are different sentences and both stay, while the same labelled
 * sentence twice is still dropped. The label state moves on with every piece, kept or
 * dropped, so it tracks the stream exactly.
 */
export class SentenceDedupe {
  private readonly seen = new Set<string>();
  private label: string | null = null;

  /** The sentence to keep, or `null` when it repeats one already kept in this reply. */
  keep(sentence: string): string | null {
    const key = normalizeSentence(sentence);
    if (!key) return sentence; // no words: nothing to recognise a repeat by
    const full = this.label !== null ? `${this.label} ${key}` : key;
    // a piece ending in ":" labels what follows; labels stack across a list header
    this.label = /:\s*$/.test(key) ? full : null;
    if (words(full).length < MIN_SENTENCE_WORDS) return sentence; // a fragment, not a sentence
    if (this.seen.has(full)) return null;
    this.seen.add(full);
    return sentence;
  }
}
