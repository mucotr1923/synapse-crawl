import { describe, expect, it } from 'vitest';
import { DuckDbAnalytics, MemoryStore, PostgresStore, SqliteStore, exportRecords, summarizeRecords } from '@synapsecrawl/storage';
import { sampleRecord } from './helpers.js';

describe('storage', () => {
  it('memory store round-trips runs and records', async () => {
    const s = new MemoryStore();
    const run = await s.createRun('https://example.com/product/x');
    await s.saveRecord(sampleRecord());
    await s.finishRun(run.id, 'completed', { records: 1 });
    expect(await s.countRecords()).toBe(1);
    expect((await s.listRuns())[0].status).toBe('completed');
    expect((await s.listRecords({ url: 'https://example.com/product/widget-pro' })).length).toBe(1);
    expect((await s.listRecords({ url: 'https://example.com/nope' })).length).toBe(0);
  });
  it('sqlite store round-trips and persists shape', async () => {
    const s = new SqliteStore(':memory:');
    const run = await s.createRun('https://example.com/product/widget-pro');
    await s.saveRecord(sampleRecord());
    await s.finishRun(run.id, 'completed');
    expect(await s.countRecords()).toBe(1);
    const recs = await s.listRecords();
    expect(recs[0].record.data['name']).toBe('Widget Pro');
    expect((await s.listRuns())[0].id).toBe(run.id);
    s.close();
  });
  it('exporters produce json, ndjson and csv with escaping', () => {
    const recs = [sampleRecord({ data: { name: 'A, "quoted"', price: 1 } })];
    const json = exportRecords(recs, 'json');
    expect(JSON.parse(json)[0].data['name']).toBe('A, "quoted"');
    expect(exportRecords(recs, 'ndjson').trim().split('\n')).toHaveLength(1);
    const csv = exportRecords(recs, 'csv');
    expect(csv.split('\n')[0]).toContain('name');
    expect(csv).toContain('"A, ""quoted"""');
  });
  it('summarizeRecords groups by schema/source/domain', () => {
    const s = summarizeRecords([sampleRecord(), sampleRecord({ schema: 'Article', sourceUrl: 'https://other.test/a' })]);
    expect(s.total).toBe(2);
    expect(s.bySchema['Product']).toBe(1);
    expect(s.byDomain['example.com']).toBe(1);
    expect(s.bySource['json-ld']).toBeGreaterThan(0);
  });
  it('DuckDB analytics falls back honestly when the CLI is absent', async () => {
    const a = new DuckDbAnalytics({ bin: '/nonexistent/duckdb-binary-for-test' });
    expect(await a.available()).toBe(false);
    const res = await a.analyze([sampleRecord()]);
    expect(res.engine).toBe('typescript-fallback');
    expect(res.summary.total).toBe(1);
  });
  it('postgres store works over an injected pg client (fake transport)', async () => {
    const runs = new Map<string, any>(); const records: any[] = [];
    const fake: any = {
      async query(sql: string, params: any[] = []) {
        if (/CREATE TABLE|CREATE INDEX/.test(sql)) return { rows: [] };
        if (/INSERT INTO runs/.test(sql)) { runs.set(params[0], { id: params[0], url: params[1], status: params[2], created_at: params[3], updated_at: params[4], meta_json: params[5] }); return { rows: [] }; }
        if (/INSERT INTO records/.test(sql)) { records.push({ id: params[0], record_json: JSON.parse(params[5]), created_at: params[6] }); return { rows: [] }; }
        if (/SELECT meta_json FROM runs/.test(sql)) { const r = runs.get(params[0]); return { rows: r ? [{ meta_json: r.meta_json ? JSON.parse(r.meta_json) : null }] : [] }; }
        if (/UPDATE runs/.test(sql)) { const r = runs.get(params[3]); if (r) { r.status = params[0]; r.updated_at = params[1]; r.meta_json = params[2]; } return { rows: [] }; }
        if (/FROM records WHERE/.test(sql)) return { rows: records.filter((r) => r.record_json.sourceUrl === params[0]).slice(-params[1]).reverse() };
        if (/FROM records/.test(sql)) {
          if (/COUNT/.test(sql)) return { rows: [{ n: records.length }] };
          return { rows: [...records].slice(-params[0]).reverse() };
        }
        if (/FROM runs/.test(sql)) return { rows: [...runs.values()].slice(-params[0]).reverse() };
        return { rows: [] };
      },
      async end() {},
    };
    const s = new PostgresStore({ client: fake });
    const run = await s.createRun('https://example.com/product/widget-pro');
    await s.saveRecord(sampleRecord());
    await s.finishRun(run.id, 'completed', { records: 1 });
    expect(await s.countRecords()).toBe(1);
    expect((await s.listRecords())[0].record.data['price']).toBe(129.9);
    expect((await s.listRuns())[0].status).toBe('completed');
  });
  it('postgres store without config throws a typed storage error', async () => {
    const prev = process.env.DATABASE_URL; delete process.env.DATABASE_URL;
    try {
      const s = new PostgresStore({});
      await expect(s.listRecords()).rejects.toThrow(/DATABASE_URL/);
    } finally { if (prev) process.env.DATABASE_URL = prev; }
  });
});
