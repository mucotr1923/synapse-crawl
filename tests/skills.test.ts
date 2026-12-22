import { describe, expect, it } from 'vitest';
import { defaultSkillRegistry, extractWithSkills } from '@synapsecrawl/skills';
import { fixture, snapshot } from './helpers.js';

describe('built-in skills', () => {
  it('product skill flattens JSON-LD offers price/currency', async () => {
    const recs = await extractWithSkills(snapshot(fixture('product.html')), { skillId: 'product' });
    expect(recs[0].schema).toBe('Product');
    expect(recs[0].data['name']).toBe('Widget Pro');
    expect(recs[0].data['price']).toBe('129.90');
    expect(recs[0].data['priceCurrency']).toBe('TRY');
    expect(recs[0].skillId).toBe('product');
  });
  it('product skill falls back to DOM selectors without JSON-LD', async () => {
    const html = '<html><body><h1>DOM Widget</h1><span class="price">55,50 TL</span></body></html>';
    const recs = await extractWithSkills(snapshot(html, 'https://example.com/product/dom-widget'), { skillId: 'product' });
    expect(recs[0].data['name']).toBe('DOM Widget');
    expect(recs[0].data['price']).toBe(55.5);
  });
  it('article skill reads og/meta + body paragraphs', async () => {
    const recs = await extractWithSkills(snapshot(fixture('article.html'), 'https://example.com/article/big-story'), { skillId: 'article' });
    expect(recs[0].data['title']).toBe('Big Story');
    expect(recs[0].data['author']).toBe('Ada Example');
    expect(String(recs[0].data['bodyText'])).toContain('Another long paragraph');
  });
  it('table skill returns row records', async () => {
    const recs = await extractWithSkills(snapshot(fixture('table.html'), 'https://example.com/data/table'), { skillId: 'table' });
    expect(recs).toHaveLength(2);
    expect(recs[0].schema).toBe('TableRow');
  });
  it('registry lists manifests and rejects duplicate ids', () => {
    const reg = defaultSkillRegistry();
    expect(reg.list().map((s) => s.id)).toEqual(['product', 'article', 'table']);
    expect(() => reg.register(reg.get('product')!)).toThrow(/duplicate/);
  });
  it('auto skill matching by URL pattern', async () => {
    const recs = await extractWithSkills(snapshot(fixture('product.html'), 'https://example.com/product/widget-pro'));
    expect(recs[0].skillId).toBe('product');
  });
});
