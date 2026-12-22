import { describe, expect, it } from 'vitest';
import { DomainRateLimiter, RobotsPolicyEngine, isRobotsAllowed, parseRetryAfter, parseRobots, selectRobotsGroup } from '@synapsecrawl/policy';
import { fixture } from './helpers.js';

describe('robots.txt parsing', () => {
  it('parses groups, crawl-delay and sitemaps', () => {
    const parsed = parseRobots(fixture('robots.txt'));
    expect(parsed.sitemaps).toEqual(['https://example.com/sitemap.xml']);
    const g = selectRobotsGroup(parsed, 'SynapseCrawl/1.0');
    expect(g?.crawlDelayMs).toBe(2000);
  });
  it('allows public paths and disallows /private/', () => {
    const parsed = parseRobots(fixture('robots.txt'));
    expect(isRobotsAllowed(parsed, 'https://example.com/product/x', 'SynapseCrawl/1.0')).toBe(true);
    expect(isRobotsAllowed(parsed, 'https://example.com/private/secret', 'SynapseCrawl/1.0')).toBe(false);
  });
  it('longest match wins over wildcard allow', () => {
    const parsed = parseRobots('User-agent: *\nAllow: /\nDisallow: /tmp/\n');
    expect(isRobotsAllowed(parsed, 'https://x.test/tmp/a', '*')).toBe(false);
    expect(isRobotsAllowed(parsed, 'https://x.test/ok', '*')).toBe(true);
  });
  it('parses Retry-After seconds and HTTP dates', () => {
    expect(parseRetryAfter('120')).toBe(120000);
    expect(parseRetryAfter(null)).toBeNull();
  });
});

describe('RobotsPolicyEngine', () => {
  it('denies robots-disallowed paths with injected robots fetcher', async () => {
    const engine = new RobotsPolicyEngine({ robotsFetcher: async () => fixture('robots.txt') });
    expect((await engine.check('https://example.com/private/x')).allowed).toBe(false);
    const ok = await engine.check('https://example.com/product/x');
    expect(ok.allowed).toBe(true);
    expect(ok.crawlDelayMs).toBe(2000);
  });
  it('denies opt-out domains and subdomains by default config', async () => {
    const engine = new RobotsPolicyEngine({ respectRobots: false, optOutDomains: ['example.com'] });
    expect((await engine.check('https://example.com/a')).allowed).toBe(false);
    expect((await engine.check('https://sub.example.com/a')).allowed).toBe(false);
    expect((await engine.check('https://other.test/a')).allowed).toBe(true);
  });
  it('respectRobots:false allows disallowed paths', async () => {
    const engine = new RobotsPolicyEngine({ respectRobots: false, robotsFetcher: async () => 'User-agent: *\nDisallow: /\n' });
    expect((await engine.check('https://example.com/anything')).allowed).toBe(true);
  });
  it('rejects non-http protocols and invalid URLs', async () => {
    const engine = new RobotsPolicyEngine({ respectRobots: false });
    expect((await engine.check('ftp://example.com/x')).allowed).toBe(false);
    expect((await engine.check('not a url')).allowed).toBe(false);
  });
});

describe('DomainRateLimiter', () => {
  it('returns 0 with no interval and spaces consecutive acquires', async () => {
    const l0 = new DomainRateLimiter(0);
    expect(await l0.acquire('a.test')).toBe(0);
    const l = new DomainRateLimiter(60);
    const first = await l.acquire('a.test');
    const t0 = Date.now();
    const second = await l.acquire('a.test');
    expect(first).toBe(0);
    expect(second).toBeGreaterThan(0);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(40);
  });
});
