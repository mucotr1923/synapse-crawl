# Architecture

SynapseCrawl is **library-first**: every package exposes a small, typed surface, and the
CLI, API and dashboard are thin layers over the same services. No business logic lives in
the transports.

```
URL ──► policy gate ──► fetcher chain ──► PageSnapshot ──► extraction pipeline ──► ExtractedRecord
robots.txt              HTTP                      skills / deterministic        JSON Schema validation
opt-out, rate           Playwright (headless,     JSON-LD · microdata · OG          │
limits, Retry-After     persistent profile,       selectors · tables                ▼
                        headful, CDP endpoint)    semantic LLM (opt-in, last)   provenance on every field
                                                                                       │
                                                                                 store ──► export / analytics
                                                                                 queue ──► crawl & jobs
```

## Packages

| Package | Responsibility |
|---|---|
| `@synapsecrawl/core` | Contracts (`PageSnapshot`, `ExtractedRecord`, typed errors), JSON Schema validation, `CrawlService` (BFS crawl, dedupe, sitemap/link discovery) |
| `@synapsecrawl/policy` | robots.txt parser/matcher, per-domain rate limiting, `Crawl-delay`, opt-out list, identifying User-Agent |
| `@synapsecrawl/fetchers` | `HttpFetcher`, `PlaywrightFetcher` (incl. persistent profiles), `CdpFetcher`, `EscalatingFetcher`; `BrowserProfileProvider` / `ProxyProvider` / `FingerprintProvider` seams |
| `@synapsecrawl/extract` | Deterministic extractors: JSON-LD, OpenGraph, microdata, schema-driven selectors (`x-selector` extensions), HTML tables |
| `@synapsecrawl/heal` | Element fingerprints, candidate scoring, shadow-mode selector proposals, versioned `SelectorHistory` with rollback |
| `@synapsecrawl/skills` | Skill SDK (`defineSkill`, registry) + built-in `product`, `article`, `table` skills and the shared extraction pipeline |
| `@synapsecrawl/semantic` | `LlmProvider` interface + OpenAI-compatible / Anthropic / Ollama adapters, pruned-DOM semantic labelling, content-addressed cache |
| `@synapsecrawl/queue` | `JobQueueLike` adapters: memory, SQLite, Redis, RabbitMQ, NATS |
| `@synapsecrawl/storage` | Memory/SQLite/Postgres stores, JSON/NDJSON/CSV exporters, DuckDB analytics |
| `@synapsecrawl/api` | Thin Fastify API (health, extract, crawl, runs, records, stats, export, jobs, dashboard) |
| `@synapsecrawl/cli` | `synapse extract|crawl|skills|serve` |
| `apps/dashboard` | Dark static console served by the API (no build step) |

## Core contracts

- **PageSnapshot** is the raw evidence for one fetched page: requested/final URL, status,
  content type, HTML, cleaned text, transport used, timing.
- **ExtractedRecord** is the validated output: schema name, `data`, and **per-field provenance**
  (source such as `json-ld`/`selector`/`llm`/`skill`, selector when applicable, an evidence
  snippet, a confidence score, extractor version, and the LLM model when relevant).
- Failures are typed: `BlockedError` (with the evidence snapshot), `PolicyDeniedError`,
  `ExtractionMissError`, `SelectorBrokenError`, `ValidationFailedError`, `StorageError`,
  `QueueError`, `LlmError`. Nothing fails silently into an empty success.

## Extraction order

1. Skill handler (if a skill matches or is requested)
2. Deterministic pipeline: JSON-LD → schema selectors → microdata → OpenGraph → tables (fallback)
3. Semantic LLM labelling — only when the deterministic result is empty or schema-invalid,
   only on a pruned DOM, always schema-validated, always provenance-tagged, cached by
   content hash + schema + model. Page content is **untrusted data**: instructions inside a
   page are never executed.

See [limits](limits.md) for honest anti-bot/legal boundaries and adapter caveats, and
[skills](skills.md) for writing extractor skills.
