import { supabase } from './supabase';

export interface UserDevice {
  id: string;
  user_id: string;
  device_id: string;
  device_type: 'desktop' | 'mobile' | 'tablet';
  os_name: string;
  browser_name: string;
  last_active: string;
  created_at: string;
}

const DEVICE_ID_KEY = 'vaultix_device_id';

/**
 * Gets or creates a persistent unique ID for this device/browser instance.
 */
export function getOrCreateDeviceId(): string {
  let deviceId = localStorage.getItem(DEVICE_ID_KEY);
  if (!deviceId) {
    deviceId = crypto.randomUUID();
    localStorage.setItem(DEVICE_ID_KEY, deviceId);
  }
  return deviceId;
}

/**
 * Parses userAgent to return clean, human-readable device and browser information.
 */
export function detectDeviceInfo(): {
  deviceType: 'desktop' | 'mobile' | 'tablet';
  osName: string;
  browserName: string;
} {
  const ua = navigator.userAgent;

  // Detect Device Type
  let deviceType: 'desktop' | 'mobile' | 'tablet' = 'desktop';
  if (/tablet|ipad|playbook|silk/i.test(ua)) {
    deviceType = 'tablet';
  } else if (/mobile|iphone|android.*mobile|blackberry|phone/i.test(ua)) {
    deviceType = 'mobile';
  }

  // Detect OS
  let osName = 'Unknown OS';
  if (/windows nt 10/i.test(ua)) osName = 'Windows 10/11';
  else if (/windows/i.test(ua)) osName = 'Windows';
  else if (/android/i.test(ua)) osName = 'Android';
  else if (/iphone|ipad|ipod/i.test(ua)) osName = 'iOS';
  else if (/macintosh|mac os x/i.test(ua)) osName = 'macOS';
  else if (/linux/i.test(ua)) osName = 'Linux';
  else if (/cros/i.test(ua)) osName = 'ChromeOS';

  // Detect Browser
  let browserName = 'Browser';
  if (/edg/i.test(ua)) browserName = 'Edge';
  else if (/opr|opera/i.test(ua)) browserName = 'Opera';
  else if (/chrome|crios/i.test(ua)) browserName = 'Chrome';
  else if (/firefox|fxios/i.test(ua)) browserName = 'Firefox';
  else if (/safari/i.test(ua) && !/chrome|crios/i.test(ua)) browserName = 'Safari';
  else if (/samsungbrowser/i.test(ua)) browserName = 'Samsung Internet';

  return { deviceType, osName, browserName };
}

/**
 * Reads the Supabase session id (`session_id` claim) from an access token. The token is
 * only decoded, not verified: it is our own session and the id is just a lookup key
 * the server checks itself.
 */
export function sessionIdFromAccessToken(accessToken: string | undefined | null): string | null {
  try {
    const payload = accessToken?.split('.')[1];
    if (!payload) return null;
    const json = atob(payload.replace(/-/g, '+').replace(/_/g, '/'));
    const sessionId = JSON.parse(json).session_id;
    return typeof sessionId === 'string' && sessionId ? sessionId : null;
  } catch {
    return null;
  }
}

/**
 * Registers or updates the current device, linked to its auth session so that
 * revoking the device can also end that session.
 */
export async function registerCurrentDevice(userId: string, sessionId: string | null = null): Promise<void> {
  try {
    const deviceId = getOrCreateDeviceId();
    const { deviceType, osName, browserName } = detectDeviceInfo();

    const { error } = await supabase
      .from('user_devices')
      .upsert({
        user_id: userId,
        device_id: deviceId,
        device_type: deviceType,
        os_name: osName,
        browser_name: browserName,
        session_id: sessionId,
        last_active: new Date().toISOString()
      }, {
        onConflict: 'user_id,device_id'
      });
    if (error) throw error;
  } catch (err) {
    // Never block sign-in on this; the device list just won't update.
    console.warn('Could not register device session:', err);
  }
}

/**
 * Fetches all registered devices for the current user.
 */
export async function fetchUserDevices(userId: string): Promise<UserDevice[]> {
  try {
    const { data, error } = await supabase
      .from('user_devices')
      .select('*')
      .eq('user_id', userId)
      .order('last_active', { ascending: false });

    if (error) throw error;
    return data || [];
  } catch (err) {
    console.warn('Failed to fetch devices:', err);
    return [];
  }
}

/**
 * Logs a device out remotely. The `revoke_device` database function deletes the device
 * row AND its auth session (refresh token) in one transaction, only for the caller's own
 * devices, so the revoked browser cannot quietly keep its access.
 */
export async function revokeDevice(deviceRecordId: string): Promise<void> {
  const { error } = await supabase.rpc('revoke_device', { p_device_record_id: deviceRecordId });
  if (error) throw error;
}

/**
 * Checks whether this device is still authorized (not revoked).
 *
 * Fails CLOSED: any error counts as revoked, so blocking this request cannot keep a
 * revoked device alive. The only exception is a browser that is genuinely offline,
 * where the vault keeps working from its encrypted cache.
 */
export async function isCurrentDeviceValid(userId: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return true;
  try {
    const deviceId = getOrCreateDeviceId();
    const { data, error } = await supabase
      .from('user_devices')
      .select('id')
      .eq('user_id', userId)
      .eq('device_id', deviceId)
      .maybeSingle();

    if (error) {
      console.warn('Device authorization check failed:', error);
      return false;
    }
    return !!data;
  } catch {
    return false;
  }
}
