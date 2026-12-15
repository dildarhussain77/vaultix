/**
 * Authorization & validation tests for backup restore (src/lib/backup.ts).
 * Supabase is replaced by a recording double; RLS is NOT simulated, so these tests
 * show what the CLIENT enforces on its own (defence in depth).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { supabaseMock } from '../test/supabaseMock';
import { restoreBackup, parseBackupFile, validateBackup, createBackup, InvalidBackupError, type BackupData } from './backup';
import { generateDataKey, encryptData } from './crypto';

vi.mock('./supabase', async () => ({ supabase: (await import('../test/supabaseMock')).supabaseMock.client }));

const ME = 'abcdef12-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-2222-2222-222222222222';

const validBackup = (): BackupData => ({
  version: '1.0',
  export_date: '2026-01-01T00:00:00.000Z',
  user_id: ME,
  wrapped_keys: {
    user_id: ME,
    wrapped_data_key_mp: 'AAAA',
    wrapped_data_key_rp: 'BBBB',
    master_password_salt: 'CCCC',
    recovery_phrase_salt: 'DDDD',
    iv_mp: '',
    iv_rp: '',
  },
  folders: [{ id: 'f1', user_id: ME, name_encrypted: 'x', iv: 'y', parent_id: null }],
  credentials: [{ id: 'c1', user_id: ME, data_encrypted: 'x', iv: 'y', folder_id: 'f1' }],
});

beforeEach(() => supabaseMock.reset());

describe('restoreBackup - ownership check', () => {
  it("rejects a backup that belongs to another account and touches NO table", async () => {
    await expect(restoreBackup({ ...validBackup(), user_id: OTHER }, ME)).rejects.toThrow(/different user/);
    expect(supabaseMock.calls).toHaveLength(0);
  });

  it('rejects a backup with no user_id', async () => {
    const b: any = validBackup();
    delete b.user_id;
    await expect(restoreBackup(b, ME)).rejects.toThrow(/different user/);
    expect(supabaseMock.calls).toHaveLength(0);
  });

  it('rejects when the current user id is empty (unauthenticated caller)', async () => {
    await expect(restoreBackup(validBackup(), '')).rejects.toThrow();
    expect(supabaseMock.calls).toHaveLength(0);
  });

  it('user_id comparison is exact (no case-folding / prefix tricks)', async () => {
    await expect(restoreBackup({ ...validBackup(), user_id: ME.toUpperCase() }, ME)).rejects.toThrow();
    await expect(restoreBackup({ ...validBackup(), user_id: `${ME} ` }, ME)).rejects.toThrow();
  });
});

describe('restoreBackup - write order and error handling', () => {
  it('by default restores folders -> credentials only (upsert) and NEVER touches the key row', async () => {
    await restoreBackup(validBackup(), ME);
    expect(supabaseMock.calls.map((c) => c.table)).toEqual(['folders', 'credentials']);
    for (const c of supabaseMock.calls) expect(supabaseMock.op(c, 'upsert')).toBeDefined();
  });

  it('restoreKeys (Setup page, no vault yet) INSERTS the key row first, never upserts it', async () => {
    await restoreBackup(validBackup(), ME, { restoreKeys: true });
    expect(supabaseMock.calls.map((c) => c.table)).toEqual(['wrapped_keys', 'folders', 'credentials']);
    expect(supabaseMock.op(supabaseMock.calls[0], 'insert')).toBeDefined();
    expect(supabaseMock.op(supabaseMock.calls[0], 'upsert')).toBeUndefined();
  });

  it('skips empty folder / credential arrays and missing keys', async () => {
    await restoreBackup({ ...validBackup(), wrapped_keys: null, folders: [], credentials: [] }, ME);
    expect(supabaseMock.calls).toHaveLength(0);
  });

  it('stops at the first failing stage (no partial credential write if keys failed)', async () => {
    supabaseMock.respond((c) => (c.table === 'wrapped_keys' ? { error: new Error('RLS violation') } : {}));
    await expect(restoreBackup(validBackup(), ME, { restoreKeys: true })).rejects.toThrow('RLS violation');
    expect(supabaseMock.calls.map((c) => c.table)).toEqual(['wrapped_keys']);
  });

  it('propagates folder errors and does not write credentials', async () => {
    supabaseMock.respond((c) => (c.table === 'folders' ? { error: new Error('folders failed') } : {}));
    await expect(restoreBackup(validBackup(), ME)).rejects.toThrow('folders failed');
    expect(supabaseMock.calls.map((c) => c.table)).toEqual(['folders']);
  });

  it('propagates credential errors', async () => {
    supabaseMock.respond((c) => (c.table === 'credentials' ? { error: new Error('creds failed') } : {}));
    await expect(restoreBackup(validBackup(), ME)).rejects.toThrow('creds failed');
  });
});

describe('restoreBackup - validation of untrusted backup files', () => {
  it("rejects nested credential rows owned by another user, before any write", async () => {
    const b = validBackup();
    b.credentials[0].user_id = OTHER;
    await expect(restoreBackup(b, ME)).rejects.toBeInstanceOf(InvalidBackupError);
    expect(supabaseMock.calls).toHaveLength(0);
  });

  it("rejects nested folder rows owned by another user", async () => {
    const b = validBackup();
    b.folders[0].user_id = OTHER;
    await expect(restoreBackup(b, ME)).rejects.toThrow(/different user/);
  });

  it("rejects wrapped_keys for another user", async () => {
    const b = validBackup();
    b.wrapped_keys.user_id = OTHER;
    await expect(restoreBackup(b, ME)).rejects.toThrow(/different user/);
  });

  it.each([
    ['plaintext instead of ciphertext', { id: 'c1', user_id: ME, password: 'plaintext!!' }],
    ['missing iv', { id: 'c1', user_id: ME, data_encrypted: 'x' }],
    ['empty ciphertext', { id: 'c1', user_id: ME, data_encrypted: '', iv: 'y' }],
    ['non-string folder_id', { id: 'c1', user_id: ME, data_encrypted: 'x', iv: 'y', folder_id: 42 }],
  ])('rejects a malformed credential row (%s)', async (_l, row) => {
    const b = validBackup();
    b.credentials = [row];
    await expect(restoreBackup(b, ME)).rejects.toThrow(/malformed/);
  });

  it('rejects unknown backup versions', async () => {
    await expect(restoreBackup({ ...validBackup(), version: '999' }, ME)).rejects.toThrow(/Unsupported backup version/);
  });

  it('rejects non-array folders / credentials', async () => {
    await expect(restoreBackup({ ...validBackup(), credentials: {} as any }, ME)).rejects.toThrow(/malformed/);
  });

  it('copies ONLY known columns (extra fields in the file cannot reach the database)', async () => {
    const b = validBackup();
    (b.credentials[0] as any).created_at = '1999-01-01';
    (b.credentials[0] as any).is_admin = true;
    await restoreBackup(b, ME);
    const credCall = supabaseMock.calls.find((c) => c.table === 'credentials')!;
    expect(supabaseMock.op(credCall, 'upsert')!.args[0]).toEqual([
      { id: 'c1', user_id: ME, folder_id: 'f1', data_encrypted: 'x', iv: 'y' },
    ]);
  });

  it('importing never silently replaces the CURRENT wrapped keys (old password / phrase cannot come back)', async () => {
    await restoreBackup(validBackup(), ME);
    expect(supabaseMock.calls.some((c) => c.table === 'wrapped_keys')).toBe(false);
  });
});

describe('restoreBackup - same-vault check (verifyKey)', () => {
  it('accepts a backup whose items decrypt with the current vault key', async () => {
    const key = await generateDataKey();
    const enc = await encryptData({ title: 't' }, key);
    const b = validBackup();
    b.credentials[0] = { ...b.credentials[0], data_encrypted: enc.cipherTextBase64, iv: enc.ivBase64 };
    await expect(restoreBackup(b, ME, { verifyKey: key })).resolves.toBeUndefined();
  });

  it('rejects a backup from a different vault before writing anything', async () => {
    const enc = await encryptData({ title: 't' }, await generateDataKey());
    const b = validBackup();
    b.credentials[0] = { ...b.credentials[0], data_encrypted: enc.cipherTextBase64, iv: enc.ivBase64 };
    await expect(restoreBackup(b, ME, { verifyKey: await generateDataKey() })).rejects.toThrow(/different vault/);
    expect(supabaseMock.calls).toHaveLength(0);
  });
});

describe('parseBackupFile / createBackup', () => {
  it('rejects non-JSON text with a clear error', () => {
    expect(() => parseBackupFile('not json {', ME)).toThrow('This file is not valid JSON.');
  });

  it('rejects JSON that is not a backup object', () => {
    expect(() => parseBackupFile('null', ME)).toThrow(/not a Vaultix backup/);
    expect(() => parseBackupFile('[1,2]', ME)).toThrow();
  });

  it('createBackup -> JSON -> parseBackupFile round-trips for the same user only', () => {
    const file = JSON.stringify(createBackup(ME, { wrapped_keys: validBackup().wrapped_keys, folders: validBackup().folders, credentials: validBackup().credentials }));
    const parsed = parseBackupFile(file, ME);
    expect(parsed.credentials).toHaveLength(1);
    expect(parsed.wrappedKeys?.user_id).toBe(ME);
    expect(() => parseBackupFile(file, OTHER)).toThrow(/different user/);
  });

  it('validateBackup requires a signed-in user', () => {
    expect(() => validateBackup(validBackup(), '')).toThrow(/signed in/);
  });
});
