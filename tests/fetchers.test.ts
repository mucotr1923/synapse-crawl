import { describe, expect, it } from 'vitest';
import { BlockedError, type Fetcher } from '@synapsecrawl/core';
import { EscalatingFetcher, HttpFetcher, looksBlocked } from '@synapsecrawl/fetchers';
import { fixture, snapshot } from './helpers.js';

function fakeFetch(html: string, status = 200, url = 'https://example.com/product/x'): typeof fetch {
  return (async () => new Response(html, { status, headers: { 'content-type': 'text/html' } })) as any;
}

describe('fetchers', () => {
  it('looksBlocked detects challenge markers', () => {
    expect(looksBlocked(fixture('blocked.html'))).toBe(true);
    expect(looksBlocked(fixture('product.html'))).toBe(false);
  });
  it('HttpFetcher returns a snapshot for a normal page', async () => {
    const f = new HttpFetcher({ fetchFn: fakeFetch(fixture('product.html')) });
    const snap = await f.fetch({ url: 'https://example.com/product/x' });
    expect(snap.status).toBe(200);
    expect(snap.html).toContain('Widget Pro');
    expect(snap.transport).toBe('http');
  });
  it('HttpFetcher throws BlockedError with snapshot on challenge pages and 403/429', async () => {
    const blocked = new HttpFetcher({ fetchFn: fakeFetch(fixture('blocked.html')) });
    await expect(blocked.fetch({ url: 'https://example.com/x' })).rejects.toBeInstanceOf(BlockedError);
    const f403 = new HttpFetcher({ fetchFn: fakeFetch('forbidden', 403) });
    const err: any = await f403.fetch({ url: 'https://example.com/x' }).catch((e) => e);
    expect(err).toBeInstanceOf(BlockedError);
    expect(err.snapshot?.status).toBe(403);
  });
  it('EscalatingFetcher falls through to the next fetcher and prefers BlockedError', async () => {
    const failing: Fetcher = { name: 'fail', async fetch() { throw new Error('network down'); } };
    const good: Fetcher = { name: 'good', async fetch() { return snapshot(fixture('product.html')); } };
    const esc = new EscalatingFetcher([failing, good]);
    expect((await esc.fetch({ url: 'https://example.com/x' })).html).toContain('Widget Pro');
    const blockedFetcher: Fetcher = { name: 'blocked', async fetch() { throw new BlockedError('blocked', snapshot('x')); } };
    const esc2 = new EscalatingFetcher([failing, blockedFetcher]);
    await expect(esc2.fetch({ url: 'https://example.com/x' })).rejects.toBeInstanceOf(BlockedError);
    expect(() => new EscalatingFetcher([])).toThrow();
  });
});
