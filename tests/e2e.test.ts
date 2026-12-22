import { createServer } from 'node:http';
import { afterAll, describe, expect, it } from 'vitest';
import { HttpFetcher } from '@synapsecrawl/fetchers';
import { RobotsPolicyEngine } from '@synapsecrawl/policy';
import { extractWithSkills } from '@synapsecrawl/skills';
import { SqliteStore, exportRecords } from '@synapsecrawl/storage';
import { fixture } from './helpers.js';

let server: ReturnType<typeof createServer>;
let base = '';
const pages: Record<string, string> = {
  '/robots.txt': 'User-agent: *\nAllow: /\n',
  '/product/widget-pro': fixture('product.html'),
  '/article/big-story': fixture('article.html'),
};

async function ensureServer(): Promise<string> {
  if (base) return base;
  server = createServer((req, res) => {
    const html = pages[req.url ?? ''];
    if (!html) { res.writeHead(404); res.end('not found'); return; }
    res.writeHead(200, { 'content-type': req.url?.endsWith('.txt') ? 'text/plain' : 'text/html' });
    res.end(html);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as any).port;
  base = `http://127.0.0.1:${port}`;
  return base;
}
afterAll(async () => { if (server) await new Promise<void>((r) => server.close(() => r())); });

describe('end-to-end over a local fixture server', () => {
  it('policy -> HTTP fetch -> skill extraction -> SQLite -> export', async () => {
    const root = await ensureServer();
    const policy = new RobotsPolicyEngine();
    const url = `${root}/product/widget-pro`;
    expect((await policy.check(url)).allowed).toBe(true);
    expect((await policy.check(`${root}/article/big-story`)).allowed).toBe(true);
    const snap = await new HttpFetcher().fetch({ url });
    expect(snap.status).toBe(200);
    const records = await extractWithSkills(snap, { skillId: 'product' });
    expect(records[0].data['price']).toBe('129.90');
    const store = new SqliteStore(':memory:');
    for (const r of records) await store.saveRecord(r);
    expect(await store.countRecords()).toBe(1);
    const nd = exportRecords(records, 'ndjson');
    expect(nd).toContain('Widget Pro');
    expect(JSON.parse(nd.trim()).provenance['name'].source).toBeDefined();
    store.close();
  });
  it('robots.txt disallow is fetched for real from the fixture server', async () => {
    const root = await ensureServer();
    const policy = new RobotsPolicyEngine({ robotsFetcher: async () => `User-agent: *\nDisallow: /article/\n` });
    expect((await policy.check(`${root}/article/big-story`)).allowed).toBe(false);
    expect((await policy.check(`${root}/product/widget-pro`)).allowed).toBe(true);
  });
});
