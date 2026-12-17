import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { createPublicKey } from "node:crypto";
import { canonicalPayload, checkpointSha256 } from "./checkpoint.js";
import {
  generatePrivateKey,
  loadPrivateKey,
  publicPem,
  rawPublicKey,
  signPayload,
} from "./keys.js";
import { createClient, digestDomainTables, healthBody, readCursor, readDatabaseSizeBytes } from "./state.js";

const port = Number(process.env.PORT || 8080);
const connectionString = process.env.DATABASE_URL;
const capMb = Number(process.env.STORAGE_CAP_MB ?? 1024);
const warnRatio = Number(process.env.STORAGE_WARN_RATIO ?? 0.8);
const pollMs = Number(process.env.CHECKPOINT_POLL_MS || 5000);
const expectedModuleHash = process.env.EXPECTED_MODULE_HASH || "";
const finalityMode = process.env.FINALITY_MODE || "final-blocks-only";
const keyPath = process.env.CHECKPOINT_KEY_PATH || "/data/ed25519.pkcs8.pem";

if (!connectionString) {
  console.error("DATABASE_URL is required");
  process.exit(1);
}

function loadOrCreateKey() {
  if (process.env.CHECKPOINT_SIGNING_KEY && process.env.CHECKPOINT_SIGNING_KEY.trim()) {
    return loadPrivateKey(process.env.CHECKPOINT_SIGNING_KEY);
  }
  try {
    if (fs.existsSync(keyPath)) {
      return loadPrivateKey(fs.readFileSync(keyPath, "utf8"));
    }
    const key = generatePrivateKey();
    fs.mkdirSync(path.dirname(keyPath), { recursive: true });
    fs.writeFileSync(keyPath, key.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
    return key;
  } catch (err) {
    console.warn(`checkpoint key not persisted (${err.message}); using an ephemeral demo key`);
    return generatePrivateKey();
  }
}

const privateKey = loadOrCreateKey();
const publicKey = createPublicKey(privateKey);
const publicKeyRaw = rawPublicKey(publicKey);
const publicKeyPem = publicPem(privateKey);

let client = createClient(connectionString);
let snapshot = {
  cursor: null,
  digests: null,
  meta: null,
  sizeBytes: 0,
  error: null,
  signedAt: null,
};

function isDisconnect(err) {
  return ["ECONNRESET", "ECONNREFUSED", "EPIPE", "57P01", "08006", "08003"].includes(err.code)
    || /connection terminated|client has encountered a connection error/i.test(err.message || "");
}

async function refresh() {
  let sizeBytes = snapshot.sizeBytes || 0;
  let cursor = null;
  let digests = null;
  let meta = null;
  try {
    sizeBytes = await readDatabaseSizeBytes(client);
    cursor = await readCursor(client, expectedModuleHash);
    if (cursor) {
      const sameBlock =
        snapshot.cursor &&
        snapshot.cursor.id === cursor.id &&
        String(snapshot.cursor.block_num) === String(cursor.block_num) &&
        snapshot.cursor.block_id === cursor.block_id &&
        snapshot.digests;
      if (sameBlock) {
        digests = snapshot.digests;
        meta = snapshot.meta;
      } else {
        const hashed = await digestDomainTables(client);
        digests = hashed.digests;
        meta = hashed.meta;
      }
    }
    snapshot = { cursor, digests, meta, sizeBytes, error: null, signedAt: new Date().toISOString() };
  } catch (err) {
    if (isDisconnect(err)) {
      const dead = client;
      client = createClient(connectionString);
      try { await dead.end(); } catch { /* already closed */ }
      try { await client.connect(); } catch { /* next poll retries */ }
    }
    snapshot = {
      cursor,
      digests,
      meta,
      sizeBytes,
      error: err.message,
      signedAt: new Date().toISOString(),
    };
  }
}

function checkpointDocument() {
  if (!snapshot.cursor || !snapshot.digests) return null;
  const blockNum = String(snapshot.cursor.block_num);
  const payload = canonicalPayload({
    blockNum,
    blockId: snapshot.cursor.block_id,
    moduleHash: snapshot.cursor.id,
    tableDigests: snapshot.digests,
  });
  const signature = signPayload(privateKey, payload);
  return {
    block_num: blockNum,
    block_id: snapshot.cursor.block_id,
    slot: Number(blockNum),
    module_hash: snapshot.cursor.id,
    expected_module_hash: expectedModuleHash || null,
    module_hash_match: snapshot.cursor.module_hash_match,
    finality_mode: finalityMode,
    table_digests: snapshot.digests,
    table_meta: snapshot.meta,
    canonical_payload: payload,
    checkpoint_sha256: checkpointSha256(payload),
    signature: signature.toString("base64"),
    public_key: publicKeyRaw.toString("base64"),
    public_key_pem: publicKeyPem,
    algorithm: "Ed25519",
    signed_at: snapshot.signedAt,
    verification: {
      algorithm: "Ed25519",
      message: "UTF-8 bytes of canonical_payload",
      checksum: "SHA-256 of those bytes, hex in checkpoint_sha256",
      public_key: "base64 of the raw 32-byte Ed25519 public key",
      signature: "base64 of the 64-byte Ed25519 signature over the payload bytes",
      digest:
        "Each table digest is SHA-256 of canonical rows ordered by primary key. " +
        "A row is col=value pairs joined by '|', in column order, excluding created_at and updated_at. " +
        "Every row including the last ends with a newline. An empty table is SHA-256 of empty bytes. " +
        "Null is \\N. Integers and numerics use a canonical decimal. Text escapes \\, newline, CR, and |.",
      command: "node scripts/verify-checkpoint.mjs http://localhost:8080/checkpoint",
    },
  };
}

function send(res, status, body) {
  const json = JSON.stringify(body, null, 2);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  res.end(json);
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url || "/", "http://localhost");
  if (req.method !== "GET") {
    send(res, 405, { error: "method not allowed" });
    return;
  }
  if (url.pathname === "/health") {
    const body = healthBody({
      cursor: snapshot.cursor,
      sizeBytes: snapshot.sizeBytes,
      capMb,
      warnRatio,
      expectedModuleHash,
      finalityMode,
      error: snapshot.error,
    });
    send(res, body.status === "error" ? 503 : 200, body);
    return;
  }
  if (url.pathname === "/checkpoint") {
    const doc = checkpointDocument();
    if (!doc) {
      send(res, 503, {
        error: "no finalized cursor yet",
        hint: "The sink writes public.cursors after its first flush. Poll /health.",
      });
      return;
    }
    send(res, 200, doc);
    return;
  }
  send(res, 404, { error: "not found", paths: ["/health", "/checkpoint"] });
});

async function main() {
  await client.connect();
  await refresh();
  setInterval(() => {
    refresh().catch((err) => {
      snapshot = { ...snapshot, error: err.message };
    });
  }, pollMs).unref();
  server.listen(port, "0.0.0.0", () => {
    console.log(`checkpoint-signer listening on :${port}`);
  });
}

function shutdown() {
  server.close(() => {
    client.end().finally(() => process.exit(0));
  });
}

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
