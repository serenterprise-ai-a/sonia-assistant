/**
 * Checksum pinning for `models-download.ts` (CHO-1491), in its own module so the unit
 * tests can import the decision logic directly — the script ends in `process.exit(await
 * main())` and cannot be imported.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";

/** Silero VAD v6.2, upstream snakers4/silero-vad commit `bfdc019302` (2025-11-06).
 *  The unpinned master-branch URL was dropped: upstream v6.3 (2026-11-20) breaks the
 *  turn-taking timing in tests/unit/harness-frames.test.ts (CHO-1491). */
export const SILERO_SHA256 = "1a153a22f4509e292a94e67d6f9b85e8deb25b4988682b7e174c65279d8788e3";

/** sha256 of a file, hex. Only pinned entries are hashed (today just the 2.2 MiB VAD
 *  file), so reading the whole file into memory is fine. */
export function sha256File(p: string): string {
  return createHash("sha256").update(fs.readFileSync(p)).digest("hex");
}

/** What a present file whose plan entry pins a `sha256` means for the run:
 *  - `ok` — no hash pinned, or the bytes match it;
 *  - `treat-as-missing` — mismatch at the default path: our own stale/wrong download, so
 *    re-fetch it (download) or fail the check (`--check`);
 *  - `warn-only` — mismatch at a user-overridden path (`VAD_MODEL=…`): the file is the
 *    user's own, so warn and never delete or overwrite it. */
export type ChecksumVerdict = "ok" | "treat-as-missing" | "warn-only";

/** The default-path / hash-match decision, pure so the tests can drive it directly. */
export function checksumVerdict(args: {
  expected: string | undefined;
  actual: string;
  isDefaultPath: boolean;
}): ChecksumVerdict {
  if (!args.expected) return "ok";
  if (args.actual === args.expected) return "ok";
  return args.isDefaultPath ? "treat-as-missing" : "warn-only";
}

/** A finished download whose bytes do not match the pinned hash. Deterministic — the
 *  retry loop in `fetchInto` must rethrow it at once instead of fetching the same wrong
 *  bytes twice more. */
export class ChecksumError extends Error {
  constructor(url: string, expected: string, actual: string) {
    super(`checksum mismatch — expected sha256 ${expected}, got ${actual} (${url})`);
    this.name = "ChecksumError";
  }
}
