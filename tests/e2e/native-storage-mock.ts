import type { BrowserContext, Page } from '@playwright/test';
import { getStorageLocal, setStorageLocal } from './helpers';

/**
 * Stand-in for the desktop service's authoritative SQLite lists.
 *
 * The Playwright browser has no native messaging host installed, so the real
 * bridge is unavailable. This mock keeps the daemon's version of the lists in
 * chrome.storage.local under dedicated keys; the spec drives them through the
 * same `native:policy` reconciliation path the real host uses.
 */
const KEY = 'native_mock_blocklist';

export async function resetNativeMock(context: BrowserContext): Promise<void> {
  await setStorageLocal(context, { [KEY]: [] });
}

export async function nativeBlocklist(context: BrowserContext): Promise<string[]> {
  return (await getStorageLocal(context, KEY)) ?? [];
}

export async function applyQueuedEditsToNativeMock(
  context: BrowserContext
): Promise<string[]> {
  const pending = (await getStorageLocal(context, 'pending_sync_actions')) ?? [];
  const domains = await nativeBlocklist(context);
  for (const action of pending) {
    if (action.type === 'add_blocklist' && !domains.includes(action.domain)) {
      domains.push(action.domain);
    }
    if (action.type === 'remove_blocklist') {
      const index = domains.indexOf(action.domain);
      if (index !== -1) domains.splice(index, 1);
    }
  }
  await setStorageLocal(context, { [KEY]: domains, pending_sync_actions: [] });
  return domains;
}

/** Push an authoritative snapshot through the worker's policy reconciliation. */
export async function pushNativePolicy(
  page: Page,
  blocklist: string[]
): Promise<void> {
  await page.evaluate((payload) => {
    return new Promise<void>((resolve, reject) => {
      chrome.runtime.sendMessage(payload, () => {
        const error = chrome.runtime.lastError;
        if (error) reject(new Error(error.message ?? 'native:policy failed'));
        else resolve();
      });
    });
  }, {
    type: 'native:policy',
    policy: {
      active: false,
      mode: null,
      blocklist,
      whitelist: [],
      blocked_domains: blocklist,
      allowed_domains: [],
      version: 'e2e-mock',
      expires_at: null,
      error: null,
    },
  });
}
