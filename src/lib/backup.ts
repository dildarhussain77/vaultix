/**
 * Encrypted JSON backups: building the export file, validating an imported file and
 * restoring it. Every row is re-validated on import: a backup file is untrusted input.
 */
import { supabase } from './supabase';
import { decryptData } from './crypto';
import type { VaultCacheData } from './cache';
import type { WrappedKeysRow } from './vaultKeys';

export const BACKUP_VERSION = '1.0';
const SUPPORTED_VERSIONS = new Set([BACKUP_VERSION]);

export interface BackupData {
  version: string;
  export_date: string;
  user_id: string;
  wrapped_keys: any;
  folders: any[];
  credentials: any[];
}

interface FolderRow {
  id: string;
  user_id: string;
  parent_id: string | null;
  name_encrypted: string;
  iv: string;
}

interface CredentialRow {
  id: string;
  user_id: string;
  folder_id: string | null;
  data_encrypted: string;
  iv: string;
}

/** A backup that passed validation; rows contain only known columns. */
export interface ValidatedBackup {
  userId: string;
  wrappedKeys: WrappedKeysRow | null;
  folders: FolderRow[];
  credentials: CredentialRow[];
}

export interface RestoreOptions {
  /**
   * Also restore the key row. Only for an account that has NO vault yet (Setup page);
   * it is inserted, never upserted, so an existing master password / recovery phrase
   * can never be replaced by an old one.
   */
  restoreKeys?: boolean;
  /** When given, the backup must decrypt with this data key (same vault), or it is rejected. */
  verifyKey?: CryptoKey;
}

export class InvalidBackupError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidBackupError';
  }
}

// --- Validation ------------------------------------------------------------------

const isString = (v: unknown): v is string => typeof v === 'string';
const isNonEmptyString = (v: unknown): v is string => isString(v) && v.length > 0;
const isNullableId = (v: unknown): v is string | null => v === null || v === undefined || isNonEmptyString(v);

function fail(message: string): never {
  throw new InvalidBackupError(message);
}

function validateOwner(row: any, userId: string, what: string) {
  if (row?.user_id !== userId) fail(`${what} belongs to a different user account.`);
}

function validateFolder(row: any, userId: string): FolderRow {
  validateOwner(row, userId, 'A folder in this backup');
  if (!isNonEmptyString(row.id) || !isNonEmptyString(row.name_encrypted) || !isNonEmptyString(row.iv) || !isNullableId(row.parent_id)) {
    fail('A folder in this backup is malformed.');
  }
  return { id: row.id, user_id: userId, parent_id: row.parent_id ?? null, name_encrypted: row.name_encrypted, iv: row.iv };
}

function validateCredential(row: any, userId: string): CredentialRow {
  validateOwner(row, userId, 'A credential in this backup');
  if (!isNonEmptyString(row.id) || !isNonEmptyString(row.data_encrypted) || !isNonEmptyString(row.iv) || !isNullableId(row.folder_id)) {
    fail('A credential in this backup is malformed.');
  }
  return { id: row.id, user_id: userId, folder_id: row.folder_id ?? null, data_encrypted: row.data_encrypted, iv: row.iv };
}

function validateWrappedKeys(row: any, userId: string): WrappedKeysRow {
  validateOwner(row, userId, 'The key data in this backup');
  const required = ['wrapped_data_key_mp', 'wrapped_data_key_rp', 'master_password_salt', 'recovery_phrase_salt'] as const;
  for (const field of required) {
    if (!isNonEmptyString(row[field])) fail('The key data in this backup is malformed.');
  }
  return {
    user_id: userId,
    wrapped_data_key_mp: row.wrapped_data_key_mp,
    wrapped_data_key_rp: row.wrapped_data_key_rp,
    master_password_salt: row.master_password_salt,
    recovery_phrase_salt: row.recovery_phrase_salt,
    iv_mp: isString(row.iv_mp) ? row.iv_mp : '',
    iv_rp: isString(row.iv_rp) ? row.iv_rp : '',
    ...(Number.isInteger(row.kdf_iterations) ? { kdf_iterations: row.kdf_iterations } : {}),
  };
}

/** Checks the structure and ownership of a parsed backup file. Throws InvalidBackupError. */
export function validateBackup(input: unknown, currentUserId: string): ValidatedBackup {
  if (!currentUserId) fail('You must be signed in to restore a backup.');
  const backup = input as Partial<BackupData> | null;
  if (!backup || typeof backup !== 'object') fail('This file is not a Vaultix backup.');
  if (backup.user_id !== currentUserId) fail('This backup belongs to a different user account.');
  if (!isString(backup.version) || !SUPPORTED_VERSIONS.has(backup.version)) {
    fail(`Unsupported backup version "${String(backup.version)}".`);
  }
  if (backup.folders !== undefined && !Array.isArray(backup.folders)) fail('This backup is malformed (folders).');
  if (backup.credentials !== undefined && !Array.isArray(backup.credentials)) fail('This backup is malformed (credentials).');

  return {
    userId: currentUserId,
    wrappedKeys: backup.wrapped_keys ? validateWrappedKeys(backup.wrapped_keys, currentUserId) : null,
    folders: (backup.folders ?? []).map((f) => validateFolder(f, currentUserId)),
    credentials: (backup.credentials ?? []).map((c) => validateCredential(c, currentUserId)),
  };
}

/** Parses the text of a backup file. Throws InvalidBackupError for non-JSON input. */
export function parseBackupFile(text: string, currentUserId: string): ValidatedBackup {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    fail('This file is not valid JSON.');
  }
  return validateBackup(json, currentUserId);
}

/** Rejects a backup that was encrypted with a different vault key (its items would be unreadable). */
async function assertSameVault(backup: ValidatedBackup, dataKey: CryptoKey): Promise<void> {
  const sample = backup.credentials[0]
    ? { ct: backup.credentials[0].data_encrypted, iv: backup.credentials[0].iv }
    : backup.folders[0]
      ? { ct: backup.folders[0].name_encrypted, iv: backup.folders[0].iv }
      : null;
  if (!sample) return;
  try {
    await decryptData(sample.ct, sample.iv, dataKey);
  } catch {
    fail('This backup was encrypted by a different vault and cannot be imported here.');
  }
}

// --- Export / restore --------------------------------------------------------------

/** Builds the export file content from the encrypted offline cache. */
export function createBackup(userId: string, cache: Pick<VaultCacheData, 'wrapped_keys' | 'folders' | 'credentials'>): BackupData {
  return {
    version: BACKUP_VERSION,
    export_date: new Date().toISOString(),
    user_id: userId,
    wrapped_keys: cache.wrapped_keys,
    folders: cache.folders,
    credentials: cache.credentials,
  };
}

/** Triggers a browser download of the backup as JSON. */
export function downloadBackup(backup: BackupData): void {
  const blob = new Blob([JSON.stringify(backup, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `vaultix-backup-${backup.export_date.split('T')[0]}.json`;
  a.click();
  URL.revokeObjectURL(url);
}

/**
 * Restores folders and credentials (and, on request, the key row) for the current user.
 * Accepts an unvalidated object too: it is always validated first.
 */
export async function restoreBackup(backup: BackupData | ValidatedBackup, currentUserId: string, options: RestoreOptions = {}): Promise<void> {
  const valid = 'userId' in backup ? validateBackup(toBackupData(backup), currentUserId) : validateBackup(backup, currentUserId);

  if (options.verifyKey) await assertSameVault(valid, options.verifyKey);

  if (options.restoreKeys && valid.wrappedKeys) {
    const { error } = await supabase.from('wrapped_keys').insert(valid.wrappedKeys);
    if (error) throw error;
  }

  if (valid.folders.length > 0) {
    const { error } = await supabase.from('folders').upsert(valid.folders);
    if (error) throw error;
  }

  if (valid.credentials.length > 0) {
    const { error } = await supabase.from('credentials').upsert(valid.credentials);
    if (error) throw error;
  }
}

function toBackupData(v: ValidatedBackup): BackupData {
  return {
    version: BACKUP_VERSION,
    export_date: '',
    user_id: v.userId,
    wrapped_keys: v.wrappedKeys,
    folders: v.folders,
    credentials: v.credentials,
  };
}
