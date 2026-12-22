import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { StorageError, type DataRecord, type ExtractedRecord, type RecordStoreLike, type RunInfo, type StoredRecord } from '@synapsecrawl/core';

export class MemoryStore implements RecordStoreLike {
  private records: StoredRecord[] = [];
  private runs: RunInfo[] = [];
  async saveRecord(record: ExtractedRecord): Promise<StoredRecord> {
    const stored: StoredRecord = { id: randomUUID(), record, createdAt: new Date().toISOString() };
    this.records.push(stored); return stored;
  }
  async listRecords(filter: { limit?: number; url?: string } = {}): Promise<StoredRecord[]> {
    let out = [...this.records].reverse();
    if (filter.url) out = out.filter((r) => r.record.sourceUrl === filter.url);
    return filter.limit ? out.slice(0, filter.limit) : out;
  }
  async createRun(url: string, meta?: DataRecord): Promise<RunInfo> {
    const run: RunInfo = { id: randomUUID(), url, status: 'running', createdAt: new Date().toISOString(), meta };
    this.runs.push(run); return run;
  }
  async finishRun(id: string, status: string, meta?: DataRecord): Promise<void> {
    const run = this.runs.find((r) => r.id === id);
    if (run) { run.status = status; run.updatedAt = new Date().toISOString(); if (meta) run.meta = { ...run.meta, ...meta }; }
  }
  async listRuns(limit = 50): Promise<RunInfo[]> { return [...this.runs].reverse().slice(0, limit); }
  async countRecords(): Promise<number> { return this.records.length; }
}

export class SqliteStore implements RecordStoreLike {
  private db: DatabaseSync;
  constructor(dbPath = ':memory:') {
    try { this.db = new DatabaseSync(dbPath); }
    catch (e) { throw new StorageError(`cannot open sqlite database ${dbPath}: ${e instanceof Error ? e.message : String(e)}`, { cause: e }); }
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS runs (id TEXT PRIMARY KEY, url TEXT NOT NULL, status TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT, meta_json TEXT);
      CREATE TABLE IF NOT EXISTS records (id TEXT PRIMARY KEY, schema TEXT NOT NULL, source_url TEXT NOT NULL, data_json TEXT NOT NULL, provenance_json TEXT NOT NULL, record_json TEXT NOT NULL, created_at TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS idx_records_source_url ON records(source_url);
    `);
  }
  async saveRecord(record: ExtractedRecord): Promise<StoredRecord> {
    const id = randomUUID(); const createdAt = new Date().toISOString();
    this.db.prepare('INSERT INTO records (id, schema, source_url, data_json, provenance_json, record_json, created_at) VALUES (?,?,?,?,?,?,?)')
      .run(id, record.schema, record.sourceUrl, JSON.stringify(record.data), JSON.stringify(record.provenance), JSON.stringify(record), createdAt);
    return { id, record, createdAt };
  }
  async listRecords(filter: { limit?: number; url?: string } = {}): Promise<StoredRecord[]> {
    const limit = Math.min(Math.max(filter.limit ?? 100, 1), 1000);
    const rows = (filter.url
      ? this.db.prepare('SELECT id, record_json, created_at FROM records WHERE source_url = ? ORDER BY created_at DESC LIMIT ?').all(filter.url, limit)
      : this.db.prepare('SELECT id, record_json, created_at FROM records ORDER BY created_at DESC LIMIT ?').all(limit)) as any[];
    return rows.map((r) => ({ id: String(r.id), record: JSON.parse(String(r.record_json)) as ExtractedRecord, createdAt: String(r.created_at) }));
  }
  async createRun(url: string, meta?: DataRecord): Promise<RunInfo> {
    const id = randomUUID(); const createdAt = new Date().toISOString();
    this.db.prepare('INSERT INTO runs (id, url, status, created_at, meta_json) VALUES (?,?,?,?,?)').run(id, url, 'running', createdAt, meta ? JSON.stringify(meta) : null);
    return { id, url, status: 'running', createdAt, meta };
  }
  async finishRun(id: string, status: string, meta?: DataRecord): Promise<void> {
    const row = this.db.prepare('SELECT meta_json FROM runs WHERE id = ?').get(id) as any;
    const existing = row?.meta_json ? JSON.parse(String(row.meta_json)) as DataRecord : {};
    this.db.prepare('UPDATE runs SET status = ?, updated_at = ?, meta_json = ? WHERE id = ?')
      .run(status, new Date().toISOString(), JSON.stringify({ ...existing, ...(meta ?? {}) }), id);
  }
  async listRuns(limit = 50): Promise<RunInfo[]> {
    const rows = this.db.prepare('SELECT * FROM runs ORDER BY created_at DESC LIMIT ?').all(Math.min(limit, 1000)) as any[];
    return rows.map((r) => ({ id: String(r.id), url: String(r.url), status: String(r.status), createdAt: String(r.created_at), updatedAt: r.updated_at ? String(r.updated_at) : undefined, meta: r.meta_json ? JSON.parse(String(r.meta_json)) : undefined }));
  }
  async countRecords(): Promise<number> {
    const row = this.db.prepare('SELECT COUNT(*) AS n FROM records').get() as any;
    return Number(row?.n ?? 0);
  }
  close(): void { this.db.close(); }
}

export type ExportFormat = 'json' | 'ndjson' | 'csv';
function csvEscape(v: unknown): string {
  const s = v === undefined || v === null ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
export function exportRecords(records: ExtractedRecord[], format: ExportFormat): string {
  if (format === 'ndjson') return records.map((r) => JSON.stringify(r)).join('\n') + (records.length ? '\n' : '');
  if (format === 'csv') {
    const keys: string[] = [];
    for (const r of records) for (const k of Object.keys(r.data)) if (!keys.includes(k)) keys.push(k);
    const head = [...keys, 'schema', 'sourceUrl', 'extractedAt', 'provenance'];
    const lines = [head.map(csvEscape).join(',')];
    for (const r of records) lines.push([...keys.map((k) => csvEscape(r.data[k])), csvEscape(r.schema), csvEscape(r.sourceUrl), csvEscape(r.extractedAt), csvEscape(r.provenance)].join(','));
    return lines.join('\n') + '\n';
  }
  return JSON.stringify(records, null, 2) + '\n';
}

export function summarizeRecords(records: ExtractedRecord[]): { total: number; bySchema: Record<string, number>; bySource: Record<string, number>; byDomain: Record<string, number> } {
  const bySchema: Record<string, number> = {}; const bySource: Record<string, number> = {}; const byDomain: Record<string, number> = {};
  for (const r of records) {
    bySchema[r.schema] = (bySchema[r.schema] ?? 0) + 1;
    try { const d = new URL(r.sourceUrl).hostname; byDomain[d] = (byDomain[d] ?? 0) + 1; } catch { /* ignore */ }
    for (const p of Object.values(r.provenance)) bySource[p.source] = (bySource[p.source] ?? 0) + 1;
  }
  return { total: records.length, bySchema, bySource, byDomain };
}
