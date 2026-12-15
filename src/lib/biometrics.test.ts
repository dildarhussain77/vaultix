/**
 * Device biometric gate (src/lib/biometrics.ts): server-side enrollment + cryptographically
 * verified WebAuthn assertions. Uses a real ECDSA authenticator from webauthnFixtures.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { supabaseMock } from '../test/supabaseMock';
import { installBrowserStubs, type BrowserStubs } from '../test/browserStubs';
import { createAuthenticator, RP_ID } from '../test/webauthnFixtures';
import {
  isBiometricsAvailable,
  getBiometricConfig,
  disableBiometrics,
  registerBiometrics,
  verifyBiometrics,
} from './biometrics';
import { getOrCreateDeviceId } from './devices';
import { bufferToBase64 } from './crypto';

vi.mock('./supabase', async () => ({ supabase: (await import('../test/supabaseMock')).supabaseMock.client }));

const USER = 'user-a';
const RAW_ID = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);

let env: BrowserStubs;
let authenticator: Awaited<ReturnType<typeof createAuthenticator>>;
/** This device's user_devices row on the "server". */
let deviceRow: Record<string, any> | null;

function serveDeviceRow() {
  supabaseMock.respond((call) => {
    if (call.table !== 'user_devices') return {};
    const f = supabaseMock.eqFilters(call);
    const matches = !!deviceRow && f.user_id === deviceRow.user_id && f.device_id === deviceRow.device_id;
    const update = supabaseMock.op(call, 'update');
    if (update) {
      if (!matches) return { data: [] };
      Object.assign(deviceRow!, update.args[0]);
      return { data: [{ id: deviceRow!.id }] };
    }
    return { data: matches ? { ...deviceRow } : null };
  });
}

beforeEach(async () => {
  supabaseMock.reset();
  env = installBrowserStubs({ hostname: RP_ID });
  env.window.PublicKeyCredential = { isUserVerifyingPlatformAuthenticatorAvailable: vi.fn(async () => true) };
  authenticator = await createAuthenticator();
  env.navigator.credentials.create.mockImplementation(async () => ({
    rawId: RAW_ID.buffer,
    response: { getPublicKey: () => authenticator.spki.buffer, getPublicKeyAlgorithm: () => -7 },
  }));
  env.navigator.credentials.get.mockImplementation(async ({ publicKey }: any) => ({
    response: await authenticator.sign({ challenge: publicKey.challenge }),
  }));
  deviceRow = { id: 'row-1', user_id: USER, device_id: getOrCreateDeviceId() };
  serveDeviceRow();
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('isBiometricsAvailable', () => {
  it('false when WebAuthn is not supported', async () => {
    delete env.window.PublicKeyCredential;
    expect(await isBiometricsAvailable()).toBe(false);
  });

  it('reflects platform authenticator availability and never throws', async () => {
    expect(await isBiometricsAvailable()).toBe(true);
    env.window.PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable.mockRejectedValue(new Error('x'));
    expect(await isBiometricsAvailable()).toBe(false);
  });
});

describe('registerBiometrics (enrollment)', () => {
  it('requires a platform authenticator WITH user verification, bound to this hostname', async () => {
    await registerBiometrics(USER, 'a@example.com');
    const { publicKey } = env.navigator.credentials.create.mock.calls[0][0];
    expect(publicKey.rp).toEqual({ name: 'Vaultix', id: RP_ID });
    expect(publicKey.authenticatorSelection).toEqual({ authenticatorAttachment: 'platform', userVerification: 'required' });
    expect(publicKey.pubKeyCredParams.map((p: any) => p.alg).sort()).toEqual([-257, -7]);
    expect(publicKey.challenge.byteLength).toBe(32);
  });

  it('stores credential id + PUBLIC key on the server row of THIS device (no secret material)', async () => {
    await registerBiometrics(USER, 'a@example.com');
    expect(deviceRow).toMatchObject({
      biometric_credential_id: bufferToBase64(RAW_ID),
      biometric_public_key: bufferToBase64(authenticator.spki),
      biometric_algorithm: -7,
    });
    const update = supabaseMock.calls.find((c) => supabaseMock.op(c, 'update'))!;
    expect(supabaseMock.eqFilters(update)).toEqual({ user_id: USER, device_id: getOrCreateDeviceId() });
  });

  it('refuses browsers that cannot expose the public key (assertions could not be verified)', async () => {
    env.navigator.credentials.create.mockResolvedValue({ rawId: RAW_ID.buffer, response: {} });
    await expect(registerBiometrics(USER, 'a@example.com')).rejects.toThrow(/securely/);
    expect(deviceRow!.biometric_credential_id).toBeUndefined();
  });

  it('throws and stores nothing when unsupported, cancelled, or rejected', async () => {
    env.navigator.credentials.create.mockResolvedValueOnce(null);
    await expect(registerBiometrics(USER, 'a@example.com')).rejects.toThrow();
    env.navigator.credentials.create.mockRejectedValueOnce(new DOMException('NotAllowedError'));
    await expect(registerBiometrics(USER, 'a@example.com')).rejects.toThrow();
    delete env.window.PublicKeyCredential;
    await expect(registerBiometrics(USER, 'a@example.com')).rejects.toThrow(/not supported/);
    expect(await getBiometricConfig(USER)).toBeNull();
  });

  it('fails when this device has no registered row (e.g. revoked)', async () => {
    deviceRow = null;
    await expect(registerBiometrics(USER, 'a@example.com')).rejects.toThrow(/not registered/);
  });
});

describe('getBiometricConfig / disableBiometrics', () => {
  it('null when not enrolled; config after enrollment; null again after disable', async () => {
    expect(await getBiometricConfig(USER)).toBeNull();
    await registerBiometrics(USER, 'a@example.com');
    expect(await getBiometricConfig(USER)).toMatchObject({ credentialId: bufferToBase64(RAW_ID), algorithm: -7 });
    await disableBiometrics(USER);
    expect(deviceRow!.biometric_credential_id).toBeNull();
    expect(await getBiometricConfig(USER)).toBeNull();
  });

  it("is scoped per user: user B never sees user A's enrollment", async () => {
    await registerBiometrics(USER, 'a@example.com');
    expect(await getBiometricConfig('user-b')).toBeNull();
  });

  it('works offline from the local copy, and ignores the legacy local format', async () => {
    await registerBiometrics(USER, 'a@example.com');
    supabaseMock.respond(() => {
      throw new Error('offline');
    });
    expect(await getBiometricConfig(USER)).not.toBeNull();
    env.localStorage.setItem(`vaultix_biometric_${USER}`, JSON.stringify({ enabled: true, credentialId: 'AA==' }));
    expect(await getBiometricConfig(USER)).toBeNull();
  });
});

describe('verifyBiometrics (unlock gate)', () => {
  it('returns true without prompting when not enrolled on this device (by design)', async () => {
    expect(await verifyBiometrics(USER)).toBe(true);
    expect(env.navigator.credentials.get).not.toHaveBeenCalled();
  });

  it('accepts a genuine fingerprint/face assertion for the enrolled credential', async () => {
    await registerBiometrics(USER, 'a@example.com');
    expect(await verifyBiometrics(USER)).toBe(true);
    const { publicKey } = env.navigator.credentials.get.mock.calls[0][0];
    expect(publicKey.userVerification).toBe('required');
    expect(publicKey.rpId).toBe(RP_ID);
    expect(bufferToBase64(publicKey.allowCredentials[0].id)).toBe(bufferToBase64(RAW_ID));
  });

  it('false when the user cancels / fails the fingerprint', async () => {
    await registerBiometrics(USER, 'a@example.com');
    env.navigator.credentials.get.mockRejectedValue(new DOMException('NotAllowedError'));
    expect(await verifyBiometrics(USER)).toBe(false);
  });

  it('the assertion signature is verified: any object that merely looks right is rejected', async () => {
    await registerBiometrics(USER, 'a@example.com');
    for (const forged of [null, { forged: true }, { response: {} }, { response: { authenticatorData: new Uint8Array(37), clientDataJSON: new Uint8Array(2), signature: new Uint8Array(8) } }]) {
      env.navigator.credentials.get.mockResolvedValueOnce(forged);
      expect(await verifyBiometrics(USER)).toBe(false);
    }
  });

  it('an assertion from another authenticator is rejected', async () => {
    await registerBiometrics(USER, 'a@example.com');
    const other = await createAuthenticator();
    env.navigator.credentials.get.mockImplementationOnce(async ({ publicKey }: any) => ({ response: await other.sign({ challenge: publicKey.challenge }) }));
    expect(await verifyBiometrics(USER)).toBe(false);
  });

  it('the gate cannot be bypassed by deleting the localStorage copy (server is the source of truth)', async () => {
    await registerBiometrics(USER, 'a@example.com');
    env.localStorage.removeItem(`vaultix_biometric_${USER}`);
    env.navigator.credentials.get.mockResolvedValueOnce({ forged: true });
    expect(await verifyBiometrics(USER)).toBe(false);
  });
});
