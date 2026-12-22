import { readFileSync } from 'node:fs';
import type { PageSnapshot } from '@synapsecrawl/core';

export function fixture(name: string): string {
  return readFileSync(new URL(`../fixtures/${name}`, import.meta.url), 'utf8');
}
export function snapshot(html: string, url = 'https://example.com/product/widget-pro', extra: Partial<PageSnapshot> = {}): PageSnapshot {
  return {
    requestedUrl: url, finalUrl: url, status: 200, statusText: 'OK', contentType: 'text/html',
    html, text: html.replace(/<[^>]+>/g, ' '), fetchedAt: new Date().toISOString(), transport: 'fixture', durationMs: 1,
    ...extra,
  };
}
export function sampleRecord(overrides: any = {}): any {
  return {
    schema: 'Product',
    data: { name: 'Widget Pro', price: 129.9, priceCurrency: 'TRY' },
    provenance: {
      name: { source: 'json-ld', extractor: 'json-ld', confidence: 0.95, version: '1.0.0', evidence: 'Widget Pro' },
      price: { source: 'json-ld', extractor: 'json-ld', confidence: 0.95, version: '1.0.0', evidence: '129.90' },
    },
    sourceUrl: 'https://example.com/product/widget-pro',
    extractedAt: new Date().toISOString(),
    ...overrides,
  };
}
