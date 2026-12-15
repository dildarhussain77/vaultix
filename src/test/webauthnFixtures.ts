/**
 * Builds genuine WebAuthn assertions in tests, signed by a real ECDSA P-256 key, so the
 * verifier can be tested against both valid and tampered responses.
 */
import { base64UrlEncode } from '../lib/webauthn';

export const RP_ID = 'vaultix.example';
export const ORIGIN = 'https://vaultix.example';

const sha256 = async (data: Uint8Array) => new Uint8Array(await crypto.subtle.digest('SHA-256', data as BufferSource));

/** Converts WebCrypto's raw r||s ECDSA signature into the DER form authenticators emit. */
export function rawEcdsaToDer(raw: Uint8Array): Uint8Array {
  const encodeInt = (bytes: Uint8Array) => {
    let i = 0;
    while (i < bytes.length - 1 && bytes[i] === 0) i++;
    let v = bytes.slice(i);
    if (v[0] & 0x80) v = Uint8Array.from([0, ...v]);
    return Uint8Array.from([0x02, v.length, ...v]);
  };
  const r = encodeInt(raw.slice(0, 32));
  const s = encodeInt(raw.slice(32));
  return Uint8Array.from([0x30, r.length + s.length, ...r, ...s]);
}

export async function createAuthenticator() {
  const keys = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const spki = new Uint8Array(await crypto.subtle.exportKey('spki', keys.publicKey));

  /** Produces an assertion like navigator.credentials.get() would. */
  async function sign(opts: {
    challenge: Uint8Array;
    rpId?: string;
    origin?: string;
    type?: string;
    flags?: number;
  }) {
    const clientDataJSON = new TextEncoder().encode(JSON.stringify({
      type: opts.type ?? 'webauthn.get',
      challenge: base64UrlEncode(opts.challenge),
      origin: opts.origin ?? ORIGIN,
    }));
    const authenticatorData = new Uint8Array(37);
    authenticatorData.set(await sha256(new TextEncoder().encode(opts.rpId ?? RP_ID)), 0);
    authenticatorData[32] = opts.flags ?? 0x05; // User Present + User Verified
    authenticatorData.set([0, 0, 0, 1], 33); // sign counter

    const clientDataHash = await sha256(clientDataJSON);
    const signed = new Uint8Array([...authenticatorData, ...clientDataHash]);
    const raw = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, keys.privateKey, signed));
    return { authenticatorData, clientDataJSON, signature: rawEcdsaToDer(raw) };
  }

  return { spki, sign };
}
