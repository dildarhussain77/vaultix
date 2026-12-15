/**
 * Slows down repeated wrong master-password attempts on this device.
 *
 * The first few mistakes are free; after that each failure doubles a lockout window,
 * up to a cap. State lives in localStorage so a page reload does not reset it.
 *
 * Scope: this stops casual guessing on an unlocked device. It cannot slow an offline
 * attack on a stolen encrypted vault; that is what the PBKDF2 cost is for.
 */

export const FREE_ATTEMPTS = 5;
export const BASE_LOCKOUT_MS = 30_000;
export const MAX_LOCKOUT_MS = 15 * 60_000;

interface ThrottleState {
  failures: number;
  lockedUntil: number;
}

const storageKey = (userId: string) => `vaultix_unlock_throttle_${userId}`;

function read(userId: string): ThrottleState {
  try {
    const raw = localStorage.getItem(storageKey(userId));
    const parsed = raw ? JSON.parse(raw) : null;
    if (parsed && Number.isFinite(parsed.failures) && Number.isFinite(parsed.lockedUntil)) return parsed;
  } catch {
    // corrupted entry: start fresh
  }
  return { failures: 0, lockedUntil: 0 };
}

/** Lockout length after the given number of consecutive failures. */
export function lockoutDurationMs(failures: number): number {
  if (failures < FREE_ATTEMPTS) return 0;
  return Math.min(BASE_LOCKOUT_MS * 2 ** (failures - FREE_ATTEMPTS), MAX_LOCKOUT_MS);
}

/** Milliseconds until the next attempt is allowed (0 = allowed now). */
export function getUnlockLockoutRemaining(userId: string, now: number = Date.now()): number {
  return Math.max(0, read(userId).lockedUntil - now);
}

/** Records a wrong password and returns the resulting lockout in ms. */
export function recordFailedUnlock(userId: string, now: number = Date.now()): number {
  const failures = read(userId).failures + 1;
  const lockout = lockoutDurationMs(failures);
  localStorage.setItem(storageKey(userId), JSON.stringify({ failures, lockedUntil: now + lockout }));
  return lockout;
}

export function resetUnlockThrottle(userId: string): void {
  localStorage.removeItem(storageKey(userId));
}
