import React, { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { KeyRound, ShieldAlert } from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import { useVault } from '../context/VaultContext';
import { verifyBiometrics } from '../lib/biometrics';
import { fetchWrappedKeys, resetMasterPassword, unwrapWithRecoveryPhrase, unwrapWithMasterPassword } from '../lib/vaultKeys';
import { validateNewMasterPassword, MIN_MASTER_PASSWORD_LENGTH } from '../lib/validation';

export default function Recover() {
  const { user } = useAuth();
  const { unlockVault } = useVault();
  const navigate = useNavigate();

  const [step, setStep] = useState(1);
  const [recoveryPhrase, setRecoveryPhrase] = useState('');
  const [newMasterPassword, setNewMasterPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');

  // Short-lived extractable copy, needed once to re-wrap under the new password.
  const [dataKeyTemp, setDataKeyTemp] = useState<CryptoKey | null>(null);

  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleVerifyPhrase = async (e: React.FormEvent) => {
    e.preventDefault();
    setLoading(true);
    setError(null);

    try {
      if (!user) throw new Error("Not authenticated");

      const row = await fetchWrappedKeys(user.id).catch(() => null);
      if (!row) throw new Error("Could not fetch key data.");

      // The phrase is normalised here (case, extra spaces, line breaks), not while typing.
      const dk = await unwrapWithRecoveryPhrase(row, recoveryPhrase, { extractable: true });

      // Recovery must not be a way around the biometric gate of this device.
      if (!(await verifyBiometrics(user.id))) {
        throw new Error("Biometric verification (Face/Fingerprint) failed or was cancelled.");
      }

      setRecoveryPhrase('');
      setDataKeyTemp(dk);
      setStep(2); // Move to reset password step
    } catch (err: any) {
      setError(err.message || "Recovery failed.");
    } finally {
      setLoading(false);
    }
  };

  const handleResetPassword = async (e: React.FormEvent) => {
    e.preventDefault();
    const validationError = validateNewMasterPassword(newMasterPassword, confirmPassword);
    if (validationError) {
      setError(validationError);
      return;
    }
    if (!dataKeyTemp || !user) return;

    setLoading(true);
    setError(null);

    try {
      await resetMasterPassword(user.id, dataKeyTemp, newMasterPassword);

      // Re-open with a NON-extractable key for the session; drop the extractable copy.
      const row = await fetchWrappedKeys(user.id);
      if (!row) throw new Error("Could not fetch key data.");
      const sessionKey = await unwrapWithMasterPassword(row, newMasterPassword);
      setDataKeyTemp(null);
      setNewMasterPassword('');
      setConfirmPassword('');

      unlockVault(sessionKey);
      navigate('/');
    } catch (err: any) {
      setError(err.message || "Failed to reset password.");
    } finally {
      setLoading(false);
    }
  };

  if (step === 1) {
    return (
      <div className="container" style={{ maxWidth: '400px', marginTop: '10vh' }}>
        <div style={{ textAlign: 'center', marginBottom: '2rem' }}>
          <ShieldAlert size={48} color="var(--error-color)" style={{ marginBottom: '1rem' }} />
          <h2>Recover Vault</h2>
          <p>Enter your 12-word recovery phrase to regain access.</p>
        </div>

        <form onSubmit={handleVerifyPhrase} style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
          {error && <div style={{ color: 'var(--error-color)', padding: '0.5rem', border: '1px solid var(--error-color)', borderRadius: 'var(--radius-sm)' }}>{error}</div>}

          <div>
            <textarea
              required
              value={recoveryPhrase}
              onChange={(e) => setRecoveryPhrase(e.target.value)}
              placeholder="word1 word2 word3..."
              rows={3}
              autoComplete="off"
              autoCorrect="off"
              autoCapitalize="off"
              spellCheck="false"
            />
          </div>

          <button type="submit" className="btn-primary" disabled={loading}>
            {loading ? 'Verifying...' : 'Verify Phrase'}
          </button>
        </form>
      </div>
    );
  }

  return (
    <div className="container" style={{ maxWidth: '400px', marginTop: '10vh' }}>
      <div style={{ textAlign: 'center', marginBottom: '2rem' }}>
        <KeyRound size={48} color="var(--accent-teal)" style={{ marginBottom: '1rem' }} />
        <h2>Set New Master Password</h2>
        <p>Your phrase was verified. Create a new master password to secure your vault again.</p>
      </div>

      <form onSubmit={handleResetPassword} style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
        {error && <div style={{ color: 'var(--error-color)', padding: '0.5rem', border: '1px solid var(--error-color)', borderRadius: 'var(--radius-sm)' }}>{error}</div>}

        <div>
          <input
            type="password"
            required
            value={newMasterPassword}
            onChange={(e) => setNewMasterPassword(e.target.value)}
            placeholder={`New Master Password (at least ${MIN_MASTER_PASSWORD_LENGTH} characters)`}
            autoComplete="new-password"
          />
        </div>

        <div>
          <input
            type="password"
            required
            value={confirmPassword}
            onChange={(e) => setConfirmPassword(e.target.value)}
            placeholder="Confirm New Password"
            autoComplete="new-password"
          />
        </div>

        <button type="submit" className="btn-primary" disabled={loading}>
          {loading ? 'Resetting...' : 'Reset Password & Unlock'}
        </button>
      </form>
    </div>
  );
}
