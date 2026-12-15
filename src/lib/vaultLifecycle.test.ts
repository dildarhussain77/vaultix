/**
 * End-to-end zero-knowledge lifecycle with the REAL key module (src/lib/vaultKeys.ts):
 * setup -> unlock -> recover -> new master password -> new recovery phrase -> backup,
 * plus compatibility with vaults created before the KDF upgrade.
 *
 * Purpose: prove that access to the vault (master password / recovery phrase) is enforced
 * cryptographically, that users are isolated, and that server-side tampering is detected.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { supabaseMock } from '../test/supabaseMock';
import {
  createVaultKeys,
  unwrapWithMasterPassword,
  unwrapWithRecoveryPhrase,
  wrapForMasterPassword,
  wrapForNewRecoveryPhrase,
  needsKdfUpgrade,
  kdfIterationsOf,
  fetchWrappedKeys,
  loadWrappedKeys,
  insertWrappedKeys,
  verifyMasterPassword,
  regenerateRecoveryPhrase,
  resetMasterPassword,
  upgradeKdfIfNeeded,
  InvalidMasterPasswordError,
  InvalidRecoveryPhraseError,
  type WrappedKeysRow,
} from './vaultKeys';
import {
  encryptData,
  decryptData,
  generateDataKey,
  generateSalt,
  deriveKeyFromPassword,
  deriveKeyFromPhrase,
  wrapDataKey,
  bufferToBase64,
  base64ToBuffer,
  generateRecoveryPhrase,
  normalizeRecoveryPhrase,
  LEGACY_PBKDF2_ITERATIONS_MP,
  PBKDF2_ITERATIONS_MP,
} from './crypto';

vi.mock('./supabase', async () => ({ supabase: (await import('../test/supabaseMock')).supabaseMock.client }));
const idb = vi.hoisted(() => new Map<string, any>());
vi.mock('idb-keyval', () => ({
  get: vi.fn(async (k: string) => idb.get(k)),
  set: vi.fn(async (k: string, v: any) => void idb.set(k, v)),
  del: vi.fn(async (k: string) => void idb.delete(k)),
}));

const MP = 'Tr0ub4dor&3-horse-battery';
const CRED = { title: 'GitHub', username: 'octo', password: 'gh-p@ss-9981', apiKey: 'ghp_abcdef123456' };
const SLOW = { timeout: 120_000 };

/** A vault exactly as the pre-upgrade app created it (300k iterations, no kdf_iterations column). */
async function createLegacyVault(userId: string, masterPassword: string) {
  const dataKey = await generateDataKey();
  const mpSalt = generateSalt();
  const rpSalt = generateSalt();
  const phrase = generateRecoveryPhrase();
  const row: WrappedKeysRow = {
    user_id: userId,
    wrapped_data_key_mp: (await wrapDataKey(dataKey, await deriveKeyFromPassword(masterPassword, mpSalt, LEGACY_PBKDF2_ITERATIONS_MP))).wrappedKeyBase64,
    wrapped_data_key_rp: (await wrapDataKey(dataKey, await deriveKeyFromPhrase(phrase, rpSalt))).wrappedKeyBase64,
    master_password_salt: bufferToBase64(mpSalt),
    recovery_phrase_salt: bufferToBase64(rpSalt),
    iv_mp: '',
    iv_rp: '',
  };
  return { row, phrase, dataKey };
}

/** Serves one wrapped_keys row from the mocked database and applies updates to it. */
function serveRow(initial: WrappedKeysRow) {
  const db = { row: { ...initial } };
  supabaseMock.respond((call) => {
    if (call.table !== 'wrapped_keys') return {};
    const update = supabaseMock.op(call, 'update');
    if (update) {
      db.row = { ...db.row, ...update.args[0] };
      return {};
    }
    return { data: db.row };
  });
  return db;
}

beforeEach(() => {
  supabaseMock.reset();
  idb.clear();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

// -----------------------------------------------------------------------------
describe('vault setup', SLOW, () => {
  it('server row never contains the master password, recovery phrase, or raw data key', async () => {
    const { row, phrase } = await createVaultKeys('user-a', MP);
    const json = JSON.stringify(row);
    expect(json).not.toContain(MP);
    expect(json).not.toContain(phrase);
    const words = phrase.split(' ');
    for (let i = 0; i < words.length - 1; i++) expect(json).not.toContain(`${words[i]} ${words[i + 1]}`);
  });

  it('new vaults record the current KDF cost and independent 16-byte salts', async () => {
    const { row } = await createVaultKeys('user-a', MP);
    expect(row.kdf_iterations).toBe(PBKDF2_ITERATIONS_MP);
    expect(needsKdfUpgrade(row)).toBe(false);
    expect(base64ToBuffer(row.master_password_salt).byteLength).toBe(16);
    expect(base64ToBuffer(row.recovery_phrase_salt).byteLength).toBe(16);
    expect(row.master_password_salt).not.toBe(row.recovery_phrase_salt);
  });

  it('the key row is created with INSERT (an existing vault can never be overwritten)', async () => {
    const { row } = await createVaultKeys('user-a', MP);
    await insertWrappedKeys(row);
    const [call] = supabaseMock.calls;
    expect(supabaseMock.op(call, 'insert')).toBeDefined();
    expect(supabaseMock.op(call, 'upsert')).toBeUndefined();
  });

  it('insert errors (e.g. vault already exists) are surfaced', async () => {
    supabaseMock.respond(() => ({ error: new Error('duplicate key value violates unique constraint "wrapped_keys_pkey"') }));
    const { row } = await createVaultKeys('user-a', MP);
    await expect(insertWrappedKeys(row)).rejects.toThrow(/duplicate key/);
  });
});

// -----------------------------------------------------------------------------
describe('unlock with master password', SLOW, () => {
  it('correct master password unlocks and decrypts data; the session key is NON-extractable', async () => {
    const { row } = await createVaultKeys('user-a', MP);
    const setupKey = await unwrapWithMasterPassword(row, MP, { extractable: true });
    const stored = await encryptData(CRED, setupKey);
    const key = await unwrapWithMasterPassword(row, MP);
    expect(key.extractable).toBe(false);
    expect(await decryptData(stored.cipherTextBase64, stored.ivBase64, key)).toEqual(CRED);
  });

  it.each(['', 'wrong', MP.toUpperCase(), `${MP} `, MP.slice(0, -1)])('rejects wrong master password %j with a typed error', async (guess) => {
    const { row } = await createVaultKeys('user-a', MP);
    await expect(unwrapWithMasterPassword(row, guess)).rejects.toBeInstanceOf(InvalidMasterPasswordError);
  });

  it('detects a server that swaps in a different salt or wrapped key', async () => {
    const a = await createVaultKeys('user-a', MP);
    const b = await createVaultKeys('user-b', MP);
    await expect(unwrapWithMasterPassword({ ...a.row, master_password_salt: bufferToBase64(generateSalt()) }, MP)).rejects.toThrow();
    await expect(unwrapWithMasterPassword({ ...a.row, wrapped_data_key_mp: b.row.wrapped_data_key_mp }, MP)).rejects.toThrow();
  });

  it('detects a server that lowers the advertised KDF cost (key derived with wrong cost fails)', async () => {
    const { row } = await createVaultKeys('user-a', MP);
    await expect(unwrapWithMasterPassword({ ...row, kdf_iterations: LEGACY_PBKDF2_ITERATIONS_MP }, MP)).rejects.toThrow();
  });
});

// -----------------------------------------------------------------------------
describe('legacy vaults (created before the 600k KDF upgrade)', SLOW, () => {
  it('still unlock with their original password and are flagged for upgrade', async () => {
    const { row, dataKey } = await createLegacyVault('user-a', MP);
    expect(kdfIterationsOf(row)).toBe(LEGACY_PBKDF2_ITERATIONS_MP);
    expect(needsKdfUpgrade(row)).toBe(true);
    const stored = await encryptData(CRED, dataKey);
    const key = await unwrapWithMasterPassword(row, MP);
    expect(await decryptData(stored.cipherTextBase64, stored.ivBase64, key)).toEqual(CRED);
  });

  it('their old recovery phrase still works', async () => {
    const { row, phrase } = await createLegacyVault('user-a', MP);
    await expect(unwrapWithRecoveryPhrase(row, phrase)).resolves.toBeDefined();
  });

  it('upgradeKdfIfNeeded re-wraps at 600k with a fresh salt; same password and same data still work', async () => {
    const { row, dataKey } = await createLegacyVault('user-a', MP);
    const stored = await encryptData(CRED, dataKey);
    const db = serveRow(row);

    expect(await upgradeKdfIfNeeded(row, MP)).toBe(true);
    const updateCall = supabaseMock.calls.find((c) => supabaseMock.op(c, 'update'))!;
    expect(supabaseMock.eqFilters(updateCall)).toEqual({ user_id: 'user-a' });

    expect(db.row.kdf_iterations).toBe(PBKDF2_ITERATIONS_MP);
    expect(db.row.master_password_salt).not.toBe(row.master_password_salt);
    const key = await unwrapWithMasterPassword(db.row, MP);
    expect(await decryptData(stored.cipherTextBase64, stored.ivBase64, key)).toEqual(CRED);
  });

  it('upgrade is a no-op for current vaults and never throws', async () => {
    const { row } = await createVaultKeys('user-a', MP);
    expect(await upgradeKdfIfNeeded(row, MP)).toBe(false);
    const legacy = await createLegacyVault('user-b', MP);
    supabaseMock.respond(() => ({ error: new Error('offline') }));
    await expect(upgradeKdfIfNeeded(legacy.row, MP)).resolves.toBe(false);
  });
});

// -----------------------------------------------------------------------------
describe('tenant isolation (user A vs user B)', SLOW, () => {
  it('even with the SAME master password, user B cannot decrypt user A\'s data', async () => {
    const a = await createVaultKeys('user-a', MP);
    const b = await createVaultKeys('user-b', MP);
    expect(a.row.wrapped_data_key_mp).not.toBe(b.row.wrapped_data_key_mp);
    const secretA = await encryptData(CRED, await unwrapWithMasterPassword(a.row, MP));
    await expect(decryptData(secretA.cipherTextBase64, secretA.ivBase64, await unwrapWithMasterPassword(b.row, MP))).rejects.toThrow();
  });

  it("user B's recovery phrase cannot open user A's vault", async () => {
    const a = await createVaultKeys('user-a', MP);
    const b = await createVaultKeys('user-b', 'other-password-123');
    await expect(unwrapWithRecoveryPhrase(a.row, b.phrase)).rejects.toBeInstanceOf(InvalidRecoveryPhraseError);
  });
});

// -----------------------------------------------------------------------------
describe('recovery flow', SLOW, () => {
  it('correct phrase recovers the SAME data key (old credentials stay readable)', async () => {
    const { row, phrase } = await createVaultKeys('user-a', MP);
    const stored = await encryptData(CRED, await unwrapWithMasterPassword(row, MP));
    const recovered = await unwrapWithRecoveryPhrase(row, phrase);
    expect(await decryptData(stored.cipherTextBase64, stored.ivBase64, recovered)).toEqual(CRED);
  });

  it('rejects a phrase with one wrong word or the words reordered', async () => {
    const { row, phrase } = await createVaultKeys('user-a', MP);
    const words = phrase.split(' ');
    const wrong = [...words];
    wrong[5] = wrong[5] === 'zebra' ? 'apple' : 'zebra';
    await expect(unwrapWithRecoveryPhrase(row, wrong.join(' '))).rejects.toThrow('Invalid Recovery Phrase.');
    await expect(unwrapWithRecoveryPhrase(row, [...words].reverse().join(' '))).rejects.toThrow();
  });

  it('accepts UPPERCASE, surrounding whitespace, and double spaces / newlines between words', async () => {
    const { row, phrase } = await createVaultKeys('user-a', MP);
    await expect(unwrapWithRecoveryPhrase(row, `  ${phrase.toUpperCase()}\n`)).resolves.toBeDefined();
    await expect(unwrapWithRecoveryPhrase(row, phrase.split(' ').join('  \n'))).resolves.toBeDefined();
  });

  it('a user TYPING the phrase key by key can enter spaces (raw input kept, normalised on submit)', () => {
    // Recover.tsx: onChange={(e) => setRecoveryPhrase(e.target.value)}
    let state = '';
    for (const ch of 'apple bacon') state = state + ch;
    expect(normalizeRecoveryPhrase(state)).toBe('apple bacon');
  });

  it('after recovery: NEW password unlocks, OLD password is rejected, data still readable', async () => {
    const { row, phrase } = await createVaultKeys('user-a', MP);
    const stored = await encryptData(CRED, await unwrapWithMasterPassword(row, MP));
    const db = serveRow(row);
    const dk = await unwrapWithRecoveryPhrase(row, phrase, { extractable: true });
    await resetMasterPassword('user-a', dk, 'brand-new-master-pw');

    await expect(unwrapWithMasterPassword(db.row, MP)).rejects.toThrow();
    const key = await unwrapWithMasterPassword(db.row, 'brand-new-master-pw');
    expect(await decryptData(stored.cipherTextBase64, stored.ivBase64, key)).toEqual(CRED);
    expect(db.row.kdf_iterations).toBe(PBKDF2_ITERATIONS_MP);
  });

  it('re-wrapping requires the explicit extractable copy (a session key cannot be re-wrapped)', async () => {
    const { row, phrase } = await createVaultKeys('user-a', MP);
    const sessionKey = await unwrapWithRecoveryPhrase(row, phrase);
    await expect(wrapForMasterPassword(sessionKey, 'x'.repeat(12))).rejects.toThrow();
  });
});

// -----------------------------------------------------------------------------
describe('re-authentication and recovery phrase rotation', SLOW, () => {
  it('verifyMasterPassword reads the server row and rejects a wrong password', async () => {
    const { row } = await createVaultKeys('user-a', MP);
    serveRow(row);
    await expect(verifyMasterPassword('user-a', MP)).resolves.toBeDefined();
    await expect(verifyMasterPassword('user-a', 'wrong')).rejects.toBeInstanceOf(InvalidMasterPasswordError);
  });

  it('regenerateRecoveryPhrase REQUIRES the master password and writes nothing when it is wrong', async () => {
    const { row } = await createVaultKeys('user-a', MP);
    serveRow(row);
    await expect(regenerateRecoveryPhrase('user-a', 'wrong')).rejects.toBeInstanceOf(InvalidMasterPasswordError);
    expect(supabaseMock.calls.some((c) => supabaseMock.op(c, 'update'))).toBe(false);
  });

  it('after rotation: old phrase fails, new phrase works, master password unaffected', async () => {
    const { row, phrase } = await createVaultKeys('user-a', MP);
    const db = serveRow(row);
    const newPhrase = await regenerateRecoveryPhrase('user-a', MP);
    expect(newPhrase).not.toBe(phrase);
    await expect(unwrapWithRecoveryPhrase(db.row, phrase)).rejects.toThrow();
    await expect(unwrapWithRecoveryPhrase(db.row, newPhrase)).resolves.toBeDefined();
    await expect(unwrapWithMasterPassword(db.row, MP)).resolves.toBeDefined();
  });

  it('each rotation uses a fresh salt', async () => {
    const dk = await generateDataKey();
    const r1 = await wrapForNewRecoveryPhrase(dk);
    const r2 = await wrapForNewRecoveryPhrase(dk);
    expect(r1.fields.recovery_phrase_salt).not.toBe(r2.fields.recovery_phrase_salt);
  });
});

// -----------------------------------------------------------------------------
describe('loading the key row', SLOW, () => {
  it('returns null when the user has no vault yet', async () => {
    supabaseMock.respond(() => ({ data: null }));
    expect(await fetchWrappedKeys('user-a')).toBeNull();
    expect(supabaseMock.eqFilters(supabaseMock.calls[0])).toEqual({ user_id: 'user-a' });
  });

  it('falls back to the offline cache only when the server cannot be reached', async () => {
    const { row } = await createVaultKeys('user-a', MP);
    idb.set('vaultix_cache_user-a', { wrapped_keys: row, folders: [], credentials: [] });
    supabaseMock.respond(() => {
      throw new Error('offline');
    });
    expect(await loadWrappedKeys('user-a')).toEqual({ row, source: 'cache' });
  });
});

// -----------------------------------------------------------------------------
describe('encrypted backup file', SLOW, () => {
  it('contains no plaintext secrets and is restorable with only the master password', async () => {
    const { row } = await createVaultKeys('user-a', MP);
    const dk = await unwrapWithMasterPassword(row, MP);
    const enc = await encryptData(CRED, dk);
    const file = JSON.stringify({ wrapped_keys: row, credentials: [{ data_encrypted: enc.cipherTextBase64, iv: enc.ivBase64 }] });
    for (const v of [...Object.values(CRED), MP]) expect(file).not.toContain(v);

    const parsed = JSON.parse(file);
    const key = await unwrapWithMasterPassword(parsed.wrapped_keys, MP);
    expect(await decryptData(parsed.credentials[0].data_encrypted, parsed.credentials[0].iv, key)).toEqual(CRED);
    await expect(unwrapWithMasterPassword(parsed.wrapped_keys, 'guess-123')).rejects.toThrow();
  });
});
