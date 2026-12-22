import { PolicyDeniedError, type PolicyDecision, type PolicyEngine } from '@synapsecrawl/core';

export interface RobotsRule { pattern: string; allow: boolean; }
export interface RobotsGroup { agents: string[]; rules: RobotsRule[]; crawlDelayMs?: number; }
export interface ParsedRobots { groups: RobotsGroup[]; sitemaps: string[]; }

export function parseRobots(text: string): ParsedRobots {
  const groups: RobotsGroup[] = [];
  const sitemaps: string[] = [];
  let current: RobotsGroup | null = null;
  let seenRules = false;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, '').trim();
    if (!line) continue;
    const idx = line.indexOf(':');
    if (idx < 0) continue;
    const field = line.slice(0, idx).trim().toLowerCase();
    const value = line.slice(idx + 1).trim();
    if (field === 'sitemap') { if (value) sitemaps.push(value); continue; }
    if (field === 'user-agent') {
      if (!current || seenRules) { current = { agents: [], rules: [] }; groups.push(current); seenRules = false; }
      current.agents.push(value.toLowerCase());
    } else if (current && field === 'allow') {
      current.rules.push({ pattern: value, allow: true }); seenRules = true;
    } else if (current && field === 'disallow') {
      current.rules.push({ pattern: value, allow: false }); seenRules = true;
    } else if (current && field === 'crawl-delay') {
      const secs = Number(value);
      if (Number.isFinite(secs) && secs >= 0) current.crawlDelayMs = Math.round(secs * 1000);
      seenRules = true;
    }
  }
  return { groups, sitemaps };
}

function patternToRegExp(pattern: string): RegExp {
  const anchored = pattern.endsWith('$');
  const body = anchored ? pattern.slice(0, -1) : pattern;
  const esc = body.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  return new RegExp(`^${esc}${anchored ? '$' : ''}`);
}

export function selectRobotsGroup(parsed: ParsedRobots, userAgent: string): RobotsGroup | null {
  const token = (userAgent.split('/')[0] || '*').toLowerCase();
  const exact = parsed.groups.find((g) => g.agents.includes(token));
  if (exact) return exact;
  return parsed.groups.find((g) => g.agents.includes('*')) ?? null;
}

export function isRobotsAllowed(parsed: ParsedRobots, url: string, userAgent = '*'): boolean {
  const group = selectRobotsGroup(parsed, userAgent);
  if (!group) return true;
  const u = new URL(url);
  const path = u.pathname + u.search;
  let bestLen = -1;
  let allowed = true;
  for (const rule of group.rules) {
    if (!rule.pattern) continue;
    if (patternToRegExp(rule.pattern).test(path) && rule.pattern.length > bestLen) {
      bestLen = rule.pattern.length;
      allowed = rule.allow;
    }
  }
  return allowed;
}

export function parseRetryAfter(value: string | null, now = Date.now()): number | null {
  if (!value) return null;
  const secs = Number(value);
  if (Number.isFinite(secs) && secs >= 0) return Math.round(secs * 1000);
  const when = Date.parse(value);
  return Number.isFinite(when) ? Math.max(0, when - now) : null;
}

export class DomainRateLimiter {
  private lastByDomain = new Map<string, number>();
  constructor(private defaultIntervalMs = 0) {}
  async acquire(domain: string, intervalMs?: number): Promise<number> {
    const interval = intervalMs ?? this.defaultIntervalMs;
    if (interval <= 0) return 0;
    const now = Date.now();
    const last = this.lastByDomain.get(domain) ?? 0;
    const scheduled = Math.max(now, last + interval);
    this.lastByDomain.set(domain, scheduled);
    const delay = scheduled - now;
    if (delay > 0) await new Promise((r) => setTimeout(r, delay));
    return delay;
  }
  reset(): void { this.lastByDomain.clear(); }
}

export interface PolicyEngineOptions {
  userAgent?: string;
  respectRobots?: boolean;
  optOutDomains?: string[];
  domainMinIntervalMs?: Record<string, number>;
  minIntervalMs?: number;
  robotsFetcher?: (origin: string) => Promise<string | null>;
  fetchFn?: typeof fetch;
  timeoutMs?: number;
}

export const DEFAULT_USER_AGENT = 'SynapseCrawl/1.0 (+https://github.com/mucotr1923/synapse-crawl)';

export class RobotsPolicyEngine implements PolicyEngine {
  readonly userAgent: string;
  private respectRobots: boolean;
  private optOut: string[];
  private domainMinIntervalMs: Record<string, number>;
  private minIntervalMs: number;
  private robotsFetcher?: (origin: string) => Promise<string | null>;
  private fetchFn: typeof fetch;
  private timeoutMs: number;
  readonly limiter = new DomainRateLimiter();
  private robotsCache = new Map<string, Promise<ParsedRobots | null>>();

  constructor(options: PolicyEngineOptions = {}) {
    this.userAgent = options.userAgent ?? DEFAULT_USER_AGENT;
    this.respectRobots = options.respectRobots ?? true;
    this.optOut = (options.optOutDomains ?? []).map((d) => d.toLowerCase().replace(/^www\./, ''));
    this.domainMinIntervalMs = options.domainMinIntervalMs ?? {};
    this.minIntervalMs = options.minIntervalMs ?? 0;
    this.robotsFetcher = options.robotsFetcher;
    this.fetchFn = options.fetchFn ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 5000;
  }

  private isOptedOut(domain: string): boolean {
    return this.optOut.some((d) => domain === d || domain.endsWith(`.${d}`));
  }

  private async getRobots(origin: string): Promise<ParsedRobots | null> {
    let pending = this.robotsCache.get(origin);
    if (!pending) {
      pending = (async () => {
        try {
          let text: string | null = null;
          if (this.robotsFetcher) text = await this.robotsFetcher(origin);
          else {
            const ctrl = new AbortController();
            const timer = setTimeout(() => ctrl.abort(), this.timeoutMs);
            try {
              const res = await this.fetchFn(`${origin}/robots.txt`, { headers: { 'user-agent': this.userAgent }, signal: ctrl.signal });
              text = res.ok ? await res.text() : null;
            } finally { clearTimeout(timer); }
          }
          return text ? parseRobots(text) : null;
        } catch { return null; }
      })();
      this.robotsCache.set(origin, pending);
    }
    return pending;
  }

  async check(url: string): Promise<PolicyDecision> {
    let u: URL;
    try { u = new URL(url); } catch { return { allowed: false, reason: `invalid URL: ${url}` }; }
    if (!['http:', 'https:'].includes(u.protocol)) return { allowed: false, reason: `unsupported protocol: ${u.protocol}` };
    const domain = u.hostname.toLowerCase();
    if (this.isOptedOut(domain)) return { allowed: false, reason: `domain opted out: ${domain}` };
    const rateLimitMs = this.domainMinIntervalMs[domain] ?? this.domainMinIntervalMs['*'] ?? this.minIntervalMs;
    if (this.respectRobots) {
      const parsed = await this.getRobots(u.origin);
      if (parsed) {
        if (!isRobotsAllowed(parsed, url, this.userAgent)) {
          return { allowed: false, reason: `robots.txt disallows ${u.pathname} for ${this.userAgent}`, rateLimitMs };
        }
        const group = selectRobotsGroup(parsed, this.userAgent);
        if (group?.crawlDelayMs) return { allowed: true, rateLimitMs: Math.max(rateLimitMs, group.crawlDelayMs), crawlDelayMs: group.crawlDelayMs };
      }
    }
    return { allowed: true, rateLimitMs };
  }

  async waitForTurn(url: string, decision?: PolicyDecision): Promise<number> {
    const domain = new URL(url).hostname.toLowerCase();
    return this.limiter.acquire(domain, decision?.rateLimitMs ?? this.minIntervalMs);
  }

  async assertAllowed(url: string): Promise<PolicyDecision> {
    const decision = await this.check(url);
    if (!decision.allowed) throw new PolicyDeniedError(decision.reason ?? `policy denied: ${url}`);
    return decision;
  }
}

export { PolicyDeniedError };
