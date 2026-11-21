/**
 * Request-header capture and replay.
 *
 * The sniffer records the headers the page sent for media requests
 * (webRequest.onSendHeaders). Downloads must reuse them — many CDNs check
 * Referer/Origin, and some streams need the session Cookie or an
 * Authorization token.
 *
 * fetch() cannot set forbidden headers (Cookie, Referer, Origin,
 * User-Agent), so those are injected via declarativeNetRequest session
 * rules scoped to (a) requests initiated by this extension and (b) the
 * media host's domain. Everything else is passed as ordinary fetch
 * headers. Rules are removed when the job finishes.
 */

/** Headers we capture at sniff time and replay on downloads. */
const CAPTURED = new Set([
  "cookie",
  "referer",
  "origin",
  "user-agent",
  "authorization",
  "accept",
  "accept-language",
]);

/** Forbidden for fetch(); must be replayed through DNR. */
const VIA_DNR = new Set(["cookie", "referer", "origin", "user-agent"]);

/** requestId → captured request headers; kept briefly for matching responses. */
export class HeaderCapture {
  #byRequestId = new Map<string, Record<string, string>>();
  #ttlMs: number;

  constructor(ttlMs = 10 * 60 * 1000) {
    this.#ttlMs = ttlMs;
  }

  record(requestId: string, headers: chrome.webRequest.HttpHeader[]): void {
    const captured: Record<string, string> = {};
    for (const { name, value } of headers) {
      const key = name.toLowerCase();
      if (CAPTURED.has(key) && value !== undefined) captured[key] = value;
    }
    this.#byRequestId.set(requestId, captured);
    this.#evictOld();
  }

  take(requestId: string): Record<string, string> {
    const headers = this.#byRequestId.get(requestId) ?? {};
    this.#byRequestId.delete(requestId);
    return headers;
  }

  #evictOld(): void {
    // Cheap amortized cleanup: Map preserves insertion order, so the
    // oldest entries are at the front.
    if (this.#byRequestId.size <= 5000) return;
    const excess = this.#byRequestId.size - 4000;
    let i = 0;
    for (const key of this.#byRequestId.keys()) {
      if (i++ >= excess) break;
      this.#byRequestId.delete(key);
    }
  }
}

export const headerCapture = new HeaderCapture();

/** Split headers into fetch()-safe ones vs. DNR-replayed ones. */
export function splitHeaders(headers: Record<string, string>): {
  fetchHeaders: Record<string, string>;
  dnrHeaders: Record<string, string>;
} {
  const fetchHeaders: Record<string, string> = {};
  const dnrHeaders: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    const key = name.toLowerCase();
    if (VIA_DNR.has(key)) dnrHeaders[key] = value;
    else fetchHeaders[key] = value;
  }
  return { fetchHeaders, dnrHeaders };
}

/**
 * Hosts to scope replay rules to — the exact media hosts only. Widening to
 * the base domain would attach the captured Cookie/Referer to every
 * subdomain (pay.*, www.*, …) while the rule is live.
 */
function hostsForDnr(urls: string[]): string[] {
  const hosts = new Set<string>();
  for (const url of urls) {
    try {
      const host = new URL(url).hostname;
      if (host) hosts.add(host);
    } catch {
      /* skip unparseable */
    }
  }
  return [...hosts];
}

/** Installed replay rules: their ids (persisted so a restarted worker can
 *  re-bind cleanup) plus the cleanup fn that removes them. */
export interface ReplayRules {
  ruleIds: number[];
  cleanup: () => Promise<void>;
}

/**
 * Install DNR session rules that set the given request headers on requests
 * to the media hosts. Returns the rule ids and a cleanup fn.
 *
 * Scoping: `tabIds: [-1]` matches requests that do not originate from a tab
 * — i.e. exactly this extension's own fetches (service worker + offscreen
 * engine), which are the ones that need the replayed headers. Pages in tabs
 * are never matched, so a job cannot lend your cookie to unrelated sites.
 * (`initiatorDomains` cannot scope these: the extension id is not a domain.)
 * Rules live only for the duration of a job / manifest fetch.
 */
export async function installReplayRules(
  urls: string[],
  dnrHeaders: Record<string, string>,
): Promise<ReplayRules> {
  const hosts = hostsForDnr(urls);
  const headerEntries = Object.entries(dnrHeaders);
  if (hosts.length === 0 || headerEntries.length === 0) {
    return { ruleIds: [], cleanup: async () => undefined };
  }

  const ruleIdBase = await nextRuleIdBase(headerEntries.length);
  // @types/chrome models HeaderOperation as a TS enum; the runtime value is
  // the plain string, so a double-cast keeps erasable syntax intact.
  const setOp = "set" as unknown as chrome.declarativeNetRequest.HeaderOperation;
  const rules: chrome.declarativeNetRequest.Rule[] = headerEntries.map(
    ([header, value], i) => ({
      id: ruleIdBase + i,
      priority: 1,
      action: {
        type: "modifyHeaders" as chrome.declarativeNetRequest.RuleActionType,
        requestHeaders: [{ header, operation: setOp, value }],
      },
      condition: {
        // Hosts of this media (DNR domain match includes subdomains).
        requestDomains: hosts,
        // Extension-initiated fetches only; -1 = "not from a tab".
        tabIds: [-1],
        resourceTypes: ["xmlhttprequest", "media", "other"] as unknown as chrome.declarativeNetRequest.ResourceType[],
      },
    }),
  );

  await chrome.declarativeNetRequest.updateSessionRules({ addRules: rules });

  const ruleIds = rules.map((r) => r.id);
  return { ruleIds, cleanup: () => removeReplayRules(ruleIds) };
}

/** Remove previously installed replay rules by id (used to rebind after a
 *  service-worker restart, when the original cleanup closures are gone). */
export async function removeReplayRules(ruleIds: number[]): Promise<void> {
  if (ruleIds.length === 0) return;
  await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: ruleIds });
}

/** Clear any replay rules left over from a crashed job. */
export async function clearAllReplayRules(): Promise<void> {
  const existing = await chrome.declarativeNetRequest.getSessionRules();
  if (existing.length > 0) {
    await chrome.declarativeNetRequest.updateSessionRules({
      removeRuleIds: existing.map((r) => r.id),
    });
  }
}

/** Rule ids must be ≥ 1 and unique within the session; we count up from 1. */
let ruleCounter = 1;
async function nextRuleIdBase(count: number): Promise<number> {
  const existing = await chrome.declarativeNetRequest.getSessionRules();
  const maxId = existing.reduce((m, r) => Math.max(m, r.id), 0);
  ruleCounter = Math.max(ruleCounter, maxId + 1);
  const base = ruleCounter;
  ruleCounter += count;
  return base;
}
