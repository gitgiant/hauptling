import { execFile } from 'node:child_process';

/** Host-side GitHub via your `gh` login. Workers never hold GitHub credentials. */

const ghBin = () => process.env.HAUPTLING_GH || 'gh';

export function gh(args, { timeout = 60e3, input } = {}) {
  return new Promise((resolve, reject) => {
    const child = execFile(ghBin(), args, { timeout, maxBuffer: 8 << 20 }, (err, stdout, stderr) => {
      if (err) { err.message = `gh ${args.slice(0, 2).join(' ')}: ${(stderr || err.message).trim().slice(-500)}`; err.stderr = stderr; reject(err); }
      else resolve(stdout.trim());
    });
    if (input !== undefined) child.stdin.end(input);
  });
}

let cachedToken = null;
export async function ghToken() {
  cachedToken ||= await gh(['auth', 'token']);
  return cachedToken;
}

/** Env that lets one git command authenticate to github.com without storing the token anywhere. */
export async function gitAuthEnv() {
  const basic = Buffer.from(`x-access-token:${await ghToken()}`).toString('base64');
  return { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'http.https://github.com/.extraheader', GIT_CONFIG_VALUE_0: `Authorization: Basic ${basic}`, GIT_TERMINAL_PROMPT: '0' };
}

export async function prCreate(slug, head, base, title, body) {
  const url = await gh(['pr', 'create', '-R', slug, '--head', head, '--base', base, '--title', title, '--body', body]);
  const line = url.split('\n').pop();
  return { url: line, number: Number(line.split('/').pop()) };
}

export async function prFind(slug, head) {
  const out = JSON.parse(await gh(['pr', 'list', '-R', slug, '--head', head, '--state', 'open', '--json', 'number,url']));
  return out[0] || null;
}

/** A file's text on `ref` (default branch when empty); throws when it isn't there. */
export const fileAt = (slug, path, ref) => gh(['api', '-H', 'Accept: application/vnd.github.raw', `repos/${slug}/contents/${path}${ref ? `?ref=${encodeURIComponent(ref)}` : ''}`], { timeout: 15e3 });

/** gh's error for a branch without protection, or a free private repo (protection unavailable: GitHub answers 403). */
export const noProtection = (message) => /404|Not Found|not protected|Upgrade to GitHub Pro|make this repository public/i.test(message);

/** Required status checks on the base branch; [] when unprotected, protection is unavailable, or none required. */
export async function requiredChecks(slug, base) {
  try {
    const r = JSON.parse(await gh(['api', `repos/${slug}/branches/${encodeURIComponent(base)}/protection/required_status_checks`]));
    return [...(r.contexts || []), ...(r.checks || []).map(c => c.context)];
  } catch (e) {
    if (noProtection(e.message)) return [];
    throw e;
  }
}

/** The log of one failed Actions job's failed steps, without gh's job, step and time columns. */
export const failedLog = async (slug, job) => (await gh(['run', 'view', '--job', String(job), '--log-failed', '-R', slug], { timeout: 60e3 })).replace(/^[^\t\n]*\t[^\t\n]*\t\uFEFF?(\d{4}-\d\d-\d\dT[\d:.]+Z )?/gm, '');

/** Both merges are pinned: gh refuses when the PR's head is no longer `sha`. */
export const prAutoMerge = (slug, n, sha) => gh(['pr', 'merge', String(n), '-R', slug, '--auto', '--squash', '--delete-branch', '--match-head-commit', sha]);
/** Turns a PR's auto-merge off again (the worker was brought back after its report). */
export const prAutoMergeOff = (slug, n) => gh(['pr', 'merge', String(n), '-R', slug, '--disable-auto']);
export const prMerge = (slug, n, sha) => gh(['pr', 'merge', String(n), '-R', slug, '--squash', '--delete-branch', '--match-head-commit', sha]);
export async function prView(slug, n) {
  return JSON.parse(await gh(['pr', 'view', String(n), '-R', slug, '--json', 'state,headRefOid,statusCheckRollup,mergeCommit']));
}
/** A PR's title and body (used for rebaser briefs). */
export async function prDetails(slug, n) {
  return JSON.parse(await gh(['pr', 'view', String(n), '-R', slug, '--json', 'title,body']));
}
/** One comment on a PR (the review's verdict and findings, PRD "Software Factory"); the body goes on stdin. */
export const prComment = (slug, n, body) => gh(['pr', 'comment', String(n), '-R', slug, '--body-file', '-'], { input: body });
/** Updates a PR's description (e.g. a refreshed "Decisions and why" note on re-report); the body goes on stdin. */
export const prEdit = (slug, n, body) => gh(['pr', 'edit', String(n), '-R', slug, '--body-file', '-'], { input: body });
/** Closes a PR (its branch stays: a follow-up may go on from it). */
export const prClose = (slug, n, comment) => gh(['pr', 'close', String(n), '-R', slug, '--comment', comment]);

/** A GitHub issue's title and body (`goal start --issue N`, PRD "Software Factory" part 4). */
export async function issueView(slug, n) {
  return JSON.parse(await gh(['issue', 'view', String(n), '-R', slug, '--json', 'title,body,state']));
}
/** One comment on an issue (a goal's blocks and its end); the body goes on stdin. */
export const issueComment = (slug, n, body) => gh(['issue', 'comment', String(n), '-R', slug, '--body-file', '-'], { input: body });
export const issueClose = (slug, n) => gh(['issue', 'close', String(n), '-R', slug]);
