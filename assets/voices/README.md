# tts2 reference voices

One **native** reference voice per language for the optional second TTS server
(Qwen3-TTS on `:8094`, `TTS2_ENABLED=1`). German and Japanese replies are spoken by
cloning the voice in `<lang>.wav`; English and every other language stay on Pocket TTS.

## File format

A language is **on** when both files exist in this directory:

| File | Content |
|---|---|
| `<lang>.wav` | 24 kHz, mono, 16-bit PCM WAV — a few seconds of one native speaker reading the transcript |
| `<lang>.txt` | UTF-8, one line: the **exact** transcript of what the `.wav` says (trimmed on read) |

`<lang>` is the language code the router knows (`de`, `ja` today). The pair is loaded
once at startup; the absolute path of the `.wav` and the transcript are sent to the
server as `voice` / `voice_ref` / `reference_text` (see `src/clients/audiocpp.ts`).

A missing `.wav`, a missing `.txt` or an empty transcript means **no voice for that
language**: those replies fall back to Pocket TTS (one warning line at startup), exactly
as if `TTS2_ENABLED` were unset for them. A `.txt` without its `.wav` counts as missing.

## Currently shipped

| Language | Reference sentence |
|---|---|
| `de` | Morgen wird es in Zürich mild, mit sechs Grad und leichtem Regen. Am Dienstag bleibt es neblig. |
| `ja` | 明日の福岡は晴れで、最高気温は十五度です。傘はいりません。 |

The `.wav` recordings themselves are not committed (binary, operator-approved takes);
drop them in next to the transcripts above.
