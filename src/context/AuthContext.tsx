import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import type { Session, User } from '@supabase/supabase-js';
import { supabase } from '../lib/supabase';
import { registerCurrentDevice, sessionIdFromAccessToken } from '../lib/devices';
import { resolveMfaStatus, type MfaStatus } from '../lib/mfa';
import { clearEncryptedVaultCache } from '../lib/cache';

interface AuthState {
  session: Session | null;
  /** null while signed out. */
  mfaStatus: MfaStatus | null;
}

interface AuthContextType {
  session: Session | null;
  user: User | null;
  /** True until the first session check has finished. */
  loading: boolean;
  mfaStatus: MfaStatus | null;
  /** True while the session comes from a password-reset email link (PASSWORD_RECOVERY). */
  isPasswordRecovery: boolean;
  /** Re-reads the session's assurance level, e.g. right after a code was verified. */
  refreshMfaStatus: () => Promise<void>;
  signOut: () => Promise<void>;
}

const SIGNED_OUT: AuthState = { session: null, mfaStatus: null };

/** Removes everything of the vault that this browser kept for the user. */
async function purgeLocalVaultData(userId: string | undefined) {
  navigator.clipboard?.writeText('').catch(() => {});
  if (userId) {
    await clearEncryptedVaultCache(userId).catch((err) => console.warn('Could not clear offline vault copy:', err));
  }
}

const AuthContext = createContext<AuthContextType | undefined>(undefined);

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [auth, setAuth] = useState<AuthState>(SIGNED_OUT);
  const [loading, setLoading] = useState(true);
  const [isPasswordRecovery, setIsPasswordRecovery] = useState(false);
  // Auth events can arrive in quick succession; only the newest check may update state.
  const syncSeq = useRef(0);
  // Last signed-in user, so local data can be purged after the session is already gone.
  const lastUserId = useRef<string | undefined>(undefined);

  const syncSession = useCallback(async (session: Session | null) => {
    const seq = ++syncSeq.current;
    if (!session) {
      setAuth(SIGNED_OUT);
      return;
    }

    let mfaStatus: MfaStatus;
    try {
      mfaStatus = await resolveMfaStatus();
    } catch (err) {
      // Fail closed: if the assurance level cannot be read, ask for the code again.
      console.warn('Could not determine MFA status:', err);
      mfaStatus = 'needs-verification';
    }

    if (mfaStatus === 'verified') {
      // Registered BEFORE routes see the verified session: the next page checks that this
      // device is still authorized, and that check fails closed.
      await registerCurrentDevice(session.user.id, sessionIdFromAccessToken(session.access_token));
    }

    if (seq !== syncSeq.current) return;
    // Session and MFA status change together, so routes never see a session
    // whose second-factor state is still unknown.
    lastUserId.current = session.user.id;
    setAuth({ session, mfaStatus });
  }, []);

  const refreshMfaStatus = useCallback(async () => {
    const { data } = await supabase.auth.getSession();
    await syncSession(data.session);
  }, [syncSession]);

  useEffect(() => {
    // The callback stays synchronous: calling other Supabase auth methods from inside it
    // can deadlock, so the work is deferred to the next tick. Supabase emits
    // INITIAL_SESSION on subscribe, which ends the initial loading state.
    const { data: { subscription } } = supabase.auth.onAuthStateChange((event, session) => {
      if (event === 'PASSWORD_RECOVERY') setIsPasswordRecovery(true);
      if (event === 'SIGNED_OUT') {
        // Also covers sign-outs we did not start (expired/revoked session, other tab).
        setIsPasswordRecovery(false);
        purgeLocalVaultData(lastUserId.current);
      }
      setTimeout(() => {
        syncSession(session).finally(() => setLoading(false));
      }, 0);
    });
    return () => subscription.unsubscribe();
  }, [syncSession]);

  const signOut = useCallback(async () => {
    try {
      await purgeLocalVaultData(lastUserId.current);
      await supabase.auth.signOut();
    } catch (err) {
      console.warn('Sign out error:', err);
    } finally {
      syncSeq.current++;
      setIsPasswordRecovery(false);
      setAuth(SIGNED_OUT);
    }
  }, []);

  const value = useMemo<AuthContextType>(() => ({
    session: auth.session,
    user: auth.session?.user ?? null,
    loading,
    mfaStatus: auth.mfaStatus,
    isPasswordRecovery,
    refreshMfaStatus,
    signOut,
  }), [auth, loading, isPasswordRecovery, refreshMfaStatus, signOut]);

  return (
    <AuthContext.Provider value={value}>
      {!loading && children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  const context = useContext(AuthContext);
  if (context === undefined) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return context;
}
