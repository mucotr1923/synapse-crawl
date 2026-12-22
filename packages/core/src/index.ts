import Ajv, { type ValidateFunction } from 'ajv';
import { createHash, randomUUID } from 'node:crypto';

export type JsonSchema = Record<string, unknown>;
export type DataRecord = Record<string, unknown>;

export interface FingerprintOptions {
  userAgent?: string;
  locale?: string;
  timezoneId?: string;
  viewport?: { width: number; height: number };
  colorScheme?: 'light' | 'dark' | 'no-preference';
}

export interface PageRequest {
  url: string;
  userAgent?: string;
  headers?: Record<string, string>;
  proxyUrl?: string;
  fingerprint?: FingerprintOptions;
  timeoutMs?: number;
}

export interface PageSnapshot {
  requestedUrl: string;
  finalUrl: string;
  status: number;
  statusText: string;
  contentType: string;
  html: string;
  text: string;
  fetchedAt: string;
  transport: 'http' | 'playwright' | 'cdp' | 'fixture';
  durationMs: number;
  headers?: Record<string, string>;
}

export type ProvenanceSource =
  | 'json-ld' | 'microdata' | 'opengraph' | 'selector' | 'table'
  | 'llm' | 'healed-selector' | 'skill';

export interface Provenance {
  source: ProvenanceSource;
  extractor: string;
  selector?: string;
  evidence?: string;
  confidence: number;
  version: string;
  model?: string;
}

export type FieldProvenance = Record<string, Provenance>;

export interface ExtractedRecord {
  schema: string;
  data: DataRecord;
  provenance: FieldProvenance;
  sourceUrl: string;
  extractedAt: string;
  skillId?: string;
}

export class SynapseError extends Error {
  readonly code: string;
  constructor(code: string, message: string, options?: { cause?: unknown }) {
    super(message, options as ErrorOptions);
    this.name = new.target.name;
    this.code = code;
  }
}
export class BlockedError extends SynapseError {
  readonly snapshot?: PageSnapshot;
  constructor(message: string, snapshot?: PageSnapshot) {
    super('BLOCKED', message);
    this.snapshot = snapshot;
  }
}
export class PolicyDeniedError extends SynapseError {
  constructor(message: string) { super('POLICY_DENIED', message); }
}
export class ExtractionMissError extends SynapseError {
  constructor(message: string) { super('EXTRACTION_MISS', message); }
}
export class SelectorBrokenError extends SynapseError {
  constructor(message: string) { super('SELECTOR_BROKEN', message); }
}
export class ValidationFailedError extends SynapseError {
  readonly errors: string[];
  constructor(errors: string[]) {
    super('VALIDATION_FAILED', `Schema validation failed: ${errors.join('; ')}`);
    this.errors = errors;
  }
}
export class StorageError extends SynapseError {
  constructor(message: string, options?: { cause?: unknown }) { super('STORAGE', message, options); }
}
export class QueueError extends SynapseError {
  constructor(message: string, options?: { cause?: unknown }) { super('QUEUE', message, options); }
}
export class LlmError extends SynapseError {
  constructor(message: string, options?: { cause?: unknown }) { super('LLM', message, options); }
}
export class UnsupportedError extends SynapseError {
  constructor(message: string) { super('UNSUPPORTED', message); }
}

export function cleanText(html: string): string {
  return decodeEntities(
    html
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
      .replace(/<!--[\s\S]*?-->/g, ' '),
  )
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function decodeEntities(s: string): string {
  return s
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_m, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_m, d) => String.fromCodePoint(parseInt(d, 10)));
}

export function normalizeUrl(url: string, base?: string): string {
  const u = base ? new URL(url, base) : new URL(url);
  u.hash = '';
  return u.href;
}

export function contentHash(input: string): string {
  return createHash('sha256').update(input).digest('hex');
}

export function slug(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'record';
}

const AjvCtor: any = (Ajv as any).default ?? Ajv;
const ajv: any = new AjvCtor({ strict: false, allErrors: true });
const validatorCache = new Map<string, ValidateFunction>();
export function validateAgainstSchema(
  data: DataRecord,
  schema: JsonSchema,
): { valid: boolean; errors: string[] } {
  const key = contentHash(JSON.stringify(schema));
  let cached = validatorCache.get(key);
  if (!cached) {
    cached = ajv.compile(schema) as ValidateFunction;
    validatorCache.set(key, cached);
  }
  const validate: ValidateFunction = cached;
  const valid = validate(data) === true;
  const errors = valid ? [] : ((validate as any).errors ?? []).map((e: any) => `${e.instancePath || '/'} ${e.message ?? 'invalid'}`.trim());
  return { valid, errors };
}
export function assertValid(data: DataRecord, schema: JsonSchema): void {
  const r = validateAgainstSchema(data, schema);
  if (!r.valid) throw new ValidationFailedError(r.errors);
}

export interface PolicyDecision {
  allowed: boolean;
  reason?: string;
  rateLimitMs?: number;
  crawlDelayMs?: number;
}
export interface PolicyEngine {
  check(url: string): Promise<PolicyDecision>;
  waitForTurn?(url: string, decision?: PolicyDecision): Promise<number>;
}

export interface Fetcher {
  readonly name: string;
  fetch(req: PageRequest): Promise<PageSnapshot>;
}

export type JobStatus = 'pending' | 'claimed' | 'done' | 'dead';
export interface Job {
  id: string;
  type: 'extract' | 'crawl-page';
  url: string;
  payload?: DataRecord;
  status: JobStatus;
  attempts: number;
  maxAttempts: number;
  createdAt: string;
  updatedAt: string;
  lastError?: string;
}
export interface JobQueueLike {
  enqueue(job: { type: Job['type']; url: string; payload?: DataRecord; maxAttempts?: number }): Promise<Job>;
  claim(): Promise<Job | null>;
  ack(id: string): Promise<void>;
  retry(id: string, error?: string): Promise<Job | null>;
  deadLetter(id: string, error?: string): Promise<void>;
}

export interface StoredRecord {
  id: string;
  record: ExtractedRecord;
  createdAt: string;
}
export interface RunInfo {
  id: string;
  url: string;
  status: string;
  createdAt: string;
  updatedAt?: string;
  meta?: DataRecord;
}
export interface RecordStoreLike {
  saveRecord(record: ExtractedRecord): Promise<StoredRecord> | StoredRecord;
  listRecords(filter?: { limit?: number; url?: string }): Promise<StoredRecord[]> | StoredRecord[];
  createRun?(url: string, meta?: DataRecord): Promise<RunInfo> | RunInfo;
  finishRun?(id: string, status: string, meta?: DataRecord): Promise<void> | void;
  listRuns?(limit?: number): Promise<RunInfo[]> | RunInfo[];
}

export interface CrawlOptions {
  maxPages?: number;
  maxDepth?: number;
  sameOriginOnly?: boolean;
}
export interface CrawlSummary {
  startUrl: string;
  visited: number;
  records: number;
  denied: number;
  blocked: number;
  failed: number;
  urls: string[];
}

class ArrayQueue implements JobQueueLike {
  private jobs: Job[] = [];
  private byId = new Map<string, Job>();
  async enqueue(j: { type: Job['type']; url: string; payload?: DataRecord; maxAttempts?: number }): Promise<Job> {
    const now = new Date().toISOString();
    const job: Job = { id: randomUUID(), type: j.type, url: j.url, payload: j.payload, status: 'pending', attempts: 0, maxAttempts: j.maxAttempts ?? 3, createdAt: now, updatedAt: now };
    this.jobs.push(job); this.byId.set(job.id, job); return job;
  }
  async claim(): Promise<Job | null> {
    const job = this.jobs.find((x) => x.status === 'pending');
    if (!job) return null;
    job.status = 'claimed'; job.attempts++; job.updatedAt = new Date().toISOString(); return job;
  }
  async ack(id: string): Promise<void> { const j = this.byId.get(id); if (j) { j.status = 'done'; j.updatedAt = new Date().toISOString(); } }
  async retry(id: string, error?: string): Promise<Job | null> {
    const j = this.byId.get(id); if (!j) return null;
    j.lastError = error; j.updatedAt = new Date().toISOString();
    if (j.attempts >= j.maxAttempts) { j.status = 'dead'; return null; }
    j.status = 'pending'; return j;
  }
  async deadLetter(id: string, error?: string): Promise<void> {
    const j = this.byId.get(id); if (j) { j.status = 'dead'; j.lastError = error; j.updatedAt = new Date().toISOString(); }
  }
}

export function extractLinks(html: string, baseUrl: string): string[] {
  const out = new Set<string>();
  const re = /<a\s[^>]*href\s*=\s*["']([^"']+)["']/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) !== null) {
    const href = m[1].trim();
    if (!href || href.startsWith('#') || /^(javascript|mailto|tel|data):/i.test(href)) continue;
    try { out.add(normalizeUrl(href, baseUrl)); } catch { /* ignore invalid href */ }
  }
  return [...out];
}

export function extractSitemapLocs(xml: string, baseUrl: string): string[] {
  const out: string[] = [];
  const re = /<loc>\s*([^<]+?)\s*<\/loc>/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(xml)) !== null) {
    try { out.push(normalizeUrl(m[1].trim(), baseUrl)); } catch { /* ignore */ }
  }
  return out;
}

export class CrawlService {
  constructor(private deps: {
    fetcher: Fetcher;
    policy?: PolicyEngine;
    extractPage: (snapshot: PageSnapshot) => Promise<ExtractedRecord[]>;
    store?: RecordStoreLike;
    queue?: JobQueueLike;
    userAgent?: string;
  }) {}

  async crawl(startUrl: string, options: CrawlOptions = {}): Promise<CrawlSummary> {
    const maxPages = options.maxPages ?? 10;
    const maxDepth = options.maxDepth ?? 2;
    const sameOriginOnly = options.sameOriginOnly ?? true;
    const start = normalizeUrl(startUrl);
    const startOrigin = new URL(start).origin;
    const queue: JobQueueLike = this.deps.queue ?? new ArrayQueue();
    const seen = new Set<string>([start]);
    const summary: CrawlSummary = { startUrl: start, visited: 0, records: 0, denied: 0, blocked: 0, failed: 0, urls: [] };
    await queue.enqueue({ type: 'crawl-page', url: start, payload: { depth: 0 } });

    for (;;) {
      if (summary.visited >= maxPages) break;
      const job = await queue.claim();
      if (!job) break;
      const depth = typeof job.payload?.depth === 'number' ? job.payload.depth : 0;
      try {
        if (this.deps.policy) {
          const decision = await this.deps.policy.check(job.url);
          if (!decision.allowed) { summary.denied++; await queue.ack(job.id); continue; }
          if (this.deps.policy.waitForTurn) await this.deps.policy.waitForTurn(job.url, decision);
        }
        const snapshot = await this.deps.fetcher.fetch({ url: job.url, userAgent: this.deps.userAgent });
        summary.visited++;
        summary.urls.push(snapshot.finalUrl);
        const records = await this.deps.extractPage(snapshot);
        for (const r of records) {
          summary.records++;
          if (this.deps.store) await this.deps.store.saveRecord(r);
        }
        await queue.ack(job.id);

        if (depth < maxDepth && summary.visited < maxPages) {
          const isSitemap = /sitemap/i.test(new URL(snapshot.finalUrl).pathname) || snapshot.contentType.includes('xml');
          const discovered = isSitemap ? extractSitemapLocs(snapshot.html, snapshot.finalUrl) : extractLinks(snapshot.html, snapshot.finalUrl);
          for (const next of discovered) {
            if (seen.has(next)) continue;
            if (sameOriginOnly && new URL(next).origin !== startOrigin) continue;
            if (/\.(png|jpe?g|gif|webp|svg|ico|pdf|zip|mp4|css|js)(\?|$)/i.test(new URL(next).pathname)) continue;
            seen.add(next);
            await queue.enqueue({ type: 'crawl-page', url: next, payload: { depth: depth + 1 } });
          }
        }
      } catch (err) {
        if (err instanceof BlockedError) summary.blocked++;
        else summary.failed++;
        const after = await queue.retry(job.id, err instanceof Error ? err.message : String(err));
        if (!after) { /* dead-lettered by retry */ }
      }
    }
    return summary;
  }
}

export const VERSION = '1.0.0';
