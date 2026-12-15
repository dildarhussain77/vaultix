/**
 * Shared password rules (src/lib/validation.ts).
 */
import { describe, it, expect } from 'vitest';
import {
  validateNewMasterPassword,
  validateNewLoginPassword,
  MIN_MASTER_PASSWORD_LENGTH,
  MIN_LOGIN_PASSWORD_LENGTH,
} from './validation';

describe('validateNewMasterPassword', () => {
  const ok = 'correct-horse-battery';

  it('accepts a long enough, confirmed password', () => {
    expect(validateNewMasterPassword(ok, ok)).toBeNull();
  });

  it(`requires at least ${MIN_MASTER_PASSWORD_LENGTH} characters`, () => {
    expect(MIN_MASTER_PASSWORD_LENGTH).toBeGreaterThanOrEqual(12);
    const short = 'a'.repeat(MIN_MASTER_PASSWORD_LENGTH - 1);
    expect(validateNewMasterPassword(short, short)).toMatch(/at least 12/);
    expect(validateNewMasterPassword('a', 'a')).not.toBeNull();
    expect(validateNewMasterPassword('', '')).not.toBeNull();
  });

  it('rejects whitespace-only passwords', () => {
    const spaces = ' '.repeat(20);
    expect(validateNewMasterPassword(spaces, spaces)).toMatch(/spaces/);
  });

  it('requires the confirmation to match exactly', () => {
    expect(validateNewMasterPassword(ok, `${ok} `)).toMatch(/do not match/);
    expect(validateNewMasterPassword(ok, ok.toUpperCase())).toMatch(/do not match/);
  });
});

describe('validateNewLoginPassword', () => {
  it(`requires at least ${MIN_LOGIN_PASSWORD_LENGTH} characters`, () => {
    expect(validateNewLoginPassword('a'.repeat(MIN_LOGIN_PASSWORD_LENGTH - 1))).not.toBeNull();
    expect(validateNewLoginPassword('a'.repeat(MIN_LOGIN_PASSWORD_LENGTH))).toBeNull();
  });

  it('rejects whitespace-only passwords', () => {
    expect(validateNewLoginPassword(' '.repeat(12))).toMatch(/spaces/);
  });
});
