#!/usr/bin/env node
import { readFileSync, writeFileSync } from 'node:fs';
import { BlockedError, CrawlService, PolicyDeniedError, VERSION, validateAgainstSchema, type DataRecord, type ExtractedRecord, type Fetcher, type JsonSchema } from '@synapsecrawl/core';
import { DEFAULT_USER_AGENT, RobotsPolicyEngine } from '@synapsecrawl/policy';
import { EscalatingFetcher, HttpFetcher, PlaywrightFetcher } from '@synapsecrawl/fetchers';
import { extractDeterministic, fieldsFromSchema, type SelectorFields } from '@synapsecrawl/extract';
import { MemorySemanticCache, SemanticExtractor, llmProviderFromEnv } from '@synapsecrawl/semantic';
import { HealEngine, healSelectors, type ElementFingerprint } from '@synapsecrawl/heal';
import { defaultSkillRegistry, extractWithSkills } from '@synapsecrawl/skills';
import { SqliteStore, exportRecords, type ExportFormat } from '@synapsecrawl/storage';
import { createQueue, type QueueKind } from '@synapsecrawl/queue';
import { serveCommand } from './serve.js';

interface Args { positional: string[]; flags: Map<string, string | true>; }

function parseArgs(argv: string[]): Args {
  const positional: string[] = [];
  const flags = new Map<string, string | true>();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      if (eq > 0) flags.set(a.slice(2, eq), a.slice(eq + 1));
      else if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) flags.set(a.slice(2), argv[++i]);
      else flags.set(a.slice(2), true);
    } else positional.push(a);
  }
  return { positional, flags };
}
const flag = (args: Args, name: string): string | undefined => {
  const v = args.flags.get(name);
  return typeof v === 'string' ? v : undefined;
};
const has = (args: Args, name: string): boolean => args.flags.has(name);

function loadSchema(path?: string): JsonSchema | undefined {
  if (!path) return undefined;
  return JSON.parse(readFileSync(path, 'utf8')) as JsonSchema;
}

function buildFetcher(args: Args): Fetcher {
  const http = new HttpFetcher({ userAgent: DEFAULT_USER_AGENT });
  if (has(args, 'browser')) return new EscalatingFetcher([http, new PlaywrightFetcher()]);
  return http;
}

async function guardedFetch(args: Args, url: string): Promise<{ snapshot: Awaited<ReturnType<Fetcher['fetch']>>; policy: RobotsPolicyEngine }> {
  const policy = new RobotsPolicyEngine({
    userAgent: DEFAULT_USER_AGENT,
    respectRobots: !has(args, 'ignore-robots'),
    minIntervalMs: Number(flag(args, 'min-interval-ms') ?? 0),
  });
  const decision = await policy.check(url);
  if (!decision.allowed) throw new PolicyDeniedError(decision.reason ?? `policy denied: ${url}`);
  await policy.waitForTurn(url, decision);
  const snapshot = await buildFetcher(args).fetch({ url, userAgent: DEFAULT_USER_AGENT, timeoutMs: Number(flag(args, 'timeout-ms') ?? 20000) });
  return { snapshot, policy };
}

async function cmdExtract(args: Args): Promise<number> {
  const url = args.positional[1];
  if (!url) { console.error('usage: synapse extract <url> [--schema file] [--format json|ndjson|csv] [--out file] [--db path] [--browser] [--all]'); return 2; }
  const schema = loadSchema(flag(args, 'schema'));
  const format = (flag(args, 'format') ?? 'json') as ExportFormat;
  const dbPath = flag(args, 'db') ?? '.synapse.db';
  const store = new SqliteStore(dbPath);
  const run = await store.createRun(url, { command: 'extract' });
  try {
    const { snapshot } = await guardedFetch(args, url);
    let fields: SelectorFields | undefined = schema ? fieldsFromSchema(schema) : undefined;
    const fingerprintsPath = flag(args, 'fingerprints');
    if (has(args, 'heal') && fingerprintsPath && fields) {
      const fingerprints = JSON.parse(readFileSync(fingerprintsPath, 'utf8')) as Record<string, ElementFingerprint>;
      const healed = healSelectors(snapshot.html, fields, fingerprints, new HealEngine());
      fields = healed.fields as SelectorFields;
      const proposals = healed.proposals.map(({ field, proposal }) => ({ field, selector: proposal.selector, confidence: proposal.confidence, text: proposal.text, mode: proposal.mode }));
      const healOut = flag(args, 'heal-out');
      if (healOut) writeFileSync(healOut, JSON.stringify(proposals, null, 2) + '\n');
      else if (proposals.length) console.error(`healed selectors (shadow proposals): ${proposals.map((p) => `${p.field}=${p.selector} (${p.confidence})`).join(', ')}`);
    }
    const semantic = has(args, 'semantic') ? new SemanticExtractor(llmProviderFromEnv(flag(args, 'llm'), flag(args, 'model')), { cache: new MemorySemanticCache() }) : undefined;
    const records: ExtractedRecord[] = await extractWithSkills(snapshot, { schema, skillId: flag(args, 'skill'), fields, semantic });
    if (records.length === 0) { await store.finishRun(run.id, 'extraction-miss'); console.error('no structured data extracted'); return 2; }
    const validation = schema ? validateAgainstSchema(records[0].data, schema) : { valid: true, errors: [] as string[] };
    for (const r of records) await store.saveRecord(r);
    await store.finishRun(run.id, validation.valid ? 'completed' : 'validation-failed', { records: records.length });
    const outputRecords = has(args, 'all') ? records : [records[0]];
    const text = format === 'json' ? JSON.stringify(has(args, 'all') ? outputRecords : outputRecords[0], null, 2) + '\n' : exportRecords(outputRecords, format);
    const out = flag(args, 'out');
    if (out) writeFileSync(out, text); else process.stdout.write(text);
    if (!validation.valid) { console.error(`schema validation failed: ${validation.errors.join('; ')}`); return 2; }
    return 0;
  } catch (err) {
    await store.finishRun(run.id, err instanceof BlockedError ? 'blocked' : 'failed', { error: err instanceof Error ? err.message : String(err) });
    throw err;
  } finally { store.close(); }
}

async function cmdCrawl(args: Args): Promise<number> {
  const url = args.positional[1];
  if (!url) { console.error('usage: synapse crawl <url> [--max-pages n] [--max-depth n] [--db path] [--browser]'); return 2; }
  const dbPath = flag(args, 'db') ?? '.synapse.db';
  const store = new SqliteStore(dbPath);
  const run = await store.createRun(url, { command: 'crawl' });
  try {
    const policy = new RobotsPolicyEngine({ userAgent: DEFAULT_USER_AGENT, respectRobots: !has(args, 'ignore-robots') });
    const schema = loadSchema(flag(args, 'schema'));
    const queueKind = flag(args, 'queue') as QueueKind | undefined;
    const queue = queueKind ? createQueue(queueKind, { sqlitePath: flag(args, 'queue-db') ?? ':memory:', redisUrl: flag(args, 'redis-url'), amqpUrl: flag(args, 'amqp-url'), natsUrl: flag(args, 'nats-url') }) : undefined;
    const service = new CrawlService({
      fetcher: buildFetcher(args), policy, store, userAgent: DEFAULT_USER_AGENT, queue,
      extractPage: async (snapshot) => extractWithSkills(snapshot, { schema, skillId: flag(args, 'skill') }),
    });
    const summary = await service.crawl(url, {
      maxPages: Number(flag(args, 'max-pages') ?? 10),
      maxDepth: Number(flag(args, 'max-depth') ?? 2),
    });
    await store.finishRun(run.id, 'completed', summary as unknown as DataRecord);
    process.stdout.write(JSON.stringify(summary, null, 2) + '\n');
    return 0;
  } finally { store.close(); }
}

async function cmdServe(args: Args): Promise<number> {
  const handle = await serveCommand({
    port: Number(flag(args, 'port') ?? 8787), host: flag(args, 'host') ?? '127.0.0.1',
    db: flag(args, 'db') ?? '.synapse.db', dashboard: flag(args, 'dashboard'),
    browser: has(args, 'browser'), cdp: flag(args, 'cdp'), ignoreRobots: has(args, 'ignore-robots'),
    queueKind: (flag(args, 'queue') ?? 'memory') as QueueKind, queueDb: flag(args, 'queue-db'),
    redisUrl: flag(args, 'redis-url'), amqpUrl: flag(args, 'amqp-url'), natsUrl: flag(args, 'nats-url'),
  });
  process.stdout.write(`SynapseCrawl API + dashboard listening at ${handle.url}\n`);
  const shutdown = async () => { await handle.close(); process.exit(0); };
  process.on('SIGINT', shutdown); process.on('SIGTERM', shutdown);
  return new Promise<number>(() => { /* runs until SIGINT/SIGTERM */ });
}

function help(): void {
  process.stdout.write(`SynapseCrawl ${VERSION}
usage:
  synapse extract <url> [--schema file] [--format json|ndjson|csv] [--out file] [--db path] [--browser] [--ignore-robots] [--all] [--skill id] [--semantic] [--llm openai|anthropic|ollama] [--model name] [--heal --fingerprints file] [--heal-out file]
  synapse crawl <url> [--max-pages n] [--max-depth n] [--db path] [--browser] [--ignore-robots] [--schema file] [--skill id] [--queue memory|sqlite|redis|rabbitmq|nats]
  synapse serve [--port 8787] [--host 127.0.0.1] [--db path] [--dashboard dir] [--browser] [--cdp endpoint] [--ignore-robots] [--queue memory|sqlite|redis|rabbitmq|nats] [--queue-db path]
  synapse skills list
  synapse extract <url> --skill product|article|table
  synapse --help
`);
}

function cmdSkills(args: Args): number {
  const sub = args.positional[1] ?? 'list';
  if (sub !== 'list') { console.error('usage: synapse skills list'); return 2; }
  const registry = defaultSkillRegistry();
  process.stdout.write(JSON.stringify(registry.list(), null, 2) + '\n');
  return 0;
}

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  const cmd = args.positional[0] ?? 'help';
  if (cmd === 'help' || cmd === '--help' || cmd === '-h' || has(args, 'help')) { help(); return 0; }
  if (cmd === 'extract') return cmdExtract(args);
  if (cmd === 'crawl') return cmdCrawl(args);
  if (cmd === 'skills') return cmdSkills(args);
  if (cmd === 'serve') return cmdServe(args);
  console.error(`unknown command: ${cmd}`);
  help();
  return 2;
}

main().then((code) => { process.exitCode = code; }).catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
