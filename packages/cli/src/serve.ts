import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from '@synapsecrawl/api';
import { CdpFetcher, EscalatingFetcher, HttpFetcher, PlaywrightFetcher } from '@synapsecrawl/fetchers';
import { DEFAULT_USER_AGENT, RobotsPolicyEngine } from '@synapsecrawl/policy';
import { createQueue, type QueueKind, type QueueList } from '@synapsecrawl/queue';
import { MemorySemanticCache, SemanticExtractor, llmProviderFromEnv } from '@synapsecrawl/semantic';
import { SqliteStore } from '@synapsecrawl/storage';
import type { Fetcher, JobQueueLike } from '@synapsecrawl/core';

export interface ServeOptions {
  port?: number; host?: string; db?: string; dashboard?: string;
  browser?: boolean; cdp?: string; ignoreRobots?: boolean;
  queueKind?: QueueKind; queueDb?: string; redisUrl?: string; amqpUrl?: string; natsUrl?: string;
}
export interface ServeHandle {
  app: ReturnType<typeof createApp>;
  store: SqliteStore;
  queue: JobQueueLike & QueueList;
  url: string;
  dashboardDir?: string;
  close(): Promise<void>;
}

function resolveDashboard(explicit?: string): string | undefined {
  const here = dirname(fileURLToPath(import.meta.url)); // packages/cli/src or_dist
  const candidates = [
    ...(explicit ? [resolve(explicit)] : []),
    resolve(process.cwd(), 'apps/dashboard'),
    resolve(here, '../../../apps/dashboard'),
  ];
  for (const c of candidates) if (existsSync(join(c, 'index.html'))) return c;
  return explicit ? resolve(explicit) : undefined;
}

export async function serveCommand(opts: ServeOptions = {}): Promise<ServeHandle> {
  const port = opts.port ?? 8787;
  const host = opts.host ?? '127.0.0.1';
  const dbPath = opts.db ?? '.synapse.db';
  const store = new SqliteStore(dbPath);
  const queueKind: QueueKind = opts.queueKind ?? 'memory';
  const queue = createQueue(queueKind, {
    sqlitePath: opts.queueDb ?? `${dbPath}.queue`,
    redisUrl: opts.redisUrl, amqpUrl: opts.amqpUrl, natsUrl: opts.natsUrl,
  });
  const http = new HttpFetcher({ userAgent: DEFAULT_USER_AGENT });
  const chain: Fetcher[] = [http];
  if (opts.browser) chain.push(new PlaywrightFetcher());
  if (opts.cdp) chain.push(new CdpFetcher({ endpoint: opts.cdp }));
  const fetcher: Fetcher = chain.length > 1 ? new EscalatingFetcher(chain) : http;
  const policy = new RobotsPolicyEngine({ userAgent: DEFAULT_USER_AGENT, respectRobots: !opts.ignoreRobots });
  const semanticCache = new MemorySemanticCache();
  const dashboardDir = resolveDashboard(opts.dashboard);
  const app = createApp({
    store, fetcher, policy, queue, dashboardDir, userAgent: DEFAULT_USER_AGENT,
    semanticFactory: (kind, model) => new SemanticExtractor(llmProviderFromEnv(kind, model), { cache: semanticCache }),
  });
  await app.listen({ port, host });
  const address: any = app.server.address();
  const actualPort = typeof address === 'object' && address ? address.port : port;
  const url = `http://${host}:${actualPort}/`;
  let closed = false;
  return {
    app, store, queue, url, dashboardDir,
    async close() {
      if (closed) return; closed = true;
      try { await app.close(); } finally { try { await queue.close?.(); } catch { /* ignore */ } store.close(); }
    },
  };
}
