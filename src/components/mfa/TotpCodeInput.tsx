import { sanitizeTotpInput, TOTP_CODE_LENGTH } from '../../lib/mfa';

interface TotpCodeInputProps {
  value: string;
  onChange: (code: string) => void;
  disabled?: boolean;
  autoFocus?: boolean;
}

/** Six-digit code field: digits only, numeric keypad on mobile, OS one-time-code autofill. */
export default function TotpCodeInput({ value, onChange, disabled, autoFocus }: TotpCodeInputProps) {
  return (
    <input
      type="text"
      inputMode="numeric"
      autoComplete="one-time-code"
      pattern={`\\d{${TOTP_CODE_LENGTH}}`}
      maxLength={TOTP_CODE_LENGTH}
      required
      value={value}
      onChange={(e) => onChange(sanitizeTotpInput(e.target.value))}
      placeholder="123456"
      aria-label="6-digit authenticator code"
      disabled={disabled}
      autoFocus={autoFocus}
      style={{
        width: '100%',
        textAlign: 'center',
        fontSize: '1.35rem',
        letterSpacing: '6px',
        fontWeight: 700,
      }}
    />
  );
}
