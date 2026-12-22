# Honest limits (read this before you rely on SynapseCrawl)

## Anti-bot reality

SynapseCrawl does **not** guarantee bypassing Cloudflare, DataDome, PerimeterX, Akamai or any
other anti-bot system, and it never farms CAPTCHA-solving, fingerprint spoofing or proxy
rotation as a service. What it provides are narrow, explicit seams:

- `BrowserProfileProvider` — attach **your own** persistent browser profile (your cookies, your session).
- `ProxyProvider` — route through a proxy **you** configure (`HTTPS_PROXY` or your own provider).
- `FingerprintProvider` — pass locale/timezone/viewport/color-scheme hints to Playwright contexts.
- `CdpFetcher` — attach to a browser endpoint **you** run (any CDP-compatible endpoint).

When a challenge/block page is detected, the default behaviour is to **stop** and raise a
typed `BlockedError` carrying the evidence snapshot — not to escalate into abuse. Whether a
site allows automated access is governed by its terms and your local law; you are responsible
for that decision, for the sites you target, and for any `--ignore-robots` choice.

`undetected-chromedriver` is a Python/Selenium tool and is intentionally **not** part of this
TypeScript core. If you need it, run it as a separate sidecar that hands `PageSnapshot`-shaped
JSON to SynapseCrawl — the contracts are plain data, so that boundary works.

## Policy defaults

Robots.txt respected by default, per-domain minimum intervals and `Crawl-delay` honoured,
`429`/`Retry-After` surfaced as blocked, opt-out domain list supported, and a self-identifying
User-Agent (`SynapseCrawl/1.0 (+https://github.com/mucotr1923/synapse-crawl)`). There is no
login/paywall bypass anywhere in the codebase.

## Adapter caveats (verified vs. not)

- **Playwright**: `playwright-core` is the dependency; a browser binary must exist. Set
  `SYNAPSECRAWL_CHROMIUM_PATH` or install one. The fetcher was live-verified against a local
  Chromium binary and local fixture pages; no live anti-bot site was used as a test target.
- **Redis / RabbitMQ / NATS**: adapters are real client implementations (ioredis / amqplib /
  nats.js, lazily imported) behind one `JobQueueLike` interface, contract-tested against
  in-process fake transports. No live broker was available during development, so live-broker
  behaviour is **not** claimed. NATS uses core pub/sub (at-most-once delivery); RabbitMQ retry
  acks the delivered copy and re-publishes the updated job so attempt counts survive.
- **Postgres**: lazy `pg` adapter; contract-tested with an injected fake client. Set
  `DATABASE_URL` to a real server to use it in production.
- **DuckDB**: analytics shells out to a `duckdb` CLI when one is on `PATH`
  (`DUCKDB_BIN` to override). Without it, `DuckDbAnalytics` reports
  `engine: "typescript-fallback"` and computes the same summary in TypeScript — labelled,
  never disguised as DuckDB.
- **LLM providers**: OpenAI-compatible, Anthropic and Ollama adapters are implemented and
  tested with a mock provider (including cache behaviour and prompt-injection-as-data).
  No live model call is required by the test suite, and none is claimed as verified.
- **Semantic extraction** can hallucinate; schema validation + provenance reduce the risk,
  they do not eliminate it. Deterministic extraction always runs first.

## Name & licensing note

"SynapseCrawl" was checked against npm (plain and scoped), GitHub users/repos and domain
registries at publication time (see git history); that is a point-in-time availability check,
not a trademark clearance. Core license is Apache-2.0 (see `LICENSE`); optional adapters
pull standard client libraries whose licenses apply to those libraries.
