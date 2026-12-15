/**
 * The user's key row (`wrapped_keys`): creating a vault, unlocking it, recovering it,
 * re-authenticating, rotating the recovery phrase and upgrading the KDF.
 *
 * Pure functions (no I/O) do the cryptography so they can be tested directly; the small
 * database helpers at the bottom read and write the row. Pages should only use this module
 * for anything that touches wrapped keys.
 */
import { supabase } from './supabase';
import { loadEncryptedVaultCache } from './cache';
import {
  generateDataKey,
  generateSalt,
  deriveKeyFromPassword,
  deriveKeyFromPhrase,
  wrapDataKey,
  unwrapDataKey,
  generateRecoveryPhrase,
  normalizeRecoveryPhrase,
  bufferToBase64,
  base64ToBuffer,
  PBKDF2_ITERATIONS_MP,
  LEGACY_PBKDF2_ITERATIONS_MP,
} from './crypto';

export interface WrappedKeysRow {
  user_id: string;
  wrapped_data_key_mp: string;
  wrapped_data_key_rp: string;
  master_password_salt: string;
  recovery_phrase_salt: string;
  /** AES-KW needs no IV; kept empty for schema compatibility. */
  iv_mp: string;
  iv_rp: string;
  /** PBKDF2 iterations of the master-password key. Missing on rows created before the upgrade. */
  kdf_iterations?: number | null;
}

type MasterPasswordFields = Pick<WrappedKeysRow, 'wrapped_data_key_mp' | 'master_password_salt' | 'iv_mp' | 'kdf_iterations'>;
type RecoveryPhraseFields = Pick<WrappedKeysRow, 'wrapped_data_key_rp' | 'recovery_phrase_salt' | 'iv_rp'>;

export class InvalidMasterPasswordError extends Error {
  constructor() {
    super('Invalid Master Password.');
    this.name = 'InvalidMasterPasswordError';
  }
}

export class InvalidRecoveryPhraseError extends Error {
  constructor() {
    super('Invalid Recovery Phrase.');
    this.name = 'InvalidRecoveryPhraseError';
  }
}

interface UnwrapOptions {
  /** Only for the short-lived copy used to re-wrap the key. */
  extractable?: boolean;
}

// --- Pure crypto ---------------------------------------------------------------

export function kdfIterationsOf(row: Pick<WrappedKeysRow, 'kdf_iterations'>): number {
  return row.kdf_iterations ?? LEGACY_PBKDF2_ITERATIONS_MP;
}

export function needsKdfUpgrade(row: Pick<WrappedKeysRow, 'kdf_iterations'>): boolean {
  return kdfIterationsOf(row) < PBKDF2_ITERATIONS_MP;
}

/** Wraps a data key under a (new) master password with a fresh salt and the current KDF cost. */
export async function wrapForMasterPassword(dataKey: CryptoKey, masterPassword: string): Promise<MasterPasswordFields> {
  const salt = generateSalt();
  const kek = await deriveKeyFromPassword(masterPassword, salt, PBKDF2_ITERATIONS_MP);
  const { wrappedKeyBase64 } = await wrapDataKey(dataKey, kek);
  return {
    wrapped_data_key_mp: wrappedKeyBase64,
    master_password_salt: bufferToBase64(salt),
    iv_mp: '',
    kdf_iterations: PBKDF2_ITERATIONS_MP,
  };
}

/** Wraps a data key under a brand-new recovery phrase. The phrase is returned once, to show the user. */
export async function wrapForNewRecoveryPhrase(dataKey: CryptoKey): Promise<{ fields: RecoveryPhraseFields; phrase: string }> {
  const phrase = generateRecoveryPhrase();
  const salt = generateSalt();
  const kek = await deriveKeyFromPhrase(phrase, salt);
  const { wrappedKeyBase64 } = await wrapDataKey(dataKey, kek);
  return {
    phrase,
    fields: { wrapped_data_key_rp: wrappedKeyBase64, recovery_phrase_salt: bufferToBase64(salt), iv_rp: '' },
  };
}

/** Builds the key row for a new vault. Nothing secret leaves this function except the phrase to display. */
export async function createVaultKeys(userId: string, masterPassword: string): Promise<{ row: WrappedKeysRow; phrase: string }> {
  const dataKey = await generateDataKey();
  const mp = await wrapForMasterPassword(dataKey, masterPassword);
  const { fields: rp, phrase } = await wrapForNewRecoveryPhrase(dataKey);
  return { row: { user_id: userId, ...mp, ...rp }, phrase };
}

export async function unwrapWithMasterPassword(
  row: WrappedKeysRow,
  masterPassword: string,
  { extractable = false }: UnwrapOptions = {},
): Promise<CryptoKey> {
  const kek = await deriveKeyFromPassword(masterPassword, base64ToBuffer(row.master_password_salt), kdfIterationsOf(row));
  try {
    return await unwrapDataKey(row.wrapped_data_key_mp, kek, { extractable });
  } catch {
    throw new InvalidMasterPasswordError();
  }
}

export async function unwrapWithRecoveryPhrase(
  row: WrappedKeysRow,
  phrase: string,
  { extractable = false }: UnwrapOptions = {},
): Promise<CryptoKey> {
  const kek = await deriveKeyFromPhrase(normalizeRecoveryPhrase(phrase), base64ToBuffer(row.recovery_phrase_salt));
  try {
    return await unwrapDataKey(row.wrapped_data_key_rp, kek, { extractable });
  } catch {
    throw new InvalidRecoveryPhraseError();
  }
}

// --- Database --------------------------------------------------------------------

/** The user's key row from the server, or null when the user has no vault yet. */
export async function fetchWrappedKeys(userId: string): Promise<WrappedKeysRow | null> {
  const { data, error } = await supabase.from('wrapped_keys').select('*').eq('user_id', userId).maybeSingle();
  if (error) throw error;
  return data as WrappedKeysRow | null;
}

/** Server first; the encrypted offline cache when the server cannot be reached. */
export async function loadWrappedKeys(userId: string): Promise<{ row: WrappedKeysRow | null; source: 'server' | 'cache' }> {
  try {
    return { row: await fetchWrappedKeys(userId), source: 'server' };
  } catch {
    const cache = await loadEncryptedVaultCache(userId);
    return { row: (cache?.wrapped_keys as WrappedKeysRow | undefined) ?? null, source: 'cache' };
  }
}

/** Creates the key row. Uses INSERT (never upsert) so an existing vault can never be overwritten. */
export async function insertWrappedKeys(row: WrappedKeysRow): Promise<void> {
  const { error } = await supabase.from('wrapped_keys').insert(row);
  if (error) throw error;
}

async function updateWrappedKeys(userId: string, fields: Partial<WrappedKeysRow>): Promise<void> {
  const { error } = await supabase.from('wrapped_keys').update(fields).eq('user_id', userId);
  if (error) throw error;
}

/**
 * Re-authentication for sensitive actions: checks the master password against the
 * server's key row and returns a short-lived EXTRACTABLE data key for re-wrapping.
 */
export async function verifyMasterPassword(userId: string, masterPassword: string): Promise<CryptoKey> {
  const row = await fetchWrappedKeys(userId);
  if (!row) throw new Error('No vault found for this account.');
  return unwrapWithMasterPassword(row, masterPassword, { extractable: true });
}

/** Replaces the recovery phrase. Requires the master password. Returns the new phrase to display once. */
export async function regenerateRecoveryPhrase(userId: string, masterPassword: string): Promise<string> {
  const dataKey = await verifyMasterPassword(userId, masterPassword);
  const { fields, phrase } = await wrapForNewRecoveryPhrase(dataKey);
  await updateWrappedKeys(userId, fields);
  return phrase;
}

/** Sets a new master password using a data key obtained from the recovery phrase. */
export async function resetMasterPassword(userId: string, extractableDataKey: CryptoKey, newMasterPassword: string): Promise<void> {
  await updateWrappedKeys(userId, await wrapForMasterPassword(extractableDataKey, newMasterPassword));
}

/**
 * Re-wraps a legacy (300k-iteration) row with the current KDF cost after a successful
 * unlock. Best effort: returns false instead of throwing, the vault stays usable either way.
 */
export async function upgradeKdfIfNeeded(row: WrappedKeysRow, masterPassword: string): Promise<boolean> {
  if (!needsKdfUpgrade(row)) return false;
  try {
    const dataKey = await unwrapWithMasterPassword(row, masterPassword, { extractable: true });
    await updateWrappedKeys(row.user_id, await wrapForMasterPassword(dataKey, masterPassword));
    return true;
  } catch (err) {
    console.warn('KDF upgrade skipped:', err);
    return false;
  }
}
