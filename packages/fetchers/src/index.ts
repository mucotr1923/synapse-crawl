import { BlockedError, cleanText, type Fetcher, type FingerprintOptions, type PageRequest, type PageSnapshot } from '@synapsecrawl/core';

const BLOCK_MARKERS = [
  'challenges.cloudflare.com', 'cdn-cgi/challenge-platform', 'cf-challenge',
  'verify you are human', 'are you a robot', 'attention required',
  'checking your browser before', 'please enable javascript and cookies',
  'unusual traffic from your computer network', 'captcha', 'g-recaptcha', 'hcaptcha',
];
export function looksBlocked(html: string): boolean {
  const lower = html.slice(0, 20000).toLowerCase();
  return BLOCK_MARKERS.some((m) => lower.includes(m));
}
function blockedError(message: string, snapshot: PageSnapshot): BlockedError { return new BlockedError(message, snapshot); }

export interface BrowserProfile { userDataDir?: string; userAgent?: string; proxyUrl?: string; }
export interface BrowserProfileProvider { getProfile(url: string): Promise<BrowserProfile | undefined> | BrowserProfile | undefined; }
export interface ProxyProvider { getProxy(url: string): Promise<string | undefined> | string | undefined; }
export interface FingerprintProvider { getFingerprint(url: string): Promise<FingerprintOptions | undefined> | FingerprintOptions | undefined; }
export class StaticProfileProvider implements BrowserProfileProvider {
  constructor(private profile?: BrowserProfile) {}
  getProfile(): BrowserProfile | undefined { return this.profile; }
}
export class EnvProxyProvider implements ProxyProvider {
  constructor(private envVar = 'HTTPS_PROXY') {}
  getProxy(): string | undefined { return process.env[this.envVar] || process.env.https_proxy || undefined; }
}
export class StaticFingerprintProvider implements FingerprintProvider {
  constructor(private fp?: FingerprintOptions) {}
  getFingerprint(): FingerprintOptions | undefined { return this.fp; }
}

export class HttpFetcher implements Fetcher {
  readonly name = 'http';
  constructor(private opts: { userAgent?: string; timeoutMs?: number; fetchFn?: typeof fetch } = {}) {}
  async fetch(req: PageRequest): Promise<PageSnapshot> {
    const started = Date.now();
    const timeoutMs = req.timeoutMs ?? this.opts.timeoutMs ?? 15000;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    const fetchFn = this.opts.fetchFn ?? fetch;
    try {
      const res = await fetchFn(req.url, {
        headers: { 'user-agent': req.userAgent ?? this.opts.userAgent ?? 'SynapseCrawl/1.0', accept: 'text/html,application/xhtml+xml,*/*;q=0.8', ...(req.headers ?? {}) },
        signal: ctrl.signal, redirect: 'follow',
      });
      const html = await res.text();
      const headers: Record<string, string> = {};
      res.headers.forEach((v, k) => { headers[k] = v; });
      const snapshot: PageSnapshot = {
        requestedUrl: req.url, finalUrl: res.url || req.url, status: res.status, statusText: res.statusText,
        contentType: headers['content-type'] ?? '', html, text: cleanText(html),
        fetchedAt: new Date().toISOString(), transport: 'http', durationMs: Date.now() - started, headers,
      };
      if (looksBlocked(html)) throw blockedError(`blocked/challenge page detected at ${req.url}`, snapshot);
      if (res.status === 403 || res.status === 429) throw blockedError(`HTTP ${res.status} at ${req.url}`, snapshot);
      return snapshot;
    } finally { clearTimeout(timer); }
  }
}

async function loadPlaywrightCore(): Promise<any> {
  try { return await import('playwright-core'); }
  catch (e) { throw new Error('playwright-core is not installed; run `pnpm install` or set a CDP endpoint', { cause: e }); }
}

export interface PlaywrightFetcherOptions {
  headless?: boolean; executablePath?: string;
  profileProvider?: BrowserProfileProvider; proxyProvider?: ProxyProvider; fingerprintProvider?: FingerprintProvider;
  timeoutMs?: number;
}
export class PlaywrightFetcher implements Fetcher {
  readonly name = 'playwright';
  constructor(private opts: PlaywrightFetcherOptions = {}) {}
  async fetch(req: PageRequest): Promise<PageSnapshot> {
    const started = Date.now();
    const pw = await loadPlaywrightCore();
    const profile = await this.opts.profileProvider?.getProfile(req.url);
    const fp: FingerprintOptions = { ...(await this.opts.fingerprintProvider?.getFingerprint(req.url)), ...(req.fingerprint ?? {}) };
    const proxyUrl = req.proxyUrl ?? profile?.proxyUrl ?? (await this.opts.proxyProvider?.getProxy(req.url));
    const executablePath = this.opts.executablePath ?? process.env.SYNAPSECRAWL_CHROMIUM_PATH;
    const contextOptions: any = {
      userAgent: fp.userAgent ?? profile?.userAgent ?? req.userAgent,
      locale: fp.locale, timezoneId: fp.timezoneId, viewport: fp.viewport, colorScheme: fp.colorScheme,
      proxy: proxyUrl ? { server: proxyUrl } : undefined,
    };
    let browser: any; let context: any;
    try {
      if (profile?.userDataDir) {
        context = await pw.chromium.launchPersistentContext(profile.userDataDir, { headless: this.opts.headless ?? true, executablePath, ...contextOptions });
        browser = context.browser();
      } else {
        browser = await pw.chromium.launch({ headless: this.opts.headless ?? true, executablePath });
        context = await browser.newContext(contextOptions);
      }
      const page = await context.newPage();
      const response = await page.goto(req.url, { waitUntil: 'load', timeout: req.timeoutMs ?? this.opts.timeoutMs ?? 30000 });
      try { await page.waitForLoadState('networkidle', { timeout: 5000 }); } catch { /* keep loaded HTML */ }
      const html: string = await page.content();
      const snapshot: PageSnapshot = {
        requestedUrl: req.url, finalUrl: page.url(), status: response?.status() ?? 200, statusText: '',
        contentType: '', html, text: cleanText(html), fetchedAt: new Date().toISOString(),
        transport: 'playwright', durationMs: Date.now() - started,
      };
      if (looksBlocked(html)) throw blockedError(`blocked/challenge page detected at ${req.url}`, snapshot);
      return snapshot;
    } finally {
      try { await context?.close(); } catch { /* ignore */ }
      try { await browser?.close(); } catch { /* ignore */ }
    }
  }
}

export class CdpFetcher implements Fetcher {
  readonly name = 'cdp';
  constructor(private opts: { endpoint: string; fingerprintProvider?: FingerprintProvider; timeoutMs?: number }) {}
  async fetch(req: PageRequest): Promise<PageSnapshot> {
    const started = Date.now();
    const pw = await loadPlaywrightCore();
    const fp: FingerprintOptions = { ...(await this.opts.fingerprintProvider?.getFingerprint(req.url)), ...(req.fingerprint ?? {}) };
    const browser = await pw.chromium.connectOverCDP(this.opts.endpoint);
    try {
      const context = browser.contexts()[0] ?? await browser.newContext({
        userAgent: fp.userAgent ?? req.userAgent, locale: fp.locale, timezoneId: fp.timezoneId,
        viewport: fp.viewport, colorScheme: fp.colorScheme,
      });
      const page = await context.newPage();
      const response = await page.goto(req.url, { waitUntil: 'load', timeout: req.timeoutMs ?? this.opts.timeoutMs ?? 30000 });
      try { await page.waitForLoadState('networkidle', { timeout: 5000 }); } catch { /* ignore */ }
      const html: string = await page.content();
      const snapshot: PageSnapshot = {
        requestedUrl: req.url, finalUrl: page.url(), status: response?.status() ?? 200, statusText: '',
        contentType: '', html, text: cleanText(html), fetchedAt: new Date().toISOString(),
        transport: 'cdp', durationMs: Date.now() - started,
      };
      if (looksBlocked(html)) throw blockedError(`blocked/challenge page detected at ${req.url}`, snapshot);
      return snapshot;
    } finally { try { await browser.close(); } catch { /* ignore */ } }
  }
}

export class EscalatingFetcher implements Fetcher {
  readonly name = 'escalating';
  constructor(private fetchers: Fetcher[]) { if (fetchers.length === 0) throw new Error('EscalatingFetcher needs at least one fetcher'); }
  async fetch(req: PageRequest): Promise<PageSnapshot> {
    let lastError: unknown; let blocked: BlockedError | undefined;
    for (const f of this.fetchers) {
      try { return await f.fetch(req); }
      catch (e) { lastError = e; if (e instanceof BlockedError) blocked = e; }
    }
    if (blocked) throw blocked;
    throw lastError;
  }
}
