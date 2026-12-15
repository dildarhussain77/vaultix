/**
 * Wrong master-password throttling (src/lib/unlockThrottle.ts).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { installBrowserStubs, type BrowserStubs } from '../test/browserStubs';
import {
  FREE_ATTEMPTS,
  BASE_LOCKOUT_MS,
  MAX_LOCKOUT_MS,
  lockoutDurationMs,
  getUnlockLockoutRemaining,
  recordFailedUnlock,
  resetUnlockThrottle,
} from './unlockThrottle';

const USER = 'user-a';
const T0 = 1_000_000;
let env: BrowserStubs;

beforeEach(() => {
  env = installBrowserStubs();
});
afterEach(() => vi.unstubAllGlobals());

describe('lockoutDurationMs', () => {
  it('the first attempts are free', () => {
    for (let f = 0; f < FREE_ATTEMPTS; f++) expect(lockoutDurationMs(f)).toBe(0);
  });

  it('then doubles from the base, capped at the maximum', () => {
    expect(lockoutDurationMs(FREE_ATTEMPTS)).toBe(BASE_LOCKOUT_MS);
    expect(lockoutDurationMs(FREE_ATTEMPTS + 1)).toBe(BASE_LOCKOUT_MS * 2);
    expect(lockoutDurationMs(FREE_ATTEMPTS + 2)).toBe(BASE_LOCKOUT_MS * 4);
    expect(lockoutDurationMs(FREE_ATTEMPTS + 50)).toBe(MAX_LOCKOUT_MS);
  });
});

describe('recording attempts', () => {
  it('locks after the free attempts and unlocks when the window passes', () => {
    for (let i = 1; i < FREE_ATTEMPTS; i++) expect(recordFailedUnlock(USER, T0)).toBe(0);
    expect(getUnlockLockoutRemaining(USER, T0)).toBe(0);

    expect(recordFailedUnlock(USER, T0)).toBe(BASE_LOCKOUT_MS);
    expect(getUnlockLockoutRemaining(USER, T0 + 1_000)).toBe(BASE_LOCKOUT_MS - 1_000);
    expect(getUnlockLockoutRemaining(USER, T0 + BASE_LOCKOUT_MS)).toBe(0);
  });

  it('survives a page reload (state is persisted) and is per user', () => {
    for (let i = 0; i < FREE_ATTEMPTS; i++) recordFailedUnlock(USER, T0);
    expect(env.localStorage.getItem(`vaultix_unlock_throttle_${USER}`)).not.toBeNull();
    expect(getUnlockLockoutRemaining(USER, T0)).toBeGreaterThan(0);
    expect(getUnlockLockoutRemaining('user-b', T0)).toBe(0);
  });

  it('a successful unlock resets the counter', () => {
    for (let i = 0; i < FREE_ATTEMPTS + 2; i++) recordFailedUnlock(USER, T0);
    resetUnlockThrottle(USER);
    expect(getUnlockLockoutRemaining(USER, T0)).toBe(0);
    expect(recordFailedUnlock(USER, T0)).toBe(0);
  });

  it('a corrupted or tampered entry falls back to a clean state instead of crashing', () => {
    env.localStorage.setItem(`vaultix_unlock_throttle_${USER}`, '{"failures":"x"}');
    expect(getUnlockLockoutRemaining(USER, T0)).toBe(0);
    env.localStorage.setItem(`vaultix_unlock_throttle_${USER}`, 'not json');
    expect(() => recordFailedUnlock(USER, T0)).not.toThrow();
  });
});
