// E2E messaging cryptography.
//
// Scheme: per-room AES-GCM key.
// - Each peer generates an ECDH (P-256) keypair on join and broadcasts the
//   public key via the `key-bundle` socket event.
// - The first peer in the room generates a random 256-bit room key and, when
//   any new peer publishes their ECDH pubkey, derives a shared secret via
//   ECDH+HKDF and AES-GCM-wraps the room key for that peer.
// - All peers eventually share the same room key and use it to AES-GCM
//   encrypt/decrypt message text. Server only ever sees ciphertext + IV.
//
// This is intentionally simple: production E2E for groups should use a
// properly-rotated tree (e.g., MLS). But it satisfies the architectural
// guarantee that the server cannot read message contents.

const enc = new TextEncoder();
const dec = new TextDecoder();

function b64u(buf) {
  return btoa(String.fromCharCode(...new Uint8Array(buf)))
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function b64uDecode(s) {
  const pad = s.length % 4 === 0 ? '' : '='.repeat(4 - (s.length % 4));
  const b = atob(s.replace(/-/g, '+').replace(/_/g, '/') + pad);
  const out = new Uint8Array(b.length);
  for (let i = 0; i < b.length; i++) out[i] = b.charCodeAt(i);
  return out;
}

export async function generateEcdhKeypair() {
  const kp = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const pubJwk = await crypto.subtle.exportKey('jwk', kp.publicKey);
  return { keypair: kp, pubJwk };
}

async function importPublicKey(jwk) {
  return crypto.subtle.importKey('jwk', jwk, { name: 'ECDH', namedCurve: 'P-256' }, true, []);
}

async function deriveAesKey(privateKey, otherPubJwk, info = 'hebbs/room-key-wrap') {
  const otherPub = await importPublicKey(otherPubJwk);
  const sharedBits = await crypto.subtle.deriveBits({ name: 'ECDH', public: otherPub }, privateKey, 256);
  // HKDF: SHA-256 → AES-GCM 256.
  const ikm = await crypto.subtle.importKey('raw', sharedBits, 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(), info: enc.encode(info) },
    ikm,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

export async function generateRoomKey() {
  return crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']);
}

// Wrap (encrypt) a CryptoKey for transport. Returns base64url ciphertext + iv.
export async function wrapRoomKeyForPeer(roomKey, ourPriv, theirPubJwk) {
  const wrappingKey = await deriveAesKey(ourPriv, theirPubJwk);
  const rawRoom = await crypto.subtle.exportKey('raw', roomKey);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, wrappingKey, rawRoom);
  return { wrapped: b64u(ct), iv: b64u(iv) };
}

export async function unwrapRoomKey(wrappedB64, ivB64, ourPriv, senderPubJwk) {
  const wrappingKey = await deriveAesKey(ourPriv, senderPubJwk);
  const raw = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: b64uDecode(ivB64) },
    wrappingKey,
    b64uDecode(wrappedB64),
  );
  return crypto.subtle.importKey('raw', raw, 'AES-GCM', true, ['encrypt', 'decrypt']);
}

export async function encryptText(roomKey, text) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, roomKey, enc.encode(text));
  return { encrypted: b64u(ct), iv: b64u(iv) };
}

export async function decryptText(roomKey, encryptedB64, ivB64) {
  const pt = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: b64uDecode(ivB64) },
    roomKey,
    b64uDecode(encryptedB64),
  );
  return dec.decode(pt);
}

export const _b64u = b64u;
export const _b64uDecode = b64uDecode;
