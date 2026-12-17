#!/usr/bin/env node
/**
 * Offline verifier for GET /checkpoint.
 *
 * Recomputes the canonical payload from the published fields, checks
 * checkpoint_sha256, and verifies the Ed25519 signature. It does not contact
 * Postgres. A second indexer disputes a checkpoint by recomputing table
 * digests from its own sink and comparing them to table_digests.
 *
 *   node scripts/verify-checkpoint.mjs
 *   node scripts/verify-checkpoint.mjs http://localhost:8080/checkpoint
 */

import { createHash, createPublicKey, verify } from "node:crypto";
import { pathToFileURL } from "node:url";

const SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

export function canonicalDecimal(raw) {
  let s = String(raw);
  let neg = false;
  if (s.startsWith("-")) {
    neg = true;
    s = s.slice(1);
  }
  if (!/^\d+(\.\d+)?$/.test(s)) throw new Error(`not a decimal: ${raw}`);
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

export function canonicalPayload({ blockNum, blockId, moduleHash, tableDigests }) {
  const lines = [
    `block_num:${canonicalDecimal(String(blockNum))}`,
    `block_id:${escapeText(blockId)}`,
    `module_hash:${escapeText(moduleHash)}`,
  ];
  for (const name of Object.keys(tableDigests).sort()) {
    const digest = tableDigests[name];
    if (!/^[0-9a-f]{64}$/.test(digest)) {
      throw new Error(`table digest for ${name} is not 64 hex chars`);
    }
    lines.push(`table:${name}:${digest}`);
  }
  return `${lines.join("\n")}\n`;
}

export function publicKeyFromRaw(raw) {
  if (raw.length !== 32) throw new Error("public key must be 32 bytes");
  return createPublicKey({
    key: Buffer.concat([SPKI_PREFIX, raw]),
    format: "der",
    type: "spki",
  });
}

export function verifyCheckpoint(doc) {
  try {
    if (!doc || typeof doc !== "object") return { ok: false, reason: "checkpoint is not an object" };
    const payload = canonicalPayload({
      blockNum: doc.block_num,
      blockId: doc.block_id,
      moduleHash: doc.module_hash,
      tableDigests: doc.table_digests || {},
    });
    if (doc.canonical_payload !== payload) {
      return { ok: false, reason: "canonical_payload does not match block_num, block_id, module_hash, and table_digests" };
    }
    const checksum = createHash("sha256").update(Buffer.from(payload, "utf8")).digest("hex");
    if (doc.checkpoint_sha256 !== checksum) {
      return { ok: false, reason: "checkpoint_sha256 does not match the canonical payload" };
    }
    const publicKey = publicKeyFromRaw(Buffer.from(doc.public_key, "base64"));
    const signature = Buffer.from(doc.signature, "base64");
    const ok = verify(null, Buffer.from(payload, "utf8"), publicKey, signature);
    if (!ok) return { ok: false, reason: "Ed25519 signature verification failed" };
    return { ok: true, checkpoint_sha256: checksum, block_num: doc.block_num, module_hash: doc.module_hash };
  } catch (err) {
    return { ok: false, reason: err.message };
  }
}

function isDirectRun() {
  const entry = process.argv[1];
  return Boolean(entry) && import.meta.url === pathToFileURL(entry).href;
}

async function main() {
  const url = process.argv[2] || process.env.CHECKPOINT_URL || "http://localhost:8080/checkpoint";
  const response = await fetch(url);
  const doc = await response.json();
  if (!response.ok) {
    console.error(`GET ${url} returned ${response.status}`);
    console.error(JSON.stringify(doc, null, 2));
    process.exit(1);
  }
  const result = verifyCheckpoint(doc);
  if (!result.ok) {
    console.error(`invalid checkpoint: ${result.reason}`);
    process.exit(1);
  }
  console.log("checkpoint signature valid");
  console.log(`block_num: ${result.block_num}`);
  console.log(`module_hash: ${result.module_hash}`);
  console.log(`checkpoint_sha256: ${result.checkpoint_sha256}`);
}

if (isDirectRun()) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
