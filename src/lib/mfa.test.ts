/**
 * Mandatory TOTP multi-factor authentication (src/lib/mfa.ts).
 * Supabase Auth MFA is replaced by the recording double in src/test/supabaseMock.ts.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { supabaseMock } from '../test/supabaseMock';
import {
  sanitizeTotpInput,
  isValidTotpCode,
  resolveMfaStatus,
  listVerifiedTotpFactors,
  startTotpEnrollment,
  verifyTotpCode,
  cancelTotpEnrollment,
  removeTotpFactor,
  defaultFactorName,
} from './mfa';

vi.mock('./supabase', async () => ({ supabase: (await import('../test/supabaseMock')).supabaseMock.client }));

const mfa = supabaseMock.client.auth.mfa;

const factor = (id: string, status: 'verified' | 'unverified', factor_type = 'totp') => ({
  id,
  status,
  factor_type,
  friendly_name: id,
  created_at: '2026-01-01T00:00:00Z',
  updated_at: '2026-01-01T00:00:00Z',
});

beforeEach(() => supabaseMock.reset());

// ---------------------------------------------------------------------------
describe('code input validation', () => {
  it.each([
    ['123456', '123456'],
    ['12 34 56', '123456'],
    ['12-34-56', '123456'],
    ['abc123def456', '123456'],
    ['1234567890', '123456'],
    ['<script>1</script>', '1'],
    ['', ''],
  ])('sanitizeTotpInput(%j) -> %j', (input, out) => {
    expect(sanitizeTotpInput(input)).toBe(out);
  });

  it.each(['123456', '000000'])('accepts %j', (c) => expect(isValidTotpCode(c)).toBe(true));
  it.each(['', '12345', '1234567', '12345a', ' 123456', '١٢٣٤٥٦'])('rejects %j', (c) => expect(isValidTotpCode(c)).toBe(false));
});

// ---------------------------------------------------------------------------
describe('resolveMfaStatus (drives the route guards)', () => {
  it('aal2 session -> verified', async () => {
    mfa.getAuthenticatorAssuranceLevel.mockResolvedValue({ data: { currentLevel: 'aal2', nextLevel: 'aal2' }, error: null });
    expect(await resolveMfaStatus()).toBe('verified');
  });

  it('password-only session of a user WITH an authenticator -> needs-verification', async () => {
    mfa.getAuthenticatorAssuranceLevel.mockResolvedValue({ data: { currentLevel: 'aal1', nextLevel: 'aal2' }, error: null });
    expect(await resolveMfaStatus()).toBe('needs-verification');
  });

  it('password-only session of a user WITHOUT an authenticator -> needs-enrollment (MFA is mandatory)', async () => {
    mfa.getAuthenticatorAssuranceLevel.mockResolvedValue({ data: { currentLevel: 'aal1', nextLevel: 'aal1' }, error: null });
    expect(await resolveMfaStatus()).toBe('needs-enrollment');
  });

  it('never reports verified for a null / unknown level', async () => {
    mfa.getAuthenticatorAssuranceLevel.mockResolvedValue({ data: { currentLevel: null, nextLevel: null }, error: null });
    expect(await resolveMfaStatus()).not.toBe('verified');
  });

  it('propagates errors so the caller can fail closed', async () => {
    mfa.getAuthenticatorAssuranceLevel.mockResolvedValue({ data: null, error: new Error('jwt expired') });
    await expect(resolveMfaStatus()).rejects.toThrow('jwt expired');
  });
});

// ---------------------------------------------------------------------------
describe('listVerifiedTotpFactors', () => {
  it('returns only verified TOTP factors', async () => {
    const verified = factor('f1', 'verified');
    mfa.listFactors.mockResolvedValue({ data: { all: [verified, factor('f2', 'unverified')], totp: [verified], phone: [] }, error: null });
    expect(await listVerifiedTotpFactors()).toEqual([verified]);
  });

  it('throws on error', async () => {
    mfa.listFactors.mockResolvedValue({ data: null, error: new Error('nope') });
    await expect(listVerifiedTotpFactors()).rejects.toThrow('nope');
  });
});

// ---------------------------------------------------------------------------
describe('startTotpEnrollment', () => {
  const enrolled = { id: 'new-factor', type: 'totp', totp: { qr_code: 'data:image/svg+xml;utf-8,<svg/>', secret: 'JBSWY3DPEHPK3PXP', uri: 'otpauth://…' } };

  it('enrolls a TOTP factor under the Vaultix issuer and returns QR + secret', async () => {
    mfa.enroll.mockResolvedValue({ data: enrolled, error: null });
    const out = await startTotpEnrollment('My phone');
    expect(mfa.enroll).toHaveBeenCalledWith({ factorType: 'totp', friendlyName: 'My phone', issuer: 'Vaultix' });
    expect(out).toEqual({ factorId: 'new-factor', qrCode: enrolled.totp.qr_code, secret: enrolled.totp.secret });
  });

  it('cleans up abandoned unverified TOTP enrollments first, never touching verified ones', async () => {
    mfa.listFactors.mockResolvedValue({
      data: { all: [factor('stale-1', 'unverified'), factor('keep', 'verified'), factor('stale-2', 'unverified'), factor('phone', 'unverified', 'phone')], totp: [], phone: [] },
      error: null,
    });
    mfa.enroll.mockResolvedValue({ data: enrolled, error: null });
    await startTotpEnrollment();
    expect(mfa.unenroll.mock.calls.map((c: any[]) => c[0].factorId)).toEqual(['stale-1', 'stale-2']);
    expect(mfa.unenroll.mock.invocationCallOrder[1]).toBeLessThan(mfa.enroll.mock.invocationCallOrder[0]);
  });

  it('throws and does not enroll when cleanup fails', async () => {
    mfa.listFactors.mockResolvedValue({ data: { all: [factor('stale', 'unverified')], totp: [], phone: [] }, error: null });
    mfa.unenroll.mockResolvedValue({ data: null, error: new Error('cleanup failed') });
    await expect(startTotpEnrollment()).rejects.toThrow('cleanup failed');
    expect(mfa.enroll).not.toHaveBeenCalled();
  });

  it('surfaces enrollment errors (e.g. factor limit reached)', async () => {
    mfa.enroll.mockResolvedValue({ data: null, error: new Error('too many factors') });
    await expect(startTotpEnrollment()).rejects.toThrow('too many factors');
  });

  it('default factor names are unique per minute and readable', () => {
    expect(defaultFactorName(new Date('2026-12-15T09:30:00Z'))).toBe('Authenticator app (2026-12-15 09:30 UTC)');
    expect(defaultFactorName(new Date('2026-12-15T09:31:00Z'))).not.toBe(defaultFactorName(new Date('2026-12-15T09:30:00Z')));
  });
});

// ---------------------------------------------------------------------------
describe('verifyTotpCode', () => {
  it('rejects malformed codes locally without calling Supabase', async () => {
    for (const bad of ['', '12345', '12345a', '1234567']) {
      await expect(verifyTotpCode('f1', bad)).rejects.toThrow(/6-digit/);
    }
    expect(mfa.challengeAndVerify).not.toHaveBeenCalled();
  });

  it('challenges and verifies the chosen factor', async () => {
    await verifyTotpCode('f1', '123456');
    expect(mfa.challengeAndVerify).toHaveBeenCalledWith({ factorId: 'f1', code: '123456' });
  });

  it('a wrong code is an error (never a silent success)', async () => {
    mfa.challengeAndVerify.mockResolvedValue({ data: null, error: new Error('Invalid TOTP code entered') });
    await expect(verifyTotpCode('f1', '000000')).rejects.toThrow('Invalid TOTP code entered');
  });
});

// ---------------------------------------------------------------------------
describe('removing authenticators', () => {
  it('cancelTotpEnrollment unenrolls the pending factor', async () => {
    await cancelTotpEnrollment('pending');
    expect(mfa.unenroll).toHaveBeenCalledWith({ factorId: 'pending' });
  });

  it('refuses to remove the LAST authenticator (MFA is mandatory) without calling Supabase', async () => {
    await expect(removeTotpFactor('only', 1)).rejects.toThrow(/at least one/);
    await expect(removeTotpFactor('only', 0)).rejects.toThrow(/at least one/);
    expect(mfa.unenroll).not.toHaveBeenCalled();
  });

  it('removes an extra authenticator when a backup remains', async () => {
    await removeTotpFactor('extra', 2);
    expect(mfa.unenroll).toHaveBeenCalledWith({ factorId: 'extra' });
  });

  it('surfaces server refusal (e.g. session is not aal2)', async () => {
    mfa.unenroll.mockResolvedValue({ data: null, error: new Error('AAL2 required') });
    await expect(removeTotpFactor('extra', 2)).rejects.toThrow('AAL2 required');
  });
});
