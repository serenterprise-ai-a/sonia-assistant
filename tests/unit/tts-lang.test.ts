/**
 * `ttsLanguageOf` (the interim reply-language detector, CHO-1438) and the per-reply
 * stickiness (`ReplyLang`) that keeps a reply's short follow-ups on the voice the reply
 * started with. The rule the router relies on: anything uncertain is `null` → Pocket.
 */
import { describe, expect, test } from "bun:test";
import { ReplyLang, ttsLanguageOf } from "../../src/clients/tts-lang";

describe("ttsLanguageOf", () => {
  test("the two approved reference transcripts", () => {
    expect(
      ttsLanguageOf(
        "Morgen wird es in Zürich mild, mit sechs Grad und leichtem Regen. Am Dienstag bleibt es neblig.",
      ),
    ).toBe("de");
    expect(ttsLanguageOf("明日の福岡は晴れで、最高気温は十五度です。傘はいりません。")).toBe("ja");
  });

  test("an English weather sentence", () => {
    expect(ttsLanguageOf("Tomorrow it will be mild, with light rain in the afternoon.")).toBe("en");
  });

  test("short or uncertain text is null — Pocket is the safe voice", () => {
    expect(ttsLanguageOf("Ok.")).toBeNull();
    expect(ttsLanguageOf("Gerne!")).toBeNull();
    expect(ttsLanguageOf("42")).toBeNull();
    expect(ttsLanguageOf("")).toBeNull();
  });

  test("kana means Japanese, even next to Han characters", () => {
    expect(ttsLanguageOf("明日は晴れです")).toBe("ja");
    expect(ttsLanguageOf("これはテストです")).toBe("ja");
  });

  test("Han without kana is null (could be Chinese — no voice for it)", () => {
    expect(ttsLanguageOf("今天天气很好")).toBeNull();
  });

  test("a tie or a single weak signal stays null", () => {
    expect(ttsLanguageOf("the und")).toBeNull(); // 1 en vs 1 de
    expect(ttsLanguageOf("Morgen.")).toBeNull(); // one word, no umlaut/ß
    expect(ttsLanguageOf("Schön.")).toBe("de"); // one word, but the umlaut decides
  });

  test("French, Spanish and Italian never return de — they stay on Pocket (spec)", () => {
    // the review probes: "es"/"du" used to score German and misroute the whole reply
    expect(ttsLanguageOf("Hoy es lunes y hace frío.")).toBeNull();
    expect(ttsLanguageOf("Le temps du matin est doux.")).toBeNull();
    expect(ttsLanguageOf("Il fait beau aujourd'hui, avec du soleil.")).toBeNull();
    // more fr/es/it sentences — the Romance guard forces null before any scoring
    expect(ttsLanguageOf("Je vais au marché demain matin.")).toBeNull();
    expect(ttsLanguageOf("Nous avons passé une très bonne soirée.")).toBeNull();
    expect(ttsLanguageOf("Mañana voy a la playa con mis amigos.")).toBeNull();
    expect(ttsLanguageOf("No puedo, tengo que trabajar todo el día.")).toBeNull();
    expect(ttsLanguageOf("Oggi sono molto contento, grazie.")).toBeNull();
    expect(ttsLanguageOf("Domani andrò al mare con gli amici.")).toBeNull();
  });

  test("dropping es/du from the German words does not weaken German detection", () => {
    expect(ttsLanguageOf("Es regnet heute.")).toBe("de"); // "heute" carries it
    expect(ttsLanguageOf("Du bist nicht allein.")).toBe("de"); // "nicht" carries it
  });
});

describe("ReplyLang — per-reply stickiness", () => {
  test("a short follow-up keeps the language the reply started with", () => {
    const reply = new ReplyLang();
    expect(["Morgen wird es mild.", "Gerne!"].map((s) => reply.next(s))).toEqual(["de", "de"]);
  });

  test("a new reply starts fresh at null", () => {
    const reply = new ReplyLang();
    reply.next("Morgen wird es mild.");
    expect(new ReplyLang().next("Gerne!")).toBeNull();
  });

  test("a later sentence can move the reply to another language", () => {
    const reply = new ReplyLang();
    expect(reply.next("Ok.")).toBeNull(); // nothing detected yet
    expect(reply.next("明日は晴れです。")).toBe("ja");
    expect(reply.next("はい。")).toBe("ja"); // kana again — sticks
  });

  test("a French reply never picks up the German voice, even with stickiness", () => {
    const reply = new ReplyLang();
    expect(reply.next("Il fait beau aujourd'hui.")).toBeNull();
    expect(reply.next("Oui, avec du soleil.")).toBeNull(); // "du" must not re-detect de
  });
});
