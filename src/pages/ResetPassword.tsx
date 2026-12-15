import React, { useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import type { Factor } from '@supabase/supabase-js';
import { Shield } from 'lucide-react';
import { supabase } from '../lib/supabase';
import { useAuth } from '../context/AuthContext';
import { listVerifiedTotpFactors } from '../lib/mfa';
import { validateNewLoginPassword, MIN_LOGIN_PASSWORD_LENGTH } from '../lib/validation';
import PasswordStrength from '../components/PasswordStrength';
import TotpChallenge from '../components/mfa/TotpChallenge';

/**
 * Sets a new LOGIN password (not the master password).
 * Only reachable from a password-reset email link (PASSWORD_RECOVERY session), and the
 * user must also pass their authenticator code: a stolen session or an inbox alone is
 * not enough to take over the account.
 */
export default function ResetPassword() {
  const { session, isPasswordRecovery, mfaStatus, refreshMfaStatus, signOut } = useAuth();
  const navigate = useNavigate();

  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [factors, setFactors] = useState<Factor[] | null>(null);

  const isRecoverySession = !!session && isPasswordRecovery;
  const needsSecondFactor = isRecoverySession && mfaStatus === 'needs-verification';

  useEffect(() => {
    if (!needsSecondFactor) return;
    let cancelled = false;
    listVerifiedTotpFactors()
      .then((list) => {
        if (!cancelled) setFactors(list);
      })
      .catch((err: any) => {
        if (!cancelled) setError(err.message || 'Could not load your authenticators.');
      });
    return () => {
      cancelled = true;
    };
  }, [needsSecondFactor]);

  const handleReset = async (e: React.FormEvent) => {
    e.preventDefault();
    const validationError = validateNewLoginPassword(password);
    if (validationError) {
      setError(validationError);
      return;
    }

    setLoading(true);
    setError(null);
    try {
      const { error: updateError } = await supabase.auth.updateUser({ password });
      if (updateError) throw updateError;
      setPassword('');
      // Start fresh: sign in again with the new password + authenticator.
      await signOut();
      navigate('/auth', { replace: true });
    } catch (err: any) {
      setError(err.message || 'Failed to update password');
    } finally {
      setLoading(false);
    }
  };

  const header = (
    <div style={{ textAlign: 'center', marginBottom: '2rem' }}>
      <Shield size={48} color="var(--accent-teal)" style={{ marginBottom: '1rem' }} />
      <h2>Set New Login Password</h2>
      <p>This is for your Supabase account, NOT your Master Password.</p>
    </div>
  );

  if (!isRecoverySession) {
    return (
      <div className="container" style={{ maxWidth: '400px', marginTop: '10vh' }}>
        {header}
        <p style={{ color: 'var(--text-secondary)', textAlign: 'center' }}>
          This page only works from the password-reset link in your email. The link may have expired;
          request a new one from the sign-in page.
        </p>
        <div style={{ textAlign: 'center', marginTop: '1.5rem' }}>
          <Link to="/auth" style={{ color: 'var(--accent-teal)' }}>Back to sign in</Link>
        </div>
      </div>
    );
  }

  if (needsSecondFactor) {
    return (
      <div className="container" style={{ maxWidth: '400px', marginTop: '10vh' }}>
        {header}
        <p style={{ color: 'var(--text-secondary)', fontSize: '0.9rem', marginBottom: '1rem' }}>
          Enter the 6-digit code from your authenticator app to continue.
        </p>
        {error && <div style={{ color: 'var(--error-color)', marginBottom: '1rem' }}>{error}</div>}
        {factors === null
          ? <p style={{ color: 'var(--text-secondary)' }}>Loading…</p>
          : <TotpChallenge factors={factors} onVerified={refreshMfaStatus} />}
      </div>
    );
  }

  return (
    <div className="container" style={{ maxWidth: '400px', marginTop: '10vh' }}>
      {header}

      <form onSubmit={handleReset} style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
        {error && <div style={{ color: 'var(--error-color)', padding: '0.5rem', border: '1px solid var(--error-color)', borderRadius: 'var(--radius-sm)' }}>{error}</div>}

        <div>
          <label style={{ display: 'block', marginBottom: '0.5rem', color: 'var(--text-secondary)' }}>New Password</label>
          <input
            type="password"
            required
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            placeholder={`At least ${MIN_LOGIN_PASSWORD_LENGTH} characters`}
            autoComplete="new-password"
          />
          <PasswordStrength password={password} />
        </div>

        <button type="submit" className="btn-primary" disabled={loading} style={{ marginTop: '1rem' }}>
          {loading ? 'Updating...' : 'Update Password'}
        </button>
      </form>
    </div>
  );
}
