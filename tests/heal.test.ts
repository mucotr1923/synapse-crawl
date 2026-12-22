import { describe, expect, it } from 'vitest';
import { HealEngine, SelectorHistory, fingerprintFromHtml, healSelectors } from '@synapsecrawl/heal';
import { fixture, snapshot } from './helpers.js';
import { SelectorExtractor } from '@synapsecrawl/extract';

describe('self-healing selectors', () => {
  it('fingerprints the original price element', () => {
    const fp = fingerprintFromHtml(fixture('original-price.html'), '.old-price');
    expect(fp.tag).toBe('span');
    expect(fp.text).toContain('129,90');
    expect(fp.dataType).toBe('price');
  });
  it('suggests the renamed price element in shadow mode', () => {
    const fp = fingerprintFromHtml(fixture('original-price.html'), '.old-price');
    const proposal = new HealEngine().suggest(fixture('broken-price.html'), fp);
    expect(proposal.selector).toContain('new-price-plan');
    expect(proposal.mode).toBe('shadow');
    expect(proposal.confidence).toBeGreaterThan(0.55);
  });
  it('healSelectors rewrites only broken selectors and extraction then works', () => {
    const fp = fingerprintFromHtml(fixture('original-price.html'), '.old-price');
    const healed = healSelectors(fixture('broken-price.html'), {
      price: { selector: '.old-price', transform: 'price' },
      title: { selector: 'h1', transform: 'trim' },
    }, { price: fp });
    expect(healed.proposals.map((p) => p.field)).toEqual(['price']);
    expect(healed.fields['title']?.selector).toBe('h1');
    const recs = new SelectorExtractor({ schemaName: 'Record', fields: healed.fields as any })
      .extract(snapshot(fixture('broken-price.html'), 'https://example.com/broken'));
    expect(recs[0].data['price']).toBe(129.9);
  });
  it('throws when no candidate passes the threshold', () => {
    const fp = fingerprintFromHtml(fixture('original-price.html'), '.old-price');
    expect(() => new HealEngine({ threshold: 0.99 }).suggest(fixture('broken-price.html'), fp)).toThrow();
  });
  it('SelectorHistory versions and rolls back', () => {
    const fp = fingerprintFromHtml(fixture('original-price.html'), '.old-price');
    const h = new SelectorHistory();
    h.add('.old-price', fp, 'initial');
    const proposal = new HealEngine().suggest(fixture('broken-price.html'), fp);
    const v2 = h.applyProposal(proposal);
    expect(v2.version).toBe(2);
    expect(h.current()?.selector).toContain('new-price-plan');
    h.rollback(1);
    expect(h.current()?.selector).toBe('.old-price');
    const restored = SelectorHistory.fromJSON(h.toJSON());
    expect(restored.list()).toHaveLength(2);
  });
});
