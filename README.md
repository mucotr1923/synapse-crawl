**English** · [Türkçe](README.tr.md)

# SynapseCrawl

**Schema-first web intelligence for the modern web** — JavaScript-heavy pages, bot defences,
dynamic content. One URL in, **clean, schema-validated JSON** out, with **provenance on every
single field**: which extractor found it, from which selector, with what evidence and confidence.

![SynapseCrawl dashboard](docs/assets/dashboard.png)

Scrapy needs you to write selectors by hand. Playwright automates a browser but knows nothing
about crawling. Firecrawl is AGPL and partly cloud-locked. Crawl4AI is Python-first. **SynapseCrawl
is the permissively-licensed (Apache-2.0), TypeScript-first, library-first framework** that puts
a schema contract, a respectful policy layer, deterministic extractors, self-healing selectors
and an optional semantic LLM step behind one small interface — with a CLI, an API and a dashboard
that are all thin layers over the same core.

## Features

- **Policy first** — robots.txt respected by default, per-domain rate limits + `Crawl-delay`,
  `429`/`Retry-After` surfacing, opt-out domains, self-identifying User-Agent. Respect is the
  default; ignoring robots is an explicit per-request choice.
- **Fetcher escalation chain** — HTTP → headless Playwright → your own persistent browser profile /
  headful mode → CDP endpoint you run. Challenge pages stop with a typed `BlockedError` + evidence
  snapshot. **No guaranteed anti-bot bypass is promised** (see [Honest limits](#honest-limits)).
- **Deterministic extraction** — JSON-LD, OpenGraph, microdata, schema-driven CSS selectors
  (`x-selector` JSON Schema extensions with transforms), and HTML tables → row records.
- **Semantic extraction (opt-in, last resort)** — OpenAI-compatible, Anthropic and Ollama providers;
  pruned-DOM labelling only after deterministic steps fail validation; cached by content hash +
  schema + model; every LLM field schema-validated and provenance-tagged. Page content is treated
  as untrusted data — instructions inside pages are never followed.
- **Self-healing selectors** — element fingerprints captured on success; when a selector breaks,
  candidates are scored, validated, and proposed in **shadow mode** with versioned history and
  rollback. No silent live guessing.
- **Skill SDK** — manifest + handler extractors (`product`, `article`, `table` built in);
  write your own in a few lines, register once, use everywhere (library, CLI, API).
- **Crawl + queues** — BFS crawl with sitemap/link discovery and dedupe; `JobQueue` adapters for
  memory, SQLite, Redis, RabbitMQ and NATS behind one interface.
- **Storage & export** — SQLite by default (Node's built-in `node:sqlite`), in-memory and Postgres
  stores, DuckDB analytics when a `duckdb` CLI is present (honestly labelled TypeScript fallback
  otherwise), JSON / NDJSON / CSV exporters.
- **CLI + API + dashboard** — `synapse extract|crawl|skills|serve`, a Fastify API
  (`/health`, `/extract`, `/crawl`, `/runs`, `/records`, `/stats`, `/export`, `/jobs`, `/skills`),
  and a dark dashboard where every control is wired to the API.

## Quickstart

Requires **Node.js ≥ 22** and pnpm.

```bash
git clone https://github.com/mucotr1923/synapse-crawl.git
cd synapse-crawl
pnpm install
pnpm run build
```

Extract one page to validated JSON (saved to SQLite too):

```bash
node packages/cli/dist/index.js extract "https://example.com/product/widget-pro" --skill product
node packages/cli/dist/index.js extract "https://example.com/page" --schema examples/product.schema.json --format csv
node packages/cli/dist/index.js crawl "https://example.com/" --max-pages 20 --max-depth 2 --queue sqlite
node packages/cli/dist/index.js skills list
```

Run the API + dashboard:

```bash
node packages/cli/dist/index.js serve --port 8787 --queue memory
# dashboard → http://127.0.0.1:8787/
```

Semantic extraction (keys come from the environment only — never commit them):

```bash
export LLM_PROVIDER=ollama            # or: openai | anthropic
export OLLAMA_MODEL=llama3.1          # openai: OPENAI_API_KEY, OPENAI_BASE_URL, OPENAI_MODEL
                                      # anthropic: ANTHROPIC_API_KEY, ANTHROPIC_MODEL
node packages/cli/dist/index.js extract "https://example.com/page" --schema examples/product.schema.json --semantic
```

Playwright needs a browser binary (the dependency is `playwright-core`):

```bash
export SYNAPSECRAWL_CHROMIUM_PATH=/path/to/chromium   # or install a Playwright browser
node packages/cli/dist/index.js extract "https://example.com/app" --browser
```

## Library use

```ts
import { HttpFetcher } from '@synapsecrawl/fetchers';
import { RobotsPolicyEngine } from '@synapsecrawl/policy';
import { extractWithSkills } from '@synapsecrawl/skills';
import { SqliteStore } from '@synapsecrawl/storage';

const policy = new RobotsPolicyEngine();
const decision = await policy.check(url);
if (!decision.allowed) throw new Error(decision.reason);

const snapshot = await new HttpFetcher().fetch({ url });
const records = await extractWithSkills(snapshot, { skillId: 'product' });
// records[0].data — validated values
// records[0].provenance — per-field source, selector, evidence, confidence

const store = new SqliteStore('.synapse.db');
for (const r of records) await store.saveRecord(r);
```

## Architecture

```
URL ──► policy gate ──► fetcher chain ──► PageSnapshot ──► extraction pipeline ──► ExtractedRecord
robots.txt              HTTP                      skills / deterministic        JSON Schema validation
opt-out, rate           Playwright / CDP          JSON-LD · selectors · tables  + provenance per field
limits                  (your profile/endpoint)   semantic LLM (opt-in, last)
                                                                                       │
                                                                          store · queue · export · analytics
```

Library-first monorepo (`packages/core|policy|fetchers|extract|heal|skills|semantic|queue|storage|api|cli`,
`apps/dashboard`). Full details: [docs/architecture.md](docs/architecture.md) ·
[writing skills](docs/skills.md) · [examples](examples/).

## Honest limits

- **No anti-bot bypass guarantee.** SynapseCrawl offers seams (your browser profile, your proxy,
  your CDP endpoint) — not magic. On block/CAPTCHA pages it stops with a typed `BlockedError`.
  You are responsible for target sites' terms and your local law.
- **Live-infrastructure claims are scoped.** Redis/RabbitMQ/NATS/Postgres adapters are real client
  implementations contract-tested against fake transports; no live broker/database was available
  during development. DuckDB analytics uses a `duckdb` CLI when present and labels its fallback.
  LLM providers are tested with a mock; no live model call is claimed. Playwright was live-verified
  against a local Chromium binary and local fixture pages only.
- Semantic extraction can hallucinate; validation + provenance reduce, not remove, that risk.

Details: [docs/limits.md](docs/limits.md).

## Development

```bash
pnpm run typecheck   # strict TypeScript, all packages
pnpm run build       # tsc per package
pnpm test            # vitest — offline golden-fixture, adapter-contract, healing,
                     # policy, mock-LLM, API and local-server end-to-end suites
```

CI runs install → typecheck → build → test on every push (`.github/workflows/ci.yml`).

## License

Apache-2.0 — see [LICENSE](LICENSE). Optional adapters use standard client libraries
(ioredis, amqplib, nats.js, pg, fastify, playwright-core) under their own licenses.
