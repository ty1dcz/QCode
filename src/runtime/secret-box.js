// Zero-dependency AES-256-GCM secret encryption helper for persisted credentials.
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

export const SEALED_PREFIX = 'enc:v1:';

const ALGORITHM = 'aes-256-gcm';
const KEY_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const HEX_KEY_RE = /^[0-9a-fA-F]{64}$/;
const STRICT_BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const UNPAD_BASE64_KEY_RE = /^[A-Za-z0-9+/]{43}$/;

/**
 * Decode a strict standard base64 string, returning null on invalid characters or padding.
 * @param {string} value
 * @returns {Buffer | null}
 */
function decodeStrictBase64(value) {
  if (typeof value !== 'string') return null;
  if (value.length === 0) return Buffer.alloc(0);
  if (!STRICT_BASE64_RE.test(value)) return null;
  const decoded = Buffer.from(value, 'base64');
  return decoded.toString('base64') === value ? decoded : null;
}

/**
 * Resolve and validate a 32-byte master key from an explicit value or `process.env.Q_MASTER_KEY`.
 * Accepts either 64-char hex or standard base64 encoding of exactly 32 bytes.
 * @param {string} [masterKey]
 * @returns {Buffer | null}
 */
function resolveMasterKey(masterKey) {
  const raw = masterKey === undefined ? process.env.Q_MASTER_KEY : masterKey;
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  if (HEX_KEY_RE.test(trimmed)) {
    return Buffer.from(trimmed, 'hex');
  }

  const padded = decodeStrictBase64(trimmed);
  if (padded && padded.length === KEY_BYTES) {
    return padded;
  }

  if (UNPAD_BASE64_KEY_RE.test(trimmed)) {
    const unpadded = Buffer.from(trimmed, 'base64');
    if (unpadded.length === KEY_BYTES && unpadded.toString('base64').slice(0, 43) === trimmed) {
      return unpadded;
    }
  }

  return null;
}

/**
 * Check whether `masterKey` (or `process.env.Q_MASTER_KEY`) decodes to a valid 32-byte key.
 * @param {string} [masterKey]
 * @returns {boolean}
 */
export function hasMasterKey(masterKey) {
  return resolveMasterKey(masterKey) !== null;
}

/**
 * Check whether a stored value carries the sealed envelope prefix.
 * @param {unknown} value
 * @returns {boolean}
 */
export function isSealed(value) {
  return typeof value === 'string' && value.startsWith(SEALED_PREFIX);
}

/**
 * Encrypt a plaintext secret with AES-256-GCM.
 * - Empty or non-string values return `''`.
 * - Already-sealed values are returned unchanged (idempotent).
 * - When no valid master key is configured, returns `plain` unchanged.
 * @param {unknown} plain
 * @param {string} [masterKey]
 * @returns {string}
 */
export function sealSecret(plain, masterKey) {
  if (typeof plain !== 'string' || !plain) return '';
  if (isSealed(plain)) return plain;

  const key = resolveMasterKey(masterKey);
  if (!key) return plain;

  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv(ALGORITHM, key, iv, { authTagLength: TAG_BYTES });
  const ciphertext = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return `${SEALED_PREFIX}${iv.toString('base64')}:${authTag.toString('base64')}:${ciphertext.toString('base64')}`;
}

/**
 * Decrypt a sealed secret envelope.
 * - Empty or non-string values return `''`.
 * - Unsealed values are returned unchanged (legacy plaintext compatibility).
 * - Missing/invalid master key, malformed envelopes, or GCM auth failures return `''`.
 * @param {unknown} stored
 * @param {string} [masterKey]
 * @returns {string}
 */
export function openSecret(stored, masterKey) {
  if (typeof stored !== 'string' || !stored) return '';
  if (!isSealed(stored)) return stored;

  const key = resolveMasterKey(masterKey);
  if (!key) return '';

  const body = stored.slice(SEALED_PREFIX.length);
  const parts = body.split(':');
  if (parts.length !== 3) return '';

  const [ivB64, tagB64, ctB64] = parts;
  const iv = decodeStrictBase64(ivB64);
  const authTag = decodeStrictBase64(tagB64);
  const ciphertext = decodeStrictBase64(ctB64);
  if (!iv || iv.length !== IV_BYTES || !authTag || authTag.length !== TAG_BYTES || !ciphertext) {
    return '';
  }

  try {
    const decipher = createDecipheriv(ALGORITHM, key, iv, { authTagLength: TAG_BYTES });
    decipher.setAuthTag(authTag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
  } catch {
    return '';
  }
}

/**
 * Seal every string value in a `{ KEY: VALUE }` map.
 * @param {Record<string, string> | null | undefined} mapObj
 * @param {string} [masterKey]
 * @returns {Record<string, string>}
 */
export function sealStringMap(mapObj, masterKey) {
  if (!mapObj || typeof mapObj !== 'object' || Array.isArray(mapObj)) return {};
  /** @type {Record<string, string>} */
  const out = {};
  for (const [key, value] of Object.entries(mapObj)) {
    if (typeof value !== 'string') continue;
    out[key] = sealSecret(value, masterKey);
  }
  return out;
}

/**
 * Open every string value in a `{ KEY: VALUE }` map.
 * @param {Record<string, string> | null | undefined} mapObj
 * @param {string} [masterKey]
 * @returns {Record<string, string>}
 */
export function openStringMap(mapObj, masterKey) {
  if (!mapObj || typeof mapObj !== 'object' || Array.isArray(mapObj)) return {};
  /** @type {Record<string, string>} */
  const out = {};
  for (const [key, value] of Object.entries(mapObj)) {
    if (typeof value !== 'string') continue;
    out[key] = openSecret(value, masterKey);
  }
  return out;
}
