/**
 * Web Crypto API Utility for Vaultix
 * Implements Zero-Knowledge envelope encryption.
 */
import { generateMnemonic } from '@scure/bip39';
import { wordlist as bip39English } from '@scure/bip39/wordlists/english.js';

// --- Constants ---
/** PBKDF2-SHA256 iterations for new master-password keys (OWASP 2023 recommendation). */
export const PBKDF2_ITERATIONS_MP = 600_000;
/** Iterations used by vaults created before the upgrade; such rows are re-wrapped on unlock. */
export const LEGACY_PBKDF2_ITERATIONS_MP = 300_000;
const PBKDF2_ITERATIONS_RP = 100000;
/** 128 bits of entropy = 12 BIP39 words. */
const RECOVERY_PHRASE_ENTROPY_BITS = 128;
const AES_GCM_TAG_LENGTH = 128;
const SALT_LENGTH = 16;
const IV_LENGTH = 12;

// --- Crypto Environment Provider ---
const getCrypto = (): Crypto => {
  if (typeof window !== 'undefined' && window.crypto) return window.crypto;
  if (typeof globalThis !== 'undefined' && globalThis.crypto) return globalThis.crypto;
  throw new Error('WebCrypto API not supported in this environment');
};

// --- Helper: Convert between strings/base64 and Uint8Array ---
export const encodeText = (text: string): Uint8Array => new TextEncoder().encode(text);
export const decodeText = (buffer: ArrayBuffer): string => new TextDecoder().decode(buffer);

export const bufferToBase64 = (buffer: ArrayBuffer | Uint8Array): string => {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  let binary = '';
  for (let i = 0; i < bytes.byteLength; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
};

export const base64ToBuffer = (base64: string): Uint8Array => {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
};

// --- Key Generation ---

/** Generates a fresh AES-GCM 256-bit Data Key */
export async function generateDataKey(): Promise<CryptoKey> {
  return await getCrypto().subtle.generateKey(
    {
      name: 'AES-GCM',
      length: 256,
    },
    true, // Extractable so we can wrap it
    ['encrypt', 'decrypt']
  );
}

/** Generates a random Salt */
export function generateSalt(): Uint8Array {
  return getCrypto().getRandomValues(new Uint8Array(SALT_LENGTH));
}

/** Generates a random Initialization Vector (IV) */
export function generateIV(): Uint8Array {
  return getCrypto().getRandomValues(new Uint8Array(IV_LENGTH));
}

// --- Key Derivation ---

async function getRawKeyMaterial(passwordOrPhrase: string): Promise<CryptoKey> {
  return await getCrypto().subtle.importKey(
    'raw',
    encodeText(passwordOrPhrase) as BufferSource,
    { name: 'PBKDF2' },
    false,
    ['deriveKey']
  );
}

/**
 * Derives an AES-KW (Key Wrap) key from a password using PBKDF2.
 * `iterations` must match the value the key row was created with (see `kdf_iterations`).
 */
export async function deriveKeyFromPassword(
  password: string,
  salt: Uint8Array,
  iterations: number = PBKDF2_ITERATIONS_MP,
): Promise<CryptoKey> {
  const keyMaterial = await getRawKeyMaterial(password);
  return await getCrypto().subtle.deriveKey(
    {
      name: 'PBKDF2',
      salt: salt as any,
      iterations,
      hash: 'SHA-256',
    },
    keyMaterial,
    { name: 'AES-KW', length: 256 },
    false,
    ['wrapKey', 'unwrapKey']
  );
}

/** Derives an AES-KW key from a recovery phrase */
export async function deriveKeyFromPhrase(phrase: string, salt: Uint8Array): Promise<CryptoKey> {
  const keyMaterial = await getRawKeyMaterial(phrase);
  return await getCrypto().subtle.deriveKey(
    {
      name: 'PBKDF2',
      salt: salt as any,
      iterations: PBKDF2_ITERATIONS_RP,
      hash: 'SHA-256',
    },
    keyMaterial,
    { name: 'AES-KW', length: 256 },
    false,
    ['wrapKey', 'unwrapKey']
  );
}

// --- Key Wrapping (Envelope Encryption) ---

/** Wraps (encrypts) the Data Key using a derived Key Encryption Key (KEK) */
export async function wrapDataKey(dataKey: CryptoKey, kek: CryptoKey): Promise<{ wrappedKeyBase64: string }> {
  // Note: AES-KW does not use an IV parameter directly in the Web Crypto API, 
  // it uses a default deterministic IV as per RFC 3394.
  const wrappedKey = await getCrypto().subtle.wrapKey(
    'raw',
    dataKey,
    kek,
    { name: 'AES-KW' }
  );
  return { wrappedKeyBase64: bufferToBase64(wrappedKey) };
}

/**
 * Unwraps (decrypts) the Data Key using a derived Key Encryption Key (KEK).
 *
 * The key is NON-extractable by default, so code running in the page (e.g. an XSS)
 * cannot export the raw key bytes. Pass `extractable: true` only for the short-lived
 * copy needed to re-wrap the key (password reset, new recovery phrase), and discard it.
 */
export async function unwrapDataKey(
  wrappedKeyBase64: string,
  kek: CryptoKey,
  { extractable = false }: { extractable?: boolean } = {},
): Promise<CryptoKey> {
  const wrappedKey = base64ToBuffer(wrappedKeyBase64);
  return await getCrypto().subtle.unwrapKey(
    'raw',
    wrappedKey as BufferSource,
    kek,
    { name: 'AES-KW' },
    { name: 'AES-GCM', length: 256 },
    extractable,
    ['encrypt', 'decrypt']
  );
}

// --- Data Encryption ---

/** Encrypts a JSON payload using the Data Key */
export async function encryptData(data: any, dataKey: CryptoKey): Promise<{ cipherTextBase64: string, ivBase64: string }> {
  const iv = generateIV();
  const encodedData = encodeText(JSON.stringify(data));
  
  const cipherText = await getCrypto().subtle.encrypt(
    {
      name: 'AES-GCM',
      iv: iv as BufferSource,
      tagLength: AES_GCM_TAG_LENGTH,
    },
    dataKey,
    encodedData as BufferSource
  );

  return {
    cipherTextBase64: bufferToBase64(cipherText),
    ivBase64: bufferToBase64(iv)
  };
}

/** Decrypts a JSON payload using the Data Key */
export async function decryptData(cipherTextBase64: string, ivBase64: string, dataKey: CryptoKey): Promise<any> {
  const cipherText = base64ToBuffer(cipherTextBase64);
  const iv = base64ToBuffer(ivBase64);

  const decryptedBuffer = await getCrypto().subtle.decrypt(
    {
      name: 'AES-GCM',
      iv: iv as BufferSource,
      tagLength: AES_GCM_TAG_LENGTH,
    },
    dataKey,
    cipherText as BufferSource
  );

  const decryptedText = decodeText(decryptedBuffer);
  return JSON.parse(decryptedText);
}

/**
 * Generates a 12-word recovery phrase from the standard BIP39 English wordlist
 * (2,048 words, 128 bits of entropy from the CSPRNG).
 */
export function generateRecoveryPhrase(): string {
  return generateMnemonic(bip39English, RECOVERY_PHRASE_ENTROPY_BITS);
}

/**
 * Canonical form of a typed or pasted recovery phrase: lowercase words separated by
 * single spaces. Apply it when the phrase is submitted, never on each keystroke.
 */
export function normalizeRecoveryPhrase(input: string): string {
  return input.trim().toLowerCase().split(/\s+/).filter(Boolean).join(' ');
}
