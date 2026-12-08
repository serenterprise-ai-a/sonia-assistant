/**
 * The ComfyUI HTTP API, minimal (CHO-1527): liveness, `POST /prompt`, `GET /history`,
 * `GET /view`. The `fetch` is injectable so the whole render lifecycle is testable
 * without a ComfyUI (and without a GPU).
 *
 * Every call takes the caller's `AbortSignal` — the render deadline aborts them all at
 * once. HTTP errors throw `ComfyError` with the body capped (a ComfyUI validation error
 * is a JSON blob that must not flood the log).
 */

/** A non-2xx answer from ComfyUI, or an answer missing what the API promises. */
export class ComfyError extends Error {
  override name = "ComfyError";
}

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

/** One image entry of a history output (`SaveImage` writes one per render here). */
export type ComfyImageRef = { filename: string; subfolder: string };

/** The `status` object of a history entry, narrowed to what the render loop reads. */
export type ComfyHistoryEntry = {
  status?: { status_str?: string; messages?: unknown[] };
  outputs?: Record<string, { images?: { filename?: string; subfolder?: string }[] }>;
};

/** How much of an error body reaches the log (a validation error is a JSON blob). */
const BODY_CAP = 1500;

export class ComfyClient {
  constructor(
    readonly base: string,
    private readonly fetchImpl: FetchLike = fetch,
  ) {}

  /**
   * `GET /system_stats`: true once ComfyUI answers 200. A transport error (connection
   * refused while the server is still starting) is "not yet", never a throw — but an
   * abort of the caller's signal (the render deadline) propagates.
   */
  async up(signal: AbortSignal): Promise<boolean> {
    try {
      const r = await this.fetchImpl(`${this.base}/system_stats`, { signal });
      await r.arrayBuffer(); // drain, so the socket can be reused
      return r.status === 200;
    } catch (e) {
      if (signal.aborted) throw e;
      return false;
    }
  }

  /** `POST /prompt` → the `prompt_id` ComfyUI queued the graph under. */
  async submit(graph: unknown, clientId: string, signal: AbortSignal): Promise<string> {
    const r = await this.fetchImpl(`${this.base}/prompt`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: graph, client_id: clientId }),
      signal,
    });
    if (!r.ok) {
      throw new ComfyError(`POST /prompt → HTTP ${r.status}: ${await cappedBody(r)}`);
    }
    const j = (await r.json()) as { prompt_id?: unknown };
    if (typeof j.prompt_id !== "string" || !j.prompt_id) {
      throw new ComfyError("POST /prompt: the answer carries no prompt_id");
    }
    return j.prompt_id;
  }

  /**
   * `GET /history/<prompt_id>`: the entry once ComfyUI has executed the prompt, `null`
   * while it is still queued/running (the key is simply absent).
   */
  async history(promptId: string, signal: AbortSignal): Promise<ComfyHistoryEntry | null> {
    const r = await this.fetchImpl(`${this.base}/history/${encodeURIComponent(promptId)}`, {
      signal,
    });
    if (!r.ok) {
      throw new ComfyError(`GET /history → HTTP ${r.status}: ${await cappedBody(r)}`);
    }
    const j = (await r.json()) as Record<string, ComfyHistoryEntry>;
    return j[promptId] ?? null;
  }

  /** `GET /view?filename=…&subfolder=…&type=output` → the PNG bytes. */
  async view(ref: ComfyImageRef, signal: AbortSignal): Promise<Uint8Array> {
    const q = new URLSearchParams({
      filename: ref.filename,
      subfolder: ref.subfolder,
      type: "output",
    });
    const r = await this.fetchImpl(`${this.base}/view?${q}`, { signal });
    if (!r.ok) {
      throw new ComfyError(`GET /view → HTTP ${r.status}: ${await cappedBody(r)}`);
    }
    return new Uint8Array(await r.arrayBuffer());
  }
}

async function cappedBody(r: Response): Promise<string> {
  try {
    return (await r.text()).slice(0, BODY_CAP);
  } catch {
    return "(unreadable body)";
  }
}

/**
 * The `execution_error` detail of a failed history entry, for the log: ComfyUI reports
 * it as `status.messages` rows of `["execution_error", {exception_message, …}]`.
 */
export function executionErrorOf(entry: ComfyHistoryEntry): string {
  const messages = entry.status?.messages;
  if (Array.isArray(messages)) {
    for (const row of messages) {
      if (!Array.isArray(row) || row[0] !== "execution_error") continue;
      const detail = row[1] as { exception_message?: unknown; node_type?: unknown } | undefined;
      const msg = typeof detail?.exception_message === "string" ? detail.exception_message : "";
      const node = typeof detail?.node_type === "string" ? detail.node_type : "";
      return `${node ? `${node}: ` : ""}${msg}`.trim() || "execution_error";
    }
  }
  return `status_str=${entry.status?.status_str ?? "?"}`;
}

/** The first image of the first output that carries one (the graph has one SaveImage). */
export function firstImageOf(entry: ComfyHistoryEntry): ComfyImageRef | null {
  for (const out of Object.values(entry.outputs ?? {})) {
    const img = out.images?.[0];
    if (img && typeof img.filename === "string" && img.filename) {
      return { filename: img.filename, subfolder: String(img.subfolder ?? "") };
    }
  }
  return null;
}
