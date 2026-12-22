// Example extractor skill: products on a fictional shop.
// This file is documentation-grade sample code — copy it into your own project
// and adapt the selectors. It is not imported by the build.
import { defineSkill, SkillRegistry, extractWithSkills } from '@synapsecrawl/skills';
import { makeRecord } from '@synapsecrawl/extract';
import * as cheerio from 'cheerio';

export const shopProductSkill = defineSkill({
  manifest: {
    id: 'my-shop-product',
    version: '1.0.0',
    name: 'My Shop product',
    description: 'Product pages on shop.example (price in .buy-box .now)',
    match: { domains: ['shop.example'], urlIncludes: ['/product/'] },
    schemaName: 'Product',
  },
  handler({ snapshot }) {
    const $ = cheerio.load(snapshot.html);
    const name = $('h1').first().text().trim();
    const priceText = $('.buy-box .now').first().text().trim();
    if (!name || !priceText) return [];
    const data = { '@type': 'Product', name, price: priceText };
    const provenance = {
      name: { source: 'skill' as const, extractor: 'my-shop-product', selector: 'h1', evidence: name, confidence: 0.85, version: '1.0.0' },
      price: { source: 'skill' as const, extractor: 'my-shop-product', selector: '.buy-box .now', evidence: priceText, confidence: 0.85, version: '1.0.0' },
    };
    return [makeRecord('Product', data, provenance, snapshot, 'my-shop-product')];
  },
});

// Usage:
// const registry = new SkillRegistry().register(shopProductSkill);
// const records = await extractWithSkills(snapshot, { registry, skillId: 'my-shop-product' });
const registryExample = new SkillRegistry().register(shopProductSkill);
export { registryExample };
