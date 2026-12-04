import { createCore } from '../src/core.mjs';

/** Base-branch configuration for fixtures exercising report behavior after the test-run check. */
export async function reportFixtureFileAt(_repo, file) {
  if (file !== 'hauptling.json') throw new Error(`Unexpected base file: ${file}`);
  return JSON.stringify({ reportNeedsTest: false });
}

/** Keep the GitHub fake mutable so tests can change its responses between reports. */
export function createReportTestCore(options) {
  options.github.fileAt ??= reportFixtureFileAt;
  return createCore(options);
}
