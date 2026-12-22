import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { QueueError, type DataRecord, type Job, type JobQueueLike } from '@synapsecrawl/core';

export type QueueKind = 'memory' | 'sqlite' | 'redis' | 'rabbitmq' | 'nats';
export interface QueueList { listJobs?(limit?: number): Promise<Job[]> | Job[]; close?(): Promise<void> | void; }

const dynImport = new Function('s', 'return import(s)') as (s: string) => Promise<any>;

function makeJob(j: { type: Job['type']; url: string; payload?: DataRecord; maxAttempts?: number }): Job {
  const now = new Date().toISOString();
  return { id: randomUUID(), type: j.type, url: j.url, payload: j.payload, status: 'pending', attempts: 0, maxAttempts: j.maxAttempts ?? 3, createdAt: now, updatedAt: now };
}
function touch(job: Job, status: Job['status'], error?: string): Job {
  job.status = status; job.updatedAt = new Date().toISOString(); if (error !== undefined) job.lastError = error; return job;
}

// ---------- Memory ----------
export class MemoryQueue implements JobQueueLike, QueueList {
  private jobs: Job[] = [];
  private byId = new Map<string, Job>();
  async enqueue(j: { type: Job['type']; url: string; payload?: DataRecord; maxAttempts?: number }): Promise<Job> {
    const job = makeJob(j); this.jobs.push(job); this.byId.set(job.id, job); return job;
  }
  async claim(): Promise<Job | null> {
    const job = this.jobs.find((x) => x.status === 'pending'); if (!job) return null;
    job.attempts++; return touch(job, 'claimed');
  }
  async ack(id: string): Promise<void> { const j = this.byId.get(id); if (j) touch(j, 'done'); }
  async retry(id: string, error?: string): Promise<Job | null> {
    const j = this.byId.get(id); if (!j) return null;
    if (j.attempts >= j.maxAttempts) { touch(j, 'dead', error); return null; }
    return touch(j, 'pending', error);
  }
  async deadLetter(id: string, error?: string): Promise<void> { const j = this.byId.get(id); if (j) touch(j, 'dead', error); }
  async listJobs(limit = 100): Promise<Job[]> { return [...this.jobs].slice(-limit).reverse(); }
}

// ---------- SQLite (node:sqlite, persistent) ----------
export class SqliteQueue implements JobQueueLike, QueueList {
  private db: DatabaseSync;
  constructor(dbPath = ':memory:') {
    try { this.db = new DatabaseSync(dbPath); }
    catch (e) { throw new QueueError(`cannot open sqlite queue ${dbPath}: ${e instanceof Error ? e.message : String(e)}`, { cause: e }); }
    this.db.exec(`CREATE TABLE IF NOT EXISTS jobs (id TEXT PRIMARY KEY, type TEXT NOT NULL, url TEXT NOT NULL, payload_json TEXT, status TEXT NOT NULL, attempts INTEGER NOT NULL, max_attempts INTEGER NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, last_error TEXT); CREATE INDEX IF NOT EXISTS idx_jobs_status ON jobs(status, created_at);`);
  }
  private row(r: any): Job {
    return { id: String(r.id), type: r.type, url: String(r.url), payload: r.payload_json ? JSON.parse(String(r.payload_json)) : undefined, status: r.status, attempts: Number(r.attempts), maxAttempts: Number(r.max_attempts), createdAt: String(r.created_at), updatedAt: String(r.updated_at), lastError: r.last_error ? String(r.last_error) : undefined };
  }
  private get(id: string): Job | null { const r = this.db.prepare('SELECT * FROM jobs WHERE id = ?').get(id) as any; return r ? this.row(r) : null; }
  private save(j: Job): void { this.db.prepare('UPDATE jobs SET status=?, attempts=?, updated_at=?, last_error=?, payload_json=? WHERE id=?').run(j.status, j.attempts, j.updatedAt, j.lastError ?? null, j.payload ? JSON.stringify(j.payload) : null, j.id); }
  async enqueue(j: { type: Job['type']; url: string; payload?: DataRecord; maxAttempts?: number }): Promise<Job> {
    const job = makeJob(j);
    this.db.prepare('INSERT INTO jobs (id,type,url,payload_json,status,attempts,max_attempts,created_at,updated_at,last_error) VALUES (?,?,?,?,?,?,?,?,?,?)')
      .run(job.id, job.type, job.url, job.payload ? JSON.stringify(job.payload) : null, job.status, job.attempts, job.maxAttempts, job.createdAt, job.updatedAt, null);
    return job;
  }
  async claim(): Promise<Job | null> {
    const r = this.db.prepare("SELECT * FROM jobs WHERE status='pending' ORDER BY created_at ASC LIMIT 1").get() as any;
    if (!r) return null;
    const job = this.row(r); job.attempts++; touch(job, 'claimed'); this.save(job); return job;
  }
  async ack(id: string): Promise<void> { const j = this.get(id); if (j) { touch(j, 'done'); this.save(j); } }
  async retry(id: string, error?: string): Promise<Job | null> {
    const j = this.get(id); if (!j) return null;
    if (j.attempts >= j.maxAttempts) { touch(j, 'dead', error); this.save(j); return null; }
    touch(j, 'pending', error); this.save(j); return j;
  }
  async deadLetter(id: string, error?: string): Promise<void> { const j = this.get(id); if (j) { touch(j, 'dead', error); this.save(j); } }
  async listJobs(limit = 100): Promise<Job[]> {
    const rows = this.db.prepare('SELECT * FROM jobs ORDER BY created_at DESC LIMIT ?').all(Math.min(limit, 1000)) as any[];
    return rows.map((r) => this.row(r));
  }
  close(): void { this.db.close(); }
}

// ---------- Redis (ioredis, lazy) ----------
export interface RedisClientLike {
  rPush(key: string, value: string): Promise<number>;
  lPop(key: string): Promise<string | null>;
  hSet(key: string, obj: Record<string, string>): Promise<unknown>;
  hGet(key: string, field: string): Promise<string | null>;
  quit?(): Promise<unknown>;
}
export class RedisQueue implements JobQueueLike, QueueList {
  private client?: RedisClientLike;
  private ready?: Promise<RedisClientLike>;
  private local = new Map<string, Job>();
  constructor(private opts: { client?: RedisClientLike; url?: string; prefix?: string } = {}) { this.client = opts.client; }
  private get prefix(): string { return this.opts.prefix ?? 'synapsecrawl:queue'; }
  private pendingKey(): string { return `${this.prefix}:pending`; }
  private hashKey(): string { return `${this.prefix}:jobs`; }
  private async ensure(): Promise<RedisClientLike> {
    if (this.client) return this.client;
    if (!this.ready) {
      this.ready = (async () => {
        const url = this.opts.url ?? process.env.REDIS_URL;
        if (!url) throw new QueueError('RedisQueue requires REDIS_URL or an injected Redis client (install ioredis)');
        const mod: any = await dynImport('ioredis');
        const RedisCtor: any = mod.default ?? mod;
        const c: any = new RedisCtor(url, { lazyConnect: true, maxRetriesPerRequest: 2 });
        if (typeof c.connect === 'function') await c.connect();
        this.client = c as RedisClientLike;
        return this.client;
      })();
    }
    return this.ready;
  }
  private async store(job: Job): Promise<void> { const c = await this.ensure(); this.local.set(job.id, job); await c.hSet(this.hashKey(), { [job.id]: JSON.stringify(job) }); }
  private async load(id: string): Promise<Job | null> {
    if (this.local.has(id)) return this.local.get(id)!;
    const c = await this.ensure(); const raw = await c.hGet(this.hashKey(), id);
    if (!raw) return null; const job = JSON.parse(raw) as Job; this.local.set(id, job); return job;
  }
  async enqueue(j: { type: Job['type']; url: string; payload?: DataRecord; maxAttempts?: number }): Promise<Job> {
    const job = makeJob(j); const c = await this.ensure(); await this.store(job); await c.rPush(this.pendingKey(), job.id); return job;
  }
  async claim(): Promise<Job | null> {
    const c = await this.ensure();
    for (;;) {
      const id = await c.lPop(this.pendingKey()); if (!id) return null;
      const job = await this.load(id); if (!job) continue;
      job.attempts++; touch(job, 'claimed'); await this.store(job); return job;
    }
  }
  async ack(id: string): Promise<void> { const j = await this.load(id); if (j) { touch(j, 'done'); await this.store(j); } }
  async retry(id: string, error?: string): Promise<Job | null> {
    const j = await this.load(id); if (!j) return null;
    if (j.attempts >= j.maxAttempts) { touch(j, 'dead', error); await this.store(j); return null; }
    touch(j, 'pending', error); await this.store(j); const c = await this.ensure(); await c.rPush(this.pendingKey(), j.id); return j;
  }
  async deadLetter(id: string, error?: string): Promise<void> { const j = await this.load(id); if (j) { touch(j, 'dead', error); await this.store(j); } }
  async listJobs(limit = 100): Promise<Job[]> { return [...this.local.values()].slice(-limit).reverse(); }
  async close(): Promise<void> { try { await this.client?.quit?.(); } catch { /* ignore */ } }
}

// ---------- RabbitMQ (amqplib, lazy; pull via basic.get) ----------
export interface RabbitChannelLike {
  assertQueue(queue: string, opts?: unknown): Promise<unknown>;
  sendToQueue(queue: string, content: Buffer): unknown;
  get(queue: string, opts?: unknown): Promise<any | null>;
  ack(msg: any): unknown;
  nack(msg: any, requeue: boolean): unknown;
}
export interface RabbitConnectionLike { createChannel(): Promise<RabbitChannelLike>; close?(): Promise<unknown> | unknown; }
export class RabbitMqQueue implements JobQueueLike, QueueList {
  private channel?: RabbitChannelLike;
  private connection?: RabbitConnectionLike;
  private ready?: Promise<RabbitChannelLike>;
  private local = new Map<string, Job>();
  private deliveries = new Map<string, any>();
  constructor(private opts: { channel?: RabbitChannelLike; connection?: RabbitConnectionLike; url?: string; queue?: string } = {}) { this.channel = opts.channel; this.connection = opts.connection; }
  private queueName(): string { return this.opts.queue ?? 'synapsecrawl.jobs'; }
  private async ensure(): Promise<RabbitChannelLike> {
    if (this.channel) return this.channel;
    if (!this.ready) {
      this.ready = (async () => {
        if (!this.connection) {
          const url = this.opts.url ?? process.env.AMQP_URL;
          if (!url) throw new QueueError('RabbitMqQueue requires AMQP_URL or an injected AMQP connection/channel');
          const amqp: any = await dynImport('amqplib');
          const connectFn: any = amqp.connect ?? amqp.default?.connect;
          this.connection = await connectFn(url) as RabbitConnectionLike;
        }
        this.channel = await this.connection!.createChannel();
        await this.channel.assertQueue(this.queueName(), { durable: true });
        return this.channel;
      })();
    }
    return this.ready;
  }
  async enqueue(j: { type: Job['type']; url: string; payload?: DataRecord; maxAttempts?: number }): Promise<Job> {
    const ch = await this.ensure(); const job = makeJob(j); this.local.set(job.id, job);
    await ch.assertQueue(this.queueName(), { durable: true });
    ch.sendToQueue(this.queueName(), Buffer.from(JSON.stringify(job)));
    return job;
  }
  async claim(): Promise<Job | null> {
    const ch = await this.ensure();
    const msg: any = await ch.get(this.queueName(), { noAck: false });
    if (!msg) return null;
    const job = JSON.parse(Buffer.from(msg.content as Uint8Array).toString('utf8')) as Job;
    job.attempts++; touch(job, 'claimed'); this.local.set(job.id, job); this.deliveries.set(job.id, msg);
    return job;
  }
  async ack(id: string): Promise<void> {
    const msg = this.deliveries.get(id);
    if (msg) { (await this.ensure()).ack(msg); this.deliveries.delete(id); }
    const j = this.local.get(id); if (j) touch(j, 'done');
  }
  async retry(id: string, error?: string): Promise<Job | null> {
    const j = this.local.get(id); if (!j) return null;
    touch(j, j.attempts >= j.maxAttempts ? 'dead' : 'pending', error);
    const msg = this.deliveries.get(id); const ch = await this.ensure();
    // Ack the delivered copy and re-publish the updated job so attempts/status survive redelivery
    // (a plain nack-requeue would redeliver the stale serialized payload).
    if (msg) { ch.ack(msg); this.deliveries.delete(id); }
    if (j.status === 'pending') ch.sendToQueue(this.queueName(), Buffer.from(JSON.stringify(j)));
    return j.status === 'dead' ? null : j;
  }
  async deadLetter(id: string, error?: string): Promise<void> {
    const msg = this.deliveries.get(id);
    if (msg) { (await this.ensure()).ack(msg); this.deliveries.delete(id); }
    const j = this.local.get(id); if (j) touch(j, 'dead', error);
  }
  async listJobs(limit = 100): Promise<Job[]> { return [...this.local.values()].slice(-limit).reverse(); }
  async close(): Promise<void> { try { await this.connection?.close?.(); } catch { /* ignore */ } }
}

// ---------- NATS (nats.js core pub/sub; at-most-once, documented) ----------
export interface NatsClientLike {
  publish(subject: string, data: Uint8Array): unknown;
  subscribe(subject: string, opts: { queue: string }, cb: (err: any, msg: any) => void): unknown;
  close?(): Promise<unknown> | unknown;
}
export class NatsQueue implements JobQueueLike, QueueList {
  private client?: NatsClientLike;
  private started = false;
  private buffer: Job[] = [];
  private waiters: Array<(j: Job | null) => void> = [];
  private local = new Map<string, Job>();
  private msgs = new Map<string, any>();
  constructor(private opts: { client?: NatsClientLike; url?: string; subject?: string } = {}) { this.client = opts.client; }
  private subject(): string { return this.opts.subject ?? 'synapsecrawl.jobs'; }
  private async ensure(): Promise<NatsClientLike> {
    if (this.started && this.client) return this.client;
    if (!this.client) {
      const url = this.opts.url ?? process.env.NATS_URL ?? 'nats://127.0.0.1:4222';
      const nats: any = await dynImport('nats');
      const connectFn: any = nats.connect ?? nats.default?.connect;
      if (typeof connectFn !== 'function') throw new QueueError('nats client does not expose connect()');
      this.client = await connectFn({ servers: url }) as NatsClientLike;
    }
    const enc = new TextEncoder();
    this.client.subscribe(this.subject(), { queue: 'synapsecrawl-workers' }, (_err: any, msg: any) => {
      try {
        const text = typeof msg.data === 'string' ? msg.data : new TextDecoder().decode(msg.data as Uint8Array);
        const job = JSON.parse(text) as Job;
        if (job.status === 'pending') { this.local.set(job.id, job); this.msgs.set(job.id, msg); }
        const w = this.waiters.shift();
        if (w) w(job.status === 'pending' ? job : null); else if (job.status === 'pending') this.buffer.push(job);
      } catch { /* ignore malformed messages */ }
    });
    void enc;
    this.started = true;
    return this.client;
  }
  async enqueue(j: { type: Job['type']; url: string; payload?: DataRecord; maxAttempts?: number }): Promise<Job> {
    const c = await this.ensure(); const job = makeJob(j); this.local.set(job.id, job);
    c.publish(this.subject(), new TextEncoder().encode(JSON.stringify(job)));
    return job;
  }
  async claim(): Promise<Job | null> {
    await this.ensure();
    const ready = this.buffer.shift();
    if (ready) { ready.attempts++; touch(ready, 'claimed'); this.local.set(ready.id, ready); return ready; }
    return new Promise<Job | null>((resolve) => {
      const timer = setTimeout(() => { this.waiters = this.waiters.filter((w) => w !== waiter); resolve(null); }, 120);
      const waiter = (job: Job | null) => { clearTimeout(timer); if (job) { job.attempts++; touch(job, 'claimed'); this.local.set(job.id, job); } resolve(job); };
      this.waiters.push(waiter);
    });
  }
  async ack(id: string): Promise<void> {
    const m = this.msgs.get(id); try { await m?.ack?.(); } catch { /* ignore */ } this.msgs.delete(id);
    const j = this.local.get(id); if (j) touch(j, 'done');
  }
  async retry(id: string, error?: string): Promise<Job | null> {
    const j = this.local.get(id); if (!j) return null;
    if (j.attempts >= j.maxAttempts) { touch(j, 'dead', error); return null; }
    touch(j, 'pending', error);
    const c = await this.ensure(); c.publish(this.subject(), new TextEncoder().encode(JSON.stringify(j)));
    return j;
  }
  async deadLetter(id: string, error?: string): Promise<void> {
    const m = this.msgs.get(id); try { await m?.ack?.(); } catch { /* ignore */ } this.msgs.delete(id);
    const j = this.local.get(id); if (j) touch(j, 'dead', error);
  }
  async listJobs(limit = 100): Promise<Job[]> { return [...this.local.values()].slice(-limit).reverse(); }
  async close(): Promise<void> { try { await this.client?.close?.(); } catch { /* ignore */ } }
}

export interface CreateQueueOptions {
  sqlitePath?: string; redisUrl?: string; redisClient?: RedisClientLike;
  amqpUrl?: string; rabbitChannel?: RabbitChannelLike; rabbitConnection?: RabbitConnectionLike;
  natsUrl?: string; natsClient?: NatsClientLike;
}
export function createQueue(kind: QueueKind, opts: CreateQueueOptions = {}): JobQueueLike & QueueList {
  switch (kind) {
    case 'memory': return new MemoryQueue();
    case 'sqlite': return new SqliteQueue(opts.sqlitePath ?? ':memory:');
    case 'redis': return new RedisQueue({ client: opts.redisClient, url: opts.redisUrl });
    case 'rabbitmq': return new RabbitMqQueue({ channel: opts.rabbitChannel, connection: opts.rabbitConnection, url: opts.amqpUrl });
    case 'nats': return new NatsQueue({ client: opts.natsClient, url: opts.natsUrl });
    default: throw new QueueError(`unknown queue kind: ${String(kind)}`);
  }
}
