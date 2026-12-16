import { expect } from '@playwright/test';
import { test, createList } from './support/app.js';

// A failed request is reported and leaves the page where it was; its error
// body is never taken for data.

test('saving a list that was deleted elsewhere reports the failure and keeps the edit', async ({ page, request }) => {
  const list = await createList(request, 'echo before');
  await page.goto('/');
  await page.locator('.list-info', { hasText: list.name }).click();
  await page.click('#btn-edit-list');
  await page.fill('#detail-editor', 'echo after');

  // Deleted in another tab, or by another operator.
  expect((await request.delete(`/api/command-lists/${list.id}`)).status()).toBe(204);

  const alert = page.waitForEvent('dialog');
  await page.click('#btn-save-list');
  const dialog = await alert;
  expect(dialog.message()).toMatch(/PUT \/api\/command-lists\/\d+ failed: not found/);
  await dialog.dismiss();
  await expect(page.locator('#detail-editor')).toBeVisible();
  await expect(page.locator('#detail-editor')).toHaveValue('echo after');
});
