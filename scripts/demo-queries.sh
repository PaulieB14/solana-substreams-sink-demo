#!/usr/bin/env bash
# Sample the four query surfaces: GraphQL, PostgREST, read-only SQL, signed checkpoint.
set -euo pipefail
cd "$(dirname "$0")/.."

if [[ -f .env ]]; then
  set -a
  # shellcheck disable=SC1091
  source .env
  set +a
fi

GQL_URL="${GRAPHQL_URL:-http://localhost:${GRAPHQL_PORT:-5000}/graphql}"
REST_URL="${REST_URL:-http://localhost:${REST_PORT:-3000}}"
CHECKPOINT_URL="${CHECKPOINT_URL:-http://localhost:${CHECKPOINT_PORT:-8080}}"
PGUSER="${POSTGRES_USER:-substreams}"
PGDATABASE="${POSTGRES_DB:-substreams}"
READER_PASSWORD="${QUERY_READER_PASSWORD:-reader}"

section() {
  printf '\n== %s\n' "$1"
}

section "GraphQL  ${GQL_URL}"
curl -fsS "$GQL_URL" \
  -H 'content-type: application/json' \
  --data '{"query":"query LatestSwaps { allJupiterSwaps(first: 5, orderBy: SLOT_DESC) { nodes { id txHash slot blockTime amountIn amountOut inputMint outputMint userWallet programId instructionType inputStockTicker outputStockTicker } } }"}' \
  | python3 -m json.tool

section "PostgREST  ${REST_URL}/jupiter_swaps"
curl -fsS "${REST_URL}/jupiter_swaps?select=id,tx_hash,slot,block_time,amount_in,amount_out,input_mint,output_mint,user_wallet,program_id,instruction_type&order=slot.desc&limit=5" \
  -H 'accept: application/json' \
  | python3 -m json.tool

section "read-only SQL as query_reader"
docker compose exec -T \
  -e "PGPASSWORD=${READER_PASSWORD}" \
  postgres \
  psql -h 127.0.0.1 -U query_reader -d "$PGDATABASE" -v ON_ERROR_STOP=1 \
  -c "SELECT id, tx_hash, slot, block_time, amount_in, amount_out, input_mint, output_mint, user_wallet
      FROM jupiter_swaps
      ORDER BY slot DESC
      LIMIT 5;"

section "read-only role rejects INSERT"
set +e
insert_out="$(docker compose exec -T \
  -e "PGPASSWORD=${READER_PASSWORD}" \
  postgres \
  psql -h 127.0.0.1 -U query_reader -d "$PGDATABASE" -v ON_ERROR_STOP=1 \
  -c "INSERT INTO jupiter_swaps (id, tx_hash, program_id, slot, block_time, amount_in, amount_out) VALUES ('demo', 'demo', 'demo', 0, 0, 0, 0);" 2>&1)"
insert_status=$?
set -e
printf '%s\n' "$insert_out"
if [[ $insert_status -eq 0 ]]; then
  echo "query_reader was able to insert; the sandbox is not in place" >&2
  exit 1
fi
if [[ "$insert_out" != *"permission denied"* ]]; then
  echo "expected permission denied from query_reader" >&2
  exit 1
fi
echo "query_reader INSERT rejected"

section "signed checkpoint  ${CHECKPOINT_URL}/checkpoint"
curl -fsS "${CHECKPOINT_URL}/checkpoint" | python3 -m json.tool
node scripts/verify-checkpoint.mjs "${CHECKPOINT_URL}/checkpoint"

section "health  ${CHECKPOINT_URL}/health"
curl -fsS "${CHECKPOINT_URL}/health" | python3 -m json.tool

echo
echo "GraphiQL: http://localhost:${GRAPHQL_PORT:-5000}/graphiql"
echo "OpenAPI:  ${REST_URL}/"
echo "psql:     PGPASSWORD=${READER_PASSWORD} psql -h localhost -p ${POSTGRES_PORT:-5432} -U query_reader -d ${PGDATABASE}"
echo "owner:    PGPASSWORD=${POSTGRES_PASSWORD:-substreams} psql -h localhost -p ${POSTGRES_PORT:-5432} -U ${PGUSER} -d ${PGDATABASE}"
