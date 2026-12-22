import * as cheerio from 'cheerio';
import { SelectorBrokenError, type DataRecord } from '@synapsecrawl/core';

export type GuessedDataType = 'price' | 'email' | 'url' | 'date' | 'integer' | 'decimal' | 'rating' | 'text';

export function guessDataType(text: string): GuessedDataType {
  const s = text.trim();
  if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s)) return 'email';
  if (/^https?:\/\/\S+$/i.test(s) || /^\S+\.\S{2,}(\/\S*)?$/.test(s) && s.includes('/') && !/\s/.test(s)) return 'url';
  if (/^\d{4}-\d{2}-\d{2}/.test(s) || /^\d{1,2}[./-]\d{1,2}[./-]\d{2,4}$/.test(s)) return 'date';
  if (/(TL|₺|\$|€|£|USD|EUR|GBP)/i.test(s) && /[0-9]/.test(s)) return 'price';
  if (/^-?\d{1,5}([.,]\d+)?$/.test(s) && Number(s.replace(',', '.')) <= 5 && /[.,]/.test(s)) return 'rating';
  if (/^-?\d[\d\s.,]*$/.test(s) && /[0-9]/.test(s) && !/[.,]\d+\s[.,]\d+/.test(s)) {
    return /[.,]/.test(s) ? 'decimal' : 'integer';
  }
  if (/[0-9]/.test(s) && /(TL|₺|\$|€|£)/.test(s)) return 'price';
  return 'text';
}

export function matchesDataType(text: string, type: GuessedDataType): boolean {
  const guessed = guessDataType(text);
  if (type === 'price') return guessed === 'price' || guessed === 'decimal' || guessed === 'integer' || /\d/.test(text);
  return guessed === type || (type === 'text' && text.trim().length > 0);
}

export interface ElementFingerprint {
  tag: string;
  id?: string;
  classes: string[];
  attrs: Record<string, string>;
  text: string;
  ancestorTags: string[];
  siblingIndex: number;
  dataType: GuessedDataType;
}

function normalizeText(s: string): string { return s.replace(/\s+/g, ' ').trim().slice(0, 200); }
function tokenSet(s: string): Set<string> { return new Set(s.toLowerCase().split(/[^a-z0-9çğıöşü]+/i).filter(Boolean)); }
function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 && b.size === 0) return 1;
  let inter = 0;
  for (const x of a) if (b.has(x)) inter++;
  const union = a.size + b.size - inter;
  return union === 0 ? 0 : inter / union;
}

function fingerprintOf($: cheerio.CheerioAPI, el: any): ElementFingerprint {
  const $el = $(el);
  const tag = ($el.prop('tagName') as string || '').toLowerCase();
  const attrs: Record<string, string> = {};
  const rawAttrs = (el.attribs ?? {}) as Record<string, string>;
  for (const [k, v] of Object.entries(rawAttrs)) {
    if (k === 'id' || k === 'class') continue;
    if (/^(data-|title|alt|href|content|value|name|type)/.test(k) && v) attrs[k] = v.slice(0, 120);
  }
  const ancestors: string[] = [];
  $el.parents().each((_i, p) => { ancestors.push(((p as any).tagName as string || '').toLowerCase()); });
  const text = normalizeText($el.text());
  return {
    tag, id: $el.attr('id') || undefined,
    classes: (($el.attr('class') ?? '').split(/\s+/).filter(Boolean)),
    attrs, text, ancestorTags: ancestors.filter(Boolean), siblingIndex: $el.index(),
    dataType: guessDataType(text),
  };
}

export function fingerprintFromHtml(html: string, selector: string): ElementFingerprint {
  const $ = cheerio.load(html);
  const el = $(selector).first();
  if (el.length === 0) throw new SelectorBrokenError(`no element matches selector: ${selector}`);
  return fingerprintOf($, el.get(0));
}

function siblingIndexOf($: cheerio.CheerioAPI, el: any): number { return $(el).index(); }

export function scoreElement(fp: ElementFingerprint, $: cheerio.CheerioAPI, el: any): number {
  const cand = fingerprintOf($, el);
  let score = 0;
  const textSim = cand.text === fp.text && fp.text ? 1 : jaccard(tokenSet(fp.text), tokenSet(cand.text));
  score += textSim * 0.42;
  if (cand.tag === fp.tag) score += 0.18;
  if (fp.id && cand.id === fp.id) score += 0.14;
  score += jaccard(new Set(fp.classes), new Set(cand.classes)) * 0.10;
  score += jaccard(new Set(fp.ancestorTags.slice(0, 5)), new Set(cand.ancestorTags.slice(0, 5))) * 0.06;
  if (cand.siblingIndex === fp.siblingIndex) score += 0.05;
  else if (Math.abs(cand.siblingIndex - fp.siblingIndex) <= 1) score += 0.025;
  if (cand.dataType === fp.dataType) score += 0.05;
  const attrKeys = Object.keys(fp.attrs);
  if (attrKeys.length) {
    const hit = attrKeys.filter((k) => cand.attrs[k] === fp.attrs[k]).length;
    score += (hit / attrKeys.length) * 0.05;
  }
  return Math.max(0, Math.min(1, Math.round(score * 1000) / 1000));
}

const SAFE_IDENT = /^[A-Za-z_][A-Za-z0-9_-]*$/;
export function generateSelector($: cheerio.CheerioAPI, el: any): string {
  const $el = $(el);
  const id = $el.attr('id');
  if (id && SAFE_IDENT.test(id) && $(`#${id}`).length === 1) return `#${id}`;
  const tag = ($el.prop('tagName') as string || '').toLowerCase();
  const classes = (($el.attr('class') ?? '').split(/\s+/).filter((c) => SAFE_IDENT.test(c)));
  if (classes.length) {
    const sel = `${tag}.${classes.join('.')}`;
    if ($(sel).length === 1) return sel;
  }
  const segments: string[] = [];
  let current: any = el;
  while (current && (current.tagName as string)?.toLowerCase() !== 'body') {
    const t = ((current.tagName as string) || '').toLowerCase();
    const idx = siblingIndexOf($, current);
    const sameTagSiblings = $(current).siblings(t).length;
    segments.unshift(sameTagSiblings > 0 || t === 'div' ? `${t}:nth-of-type(${idx + 1})` : t);
    current = $(current).parent().get(0);
    if (segments.length > 8) break;
  }
  return `body > ${segments.join(' > ')}`;
}

export interface HealProposal {
  selector: string;
  confidence: number;
  fingerprint: ElementFingerprint;
  originalFingerprint: ElementFingerprint;
  mode: 'shadow';
  text: string;
}

export class HealEngine {
  constructor(private opts: { threshold?: number; validate?: (text: string, fp: ElementFingerprint) => boolean } = {}) {}
  suggest(html: string, fp: ElementFingerprint): HealProposal {
    const $ = cheerio.load(html);
    const threshold = this.opts.threshold ?? 0.55;
    let best: { el: any; score: number } | null = null;
    const all = $('body *');
    const limit = Math.min(all.length, 8000);
    for (let i = 0; i < limit; i++) {
      const el = all.get(i);
      const score = scoreElement(fp, $, el);
      if (!best || score > best.score) best = { el, score };
    }
    if (!best) throw new SelectorBrokenError('no candidate elements found');
    if (best.score < threshold) throw new SelectorBrokenError(`no candidate above threshold ${threshold} (best=${best.score})`);
    const fingerprint = fingerprintOf($, best.el);
    const validate = this.opts.validate ?? ((text: string, f: ElementFingerprint) => matchesDataType(text, f.dataType) || jaccard(tokenSet(text), tokenSet(f.text)) > 0.4);
    if (!validate(fingerprint.text, fp)) throw new SelectorBrokenError(`best candidate failed validation (score=${best.score}, text="${fingerprint.text.slice(0, 60)}")`);
    return {
      selector: generateSelector($, best.el), confidence: best.score,
      fingerprint, originalFingerprint: fp, mode: 'shadow', text: fingerprint.text,
    };
  }
}

export interface SelectorHistoryEntry {
  version: number;
  selector: string;
  fingerprint: ElementFingerprint;
  createdAt: string;
  note?: string;
}

export class SelectorHistory {
  private entries: SelectorHistoryEntry[] = [];
  private activeVersion = 0;
  constructor(entries: SelectorHistoryEntry[] = []) {
    this.entries = [...entries].sort((a, b) => a.version - b.version);
    this.activeVersion = this.entries.length ? this.entries[this.entries.length - 1].version : 0;
  }
  add(selector: string, fingerprint: ElementFingerprint, note?: string): SelectorHistoryEntry {
    const version = this.entries.length ? Math.max(...this.entries.map((e) => e.version)) + 1 : 1;
    const entry: SelectorHistoryEntry = { version, selector, fingerprint, createdAt: new Date().toISOString(), ...(note ? { note } : {}) };
    this.entries.push(entry); this.activeVersion = version; return entry;
  }
  current(): SelectorHistoryEntry | null {
    return this.entries.find((e) => e.version === this.activeVersion) ?? this.entries[this.entries.length - 1] ?? null;
  }
  rollback(version: number): SelectorHistoryEntry {
    const entry = this.entries.find((e) => e.version === version);
    if (!entry) throw new SelectorBrokenError(`selector version not found: ${version}`);
    this.activeVersion = version; return entry;
  }
  list(): SelectorHistoryEntry[] { return [...this.entries]; }
  toJSON(): { entries: SelectorHistoryEntry[]; activeVersion: number } { return { entries: this.entries, activeVersion: this.activeVersion }; }
  static fromJSON(data: { entries: SelectorHistoryEntry[]; activeVersion: number }): SelectorHistory {
    const h = new SelectorHistory(data.entries); h.activeVersion = data.activeVersion; return h;
  }
  applyProposal(proposal: HealProposal, note?: string): SelectorHistoryEntry {
    return this.add(proposal.selector, proposal.originalFingerprint, note ?? `healed in shadow mode (confidence=${proposal.confidence})`);
  }
}

export function fingerprintToRecord(fp: ElementFingerprint): DataRecord {
  return { tag: fp.tag, id: fp.id, classes: fp.classes, attrs: fp.attrs, text: fp.text, ancestorTags: fp.ancestorTags, siblingIndex: fp.siblingIndex, dataType: fp.dataType };
}

export interface SelectorFieldLike { selector: string; attr?: string; many?: boolean; transform?: string }
export interface HealSelectorsResult {
  fields: Record<string, SelectorFieldLike>;
  proposals: Array<{ field: string; proposal: HealProposal }>;
  skipped: string[];
}
export function healSelectors(
  html: string,
  fields: Record<string, SelectorFieldLike>,
  fingerprints: Record<string, ElementFingerprint>,
  engine: HealEngine = new HealEngine(),
): HealSelectorsResult {
  const $ = cheerio.load(html);
  const out: Record<string, SelectorFieldLike> = { ...fields };
  const proposals: Array<{ field: string; proposal: HealProposal }> = [];
  const skipped: string[] = [];
  for (const [field, cfg] of Object.entries(fields)) {
    if ($(cfg.selector).length > 0) continue;
    const fp = fingerprints[field];
    if (!fp) { skipped.push(field); continue; }
    try {
      const proposal = engine.suggest(html, fp);
      proposals.push({ field, proposal });
      out[field] = { ...cfg, selector: proposal.selector };
    } catch { skipped.push(field); }
  }
  return { fields: out, proposals, skipped };
}
