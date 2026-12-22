import * as cheerio from 'cheerio';
import { VERSION, validateAgainstSchema, type DataRecord, type ExtractedRecord, type FieldProvenance, type JsonSchema, type PageSnapshot, type Provenance } from '@synapsecrawl/core';
import { JsonLdExtractor, TableExtractor, extractDeterministic, makeRecord, mergeRecords, transformValue, type SelectorFields } from '@synapsecrawl/extract';
import type { SemanticExtractorLike } from './pipeline-types.js';

export interface SkillMatch {
  domains?: string[];
  urlIncludes?: string[];
  urlPattern?: string;
}
export interface SkillManifest {
  id: string;
  version: string;
  name: string;
  description: string;
  match: SkillMatch;
  schemaName: string;
}
export interface SkillContext {
  snapshot: PageSnapshot;
  schema?: JsonSchema;
}
export type SkillHandler = (ctx: SkillContext) => Promise<ExtractedRecord[]> | ExtractedRecord[];
export interface Skill {
  manifest: SkillManifest;
  handler: SkillHandler;
}
export function defineSkill(skill: Skill): Skill { return skill; }

export function skillMatches(manifest: SkillManifest, url: string): boolean {
  let u: URL;
  try { u = new URL(url); } catch { return false; }
  const m = manifest.match;
  if (m.domains && m.domains.length) {
    const host = u.hostname.toLowerCase();
    if (!m.domains.some((d) => host === d.toLowerCase() || host.endsWith(`.${d.toLowerCase()}`))) return false;
  }
  if (m.urlIncludes && m.urlIncludes.length) {
    if (!m.urlIncludes.some((s) => url.toLowerCase().includes(s.toLowerCase()))) return false;
  }
  if (m.urlPattern) {
    try { if (!new RegExp(m.urlPattern, 'i').test(url)) return false; } catch { return false; }
  }
  return true;
}

export class SkillRegistry {
  private skills = new Map<string, Skill>();
  register(skill: Skill): this {
    if (this.skills.has(skill.manifest.id)) throw new Error(`duplicate skill id: ${skill.manifest.id}`);
    this.skills.set(skill.manifest.id, skill); return this;
  }
  get(id: string): Skill | undefined { return this.skills.get(id); }
  list(): SkillManifest[] { return [...this.skills.values()].map((s) => s.manifest); }
  match(url: string): Skill | undefined {
    for (const skill of this.skills.values()) if (skillMatches(skill.manifest, url)) return skill;
    return undefined;
  }
  async run(snapshot: PageSnapshot, skillOrId?: string | Skill, schema?: JsonSchema): Promise<ExtractedRecord[] | null> {
    const skill = typeof skillOrId === 'string' ? this.get(skillOrId) : skillOrId ?? this.match(snapshot.finalUrl);
    if (!skill) return null;
    const records = await skill.handler({ snapshot, schema });
    return records.map((r) => ({ ...r, skillId: skill.manifest.id }));
  }
}

function skillProv(selector: string, evidence: string, confidence = 0.8): Provenance {
  return { source: 'skill', extractor: 'skill', selector, evidence: evidence.slice(0, 160), confidence, version: VERSION };
}

function firstText($: cheerio.CheerioAPI, selectors: string[], attr?: string): { value: string; selector: string } | null {
  for (const sel of selectors) {
    const el = $(sel).first();
    if (el.length === 0) continue;
    const v = attr ? (el.attr(attr) ?? el.text()) : el.text();
    if (v && v.trim()) return { value: v.trim(), selector: sel };
  }
  return null;
}

export const productSkill: Skill = defineSkill({
  manifest: {
    id: 'product', version: VERSION, name: 'Product', schemaName: 'Product',
    description: 'Product pages: JSON-LD Product first, then common price/title/image selectors.',
    match: { urlPattern: 'product|urun|ürün|/item|/p/|shop|store' },
  },
  async handler({ snapshot }) {
    const jsonLd = new JsonLdExtractor().extract(snapshot).filter((r) => /product/i.test(r.schema));
    if (jsonLd.length) {
      return jsonLd.map((r) => {
        const data: DataRecord = { ...r.data };
        const provenance: FieldProvenance = { ...r.provenance };
        const offers = data['offers'] as DataRecord | undefined;
        if (offers && typeof offers === 'object' && data['price'] === undefined && offers['price'] !== undefined) {
          data['price'] = offers['price'];
          provenance['price'] = skillProv('json-ld:offers.price', JSON.stringify(offers['price']), 0.9);
        }
        if (offers && typeof offers === 'object' && data['priceCurrency'] === undefined && offers['priceCurrency'] !== undefined) {
          data['priceCurrency'] = offers['priceCurrency'];
          provenance['priceCurrency'] = skillProv('json-ld:offers.priceCurrency', JSON.stringify(offers['priceCurrency']), 0.9);
        }
        return { ...r, data, provenance };
      });
    }
    const $ = cheerio.load(snapshot.html);
    const data: DataRecord = { '@type': 'Product' };
    const provenance: FieldProvenance = {};
    const name = firstText($, ['[itemprop="name"]', 'meta[property="og:title"]', 'h1', '.product-title', '.title']);
    if (name) { data['name'] = name.selector.startsWith('meta') && name.value ? ($(name.selector).attr('content') ?? name.value) : name.value; provenance['name'] = skillProv(name.selector, String(data['name'])); }
    const price = firstText($, ['[itemprop="price"]', '[data-price]', '.price', '.product-price', '.price-value'], 'content');
    if (price) { data['price'] = transformValue(price.value, 'price', snapshot.finalUrl); provenance['price'] = skillProv(price.selector, price.value); }
    const currency = firstText($, ['[itemprop="priceCurrency"]', 'meta[property="product:price:currency"]', '[data-currency]'], 'content');
    if (currency) { data['priceCurrency'] = currency.value; provenance['priceCurrency'] = skillProv(currency.selector, currency.value); }
    const rating = firstText($, ['[itemprop="ratingValue"]', '[data-rating]', '.rating']);
    if (rating) { data['ratingValue'] = transformValue(rating.value, 'number', snapshot.finalUrl); provenance['ratingValue'] = skillProv(rating.selector, rating.value); }
    const image = firstText($, ['meta[property="og:image"]', '[itemprop="image"]', '.product-image img', 'img'], name?.selector.startsWith('meta') ? 'content' : 'src');
    const imgResolved = firstText($, ['meta[property="og:image"]'], 'content') ?? firstText($, ['[itemprop="image"]', '.product-image img'], 'src') ?? firstText($, ['img'], 'src');
    const imgHit = imgResolved;
    if (imgHit) { data['image'] = transformValue(imgHit.value, 'url', snapshot.finalUrl); provenance['image'] = skillProv(imgHit.selector, imgHit.value); }
    void image;
    const canonical = $('link[rel="canonical"]').attr('href');
    if (canonical) { data['url'] = transformValue(canonical, 'url', snapshot.finalUrl); provenance['url'] = skillProv('link[rel="canonical"]', canonical); }
    if (Object.keys(provenance).length === 0) return [];
    return [makeRecord('Product', data, provenance, snapshot, 'product')];
  },
});

export const articleSkill: Skill = defineSkill({
  manifest: {
    id: 'article', version: VERSION, name: 'Article', schemaName: 'Article',
    description: 'Articles/news: OpenGraph + meta + headline extraction.',
    match: { urlPattern: 'article|blog|haber|news|post|story' },
  },
  handler({ snapshot }) {
    const $ = cheerio.load(snapshot.html);
    const data: DataRecord = { '@type': 'Article' };
    const provenance: FieldProvenance = {};
    const title = firstText($, ['meta[property="og:title"]'], 'content') ?? firstText($, ['h1']);
    if (title) { data['title'] = title.value; provenance['title'] = skillProv(title.selector, title.value, 0.85); }
    const desc = firstText($, ['meta[property="og:description"]'], 'content') ?? firstText($, ['meta[name="description"]'], 'content');
    if (desc) { data['description'] = desc.value; provenance['description'] = skillProv(desc.selector, desc.value, 0.85); }
    const author = firstText($, ['meta[name="author"]'], 'content') ?? firstText($, ['[rel="author"]', '.author']);
    if (author) { data['author'] = author.value; provenance['author'] = skillProv(author.selector, author.value); }
    const published = firstText($, ['meta[property="article:published_time"]'], 'content') ?? firstText($, ['time[datetime]'], 'datetime') ?? firstText($, ['time']);
    if (published) { data['publishedAt'] = published.value; provenance['publishedAt'] = skillProv(published.selector, published.value); }
    const paragraphs: string[] = [];
    $('article p, main p, .article-body p, .content p').each((_i, el) => {
      const t = $(el).text().trim();
      if (t.length > 40) paragraphs.push(t);
    });
    if (paragraphs.length) {
      data['bodyText'] = paragraphs.join('\n\n').slice(0, 8000);
      provenance['bodyText'] = skillProv('article p, main p', paragraphs[0], 0.7);
    }
    if (Object.keys(provenance).length === 0) return [];
    return [makeRecord('Article', data, provenance, snapshot, 'article')];
  },
});

export const tableSkill: Skill = defineSkill({
  manifest: {
    id: 'table', version: VERSION, name: 'Table rows', schemaName: 'TableRow',
    description: 'HTML tables converted to row records.',
    match: { urlIncludes: ['table', 'data', 'tablo', 'sales', 'satis', 'satış'] },
  },
  handler({ snapshot }) {
    return new TableExtractor().extract(snapshot);
  },
});

export function defaultSkillRegistry(): SkillRegistry {
  return new SkillRegistry().register(productSkill).register(articleSkill).register(tableSkill);
}

export interface ExtractWithSkillsOptions {
  registry?: SkillRegistry;
  skillId?: string;
  schema?: JsonSchema;
  fields?: SelectorFields;
  schemaName?: string;
  semantic?: SemanticExtractorLike;
}

export async function extractWithSkills(snapshot: PageSnapshot, options: ExtractWithSkillsOptions = {}): Promise<ExtractedRecord[]> {
  const registry = options.registry ?? defaultSkillRegistry();
  const skillRecords = await registry.run(snapshot, options.skillId);
  let records: ExtractedRecord[] = skillRecords && skillRecords.length
    ? skillRecords
    : extractDeterministic(snapshot, { schema: options.schema, fields: options.fields, schemaName: options.schemaName });
  if (options.semantic && options.schema) {
    const primaryInvalid = records.length > 0 && !validateAgainstSchema(records[0].data, options.schema).valid;
    if (records.length === 0 || primaryInvalid) {
      try {
        const semanticRecords = await options.semantic.extract(snapshot, options.schema);
        if (semanticRecords.length) {
          records = records.length ? [mergeRecords(records[0], semanticRecords[0])] : semanticRecords;
        }
      } catch (err) {
        if (records.length === 0) throw err;
      }
    }
  }
  return records;
}

export { VERSION };
