/**
 * CHO-1437 — the offline reply-language detector and the per-turn note it drives.
 *
 * The ASR returns plain text with no detected-language field, so with the spoken
 * language on Auto the harness scores the user's own words (`src/harness/lang-detect.ts`)
 * and, when a language wins clearly, the model view's latest user message carries a
 * "The user spoke <L>; answer in <L>." note — the stored history never does.
 */
import { describe, expect, test } from "bun:test";
import { Config } from "../../src/config";
import { forModel, userSpokeNote } from "../../src/harness/assistant";
import { detectLanguage, languageName } from "../../src/harness/lang-detect";
import { t } from "../../src/i18n";

describe("detectLanguage", () => {
  test("the journal sentence is German (sr-zh-1, answered in English before the fix)", () => {
    expect(detectLanguage("Wie ist das Wetter in Zürich morgen?")).toBe("de");
  });

  test("one clear sentence per language", () => {
    expect(detectLanguage("What is the weather like tomorrow?")).toBe("en");
    expect(detectLanguage("Quel temps fait-il à Paris demain ?")).toBe("fr");
    expect(detectLanguage("Che tempo fa domani a Zurigo?")).toBe("it");
    expect(detectLanguage("¿Qué tiempo hace mañana en Madrid?")).toBe("es");
  });

  test("the orthographic signals carry a sentence the stopwords cannot", () => {
    expect(detectLanguage("Müller schläft tief")).toBe("de"); // umlauts, no stopword
    expect(detectLanguage("El niño está aquí")).toBe("es"); // ñ
  });

  test("fewer than 3 words → null (punctuation stripped before counting)", () => {
    expect(detectLanguage("Ok danke")).toBeNull();
    expect(detectLanguage("danke!")).toBeNull();
    expect(detectLanguage("")).toBeNull();
  });

  test("no clear winner → null: a nonsense string, and a three-way tie", () => {
    expect(detectLanguage("blorp fizzle quux")).toBeNull(); // top score 0
    expect(detectLanguage("in en la si")).toBeNull(); // fr/it/es tie
  });
});

describe("languageName", () => {
  test("the fixed map per catalogue locale", () => {
    expect(languageName("en", "de")).toBe("German");
    expect(languageName("en", "es")).toBe("Spanish");
    expect(languageName("it", "de")).toBe("tedesco");
    expect(languageName("it", "en")).toBe("inglese");
  });
});

describe("the per-turn reply-language note (model view only)", () => {
  const historyWith = (userText: string) => [
    { role: "user" as const, content: "ciao" },
    { role: "assistant" as const, content: "Ciao!" },
    { role: "user" as const, content: userText },
  ];

  test("auto mode + a German utterance → the note on the model view's last user message", () => {
    const cfg = Config.fromEnv();
    cfg.locale = "en";
    cfg.asrLanguage = "";
    const note = userSpokeNote(cfg, "Wie ist das Wetter in Zürich morgen?");
    expect(note).toBe("The user spoke German; answer in German.");
    expect(note).toBe(t("en", "hist.userSpoke", { language: "German" }));

    const history = historyWith("Wie ist das Wetter in Zürich morgen?");
    const view = forModel(history, "", note);
    const last = view[view.length - 1]!;
    expect(String(last.content)).toContain("The user spoke German; answer in German.");
    expect(String(last.content)).toContain("Wie ist das Wetter in Zürich morgen?");
    // …and the stored history message is unchanged — the note never leaves the model view
    expect(history[history.length - 1]!.content).toBe("Wie ist das Wetter in Zürich morgen?");
    expect(history.some((m) => String(m.content).includes("The user spoke"))).toBe(false);
  });

  test("a short or ambiguous utterance produces no note", () => {
    const cfg = Config.fromEnv();
    cfg.asrLanguage = "";
    expect(userSpokeNote(cfg, "Ok danke")).toBe("");
    expect(userSpokeNote(cfg, "blorp fizzle quux")).toBe("");
  });

  test("a fixed setting produces no per-turn note — the system prompt already covers it", () => {
    const cfg = Config.fromEnv();
    cfg.asrLanguage = "de";
    expect(userSpokeNote(cfg, "Wie ist das Wetter in Zürich morgen?")).toBe("");
    cfg.asrLanguage = "en";
    expect(userSpokeNote(cfg, "What is the weather like tomorrow?")).toBe("");
  });
});
