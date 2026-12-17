import {
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign,
  verify,
} from "node:crypto";

const PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");
const SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

export function privateKeyFromSeed(seed) {
  if (!Buffer.isBuffer(seed) || seed.length !== 32) {
    throw new Error("Ed25519 seed must be 32 bytes");
  }
  return createPrivateKey({
    key: Buffer.concat([PKCS8_PREFIX, seed]),
    format: "der",
    type: "pkcs8",
  });
}

export function rawPublicKey(key) {
  const publicKey = key.type === "private" ? createPublicKey(key) : key;
  const der = publicKey.export({ format: "der", type: "spki" });
  if (der.length !== SPKI_PREFIX.length + 32 || !der.subarray(0, SPKI_PREFIX.length).equals(SPKI_PREFIX)) {
    throw new Error("unexpected Ed25519 SPKI encoding");
  }
  return der.subarray(SPKI_PREFIX.length);
}

export function publicKeyFromRaw(raw) {
  const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
  if (buf.length !== 32) throw new Error("Ed25519 public key must be 32 bytes");
  return createPublicKey({
    key: Buffer.concat([SPKI_PREFIX, buf]),
    format: "der",
    type: "spki",
  });
}

export function loadPrivateKey(material) {
  const text = String(material).trim();
  if (text.includes("BEGIN")) {
    return createPrivateKey(text);
  }
  if (/^[0-9a-fA-F]{64}$/.test(text)) {
    return privateKeyFromSeed(Buffer.from(text, "hex"));
  }
  throw new Error("CHECKPOINT_SIGNING_KEY must be a PKCS#8 PEM or a 64-char hex seed");
}

export function generatePrivateKey() {
  return generateKeyPairSync("ed25519").privateKey;
}

export function publicPem(privateKey) {
  return createPublicKey(privateKey).export({ type: "spki", format: "pem" });
}

export function signPayload(privateKey, payload) {
  const message = Buffer.isBuffer(payload) ? payload : Buffer.from(payload, "utf8");
  return sign(null, message, privateKey);
}

export function verifyPayload(key, payload, signature) {
  const message = Buffer.isBuffer(payload) ? payload : Buffer.from(payload, "utf8");
  const sig = Buffer.isBuffer(signature) ? signature : Buffer.from(signature);
  const publicKey = key && key.type === "private" ? createPublicKey(key) : key;
  return verify(null, message, publicKey, sig);
}
