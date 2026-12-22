import { defineConfig } from 'vitest/config';
import { fileURLToPath } from 'node:url';
const r = (p: string) => fileURLToPath(new URL(p, import.meta.url));
export default defineConfig({
  resolve: { alias: [
    { find: /^@synapsecrawl\/core$/, replacement: r('./packages/core/src/index.ts') },
    { find: /^@synapsecrawl\/policy$/, replacement: r('./packages/policy/src/index.ts') },
    { find: /^@synapsecrawl\/fetchers$/, replacement: r('./packages/fetchers/src/index.ts') },
    { find: /^@synapsecrawl\/extract$/, replacement: r('./packages/extract/src/index.ts') },
    { find: /^@synapsecrawl\/semantic$/, replacement: r('./packages/semantic/src/index.ts') },
    { find: /^@synapsecrawl\/heal$/, replacement: r('./packages/heal/src/index.ts') },
    { find: /^@synapsecrawl\/skills$/, replacement: r('./packages/skills/src/index.ts') },
    { find: /^@synapsecrawl\/queue$/, replacement: r('./packages/queue/src/index.ts') },
    { find: /^@synapsecrawl\/storage$/, replacement: r('./packages/storage/src/index.ts') },
    { find: /^@synapsecrawl\/api$/, replacement: r('./packages/api/src/index.ts') },
  ]},
  test: { include: ['tests/**/*.test.ts'], environment: 'node' }
});
