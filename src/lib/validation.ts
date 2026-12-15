/**
 * Password rules shared by every form that sets a password, so Setup, Recover,
 * sign-up and password reset can never drift apart.
 */

/** Master password: protects the vault offline, so it gets the stricter rule. */
export const MIN_MASTER_PASSWORD_LENGTH = 12;
/** Supabase login password (also limited server-side by the Auth settings). */
export const MIN_LOGIN_PASSWORD_LENGTH = 8;

/** Returns an error message, or null when the new master password is acceptable. */
export function validateNewMasterPassword(password: string, confirmation: string): string | null {
  if (password.length < MIN_MASTER_PASSWORD_LENGTH) {
    return `Master Password must be at least ${MIN_MASTER_PASSWORD_LENGTH} characters long.`;
  }
  if (password.trim().length === 0) {
    return 'Master Password cannot be only spaces.';
  }
  if (password !== confirmation) {
    return 'Passwords do not match.';
  }
  return null;
}

/** Returns an error message, or null when the new login password is acceptable. */
export function validateNewLoginPassword(password: string): string | null {
  if (password.length < MIN_LOGIN_PASSWORD_LENGTH) {
    return `Password must be at least ${MIN_LOGIN_PASSWORD_LENGTH} characters long.`;
  }
  if (password.trim().length === 0) {
    return 'Password cannot be only spaces.';
  }
  return null;
}
