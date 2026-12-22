import { describe, expect, it } from 'vitest';
import { JsonLdExtractor, MicrodataExtractor, OpenGraphExtractor, SelectorExtractor, TableExtractor, extractDeterministic, fieldsFromSchema, validateRecords } from '@synapsecrawl/extract';
import { fixture, snapshot } from './helpers.js';

describe('deterministic extractors (golden fixtures)', () => {
  it('JSON-LD product carries per-field provenance', () => {
    const recs = new JsonLdExtractor().extract(snapshot(fixture('product.html')));
    expect(recs).toHaveLength(1);
    expect(recs[0].schema).toBe('Product');
    expect(recs[0].data['name']).toBe('Widget Pro');
    expect(recs[0].provenance['name']).toMatchObject({ source: 'json-ld', confidence: 0.95 });
    expect(JSON.stringify(recs[0].data['offers'])).toContain('129.90');
  });
  it('OpenGraph maps title/image/type', () => {
    const recs = new OpenGraphExtractor().extract(snapshot(fixture('product.html')));
    expect(recs[0].data['title']).toBe('Widget Pro');
    expect(recs[0].provenance['title']?.source).toBe('opengraph');
  });
  it('microdata product name/price', () => {
    const recs = new MicrodataExtractor().extract(snapshot(fixture('microdata.html'), 'https://example.com/micro'));
    expect(recs[0].data['name']).toBe('Micro Widget');
    expect(recs[0].data['price']).toBe('42.50');
  });
  it('schema x-selector fields with transforms', () => {
    const schema: any = { type: 'object', properties: {
      title: { type: 'string', 'x-selector': 'h1' },
      price: { type: 'number', 'x-selector': '.price', 'x-transform': 'price' },
    }};
    const fields = fieldsFromSchema(schema);
    expect(fields['price']).toMatchObject({ selector: '.price', transform: 'price' });
    const recs = new SelectorExtractor({ schemaName: 'Record', fields }).extract(snapshot(fixture('product.html')));
    expect(recs[0].data['title']).toBe('Widget Pro');
    expect(recs[0].data['price']).toBe(129.9);
    expect(recs[0].provenance['price']?.source).toBe('selector');
  });
  it('tables become row records with headers', () => {
    const recs = new TableExtractor().extract(snapshot(fixture('table.html'), 'https://example.com/table'));
    expect(recs).toHaveLength(2);
    expect(recs[0].data).toMatchObject({ Product: 'Widget', Sales: '120' });
    expect(recs[1].data['Product']).toBe('Gadget');
  });
  it('extractDeterministic prefers JSON-LD and validates against schema', () => {
    const recs = extractDeterministic(snapshot(fixture('product.html')));
    expect(recs[0].schema).toBe('Product');
    const schema: any = { type: 'object', required: ['name'], properties: { name: { type: 'string' } } };
    expect(validateRecords(recs, schema).valid).toBe(true);
    expect(validateRecords(recs, { type: 'object', required: ['nope'] }).valid).toBe(false);
  });
  it('returns [] for a page with no structured data', () => {
    expect(extractDeterministic(snapshot('<html><body><p>nothing here</p></body></html>'))).toEqual([]);
  });
});
