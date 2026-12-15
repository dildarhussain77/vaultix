import React, { useEffect, useRef, useState } from 'react';
import {
  cancelTotpEnrollment,
  isValidTotpCode,
  startTotpEnrollment,
  verifyTotpCode,
  type TotpEnrollment as Enrollment,
} from '../../lib/mfa';
import TotpCodeInput from './TotpCodeInput';

interface TotpEnrollmentProps {
  /** Called once the new authenticator is confirmed (the session is now aal2). */
  onEnrolled: () => void | Promise<void>;
  /** When given, a Cancel button is shown (e.g. when adding a backup authenticator). */
  onCancel?: () => void;
}

const errorBox: React.CSSProperties = {
  color: 'var(--error-color)',
  padding: '0.5rem',
  border: '1px solid var(--error-color)',
  borderRadius: 'var(--radius-sm)',
  fontSize: '0.85rem',
};

/** Scan-a-QR-code-then-confirm flow for adding an authenticator app. */
export default function TotpEnrollment({ onEnrolled, onCancel }: TotpEnrollmentProps) {
  const [enrollment, setEnrollment] = useState<Enrollment | null>(null);
  const [code, setCode] = useState('');
  const [showSecret, setShowSecret] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // StrictMode runs effects twice in development; one enrollment per mount is enough.
  const started = useRef(false);

  const begin = async () => {
    setError(null);
    try {
      setEnrollment(await startTotpEnrollment());
    } catch (err: any) {
      setError(err.message || 'Could not start authenticator setup.');
    }
  };

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    begin();
  }, []);

  const handleVerify = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!enrollment) return;
    setBusy(true);
    setError(null);
    try {
      await verifyTotpCode(enrollment.factorId, code);
      await onEnrolled();
    } catch (err: any) {
      setError(err.message || 'Invalid code. Check the time on your phone and try again.');
      setCode('');
    } finally {
      setBusy(false);
    }
  };

  const handleCancel = async () => {
    if (enrollment) {
      // Best effort: a leftover unverified factor is also cleaned up on the next setup.
      await cancelTotpEnrollment(enrollment.factorId).catch(() => {});
    }
    onCancel?.();
  };

  if (!enrollment) {
    return (
      <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
        {error ? (
          <>
            <div style={errorBox}>{error}</div>
            <button type="button" className="btn-primary" onClick={begin}>Try again</button>
          </>
        ) : (
          <p style={{ color: 'var(--text-secondary)', textAlign: 'center' }}>Preparing your QR code…</p>
        )}
        {onCancel && <button type="button" className="btn-secondary" onClick={handleCancel}>Cancel</button>}
      </div>
    );
  }

  return (
    <form onSubmit={handleVerify} style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
      <ol style={{ margin: 0, paddingLeft: '1.2rem', color: 'var(--text-secondary)', fontSize: '0.86rem', lineHeight: 1.6 }}>
        <li>Open an authenticator app (Google Authenticator, Microsoft Authenticator, Authy, 1Password…).</li>
        <li>Scan this QR code.</li>
        <li>Enter the 6-digit code the app shows.</li>
      </ol>

      <div style={{ alignSelf: 'center', background: '#fff', padding: '0.75rem', borderRadius: 'var(--radius-md)' }}>
        <img src={enrollment.qrCode} alt="QR code for your authenticator app" width={180} height={180} />
      </div>

      <div style={{ textAlign: 'center', fontSize: '0.82rem' }}>
        {showSecret ? (
          <code style={{ userSelect: 'all', wordBreak: 'break-all', color: 'var(--text-primary)' }}>{enrollment.secret}</code>
        ) : (
          <button type="button" onClick={() => setShowSecret(true)} style={{ color: 'var(--accent-teal)' }}>
            Can't scan? Show the setup key
          </button>
        )}
      </div>

      {error && <div style={errorBox}>{error}</div>}

      <TotpCodeInput value={code} onChange={setCode} disabled={busy} autoFocus />

      <button type="submit" className="btn-primary" disabled={busy || !isValidTotpCode(code)}>
        {busy ? 'Verifying…' : 'Confirm authenticator'}
      </button>
      {onCancel && (
        <button type="button" className="btn-secondary" onClick={handleCancel} disabled={busy}>Cancel</button>
      )}
    </form>
  );
}
