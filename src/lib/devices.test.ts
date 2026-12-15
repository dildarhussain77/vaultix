/**
 * Device registration / new-device verification / revocation (src/lib/devices.ts).
 * These functions back the "new device needs email OTP" gate and the remote-logout feature.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { supabaseMock } from '../test/supabaseMock';
import { installBrowserStubs, UA, type BrowserStubs } from '../test/browserStubs';
import {
  getOrCreateDeviceId,
  detectDeviceInfo,
  registerCurrentDevice,
  fetchUserDevices,
  revokeDevice,
  isCurrentDeviceValid,
  sessionIdFromAccessToken,
} from './devices';

vi.mock('./supabase', async () => ({ supabase: (await import('../test/supabaseMock')).supabaseMock.client }));

const USER = 'user-123';
let env: BrowserStubs;

beforeEach(() => {
  supabaseMock.reset();
  env = installBrowserStubs();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------
describe('device id', () => {
  it('creates a random UUID once and persists it in localStorage', () => {
    const id = getOrCreateDeviceId();
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(env.localStorage.getItem('vaultix_device_id')).toBe(id);
    expect(getOrCreateDeviceId()).toBe(id);
  });

  it('a cleared browser (private window / new device) gets a NEW id', () => {
    const a = getOrCreateDeviceId();
    env.localStorage.clear();
    expect(getOrCreateDeviceId()).not.toBe(a);
  });

  it('[RISK] device id is a client-chosen value: copying it to another browser impersonates the trusted device', () => {
    // The "known device" check trusts whatever id localStorage contains. An attacker who
    // reads it (XSS, shared machine, backup of browser profile) can skip the OTP step.
    env.localStorage.setItem('vaultix_device_id', 'stolen-trusted-id');
    expect(getOrCreateDeviceId()).toBe('stolen-trusted-id');
  });
});

// ---------------------------------------------------------------------------
describe('detectDeviceInfo', () => {
  it.each([
    ['Windows Chrome', UA.windowsChrome, 'desktop', 'Windows 10/11', 'Chrome'],
    ['Windows Edge', UA.windowsEdge, 'desktop', 'Windows 10/11', 'Edge'],
    ['Windows Opera', UA.windowsOpera, 'desktop', 'Windows 10/11', 'Opera'],
    ['macOS Safari', UA.macSafari, 'desktop', 'macOS', 'Safari'],
    ['iPhone Safari', UA.iphoneSafari, 'mobile', 'iOS', 'Safari'],
    ['iPad Safari', UA.ipadSafari, 'tablet', 'iOS', 'Safari'],
    ['Android Chrome', UA.androidChrome, 'mobile', 'Android', 'Chrome'],
    ['Linux Firefox', UA.linuxFirefox, 'desktop', 'Linux', 'Firefox'],
  ])('%s', (_l, ua, type, os, browser) => {
    env.navigator.userAgent = ua;
    expect(detectDeviceInfo()).toEqual({ deviceType: type, osName: os, browserName: browser });
  });

  it('unknown UA degrades gracefully', () => {
    env.navigator.userAgent = 'curl/8.0';
    expect(detectDeviceInfo()).toEqual({ deviceType: 'desktop', osName: 'Unknown OS', browserName: 'Browser' });
  });
});

// ---------------------------------------------------------------------------
describe('registerCurrentDevice', () => {
  it('upserts this device for THIS user keyed on (user_id, device_id), linked to its session', async () => {
    await registerCurrentDevice(USER, 'session-1');
    const [call] = supabaseMock.calls;
    expect(call.table).toBe('user_devices');
    const [row, opts] = supabaseMock.op(call, 'upsert')!.args;
    expect(row).toMatchObject({
      user_id: USER,
      device_id: getOrCreateDeviceId(),
      device_type: 'desktop',
      os_name: 'Windows 10/11',
      browser_name: 'Chrome',
      session_id: 'session-1',
    });
    expect(new Date(row.last_active).toString()).not.toBe('Invalid Date');
    expect(opts).toEqual({ onConflict: 'user_id,device_id' });
  });

  it('never throws (network errors are swallowed so login is not blocked)', async () => {
    supabaseMock.respond(() => {
      throw new Error('offline');
    });
    await expect(registerCurrentDevice(USER)).resolves.toBeUndefined();
  });

  it('reports (not silently ignores) a database error', async () => {
    const warn = vi.mocked(console.warn);
    supabaseMock.respond(() => ({ error: new Error('column "session_id" does not exist') }));
    await registerCurrentDevice(USER);
    expect(warn).toHaveBeenCalled();
  });
});

describe('sessionIdFromAccessToken', () => {
  const jwt = (payload: object) => `h.${btoa(JSON.stringify(payload)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')}.sig`;

  it('reads the session_id claim', () => {
    expect(sessionIdFromAccessToken(jwt({ sub: USER, session_id: 'abc-123' }))).toBe('abc-123');
  });

  it.each([undefined, null, '', 'not-a-jwt', 'a.%%%.c', jwt({ sub: USER }), jwt({ session_id: 42 })])('returns null for %j', (t) => {
    expect(sessionIdFromAccessToken(t as any)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
describe('fetchUserDevices', () => {
  it('queries only the given user, newest first', async () => {
    supabaseMock.respond(() => ({ data: [{ id: 'd1' }] }));
    expect(await fetchUserDevices(USER)).toEqual([{ id: 'd1' }]);
    const [call] = supabaseMock.calls;
    expect(supabaseMock.eqFilters(call)).toEqual({ user_id: USER });
    expect(supabaseMock.op(call, 'order')!.args).toEqual(['last_active', { ascending: false }]);
  });

  it('returns [] on error', async () => {
    supabaseMock.respond(() => ({ error: new Error('denied') }));
    expect(await fetchUserDevices(USER)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
describe('revokeDevice (remote logout)', () => {
  it('goes through the revoke_device RPC, which deletes the device row AND its auth session server-side', async () => {
    await revokeDevice('rec-1');
    const [call] = supabaseMock.calls;
    expect(call.table).toBe('rpc:revoke_device');
    expect(supabaseMock.op(call, 'rpc')!.args[0]).toEqual({ p_device_record_id: 'rec-1' });
    // No direct table delete from the client (ownership is enforced inside the function).
    expect(supabaseMock.calls.some((c) => c.table === 'user_devices')).toBe(false);
  });

  it('surfaces errors to the caller (e.g. not the owner / not aal2)', async () => {
    supabaseMock.respond(() => ({ error: new Error('Not allowed') }));
    await expect(revokeDevice('rec-1')).rejects.toThrow('Not allowed');
  });
});

// ---------------------------------------------------------------------------
describe('isCurrentDeviceValid (remote-logout heartbeat) - fails CLOSED', () => {
  it('true while the device row exists', async () => {
    supabaseMock.respond(() => ({ data: { id: 'x' } }));
    expect(await isCurrentDeviceValid(USER)).toBe(true);
    expect(supabaseMock.eqFilters(supabaseMock.calls[0])).toEqual({ user_id: USER, device_id: getOrCreateDeviceId() });
  });

  it('false once the row was revoked from another device', async () => {
    supabaseMock.respond(() => ({ data: null }));
    expect(await isCurrentDeviceValid(USER)).toBe(false);
  });

  it('false on a DB error (blocking the request cannot keep a revoked device alive)', async () => {
    supabaseMock.respond(() => ({ error: new Error('blocked') }));
    expect(await isCurrentDeviceValid(USER)).toBe(false);
  });

  it('false on a network exception while the browser reports being online', async () => {
    supabaseMock.respond(() => {
      throw new Error('fetch failed');
    });
    expect(await isCurrentDeviceValid(USER)).toBe(false);
  });

  it('a genuinely offline browser keeps working from its encrypted cache (no false logout)', async () => {
    env.navigator.onLine = false;
    supabaseMock.respond(() => {
      throw new Error('offline');
    });
    expect(await isCurrentDeviceValid(USER)).toBe(true);
    expect(supabaseMock.calls).toHaveLength(0);
  });
});
