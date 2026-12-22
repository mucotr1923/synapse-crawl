#!/usr/bin/env node
import { readFileSync, writeFileSync } from 'node:fs';
import { BlockedError, CrawlService, PolicyDeniedError, VERSION, validateAgainstSchema, type DataRecord, type ExtractedRecord, type Fetcher, type JsonSchema } from '@synapsecrawl/core';
import { DEFAULT_USER_AGENT, RobotsPolicyEngine } from '@synapsecrawl/policy';
import { EscalatingFetcher, HttpFetcher, PlaywrightFetcher } from '@synapsecrawl/fetchers';
import { extractDeterministic } from '@synapsecrawl/extract';
import { defaultSkillRegistry, extractWithSkills } from '@synapsecrawl/skills';
import { SqliteStore, exportRecords, type ExportFormat } from '@synapsecrawl/storage';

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
    const records: ExtractedRecord[] = await extractWithSkills(snapshot, { schema, skillId: flag(args, 'skill') });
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
    const service = new CrawlService({
      fetcher: buildFetcher(args), policy, store, userAgent: DEFAULT_USER_AGENT,
      extractPage: async (snapshot) => extractDeterministic(snapshot),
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

function help(): void {
  process.stdout.write(`SynapseCrawl ${VERSION}
usage:
  synapse extract <url> [--schema file] [--format json|ndjson|csv] [--out file] [--db path] [--browser] [--ignore-robots] [--all] [--skill id]
  synapse crawl <url> [--max-pages n] [--max-depth n] [--db path] [--browser] [--ignore-robots]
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
  console.error(`unknown command: ${cmd}`);
  help();
  return 2;
}

main().then((code) => { process.exitCode = code; }).catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
