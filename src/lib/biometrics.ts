/**
 * Device biometrics (Face ID / fingerprint) as an extra gate when unlocking the vault.
 *
 * The enrollment (credential id + public key) is stored on the server in this device's
 * `user_devices` row, protected by RLS + MFA. Clearing the browser's storage therefore
 * does not switch the gate off: the device would become "new" and need a full sign-in
 * with the second factor again. A local copy is kept only so the gate also works offline.
 *
 * Every assertion is verified cryptographically (see webauthn.ts); an object that merely
 * looks like a WebAuthn response is rejected.
 */
import { bufferToBase64, base64ToBuffer } from './crypto';
import { supabase } from './supabase';
import { getOrCreateDeviceId } from './devices';
import { verifyAssertion, COSE_ALG_ES256, COSE_ALG_RS256 } from './webauthn';

export interface BiometricConfig {
  credentialId: string;
  /** SubjectPublicKeyInfo, base64. */
  publicKey: string;
  /** COSE algorithm identifier. */
  algorithm: number;
}

const LOCAL_COPY_KEY = (userId: string) => `vaultix_biometric_${userId}`;

function isBiometricConfig(v: any): v is BiometricConfig {
  return !!v && typeof v.credentialId === 'string' && typeof v.publicKey === 'string' && Number.isInteger(v.algorithm);
}

function readLocalCopy(userId: string): BiometricConfig | null {
  try {
    const parsed = JSON.parse(localStorage.getItem(LOCAL_COPY_KEY(userId)) ?? 'null');
    return isBiometricConfig(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function writeLocalCopy(userId: string, config: BiometricConfig | null) {
  if (config) localStorage.setItem(LOCAL_COPY_KEY(userId), JSON.stringify(config));
  else localStorage.removeItem(LOCAL_COPY_KEY(userId));
}

async function saveServerConfig(userId: string, config: BiometricConfig | null): Promise<void> {
  const { data, error } = await supabase
    .from('user_devices')
    .update({
      biometric_credential_id: config?.credentialId ?? null,
      biometric_public_key: config?.publicKey ?? null,
      biometric_algorithm: config?.algorithm ?? null,
    })
    .eq('user_id', userId)
    .eq('device_id', getOrCreateDeviceId())
    .select('id');
  if (error) throw error;
  if (!data || data.length === 0) throw new Error('This device is not registered. Sign in again and retry.');
}

async function fetchServerConfig(userId: string): Promise<BiometricConfig | null> {
  const { data, error } = await supabase
    .from('user_devices')
    .select('biometric_credential_id, biometric_public_key, biometric_algorithm')
    .eq('user_id', userId)
    .eq('device_id', getOrCreateDeviceId())
    .maybeSingle();
  if (error) throw error;
  if (!data?.biometric_credential_id) return null;
  const config = {
    credentialId: data.biometric_credential_id,
    publicKey: data.biometric_public_key,
    algorithm: data.biometric_algorithm,
  };
  return isBiometricConfig(config) ? config : null;
}

/** Check if the current device has biometric hardware (Face/Fingerprint) */
export async function isBiometricsAvailable(): Promise<boolean> {
  if (!window.PublicKeyCredential) return false;
  try {
    return await window.PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable();
  } catch {
    return false;
  }
}

/**
 * This device's enrollment, or null. Reads the server (source of truth); falls back to
 * the local copy only when the server cannot be reached.
 */
export async function getBiometricConfig(userId: string): Promise<BiometricConfig | null> {
  try {
    const config = await fetchServerConfig(userId);
    writeLocalCopy(userId, config);
    return config;
  } catch {
    return readLocalCopy(userId);
  }
}

/** Register the device's Face/Fingerprint with Vaultix */
export async function registerBiometrics(userId: string, userEmail: string): Promise<void> {
  if (!window.PublicKeyCredential) {
    throw new Error('Biometrics not supported in this browser.');
  }

  const credential = await navigator.credentials.create({
    publicKey: {
      challenge: window.crypto.getRandomValues(new Uint8Array(32)),
      rp: { name: 'Vaultix', id: window.location.hostname },
      user: {
        id: new TextEncoder().encode(userId),
        name: userEmail,
        displayName: userEmail,
      },
      pubKeyCredParams: [
        { alg: COSE_ALG_ES256, type: 'public-key' },
        { alg: COSE_ALG_RS256, type: 'public-key' },
      ],
      authenticatorSelection: {
        authenticatorAttachment: 'platform', // Enforces device biometric (Face/Fingerprint)
        userVerification: 'required',
      },
      timeout: 60000,
    },
  }) as PublicKeyCredential | null;

  if (!credential) {
    throw new Error('Failed to register biometrics.');
  }

  const response = credential.response as AuthenticatorAttestationResponse;
  const publicKey = typeof response.getPublicKey === 'function' ? response.getPublicKey() : null;
  const algorithm = typeof response.getPublicKeyAlgorithm === 'function' ? response.getPublicKeyAlgorithm() : null;
  if (!publicKey || (algorithm !== COSE_ALG_ES256 && algorithm !== COSE_ALG_RS256)) {
    throw new Error('This browser cannot enable biometrics securely. Please update it and try again.');
  }

  const config: BiometricConfig = {
    credentialId: bufferToBase64(new Uint8Array(credential.rawId)),
    publicKey: bufferToBase64(new Uint8Array(publicKey)),
    algorithm,
  };
  await saveServerConfig(userId, config);
  writeLocalCopy(userId, config);
}

/** Remove biometric enrollment from this device (callers must re-authenticate first). */
export async function disableBiometrics(userId: string): Promise<void> {
  await saveServerConfig(userId, null);
  writeLocalCopy(userId, null);
}

/**
 * Unlock gate. True when biometrics are not enrolled on this device, or when the user
 * produced a valid, freshly signed, user-verified assertion for the enrolled credential.
 */
export async function verifyBiometrics(userId: string): Promise<boolean> {
  const config = await getBiometricConfig(userId);
  if (!config) return true; // Biometrics not enabled on this device

  const challenge = window.crypto.getRandomValues(new Uint8Array(32));
  try {
    const assertion = await navigator.credentials.get({
      publicKey: {
        challenge,
        rpId: window.location.hostname,
        allowCredentials: [{ id: base64ToBuffer(config.credentialId) as BufferSource, type: 'public-key' }],
        userVerification: 'required', // Triggers Face ID / Fingerprint
        timeout: 60000,
      },
    }) as PublicKeyCredential | null;

    const response = assertion?.response as AuthenticatorAssertionResponse | undefined;
    if (!response?.authenticatorData || !response.clientDataJSON || !response.signature) return false;

    return await verifyAssertion(
      {
        authenticatorData: response.authenticatorData,
        clientDataJSON: response.clientDataJSON,
        signature: response.signature,
      },
      {
        challenge,
        rpId: window.location.hostname,
        origin: window.location.origin,
        publicKeySpki: base64ToBuffer(config.publicKey),
        algorithm: config.algorithm,
      },
    );
  } catch (err) {
    console.error('Biometric verification failed:', err);
    return false;
  }
}
