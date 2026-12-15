import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import type { Factor } from '@supabase/supabase-js';
import { KeyRound, LogOut, ShieldCheck } from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import { listVerifiedTotpFactors } from '../lib/mfa';
import TotpEnrollment from '../components/mfa/TotpEnrollment';
import TotpChallenge from '../components/mfa/TotpChallenge';

/**
 * Second sign-in step. Users without an authenticator must set one up (MFA is mandatory);
 * everyone else enters the current code. Reached only with a password session (aal1).
 */
export default function Mfa() {
  const { refreshMfaStatus, signOut } = useAuth();
  const navigate = useNavigate();

  const [factors, setFactors] = useState<Factor[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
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
  }, [attempt]);

  const retry = () => {
    setError(null);
    setFactors(null);
    setAttempt((n) => n + 1);
  };

  const handleDone = async () => {
    await refreshMfaStatus();
    navigate('/', { replace: true });
  };

  const isEnrollment = factors !== null && factors.length === 0;

  return (
    <div className="container" style={{ maxWidth: '400px', marginTop: '8vh' }}>
      <div style={{ textAlign: 'center', marginBottom: '1.5rem' }}>
        {isEnrollment
          ? <ShieldCheck size={48} color="var(--accent-teal)" style={{ marginBottom: '1rem' }} />
          : <KeyRound size={48} color="var(--accent-teal)" style={{ marginBottom: '1rem' }} />}
        <h2>{isEnrollment ? 'Set Up Two-Factor Authentication' : 'Two-Factor Verification'}</h2>
        <p style={{ color: 'var(--text-secondary)', fontSize: '0.9rem' }}>
          {isEnrollment
            ? 'Vaultix requires an authenticator app. Even if someone learns your password, they cannot reach your vault without it.'
            : 'Enter the 6-digit code from your authenticator app.'}
        </p>
      </div>

      <div style={{ backgroundColor: 'var(--bg-secondary)', border: '1px solid var(--border-color)', borderRadius: 'var(--radius-md)', padding: '1.5rem' }}>
        {error ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
            <div style={{ color: 'var(--error-color)', fontSize: '0.85rem' }}>{error}</div>
            <button type="button" className="btn-primary" onClick={retry}>Try again</button>
          </div>
        ) : factors === null ? (
          <p style={{ color: 'var(--text-secondary)', textAlign: 'center' }}>Loading…</p>
        ) : isEnrollment ? (
          <TotpEnrollment onEnrolled={handleDone} />
        ) : (
          <TotpChallenge factors={factors} onVerified={handleDone} />
        )}
      </div>

      <div style={{ textAlign: 'center', marginTop: '1.5rem' }}>
        {/* Ends the half-authenticated password session instead of leaving it alive. */}
        <button
          type="button"
          onClick={signOut}
          style={{ display: 'inline-flex', alignItems: 'center', gap: '0.3rem', color: 'var(--text-muted)', fontSize: '0.85rem' }}
        >
          <LogOut size={14} /> Sign out
        </button>
      </div>
    </div>
  );
}
