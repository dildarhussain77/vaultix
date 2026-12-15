/**
 * Offline encrypted cache (src/lib/cache.ts). IndexedDB is replaced by an in-memory map.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { saveEncryptedVaultCache, loadEncryptedVaultCache, clearEncryptedVaultCache } from './cache';
import { generateDataKey, encryptData, decryptData } from './crypto';

const idb = vi.hoisted(() => new Map<string, any>());
vi.mock('idb-keyval', () => ({
  set: vi.fn(async (k: string, v: any) => {
    idb.set(k, structuredClone(v));
  }),
  get: vi.fn(async (k: string) => idb.get(k)),
  del: vi.fn(async (k: string) => {
    idb.delete(k);
  }),
}));

beforeEach(() => idb.clear());

describe('encrypted vault cache', () => {
  it('returns undefined when nothing is cached', async () => {
    expect(await loadEncryptedVaultCache('nobody')).toBeUndefined();
  });

  it('stores per user under vaultix_cache_<userId> with a lastSync timestamp', async () => {
    const before = Date.now();
    await saveEncryptedVaultCache('u1', { wrapped_keys: { a: 1 }, folders: [], credentials: [] });
    expect(Array.from(idb.keys())).toEqual(['vaultix_cache_u1']);
    const got = await loadEncryptedVaultCache('u1');
    expect(got).toMatchObject({ wrapped_keys: { a: 1 }, folders: [], credentials: [] });
    expect(Date.parse(got!.lastSync)).toBeGreaterThanOrEqual(before - 1);
  });

  it("isolates users: user B never reads user A's cache", async () => {
    await saveEncryptedVaultCache('A', { wrapped_keys: { owner: 'A' }, folders: [], credentials: [] });
    expect(await loadEncryptedVaultCache('B')).toBeUndefined();
  });

  it('overwrites (does not merge) on the next sync, so deleted rows disappear offline too', async () => {
    await saveEncryptedVaultCache('u1', { wrapped_keys: {}, folders: [{ id: 'f1' }], credentials: [{ id: 'c1' }] });
    await saveEncryptedVaultCache('u1', { wrapped_keys: {}, folders: [], credentials: [] });
    expect((await loadEncryptedVaultCache('u1'))!.credentials).toEqual([]);
  });

  it('what the Vault page caches (encrypted rows) holds no plaintext and still decrypts after reload', async () => {
    const dk = await generateDataKey();
    const enc = await encryptData({ title: 'Prod DB', password: 'pg-Secret-77' }, dk);
    await saveEncryptedVaultCache('u1', {
      wrapped_keys: {},
      folders: [],
      credentials: [{ id: 'c1', data_encrypted: enc.cipherTextBase64, iv: enc.ivBase64 }],
    });
    const raw = JSON.stringify(idb.get('vaultix_cache_u1'));
    expect(raw).not.toContain('pg-Secret-77');
    expect(raw).not.toContain('Prod DB');
    const row = (await loadEncryptedVaultCache('u1'))!.credentials[0];
    expect(await decryptData(row.data_encrypted, row.iv, dk)).toEqual({ title: 'Prod DB', password: 'pg-Secret-77' });
  });

  it('clearEncryptedVaultCache removes only that user\'s copy (used on sign-out / revoke)', async () => {
    await saveEncryptedVaultCache('A', { wrapped_keys: {}, folders: [], credentials: [] });
    await saveEncryptedVaultCache('B', { wrapped_keys: {}, folders: [], credentials: [] });
    await clearEncryptedVaultCache('A');
    expect(await loadEncryptedVaultCache('A')).toBeUndefined();
    expect(await loadEncryptedVaultCache('B')).toBeDefined();
  });
});
