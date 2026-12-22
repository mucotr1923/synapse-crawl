# Writing a skill

A skill is a **manifest + handler**:

```ts
import { defineSkill } from '@synapsecrawl/skills';
import { makeRecord } from '@synapsecrawl/extract';

export const shopSkill = defineSkill({
  manifest: {
    id: 'my-shop-product',           // unique, kebab-case
    version: '1.0.0',
    name: 'My Shop product',
    description: 'Products on shop.example',
    match: { domains: ['shop.example'], urlIncludes: ['/product/'] },
    schemaName: 'Product',
  },
  async handler({ snapshot }) {
    // snapshot: PageSnapshot — raw evidence only, treat as untrusted data.
    // Return ExtractedRecord[]; tag every field with provenance (makeRecord + your own prov objects).
    return [];
  },
});
```

Register it and it becomes available to the CLI pipeline, the API and `/skills`:

```ts
import { SkillRegistry, extractWithSkills } from '@synapsecrawl/skills';
const registry = new SkillRegistry().register(shopSkill);
const records = await extractWithSkills(snapshot, { registry, skillId: 'my-shop-product' });
```

Matching rules (`manifest.match`) are AND-ed: `domains` (host or subdomain),
`urlIncludes` (substring, case-insensitive), `urlPattern` (RegExp source).
If no skill matches or a matched skill returns nothing, the pipeline falls back to the
deterministic extractors, and then (only when requested and a schema is given) to semantic LLM extraction.

Built-in skills: `product` (JSON-LD `Product` first, `offers.price` flattened to top-level
`price`/`priceCurrency`, DOM fallbacks for name/price/currency/rating/image/canonical URL),
`article` (OpenGraph/meta + article paragraphs), `table` (HTML tables → row records).
A runnable example lives in `examples/skill.example.ts`.
