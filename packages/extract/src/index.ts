import * as cheerio from 'cheerio';
import { VERSION, validateAgainstSchema, type DataRecord, type ExtractedRecord, type FieldProvenance, type JsonSchema, type PageSnapshot, type Provenance } from '@synapsecrawl/core';

export function makeRecord(schema: string, data: DataRecord, provenance: FieldProvenance, snapshot: PageSnapshot, skillId?: string): ExtractedRecord {
  return { schema, data, provenance, sourceUrl: snapshot.finalUrl, extractedAt: new Date().toISOString(), ...(skillId ? { skillId } : {}) };
}
function prov(source: Provenance['source'], extractor: string, confidence: number, extra?: Partial<Provenance>): Provenance {
  return { source, extractor, confidence, version: VERSION, ...extra };
}
function evidenceOf(value: unknown): string { return JSON.stringify(value)?.slice(0, 160) ?? ''; }

function flattenJsonLd(node: unknown, out: Record<string, unknown>[]): void {
  if (Array.isArray(node)) { node.forEach((n) => flattenJsonLd(n, out)); return; }
  if (node && typeof node === 'object') {
    const obj = node as Record<string, unknown>;
    if (Array.isArray(obj['@graph'])) obj['@graph'].forEach((n) => flattenJsonLd(n, out));
    out.push(obj);
  }
}

export class JsonLdExtractor {
  readonly name = 'json-ld'; readonly version = VERSION;
  extract(snapshot: PageSnapshot): ExtractedRecord[] {
    const $ = cheerio.load(snapshot.html);
    const records: ExtractedRecord[] = [];
    $('script[type="application/ld+json"]').each((_i, el) => {
      const raw = $(el).text().trim();
      if (!raw) return;
      let parsed: unknown;
      try { parsed = JSON.parse(raw); } catch { return; }
      const nodes: Record<string, unknown>[] = [];
      flattenJsonLd(parsed, nodes);
      for (const node of nodes) {
        const data: DataRecord = { ...node };
        delete data['@context'];
        const typeVal = node['@type'];
        const schema = Array.isArray(typeVal) ? String(typeVal[0]) : String(typeVal ?? 'Thing');
        const provenance: FieldProvenance = {};
        for (const [k, v] of Object.entries(data)) {
          if (k === '@type') continue;
          provenance[k] = prov('json-ld', this.name, 0.95, { evidence: evidenceOf(v) });
        }
        records.push(makeRecord(schema, data, provenance, snapshot));
      }
    });
    return records;
  }
}

export class OpenGraphExtractor {
  readonly name = 'opengraph'; readonly version = VERSION;
  extract(snapshot: PageSnapshot): ExtractedRecord[] {
    const $ = cheerio.load(snapshot.html);
    const data: DataRecord = {};
    const provenance: FieldProvenance = {};
    const map: Record<string, string> = {
      'og:title': 'title', 'og:description': 'description', 'og:image': 'image', 'og:type': '@type',
      'twitter:title': 'title', 'twitter:description': 'description', 'twitter:image': 'image',
      'article:author': 'author', 'article:published_time': 'publishedAt', 'description': 'description',
    };
    $('meta[property], meta[name]').each((_i, el) => {
      const key = ($(el).attr('property') ?? $(el).attr('name') ?? '').toLowerCase();
      const field = map[key];
      const content = $(el).attr('content');
      if (!field || !content || data[field] !== undefined) return;
      data[field] = content;
      provenance[field] = prov(key.startsWith('og:') || key.startsWith('twitter:') ? 'opengraph' : 'opengraph', this.name, 0.85, { evidence: content.slice(0, 160), selector: `meta[content="${content.slice(0, 30)}"]` });
    });
    if (Object.keys(data).length === 0) return [];
    const schema = data['@type'] === 'product' ? 'Product' : data['@type'] === 'article' ? 'Article' : 'WebPage';
    return [makeRecord(schema, data, provenance, snapshot)];
  }
}

export class MicrodataExtractor {
  readonly name = 'microdata'; readonly version = VERSION;
  extract(snapshot: PageSnapshot): ExtractedRecord[] {
    const $ = cheerio.load(snapshot.html);
    const records: ExtractedRecord[] = [];
    $('[itemscope]').each((_i, el) => {
      const $el = $(el);
      const typeUrl = $el.attr('itemtype') ?? '';
      const schema = typeUrl ? typeUrl.split('/').filter(Boolean).pop() ?? 'Thing' : 'Thing';
      const data: DataRecord = { '@type': schema };
      const provenance: FieldProvenance = {};
      $el.find('[itemprop]').each((_j, p) => {
        const $p = $(p);
        const name = $p.attr('itemprop');
        if (!name || data[name] !== undefined) return;
        const value = $p.attr('content') ?? $p.attr('href') ?? $p.attr('src') ?? $p.text().trim();
        if (!value) return;
        data[name] = value;
        provenance[name] = prov('microdata', this.name, 0.9, { evidence: String(value).slice(0, 160) });
      });
      if (Object.keys(provenance).length > 0) records.push(makeRecord(schema, data, provenance, snapshot));
    });
    return records;
  }
}

export interface SelectorField {
  selector: string;
  attr?: string;
  many?: boolean;
  transform?: 'trim' | 'number' | 'price' | 'url' | 'int';
}
export type SelectorFields = Record<string, SelectorField>;

export function transformValue(raw: string, transform: SelectorField['transform'], baseUrl: string): unknown {
  const s = raw.trim();
  if (!transform || transform === 'trim') return s;
  if (transform === 'url') { try { return new URL(s, baseUrl).href; } catch { return s; } }
  if (transform === 'price' || transform === 'number' || transform === 'int') {
    const cleaned = s.replace(/[^0-9.,-]/g, '').replace(/\.(?=\d{3}(\.|,|$))/g, '').replace(',', '.');
    const n = Number(cleaned);
    if (!Number.isFinite(n)) return s;
    return transform === 'int' ? Math.trunc(n) : n;
  }
  return s;
}

export class SelectorExtractor {
  readonly name = 'selector'; readonly version = VERSION;
  constructor(private config: { schemaName: string; fields: SelectorFields; skillId?: string }) {}
  extract(snapshot: PageSnapshot): ExtractedRecord[] {
    const $ = cheerio.load(snapshot.html);
    const data: DataRecord = {};
    const provenance: FieldProvenance = {};
    for (const [field, cfg] of Object.entries(this.config.fields)) {
      const els = $(cfg.selector);
      if (els.length === 0) continue;
      const read = ($el: cheerio.Cheerio<any>): string => cfg.attr ? ($el.attr(cfg.attr) ?? '') : $el.text();
      if (cfg.many) {
        const values: unknown[] = [];
        els.each((_i, el) => { const v = transformValue(read($(el)), cfg.transform, snapshot.finalUrl); if (v !== '' && v !== undefined) values.push(v); });
        if (values.length) { data[field] = values; provenance[field] = prov('selector', this.name, 0.9, { selector: cfg.selector, evidence: evidenceOf(values[0]) }); }
      } else {
        const v = transformValue(read(els.first()), cfg.transform, snapshot.finalUrl);
        if (v !== '' && v !== undefined && v !== null) { data[field] = v; provenance[field] = prov('selector', this.name, 0.9, { selector: cfg.selector, evidence: evidenceOf(v) }); }
      }
    }
    if (Object.keys(data).length === 0) return [];
    return [makeRecord(this.config.schemaName, data, provenance, snapshot, this.config.skillId)];
  }
}

export function fieldsFromSchema(schema?: JsonSchema): SelectorFields {
  const fields: SelectorFields = {};
  if (!schema || typeof schema !== 'object') return fields;
  const props = schema['properties'] as Record<string, Record<string, unknown>> | undefined;
  if (!props) return fields;
  for (const [field, def] of Object.entries(props)) {
    const sel = def['x-selector'];
    if (typeof sel === 'string') {
      fields[field] = {
        selector: sel,
        attr: typeof def['x-attr'] === 'string' ? def['x-attr'] : undefined,
        many: def['x-many'] === true,
        transform: (def['x-transform'] as SelectorField['transform']) ?? undefined,
      };
    }
  }
  return fields;
}

export class TableExtractor {
  readonly name = 'table'; readonly version = VERSION;
  extract(snapshot: PageSnapshot): ExtractedRecord[] {
    const $ = cheerio.load(snapshot.html);
    const records: ExtractedRecord[] = [];
    $('table').each((ti, table) => {
      const $table = $(table);
      const headers: string[] = [];
      $table.find('thead th, tr:first-child th').each((_i, th) => { headers.push($(th).text().trim()); });
      if (headers.length === 0) {
        $table.find('tr:first-child td').each((_i, td) => { headers.push($(td).text().trim()); });
        if (headers.length === 0) return;
      }
      const seen = new Map<string, number>();
      const cols = headers.map((h) => {
        const base = h || 'column';
        const n = (seen.get(base) ?? 0) + 1; seen.set(base, n);
        return n > 1 ? `${base}_${n}` : base;
      });
      $table.find('tbody tr, tr').each((ri, tr) => {
        if (ri === 0 && $table.find('thead th').length === 0 && $table.find('tr:first-child th').length > 0) return;
        const cells: string[] = [];
        $(tr).children('td, th').each((_i, c) => { cells.push($(c).text().trim()); });
        if (cells.length === 0 || cells.every((c) => !c)) return;
        if (cells.length === headers.length && cells.every((c, i) => c === headers[i])) return;
        const data: DataRecord = {};
        const provenance: FieldProvenance = {};
        cols.forEach((col, i) => {
          if (cells[i] !== undefined) {
            data[col] = cells[i];
            provenance[col] = prov('table', this.name, 0.8, { selector: `table:nth-of-type(${ti + 1})`, evidence: cells[i].slice(0, 160) });
          }
        });
        if (Object.keys(data).length) records.push(makeRecord('TableRow', data, provenance, snapshot));
      });
    });
    return records;
  }
}

export function mergeRecords(primary: ExtractedRecord, secondary: ExtractedRecord): ExtractedRecord {
  const data: DataRecord = { ...primary.data };
  const provenance: FieldProvenance = { ...primary.provenance };
  for (const [k, v] of Object.entries(secondary.data)) {
    if (data[k] === undefined || data[k] === '' || data[k] === null) { data[k] = v; provenance[k] = secondary.provenance[k] ?? provenance[k]; }
  }
  return { ...primary, data, provenance };
}

export interface DeterministicOptions {
  schema?: JsonSchema;
  fields?: SelectorFields;
  schemaName?: string;
  preferTables?: boolean;
}

export function extractDeterministic(snapshot: PageSnapshot, options: DeterministicOptions = {}): ExtractedRecord[] {
  const jsonLd = new JsonLdExtractor().extract(snapshot);
  const og = new OpenGraphExtractor().extract(snapshot);
  const micro = new MicrodataExtractor().extract(snapshot);
  const fields = options.fields ?? fieldsFromSchema(options.schema);
  const selectorRecs = Object.keys(fields).length ? new SelectorExtractor({ schemaName: options.schemaName ?? 'Record', fields }).extract(snapshot) : [];
  const tables = () => new TableExtractor().extract(snapshot);

  if (options.preferTables) {
    const t = tables();
    if (t.length) return t;
  }
  let base: ExtractedRecord | undefined;
  if (jsonLd.length > 1) return jsonLd;
  base = jsonLd[0] ?? selectorRecs[0] ?? micro[0] ?? og[0];
  if (base) {
    for (const extra of [...selectorRecs, ...micro, ...og, ...jsonLd]) {
      if (extra !== base && extra.schema === base.schema) base = mergeRecords(base, extra);
      else if (extra !== base) {
        // Fill gaps from differently-typed fallbacks without changing the primary schema.
        const merged = mergeRecords(base, extra);
        base = { ...merged, schema: base.schema };
      }
    }
    if (options.schemaName && base.schema === 'Record') base = { ...base, schema: options.schemaName };
    return [base];
  }
  const t = tables();
  if (t.length) return t;
  return [];
}

export function validateRecords(records: ExtractedRecord[], schema?: JsonSchema): { valid: boolean; errors: string[] } {
  if (!schema) return { valid: true, errors: [] };
  const errors: string[] = [];
  for (const r of records) {
    const res = validateAgainstSchema(r.data, schema);
    if (!res.valid) errors.push(...res.errors.map((e) => `${r.schema}: ${e}`));
  }
  return { valid: errors.length === 0, errors };
}
