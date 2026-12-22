import { describe, expect, it } from 'vitest';
import { MemoryQueue, NatsQueue, RabbitMqQueue, RedisQueue, SqliteQueue, createQueue } from '@synapsecrawl/queue';

async function lifecycle(q: any, label: string) {
  const job = await q.enqueue({ type: 'extract', url: `https://example.com/${label}`, maxAttempts: 2 });
  expect(job.status).toBe('pending');
  const claimed = await q.claim();
  expect(claimed?.id).toBe(job.id);
  expect(claimed?.attempts).toBe(1);
  expect(claimed?.status).toBe('claimed');
  const retried = await q.retry(job.id, 'boom');
  expect(retried?.status).toBe('pending');
  const claimed2 = await q.claim();
  expect(claimed2?.id).toBe(job.id);
  expect(claimed2?.attempts).toBe(2);
  const dead = await q.retry(job.id, 'boom again');
  expect(dead).toBeNull();
  const jobs = await q.listJobs();
  expect(jobs.find((j: any) => j.id === job.id)?.status).toBe('dead');
  expect(await q.claim()).toBeNull();
}

describe('job queues', () => {
  it('memory queue lifecycle + dead-letter after max attempts', async () => {
    await lifecycle(new MemoryQueue(), 'memory');
  });
  it('sqlite queue persists lifecycle across claim/retry', async () => {
    const q = new SqliteQueue(':memory:');
    await lifecycle(q, 'sqlite');
    q.close();
  });
  it('sqlite queue ack marks done', async () => {
    const q = new SqliteQueue(':memory:');
    const job = await q.enqueue({ type: 'extract', url: 'https://example.com/a' });
    await q.claim(); await q.ack(job.id);
    expect((await q.listJobs())[0].status).toBe('done');
    q.close();
  });
  it('redis queue works over an injected client (fake transport)', async () => {
    const lists = new Map<string, string[]>(); const hashes = new Map<string, Map<string, string>>();
    const fakeClient: any = {
      async rPush(k: string, v: string) { const a = lists.get(k) ?? []; a.push(v); lists.set(k, a); return a.length; },
      async lPop(k: string) { return lists.get(k)?.shift() ?? null; },
      async hSet(k: string, obj: Record<string, string>) { const h = hashes.get(k) ?? new Map(); for (const [f, v] of Object.entries(obj)) h.set(f, v); hashes.set(k, h); return 1; },
      async hGet(k: string, f: string) { return hashes.get(k)?.get(f) ?? null; },
      async quit() {},
    };
    await lifecycle(new RedisQueue({ client: fakeClient }), 'redis');
  });
  it('rabbitmq queue works over an injected channel (fake transport)', async () => {
    const backlog: any[] = []; const acked: any[] = []; const nacked: any[] = [];
    let tag = 0;
    const fakeChannel: any = {
      async assertQueue() { return {}; },
      sendToQueue(_q: string, content: Buffer) { backlog.push({ content, fields: { deliveryTag: ++tag } }); },
      async get() { return backlog.shift() ?? null; },
      ack(m: any) { acked.push(m.fields.deliveryTag); },
      nack(m: any, requeue: boolean) { nacked.push([m.fields.deliveryTag, requeue]); if (requeue) backlog.unshift(m); },
    };
    await lifecycle(new RabbitMqQueue({ channel: fakeChannel }), 'rabbit');
    expect(acked.length).toBeGreaterThan(0);
  });
  it('nats queue works over an injected client (fake transport)', async () => {
    let handler: any;
    const fakeClient: any = {
      publish(_s: string, data: Uint8Array) { handler?.(null, { data, ack() {} }); },
      subscribe(_s: string, _o: any, cb: any) { handler = cb; },
      async close() {},
    };
    await lifecycle(new NatsQueue({ client: fakeClient }), 'nats');
  });
  it('createQueue factory returns working adapters', async () => {
    const q = createQueue('memory');
    const job = await q.enqueue({ type: 'extract', url: 'https://example.com/factory' });
    expect(job.id).toBeTruthy();
    expect(() => createQueue('bogus' as any)).toThrow();
  });
});
