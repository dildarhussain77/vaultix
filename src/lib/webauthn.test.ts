/**
 * Cryptographic verification of WebAuthn assertions (src/lib/webauthn.ts).
 */
import { describe, it, expect } from 'vitest';
import { verifyAssertion, derEcdsaSignatureToRaw, base64UrlEncode, COSE_ALG_ES256, COSE_ALG_RS256 } from './webauthn';
import { createAuthenticator, rawEcdsaToDer, RP_ID, ORIGIN } from '../test/webauthnFixtures';

const newChallenge = () => crypto.getRandomValues(new Uint8Array(32));

async function setup() {
  const auth = await createAuthenticator();
  const challenge = newChallenge();
  const expected = { challenge, rpId: RP_ID, origin: ORIGIN, publicKeySpki: auth.spki, algorithm: COSE_ALG_ES256 };
  return { auth, challenge, expected };
}

describe('verifyAssertion', () => {
  it('accepts a genuine, fresh, user-verified assertion', async () => {
    const { auth, challenge, expected } = await setup();
    expect(await verifyAssertion(await auth.sign({ challenge }), expected)).toBe(true);
  });

  it('rejects a replayed assertion (signed for an older challenge)', async () => {
    const { auth, expected } = await setup();
    expect(await verifyAssertion(await auth.sign({ challenge: newChallenge() }), expected)).toBe(false);
  });

  it('rejects an assertion made for another origin (phishing site)', async () => {
    const { auth, challenge, expected } = await setup();
    expect(await verifyAssertion(await auth.sign({ challenge, origin: 'https://evil.example' }), expected)).toBe(false);
  });

  it('rejects an assertion scoped to another RP ID', async () => {
    const { auth, challenge, expected } = await setup();
    expect(await verifyAssertion(await auth.sign({ challenge, rpId: 'evil.example' }), expected)).toBe(false);
  });

  it('rejects a registration response used as an assertion (wrong clientData.type)', async () => {
    const { auth, challenge, expected } = await setup();
    expect(await verifyAssertion(await auth.sign({ challenge, type: 'webauthn.create' }), expected)).toBe(false);
  });

  it.each([
    ['user present but NOT verified (no fingerprint/face)', 0x01],
    ['verified but not present', 0x04],
    ['no flags', 0x00],
  ])('rejects %s', async (_l, flags) => {
    const { auth, challenge, expected } = await setup();
    expect(await verifyAssertion(await auth.sign({ challenge, flags }), expected)).toBe(false);
  });

  it('rejects a signature from a different authenticator (cloned / attacker key)', async () => {
    const { challenge, expected } = await setup();
    const attacker = await createAuthenticator();
    expect(await verifyAssertion(await attacker.sign({ challenge }), expected)).toBe(false);
  });

  it('rejects tampered authenticatorData, clientDataJSON or signature', async () => {
    const { auth, challenge, expected } = await setup();
    const good = await auth.sign({ challenge });

    const authData = good.authenticatorData.slice();
    authData[36] ^= 1;
    expect(await verifyAssertion({ ...good, authenticatorData: authData }, expected)).toBe(false);

    const client = new TextEncoder().encode(new TextDecoder().decode(good.clientDataJSON).replace('}', ',"x":1}'));
    expect(await verifyAssertion({ ...good, clientDataJSON: client }, expected)).toBe(false);

    const sig = good.signature.slice();
    sig[sig.length - 1] ^= 1;
    expect(await verifyAssertion({ ...good, signature: sig }, expected)).toBe(false);
  });

  it('rejects objects that merely look like an assertion (never throws)', async () => {
    const { expected } = await setup();
    const empty = new Uint8Array();
    expect(await verifyAssertion({ authenticatorData: empty, clientDataJSON: empty, signature: empty }, expected)).toBe(false);
    expect(await verifyAssertion({} as any, expected)).toBe(false);
  });

  it('rejects unsupported algorithms and a wrong algorithm for the key', async () => {
    const { auth, challenge, expected } = await setup();
    const good = await auth.sign({ challenge });
    expect(await verifyAssertion(good, { ...expected, algorithm: -8 })).toBe(false);
    expect(await verifyAssertion(good, { ...expected, algorithm: COSE_ALG_RS256 })).toBe(false);
  });
});

describe('DER <-> raw ECDSA signatures', () => {
  it('round-trips, including leading-zero and high-bit integers', () => {
    const raw = new Uint8Array(64);
    raw[0] = 0x00; raw[1] = 0x7f; raw[32] = 0x80; raw[63] = 0x01;
    expect(derEcdsaSignatureToRaw(rawEcdsaToDer(raw))).toEqual(raw);
  });

  it.each([
    ['empty', []],
    ['wrong tag', [0x31, 0x00]],
    ['truncated', [0x30, 0x06, 0x02, 0x01, 0x01]],
    ['trailing bytes', [0x30, 0x06, 0x02, 0x01, 0x01, 0x02, 0x01, 0x01, 0xff]],
  ])('throws on malformed DER (%s)', (_l, bytes) => {
    expect(() => derEcdsaSignatureToRaw(Uint8Array.from(bytes))).toThrow();
  });
});

describe('base64UrlEncode', () => {
  it('uses the URL-safe alphabet without padding', () => {
    expect(base64UrlEncode(Uint8Array.from([0xfb, 0xff, 0xbf]))).toBe('-_-_');
    expect(base64UrlEncode(Uint8Array.from([1]))).toBe('AQ');
  });
});
