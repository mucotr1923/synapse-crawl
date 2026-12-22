import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import {
  BlockedError, CrawlService, PolicyDeniedError, VERSION, validateAgainstSchema,
  type DataRecord, type Fetcher, type Job, type JobQueueLike, type JsonSchema, type PageSnapshot, type PolicyEngine, type RecordStoreLike,
} from '@synapsecrawl/core';
import { HttpFetcher } from '@synapsecrawl/fetchers';
import { DEFAULT_USER_AGENT, RobotsPolicyEngine } from '@synapsecrawl/policy';
import { MemorySemanticCache, SemanticExtractor, llmProviderFromEnv } from '@synapsecrawl/semantic';
import { DuckDbAnalytics, MemoryStore, exportRecords, summarizeRecords, type ExportFormat } from '@synapsecrawl/storage';
import { defaultSkillRegistry, extractWithSkills, type SkillRegistry } from '@synapsecrawl/skills';

export interface SemanticLike {
  extract(snapshot: PageSnapshot, schema: JsonSchema): Promise<Array<{ schema: string; data: DataRecord; provenance: Record<string, any>; sourceUrl: string; extractedAt: string; skillId?: string }>>;
}
export interface ApiDeps {
  store: RecordStoreLike;
  fetcher?: Fetcher;
  policy?: PolicyEngine;
  queue?: JobQueueLike & { listJobs?(limit?: number): Promise<Job[]> | Job[] };
  dashboardDir?: string;
  userAgent?: string;
  registry?: SkillRegistry;
  semanticFactory?: (kind?: string, model?: string) => SemanticLike;
}
interface ExtractBody { url?: string; schema?: JsonSchema; skill?: string; semantic?: boolean; llm?: string; model?: string; ignoreRobots?: boolean; }
interface CrawlBody { url?: string; schema?: JsonSchema; skill?: string; maxPages?: number; maxDepth?: number; ignoreRobots?: boolean; }
interface JobBody { type?: Job['type']; url?: string; payload?: DataRecord; maxAttempts?: number; }

function sendError(reply: any, err: unknown): void {
  if (err instanceof PolicyDeniedError) return reply.code(403).send({ error: err.message, code: err.code });
  if (err instanceof BlockedError) return reply.code(502).send({ error: err.message, code: err.code, snapshot: err.snapshot ? { finalUrl: err.snapshot.finalUrl, status: err.snapshot.status, transport: err.snapshot.transport } : undefined });
  const msg = err instanceof Error ? err.message : String(err);
  const code = (err as any)?.code as string | undefined;
  return reply.code(code === 'VALIDATION_FAILED' ? 422 : 400).send({ error: msg, code });
}
function limitParam(q: any, dflt = 100): number {
  const n = Number(q?.limit ?? dflt);
  return Number.isFinite(n) ? Math.min(Math.max(Math.trunc(n), 1), 1000) : dflt;
}

export function createApp(deps: ApiDeps): FastifyInstance {
  const store = deps.store;
  const fetcher: Fetcher = deps.fetcher ?? new HttpFetcher({ userAgent: deps.userAgent ?? DEFAULT_USER_AGENT });
  const policy: PolicyEngine = deps.policy ?? new RobotsPolicyEngine({ userAgent: deps.userAgent ?? DEFAULT_USER_AGENT });
  const registry: SkillRegistry = deps.registry ?? defaultSkillRegistry();
  const userAgent = deps.userAgent ?? DEFAULT_USER_AGENT;
  const semanticCache = new MemorySemanticCache();
  const semanticFactory: ApiDeps['semanticFactory'] = deps.semanticFactory ??
    ((kind, model) => new SemanticExtractor(llmProviderFromEnv(kind, model), { cache: semanticCache }));

  const app = Fastify({ logger: false });

  app.get('/health', async () => ({ ok: true, version: VERSION, service: 'synapsecrawl' }));
  app.get('/skills', async () => ({ skills: registry.list() }));

  app.post<{ Body: ExtractBody }>('/extract', async (req, reply) => {
    const body = req.body ?? {};
    if (!body.url || typeof body.url !== 'string') return reply.code(400).send({ error: 'url is required' });
    if (body.semantic && !body.schema) return reply.code(400).send({ error: 'schema is required when semantic extraction is requested' });
    let runId: string | undefined;
    try {
      if (store.createRun) runId = (await store.createRun(body.url, { command: 'extract' })).id;
      if (!body.ignoreRobots) {
        const decision = await policy.check(body.url);
        if (!decision.allowed) throw new PolicyDeniedError(decision.reason ?? `policy denied: ${body.url}`);
        if (policy.waitForTurn) await policy.waitForTurn(body.url, decision);
      }
      const snapshot = await fetcher.fetch({ url: body.url, userAgent });
      const semantic = body.semantic ? semanticFactory(body.llm, body.model) : undefined;
      const records = await extractWithSkills(snapshot, { schema: body.schema, skillId: body.skill, registry, semantic: semantic as any });
      const validation = body.schema && records[0]
        ? validateAgainstSchema(records[0].data, body.schema)
        : { valid: records.length > 0, errors: records.length ? [] : ['no records extracted'] };
      for (const r of records) await store.saveRecord(r);
      if (runId && store.finishRun) await store.finishRun(runId, records.length === 0 ? 'extraction-miss' : validation.valid ? 'completed' : 'validation-failed', { records: records.length });
      if (records.length === 0) return reply.code(422).send({ records, validation: { valid: false, errors: ['no structured data extracted'] } });
      if (!validation.valid) return reply.code(422).send({ records, validation });
      return reply.send({ records, validation, runId });
    } catch (err) {
      if (runId && store.finishRun) { try { await store.finishRun(runId, err instanceof BlockedError ? 'blocked' : 'failed', { error: err instanceof Error ? err.message : String(err) }); } catch { /* ignore */ } }
      return sendError(reply, err);
    }
  });

  app.post<{ Body: CrawlBody }>('/crawl', async (req, reply) => {
    const body = req.body ?? {};
    if (!body.url || typeof body.url !== 'string') return reply.code(400).send({ error: 'url is required' });
    let runId: string | undefined;
    try {
      if (store.createRun) runId = (await store.createRun(body.url, { command: 'crawl' })).id;
      const crawlPolicy: PolicyEngine = body.ignoreRobots ? { check: async () => ({ allowed: true }) } : policy;
      const service = new CrawlService({
        fetcher, policy: crawlPolicy, store, userAgent,
        queue: deps.queue,
        extractPage: async (snapshot) => extractWithSkills(snapshot, { schema: body.schema, skillId: body.skill, registry }),
      });
      const summary = await service.crawl(body.url, { maxPages: body.maxPages ?? 10, maxDepth: body.maxDepth ?? 2 });
      if (runId && store.finishRun) await store.finishRun(runId, 'completed', summary as unknown as DataRecord);
      return reply.send({ summary, runId });
    } catch (err) {
      if (runId && store.finishRun) { try { await store.finishRun(runId, 'failed', { error: err instanceof Error ? err.message : String(err) }); } catch { /* ignore */ } }
      return sendError(reply, err);
    }
  });

  app.get('/runs', async (req) => ({ runs: store.listRuns ? await store.listRuns(limitParam(req.query)) : [] }));
  app.get('/records', async (req) => {
    const q = req.query as any;
    const records = await store.listRecords({ limit: limitParam(q), url: typeof q?.url === 'string' ? q.url : undefined });
    return { records };
  });
  app.get('/stats', async () => {
    const stored = await store.listRecords({ limit: 1000 });
    const records = stored.map((s) => s.record);
    const analytics = await new DuckDbAnalytics().analyze(records);
    return { ...analytics, runs: store.listRuns ? (await store.listRuns(100)).length : 0 };
  });
  app.get('/export', async (req, reply) => {
    const q = req.query as any;
    const format = (['json', 'ndjson', 'csv'].includes(String(q?.format ?? 'json')) ? String(q.format) : 'json') as ExportFormat;
    const stored = await store.listRecords({ limit: limitParam(q, 1000), url: typeof q?.url === 'string' ? q.url : undefined });
    const text = exportRecords(stored.map((s) => s.record), format);
    const type = format === 'csv' ? 'text/csv; charset=utf-8' : format === 'ndjson' ? 'application/x-ndjson; charset=utf-8' : 'application/json; charset=utf-8';
    return reply.type(type).header('content-disposition', `attachment; filename="synapsecrawl-export.${format}"`).send(text);
  });

  app.get('/jobs', async () => {
    if (!deps.queue) return { jobs: [], queue: null };
    const jobs = typeof deps.queue.listJobs === 'function' ? await deps.queue.listJobs(100) : [];
    return { jobs, queue: 'configured' };
  });
  app.post<{ Body: JobBody }>('/jobs', async (req, reply) => {
    if (!deps.queue) return reply.code(503).send({ error: 'no job queue configured on this server' });
    const body = req.body ?? {};
    if (!body.url || typeof body.url !== 'string') return reply.code(400).send({ error: 'url is required' });
    try {
      const job = await deps.queue.enqueue({ type: body.type ?? 'extract', url: body.url, payload: body.payload, maxAttempts: body.maxAttempts });
      return reply.code(201).send({ job });
    } catch (err) { return sendError(reply, err); }
  });

  const dashboardDir = deps.dashboardDir;
  const serveFile = (file: string, type: string, reply: any) => {
    if (!dashboardDir) return reply.code(404).send({ error: 'dashboard not configured' });
    const path = join(dashboardDir, file);
    if (!existsSync(path)) return reply.code(404).send({ error: `dashboard file not found: ${file}` });
    return reply.type(type).send(readFileSync(path));
  };
  app.get('/', async (_req, reply) => {
    if (dashboardDir && existsSync(join(dashboardDir, 'index.html'))) return serveFile('index.html', 'text/html; charset=utf-8', reply);
    return reply.send({ service: 'SynapseCrawl', version: VERSION, health: '/health' });
  });
  app.get('/index.html', async (_req, reply) => serveFile('index.html', 'text/html; charset=utf-8', reply));
  app.get('/styles.css', async (_req, reply) => serveFile('styles.css', 'text/css; charset=utf-8', reply));
  app.get('/app.js', async (_req, reply) => serveFile('app.js', 'application/javascript; charset=utf-8', reply));

  return app;
}

export { MemoryStore, summarizeRecords };
