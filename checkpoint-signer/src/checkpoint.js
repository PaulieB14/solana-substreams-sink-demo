import { createHash } from "node:crypto";

/** Sink-local clock columns. They are DEFAULT NOW() and are not chain data. */
export const CLOCK_COLUMNS = ["created_at", "updated_at"];

/** Bookkeeping tables created by `substreams sink postgres setup`, not domain state. */
export const SYSTEM_TABLES = ["cursors", "substreams_history"];

export const EMPTY_DIGEST =
  "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

export function sha256Hex(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

export function canonicalDecimal(raw) {
  let s = String(raw);
  let neg = false;
  if (s.startsWith("-")) {
    neg = true;
    s = s.slice(1);
  }
  if (!/^\d+(\.\d+)?$/.test(s)) {
    throw new Error(`not a canonical decimal: ${raw}`);
  }
  const [ip, fp] = s.split(".");
  const i = ip.replace(/^0+(?=\d)/, "");
  const f = fp === undefined ? "" : fp.replace(/0+$/, "");
  if (i === "0" && f === "") neg = false;
  const body = f ? `${i}.${f}` : i;
  return neg ? `-${body}` : body;
}

export function escapeText(value) {
  return String(value)
    .replace(/\\/g, "\\\\")
    .replace(/\n/g, "\\n")
    .replace(/\r/g, "\\r")
    .replace(/\|/g, "\\|");
}

export function encodeValue(value) {
  if (value === null || value === undefined) return "\\N";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "bigint") return canonicalDecimal(value.toString());
  if (typeof value === "number") {
    if (!Number.isFinite(value) || !Number.isInteger(value)) {
      throw new Error(`refusing non-integer number ${value}`);
    }
    return canonicalDecimal(String(value));
  }
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "string") {
    if (/^-?\d+(\.\d+)?$/.test(value)) return canonicalDecimal(value);
    return escapeText(value);
  }
  if (Buffer.isBuffer(value)) return `\\x${value.toString("hex")}`;
  throw new Error(`unsupported digest value type ${typeof value}`);
}

export function canonicalRow(columns, values) {
  if (columns.length !== values.length) {
    throw new Error(`column/value length mismatch (${columns.length} vs ${values.length})`);
  }
  return columns.map((column, i) => `${column}=${encodeValue(values[i])}`).join("|");
}

/**
 * SHA-256 of the ordered canonical rows. Each row is one line terminated by
 * `\n`, including the last row. An empty table hashes to SHA-256("").
 * Callers must pass rows already ordered by primary key.
 */
export function tableDigest(columns, rows) {
  const hash = createHash("sha256");
  for (const values of rows) {
    hash.update(canonicalRow(columns, values));
    hash.update("\n");
  }
  return hash.digest("hex");
}

export function quoteIdent(name) {
  if (!/^[a-z_][a-z0-9_]*$/.test(name)) {
    throw new Error(`refusing identifier ${name}`);
  }
  return `"${name}"`;
}

export function orderBySql(pkColumns) {
  if (pkColumns.length === 0) {
    throw new Error("table digest requires a primary key");
  }
  return pkColumns.map(quoteIdent).join(", ");
}

/**
 * Canonical checkpoint message. Field order is fixed. Table lines are sorted
 * by table name. The trailing newline is part of the signed bytes.
 */
export function canonicalPayload({ blockNum, blockId, moduleHash, tableDigests }) {
  if (blockNum === null || blockNum === undefined || blockNum === "") {
    throw new Error("block_num is required");
  }
  if (!blockId) throw new Error("block_id is required");
  if (!moduleHash) throw new Error("module_hash is required");
  const lines = [
    `block_num:${canonicalDecimal(String(blockNum))}`,
    `block_id:${escapeText(blockId)}`,
    `module_hash:${escapeText(moduleHash)}`,
  ];
  const names = Object.keys(tableDigests).sort();
  for (const name of names) {
    const digest = tableDigests[name];
    if (!/^[0-9a-f]{64}$/.test(digest)) {
      throw new Error(`table digest for ${name} is not 64 hex chars`);
    }
    lines.push(`table:${name}:${digest}`);
  }
  return `${lines.join("\n")}\n`;
}

export function checkpointSha256(payload) {
  return sha256Hex(Buffer.from(payload, "utf8"));
}

/**
 * Storage tier against STORAGE_CAP_MB.
 * Sizes are binary megabytes: pg_database_size bytes / 1024^2.
 * capMb <= 0 disables the cap (status stays "ok").
 */
export function storageTier(sizeBytes, capMb, warnRatio = 0.8) {
  const bytes = Number(sizeBytes);
  if (!Number.isFinite(bytes) || bytes < 0) {
    throw new Error("sizeBytes must be a non-negative finite number");
  }
  const cap = Number(capMb);
  if (!Number.isFinite(cap)) throw new Error("capMb must be a finite number");
  const ratio = Number(warnRatio);
  if (!Number.isFinite(ratio) || ratio <= 0 || ratio >= 1) {
    throw new Error("warnRatio must be between 0 and 1");
  }
  const dbSizeMb = bytes / (1024 * 1024);
  const round = (n) => Math.round(n * 1000) / 1000;
  if (cap <= 0) {
    return {
      db_size_mb: round(dbSizeMb),
      storage_cap_mb: cap,
      usage_ratio: null,
      tier_status: "ok",
      cap_enforced: false,
    };
  }
  const usage = dbSizeMb / cap;
  let tierStatus = "ok";
  if (dbSizeMb >= cap) tierStatus = "exceeded";
  else if (usage >= ratio) tierStatus = "warning";
  return {
    db_size_mb: round(dbSizeMb),
    storage_cap_mb: cap,
    usage_ratio: Math.round(usage * 1e6) / 1e6,
    tier_status: tierStatus,
    cap_enforced: true,
  };
}
