import React, { useState, useEffect } from 'react';
import { useNavigate, Link } from 'react-router-dom';
import { Lock, LogOut } from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import { useVault } from '../context/VaultContext';
import { useModal } from '../context/ModalContext';
import { verifyBiometrics } from '../lib/biometrics';
import { isCurrentDeviceValid } from '../lib/devices';
import { InvalidMasterPasswordError, loadWrappedKeys, unwrapWithMasterPassword, upgradeKdfIfNeeded } from '../lib/vaultKeys';
import { getUnlockLockoutRemaining, recordFailedUnlock, resetUnlockThrottle } from '../lib/unlockThrottle';

const formatWait = (ms: number) => {
  const s = Math.ceil(ms / 1000);
  return s >= 60 ? `${Math.ceil(s / 60)} min` : `${s} s`;
};

export default function Unlock() {
  const { user, signOut } = useAuth();
  const { unlockVault } = useVault();
  const { showConfirm } = useModal();
  const navigate = useNavigate();

  const [masterPassword, setMasterPassword] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Check if they need setup and verify device authorization
  useEffect(() => {
    async function checkSetupAndRevocation() {
      if (!user) return;

      // 1. Check if this device was revoked remotely (fails closed while online)
      if (!(await isCurrentDeviceValid(user.id))) {
        signOut();
        return;
      }

      // 2. No key row on the server or in the offline cache -> the vault was never set up
      const { row } = await loadWrappedKeys(user.id);
      if (!row) navigate('/setup');
    }

    checkSetupAndRevocation();

    const onFocus = () => checkSetupAndRevocation();
    window.addEventListener('focus', onFocus);
    const interval = setInterval(checkSetupAndRevocation, 20000);

    return () => {
      window.removeEventListener('focus', onFocus);
      clearInterval(interval);
    };
  }, [user, navigate, signOut]);

  const handleUnlock = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!user) return;
    setError(null);

    // Throttle repeated wrong attempts on this device
    const wait = getUnlockLockoutRemaining(user.id);
    if (wait > 0) {
      setError(`Too many wrong attempts. Try again in ${formatWait(wait)}.`);
      return;
    }

    setLoading(true);
    const password = masterPassword;
    // Wipe the master password from state right away
    setMasterPassword('');

    try {
      // 1. Key row from Supabase, or the offline cache
      const { row, source } = await loadWrappedKeys(user.id);
      if (!row) {
        throw new Error(source === 'cache'
          ? "You are offline and have no local cache. Please connect to the internet."
          : "No vault found for this account.");
      }

      // 2. Derive the KEK and unwrap a NON-extractable data key
      let dataKey: CryptoKey;
      try {
        dataKey = await unwrapWithMasterPassword(row, password);
      } catch (err) {
        if (err instanceof InvalidMasterPasswordError) {
          const lockout = recordFailedUnlock(user.id);
          throw new Error(lockout > 0
            ? `Invalid Master Password. Too many wrong attempts, try again in ${formatWait(lockout)}.`
            : "Invalid Master Password.");
        }
        throw err;
      }
      resetUnlockThrottle(user.id);

      // 3. Gate 2: Biometric Verification (if enrolled on this device)
      if (!(await verifyBiometrics(user.id))) {
        throw new Error("Biometric verification (Face/Fingerprint) failed or was cancelled.");
      }

      // 4. Vaults created with the older, weaker KDF setting are upgraded in place
      if (source === 'server') {
        upgradeKdfIfNeeded(row, password);
      }

      // Success! Both Master Password and Biometrics passed
      unlockVault(dataKey);

      // Send security alert notification
      const { sendNotification } = await import('../lib/notifications');
      sendNotification('Vaultix: Vault Unlocked', 'Your secure vault was successfully unlocked.');

      navigate('/');
    } catch (err: any) {
      setError(err.message || "Failed to unlock vault.");
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="container" style={{ maxWidth: '400px', marginTop: '10vh' }}>
      <div style={{ textAlign: 'center', marginBottom: '2rem' }}>
        <Lock size={48} color="var(--accent-teal)" style={{ marginBottom: '1rem' }} />
        <h2>Vault Locked</h2>
        <p>Enter your Master Password to decrypt your data.</p>
      </div>

      <form onSubmit={handleUnlock} style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
        {error && <div style={{ color: 'var(--error-color)', padding: '0.5rem', border: '1px solid var(--error-color)', borderRadius: 'var(--radius-sm)' }}>{error}</div>}

        <div>
          <input
            type="password"
            required
            value={masterPassword}
            onChange={(e) => setMasterPassword(e.target.value)}
            placeholder="Master Password"
            autoComplete="current-password"
            autoCorrect="off"
            autoCapitalize="off"
            spellCheck="false"
            autoFocus
          />
        </div>

        <button type="submit" className="btn-primary" disabled={loading}>
          {loading ? 'Decrypting...' : 'Unlock Vault'}
        </button>
      </form>

      <div style={{ display: 'flex', justifyContent: 'space-between', marginTop: '2rem' }}>
        <Link to="/recover" style={{ color: 'var(--text-muted)', fontSize: '0.9rem', textDecoration: 'none' }}>
          Forgot Password?
        </Link>

        <button
          onClick={async () => {
            const confirmed = await showConfirm({
              title: "Sign out",
              message: "Are you sure you want to sign out of your account?",
              confirmText: "Sign out",
              cancelText: "Stay"
            });
            if (confirmed) signOut();
          }}
          style={{ display: 'flex', alignItems: 'center', gap: '0.25rem', color: 'var(--text-secondary)' }}
        >
          <LogOut size={16} /> Sign out
        </button>
      </div>
    </div>
  );
}
