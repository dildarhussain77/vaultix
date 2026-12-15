import React, { useState } from 'react';
import type { Factor } from '@supabase/supabase-js';
import { isValidTotpCode, verifyTotpCode } from '../../lib/mfa';
import TotpCodeInput from './TotpCodeInput';

interface TotpChallengeProps {
  /** The user's verified authenticators (at least one). */
  factors: Factor[];
  /** Called once the code is accepted (the session is now aal2). */
  onVerified: () => void | Promise<void>;
}

/** Sign-in step: enter the current code from one of the user's authenticator apps. */
export default function TotpChallenge({ factors, onVerified }: TotpChallengeProps) {
  const [factorId, setFactorId] = useState(factors[0]?.id ?? '');
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await verifyTotpCode(factorId, code);
      await onVerified();
    } catch (err: any) {
      setError(err.message || 'Invalid code. Please try again.');
      setCode('');
    } finally {
      setBusy(false);
    }
  };

  return (
    <form onSubmit={handleSubmit} style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
      {factors.length > 1 && (
        <select value={factorId} onChange={(e) => setFactorId(e.target.value)} aria-label="Authenticator">
          {factors.map((f) => (
            <option key={f.id} value={f.id}>{f.friendly_name || 'Authenticator app'}</option>
          ))}
        </select>
      )}

      {error && (
        <div style={{ color: 'var(--error-color)', padding: '0.5rem', border: '1px solid var(--error-color)', borderRadius: 'var(--radius-sm)', fontSize: '0.85rem' }}>
          {error}
        </div>
      )}

      <TotpCodeInput value={code} onChange={setCode} disabled={busy} autoFocus />

      <button type="submit" className="btn-primary" disabled={busy || !isValidTotpCode(code)}>
        {busy ? 'Verifying…' : 'Verify & Continue'}
      </button>
    </form>
  );
}
