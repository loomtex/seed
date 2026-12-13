// NameSilo REST API client for domain registration and management.
// Docs: https://www.namesilo.com/api-reference
//
// Every call goes through request(), which keeps us a polite client:
// - one call at a time, at least 1.1 s apart (NameSilo asks for at most
//   1 request/s and 5 connections per IP, and flags repeated identical calls)
// - a timeout per call
// - HTTP status checked: 429 honors Retry-After and pauses every call until
//   then; other non-2xx or non-JSON replies are errors
// - an hourly call budget: a bug that loops (2026-11: a parse error retried
//   a domain every 5 s for weeks) trips it instead of hammering the API
// - the API key never appears in errors or logs (it has to be in the URL)
// getDomainInfo is cached for INFO_TTL_MS; mutating calls drop the cache.

import { log, sleep } from "../shared/kube.js";

const API_BASE = "https://www.namesilo.com/api";
const COMPONENT = "namesilo";

const DEFAULT_MIN_GAP_MS = 1_100;
const TIMEOUT_MS = 30_000;
const DEFAULT_RETRY_AFTER_MS = 60_000;
export const HOURLY_BUDGET = 30;
const INFO_TTL_MS = 10 * 60_000;

export interface NameSiloConfig {
  apiKey: string;
}

/** Any NameSilo failure. `retryAfterMs` is set when NameSilo asked us to wait. */
export class NameSiloError extends Error {
  constructor(message: string, readonly retryAfterMs?: number) {
    super(message);
  }
}

/** Shared client state (module-level: the controller runs one client). */
const state = {
  minGapMs: DEFAULT_MIN_GAP_MS,
  queue: Promise.resolve() as Promise<unknown>,
  lastCallAt: 0,
  pausedUntil: 0,
  calls: [] as number[], // timestamps within the last hour
  infoCache: new Map<string, { at: number; value: DomainInfo | null }>(),
};

/** For tests: forget queue timing, pause, budget and cache; optionally shorten the gap. */
export function resetNameSiloClient(opts: { minGapMs?: number } = {}): void {
  state.minGapMs = opts.minGapMs ?? DEFAULT_MIN_GAP_MS;
  state.queue = Promise.resolve();
  state.lastCallAt = 0;
  state.pausedUntil = 0;
  state.calls = [];
  state.infoCache.clear();
}

/** Seconds or an HTTP date → ms from now. */
export function parseRetryAfter(value: string | null, now = Date.now()): number | undefined {
  if (!value) return undefined;
  const secs = Number(value);
  if (Number.isFinite(secs) && secs >= 0) return secs * 1000;
  const at = Date.parse(value);
  return Number.isFinite(at) ? Math.max(0, at - now) : undefined;
}

/**
 * Call a NameSilo API operation; resolves to the parsed JSON body. `params`
 * excludes version/type/key. Throws NameSiloError with the key scrubbed.
 */
async function request(config: NameSiloConfig, op: string, params: string): Promise<Record<string, unknown>> {
  const scrub = (text: string): string => (config.apiKey ? text.split(config.apiKey).join("***") : text);
  const run = async (): Promise<Record<string, unknown>> => {
    const now = Date.now();
    if (now < state.pausedUntil) {
      throw new NameSiloError(`${op}: rate limited by NameSilo, paused for ${Math.ceil((state.pausedUntil - now) / 1000)}s`, state.pausedUntil - now);
    }
    state.calls = state.calls.filter((t) => now - t < 3_600_000);
    if (state.calls.length >= HOURLY_BUDGET) {
      const wait = 3_600_000 - (now - state.calls[0]);
      throw new NameSiloError(`${op}: hourly NameSilo call budget (${HOURLY_BUDGET}) used up; refusing calls for ${Math.ceil(wait / 1000)}s`, wait);
    }
    const gap = state.lastCallAt + state.minGapMs - now;
    if (gap > 0) await sleep(gap);
    state.lastCallAt = Date.now();
    state.calls.push(state.lastCallAt);

    const url = `${API_BASE}/${op}?version=1&type=json&key=${encodeURIComponent(config.apiKey)}${params}`;
    let resp: Response;
    let text: string;
    try {
      resp = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
      text = await resp.text();
    } catch (err) {
      const cause = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
      throw new NameSiloError(`${op}: request failed: ${scrub(cause)}`);
    }
    if (resp.status === 429) {
      const wait = parseRetryAfter(resp.headers.get("retry-after")) ?? DEFAULT_RETRY_AFTER_MS;
      state.pausedUntil = Date.now() + wait;
      log(COMPONENT, `${op}: HTTP 429 from NameSilo, pausing all calls for ${Math.ceil(wait / 1000)}s`);
      throw new NameSiloError(`${op}: rate limited by NameSilo (HTTP 429)`, wait);
    }
    if (!resp.ok) {
      throw new NameSiloError(`${op}: HTTP ${resp.status}: ${scrub(text.slice(0, 200))}`);
    }
    try {
      return JSON.parse(text) as Record<string, unknown>;
    } catch {
      throw new NameSiloError(`${op}: reply is not JSON: ${scrub(text.slice(0, 200))}`);
    }
  };
  const result = state.queue.then(run, run);
  state.queue = result.catch(() => undefined);
  return result;
}

interface NameSiloReply {
  code: number;
  detail: string;
}

/** Parse NameSilo JSON response — all responses have reply.code + reply.detail. */
function parseReply(data: Record<string, unknown>): NameSiloReply {
  const reply = (data as { reply?: { code?: number; detail?: string } }).reply;
  return {
    code: reply?.code ?? 999,
    detail: reply?.detail ?? "unknown",
  };
}

/** Check if a domain is available for registration. */
export async function checkAvailability(
  config: NameSiloConfig,
  domain: string,
): Promise<boolean> {
  const data = await request(config, "checkRegisterAvailability", `&domains=${encodeURIComponent(domain)}`);
  const reply = parseReply(data);
  if (reply.code !== 300) {
    log(COMPONENT, `availability check failed for ${domain}: ${reply.detail}`);
    return false;
  }
  // Available domains: reply.available.domain can be a string, an object
  // with { domain: "name", price: ... }, or an array of either.
  const available = (data as { reply?: { available?: { domain?: unknown } } })
    .reply?.available?.domain;
  if (!available) return false;
  const list = Array.isArray(available) ? available : [available];
  return list.some((d) => {
    const name = typeof d === "string" ? d
      : (d as Record<string, unknown>)?.domain ?? String(d);
    return String(name).toLowerCase() === domain.toLowerCase();
  });
}

/** Register a domain with NS delegation to our nameservers. */
export async function registerDomain(
  config: NameSiloConfig,
  domain: string,
  nameservers: string[] = ["ns1.loom.farm", "ns2.loom.farm"],
): Promise<{ success: boolean; message: string }> {
  const nsParams = nameservers.map((ns, i) => `&ns${i + 1}=${encodeURIComponent(ns)}`).join("");
  state.infoCache.delete(domain.toLowerCase());
  const data = await request(config, "registerDomain",
    `&domain=${encodeURIComponent(domain)}&years=1${nsParams}&private=1&auto_renew=1`);
  const reply = parseReply(data);

  if (reply.code === 300) {
    log(COMPONENT, `registered ${domain}`);
    return { success: true, message: "registered" };
  }

  log(COMPONENT, `registration failed for ${domain}: ${reply.detail} (code ${reply.code})`);
  return { success: false, message: `${reply.detail} (code ${reply.code})` };
}

/**
 * Normalize the `nameservers` field of a getDomainInfo reply to a list of
 * hostnames. NameSilo's JSON (converted from XML) has come in several shapes:
 * `{ nameserver: ["NS1", "NS2"] }` (current), `[{ nameserver, position }]`,
 * a single `{ nameserver, position }`, or bare strings.
 */
export function parseNameservers(raw: unknown): string[] {
  const out: string[] = [];
  const visit = (v: unknown): void => {
    if (typeof v === "string") out.push(v);
    else if (Array.isArray(v)) v.forEach(visit);
    else if (v && typeof v === "object" && "nameserver" in v) {
      visit((v as { nameserver: unknown }).nameserver);
    }
  };
  visit(raw);
  return out;
}

export interface DomainInfo {
  nameservers: string[];
  expires: string;
  locked: boolean;
  status: string;
}

/**
 * Get domain info (nameservers, expiry, lock status); null when NameSilo
 * says no (e.g. not in our account). Cached for INFO_TTL_MS, misses included.
 * Transport/HTTP failures throw NameSiloError and aren't cached.
 */
export async function getDomainInfo(
  config: NameSiloConfig,
  domain: string,
): Promise<DomainInfo | null> {
  const cacheKey = domain.toLowerCase();
  const cached = state.infoCache.get(cacheKey);
  if (cached && Date.now() - cached.at < INFO_TTL_MS) return cached.value;
  const value = await fetchDomainInfo(config, domain);
  state.infoCache.set(cacheKey, { at: Date.now(), value });
  return value;
}

async function fetchDomainInfo(config: NameSiloConfig, domain: string): Promise<DomainInfo | null> {
  const data = await request(config, "getDomainInfo", `&domain=${encodeURIComponent(domain)}`);
  const reply = parseReply(data);

  if (reply.code !== 300) {
    log(COMPONENT, `getDomainInfo failed for ${domain}: ${reply.detail}`);
    return null;
  }

  const info = (data as {
    reply?: {
      nameservers?: unknown;
      expires?: string;
      locked?: string;
      status?: string;
    };
  }).reply;

  const nameservers = parseNameservers(info?.nameservers);

  return {
    nameservers,
    expires: info?.expires ?? "",
    locked: info?.locked === "Yes",
    status: info?.status ?? "",
  };
}

/** Update nameservers for a domain. */
export async function changeNameServers(
  config: NameSiloConfig,
  domain: string,
  nameservers: string[],
): Promise<boolean> {
  const nsParams = nameservers.map((ns, i) => `&ns${i + 1}=${encodeURIComponent(ns)}`).join("");
  state.infoCache.delete(domain.toLowerCase());
  const data = await request(config, "changeNameServers", `&domain=${encodeURIComponent(domain)}${nsParams}`);
  const reply = parseReply(data);

  if (reply.code === 300) {
    log(COMPONENT, `updated nameservers for ${domain}`);
    return true;
  }

  log(COMPONENT, `changeNameServers failed for ${domain}: ${reply.detail}`);
  return false;
}

/** Add a DNSSEC DS record to the domain. */
export async function addDSRecord(
  config: NameSiloConfig,
  domain: string,
  ds: { keyTag: number; algorithm: number; digestType: number; digest: string },
): Promise<boolean> {
  const data = await request(config, "dnsSecAddRecord",
    `&domain=${encodeURIComponent(domain)}&digest=${encodeURIComponent(ds.digest)}`
    + `&digestType=${ds.digestType}&algorithm=${ds.algorithm}&keyTag=${ds.keyTag}`);
  const reply = parseReply(data);

  if (reply.code === 300) {
    log(COMPONENT, `added DS record for ${domain}`);
    return true;
  }

  log(COMPONENT, `addDSRecord failed for ${domain}: ${reply.detail}`);
  return false;
}
