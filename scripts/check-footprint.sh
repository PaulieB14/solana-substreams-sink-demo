#!/usr/bin/env bash
# Container CPU/RAM and Postgres size against STORAGE_CAP_MB.
set -euo pipefail
cd "$(dirname "$0")/.."

if [[ -f .env ]]; then
  set -a
  # shellcheck disable=SC1091
  source .env
  set +a
fi

CAP_MB="${STORAGE_CAP_MB:-1024}"
PGUSER="${POSTGRES_USER:-substreams}"
PGDATABASE="${POSTGRES_DB:-substreams}"

echo "== container CPU and memory"
docker compose stats --no-stream --format 'table {{.Name}}\t{{.CPUPerc}}\t{{.MemUsage}}\t{{.MemPerc}}'

echo
echo "== Postgres database size vs storage cap (${CAP_MB} MB, 1024^2 bytes)"
bytes="$(docker compose exec -T postgres \
  psql -U "$PGUSER" -d "$PGDATABASE" -tA -c "SELECT pg_database_size(current_database());")"
bytes="$(echo "$bytes" | tr -d '[:space:]')"
python3 - "$bytes" "$CAP_MB" <<'PY'
import sys
size = int(sys.argv[1])
cap = float(sys.argv[2])
mb = size / (1024 * 1024)
print(f"bytes:          {size}")
print(f"db_size_mb:     {mb:.3f}")
print(f"storage_cap_mb: {cap:.3f}")
if cap <= 0:
    print("tier_status:    ok (cap disabled)")
else:
    usage = mb / cap
    if mb >= cap:
        status = "exceeded"
    elif usage >= 0.8:
        status = "warning"
    else:
        status = "ok"
    print(f"usage_ratio:    {usage:.6f}")
    print(f"tier_status:    {status}")
PY
