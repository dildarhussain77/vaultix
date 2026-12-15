import React, { useState } from 'react';
import { useAuth } from '../context/AuthContext';
import { useNavigate } from 'react-router-dom';
import { createVaultKeys, insertWrappedKeys } from '../lib/vaultKeys';
import { parseBackupFile, restoreBackup } from '../lib/backup';
import { validateNewMasterPassword, MIN_MASTER_PASSWORD_LENGTH } from '../lib/validation';
import { Shield, Upload } from 'lucide-react';
import PasswordStrength from '../components/PasswordStrength';
import { useModal } from '../context/ModalContext';

export default function Setup() {
  const { user } = useAuth();
  const { showAlert } = useModal();
  const navigate = useNavigate();

  const [masterPassword, setMasterPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [isRestoring, setIsRestoring] = useState(false);
  const [restoreError, setRestoreError] = useState<string | null>(null);

  const handleSetup = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);

    const validationError = validateNewMasterPassword(masterPassword, confirmPassword);
    if (validationError) {
      setError(validationError);
      return;
    }

    setLoading(true);
    try {
      if (!user) throw new Error("No authenticated user");

      const { row, phrase } = await createVaultKeys(user.id, masterPassword);
      // INSERT, never upsert: an existing vault can't be overwritten from this page.
      await insertWrappedKeys(row);
      setMasterPassword('');
      setConfirmPassword('');

      await showAlert({
        title: "Setup Complete!",
        message: `IMPORTANT: Write down this 12-word recovery phrase. If you forget your Master Password, this is the ONLY way to recover your vault.\n\n${phrase}`,
        type: "warning",
        confirmText: "I've Saved It"
      });

      navigate('/unlock');
    } catch (err: any) {
      setError(err.message || "An error occurred during setup");
    } finally {
      setLoading(false);
    }
  };

  const handleFileUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file || !user) return;

    setIsRestoring(true);
    setRestoreError(null);

    try {
      const backup = parseBackupFile(await file.text(), user.id);
      // This page only runs for accounts without a vault, so the key row may be restored
      // (inserted, so it can never replace an existing one).
      await restoreBackup(backup, user.id, { restoreKeys: true });

      await showAlert({
        title: "Backup Restored",
        message: "Backup restored successfully! You can now unlock your vault.",
        type: "success"
      });
      navigate('/unlock');
    } catch (err: any) {
      setRestoreError(err.message || 'Failed to parse or restore backup file.');
    } finally {
      setIsRestoring(false);
      if (e.target) e.target.value = '';
    }
  };

  return (
    <div className="container" style={{ maxWidth: '400px', marginTop: '10vh' }}>
      <div style={{ textAlign: 'center', marginBottom: '2rem' }}>
        <Shield size={48} color="var(--accent-teal)" style={{ marginBottom: '1rem' }} />
        <h2>Setup Your Vault</h2>
        <p>Create your Master Password. This is the only key that can unlock your vault.</p>
      </div>

      <form onSubmit={handleSetup} style={{ display: 'flex', flexDirection: 'column', gap: '1rem', marginBottom: '3rem' }}>
        {error && <div style={{ color: 'var(--error-color)', padding: '0.5rem', border: '1px solid var(--error-color)', borderRadius: 'var(--radius-sm)' }}>{error}</div>}

        <div>
          <label style={{ display: 'block', marginBottom: '0.5rem', color: 'var(--text-secondary)' }}>Master Password</label>
          <input
            type="password"
            required
            value={masterPassword}
            onChange={(e) => setMasterPassword(e.target.value)}
            placeholder={`At least ${MIN_MASTER_PASSWORD_LENGTH} characters`}
            autoComplete="new-password"
          />
          <PasswordStrength password={masterPassword} />
        </div>

        <div>
          <label style={{ display: 'block', marginBottom: '0.5rem', color: 'var(--text-secondary)' }}>Confirm Password</label>
          <input
            type="password"
            required
            value={confirmPassword}
            onChange={(e) => setConfirmPassword(e.target.value)}
            placeholder="Type it again"
          />
        </div>

        <button type="submit" className="btn-primary" disabled={loading} style={{ marginTop: '1rem' }}>
          {loading ? 'Initializing Vault...' : 'Initialize Vault'}
        </button>
      </form>

      <div style={{ textAlign: 'center', borderTop: '1px solid var(--border-color)', paddingTop: '2rem' }}>
        <h3>Have a backup?</h3>
        <p style={{ fontSize: '0.9rem', color: 'var(--text-secondary)', marginBottom: '1rem' }}>
          If you are reinstalling or lost your database, you can upload your vaultix-backup.json file to restore everything.
        </p>

        {restoreError && <div style={{ color: 'var(--error-color)', padding: '0.5rem', marginBottom: '1rem', border: '1px solid var(--error-color)', borderRadius: 'var(--radius-sm)' }}>{restoreError}</div>}

        <label className="btn-secondary" style={{ display: 'inline-flex', alignItems: 'center', gap: '0.5rem', cursor: 'pointer', opacity: isRestoring ? 0.7 : 1 }}>
          <Upload size={18} />
          {isRestoring ? 'Restoring...' : 'Upload Backup File'}
          <input type="file" accept=".json" onChange={handleFileUpload} disabled={isRestoring} style={{ display: 'none' }} />
        </label>
      </div>
    </div>
  );
}
