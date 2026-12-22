import { describe, expect, it } from 'vitest';
import { fileURLToPath } from 'node:url';
import type { Fetcher } from '@synapsecrawl/core';
import { createApp } from '@synapsecrawl/api';
import { MemoryQueue } from '@synapsecrawl/queue';
import { MemoryStore } from '@synapsecrawl/storage';
import { fixture, snapshot } from './helpers.js';

const PAGES: Record<string, string> = {
  'https://example.com/product/widget-pro': fixture('product.html'),
  'https://example.com/article/big-story': fixture('article.html'),
  'https://example.com/data/table': fixture('table.html'),
};
const fakeFetcher: Fetcher = {
  name: 'fixture',
  async fetch(req) {
    const html = PAGES[req.url];
    if (!html) throw new Error(`no fixture for ${req.url}`);
    return snapshot(html, req.url);
  },
};

function makeApp() {
  const store = new MemoryStore();
  const app = createApp({ store, fetcher: fakeFetcher, queue: new MemoryQueue() });
  return { app, store };
}

describe('Fastify API', () => {
  it('health and skills endpoints', async () => {
    const { app } = makeApp();
    const health = await app.inject({ method: 'GET', url: '/health' });
    expect(health.statusCode).toBe(200);
    expect(health.json()).toMatchObject({ ok: true });
    const skills = await app.inject({ method: 'GET', url: '/skills' });
    expect(skills.json().skills.map((s: any) => s.id)).toEqual(['product', 'article', 'table']);
    await app.close();
  });
  it('POST /extract validates, saves and is then listable/exportable', async () => {
    const { app } = makeApp();
    const res = await app.inject({
      method: 'POST', url: '/extract',
      payload: { url: 'https://example.com/product/widget-pro', ignoreRobots: true, schema: { type: 'object', required: ['name'], properties: { name: { type: 'string' } } } },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().records[0].data['name']).toBe('Widget Pro');
    const records = await app.inject({ method: 'GET', url: '/records' });
    expect(records.json().records).toHaveLength(1);
    const csv = await app.inject({ method: 'GET', url: '/export?format=csv' });
    expect(csv.statusCode).toBe(200);
    expect(csv.body).toContain('Widget Pro');
    expect(csv.headers['content-type']).toContain('text/csv');
    const runs = await app.inject({ method: 'GET', url: '/runs' });
    expect(runs.json().runs[0].status).toBe('completed');
    const stats = await app.inject({ method: 'GET', url: '/stats' });
    expect(stats.json().summary.total).toBe(1);
    await app.close();
  });
  it('POST /extract returns 422 on schema validation failure and 400 without url', async () => {
    const { app } = makeApp();
    const bad = await app.inject({
      method: 'POST', url: '/extract',
      payload: { url: 'https://example.com/product/widget-pro', ignoreRobots: true, schema: { type: 'object', required: ['missingField'] } },
    });
    expect(bad.statusCode).toBe(422);
    const noUrl = await app.inject({ method: 'POST', url: '/extract', payload: {} });
    expect(noUrl.statusCode).toBe(400);
    const semNoSchema = await app.inject({ method: 'POST', url: '/extract', payload: { url: 'https://example.com/product/widget-pro', semantic: true } });
    expect(semNoSchema.statusCode).toBe(400);
    await app.close();
  });
  it('queue endpoints enqueue and list jobs', async () => {
    const { app } = makeApp();
    const created = await app.inject({ method: 'POST', url: '/jobs', payload: { type: 'extract', url: 'https://example.com/product/widget-pro' } });
    expect(created.statusCode).toBe(201);
    const list = await app.inject({ method: 'GET', url: '/jobs' });
    expect(list.json().jobs).toHaveLength(1);
    await app.close();
  });
  it('serves the real dashboard files', async () => {
    const dir = fileURLToPath(new URL('../apps/dashboard', import.meta.url));
    const app = createApp({ store: new MemoryStore(), fetcher: fakeFetcher, dashboardDir: dir });
    const home = await app.inject({ method: 'GET', url: '/' });
    expect(home.statusCode).toBe(200);
    expect(home.body).toContain('SynapseCrawl');
    expect(home.body).toContain('Extract one page');
    const js = await app.inject({ method: 'GET', url: '/app.js' });
    expect(js.body).toContain('/extract');
    const css = await app.inject({ method: 'GET', url: '/styles.css' });
    expect(css.body).toContain('--bg');
    await app.close();
  });
});
