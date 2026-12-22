[English](README.md) · **Türkçe**

# SynapseCrawl

Modern web için **şema-öncelikli web intelligence** — JavaScript ağırlıklı sayfalar, bot
savunmaları, dinamik içerik. Bir URL girin, **temiz, şemayla doğrulanmış JSON** alın; üstelik
**her alanın provenansı (kaynağı) kayıtlı**: hangi çıkarıcı buldu, hangi seçiciden, hangi kanıtla,
kaç güven skoruyla.

![SynapseCrawl paneli](docs/assets/dashboard.png)

Scrapy seçicileri elle yazdırır. Playwright tarayıcıyı otomatikleştirir ama tarama (crawl)
bilmez. Firecrawl AGPL ve kısmen bulut kilitli. Crawl4AI Python öncelikli. **SynapseCrawl;
izinli lisanslı (Apache-2.0), TypeScript öncelikli, kütüphane-öncelikli** bir çerçevedir:
şema kontratı, saygılı politika katmanı, deterministik çıkarıcılar, kendini iyileştiren
seçiciler ve isteğe bağlı semantik LLM adımı tek, küçük bir arayüzün arkasındadır — CLI, API
ve panel ise aynı çekirdeğin ince katmanlarıdır.

## Özellikler

- **Önce politika** — robots.txt varsayılan olarak saygılı, alan başına hız limiti +
  `Crawl-delay`, `429`/`Retry-After` bildirimi, opt-out alan listesi, kendini tanıtan
  User-Agent. Saygı varsayılandır; robots'u yok saymak istek başına açık bir seçimdir.
- **Getirme (fetch) yükseltme zinciri** — HTTP → headless Playwright → kendi kalıcı tarayıcı
  profiliniz / headful mod → çalıştırdığınız CDP uç noktası. Challenge sayfalarında tipli
  `BlockedError` + kanıt snapshot'ıyla durur. **Hiçbir anti-bot aşımı garantisi verilmez**
  (bkz. [Dürüst sınırlar](#dürüst-sınırlar)).
- **Deterministik çıkarım** — JSON-LD, OpenGraph, mikrodata, şema güdümlü CSS seçicileri
  (`x-selector` JSON Schema uzantıları + dönüşümler) ve HTML tabloları → satır kayıtları.
- **Semantik çıkarım (isteğe bağlı, son çare)** — OpenAI uyumlu, Anthropic ve Ollama
  sağlayıcıları; budanmış DOM etiketleme yalnızca deterministik adımlar doğrulamada
  başarısızsa; içerik hash'i + şema + modele göre önbellek; her LLM alanı şemayla doğrulanır
  ve provenansla işaretlenir. Sayfa içeriği **güvenilmez veri** sayılır — sayfadaki talimatlar
  asla izlenmez.
- **Kendini iyileştiren seçiciler** — başarı anında element parmak izi alınır; seçici kırılınca
  adaylar skorlanır, doğrulanır ve **gölge modda (shadow)** önerilir; sürümlü geçmiş ve geri
  alma (rollback) vardır. Sessiz canlı tahmin yoktur.
- **Skill SDK** — manifest + handler çıkarıcılar (`product`, `article`, `table` yerleşik);
  kendi skill'inizi birkaç satırda yazın, bir kez kaydedin, her yerde (kütüphane, CLI, API)
  kullanın.
- **Tarama + kuyruklar** — sitemap/bağlantı keşfi ve tekilleştirmeli BFS crawl; bellek, SQLite,
  Redis, RabbitMQ ve NATS için tek arayüzlü `JobQueue` adaptörleri.
- **Depolama ve dışa aktarım** — varsayılan SQLite (Node'un yerleşik `node:sqlite`'i), bellek
  içi ve Postgres depoları, `duckdb` CLI varsa DuckDB analitiği (yoksa açıkça etiketli
  TypeScript yedeği), JSON / NDJSON / CSV dışa aktarıcıları.
- **CLI + API + panel** — `synapse extract|crawl|skills|serve`, Fastify API
  (`/health`, `/extract`, `/crawl`, `/runs`, `/records`, `/stats`, `/export`, `/jobs`, `/skills`)
  ve her düğmesi API'ye bağlı koyu temalı panel.

## Hızlı başlangıç

**Node.js ≥ 22** ve pnpm gerekir.

```bash
git clone https://github.com/mucotr1923/synapse-crawl.git
cd synapse-crawl
pnpm install
pnpm run build
```

Tek sayfayı doğrulanmış JSON'a çıkarın (SQLite'a da kaydedilir):

```bash
node packages/cli/dist/index.js extract "https://example.com/product/widget-pro" --skill product
node packages/cli/dist/index.js extract "https://example.com/page" --schema examples/product.schema.json --format csv
node packages/cli/dist/index.js crawl "https://example.com/" --max-pages 20 --max-depth 2 --queue sqlite
node packages/cli/dist/index.js skills list
```

API + paneli çalıştırın:

```bash
node packages/cli/dist/index.js serve --port 8787 --queue memory
# panel → http://127.0.0.1:8787/
```

Semantik çıkarım (anahtarlar yalnızca ortam değişkenlerinden gelir — asla commit etmeyin):

```bash
export LLM_PROVIDER=ollama            # veya: openai | anthropic
export OLLAMA_MODEL=llama3.1          # openai: OPENAI_API_KEY, OPENAI_BASE_URL, OPENAI_MODEL
                                      # anthropic: ANTHROPIC_API_KEY, ANTHROPIC_MODEL
node packages/cli/dist/index.js extract "https://example.com/page" --schema examples/product.schema.json --semantic
```

Playwright bir tarayıcı binary'sine ihtiyaç duyar (bağımlılık `playwright-core`'dur):

```bash
export SYNAPSECRAWL_CHROMIUM_PATH=/path/to/chromium   # veya bir Playwright tarayıcısı kurun
node packages/cli/dist/index.js extract "https://example.com/app" --browser
```

## Kütüphane kullanımı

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
// records[0].data — doğrulanmış değerler
// records[0].provenance — alan başına kaynak, seçici, kanıt, güven

const store = new SqliteStore('.synapse.db');
for (const r of records) await store.saveRecord(r);
```

## Mimari

```
URL ──► politika kapısı ──► fetcher zinciri ──► PageSnapshot ──► çıkarım hattı ──► ExtractedRecord
robots.txt                HTTP                       skill'ler / deterministik       JSON Schema doğrulama
opt-out, hız limitleri    Playwright / CDP           JSON-LD · seçiciler · tablolar  + alan başına provenans
                          (sizin profiliniz/         semantik LLM (isteğe bağlı, son adım)
                           uç noktanız)
                                                                                       │
                                                                           depo · kuyruk · dışa aktarım · analitik
```

Kütüphane-öncelikli monorepo (`packages/core|policy|fetchers|extract|heal|skills|semantic|queue|storage|api|cli`,
`apps/dashboard`). Ayrıntılar: [docs/architecture.md](docs/architecture.md) ·
[skill yazımı](docs/skills.md) · [örnekler](examples/).

## Dürüst sınırlar

- **Anti-bot aşımı garantisi YOKTUR.** SynapseCrawl arayüzler sunar (sizin tarayıcı profiliniz,
  sizin proxy'niz, sizin CDP uç noktanız) — sihir değil. Engel/CAPTCHA sayfalarında tipli
  `BlockedError` ile durur. Hedef sitelerin şartlarından ve yerel yasadan siz sorumlusunuz.
- **Canlı altyapı iddiaları sınırlıdır.** Redis/RabbitMQ/NATS/Postgres adaptörleri gerçek istemci
  uygulamalarıdır ve sahte aktarımlarla (fake transport) kontrat testinden geçmiştir; geliştirme
  sırasında canlı broker/veritabanı mevcut değildi. DuckDB analitiği `duckdb` CLI varsa onu
  kullanır, yedeğini etiketler. LLM sağlayıcıları sahte (mock) sağlayıcıyla test edilmiştir;
  canlı model çağrısı iddia edilmez. Playwright yerel Chromium binary'si ve yerel fixture
  sayfalarıyla canlı doğrulanmıştır; gerçek bir anti-bot sitesi test hedefi olmamıştır.
- Semantik çıkarım halüsinasyon üretebilir; doğrulama + provenans riski azaltır, sıfırlamaz.

Ayrıntılar: [docs/limits.md](docs/limits.md).

## Geliştirme

```bash
pnpm run typecheck   # tüm paketlerde katı TypeScript
pnpm run build       # paket başına tsc
pnpm test            # vitest — ağsız altın-fixture, adaptör kontrat, healing,
                     # politika, mock-LLM, API ve yerel sunucu uçtan uca testleri
```

CI her push'ta install → typecheck → build → test çalıştırır (`.github/workflows/ci.yml`).

## Lisans

Apache-2.0 — bkz. [LICENSE](LICENSE). İsteğe bağlı adaptörler standart istemci kütüphanelerini
(ioredis, amqplib, nats.js, pg, fastify, playwright-core) kendi lisanslarıyla kullanır.
