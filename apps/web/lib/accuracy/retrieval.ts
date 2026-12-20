/**
 * Open-domain evidence retrieval with explicit passage citations.
 *
 * The curated knowledge store is useful but small. This module adds Wikipedia
 * full-article passages, Wikidata structured facts and an optional configured
 * web-search endpoint. Every returned item carries a stable citation id and a
 * human-readable source. Network failures degrade to an empty list; they never
 * become a claim verdict.
 */

import type { FactDetail } from "../firewall/types";

export interface EvidenceQuery {
  question: string;
  answer?: string;
  entities?: string[];
  /** Total number of cited passages sent to the NLI judge. */
  maxPassages?: number;
}

interface Passage {
  id: string;
  text: string;
  source: string;
}

interface CacheEntry {
  expiresAt: number;
  facts: FactDetail[];
}

const TTL_MS = 10 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 5_000;
const USER_AGENT = process.env.EVIDENCE_USER_AGENT?.trim() || "BETA-Hallucination-Firewall/1.0 (fact-checking)";
const cache = new Map<string, CacheEntry>();

function tokenize(text: string): string[] {
  return (text.toLowerCase().match(/[a-z0-9][a-z0-9'-]{2,}/g) ?? []).filter((word) => word.length > 2);
}

/** BM25 ranking over passages. Exported for deterministic, offline tests. */
export function rankPassages(query: string, passages: Passage[], limit = 3): Passage[] {
  if (!passages.length) return [];
  const queryTerms = tokenize(query);
  if (!queryTerms.length) return [];

  const docs = passages.map((passage) => tokenize(passage.text));
  const docLengths = docs.map((terms) => terms.length);
  const avgdl = docLengths.reduce((sum, length) => sum + length, 0) / docLengths.length || 1;
  const df = new Map<string, number>();
  for (const terms of docs) {
    for (const term of new Set(terms)) df.set(term, (df.get(term) ?? 0) + 1);
  }

  const k1 = 1.5;
  const b = 0.75;
  const scored = passages.map((passage, index) => {
    const terms = docs[index];
    const counts = new Map<string, number>();
    for (const term of terms) counts.set(term, (counts.get(term) ?? 0) + 1);
    let score = 0;
    for (const term of new Set(queryTerms)) {
      const frequency = counts.get(term) ?? 0;
      if (!frequency) continue;
      const documentFrequency = df.get(term) ?? 0;
      const idf = Math.log(1 + (passages.length - documentFrequency + 0.5) / (documentFrequency + 0.5));
      score += idf * (frequency * (k1 + 1)) / (frequency + k1 * (1 - b + (b * docLengths[index]) / avgdl));
    }
    return { passage, score };
  });

  return scored
    .filter((item) => item.score > 0)
    .sort((a, b2) => b2.score - a.score)
    .slice(0, limit)
    .map((item) => item.passage);
}

async function fetchJson(url: string): Promise<Record<string, unknown>> {
  const res = await fetch(url, {
    headers: { "User-Agent": USER_AGENT, Accept: "application/json" },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    cache: "no-store",
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return await res.json() as Record<string, unknown>;
}

function splitPassages(text: string, source: string, prefix: string): Passage[] {
  const sentences = text.split(/(?<=[.!?])\s+/).map((sentence) => sentence.trim()).filter(Boolean);
  const passages: string[] = [];
  let current = "";
  for (const sentence of sentences) {
    if (current && current.length + sentence.length > 900) {
      passages.push(current);
      current = sentence;
    } else {
      current = current ? `${current} ${sentence}` : sentence;
    }
    if (current.length > 1_200) {
      passages.push(current);
      current = "";
    }
  }
  if (current) passages.push(current);
  return passages.slice(0, 8).map((passage, index) => ({ id: `${prefix}${index + 1}`, text: passage, source }));
}

async function wikipediaPassages(query: string): Promise<Passage[]> {
  const params = new URLSearchParams({
    action: "query",
    generator: "search",
    gsrsearch: query,
    gsrnamespace: "0",
    gsrlimit: "3",
    prop: "extracts",
    explaintext: "1",
    // Intro extracts are short and reliably populated; full-article extracts
    // are often empty for some pages, which silently produced zero evidence.
    exintro: "1",
    exlimit: "max",
    format: "json",
    formatversion: "2",
  });
  const data = await fetchJson(`https://en.wikipedia.org/w/api.php?${params.toString()}`);
  const pages = (data.query as Record<string, unknown> | undefined)?.pages;
  if (!Array.isArray(pages)) return [];
  const output: Passage[] = [];
  for (const page of pages) {
    if (!page || typeof page !== "object") continue;
    const record = page as Record<string, unknown>;
    const extract = typeof record.extract === "string" ? record.extract : "";
    if (!extract.trim()) continue;
    const title = typeof record.title === "string" ? record.title : "Wikipedia";
    const url = typeof record.fullurl === "string" ? record.fullurl : `https://en.wikipedia.org/wiki/${encodeURIComponent(title.replace(/ /g, "_"))}`;
    output.push(...splitPassages(extract, `Wikipedia — ${title} (${url})`, "W"));
  }
  // Each page numbers its passages from W1; renumber globally so a citation id
  // like [W1] points to exactly one passage across all retrieved pages.
  return output.map((passage, index) => ({ ...passage, id: `W${index + 1}` }));
}

const WIKIDATA_PROPERTIES: Array<[string, string]> = [
  ["P36", "capital"],
  ["P31", "instance of"],
  ["P50", "author"],
  ["P571", "inception"],
  ["P569", "date of birth"],
  ["P570", "date of death"],
  ["P17", "country"],
];

async function wikidataFacts(query: string): Promise<Passage[]> {
  const searchParams = new URLSearchParams({
    action: "wbsearchentities",
    search: query,
    language: "en",
    uselang: "en",
    format: "json",
    limit: "2",
  });
  const search = await fetchJson(`https://www.wikidata.org/w/api.php?${searchParams.toString()}`);
  const hits = Array.isArray(search.search) ? search.search : [];
  const output: Passage[] = [];
  for (const hit of hits.slice(0, 2)) {
    if (!hit || typeof hit !== "object") continue;
    const id = String((hit as Record<string, unknown>).id ?? "");
    if (!/^Q\d+$/.test(id)) continue;
    try {
      const data = await fetchJson(`https://www.wikidata.org/wiki/Special:EntityData/${id}.json`);
      const entity = (data.entities as Record<string, Record<string, unknown>> | undefined)?.[id];
      if (!entity) continue;
      const labels = new Map<string, string>();
      for (const label of Object.values((entity.labels ?? {}) as Record<string, Record<string, unknown>>)) {
        if (typeof label.value === "string") labels.set(String(label.language ?? "en"), label.value);
      }
      const label = labels.get("en") ?? String(hit.label ?? id);
      const claims = (entity.claims ?? {}) as Record<string, Array<Record<string, unknown>>>;
      for (const [property, propertyLabel] of WIKIDATA_PROPERTIES) {
        const statement = claims[property]?.[0];
        const datavalue = (statement?.mainsnak as Record<string, unknown> | undefined)?.datavalue as Record<string, unknown> | undefined;
        const value = datavalue?.value;
        let display = "";
        if (value && typeof value === "object") {
          const record = value as Record<string, unknown>;
          if (typeof record.id === "string") display = labels.get(record.id) ?? record.id;
          else if (typeof record.time === "string") display = record.time.replace(/^\+/, "").slice(0, 10);
          else if (typeof record.amount === "string") display = record.amount;
        } else if (typeof value === "string") {
          display = value;
        }
        if (!display) continue;
        output.push({
          id: `D${output.length + 1}`,
          text: `${label} — ${propertyLabel}: ${display}.`,
          source: `Wikidata — ${label} (${property}, https://www.wikidata.org/wiki/${id})`,
        });
      }
    } catch {
      // One bad entity must not suppress Wikipedia evidence.
    }
  }
  return output;
}

async function webSearchFacts(query: string): Promise<Passage[]> {
  const template = process.env.WEB_SEARCH_URL?.trim();
  if (!template || !template.includes("{query}")) return [];
  const url = template.replace("{query}", encodeURIComponent(query));
  const data = await fetchJson(url);
  const results = Array.isArray(data.results) ? data.results : [];
  return results.slice(0, 3).flatMap((raw, index) => {
    if (!raw || typeof raw !== "object") return [];
    const result = raw as Record<string, unknown>;
    const snippet = typeof result.snippet === "string" ? result.snippet.trim() : "";
    if (!snippet) return [];
    const title = typeof result.title === "string" ? result.title : "Web result";
    const sourceUrl = typeof result.url === "string" ? result.url : "";
    return [{
      id: `WEB${index + 1}`,
      text: snippet,
      source: `${title}${sourceUrl ? ` (${sourceUrl})` : ""}`,
    }];
  });
}

/**
 * Retrieve cited passages. The cache prevents repeated prompts from causing
 * repeated network calls; it stores only public evidence, never answers.
 */
export async function retrieveEvidence(query: EvidenceQuery): Promise<FactDetail[]> {
  const limit = Math.max(1, Math.min(query.maxPassages ?? 5, 8));
  // Search with a clean topic query (question keywords + a couple of entities),
  // not the full question sentence or the whole model answer. Question words
  // and long answers made the Wikipedia/Wikidata search return nothing useful.
  const rawQuestion = (query.question ?? "").trim();
  let topic = rawQuestion
    .replace(/\s+/g, " ")
    .replace(/^(please\s+)?(can you\s+|could you\s+)?(tell me\s+|explain\s+)?/i, "")
    .replace(/^(who|what|when|where|why|how|which)\s+(is|are|was|were|did|does|do|has|have|had|can|could|will|would|should|wrote|write|writes)\s+/i, "")
    .replace(/^(who|what|when|where|why|how|which)\s+/i, "")
    .replace(/[?!.]+$/g, "")
    .trim();
  if (!topic) topic = rawQuestion.replace(/[?!.]+$/g, "").trim();
  // Keep the topic query clean. Extra entities often pulled in unrelated
  // pages (e.g. a year matched a sports page) and buried the right article.
  const searchText = (rawQuestion ? topic : (query.answer ?? "").slice(0, 200))
    .slice(0, 200);
  const key = `${limit}:${searchText.toLowerCase()}`;
  const cached = cache.get(key);
  if (cached && cached.expiresAt > Date.now()) return cached.facts;

  const [wiki, structured, web] = await Promise.all([
    wikipediaPassages(searchText).catch(() => [] as Passage[]),
    wikidataFacts(searchText).catch(() => [] as Passage[]),
    webSearchFacts(searchText).catch(() => [] as Passage[]),
  ]);

  const rankedWiki = rankPassages(searchText, wiki, limit);
  const selected = [...structured, ...rankedWiki, ...web].slice(0, limit);
  const seen = new Set<string>();
  const facts = selected
    .map((passage) => ({ id: passage.id, fact: passage.text, source: passage.source }))
    .filter((fact) => {
      const key = fact.fact.toLowerCase();
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });

  // Do not cache an empty result: a transient outage should not poison the
  // next request for ten minutes.
  if (facts.length) cache.set(key, { expiresAt: Date.now() + TTL_MS, facts });
  return facts;
}
