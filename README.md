# Indexer-in-a-Box

A one-command demo of a **Solana-first Horizon Substreams sink**: a Graph Indexer hosts Postgres, GraphQL, and REST/SQL, and publishes a signed finalized-slot checkpoint. The Indexer does not run a Solana Firehose or archive node. StreamingFast serves the chain. The Indexer runs the sink.

The synced package is the published [jupiter-dex-substreams v1.0.0](https://substreams.dev/packages/jupiter-dex-substreams/v1.0.0). Its `db_out` module emits `sf.substreams.sink.database.v1.DatabaseChanges` and the package embeds a Postgres schema. Column names below are copied from that schema, not invented. Inspection notes and the byte-for-byte schema are in [`verified/`](verified/PACKAGE.txt).

## Quickstart

```bash
cp .env.example .env
# Put a Graph Market data-plane key in SUBSTREAMS_API_KEY.
docker compose up -d
```

`SUBSTREAMS_API_KEY` is what the sink reads. If that variable is empty, the CLI falls back to `SUBSTREAMS_API_TOKEN` (a JWT). A Portal admin token is a different credential and will not authenticate this stream.

Then:

```bash
./scripts/demo-queries.sh       # GraphQL, PostgREST, read-only SQL, signed checkpoint
./scripts/check-footprint.sh    # CPU, RAM, database size vs STORAGE_CAP_MB
node scripts/verify-checkpoint.mjs
```

| Surface | URL |
| --- | --- |
| GraphQL | http://localhost:5000/graphql |
| GraphiQL | http://localhost:5000/graphiql |
| REST (PostgREST, Seahorn / GRC-008 style) | http://localhost:3000/jupiter_swaps |
| Signed checkpoint | http://localhost:8080/checkpoint |
| Health and storage tier | http://localhost:8080/health |
| Read-only SQL | `psql -h localhost -U query_reader -d substreams` (password `reader`) |

The first rows appear after the sink flushes. The default flush is every 50 slots during catch-up (`BATCH_BLOCK_FLUSH_INTERVAL`) and every slot once live. `START_SLOT=-500` means 500 slots before chain head, which keeps the demo inside the 1024 MB tier. `db_out` itself can start at slot `31310775`.

`docker compose down -v` drops the database and the generated signing key.

## Architecture

Split-role supply: the producer runs Firehose, the Indexer runs the sink and the query APIs.

```mermaid
flowchart LR
  subgraph producer [Firehose and Substreams producer]
    firehose["Solana Firehose<br/>mainnet.sol.streamingfast.io:443"]
  end
  subgraph indexer [Graph Indexer sink host]
    sink["substreams sink postgres<br/>db_out DatabaseChanges"]
    pg["Postgres 16<br/>storage cap"]
    gql["PostGraphile<br/>/graphql"]
    rest["PostgREST<br/>REST and SQL"]
    ro["query_reader<br/>read-only psql"]
    ck["checkpoint-signer<br/>Ed25519"]
  end
  firehose --> sink --> pg
  pg --> gql
  pg --> rest
  pg --> ro
  pg --> ck
```

`SUBSTREAMS_SINK_DSN` uses `postgres://`. The sink rejects `postgresql://`. The process is `substreams sink postgres setup <spkg>` and then `substreams sink postgres <spkg>`. There is no `run` subcommand.

The sink image entrypoint is `/app/substreams` (`ghcr.io/streamingfast/substreams`). `--final-blocks-only` keeps the cursor on finalized Solana slots, which is what the signer checkpoints.

## Verified package

| | |
| --- | --- |
| Registry | https://substreams.dev/packages/jupiter-dex-substreams/v1.0.0 |
| Package ref | `jupiter-dex-substreams@v1.0.0` |
| URL used by Compose | `https://spkg.io/PaulieB14/jupiter-dex-substreams-v1.0.0.spkg` |
| sha256 | `638c28a347ee99215b9ba45750dbf9fa42ac6b3dc017d82c52576716deb7e462` |
| Size | 1,819,129 bytes |
| Network | `solana` |
| Endpoint | `mainnet.sol.streamingfast.io:443` (passed with `-e`; the package does not embed it) |
| Sink module | `db_out` |
| Output | `proto:sf.substreams.sink.database.v1.DatabaseChanges` |
| Sink type | `sf.substreams.sink.sql.v1.Service` |
| Engine | `postgres` (enum value 1) |
| `db_out` initial block | `31310775` |
| `db_out` module hash | `f42faf3520cf43c08ff5b9cddd1a04daee60b4b2` |
| Embedded schema | 13,077 bytes, MD5 `44149e4577018ad3a1b3f1c82e8069c2`, copied to `verified/schema.sql` |

Inspected with `substreams` v1.28.0 (`substreams info` on the downloaded bytes, and `substreams info jupiter-dex-substreams@v1.0.0`).

`setup` creates the domain tables from that schema, plus the CDC bookkeeping tables. The cursor table, from `GetCreateCursorQuery` in substreams v1.28.0, is:

```sql
CREATE TABLE cursors (
    id         text PRIMARY KEY,  -- module hash
    cursor     text,
    block_num  bigint,            -- Solana slot
    block_id   text
);
```

`substreams_history` stores the reversible segment. With `--final-blocks-only` the flushed cursor is a finalized slot.

### Tables

| Table | Primary key | What it holds |
| --- | --- | --- |
| `jupiter_swaps` | `id` | One row per swap. `tx_hash`, `program_id`, `slot`, `block_time`, `amount_in`, `amount_out`, `input_mint`, `output_mint`, `user_wallet`, `instruction_type`, `instruction_index`, `quoted_amount`, `amount_source`, `input_stock_ticker`, `output_stock_ticker`, `platform_fee_amount`, `platform_fee_mint`. `created_at` is `DEFAULT NOW()` and is not chain data. |
| `candles` | `(pair_id, interval_seconds, timestamp)` | OHLCV. `open`, `close`, `high`, `low`, `volume_in`, `volume_out`, `trade_count`. |
| `token_pairs` | `pair_id` | Pair volume and swap count. |
| `token_stats` | `mint_address` | Per-mint volume as input and as output. |
| `trader_stats` | `wallet_address` | Per-wallet swaps and volume. |
| `daily_stats` | `date` | Daily swap count and volume. |
| `hourly_stats` | `hour` | Hourly swap count and volume. |
| `program_stats` | `program_id` | Per Jupiter program instruction count and volume. |
| `protocol_metrics` | `protocol` | Protocol-wide totals. |
| `stock_daily_volume` | `(ticker, date)` | xStocks buys, sells, raw share amounts, and `usd_volume_raw` in micro-USD. |

Amounts are `NUMERIC(78,0)` raw token units. Views such as `latest_prices` and `top_traders` are also created. Several views call `NOW()`, so the checkpoint hashes base tables only.

## Sample queries

GraphQL names are PostGraphile 4.14 defaults: table `jupiter_swaps` is `allJupiterSwaps`, and `tx_hash` is `txHash`. `NUMERIC` and `BIGINT` values arrive as strings. `cursors` is omitted from GraphQL (the name collides with PostGraphile's `Cursor` type) and revoked from `query_reader`, so REST does not serve it either. The signer reads it as the table owner.

```graphql
query LatestSwaps {
  allJupiterSwaps(first: 5, orderBy: SLOT_DESC) {
    nodes {
      id
      txHash
      slot
      blockTime
      amountIn
      amountOut
      inputMint
      outputMint
      userWallet
      programId
      instructionType
      inputStockTicker
      outputStockTicker
    }
  }
}
```

```bash
curl -s http://localhost:5000/graphql \
  -H 'content-type: application/json' \
  --data '{"query":"query { allJupiterSwaps(first: 5, orderBy: SLOT_DESC) { nodes { id txHash slot amountIn amountOut inputMint outputMint userWallet } } }"}'
```

PostgREST keeps the SQL names. This is the Seahorn (GRC-008) shape: HTTP access to the SQL tables through a role that can only `SELECT`.

```bash
curl -s 'http://localhost:3000/jupiter_swaps?select=id,tx_hash,slot,block_time,amount_in,amount_out,input_mint,output_mint,user_wallet&order=slot.desc&limit=5'
```

```sql
SELECT id, tx_hash, slot, block_time, amount_in, amount_out,
       input_mint, output_mint, user_wallet
FROM jupiter_swaps
ORDER BY slot DESC
LIMIT 5;
```

`query_reader` has `SELECT` and no write. `authenticator` is the PostgREST login; it `SET ROLE`s to `query_reader` and does not inherit table rights of its own. Grants are default privileges, applied when the sink creates the tables. `api-prep` then revokes `SELECT` on `cursors` and `substreams_history` and marks those tables `@omit` for PostGraphile.

xStocks volume, same columns as `verified/schema.sql`:

```sql
SELECT ticker, date, buy_count, sell_count, shares_bought_raw, shares_sold_raw, usd_volume_raw
FROM stock_daily_volume
ORDER BY date DESC, usd_volume_raw DESC
LIMIT 5;
```

## Signed checkpoint

`checkpoint-signer` reads `cursors` and the domain tables. On each new finalized cursor it hashes every base table, builds a canonical payload, and signs that payload with Ed25519.

Clock columns `created_at` and `updated_at` are left out of the hash. They are `DEFAULT NOW()` and would not match across two Indexers. `cursors` and `substreams_history` are bookkeeping, not domain state.

Canonical payload, UTF-8, table names sorted, trailing newline included:

```text
block_num:390000010
block_id:<solana block id>
module_hash:f42faf3520cf43c08ff5b9cddd1a04daee60b4b2
table:candles:<64 hex chars>
table:jupiter_swaps:<64 hex chars>
```

Each table digest is SHA-256 over rows ordered by primary key. A row is `col=value` pairs in column order, joined by `|`, and every row including the last ends with `\n`. An empty table is SHA-256 of zero bytes (`e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855`). Null is `\N`. Numerics use a canonical decimal (`10.50` and `10.5` hash the same). Text escapes `\`, newline, CR, and `|`.

`GET /checkpoint` returns one object per finalized cursor. [`verified/sample-checkpoint.json`](verified/sample-checkpoint.json) is a complete example: every domain table is empty, so each digest is SHA-256 of zero bytes, and the Ed25519 key is the public demo seed `07` repeated 32 times. It is not a mainnet checkpoint. The offline verifier accepts it:

```bash
node --input-type=module -e 'import {readFileSync} from "node:fs"; import {verifyCheckpoint} from "./scripts/verify-checkpoint.mjs"; const r = verifyCheckpoint(JSON.parse(readFileSync("verified/sample-checkpoint.json","utf8"))); if (!r.ok) process.exit(1); console.log(r);'
```

The file is the response body. All ten table digests are the empty-table hash. `checkpoint_sha256` is `9e11ff7e28de3fb552a9ddc9923168020d0fbbcdf2f59e76a107cdef94b65a99`. The signature and the raw public key (`6kpsY+KcUgq+9VB7Ey7F+ZVHdq6+vnuSQh7qaRRG0iw=`) verify that payload. A live response adds `table_meta` (columns, primary key, row count) and a `verification` blurb. It does not add the demo seed.

Leave `CHECKPOINT_SIGNING_KEY` empty for demo mode. The service writes a PKCS#8 key to its volume on first boot. To pin a key, set a PKCS#8 PEM or a 32-byte seed as 64 hex characters.

Verification recomputes the payload from `block_num`, `block_id`, `module_hash`, and `table_digests`, checks `checkpoint_sha256`, and verifies the signature. It does not need the database:

```bash
node scripts/verify-checkpoint.mjs http://localhost:8080/checkpoint
```

`GET /health` reports the cursor slot, `pg_database_size` in binary megabytes (bytes / 1024²), and the tier:

| `tier_status` | Meaning |
| --- | --- |
| `ok` | Under 80% of `STORAGE_CAP_MB` |
| `warning` | At or above 80% and under the cap |
| `exceeded` | At or over the cap |

`STORAGE_CAP_MB=0` turns the cap off. The signer reports the tier. It does not stop the sink. Stopping or upgrading the tier is the operator action the subscription would gate.

## How this maps to the Horizon RFC

**Who runs what.** The Firehose and the Substreams execution stay with the producer (`mainnet.sol.streamingfast.io:443`). The Indexer runs Postgres, the SQL sink, GraphQL, and REST. That is the split in the diagram. An Indexer can sell Solana SQL without operating a Solana archive.

**How it is paid for.** `STORAGE_CAP_MB` is the subscription tier. A monthly plan or a DIPs balance buys a cap. `/health` is the meter: database bytes against that cap, with a warning before the cap and `exceeded` after it. A heavier plan raises the cap. A lighter plan lowers `START_SLOT` or pauses the sink. Query serving stays on `query_reader`, so subscribers read GraphQL, REST, or SQL and cannot write the sink's tables.

**Phase 1, signed checkpoints.** Each finalized cursor is a checkpoint over `(block_num, block_id, module_hash, table_digests)`, signed by the Indexer's Ed25519 key. A client checks the signature with `scripts/verify-checkpoint.mjs` and pins the public key out of band. The module hash ties the signature to `db_out` of this package (`f42faf3520cf43c08ff5b9cddd1a04daee60b4b2`). A different package will not match `EXPECTED_MODULE_HASH`.

**Phase 2, optimistic disputes.** This demo stops at Phase 1. The dispute object is already the checkpoint: a challenger who runs the same package, the same finalized slot, and the same digest rules either reproduces `table_digests` or posts a mismatch against the signed payload. Two honest Indexers agree because the hash excludes wall-clock columns and orders rows by primary key. A mismatch is the evidence a dispute would bond against.

## Develop the signer

```bash
cd checkpoint-signer
npm ci
npm test
```

Tests cover canonical row hashing, Ed25519 sign and verify, the offline verifier, storage-cap boundaries, and the MD5 of `verified/schema.sql`.

## Layout

```text
docker-compose.yml          postgres, sink-setup, api-prep, sink, graphql, rest, checkpoint-signer
postgres/init/01-roles.sh   query_reader and authenticator
checkpoint-signer/          Ed25519 checkpoint sidecar
scripts/demo-queries.sh
scripts/check-footprint.sh
scripts/verify-checkpoint.mjs
verified/schema.sql         schema embedded in the v1.0.0 spkg
verified/PACKAGE.txt        URL, hash, module hash, cursor DDL
```
