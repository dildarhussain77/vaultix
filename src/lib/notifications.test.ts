/**
 * Notification preferences + in-app history (src/lib/notifications.ts).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { installBrowserStubs, type BrowserStubs } from '../test/browserStubs';
import {
  isNotificationSupported,
  isNotificationsEnabled,
  enableNotifications,
  disableNotifications,
  getNotificationHistory,
  markAllNotificationsAsRead,
  deleteNotification,
  deleteNotifications,
  clearNotificationHistory,
  sendNotification,
} from './notifications';

const FLAG = 'vaultix_notifications_enabled';
const HISTORY = 'vaultix_notifications_history';

let env: BrowserStubs;
let shown: Array<{ title: string; opts: any }>;

function installNotification(permission: NotificationPermission, requestResult?: NotificationPermission) {
  shown = [];
  const N: any = function (this: any, title: string, opts: any) {
    shown.push({ title, opts });
  };
  N.permission = permission;
  N.requestPermission = vi.fn(async () => {
    N.permission = requestResult ?? permission;
    return N.permission;
  });
  env.window.Notification = N;
  vi.stubGlobal('Notification', N);
  return N;
}

beforeEach(() => {
  env = installBrowserStubs();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('support & preference', () => {
  it('unsupported browser -> not supported, not enabled, enabling throws', async () => {
    expect(isNotificationSupported()).toBe(false);
    expect(isNotificationsEnabled()).toBe(false);
    await expect(enableNotifications()).rejects.toThrow(/not supported/);
  });

  it('enabled requires BOTH the local flag and the OS permission', () => {
    installNotification('denied');
    env.localStorage.setItem(FLAG, 'true');
    expect(isNotificationsEnabled()).toBe(false);
    installNotification('granted');
    env.localStorage.setItem(FLAG, 'false');
    expect(isNotificationsEnabled()).toBe(false);
    env.localStorage.setItem(FLAG, 'true');
    expect(isNotificationsEnabled()).toBe(true);
  });

  it('asks permission only when still "default"; granted -> flag true', async () => {
    const N = installNotification('default', 'granted');
    expect(await enableNotifications()).toBe(true);
    expect(N.requestPermission).toHaveBeenCalledTimes(1);
    expect(env.localStorage.getItem(FLAG)).toBe('true');
  });

  it('denied -> flag false + explanatory error', async () => {
    const N = installNotification('denied');
    await expect(enableNotifications()).rejects.toThrow(/blocked/);
    expect(N.requestPermission).not.toHaveBeenCalled();
    expect(env.localStorage.getItem(FLAG)).toBe('false');
  });

  it('dismissed prompt -> false, flag false', async () => {
    installNotification('default', 'default');
    expect(await enableNotifications()).toBe(false);
    expect(env.localStorage.getItem(FLAG)).toBe('false');
  });

  it('disableNotifications turns the flag off', () => {
    disableNotifications();
    expect(env.localStorage.getItem(FLAG)).toBe('false');
  });
});

describe('history', () => {
  it('newest first, capped at 30, unique ids, unread by default, emits update event', async () => {
    for (let i = 0; i < 35; i++) await sendNotification(`t${i}`, `b${i}`);
    const h = getNotificationHistory();
    expect(h).toHaveLength(30);
    expect(h[0].title).toBe('t34');
    expect(new Set(h.map((n) => n.id)).size).toBe(30);
    expect(h.every((n) => n.read === false)).toBe(true);
    expect(env.window.dispatchEvent).toHaveBeenCalled();
  });

  it('corrupted storage yields [] instead of crashing', () => {
    env.localStorage.setItem(HISTORY, '{broken');
    expect(getNotificationHistory()).toEqual([]);
  });

  it('mark read / delete one / delete many / clear', async () => {
    await sendNotification('a', 'a');
    await sendNotification('b', 'b');
    await sendNotification('c', 'c');
    const [c, b, a] = getNotificationHistory();
    markAllNotificationsAsRead();
    expect(getNotificationHistory().every((n) => n.read)).toBe(true);
    deleteNotification(b.id);
    expect(getNotificationHistory().map((n) => n.id)).toEqual([c.id, a.id]);
    deleteNotifications([a.id, c.id]);
    expect(getNotificationHistory()).toEqual([]);
    await sendNotification('d', 'd');
    clearNotificationHistory();
    expect(env.localStorage.getItem(HISTORY)).toBeNull();
  });

  it('stores notification text as data (a script-like title is kept verbatim, never executed)', async () => {
    await sendNotification('<img src=x onerror=alert(1)>', 'body');
    expect(getNotificationHistory()[0].title).toBe('<img src=x onerror=alert(1)>');
  });
});

describe('OS banner', () => {
  it('not shown when the user disabled notifications', async () => {
    installNotification('granted');
    env.localStorage.setItem(FLAG, 'false');
    await sendNotification('t', 'b');
    expect(shown).toHaveLength(0);
  });

  it('not shown when permission is not granted', async () => {
    installNotification('denied');
    env.localStorage.setItem(FLAG, 'true');
    await sendNotification('t', 'b');
    expect(shown).toHaveLength(0);
  });

  it('shown with absolute icon URLs when enabled', async () => {
    installNotification('granted');
    env.localStorage.setItem(FLAG, 'true');
    await sendNotification('Vault unlocked', 'ok', 'security');
    expect(shown).toHaveLength(1);
    expect(shown[0].title).toBe('Vault unlocked');
    expect(shown[0].opts.icon).toMatch(/^https:\/\//);
  });

  it('[RISK] whatever text callers pass is written to plaintext localStorage (callers must not pass secrets/titles)', async () => {
    await sendNotification('Vaultix: Credential Created', '"Chase Bank" was saved in your vault.');
    expect(env.localStorage.dump()).toContain('Chase Bank');
  });
});
