import { useCallback } from 'react';
import { useAuth } from '../context/AuthContext';
import { useModal } from '../context/ModalContext';
import { InvalidMasterPasswordError, verifyMasterPassword } from '../lib/vaultKeys';

interface ReauthRequest {
  title: string;
  /** Why the password is needed, shown in the prompt. */
  reason: string;
  confirmText?: string;
}

export interface ReauthResult {
  /** The verified master password, for operations that re-wrap the key. */
  masterPassword: string;
}

/**
 * Re-authentication for sensitive actions (new recovery phrase, disabling biometrics, …):
 * asks for the master password and checks it against the server's key row.
 * Resolves to null when the user cancels or the password is wrong (an alert is shown).
 */
export function useMasterPasswordReauth() {
  const { user } = useAuth();
  const { showPasswordPrompt, showAlert } = useModal();

  return useCallback(async ({ title, reason, confirmText }: ReauthRequest): Promise<ReauthResult | null> => {
    if (!user) return null;
    const masterPassword = await showPasswordPrompt({ title, message: reason, confirmText });
    if (!masterPassword) return null;

    try {
      await verifyMasterPassword(user.id, masterPassword);
      return { masterPassword };
    } catch (err) {
      await showAlert({
        title: 'Not confirmed',
        message: err instanceof InvalidMasterPasswordError ? 'Incorrect Master Password.' : 'Could not verify your Master Password. Check your connection and try again.',
        type: 'error',
      });
      return null;
    }
  }, [user, showPasswordPrompt, showAlert]);
}
