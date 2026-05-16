// E4 — End-to-end media encryption (SFrame-style).
//
// ## What this is
//
// Per-frame encryption of encoded video/audio frames so the SFU only
// ever sees ciphertext. The receiver decrypts client-side before
// handing the frame to the decoder. Industry standard mechanism;
// what Whereby, Daily, Signal Calls, Zoom (E2EE mode) all do.
//
// We don't fully implement RFC 9605 SFrame — that spec includes MLS
// for group key agreement which is multi-week work. We implement the
// frame-encryption half on top of our existing room-key infrastructure
// (E2E chat already establishes a per-room AES-GCM key via ECDH key
// bundle exchange). Future migration to full SFrame is additive: bump
// the version byte in the frame header and switch key agreement.
//
// ## Frame format (v1)
//
//   [version:1 = 0x01]
//   [kid:1     = 0x00]                   key id; reserved for rotation
//   [ctr:8]                              big-endian per-sender counter
//   [ciphertext + 16-byte AES-GCM tag]   encrypted payload
//
// IV = 12 bytes: 4 bytes of zero || 8 bytes of ctr (big-endian).
// AAD = empty (binding to sender is via per-sender key derivation).
//
// ## Per-sender keys
//
// Each participant derives THEIR OWN media key from the shared room
// key via HKDF with the participantId as info:
//
//   senderKey = HKDF(roomKey, salt='2stars-sframe-v1',
//                    info=`media-${participantId}`, length=32)
//
// This means:
//   - Each sender's frames use a key only they (and the receivers
//     who derive it) hold.
//   - Counter uniqueness only needs to be enforced PER SENDER — no
//     coordination required between senders to avoid IV collisions.
//   - A receiver knows which sender's key to derive from the
//     producer's participantId, which is already in the
//     mediasoup-client consumer info.
//
// ## What this DOESN'T do (deferred — call out in B-deploy or follow-up)
//
//   - Key rotation when membership changes. v1 keeps the key for the
//     lifetime of the room; if a participant leaves, they could still
//     decrypt subsequent media if they kept a recording. Real SFrame
//     uses MLS to rotate; deferred to E4.1.
//   - Replay protection on the receiver. The 8-byte counter is per-
//     sender so duplicates are detectable, but we don't reject them
//     yet — the GCM tag's integrity check catches tampering. Strict
//     replay detection is E4.2.
//   - Audio level header obfuscation. RTP header extensions (level,
//     etc.) still leak metadata to the SFU. Deferred to E4.3.

const enc = new TextEncoder();

const SFRAME_VERSION = 0x01;
const HEADER_SIZE = 1 /* version */ + 1 /* kid */ + 8 /* ctr */;
const TAG_SIZE = 16; // AES-GCM auth tag, embedded by WebCrypto

// Per-process default salt. Operators may override via the room
// configuration if they want to break key derivation continuity
// across versions of the SDK (e.g., a customer-mandated rotation).
const DEFAULT_SALT = enc.encode('2stars-sframe-v1');

/**
 * Derive a sender-specific 256-bit AES-GCM key from the shared room
 * key + the sender's participantId.
 *
 * Both sides (sender + every receiver) compute this independently and
 * deterministically — no key transport needed beyond the room key
 * itself, which the existing E2E chat key bundle already establishes.
 */
async function deriveSenderKey(roomKey, participantId, { salt = DEFAULT_SALT } = {}) {
  if (!participantId || typeof participantId !== 'string') {
    throw new Error('deriveSenderKey: participantId required');
  }
  // Export room key as raw bytes so we can run HKDF over it. (WebCrypto
  // requires the key passed to deriveBits be importable as 'HKDF';
  // AES-GCM keys aren't, so we extract + re-import.)
  const rawRoom = await crypto.subtle.exportKey('raw', roomKey);
  const hkdfKey = await crypto.subtle.importKey('raw', rawRoom, 'HKDF', false, ['deriveBits']);
  const info = enc.encode(`media-${participantId}`);
  const bits = await crypto.subtle.deriveBits(
    { name: 'HKDF', hash: 'SHA-256', salt, info },
    hkdfKey,
    256,
  );
  return crypto.subtle.importKey('raw', bits, 'AES-GCM', false, ['encrypt', 'decrypt']);
}

function _ivFromCounter(ctr) {
  // 96-bit IV: 4 zero bytes || 8 bytes big-endian counter.
  // Using a 64-bit counter buys us 2^64 frames per (key, sender) before
  // wrap-around — at 30fps that's ~19 billion years.
  const iv = new Uint8Array(12);
  // Use BigInt for the high bytes; JS Number safely holds 2^53.
  const hi = Number((ctr >> 32n) & 0xFFFFFFFFn);
  const lo = Number(ctr & 0xFFFFFFFFn);
  // Write big-endian high 32 then low 32 into bytes 4..11.
  iv[4]  = (hi >>> 24) & 0xFF;
  iv[5]  = (hi >>> 16) & 0xFF;
  iv[6]  = (hi >>> 8)  & 0xFF;
  iv[7]  = hi & 0xFF;
  iv[8]  = (lo >>> 24) & 0xFF;
  iv[9]  = (lo >>> 16) & 0xFF;
  iv[10] = (lo >>> 8)  & 0xFF;
  iv[11] = lo & 0xFF;
  return iv;
}

function _counterFromHeader(headerBytes) {
  // Read bytes 2..9 as big-endian 64-bit unsigned (BigInt).
  let ctr = 0n;
  for (let i = 2; i < 10; i++) {
    ctr = (ctr << 8n) | BigInt(headerBytes[i]);
  }
  return ctr;
}

/**
 * Encrypt one encoded frame. Returns a new Uint8Array containing
 * [header || ciphertext || tag]. `frameBytes` is the original
 * encoded media bytes (codec output).
 *
 * `state` is the per-sender mutable counter — pass the same object
 * across frames so the counter monotonically increases. The caller
 * is responsible for constructing it once per sender:
 *
 *   const state = { counter: 0n };
 */
async function encryptFrame(senderKey, frameBytes, state) {
  if (!state || typeof state.counter !== 'bigint') {
    throw new Error('encryptFrame: state.counter must be a BigInt');
  }
  const ctr = state.counter;
  state.counter = ctr + 1n;
  const iv = _ivFromCounter(ctr);
  const ct = new Uint8Array(await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, tagLength: TAG_SIZE * 8 },
    senderKey,
    frameBytes,
  ));
  const out = new Uint8Array(HEADER_SIZE + ct.byteLength);
  out[0] = SFRAME_VERSION;
  out[1] = 0x00; // kid
  out.set(iv.slice(4), 2); // ctr bytes
  out.set(ct, HEADER_SIZE);
  return out;
}

/**
 * Decrypt one encrypted frame produced by `encryptFrame`. Returns the
 * original frame bytes. Throws if:
 *   - Frame is too short to contain a valid header
 *   - Version byte is unrecognised (caller should drop the frame)
 *   - GCM authentication fails (tampered, wrong key, or wrong sender)
 */
async function decryptFrame(senderKey, encryptedBytes) {
  if (!(encryptedBytes instanceof Uint8Array)) {
    encryptedBytes = new Uint8Array(encryptedBytes);
  }
  if (encryptedBytes.byteLength < HEADER_SIZE + TAG_SIZE) {
    throw new Error('decryptFrame: frame too short');
  }
  const version = encryptedBytes[0];
  if (version !== SFRAME_VERSION) {
    throw new Error(`decryptFrame: unsupported version 0x${version.toString(16)}`);
  }
  // KID at byte 1 is reserved for future rotation; v1 ignores.
  const ctr = _counterFromHeader(encryptedBytes);
  const iv = _ivFromCounter(ctr);
  const ct = encryptedBytes.subarray(HEADER_SIZE);
  const plain = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv, tagLength: TAG_SIZE * 8 },
    senderKey,
    ct,
  );
  return new Uint8Array(plain);
}

/**
 * Construct a fresh per-sender counter state. Use one per (sender,
 * key) — sharing across keys risks IV reuse if the key rotates while
 * the counter persists.
 */
function newCounterState() {
  return { counter: 0n };
}

export {
  SFRAME_VERSION,
  HEADER_SIZE,
  TAG_SIZE,
  deriveSenderKey,
  encryptFrame,
  decryptFrame,
  newCounterState,
  // Exported for unit tests + crypto debugging.
  _ivFromCounter,
  _counterFromHeader,
};
