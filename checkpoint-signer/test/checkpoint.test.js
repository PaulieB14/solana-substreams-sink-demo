import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  EMPTY_DIGEST,
  canonicalDecimal,
  canonicalPayload,
  canonicalRow,
  checkpointSha256,
  encodeValue,
  orderBySql,
  storageTier,
  tableDigest,
} from "../src/checkpoint.js";
import {
  generatePrivateKey,
  loadPrivateKey,
  privateKeyFromSeed,
  publicKeyFromRaw,
  rawPublicKey,
  signPayload,
  verifyPayload,
} from "../src/keys.js";
import { healthBody } from "../src/state.js";
import { canonicalPayload as verifierPayload, verifyCheckpoint } from "../../scripts/verify-checkpoint.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));

test("canonical decimals strip scale and leading zeros", () => {
  assert.equal(canonicalDecimal("0"), "0");
  assert.equal(canonicalDecimal("-0"), "0");
  assert.equal(canonicalDecimal("0.0"), "0");
  assert.equal(canonicalDecimal("-0.00"), "0");
  assert.equal(canonicalDecimal("10.50"), "10.5");
  assert.equal(canonicalDecimal("10.00"), "10");
  assert.equal(canonicalDecimal("-10.50"), "-10.5");
  assert.equal(canonicalDecimal("007"), "7");
  assert.equal(canonicalDecimal("0.10"), "0.1");
  assert.equal(encodeValue("10.50"), "10.5");
  assert.equal(encodeValue(null), "\\N");
  assert.equal(encodeValue("a|b\n"), "a\\|b\\n");
});

test("table digest is deterministic and changes when a row changes", () => {
  const columns = ["id", "amount_in"];
  const rows = [
    ["a", "10.00"],
    ["b", "2"],
  ];
  const first = tableDigest(columns, rows);
  const second = tableDigest(columns, rows.map((row) => [...row]));
  assert.equal(first, second);
  assert.equal(first, tableDigest(columns, [
    ["a", "10"],
    ["b", "2.0"],
  ]));
  assert.notEqual(first, tableDigest(columns, [
    ["b", "2"],
    ["a", "10"],
  ]));
  assert.notEqual(first, tableDigest(columns, [
    ["a", "11"],
    ["b", "2"],
  ]));
  assert.equal(tableDigest(columns, []), EMPTY_DIGEST);
  assert.equal(EMPTY_DIGEST, createHash("sha256").update("").digest("hex"));
});

test("canonical payload sorts tables and matches the verifier", () => {
  const fields = {
    blockNum: "390000010",
    blockId: "block:abc|def",
    moduleHash: "f42faf3520cf43c08ff5b9cddd1a04daee60b4b2",
    tableDigests: {
      token_stats: EMPTY_DIGEST,
      jupiter_swaps: "a".repeat(64),
    },
  };
  const payload = canonicalPayload(fields);
  assert.equal(payload, verifierPayload(fields));
  assert.ok(payload.indexOf("table:jupiter_swaps:") < payload.indexOf("table:token_stats:"));
  assert.ok(payload.endsWith("\n"));
  assert.equal(checkpointSha256(payload), createHash("sha256").update(payload).digest("hex"));
  assert.throws(() => canonicalPayload({ ...fields, blockId: "" }));
});

test("primary key order is quoted and stable", () => {
  assert.equal(orderBySql(["pair_id", "interval_seconds", "timestamp"]), `"pair_id", "interval_seconds", "timestamp"`);
  assert.throws(() => orderBySql(["slot;drop"]));
});

test("Ed25519 sign and verify round-trips, and a tampered payload fails", () => {
  const key = generatePrivateKey();
  const payload = canonicalPayload({
    blockNum: 42,
    blockId: "bid",
    moduleHash: "abc",
    tableDigests: { jupiter_swaps: EMPTY_DIGEST },
  });
  const signature = signPayload(key, payload);
  assert.equal(signature.length, 64);
  assert.equal(verifyPayload(key, payload, signature), true);
  assert.equal(verifyPayload(key, `${payload}x`, signature), false);

  const raw = rawPublicKey(key);
  const again = publicKeyFromRaw(raw);
  assert.equal(verifyPayload(again, payload, signature), true);

  const seed = Buffer.alloc(32, 7);
  const fromSeed = privateKeyFromSeed(seed);
  const loaded = loadPrivateKey(seed.toString("hex"));
  const message = Buffer.from("horizon");
  const sig = signPayload(fromSeed, message);
  assert.equal(verifyPayload(loaded, message, sig), true);

  const pem = fromSeed.export({ type: "pkcs8", format: "pem" });
  const fromPem = loadPrivateKey(pem);
  assert.equal(verifyPayload(fromPem, message, sig), true);
});

test("offline verifier accepts a signed checkpoint and rejects a bad signature", () => {
  const key = generatePrivateKey();
  const payload = canonicalPayload({
    blockNum: "100",
    blockId: "So11111111111111111111111111111111111111112",
    moduleHash: "f42faf3520cf43c08ff5b9cddd1a04daee60b4b2",
    tableDigests: { candles: EMPTY_DIGEST, jupiter_swaps: "ab".repeat(32) },
  });
  const signature = signPayload(key, payload);
  const doc = {
    block_num: "100",
    block_id: "So11111111111111111111111111111111111111112",
    module_hash: "f42faf3520cf43c08ff5b9cddd1a04daee60b4b2",
    table_digests: { jupiter_swaps: "ab".repeat(32), candles: EMPTY_DIGEST },
    canonical_payload: payload,
    checkpoint_sha256: checkpointSha256(payload),
    signature: signature.toString("base64"),
    public_key: rawPublicKey(key).toString("base64"),
  };
  assert.equal(verifyCheckpoint(doc).ok, true);

  const tampered = { ...doc, block_num: "101" };
  const bad = verifyCheckpoint(tampered);
  assert.equal(bad.ok, false);
  assert.match(bad.reason, /canonical_payload/);

  const flipped = { ...doc, signature: Buffer.alloc(64, 1).toString("base64") };
  assert.equal(verifyCheckpoint(flipped).ok, false);
});

test("storage cap health crosses warning and exceeded", () => {
  const cap = 1024;
  const mb = 1024 * 1024;
  assert.equal(storageTier(0, cap).tier_status, "ok");
  assert.equal(storageTier(0, cap).db_size_mb, 0);
  assert.equal(storageTier(Math.floor(0.8 * cap * mb) - 1, cap).tier_status, "ok");
  assert.equal(storageTier(0.8 * cap * mb, cap).tier_status, "warning");
  assert.equal(storageTier(cap * mb - 1, cap).tier_status, "warning");
  assert.equal(storageTier(cap * mb, cap).tier_status, "exceeded");
  assert.equal(storageTier(cap * mb + mb, cap).tier_status, "exceeded");
  assert.equal(storageTier(mb, 0).cap_enforced, false);
  assert.equal(storageTier(mb, 0).tier_status, "ok");

  const health = healthBody({
    cursor: {
      id: "f42faf3520cf43c08ff5b9cddd1a04daee60b4b2",
      block_num: "390000010",
      block_id: "bid",
      module_hash_match: true,
    },
    sizeBytes: 0.9 * cap * mb,
    capMb: cap,
    warnRatio: 0.8,
    expectedModuleHash: "f42faf3520cf43c08ff5b9cddd1a04daee60b4b2",
    finalityMode: "final-blocks-only",
  });
  assert.equal(health.tier_status, "warning");
  assert.equal(health.slot, 390000010);
  assert.equal(health.module_hash_match, true);
  assert.equal(health.db_size_mb, 921.6);
  assert.equal(health.status, "ok");

  const syncing = healthBody({
    cursor: null,
    sizeBytes: 0,
    capMb: cap,
    warnRatio: 0.8,
    expectedModuleHash: "abc",
    finalityMode: "final-blocks-only",
  });
  assert.equal(syncing.status, "syncing");
  assert.equal(syncing.slot, null);
  assert.equal(syncing.tier_status, "ok");
});

test("sample checkpoint file verifies offline", async () => {
  const { readFileSync } = await import("node:fs");
  const doc = JSON.parse(readFileSync(path.join(here, "../../verified/sample-checkpoint.json"), "utf8"));
  const result = verifyCheckpoint(doc);
  assert.equal(result.ok, true);
  assert.equal(result.checkpoint_sha256, "9e11ff7e28de3fb552a9ddc9923168020d0fbbcdf2f59e76a107cdef94b65a99");
  assert.equal(doc.module_hash, "f42faf3520cf43c08ff5b9cddd1a04daee60b4b2");
});

test("verified schema bytes match the spkg embedded schema", () => {
  const bytes = readFileSync(path.join(here, "../../verified/schema.sql"));
  assert.equal(bytes.length, 13077);
  assert.equal(createHash("md5").update(bytes).digest("hex"), "44149e4577018ad3a1b3f1c82e8069c2");
  const text = bytes.toString("utf8");
  for (const table of [
    "jupiter_swaps",
    "candles",
    "token_pairs",
    "token_stats",
    "trader_stats",
    "daily_stats",
    "hourly_stats",
    "program_stats",
    "protocol_metrics",
    "stock_daily_volume",
  ]) {
    assert.match(text, new RegExp(`CREATE TABLE IF NOT EXISTS ${table} \\(`));
  }
  assert.match(text, /id VARCHAR\(256\) PRIMARY KEY/);
  assert.match(text, /tx_hash VARCHAR\(88\) NOT NULL/);
  assert.match(text, /PRIMARY KEY \(ticker, date\)/);
});
