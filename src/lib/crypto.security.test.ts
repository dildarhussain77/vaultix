/**
 * Deep security tests for the zero-knowledge crypto engine (src/lib/crypto.ts).
 *
 * Convention used across the security suites:
 *   it(...)                -> a guarantee that holds today and must keep holding.
 *   it.fails('[GAP] ...')  -> the SECURE behaviour we want, which the code does NOT
 *                             provide yet. It "passes" while the gap exists; once the
 *                             gap is fixed it turns red -> change it.fails to it.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  encodeText,
  decodeText,
  bufferToBase64,
  base64ToBuffer,
  generateDataKey,
  generateSalt,
  generateIV,
  deriveKeyFromPassword,
  deriveKeyFromPhrase,
  wrapDataKey,
  unwrapDataKey,
  encryptData,
  decryptData,
  generateRecoveryPhrase,
  normalizeRecoveryPhrase,
  PBKDF2_ITERATIONS_MP,
  LEGACY_PBKDF2_ITERATIONS_MP,
} from './crypto';
import { wordlist as bip39English } from '@scure/bip39/wordlists/english.js';

const subtle = globalThis.crypto.subtle;

const exportRaw = async (k: CryptoKey) => new Uint8Array(await subtle.exportKey('raw', k));
const toHex = (u: Uint8Array) => Array.from(u, (b) => b.toString(16).padStart(2, '0')).join('');

/** Flip one bit of a base64 payload at byte index `i` (negative = from the end). */
function tamper(b64: string, i: number): string {
  const bytes = base64ToBuffer(b64);
  const idx = i < 0 ? bytes.length + i : i;
  bytes[idx] ^= 0x01;
  return bufferToBase64(bytes);
}

afterEach(() => {
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------
describe('encoding helpers', () => {
  it('round-trips unicode / emoji text', () => {
    const s = 'Pässwörd 🔐 密码 — \u0000 end';
    expect(decodeText(encodeText(s).buffer as ArrayBuffer)).toBe(s);
  });

  it('round-trips every possible byte value through base64', () => {
    const all = new Uint8Array(256).map((_, i) => i);
    expect(base64ToBuffer(bufferToBase64(all))).toEqual(all);
  });

  it('accepts ArrayBuffer as well as Uint8Array', () => {
    const u = new Uint8Array([9, 8, 7]);
    expect(bufferToBase64(u.buffer)).toBe(bufferToBase64(u));
  });

  it('handles empty buffers', () => {
    expect(bufferToBase64(new Uint8Array())).toBe('');
    expect(base64ToBuffer('')).toEqual(new Uint8Array());
  });

  it('throws on malformed base64 instead of silently producing garbage', () => {
    expect(() => base64ToBuffer('***not base64***')).toThrow();
  });
});

// ---------------------------------------------------------------------------
describe('randomness (salts, IVs, data keys)', () => {
  it('salts are 16 bytes and never repeat over 1,000 draws', () => {
    const seen = new Set<string>();
    for (let i = 0; i < 1000; i++) {
      const s = generateSalt();
      expect(s.byteLength).toBe(16);
      seen.add(toHex(s));
    }
    expect(seen.size).toBe(1000);
  });

  it('IVs are 12 bytes (96-bit, the GCM recommended size) and never repeat over 1,000 draws', () => {
    const seen = new Set<string>();
    for (let i = 0; i < 1000; i++) {
      const iv = generateIV();
      expect(iv.byteLength).toBe(12);
      seen.add(toHex(iv));
    }
    expect(seen.size).toBe(1000);
  });

  it('uses the CSPRNG (crypto.getRandomValues), never Math.random', () => {
    const mathRandom = vi.spyOn(Math, 'random');
    const grv = vi.spyOn(globalThis.crypto, 'getRandomValues');
    generateSalt();
    generateIV();
    generateRecoveryPhrase();
    expect(grv).toHaveBeenCalledTimes(3);
    expect(mathRandom).not.toHaveBeenCalled();
  });

  it('data key is AES-GCM-256 usable only for encrypt/decrypt', async () => {
    const k = await generateDataKey();
    expect(k.algorithm).toMatchObject({ name: 'AES-GCM', length: 256 });
    expect([...k.usages].sort()).toEqual(['decrypt', 'encrypt']);
    expect((await exportRaw(k)).byteLength).toBe(32);
  });

  it('every generated data key is unique', async () => {
    const a = await exportRaw(await generateDataKey());
    const b = await exportRaw(await generateDataKey());
    expect(toHex(a)).not.toBe(toHex(b));
  });
});

// ---------------------------------------------------------------------------
describe('key derivation (PBKDF2)', () => {
  it('new master-password KEKs use PBKDF2-SHA256 with >= 600,000 iterations (OWASP 2023)', async () => {
    const spy = vi.spyOn(subtle, 'deriveKey');
    await deriveKeyFromPassword('pw', generateSalt());
    const params = spy.mock.calls[0][0] as Pbkdf2Params;
    expect(params.name).toBe('PBKDF2');
    expect(params.hash).toBe('SHA-256');
    expect(params.iterations).toBe(600_000);
    expect(PBKDF2_ITERATIONS_MP).toBeGreaterThanOrEqual(600_000);
  });

  it('legacy vaults can still be opened with their original 300,000 iterations', async () => {
    const spy = vi.spyOn(subtle, 'deriveKey');
    await deriveKeyFromPassword('pw', generateSalt(), LEGACY_PBKDF2_ITERATIONS_MP);
    expect((spy.mock.calls[0][0] as Pbkdf2Params).iterations).toBe(300_000);
  });

  it('a key derived with a different iteration count cannot unwrap (cost is part of the key)', async () => {
    const salt = generateSalt();
    const dk = await generateDataKey();
    const { wrappedKeyBase64 } = await wrapDataKey(dk, await deriveKeyFromPassword('pw', salt, LEGACY_PBKDF2_ITERATIONS_MP));
    await expect(unwrapDataKey(wrappedKeyBase64, await deriveKeyFromPassword('pw', salt))).rejects.toThrow();
  });

  it('recovery-phrase KEK uses PBKDF2-SHA256 with 100,000 iterations (no silent downgrade)', async () => {
    const spy = vi.spyOn(subtle, 'deriveKey');
    await deriveKeyFromPhrase('a b c', generateSalt());
    const params = spy.mock.calls[0][0] as Pbkdf2Params;
    expect(params.iterations).toBe(100_000);
    expect(params.hash).toBe('SHA-256');
  });

  it('passes the caller salt into PBKDF2 (salt is not ignored)', async () => {
    const spy = vi.spyOn(subtle, 'deriveKey');
    const salt = generateSalt();
    await deriveKeyFromPassword('pw', salt);
    expect(new Uint8Array((spy.mock.calls[0][0] as any).salt)).toEqual(salt);
  });

  it('KEK is NON-extractable AES-KW, usable only for wrap/unwrap', async () => {
    const kek = await deriveKeyFromPassword('pw', generateSalt());
    expect(kek.extractable).toBe(false);
    expect(kek.algorithm).toMatchObject({ name: 'AES-KW', length: 256 });
    expect([...kek.usages].sort()).toEqual(['unwrapKey', 'wrapKey']);
    await expect(subtle.exportKey('raw', kek)).rejects.toThrow();
  });

  it('same password + same salt -> same KEK (deterministic AES-KW output proves it)', async () => {
    const salt = generateSalt();
    const dk = await generateDataKey();
    const w1 = await wrapDataKey(dk, await deriveKeyFromPassword('Correct Horse', salt));
    const w2 = await wrapDataKey(dk, await deriveKeyFromPassword('Correct Horse', salt));
    expect(w1.wrappedKeyBase64).toBe(w2.wrappedKeyBase64);
  });

  it('same password + different salt -> different KEK (no rainbow tables across users)', async () => {
    const dk = await generateDataKey();
    const w1 = await wrapDataKey(dk, await deriveKeyFromPassword('Correct Horse', generateSalt()));
    const w2 = await wrapDataKey(dk, await deriveKeyFromPassword('Correct Horse', generateSalt()));
    expect(w1.wrappedKeyBase64).not.toBe(w2.wrappedKeyBase64);
  });

  it.each([
    ['case', 'Password1!', 'password1!'],
    ['trailing space', 'Password1!', 'Password1! '],
    ['leading space', 'Password1!', ' Password1!'],
    ['one char off', 'Password1!', 'Password1?'],
    ['unicode normalisation (é vs e+combining)', 'café', 'café'],
  ])('a near-miss password (%s) cannot unwrap the data key', async (_label, real, guess) => {
    const salt = generateSalt();
    const dk = await generateDataKey();
    const { wrappedKeyBase64 } = await wrapDataKey(dk, await deriveKeyFromPassword(real, salt));
    await expect(unwrapDataKey(wrappedKeyBase64, await deriveKeyFromPassword(guess, salt))).rejects.toThrow();
  });

  it('a recovery-phrase KEK cannot unwrap a master-password-wrapped key (domain separation by salt)', async () => {
    const dk = await generateDataKey();
    const salt = generateSalt();
    const { wrappedKeyBase64 } = await wrapDataKey(dk, await deriveKeyFromPassword('secret', salt));
    await expect(unwrapDataKey(wrappedKeyBase64, await deriveKeyFromPhrase('secret', salt))).rejects.toThrow();
  });

  it('crypto layer itself does not validate password strength (empty password derives a key) - validation MUST live in the UI', async () => {
    const kek = await deriveKeyFromPassword('', generateSalt());
    expect(kek).toBeDefined();
  });

});

// ---------------------------------------------------------------------------
describe('envelope key wrapping (AES-KW)', () => {
  it('wrapped key is 40 bytes (32-byte key + 8-byte RFC 3394 integrity block)', async () => {
    const kek = await deriveKeyFromPassword('pw', generateSalt());
    const { wrappedKeyBase64 } = await wrapDataKey(await generateDataKey(), kek);
    expect(base64ToBuffer(wrappedKeyBase64).byteLength).toBe(40);
  });

  it('wrapped key does not contain the raw data key bytes', async () => {
    const dk = await generateDataKey();
    const raw = toHex(await exportRaw(dk));
    const kek = await deriveKeyFromPassword('pw', generateSalt());
    const { wrappedKeyBase64 } = await wrapDataKey(dk, kek);
    expect(toHex(base64ToBuffer(wrappedKeyBase64))).not.toContain(raw.slice(0, 16));
  });

  it('unwrap returns the exact same data key', async () => {
    const dk = await generateDataKey();
    const kek = await deriveKeyFromPassword('pw', generateSalt());
    const { wrappedKeyBase64 } = await wrapDataKey(dk, kek);
    const out = await unwrapDataKey(wrappedKeyBase64, kek, { extractable: true });
    expect(toHex(await exportRaw(out))).toBe(toHex(await exportRaw(dk)));
    expect(out.algorithm).toMatchObject({ name: 'AES-GCM', length: 256 });
  });

  it.each([0, 7, 8, 20, -1])('a single flipped bit at byte %i of the wrapped key is rejected', async (pos) => {
    const kek = await deriveKeyFromPassword('pw', generateSalt());
    const { wrappedKeyBase64 } = await wrapDataKey(await generateDataKey(), kek);
    await expect(unwrapDataKey(tamper(wrappedKeyBase64, pos), kek)).rejects.toThrow();
  });

  it('a truncated wrapped key is rejected', async () => {
    const kek = await deriveKeyFromPassword('pw', generateSalt());
    const { wrappedKeyBase64 } = await wrapDataKey(await generateDataKey(), kek);
    const short = bufferToBase64(base64ToBuffer(wrappedKeyBase64).slice(0, 32));
    await expect(unwrapDataKey(short, kek)).rejects.toThrow();
  });

  it('an empty / garbage wrapped key is rejected', async () => {
    const kek = await deriveKeyFromPassword('pw', generateSalt());
    await expect(unwrapDataKey('', kek)).rejects.toThrow();
    await expect(unwrapDataKey(bufferToBase64(new Uint8Array(40)), kek)).rejects.toThrow();
  });

  it('the unwrapped data key is NON-extractable by default, so an XSS cannot exportKey() it', async () => {
    const kek = await deriveKeyFromPassword('pw', generateSalt());
    const { wrappedKeyBase64 } = await wrapDataKey(await generateDataKey(), kek);
    const dk = await unwrapDataKey(wrappedKeyBase64, kek);
    expect(dk.extractable).toBe(false);
    await expect(subtle.exportKey('raw', dk)).rejects.toThrow();
    // ...and it still works for normal encryption
    const enc = await encryptData({ ok: true }, dk);
    expect(await decryptData(enc.cipherTextBase64, enc.ivBase64, dk)).toEqual({ ok: true });
  });

  it('a non-extractable key cannot be re-wrapped (only the explicit extractable copy can)', async () => {
    const kek = await deriveKeyFromPassword('pw', generateSalt());
    const { wrappedKeyBase64 } = await wrapDataKey(await generateDataKey(), kek);
    await expect(wrapDataKey(await unwrapDataKey(wrappedKeyBase64, kek), kek)).rejects.toThrow();
    await expect(wrapDataKey(await unwrapDataKey(wrappedKeyBase64, kek, { extractable: true }), kek)).resolves.toBeDefined();
  });
});

// ---------------------------------------------------------------------------
describe('data encryption (AES-GCM)', () => {
  const secret = {
    title: 'Bank of America',
    username: 'john_doe',
    password: 'SuperSecretPassword#123',
    notes: 'unicode ✓ 密码',
  };

  it('ciphertext = plaintext length + 16-byte auth tag, IV = 12 bytes', async () => {
    const dk = await generateDataKey();
    const enc = await encryptData(secret, dk);
    expect(base64ToBuffer(enc.ivBase64).byteLength).toBe(12);
    expect(base64ToBuffer(enc.cipherTextBase64).byteLength).toBe(encodeText(JSON.stringify(secret)).byteLength + 16);
  });

  it('no plaintext field appears in ciphertext (base64 or raw bytes)', async () => {
    const dk = await generateDataKey();
    const enc = await encryptData(secret, dk);
    const rawText = new TextDecoder('latin1').decode(base64ToBuffer(enc.cipherTextBase64));
    for (const v of Object.values(secret)) {
      expect(enc.cipherTextBase64).not.toContain(v);
      expect(rawText).not.toContain(v);
    }
  });

  it('encrypting the same plaintext twice gives different IV and ciphertext (no nonce reuse)', async () => {
    const dk = await generateDataKey();
    const a = await encryptData(secret, dk);
    const b = await encryptData(secret, dk);
    expect(a.ivBase64).not.toBe(b.ivBase64);
    expect(a.cipherTextBase64).not.toBe(b.cipherTextBase64);
  });

  it('500 encryptions under one key never reuse an IV', async () => {
    const dk = await generateDataKey();
    const ivs = new Set<string>();
    for (let i = 0; i < 500; i++) ivs.add((await encryptData({ i }, dk)).ivBase64);
    expect(ivs.size).toBe(500);
  });

  it.each([
    ['nested object', { a: { b: [1, 2, { c: 'd' }] } }],
    ['string', 'just a string'],
    ['number', 42],
    ['boolean', false],
    ['null', null],
    ['empty object', {}],
    ['100 KB note', { notes: 'x'.repeat(100_000) }],
  ])('round-trips %s losslessly', async (_l, payload) => {
    const dk = await generateDataKey();
    const enc = await encryptData(payload, dk);
    expect(await decryptData(enc.cipherTextBase64, enc.ivBase64, dk)).toEqual(payload);
  });

  it('decryption with another user\'s key fails', async () => {
    const enc = await encryptData(secret, await generateDataKey());
    await expect(decryptData(enc.cipherTextBase64, enc.ivBase64, await generateDataKey())).rejects.toThrow();
  });

  it.each([
    ['first ciphertext byte', 0],
    ['middle byte', 10],
    ['auth tag (last byte)', -1],
  ])('tampering with the %s is detected', async (_l, pos) => {
    const dk = await generateDataKey();
    const enc = await encryptData(secret, dk);
    await expect(decryptData(tamper(enc.cipherTextBase64, pos as number), enc.ivBase64, dk)).rejects.toThrow();
  });

  it('a modified IV is detected', async () => {
    const dk = await generateDataKey();
    const enc = await encryptData(secret, dk);
    await expect(decryptData(enc.cipherTextBase64, tamper(enc.ivBase64, 0), dk)).rejects.toThrow();
  });

  it('swapping IVs between two records is detected', async () => {
    const dk = await generateDataKey();
    const a = await encryptData({ a: 1 }, dk);
    const b = await encryptData({ b: 2 }, dk);
    await expect(decryptData(a.cipherTextBase64, b.ivBase64, dk)).rejects.toThrow();
  });

  it('truncated ciphertext (tag stripped) is rejected', async () => {
    const dk = await generateDataKey();
    const enc = await encryptData(secret, dk);
    const bytes = base64ToBuffer(enc.cipherTextBase64);
    await expect(decryptData(bufferToBase64(bytes.slice(0, bytes.length - 16)), enc.ivBase64, dk)).rejects.toThrow();
    await expect(decryptData('', enc.ivBase64, dk)).rejects.toThrow();
  });

  it('decrypted JSON with a "__proto__" key does not pollute Object.prototype', async () => {
    const dk = await generateDataKey();
    // Build the ciphertext by hand so "__proto__" is a literal JSON key.
    const iv = generateIV();
    const ct = await subtle.encrypt(
      { name: 'AES-GCM', iv: iv as BufferSource },
      dk,
      encodeText('{"__proto__":{"polluted":true},"title":"x"}') as BufferSource,
    );
    const out = await decryptData(bufferToBase64(ct), bufferToBase64(iv), dk);
    expect(out.title).toBe('x');
    expect(({} as any).polluted).toBeUndefined();
  });

  it('[RISK] ciphertext is not bound to its record (no AAD): a blob copied to another row still decrypts', async () => {
    // Anyone with DB write access (or a malicious server) can swap encrypted blobs between
    // rows without detection. Fix: pass additionalData = `${userId}:${table}:${rowId}` to AES-GCM.
    const dk = await generateDataKey();
    const rowA = await encryptData({ title: 'Row A', password: 'a-secret' }, dk);
    const movedIntoRowB = { ...rowA };
    expect(await decryptData(movedIntoRowB.cipherTextBase64, movedIntoRowB.ivBase64, dk)).toEqual({
      title: 'Row A',
      password: 'a-secret',
    });
  });
});

// ---------------------------------------------------------------------------
describe('recovery phrase', () => {
  const sample = (n: number) => Array.from({ length: n }, () => generateRecoveryPhrase());

  it('is exactly 12 lowercase a-z words separated by single spaces', () => {
    for (const p of sample(200)) {
      expect(p).toMatch(/^[a-z]+( [a-z]+){11}$/);
    }
  });

  it('never repeats across 2,000 generations', () => {
    expect(new Set(sample(2000)).size).toBe(2000);
  });

  it('draws every word from the full 2,048-word BIP39 list without duplicates (12 x 11 = 132 bits >= 128)', () => {
    expect(bip39English).toHaveLength(2048);
    expect(new Set(bip39English).size).toBe(2048);
    expect(12 * Math.log2(new Set(bip39English).size)).toBeGreaterThanOrEqual(128);
    const allowed = new Set(bip39English);
    for (const w of sample(300).flatMap((p) => p.split(' '))) expect(allowed.has(w)).toBe(true);
  });

  it('uses the whole list, not a subset (regression guard against a shrunken wordlist)', () => {
    const distinct = new Set(sample(2000).flatMap((p) => p.split(' ')));
    expect(distinct.size).toBeGreaterThan(1900);
  });

  it('phrases use the standard BIP39 English wordlist (interoperable, well-known words)', () => {
    for (const w of sample(50).flatMap((p) => p.split(' '))) expect(w).toMatch(/^[a-z]{3,8}$/);
  });
});

describe('recovery phrase normalisation', () => {
  it.each([
    ['  Apple  BACON\n\tcar  ', 'apple bacon car'],
    ['apple bacon car', 'apple bacon car'],
    ['APPLE', 'apple'],
    ['   ', ''],
  ])('normalizeRecoveryPhrase(%j) -> %j', (input, out) => {
    expect(normalizeRecoveryPhrase(input)).toBe(out);
  });
});
