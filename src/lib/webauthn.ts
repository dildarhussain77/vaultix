/**
 * Verification of WebAuthn assertions (the browser's "fingerprint / face" response)
 * with WebCrypto. Pure functions so they can be tested with generated keys.
 *
 * An assertion is accepted only when ALL of these hold:
 *   - clientData.type is "webauthn.get", its challenge is the one we issued, and its
 *     origin is ours (no replay, no phishing origin)
 *   - authenticatorData is for our RP ID and has the User Present + User Verified flags
 *   - the signature over authenticatorData || SHA-256(clientDataJSON) verifies with the
 *     public key stored when the biometric was enrolled
 */

export const COSE_ALG_ES256 = -7;
export const COSE_ALG_RS256 = -257;

const FLAG_USER_PRESENT = 0x01;
const FLAG_USER_VERIFIED = 0x04;

export interface AssertionResponse {
  authenticatorData: ArrayBuffer | Uint8Array;
  clientDataJSON: ArrayBuffer | Uint8Array;
  signature: ArrayBuffer | Uint8Array;
}

export interface AssertionExpectation {
  challenge: Uint8Array;
  rpId: string;
  origin: string;
  /** SubjectPublicKeyInfo (DER) from AuthenticatorAttestationResponse.getPublicKey(). */
  publicKeySpki: Uint8Array;
  /** COSE algorithm from getPublicKeyAlgorithm(). */
  algorithm: number;
}

const bytes = (b: ArrayBuffer | Uint8Array) => (b instanceof Uint8Array ? b : new Uint8Array(b));

export function base64UrlEncode(data: Uint8Array): string {
  let binary = '';
  for (const b of data) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function sha256(data: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', data as BufferSource));
}

function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

/**
 * WebAuthn ECDSA signatures are ASN.1 DER (SEQUENCE { INTEGER r, INTEGER s });
 * WebCrypto expects the fixed-size r||s form. Throws on malformed input.
 */
export function derEcdsaSignatureToRaw(der: Uint8Array, partLength = 32): Uint8Array {
  let offset = 0;
  const expect = (tag: number) => {
    if (der[offset++] !== tag) throw new Error('Malformed ECDSA signature');
  };
  const readLength = () => {
    const len = der[offset++];
    if (len & 0x80) throw new Error('Unsupported DER length');
    return len;
  };
  const readInteger = () => {
    expect(0x02);
    const len = readLength();
    let value = der.slice(offset, offset + len);
    offset += len;
    while (value.length > partLength && value[0] === 0) value = value.slice(1);
    if (value.length > partLength) throw new Error('Malformed ECDSA signature');
    const out = new Uint8Array(partLength);
    out.set(value, partLength - value.length);
    return out;
  };

  expect(0x30);
  const seqLength = readLength();
  if (seqLength !== der.length - offset) throw new Error('Malformed ECDSA signature');
  const r = readInteger();
  const s = readInteger();
  if (offset !== der.length) throw new Error('Malformed ECDSA signature');
  const raw = new Uint8Array(partLength * 2);
  raw.set(r, 0);
  raw.set(s, partLength);
  return raw;
}

async function verifySignature(alg: number, spki: Uint8Array, signature: Uint8Array, signed: Uint8Array): Promise<boolean> {
  if (alg === COSE_ALG_ES256) {
    const key = await crypto.subtle.importKey('spki', spki as BufferSource, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
    return crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, derEcdsaSignatureToRaw(signature) as BufferSource, signed as BufferSource);
  }
  if (alg === COSE_ALG_RS256) {
    const key = await crypto.subtle.importKey('spki', spki as BufferSource, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
    return crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, signature as BufferSource, signed as BufferSource);
  }
  return false;
}

/** Returns true only for a genuine, fresh, user-verified assertion. Never throws. */
export async function verifyAssertion(response: AssertionResponse, expected: AssertionExpectation): Promise<boolean> {
  try {
    const authData = bytes(response.authenticatorData);
    const clientDataJSON = bytes(response.clientDataJSON);

    const clientData = JSON.parse(new TextDecoder().decode(clientDataJSON));
    if (clientData.type !== 'webauthn.get') return false;
    if (clientData.challenge !== base64UrlEncode(expected.challenge)) return false;
    if (clientData.origin !== expected.origin) return false;

    if (authData.length < 37) return false;
    const rpIdHash = authData.slice(0, 32);
    if (!equalBytes(rpIdHash, await sha256(new TextEncoder().encode(expected.rpId)))) return false;
    const flags = authData[32];
    if (!(flags & FLAG_USER_PRESENT) || !(flags & FLAG_USER_VERIFIED)) return false;

    const clientDataHash = await sha256(clientDataJSON);
    const signed = new Uint8Array(authData.length + clientDataHash.length);
    signed.set(authData, 0);
    signed.set(clientDataHash, authData.length);

    return await verifySignature(expected.algorithm, expected.publicKeySpki, bytes(response.signature), signed);
  } catch {
    return false;
  }
}
