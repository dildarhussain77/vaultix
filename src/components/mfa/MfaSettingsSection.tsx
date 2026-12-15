import { useCallback, useEffect, useState, type CSSProperties } from 'react';
import type { Factor } from '@supabase/supabase-js';
import { KeyRound, Plus, Trash2 } from 'lucide-react';
import { listVerifiedTotpFactors, removeTotpFactor } from '../../lib/mfa';
import { useModal } from '../../context/ModalContext';
import { useToast } from '../../context/ToastContext';
import TotpEnrollment from './TotpEnrollment';

const sectionLabel: CSSProperties = {
  fontSize: '0.8rem',
  color: 'var(--text-muted)',
  textTransform: 'uppercase',
  letterSpacing: '0.5px',
  display: 'block',
  marginBottom: '0.5rem',
  fontWeight: 600,
};

/** Settings card: list authenticator apps, add a backup one, remove extras. */
export default function MfaSettingsSection() {
  const { showConfirm, showAlert } = useModal();
  const { showToast } = useToast();

  const [factors, setFactors] = useState<Factor[]>([]);
  const [adding, setAdding] = useState(false);

  const load = useCallback(async () => {
    try {
      setFactors(await listVerifiedTotpFactors());
    } catch (err) {
      console.warn('Could not load authenticators:', err);
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    listVerifiedTotpFactors()
      .then((list) => {
        if (!cancelled) setFactors(list);
      })
      .catch((err) => console.warn('Could not load authenticators:', err));
    return () => {
      cancelled = true;
    };
  }, []);

  const handleAdded = async () => {
    setAdding(false);
    await load();
    showToast('Backup authenticator added', 'success');
  };

  const handleRemove = async (factor: Factor) => {
    const confirmed = await showConfirm({
      title: 'Remove authenticator',
      message: `Remove "${factor.friendly_name || 'Authenticator app'}"? Codes from that app will stop working.`,
      confirmText: 'Remove',
      isDestructive: true,
    });
    if (!confirmed) return;
    try {
      await removeTotpFactor(factor.id, factors.length);
      await load();
      showToast('Authenticator removed', 'info');
    } catch (err: any) {
      await showAlert({ title: 'Could not remove', message: err.message || 'Failed to remove authenticator.', type: 'error' });
    }
  };

  return (
    <div style={{ marginBottom: '1.5rem' }}>
      <span style={sectionLabel}>Two-Factor Authentication</span>
      <div style={{ backgroundColor: 'var(--bg-secondary)', border: '1px solid var(--border-color)', borderRadius: 'var(--radius-md)', padding: '0.85rem 1rem', display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
        {factors.map((f) => (
          <div key={f.id} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '0.6rem', minWidth: 0 }}>
              <KeyRound size={16} color="var(--accent-teal)" />
              <div style={{ minWidth: 0 }}>
                <div style={{ fontSize: '0.9rem', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {f.friendly_name || 'Authenticator app'}
                </div>
                <div style={{ fontSize: '0.75rem', color: 'var(--text-muted)' }}>
                  Added {new Date(f.created_at).toLocaleDateString()}
                </div>
              </div>
            </div>
            <button
              type="button"
              onClick={() => handleRemove(f)}
              disabled={factors.length <= 1}
              title={factors.length <= 1 ? 'Add another authenticator before removing this one' : 'Remove'}
              aria-label="Remove authenticator"
              style={{ color: factors.length <= 1 ? 'var(--text-muted)' : 'var(--error-color)', opacity: factors.length <= 1 ? 0.5 : 1 }}
            >
              <Trash2 size={16} />
            </button>
          </div>
        ))}

        {factors.length === 1 && !adding && (
          <p style={{ fontSize: '0.78rem', color: 'var(--text-muted)', margin: 0 }}>
            Tip: add a second authenticator (another phone or app) so losing one device doesn't lock you out.
          </p>
        )}

        {adding ? (
          <TotpEnrollment onEnrolled={handleAdded} onCancel={() => setAdding(false)} />
        ) : (
          <button
            type="button"
            className="btn-secondary"
            onClick={() => setAdding(true)}
            style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '0.4rem' }}
          >
            <Plus size={16} /> Add backup authenticator
          </button>
        )}
      </div>
    </div>
  );
}
