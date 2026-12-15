/**
 * Static security-policy checks over the app source (routes, auth flows, validation,
 * data-access scoping, XSS sinks, CSP, secrets, logging).
 *
 * The page components need a DOM + React Testing Library to render, which this project
 * does not install; instead these tests read the source as text (Vite raw imports) and
 * assert the security-relevant invariants. They are heuristics: if you refactor a page
 * and a check breaks, update the regex, but keep the intent.
 *
 *   it(...)                -> invariant that holds today; must keep holding.
 *   it.fails('[GAP] ...')  -> desired behaviour NOT implemented yet (passes while missing).
 */
import { describe, it, expect } from 'vitest';

const SRC = import.meta.glob<string>(
  ['/src/**/*.{ts,tsx}', '!/src/**/*.test.ts', '!/src/test/**'],
  { query: '?raw', import: 'default', eager: true },
);
const ROOT = import.meta.glob<string>(['/index.html', '/.gitignore', '/.github/workflows/*.yml'], {
  query: '?raw',
  import: 'default',
  eager: true,
});
const MIGRATIONS = import.meta.glob<string>(['/supabase/**/*.sql'], { query: '?raw', import: 'default', eager: true });

const file = (p: string): string => {
  const s = SRC[p] ?? ROOT[p];
  if (s === undefined) throw new Error(`missing ${p}`);
  return s;
};

/** Body of `const name = ...` up to the next sibling `const x =` / `return (` at 2-space indent. */
function fn(src: string, name: string): string {
  const start = src.indexOf(`const ${name} =`);
  if (start < 0) throw new Error(`function ${name} not found`);
  const rest = src.slice(start + 1);
  const m = rest.search(/\n  (const \w+ =|return \(|function |useEffect\()/);
  return src.slice(start, m < 0 ? undefined : start + 1 + m);
}

/** Every `supabase.from('<table>')...` chain (up to the terminating `;`). */
function supabaseChains(src: string): string[] {
  return Array.from(src.matchAll(/supabase\s*\.from\('(\w+)'\)[\s\S]*?;/g), (m) => m[0]);
}

const App = file('/src/App.tsx');
const Auth = file('/src/pages/Auth.tsx');
const Setup = file('/src/pages/Setup.tsx');
const Unlock = file('/src/pages/Unlock.tsx');
const Recover = file('/src/pages/Recover.tsx');
const ResetPassword = file('/src/pages/ResetPassword.tsx');
const Settings = file('/src/pages/Settings.tsx');
const Vault = file('/src/pages/Vault.tsx');
const AuthCtx = file('/src/context/AuthContext.tsx');
const MfaPage = file('/src/pages/Mfa.tsx');
const MfaLib = file('/src/lib/mfa.ts');
const MfaSettings = file('/src/components/mfa/MfaSettingsSection.tsx');
const VaultKeys = file('/src/lib/vaultKeys.ts');
const BackupLib = file('/src/lib/backup.ts');
const Reauth = file('/src/hooks/useMasterPasswordReauth.ts');
const MIGRATION_SQL = Object.values(MIGRATIONS).join('\n');
const VaultCtx = file('/src/context/VaultContext.tsx');
const indexHtml = file('/index.html');

// ===========================================================================
describe('Authorization: route guards (App.tsx)', () => {
  const routes = new Map<string, string>();
  for (const chunk of App.split('<Route path="').slice(1)) {
    routes.set(chunk.slice(0, chunk.indexOf('"')), chunk);
  }

  it('found the expected routes', () => {
    expect([...routes.keys()].sort()).toEqual(
      ['/*', '/auth', '/devices', '/mfa', '/notifications', '/recover', '/reset-password', '/security-guide', '/settings', '/setup', '/unlock'].sort(),
    );
  });

  it.each(['/setup', '/unlock', '/recover', '/settings', '/devices', '/notifications', '/security-guide', '/*'])(
    '%s requires a fully signed-in session: password + second factor (ProtectedRoute)',
    (p) => {
      expect(routes.get(p)).toContain('<ProtectedRoute>');
    },
  );

  it.each(['/settings', '/devices', '/notifications', '/security-guide', '/*'])(
    '%s additionally requires an unlocked vault (VaultRoute)',
    (p) => {
      expect(routes.get(p)).toContain('<VaultRoute>');
    },
  );

  it('ProtectedRoute: no session -> /auth, session without second factor -> /mfa', () => {
    const guard = App.slice(App.indexOf('function ProtectedRoute'), App.indexOf('function MfaRoute'));
    expect(guard).toMatch(/if \(!session\)\s*\{\s*return <Navigate to="\/auth"/);
    expect(guard).toMatch(/if \(mfaStatus !== 'verified'\)\s*\{\s*return <Navigate to="\/mfa"/);
  });

  it('/mfa is only for password sessions that are not yet aal2', () => {
    expect(routes.get('/mfa')).toContain('<MfaRoute>');
    const guard = App.slice(App.indexOf('function MfaRoute'), App.indexOf('function VaultRoute'));
    expect(guard).toMatch(/if \(!session\)\s*\{\s*return <Navigate to="\/auth"/);
    expect(guard).toMatch(/if \(mfaStatus === 'verified'\)\s*\{\s*return <Navigate to="\/"/);
  });

  it('VaultRoute denies when the data key is not in memory', () => {
    expect(App).toMatch(/if \(!dataKey\)\s*\{\s*return <Navigate to="\/unlock"/);
  });

  it('/auth is only shown without a session; a password session continues to /mfa', () => {
    expect(routes.get('/auth')).toMatch(/!session \? <Auth \/> : <Navigate to=\{mfaStatus === 'verified' \? '\/' : '\/mfa'\}/);
  });

  it('/unlock and /recover bounce away once the vault is already unlocked', () => {
    expect(routes.get('/unlock')).toMatch(/!dataKey \? <Unlock \/> : <Navigate/);
    expect(routes.get('/recover')).toMatch(/!dataKey \? <Recover \/> : <Navigate/);
  });

  it('auth children are not rendered until the initial session check finishes (no flash of protected UI)', () => {
    expect(AuthCtx).toContain('{!loading && children}');
  });

  it('/reset-password only allows updateUser() for a PASSWORD_RECOVERY session, after the second factor', () => {
    expect(AuthCtx).toMatch(/if \(event === 'PASSWORD_RECOVERY'\) setIsPasswordRecovery\(true\)/);
    expect(ResetPassword).toMatch(/const isRecoverySession = !!session && isPasswordRecovery;/);
    expect(ResetPassword).toMatch(/if \(!isRecoverySession\)\s*\{\s*return \(/);
    expect(ResetPassword).toMatch(/if \(needsSecondFactor\)\s*\{\s*return \([\s\S]*?<TotpChallenge/);
    // updateUser only appears in the handler reached after both checks
    expect(ResetPassword.match(/updateUser\(/g)).toHaveLength(1);
  });

  it('after a password reset the user is signed out and must sign in again', () => {
    expect(fn(ResetPassword, 'handleReset')).toMatch(/updateUser\(\{ password \}\)[\s\S]*?await signOut\(\)/);
  });
});

// ===========================================================================
describe('Authentication: password + mandatory TOTP MFA', () => {
  const handleAuth = fn(Auth, 'handleAuth');

  it('the password step never marks the user as fully signed in on its own', () => {
    expect(Auth).not.toMatch(/setDeviceVerified|mfaStatus|navigate\(/);
  });

  it('the old browser-only email-OTP / device-trust gate is gone', () => {
    for (const src of [Auth, AuthCtx]) {
      expect(src).not.toMatch(/signInWithOtp|verifyOtp|isDeviceRegistered|isDeviceVerified/);
    }
  });

  it('signed-in state comes from the Supabase assurance level (aal2), not from client flags', () => {
    expect(MfaLib).toMatch(/getAuthenticatorAssuranceLevel\(\)/);
    expect(MfaLib).toMatch(/currentLevel === 'aal2'\) return 'verified'/);
    expect(AuthCtx).toMatch(/resolveMfaStatus\(\)/);
  });

  it('fails CLOSED: if the assurance level cannot be read the user must enter the code again', () => {
    expect(fn(AuthCtx, 'syncSession')).toMatch(/catch \(err\)\s*\{[\s\S]*?mfaStatus = 'needs-verification'/);
  });

  it('session and MFA status are published together (no window with a session but unknown MFA state)', () => {
    expect(fn(AuthCtx, 'syncSession')).toMatch(/setAuth\(\{ session, mfaStatus \}\)/);
  });

  it('stale auth checks cannot overwrite newer ones', () => {
    expect(fn(AuthCtx, 'syncSession')).toMatch(/if \(seq !== syncSeq\.current\) return;/);
  });

  it('onAuthStateChange callback is synchronous (async callbacks can deadlock supabase-js)', () => {
    expect(AuthCtx).toMatch(/onAuthStateChange\(\(event, session\) => \{/);
    expect(AuthCtx).not.toMatch(/onAuthStateChange\(async/);
    const callback = AuthCtx.slice(AuthCtx.indexOf('onAuthStateChange('), AuthCtx.indexOf('return () => subscription.unsubscribe()'));
    expect(callback).not.toMatch(/\bawait\b/);
    expect(callback).toMatch(/setTimeout\(\(\) => \{\s*syncSession\(session\)/);
  });

  it('a device is registered only after the second factor passed, and BEFORE routes see the session', () => {
    const sync = fn(AuthCtx, 'syncSession');
    expect(sync).toMatch(/if \(mfaStatus === 'verified'\)\s*\{[^}]*await registerCurrentDevice\(session\.user\.id, sessionIdFromAccessToken\(session\.access_token\)\)/);
    expect(sync.indexOf('await registerCurrentDevice')).toBeLessThan(sync.indexOf('setAuth({ session, mfaStatus })'));
  });

  it('users without an authenticator must enroll one (MFA is mandatory)', () => {
    expect(MfaPage).toMatch(/isEnrollment \? \([\s\S]*?<TotpEnrollment|isEnrollment \?\s*\(\s*<TotpEnrollment/);
  });

  it('the MFA screen offers sign-out, which ends the half-authenticated password session', () => {
    expect(MfaPage).toMatch(/onClick=\{signOut\}/);
  });

  it('the TOTP secret is shown only on request and never logged', () => {
    const enrollUi = file('/src/components/mfa/TotpEnrollment.tsx');
    expect(enrollUi).toMatch(/showSecret \?/);
    expect(enrollUi + MfaLib).not.toMatch(/console\.\w+\([^)]*(secret|qrCode|qr_code)/);
  });

  it('the last authenticator cannot be removed from Settings', () => {
    expect(MfaSettings).toMatch(/disabled=\{factors\.length <= 1\}/);
    expect(MfaLib).toMatch(/if \(verifiedFactorCount <= 1\)/);
  });

  it.each(['credentials', 'folders', 'wrapped_keys', 'user_devices'])(
    'database enforces the second factor on %s: RESTRICTIVE aal2 policy for reads AND writes',
    (t) => {
      const sql = Object.values(MIGRATIONS).join('\n');
      const policy = sql.match(new RegExp(`CREATE POLICY "require_mfa_aal2" ON "public"\\."${t}"[^;]*;`))?.[0] ?? '';
      // RESTRICTIVE is essential: a PERMISSIVE aal2 policy would OR with the owner policy
      // and expose every user's rows to any aal2 session.
      expect(policy).toMatch(/AS RESTRICTIVE TO "authenticated"/);
      expect(policy).toMatch(/USING \(\(\( SELECT \("auth"\."jwt"\(\) ->> 'aal'::"text"\)\) = 'aal2'::"text"\)\)/);
      expect(policy).toMatch(/WITH CHECK \(\(\( SELECT \("auth"\."jwt"\(\) ->> 'aal'::"text"\)\) = 'aal2'::"text"\)\)/);
    },
  );

  it('sign-up enforces the shared minimum login-password rule before calling Supabase', () => {
    expect(handleAuth).toMatch(/if \(isSignUp\)\s*\{\s*const validationError = validateNewLoginPassword\(password\);/);
    expect(handleAuth.indexOf('validateNewLoginPassword')).toBeLessThan(handleAuth.indexOf('signUp('));
  });
});

// ===========================================================================
describe('Input validation', () => {
  it('Setup and Recover both use the shared master-password rule (>= 12 chars + confirmation) BEFORE any key work', () => {
    const setup = fn(Setup, 'handleSetup');
    expect(setup).toMatch(/validateNewMasterPassword\(masterPassword, confirmPassword\)/);
    expect(setup.indexOf('validateNewMasterPassword')).toBeLessThan(setup.indexOf('createVaultKeys('));
    const recover = fn(Recover, 'handleResetPassword');
    expect(recover).toMatch(/validateNewMasterPassword\(newMasterPassword, confirmPassword\)/);
    expect(recover.indexOf('validateNewMasterPassword')).toBeLessThan(recover.indexOf('resetMasterPassword('));
  });

  it('ResetPassword uses the shared login-password rule before updateUser()', () => {
    const h = fn(ResetPassword, 'handleReset');
    expect(h.indexOf('validateNewLoginPassword(password)')).toBeGreaterThan(-1);
    expect(h.indexOf('validateNewLoginPassword')).toBeLessThan(h.indexOf('updateUser('));
  });

  it('Recover: the phrase textarea keeps raw input (typing spaces works); normalisation happens on submit', () => {
    expect(Recover).toMatch(/onChange=\{\(e\) => setRecoveryPhrase\(e\.target\.value\)\}/);
    expect(VaultKeys).toMatch(/deriveKeyFromPhrase\(normalizeRecoveryPhrase\(phrase\)/);
  });

  it('backup files are parsed and validated by the shared backup module inside try/catch', () => {
    expect(fn(Setup, 'handleFileUpload')).toMatch(/try\s*\{[\s\S]*parseBackupFile\(/);
    expect(fn(Settings, 'handleImportBackup')).toMatch(/try\s*\{[\s\S]*parseBackupFile\(/);
    expect(BackupLib).toMatch(/try\s*\{\s*json = JSON\.parse\(text\);/);
  });

  it('only the Setup page (no vault yet) may restore the key row; Settings import must match the current vault', () => {
    expect(fn(Setup, 'handleFileUpload')).toMatch(/restoreBackup\(backup, user\.id, \{ restoreKeys: true \}\)/);
    expect(fn(Settings, 'handleImportBackup')).toMatch(/restoreBackup\(backup, user\.id, \{ verifyKey: dataKey \}\)/);
    expect(BackupLib).toMatch(/if \(options\.restoreKeys && valid\.wrappedKeys\)\s*\{\s*const \{ error \} = await supabase\.from\('wrapped_keys'\)\.insert\(/);
  });
});

// ===========================================================================
describe('Vault unlock (Unlock.tsx / Recover.tsx)', () => {
  const handleUnlock = fn(Unlock, 'handleUnlock');

  it('a wrong password yields a generic error (no oracle about which part failed)', () => {
    expect(VaultKeys).toMatch(/super\('Invalid Master Password\.'\)/);
    expect(handleUnlock).toMatch(/"Invalid Master Password\."/);
  });

  it('master password is wiped from React state before key derivation', () => {
    expect(handleUnlock).toContain("setMasterPassword('')");
    expect(handleUnlock.indexOf("setMasterPassword('')")).toBeLessThan(handleUnlock.indexOf('unwrapWithMasterPassword('));
  });

  it('biometric gate is evaluated BEFORE the key is handed to the app', () => {
    expect(handleUnlock.indexOf('verifyBiometrics(')).toBeGreaterThan(0);
    expect(handleUnlock.indexOf('verifyBiometrics(')).toBeLessThan(handleUnlock.indexOf('unlockVault('));
  });

  it('the session data key is NON-extractable (only re-wrapping code asks for an extractable copy)', () => {
    expect(handleUnlock).toMatch(/dataKey = await unwrapWithMasterPassword\(row, password\);/);
    expect(file('/src/lib/crypto.ts')).toMatch(/\{ extractable = false \}/);
  });

  it('legacy vaults are upgraded to the current KDF cost after a successful unlock', () => {
    expect(handleUnlock).toMatch(/upgradeKdfIfNeeded\(row, password\)/);
    expect(handleUnlock.indexOf('upgradeKdfIfNeeded')).toBeGreaterThan(handleUnlock.indexOf('verifyBiometrics('));
  });

  it('master-password field disables autocorrect / spellcheck (no keyboard learning)', () => {
    expect(Unlock).toMatch(/spellCheck="false"/);
    expect(Unlock).toMatch(/autoCorrect="off"/);
  });

  it('Unlock checks remote revocation on mount, focus and every 20s', () => {
    expect(Unlock).toMatch(/isCurrentDeviceValid\(user\.id\)/);
    expect(Unlock).toMatch(/setInterval\(checkSetupAndRevocation, 20000\)/);
  });

  it('repeated wrong master-password attempts are throttled (checked before deriving, recorded on failure, reset on success)', () => {
    expect(handleUnlock.indexOf('getUnlockLockoutRemaining(user.id)')).toBeLessThan(handleUnlock.indexOf('unwrapWithMasterPassword('));
    expect(handleUnlock).toMatch(/if \(err instanceof InvalidMasterPasswordError\)\s*\{\s*const lockout = recordFailedUnlock\(user\.id\)/);
    expect(handleUnlock).toMatch(/resetUnlockThrottle\(user\.id\)/);
  });

  it('the recovery path honours the biometric gate before the vault is reopened', () => {
    const verify = fn(Recover, 'handleVerifyPhrase');
    expect(verify).toMatch(/if \(!\(await verifyBiometrics\(user\.id\)\)\)/);
    expect(verify.indexOf('verifyBiometrics(')).toBeLessThan(verify.indexOf('setStep(2)'));
  });

  it('after recovery the vault reopens with a NON-extractable key and the extractable copy is dropped', () => {
    const reset = fn(Recover, 'handleResetPassword');
    expect(reset).toMatch(/const sessionKey = await unwrapWithMasterPassword\(row, newMasterPassword\);/);
    expect(reset).toMatch(/setDataKeyTemp\(null\)/);
    expect(reset).toMatch(/unlockVault\(sessionKey\)/);
  });
});

// ===========================================================================
describe('Session & memory hygiene (contexts)', () => {
  it('vault auto-locks after 5 minutes of inactivity', () => {
    expect(VaultCtx).toMatch(/AUTO_LOCK_MS = 5 \* 60 \* 1000/);
    expect(VaultCtx).toMatch(/setTimeout\(lockVault, AUTO_LOCK_MS\)/);
  });

  it('vault also locks after the app was in the background (tab hidden / phone locked) for a minute', () => {
    expect(VaultCtx).toMatch(/HIDDEN_LOCK_MS = 60 \* 1000/);
    expect(VaultCtx).toMatch(/document\.addEventListener\('visibilitychange', handleVisibility\)/);
    expect(VaultCtx).toMatch(/Date\.now\(\) - hiddenAt >= HIDDEN_LOCK_MS\) \{\s*lockVault\(\)/);
    expect(VaultCtx).toMatch(/document\.removeEventListener\('visibilitychange', handleVisibility\)/);
  });

  it('activity listeners are removed on lock (no leak / no stale timer)', () => {
    for (const ev of ['mousemove', 'keydown', 'scroll', 'click']) {
      expect(VaultCtx).toContain(`window.removeEventListener('${ev}', resetTimer)`);
    }
  });

  it('vault is locked immediately when the user signs out', () => {
    expect(VaultCtx).toMatch(/if \(!user\)\s*\{\s*lockVault\(\)/);
  });

  it('lockVault drops the in-memory data key', () => {
    expect(fn(VaultCtx, 'lockVault')).toContain('setDataKey(null)');
  });

  it('copied secrets are wiped from the clipboard after 60s', () => {
    expect(Vault).toMatch(/setTimeout\(\(\) => \{\s*wipeClipboard\(\);\s*\}, 60000\)/);
  });

  it('a revoked device locks the vault, wipes the clipboard and signs out', () => {
    expect(Vault).toMatch(/if \(!valid\)\s*\{\s*navigator\.clipboard\.writeText\(''\)[\s\S]{0,60}lockVault\(\);\s*signOut\(\)/);
  });

  it('sign-out (ours or Supabase-initiated) purges the offline vault copy and the clipboard', () => {
    expect(AuthCtx).toMatch(/async function purgeLocalVaultData[\s\S]*?clipboard\?\.writeText\(''\)[\s\S]*?clearEncryptedVaultCache\(userId\)/);
    expect(fn(AuthCtx, 'signOut')).toMatch(/await purgeLocalVaultData\(lastUserId\.current\);\s*await supabase\.auth\.signOut\(\)/);
    expect(AuthCtx).toMatch(/if \(event === 'SIGNED_OUT'\)\s*\{[\s\S]*?purgeLocalVaultData\(lastUserId\.current\)/);
  });
});

// ===========================================================================
describe('Sensitive actions require re-authentication', () => {
  it('re-auth checks the master password against the SERVER key row', () => {
    expect(Reauth).toMatch(/await verifyMasterPassword\(user\.id, masterPassword\)/);
    expect(VaultKeys).toMatch(/export async function verifyMasterPassword[\s\S]*?const row = await fetchWrappedKeys\(userId\)/);
  });

  it('regenerating the recovery phrase requires the master password (UI prompt + library check)', () => {
    const h = fn(Settings, 'handleRegeneratePhrase');
    expect(h).toMatch(/const reauth = await reauthenticate\(/);
    expect(h).toMatch(/if \(!reauth\) return;/);
    expect(h).toMatch(/regenerateRecoveryPhrase\(user\.id, reauth\.masterPassword\)/);
    expect(VaultKeys).toMatch(/export async function regenerateRecoveryPhrase\(userId: string, masterPassword: string\)[\s\S]*?await verifyMasterPassword\(userId, masterPassword\)/);
  });

  it('disabling biometrics requires the master password', () => {
    const h = fn(Settings, 'handleToggleBiometrics');
    const disableBranch = h.slice(h.indexOf('if (biometricsEnabled)'), h.indexOf('disableBiometrics(user.id)'));
    expect(disableBranch).toMatch(/const confirmed = await reauthenticate\(/);
    expect(disableBranch).toMatch(/if \(!confirmed\) return;/);
  });

  it('the Regenerate button always leaves its loading state (finally)', () => {
    expect(fn(Settings, 'handleRegeneratePhrase')).toMatch(/finally\s*\{\s*setIsRegenerating\(false\)/);
  });

  it('the old unused duplicates of these handlers are gone from Vault.tsx (one implementation only)', () => {
    for (const name of ['handleRegeneratePhrase', 'handleToggleBiometrics', 'handleImportBackup', 'exportBackup']) {
      expect(Vault).not.toContain(`const ${name} =`);
    }
  });
});

// ===========================================================================
describe('Data access scoping (authorization at the query level)', () => {
  const pages = ['/src/pages/Vault.tsx', '/src/pages/Unlock.tsx', '/src/pages/Recover.tsx', '/src/pages/Settings.tsx', '/src/pages/Setup.tsx'];
  const chains = pages.flatMap((p) => supabaseChains(file(p)).map((c) => ({ p, c })));
  const vaultTables = /from\('(credentials|folders|wrapped_keys)'\)/;

  it('every SELECT on vault tables is filtered by user_id', () => {
    const selects = chains.filter(({ c }) => vaultTables.test(c) && /\.select\(/.test(c) && !/\.insert\(/.test(c));
    expect(selects.length).toBeGreaterThan(0);
    for (const { p, c } of selects) expect(c, `${p}: ${c}`).toMatch(/\.eq\('user_id'/);
  });

  it('every INSERT on vault tables stamps user_id', () => {
    const inserts = chains.filter(({ c }) => vaultTables.test(c) && /\.insert\(/.test(c));
    expect(inserts.length).toBeGreaterThan(0);
    for (const { p, c } of inserts) expect(c, `${p}: ${c}`).toMatch(/user_id:\s*user\.id/);
  });

  it('wrapped_keys reads and updates are always scoped by user_id (single module)', () => {
    const chains = supabaseChains(VaultKeys).filter((c) => /from\('wrapped_keys'\)/.test(c));
    expect(chains.length).toBeGreaterThan(0);
    for (const c of chains) {
      if (/\.(select|update)\(/.test(c)) expect(c).toMatch(/\.eq\('user_id', userId\)/);
    }
    for (const page of [Setup, Unlock, Recover, Settings, Vault]) expect(page).not.toMatch(/from\('wrapped_keys'\)/);
  });

  it('credential/folder UPDATE and DELETE also filter by user_id (defence in depth on top of RLS)', () => {
    const mut = chains.filter(({ c }) => /from\('(credentials|folders)'\)/.test(c) && /\.(update|delete)\(/.test(c));
    expect(mut.length).toBeGreaterThanOrEqual(8);
    for (const { p, c } of mut) expect(c, `${p}: ${c}`).toMatch(/\.eq\('user_id', user\.id\)/);
  });

  it('batch delete checks the Supabase error of every call', () => {
    const body = fn(Vault, 'handleBatchDelete');
    const awaited = body.match(/await supabase\.from/g) ?? [];
    const checked = body.match(/\{ error[^}]*\} = await supabase\.from/g) ?? [];
    expect(awaited.length).toBe(3);
    expect(checked.length).toBe(awaited.length);
  });

  it.each(['credentials', 'folders', 'wrapped_keys', 'user_devices'])(
    '%s: RLS is enabled and the owner policy limits rows to auth.uid() (version-controlled in supabase/migrations)',
    (t) => {
      const sql = Object.values(MIGRATIONS).join('\n');
      expect(sql).toMatch(new RegExp(`ALTER TABLE "public"\\."${t}" ENABLE ROW LEVEL SECURITY;`));
      const owner = (sql.match(new RegExp(`CREATE POLICY "Users can[^"]*" ON "public"\\."${t}"[^;]*;`)) ?? [''])[0];
      expect(owner).toContain('USING (("auth"."uid"() = "user_id"))');
      // A permissive policy may not be RESTRICTIVE-less AND open: never USING (true)
      expect(sql).not.toMatch(new RegExp(`ON "public"\\."${t}"[^;]*USING \\(true\\)`));
    },
  );

  it.each(['credentials', 'folders', 'wrapped_keys', 'user_devices'])(
    '%s: a revoked/signed-out session loses access immediately (RESTRICTIVE require_active_session)',
    (t) => {
      const policy = MIGRATION_SQL.match(new RegExp(`create policy "require_active_session" on public\\.${t}[^;]*;`))?.[0] ?? '';
      expect(policy).toMatch(/as restrictive for all to authenticated/);
      expect(policy).toMatch(/using \(\(select private\.is_current_session_active\(\)\)\)/);
      expect(policy).toMatch(/with check \(\(select private\.is_current_session_active\(\)\)\)/);
    },
  );

  it('session check: SECURITY DEFINER with a pinned search_path, matches the caller\'s own session, not exposed via the API', () => {
    const f = MIGRATION_SQL.slice(MIGRATION_SQL.indexOf('create or replace function private.is_current_session_active()'));
    expect(f).toMatch(/security definer\s*set search_path = ''/);
    expect(f).toMatch(/s\.id = nullif\(auth\.jwt\(\) ->> 'session_id', ''\)::uuid\s*and s\.user_id = auth\.uid\(\)/);
    expect(MIGRATION_SQL).toMatch(/revoke all on function private\.is_current_session_active\(\) from public;/);
  });

  it('revoke_device(): own devices only, requires aal2 + active session, also deletes the auth session', () => {
    const f = MIGRATION_SQL.slice(MIGRATION_SQL.indexOf('create or replace function public.revoke_device'), MIGRATION_SQL.indexOf('revoke all on function public.revoke_device'));
    expect(f).toMatch(/security definer\s*set search_path = ''/);
    expect(f).toMatch(/\(auth\.jwt\(\) ->> 'aal'\) is distinct from 'aal2'/);
    expect(f).toMatch(/not private\.is_current_session_active\(\)/);
    expect(f).toMatch(/delete from public\.user_devices\s*where id = p_device_record_id\s*and user_id = auth\.uid\(\)/);
    expect(f).toMatch(/delete from auth\.sessions\s*where id = v_session_id\s*and user_id = auth\.uid\(\)/);
    expect(MIGRATION_SQL).toMatch(/revoke all on function public\.revoke_device\(uuid\) from public, anon;/);
  });

  it('folders can only be referenced by rows of the SAME user (composite foreign keys)', () => {
    expect(MIGRATION_SQL).toMatch(/foreign key \(folder_id, user_id\) references public\.folders \(id, user_id\)/);
    expect(MIGRATION_SQL).toMatch(/foreign key \(parent_id, user_id\) references public\.folders \(id, user_id\)/);
  });

  it('user_id / parent columns are indexed (RLS filters on every query)', () => {
    for (const idx of ['credentials (user_id)', 'credentials (folder_id)', 'folders (user_id)', 'folders (parent_id)']) {
      expect(MIGRATION_SQL).toContain(`on public.${idx}`);
    }
  });

  it('existing vaults keep working: kdf_iterations defaults to the legacy cost', () => {
    expect(MIGRATION_SQL).toMatch(/add column if not exists kdf_iterations integer not null default 300000/);
  });

  it('the hardening migration is atomic (one transaction)', () => {
    const hardening = Object.entries(MIGRATIONS).find(([p]) => p.includes('security_hardening'))![1];
    expect(hardening).toMatch(/^begin;$/m);
    expect(hardening.trimEnd()).toMatch(/commit;$/);
  });

  it('wrapped_keys allows exactly one key row per user', () => {
    const sql = Object.values(MIGRATIONS).join('\n');
    expect(sql).toMatch(/ADD CONSTRAINT "wrapped_keys_pkey" PRIMARY KEY \("user_id"\)/);
  });
});

// ===========================================================================
describe('Data minimisation (no plaintext leaks)', () => {
  it('README promise: decrypted credentials are never written to localStorage/IndexedDB directly by pages', () => {
    for (const [p, s] of Object.entries(SRC)) {
      if (!p.startsWith('/src/pages/')) continue;
      expect(s, p).not.toMatch(/localStorage\.setItem\([^)]*(password|cred|decrypt)/i);
    }
  });

  it('credential titles are never put into notifications (stored in plaintext localStorage + shown on lock screen)', () => {
    for (const [p, src] of Object.entries(SRC)) {
      for (const m of src.matchAll(/sendNotification\(([\s\S]*?)\);/g)) {
        expect(m[1], p).not.toMatch(/\.title|\.name\b|\.username|\.data\./);
      }
    }
  });
});

// ===========================================================================
describe('XSS / injection sinks', () => {
  const app = Object.entries(SRC);

  it.each([
    ['dangerouslySetInnerHTML', /dangerouslySetInnerHTML/],
    ['innerHTML / outerHTML assignment', /\.(inner|outer)HTML\s*=/],
    ['insertAdjacentHTML', /insertAdjacentHTML/],
    ['eval()', /\beval\s*\(/],
    ['new Function()', /new Function\s*\(/],
    ['document.write', /document\.write/],
    ['string setTimeout', /setTimeout\(\s*['"`]/],
  ])('no %s anywhere in src', (_l, re) => {
    for (const [p, s] of app) expect(s, p).not.toMatch(re);
  });

  it('every target="_blank" link has rel="noopener noreferrer" (no reverse tabnabbing)', () => {
    for (const [p, s] of app) {
      for (const m of s.matchAll(/<a\b[^>]*target="_blank"[^>]*>/g)) expect(m[0], p).toMatch(/rel="noopener noreferrer"/);
    }
  });

  it('credential website links can never become javascript: URLs', () => {
    // Mirror of the Vault.tsx href expression
    expect(Vault).toContain("cred.data.website.startsWith('http') ? cred.data.website : `https://${cred.data.website}`");
    const href = (w: string) => (w.startsWith('http') ? w : `https://${w}`);
    for (const evil of ['javascript:alert(1)', 'JAVASCRIPT:alert(1)', 'data:text/html,<script>', 'vbscript:x', ' javascript:x']) {
      expect(href(evil)).toMatch(/^https:\/\//);
      expect(href(evil)).not.toMatch(/^\s*(javascript|data|vbscript):/i);
    }
  });
});

// ===========================================================================
describe('Content-Security-Policy (index.html)', () => {
  const csp = (indexHtml.match(/Content-Security-Policy"\s+content="([^"]+)"/) ?? [])[1] ?? '';
  const directive = (name: string) => (csp.split(';').map((d) => d.trim()).find((d) => d.startsWith(name + ' ')) ?? '');

  it('a CSP is present', () => {
    expect(csp).not.toBe('');
  });

  it("default-src is 'self'", () => {
    expect(directive('default-src')).toBe("default-src 'self'");
  });

  it("script-src is 'self' only (no unsafe-inline, unsafe-eval, wildcards, data:)", () => {
    expect(directive('script-src')).toBe("script-src 'self'");
  });

  it('connect-src only allows self + Supabase', () => {
    const allowed = directive('connect-src').split(/\s+/).slice(1);
    for (const s of allowed) expect(["'self'", 'https://*.supabase.co', 'wss://*.supabase.co']).toContain(s);
  });

  it('no inline <script> blocks in index.html', () => {
    expect(indexHtml).not.toMatch(/<script(?![^>]*\bsrc=)[^>]*>/);
  });

  it("sets base-uri 'none', form-action 'self' and object-src 'none' (not covered by default-src)", () => {
    expect(directive('base-uri')).toBe("base-uri 'none'");
    expect(directive('form-action')).toBe("form-action 'self'");
    expect(directive('object-src')).toBe("object-src 'none'");
  });
});

// ===========================================================================
describe('Secrets & configuration', () => {
  it('Supabase URL/key come from env vars and the app refuses to start without them', () => {
    const s = file('/src/lib/supabase.ts');
    expect(s).toMatch(/import\.meta\.env\.VITE_SUPABASE_URL/);
    expect(s).toMatch(/import\.meta\.env\.VITE_SUPABASE_ANON_KEY/);
    expect(s).toMatch(/throw new Error\('Missing Supabase environment variables'\)/);
  });

  it('no hard-coded JWTs, service-role keys or private keys in src', () => {
    for (const [p, s] of Object.entries(SRC)) {
      expect(s, p).not.toMatch(/eyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}/);
      expect(s, p).not.toMatch(/service_role/i);
      expect(s, p).not.toMatch(/-----BEGIN [A-Z ]*PRIVATE KEY-----/);
    }
  });

  it('.env files are git-ignored', () => {
    const gi = file('/.gitignore');
    expect(gi).toMatch(/^\.env$/m);
    expect(gi).toMatch(/^\.env\.\*$/m);
  });

  it('CI runs the test suite before building/deploying', () => {
    const wf = file('/.github/workflows/deploy.yml');
    expect(wf.indexOf('npm test')).toBeGreaterThan(0);
    expect(wf.indexOf('npm test')).toBeLessThan(wf.indexOf('npm run build'));
  });

  it('keep-alive workflow uses only the public anon key (never a service-role secret)', () => {
    const wf = file('/.github/workflows/supabase-keepalive.yml');
    expect(wf).toContain('secrets.VITE_SUPABASE_ANON_KEY');
    expect(wf).not.toMatch(/SERVICE_ROLE/i);
  });

  describe('Supabase keep-alive workflow (free plan pauses after 7 days)', () => {
    const wf = file('/.github/workflows/supabase-keepalive.yml');

    it('runs daily, so even several delayed/skipped GitHub runs stay under the 7-day limit', () => {
      const cron = wf.match(/cron: '([^']+)'/)?.[1] ?? '';
      const [, , dayOfMonth, month, dayOfWeek] = cron.split(' ');
      expect([dayOfMonth, month, dayOfWeek]).toEqual(['*', '*', '*']);
    });

    it('can also be started by hand', () => {
      expect(wf).toMatch(/workflow_dispatch:/);
    });

    it('retries transient failures and fails loudly (so a broken ping is noticed)', () => {
      expect(wf).toMatch(/curl -sS -f/);
      expect(wf).toMatch(/--retry 5 --retry-all-errors/);
      expect(wf).toMatch(/timeout-minutes: \d+/);
    });

    it('stays enabled via the API (no empty commits, no write access to the code)', () => {
      expect(wf).toMatch(/gh api -X PUT "repos\/\$\{\{ github\.repository \}\}\/actions\/workflows\/supabase-keepalive\.yml\/enable"/);
      expect(wf).toMatch(/if: always\(\)/);
      expect(wf).not.toMatch(/git (commit|push)/);
      expect(wf).toMatch(/contents: read/);
      expect(wf).not.toMatch(/contents: write/);
    });
  });
});

// ===========================================================================
describe('Logging hygiene', () => {
  it('no console.* call logs passwords, phrases, OTPs or keys', () => {
    const sensitive = /console\.\w+\([^;]*\b(masterPassword|newMasterPassword|confirmPassword|recoveryPhrase|phrase|otpCode|dataKey|password|formPassword|wrappedKeyBase64)\b[^;]*\)/;
    for (const [p, s] of Object.entries(SRC)) expect(s, p).not.toMatch(sensitive);
  });
});
