import { test } from 'node:test';
import assert from 'node:assert/strict';
import { noProtection } from '../src/github.mjs';

// requiredChecks: a base branch GitHub can't protect means "no required checks", so Hauptling's own gate runs.
test('unprotected branch and free private repo count as no protection; other errors do not', () => {
  assert.ok(noProtection('gh: Branch not protected (HTTP 404)'));
  assert.ok(noProtection('gh: Upgrade to GitHub Pro or make this repository public to enable this feature. (HTTP 403)'));
  assert.ok(!noProtection('gh: Resource not accessible by integration (HTTP 403)'));
  assert.ok(!noProtection('gh: Bad credentials (HTTP 401)'));
});
