/**
 * Minimal browser globals for running the lib/ modules under Node (no jsdom needed).
 * Call `installBrowserStubs()` in beforeEach and `vi.unstubAllGlobals()` in afterEach.
 */
import { vi } from 'vitest';

export class MemoryStorage {
  private store = new Map<string, string>();
  get length() {
    return this.store.size;
  }
  key(i: number) {
    return Array.from(this.store.keys())[i] ?? null;
  }
  getItem(k: string) {
    return this.store.has(k) ? (this.store.get(k) as string) : null;
  }
  setItem(k: string, v: string) {
    this.store.set(k, String(v));
  }
  removeItem(k: string) {
    this.store.delete(k);
  }
  clear() {
    this.store.clear();
  }
  /** Test helper: everything stored, concatenated, to grep for leaked plaintext. */
  dump(): string {
    return Array.from(this.store.entries()).map(([k, v]) => `${k}=${v}`).join('\n');
  }
}

export interface BrowserStubs {
  localStorage: MemoryStorage;
  window: any;
  navigator: any;
}

export const UA = {
  windowsChrome:
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  windowsEdge:
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36 Edg/120.0.0.0',
  windowsOpera:
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36 OPR/106.0.0.0',
  macSafari:
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15',
  iphoneSafari:
    'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
  ipadSafari:
    'Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
  androidChrome:
    'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36',
  linuxFirefox: 'Mozilla/5.0 (X11; Linux x86_64; rv:120.0) Gecko/20100101 Firefox/120.0',
};

export function installBrowserStubs(opts: { userAgent?: string; hostname?: string } = {}): BrowserStubs {
  const localStorage = new MemoryStorage();
  const navigator: any = {
    userAgent: opts.userAgent ?? UA.windowsChrome,
    credentials: {
      create: vi.fn(),
      get: vi.fn(),
    },
    clipboard: { writeText: vi.fn(async () => undefined) },
  };
  const win: any = {
    crypto: globalThis.crypto,
    localStorage,
    location: {
      hostname: opts.hostname ?? 'vaultix.example',
      origin: `https://${opts.hostname ?? 'vaultix.example'}`,
      pathname: '/vaultix/',
    },
    dispatchEvent: vi.fn(() => true),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  };
  vi.stubGlobal('localStorage', localStorage);
  vi.stubGlobal('navigator', navigator);
  vi.stubGlobal('window', win);
  return { localStorage, window: win, navigator };
}
