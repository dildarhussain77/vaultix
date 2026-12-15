/**
 * Multi-factor authentication (TOTP authenticator apps) on top of Supabase Auth.
 *
 * MFA is mandatory in Vaultix: a session only counts as signed in once it reaches
 * Authenticator Assurance Level 2 (aal2). The database enforces the same rule through
 * RLS policies, so this module only drives the UI flow; it is not the security boundary.
 *
 * This is the only module that talks to `supabase.auth.mfa`; pages and components use
 * these helpers so the flow stays testable and consistent.
 */
import type { Factor } from '@supabase/supabase-js';
import { supabase } from './supabase';

/** Where a signed-in session stands with respect to the second factor. */
export type MfaStatus =
  /** No verified authenticator yet: the user must enroll one before using the vault. */
  | 'needs-enrollment'
  /** An authenticator exists but this session has not passed it yet (aal1). */
  | 'needs-verification'
  /** This session passed the second factor (aal2). */
  | 'verified';

export interface TotpEnrollment {
  factorId: string;
  /** SVG QR code as a data: URL, ready for an <img src>. */
  qrCode: string;
  /** Base32 secret for manual entry when the QR code cannot be scanned. */
  secret: string;
}

export const TOTP_CODE_LENGTH = 6;
const ISSUER = 'Vaultix';

/** Keeps only digits and caps the length, for use in a code input's onChange. */
export function sanitizeTotpInput(value: string): string {
  return value.replace(/\D/g, '').slice(0, TOTP_CODE_LENGTH);
}

export function isValidTotpCode(code: string): boolean {
  return new RegExp(`^\\d{${TOTP_CODE_LENGTH}}$`).test(code);
}

/**
 * Reads the session's assurance level. Supabase derives it from the access token and
 * the user's verified factors, so no extra round trip is needed.
 */
export async function resolveMfaStatus(): Promise<MfaStatus> {
  const { data, error } = await supabase.auth.mfa.getAuthenticatorAssuranceLevel();
  if (error) throw error;
  if (data.currentLevel === 'aal2') return 'verified';
  if (data.nextLevel === 'aal2') return 'needs-verification';
  return 'needs-enrollment';
}

/** Verified authenticator-app factors of the signed-in user. */
export async function listVerifiedTotpFactors(): Promise<Factor[]> {
  const { data, error } = await supabase.auth.mfa.listFactors();
  if (error) throw error;
  return data.totp;
}

/**
 * Removes enrollments that were started but never confirmed (closed tab, cancelled
 * setup). They would otherwise count towards the per-user factor limit.
 */
async function removeUnverifiedTotpFactors(): Promise<void> {
  const { data, error } = await supabase.auth.mfa.listFactors();
  if (error) throw error;
  const stale = data.all.filter((f) => f.factor_type === 'totp' && f.status === 'unverified');
  for (const factor of stale) {
    const { error: unenrollError } = await supabase.auth.mfa.unenroll({ factorId: factor.id });
    if (unenrollError) throw unenrollError;
  }
}

/** Default label shown in the user's factor list, unique per enrollment. */
export function defaultFactorName(now: Date = new Date()): string {
  const stamp = now.toISOString().slice(0, 16).replace('T', ' ');
  return `Authenticator app (${stamp} UTC)`;
}

/** Starts a new TOTP enrollment. The factor stays unverified until `verifyTotpCode` succeeds. */
export async function startTotpEnrollment(friendlyName: string = defaultFactorName()): Promise<TotpEnrollment> {
  await removeUnverifiedTotpFactors();
  const { data, error } = await supabase.auth.mfa.enroll({ factorType: 'totp', friendlyName, issuer: ISSUER });
  if (error) throw error;
  return { factorId: data.id, qrCode: data.totp.qr_code, secret: data.totp.secret };
}

/**
 * Verifies a 6-digit code for a factor. Works both to confirm a new enrollment and to
 * pass the challenge at sign-in; on success Supabase upgrades the session to aal2.
 */
export async function verifyTotpCode(factorId: string, code: string): Promise<void> {
  if (!isValidTotpCode(code)) {
    throw new Error(`Enter the ${TOTP_CODE_LENGTH}-digit code from your authenticator app.`);
  }
  const { error } = await supabase.auth.mfa.challengeAndVerify({ factorId, code });
  if (error) throw error;
}

/** Cancels an enrollment that was started but not confirmed. */
export async function cancelTotpEnrollment(factorId: string): Promise<void> {
  const { error } = await supabase.auth.mfa.unenroll({ factorId });
  if (error) throw error;
}

/**
 * Removes a verified authenticator. MFA is mandatory, so the last one can never be
 * removed; Supabase additionally requires an aal2 session for this call.
 */
export async function removeTotpFactor(factorId: string, verifiedFactorCount: number): Promise<void> {
  if (verifiedFactorCount <= 1) {
    throw new Error('You must keep at least one authenticator app. Add another one before removing this one.');
  }
  const { error } = await supabase.auth.mfa.unenroll({ factorId });
  if (error) throw error;
}
