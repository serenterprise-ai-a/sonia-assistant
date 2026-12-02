/**
 * Local patch (sr-zh-1, 2026-11-26): read-only internet tools.
 *
 *   web_search  → the local SearXNG JSON API (127.0.0.1:8888, systemd --user `searxng`);
 *                 SearXNG itself queries public engines (Google CSE, DuckDuckGo, …).
 *   get_weather → Open-Meteo geocoding + forecast (public, no key).
 *   set_user_location → Open-Meteo geocoding, saved into data/settings.json.
 *
 * Every call has its own timeout and a plain-text result the model can read aloud; a
 * failure is a sentence, never a thrown turn.
 */

import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import type { UserLocation } from "./settings";

export const SEARXNG_URL = (process.env.SEARXNG_URL ?? "http://127.0.0.1:8888").replace(/\/+$/, "");
const GEO_URL = "https://geocoding-api.open-meteo.com/v1/search";
const FORECAST_URL = "https://api.open-meteo.com/v1/forecast";
const TIMEOUT_MS = 12_000;

type FetchFn = (url: string, init?: RequestInit) => Promise<Response>;

function withTimeout(signal?: AbortSignal): AbortSignal {
  const t = AbortSignal.timeout(TIMEOUT_MS);
  return signal ? AbortSignal.any([signal, t]) : t;
}

async function getJson(url: string, signal: AbortSignal | undefined, f: FetchFn): Promise<unknown> {
  const r = await f(url, { signal: withTimeout(signal), headers: { Accept: "application/json" } });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return await r.json();
}

const clip = (s: string, n: number) => {
  const one = s.replace(/\s+/g, " ").trim();
  return one.length > n ? `${one.slice(0, n - 1)}…` : one;
};

// ── web_search ──

export type SearchHit = { title: string; url: string; snippet: string };

export async function webSearch(
  query: string,
  signal?: AbortSignal,
  f: FetchFn = fetch,
  n = 5,
): Promise<string> {
  const q = query.trim();
  if (!q) return "web_search: no query given.";
  let data: { results?: unknown[]; answers?: unknown[]; infoboxes?: unknown[] };
  try {
    data = (await getJson(
      `${SEARXNG_URL}/search?q=${encodeURIComponent(q)}&format=json&safesearch=0`,
      signal,
      f,
    )) as typeof data;
  } catch (e) {
    if (signal?.aborted) throw e;
    return `web_search failed: the local search service did not answer (${e instanceof Error ? e.message : e}). Tell the user the search is not available right now.`;
  }
  const hits: SearchHit[] = [];
  const seen = new Set<string>();
  for (const raw of data.results ?? []) {
    const r = raw as Record<string, unknown>;
    const url = String(r.url ?? "");
    if (!url || seen.has(url)) continue;
    seen.add(url);
    hits.push({
      title: clip(String(r.title ?? ""), 140),
      url,
      snippet: clip(String(r.content ?? ""), 300),
    });
    if (hits.length >= n) break;
  }
  const answers = (data.answers ?? [])
    .map((a) => (typeof a === "string" ? a : String((a as Record<string, unknown>).answer ?? "")))
    .filter(Boolean)
    .slice(0, 2);
  if (!hits.length && !answers.length) return `web_search: no results for «${q}».`;
  const lines = [`Web results for «${q}» (answer from these, name the source briefly):`];
  for (const a of answers) lines.push(`Answer: ${clip(a, 300)}`);
  hits.forEach((h, i) => {
    lines.push(`${i + 1}. ${h.title} — ${h.url}`);
    if (h.snippet) lines.push(`   ${h.snippet}`);
  });
  return lines.join("\n");
}

// ── geocoding ──

export type Place = UserLocation & { admin?: string };

/**
 * "Zurich, Switzerland" / "Lisbon" → the best Open-Meteo match. The API matches names
 * only, so a ", country" (or ", region") suffix is used to pick among the candidates.
 */
export async function geocode(
  query: string,
  signal?: AbortSignal,
  f: FetchFn = fetch,
): Promise<Place | null> {
  const [name, ...rest] = query.split(",").map((s) => s.trim());
  if (!name) return null;
  const hint = rest.join(" ").toLowerCase();
  const data = (await getJson(
    `${GEO_URL}?name=${encodeURIComponent(name)}&count=10&language=en&format=json`,
    signal,
    f,
  )) as { results?: Record<string, unknown>[] };
  const res = data.results ?? [];
  if (!res.length) return null;
  const pick =
    (hint &&
      res.find((r) =>
        [r.country, r.country_code, r.admin1].some(
          (v) => typeof v === "string" && v.toLowerCase().includes(hint),
        ),
      )) ||
    res[0]!;
  return {
    city: String(pick.name ?? name),
    country: String(pick.country ?? ""),
    timezone: String(pick.timezone ?? "UTC"),
    lat: Number(pick.latitude),
    lon: Number(pick.longitude),
    admin: typeof pick.admin1 === "string" ? pick.admin1 : undefined,
  };
}

// ── get_weather ──

/** WMO weather interpretation codes (Open-Meteo docs) → words. */
export const WMO: Record<number, string> = {
  0: "clear sky",
  1: "mainly clear",
  2: "partly cloudy",
  3: "overcast",
  45: "fog",
  48: "freezing fog",
  51: "light drizzle",
  53: "drizzle",
  55: "heavy drizzle",
  56: "light freezing drizzle",
  57: "freezing drizzle",
  61: "light rain",
  63: "rain",
  65: "heavy rain",
  66: "light freezing rain",
  67: "freezing rain",
  71: "light snow",
  73: "snow",
  75: "heavy snow",
  77: "snow grains",
  80: "light rain showers",
  81: "rain showers",
  82: "violent rain showers",
  85: "light snow showers",
  86: "heavy snow showers",
  95: "thunderstorm",
  96: "thunderstorm with light hail",
  99: "thunderstorm with heavy hail",
};

export const weatherWords = (code: unknown): string =>
  WMO[Number(code)] ?? `weather code ${String(code)}`;

const r0 = (v: unknown) => (typeof v === "number" ? Math.round(v) : "?");

/** English names for the forecast day labels, indexed by `Date.getUTCDay()/getUTCMonth()`
 *  — hand-rolled so the label never depends on the host's ICU data or time zone. */
const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export async function getWeather(
  where: string,
  fallback: UserLocation,
  signal?: AbortSignal,
  f: FetchFn = fetch,
): Promise<string> {
  let place: UserLocation | null = fallback;
  try {
    if (where.trim()) place = await geocode(where, signal, f);
  } catch (e) {
    if (signal?.aborted) throw e;
    return `get_weather failed: the place lookup did not answer (${e instanceof Error ? e.message : e}).`;
  }
  if (!place)
    return `get_weather: no place called «${where}» was found. Ask the user to repeat the place name.`;
  const url =
    `${FORECAST_URL}?latitude=${place.lat}&longitude=${place.lon}` +
    "&current=temperature_2m,apparent_temperature,weather_code,relative_humidity_2m,wind_speed_10m" +
    "&daily=temperature_2m_max,temperature_2m_min,precipitation_probability_max,weather_code" +
    "&timezone=auto&forecast_days=7";
  let d: Record<string, Record<string, unknown>>;
  try {
    d = (await getJson(url, signal, f)) as typeof d;
  } catch (e) {
    if (signal?.aborted) throw e;
    return `get_weather failed: the weather service did not answer (${e instanceof Error ? e.message : e}).`;
  }
  const c = d.current ?? {};
  const day = d.daily ?? {};
  const localTime = String(c.time ?? "").split("T")[1] ?? "";
  const name = [place.city, place.country].filter(Boolean).join(", ");
  const at = (k: string, i: number) =>
    Array.isArray(day[k]) ? (day[k] as unknown[])[i] : undefined;
  // CHO-1437: the day labels come from Open-Meteo's own `daily.time` (YYYY-MM-DD in the
  // *place's* time zone, `timezone=auto`) — never from the server clock, which may sit in
  // a different zone and would mislabel every line. 2026-12-02 → "Wednesday 2 Dec".
  const times = Array.isArray(day.time) ? (day.time as unknown[]) : [];
  const dayLabel = (i: number): string => {
    if (i === 0) return "Today";
    if (i === 1) return "Tomorrow";
    const t = times[i];
    const date = typeof t === "string" ? new Date(`${t}T00:00:00Z`) : null;
    if (date === null || Number.isNaN(date.getTime())) return `Day ${i + 1}`;
    return `${WEEKDAYS[date.getUTCDay()]} ${date.getUTCDate()} ${MONTHS[date.getUTCMonth()]}`;
  };
  // local patch (2026-11-27): «wie ist das Wetter morgen?» — the model kept answering
  // "tomorrow's forecast isn't available yet" because only today was returned. One
  // compact line per day (≤ ~120 chars: this goes into the context window), a day with
  // no max temperature skipped.
  const dayLine = (i: number): string => {
    const max = at("temperature_2m_max", i);
    if (max === undefined || max === null) return ""; // a day Open-Meteo has no data for
    const p = at("precipitation_probability_max", i);
    return (
      `${dayLabel(i)}: high ${r0(max)} °C, low ${r0(at("temperature_2m_min", i))} °C, ` +
      `${weatherWords(at("weather_code", i))}, chance of rain ${p === undefined || p === null ? "unknown" : `${r0(p)}%`}.`
    );
  };
  const lines = [
    `Weather in ${name}${localTime ? ` (local time ${localTime})` : ""}: ` +
      `${r0(c.temperature_2m)} °C, feels like ${r0(c.apparent_temperature)} °C, ` +
      `${weatherWords(c.weather_code)}, humidity ${r0(c.relative_humidity_2m)}%, ` +
      `wind ${r0(c.wind_speed_10m)} km/h.`,
  ];
  for (let i = 0; i < 7; i++) {
    const line = dayLine(i);
    if (line) lines.push(line);
  }
  lines.push("(Source: Open-Meteo.)");
  return lines.join("\n");
}

// ── weather intent (the harness' safety net, see Assistant.runResponse) ──

const WEATHER = new RegExp(
  "\\b(?:weather|forecast|meteo|che tempo fa|previsioni del tempo|" +
    "how (?:hot|cold|warm) is it|is it (?:hot|cold|raining|sunny|going to rain)|" +
    "will it (?:rain|snow)|going to rain|chance of rain|temperature (?:outside|today|now|in)|" +
    "piover[àa]|sta piovendo|fa (?:caldo|freddo)|" +
    // de / fr / es (2026-11-27: «und wie ist das Wetter morgen?» got four "I'll check" and no call)
    "wetter|wettervorhersage|regnet es|wird es regnen|wie (?:warm|kalt) ist es|" +
    "m[ée]t[ée]o|quel temps|va-t-il pleuvoir|il pleut|" +
    "el tiempo|qu[ée] tiempo|pron[óo]stico|va a llover|est[áa] lloviendo)(?![\\p{L}\\d])",
  "iu",
);
const PLACE =
  /(?:^|[^\p{L}])(?:in|at|for|a|ad|à|en)\s+(\p{Lu}[\p{L}'’-]*(?:[ ,]+\p{Lu}[\p{L}'’-]*)*)/u;

/**
 * A plain weather question ("what's the weather like?", "how hot is it in Dubai?") →
 * the get_weather arguments it implies; `null` for anything else. Measured on
 * qwen3-30b-a3b: with the user's city in the prompt it still invents the weather in a
 * share of samples, so a weather question that ends its first round without the tool
 * gets the call made for it.
 */
export function weatherIntent(text: string): { location?: string } | null {
  if (!WEATHER.test(text)) return null;
  const m = PLACE.exec(text);
  const place = m?.[1]?.trim();
  return place ? { location: place } : {};
}

const SEARCH =
  /\b(?:search(?: the web| online| the internet| google)?(?: for)?|look up|google|find (?:me )?(?:online|on the web)|cerca(?: su internet| online| in rete| sul web)?)\s+(.{3,})$/iu;

/**
 * An explicit search request ("search the web for X", "look up X", "google X") → the
 * web_search query; `null` otherwise. Journal 06:51:04: with a long history the model
 * answered "I'll search for … right away" and called nothing.
 */
export function searchIntent(text: string): { query: string } | null {
  const m = SEARCH.exec(text.trim());
  if (!m) return null;
  const query = m[1]!
    .replace(/^(?:about|for|on|per|su)\s+/i, "")
    .replace(/[?.!]+$/, "")
    .trim();
  return query.length >= 3 ? { query } : null;
}

// "check for X" / "find out whether X" / "controlla se X": softer than an explicit search
// request, so a weather question still wins over it. Journal 2026-11-26 23:56:02: «…you
// should check for Black Friday sale for Index Living Mall in Thailand» → the model said
// "I'll check … right away" and called nothing until the user asked again.
const CHECK =
  /\b(?:check(?: for| if| whether| on| out)?|find out(?: about| if| whether)?|controlla(?: se)?|verifica(?: se)?|schau (?:mal )?nach(?:,)?(?: ob)?|pr[üu]f(?:e)?(?: mal)?(?: ob)?|v[ée]rifie(?: si)?|comprueba(?: si)?|mira si)\s+(.{3,})$/iu;

export function checkIntent(text: string): { query: string } | null {
  const m = CHECK.exec(text.trim());
  if (!m) return null;
  const query = m[1]!
    .replace(/^(?:the|about|for|on|if|whether)\s+/i, "")
    .replace(/[?.!]+$/, "")
    .trim();
  return query.length >= 3 ? { query } : null;
}

/** The tool a request plainly asks for (the harness' safety net), if any. */
export function forcedTool(
  text: string,
): { name: string; args: Record<string, string>; soft?: boolean } | null {
  const s = searchIntent(text);
  if (s) return { name: "web_search", args: s };
  const w = weatherIntent(text);
  if (w) return { name: "get_weather", args: w as Record<string, string> };
  const c = checkIntent(text);
  if (c) return { name: "web_search", args: c, soft: true };
  return null;
}

// A "soft" forced tool (the "check for X" phrasing) is only forced when the model's held
// text claims a lookup it did not make. Journal 2026-11-27 04:59: «why did you check for
// these specific stores…» is a question about an earlier answer, not a request, and the
// model's correct answer was dropped for a needless search.
const CLAIMS_LOOKUP =
  /\b(?:I['’]?ll|I will|let me|I['’]?m going to|I am going to|I['’]?m)\s+(?:now\s+)?(?:check|search|look(?:ing)? (?:it )?up|look(?:ing)? for|find|browse|checking|searching)\b|\bright away\b|\bone moment\b|\bcontrollo subito\b|\bcerco subito\b|\bich (?:schaue?|pr[üu]fe|suche) (?:kurz |gleich |sofort )?(?:nach|das)?\b|\bje (?:v[ée]rifie|cherche)\b|\bvoy a (?:buscar|comprobar|mirar)\b/i;

export function claimsLookup(text: string): boolean {
  return CLAIMS_LOOKUP.test(text);
}

// ── browse_url (local patch, 2026-11-26) ──
// Reads one public web page as plain text. Only http(s) to public hosts: loopback, LAN,
// link-local, CGNAT/Tailscale (100.64/10), *.ts.net and *.local are refused, and every
// redirect hop is checked again, so the model cannot be pointed at the router, the
// tailnet or this box's own services.

const BROWSE_MAX_BYTES = 2_000_000;
const BROWSE_MAX_CHARS = 4_000;
const BROWSE_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";

export function isPrivateIp(ip: string): boolean {
  if (isIP(ip) === 6) {
    const v = ip.toLowerCase();
    if (v === "::1" || v === "::") return true;
    if (v.startsWith("fc") || v.startsWith("fd") || v.startsWith("fe80")) return true;
    const m = v.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    return m ? isPrivateIp(m[1]!) : false;
  }
  const p = ip.split(".").map(Number);
  if (p.length !== 4 || p.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b] = p as [number, number, number, number];
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 100 && b >= 64 && b <= 127) ||
    a >= 224
  );
}

type Resolver = (host: string) => Promise<string[]>;
const defaultResolve: Resolver = async (host) =>
  (await lookup(host, { all: true })).map((r) => r.address);

export async function checkPublicUrl(
  raw: string,
  resolve: Resolver = defaultResolve,
): Promise<URL | string> {
  let u: URL;
  try {
    u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw.trim()) ? raw.trim() : `https://${raw.trim()}`);
  } catch {
    return "that is not a valid web address";
  }
  if (u.protocol !== "http:" && u.protocol !== "https:")
    return "only http and https pages can be opened";
  const host = u.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (
    !host ||
    host === "localhost" ||
    host.endsWith(".local") ||
    host.endsWith(".ts.net") ||
    host.endsWith(".internal")
  )
    return "private addresses cannot be opened";
  let ips: string[];
  try {
    ips = isIP(host) ? [host] : await resolve(host);
  } catch {
    return `the site ${host} could not be found`;
  }
  if (!ips.length || ips.some(isPrivateIp)) return "private addresses cannot be opened";
  return u;
}

export function htmlToText(html: string): { title: string; text: string } {
  const title = (html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? "").trim();
  let body = html
    .replace(
      /<(script|style|noscript|svg|nav|footer|header|form|iframe|template)\b[\s\S]*?<\/\1>/gi,
      " ",
    )
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(br|\/p|\/div|\/li|\/h[1-6]|\/tr)\s*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, " ");
  const ent: Record<string, string> = {
    amp: "&",
    lt: "<",
    gt: ">",
    quot: '"',
    apos: "'",
    nbsp: " ",
  };
  const dec = (s: string) =>
    s
      .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
      .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
      .replace(/&([a-z]+);/gi, (m, n) => ent[n.toLowerCase()] ?? m);
  body = dec(body)
    .split("\n")
    .map((l) => l.replace(/\s+/g, " ").trim())
    .filter((l) => l.length > 0)
    .join("\n");
  return { title: dec(title).replace(/\s+/g, " "), text: body };
}

export async function browseUrl(
  raw: string,
  signal?: AbortSignal,
  f: FetchFn = fetch,
  resolve: Resolver = defaultResolve,
): Promise<string> {
  if (!raw.trim()) return "browse_url: no address given.";
  let url: URL | string = await checkPublicUrl(raw, resolve);
  for (let hop = 0; hop < 4; hop++) {
    if (typeof url === "string") return `browse_url refused: ${url}.`;
    let r: Response;
    try {
      r = await f(url.toString(), {
        signal: withTimeout(signal),
        redirect: "manual",
        headers: { "User-Agent": BROWSE_UA, Accept: "text/html,text/plain;q=0.9,*/*;q=0.5" },
      });
    } catch (e) {
      if (signal?.aborted) throw e;
      return `browse_url failed: ${url.hostname} did not answer (${e instanceof Error ? e.message : e}).`;
    }
    if (r.status >= 300 && r.status < 400 && r.headers.get("location")) {
      url = await checkPublicUrl(new URL(r.headers.get("location")!, url).toString(), resolve);
      continue;
    }
    if (!r.ok)
      return `browse_url: ${url.hostname} answered HTTP ${r.status}; the page could not be read (it may block automated readers).`;
    const type = (r.headers.get("content-type") ?? "").toLowerCase();
    if (!type.includes("html") && !type.startsWith("text/"))
      return `browse_url: ${url.toString()} is not a readable page (${type || "unknown type"}).`;
    const buf = new Uint8Array(await r.arrayBuffer()).slice(0, BROWSE_MAX_BYTES);
    const src = new TextDecoder().decode(buf);
    const { title, text } = type.includes("html")
      ? htmlToText(src)
      : { title: "", text: src.trim() };
    if (text.length < 80)
      return `browse_url: ${url.hostname} returned almost no text (the page probably needs JavaScript). Use web_search instead.`;
    const body = text.length > BROWSE_MAX_CHARS ? `${text.slice(0, BROWSE_MAX_CHARS - 1)}…` : text;
    return `Page ${url.toString()}${title ? ` «${title}»` : ""} (answer from this text, name the site briefly):\n${body}`;
  }
  return "browse_url: too many redirects.";
}
