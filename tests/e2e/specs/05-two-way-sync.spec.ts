import { test, expect } from '../fixtures';
import { clearStorageLocal, getStorageLocal } from '../helpers';
import {
  applyQueuedEditsToNativeMock,
  nativeBlocklist,
  pushNativePolicy,
  resetNativeMock,
} from '../native-storage-mock';

/**
 * Journey 5: two-way sync.
 *
 * With no real native host installed, an edit made in the popup must still be
 * recorded as a durable mutation; the mock daemon then applies it and pushes
 * an authoritative snapshot back into the popup.
 */
test.describe('Journey 5: Two-way blocklist sync', () => {
  test.beforeEach(async ({ context }) => {
    await clearStorageLocal(context);
    await resetNativeMock(context);
  });

  test('popup edit reaches the native queue and a pushed snapshot returns it', async ({
    context,
    popupPage,
  }) => {
    await popupPage.locator('a[title="Block"]').click();

    await popupPage.locator('input[placeholder*="youtube.com"]').fill('sync-example.com');
    await popupPage.locator('button', { hasText: 'Add' }).click();

    await expect(popupPage.locator('text=sync-example.com')).toBeVisible();

    // No desktop service is installed, so the edit is queued rather than lost.
    const pending = await getStorageLocal(context, 'pending_sync_actions');
    expect(pending).toEqual([
      expect.objectContaining({ type: 'add_blocklist', domain: 'sync-example.com' }),
    ]);

    // The daemon applies the queued edit, then pushes its authoritative list.
    const authoritative = await applyQueuedEditsToNativeMock(context);
    expect(await nativeBlocklist(context)).toContain('sync-example.com');
    await pushNativePolicy(popupPage, authoritative);

    await popupPage.reload();
    await popupPage.locator('a[title="Block"]').click();
    await expect(popupPage.locator('text=sync-example.com')).toBeVisible();
    expect(await getStorageLocal(context, 'pending_sync_actions')).toEqual([]);
  });
});
