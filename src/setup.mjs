import { execFileSync, spawnSync } from 'node:child_process';
import { accessSync, constants, cpSync, existsSync, mkdirSync, readFileSync, realpathSync, statSync, symlinkSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline/promises';
import { BROKER_PORT, VENDORS, home } from './util.mjs';
import { restartBroker as restartRunningBroker } from './broker-control.mjs';
import { call, ensureBroker } from './client.mjs';
import { isHeld } from './db.mjs';
import { platform } from './platform/index.mjs';
import { getBudget, getUpTo, keyHints } from './keys.mjs';
import { loadModels, tierName } from './models.mjs';
import { NET, PROXY, WORKER_BROKER_URL, baseImageTag, docker, proxyEnv, dockerReady, ensureBaseImage, ensureNetwork, slotDir, vendorRoot, signinSlot, signins, signinStamp, CREDS, config, hasGpu, gpuAvailable } from './docker.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const step = (m) => console.log(`\n▶ ${m}`);
const ok = (m) => console.log(`  ✓ ${m}`);
const bad = (m) => console.log(`  ✗ ${m}`);
const slotNames = (n) => Array.from({ length: n }, (_, i) => `hl-w${i + 1}`);

const LOGIN = { claude: ['claude', '/login'], codex: ['codex', 'login'], agy: ['agy'] };
const LOGIN_HINT = {
  claude: 'Claude opens at its sign-in choice; sign in, then type /exit.',
  codex: 'Codex opens a sign-in page in your browser and exits by itself when done.',
  agy: 'agy starts; sign in when it asks, then exit it (/exit).',
};

/**
 * One-shot setup, safe to rerun: delegator skill, Claude CLI mod (`mod: false` skips it), host tools + Docker (sudo), worker image,
 * network + egress proxy, broker restart, sign-in for every slot × vendor without credentials, doctor.
 */
export async function setup({ slots = 3, vendors = VENDORS, host = true, login: doLogin = true, mod = true }) {
  const plat = await platform();
  const [major, minor] = process.versions.node.split('.').map(Number);
  if (major < 22 || (major === 22 && minor < 5)) throw new Error(`Node ${process.versions.node} is too old; need 22.5+ (install.sh installs it)`);

  step('Delegator skill');
  for (const dir of [join(homedir(), '.claude', 'skills', 'delegator'), join(homedir(), '.agents', 'skills', 'delegator')]) {
    mkdirSync(dir, { recursive: true });
    cpSync(join(ROOT, 'skills', 'delegator'), dir, { recursive: true });
    ok(dir);
  }
  step('Delegator usage (host status lines → hauptling; your previous status line still shows)');
  const { installStatusLines } = await import('./hoststatus.mjs');
  for (const line of installStatusLines()) ok(line);
  for (const line of plat.setupHost({ root: ROOT })) ok(line);
  gitIdentity();

  step('Claude CLI mod (the delegator\'s agents inside Claude Code)');
  if (mod) for (const [good, line] of installMod()) (good ? ok : bad)(line);
  else ok('skipped (--no-mod)');

  if (host) {
    step('Host (sudo): git, gh, Docker Engine, NVIDIA Container Toolkit (if a GPU), hauptling on PATH');
    const r = spawnSync('sudo', ['bash', join(ROOT, 'scripts', 'setup-host.sh'), ROOT, userInfo().username, home(), config().gpu === false ? 'nogpu' : 'gpu'], { stdio: 'inherit' });
    if (r.status !== 0) throw new Error('Host setup failed (see output above)');
  }

  step('Worker image and network');
  if (!(await dockerReady())) throw new Error('Docker is not running: `sudo service docker start` (WSL) or `sudo systemctl start docker`');
  ok(`image ${await ensureBaseImage({ log: (m) => console.log(`  … ${m}`), stdio: ['ignore', 'inherit', 'inherit'] })}`);
  await ensureNetwork({ force: true });
  ok(`network ${NET}, proxy ${PROXY} (allowlist: ~/.hauptling/egress/allow.txt)`);
  for (const s of slotNames(slots)) slotDir(s);

  step('Broker');
  await restartBroker();
  await call('slots.set', { slots: slotNames(slots) });
  ok(`slots: ${slotNames(slots).join(', ')} (credentials in ~/.hauptling/slots/)`);

  if (doLogin) await loginMissing(slotNames(slots), vendors);
  return doctor({ slots, vendors });
}

const MARKETPLACE = 'hauptling'; // .claude-plugin/marketplace.json
const PLUGIN = `hauptling@${MARKETPLACE}`;

/** First `claude` on PATH. In WSL, Windows programs (under /mnt/) don't count: that is the Windows user's Claude. */
function findClaude(env) {
  for (const dir of (env.PATH || '').split(delimiter)) {
    if (!dir || (env.WSL_DISTRO_NAME && dir.startsWith('/mnt/'))) continue;
    const bin = join(dir, 'claude');
    try { accessSync(bin, constants.X_OK); if (statSync(bin).isFile()) return bin; } catch { /* not here */ }
  }
  return null;
}

const samePath = (a, b) => {
  const real = (p) => { try { return realpathSync(p); } catch { return resolve(p); } };
  return Boolean(a) && real(a) === real(b);
};

/** Settings that keep an installed mod from loading. Only the user (or their organization) can change them. */
function modBlockers(env, managed) {
  const user = join(env.CLAUDE_CONFIG_DIR || join(env.HOME || homedir(), '.claude'), 'settings.json');
  return [user, managed].flatMap(file => {
    let settings;
    try { settings = JSON.parse(readFileSync(file, 'utf8')); } catch { return []; }
    return ['disableAllHooks', 'allowManagedHooksOnly', 'allowManagedModsOnly']
      .filter(key => settings?.[key] === true)
      .map(key => `the mod will not load while ${file} sets "${key}": true; remove it (managed settings: ask your administrator)`);
  });
}

/** In WSL, the command that gives the Windows Claude the mod too. It is printed, never run from here. */
function windowsModHint(root, env) {
  if (!env.WSL_DISTRO_NAME) return [];
  const r = spawnSync('wslpath', ['-w', root], { encoding: 'utf8', env });
  const path = r.status === 0 && r.stdout.trim() || `\\\\wsl.localhost\\${env.WSL_DISTRO_NAME}${root.replaceAll('/', '\\')}`;
  return [[true, `Claude on Windows too? Run there (Claude Code 2.1.275+): claude plugin install hauptling --marketplace "${path}"`]];
}

/**
 * Installs the Claude CLI mod (claude-mod/) into this host's Claude Code plugins, with the checkout as a folder
 * marketplace: sessions read the mod from the checkout, so an update needs only `/reload-plugins`. Safe to rerun:
 * a moved checkout is re-pointed, and a mod you disabled stays disabled. Never fails setup.
 * @returns {Array<[boolean, string]>} lines to print as [fine, text]
 */
export function installMod({ root = ROOT, env = process.env, managed = '/etc/claude-code/managed-settings.json' } = {}) {
  root = resolve(root);
  const windows = windowsModHint(root, env);
  const skip = (why) => [[true, `skipped: ${why}`], ...windows];
  const bin = findClaude(env);
  if (!bin) return skip('Claude Code is not installed here');
  const claude = (...args) => {
    // From the home directory, so no project's settings take part.
    const r = spawnSync(bin, ['plugin', ...args], { encoding: 'utf8', env, cwd: env.HOME || homedir(), stdio: ['ignore', 'pipe', 'pipe'], timeout: 120e3 });
    if (r.status === 0) return r.stdout;
    const why = (r.stderr || r.stdout || r.error?.message || `exit ${r.status}`).trim().split('\n').at(-1);
    throw new Error(`\`claude plugin ${args.join(' ')}\` failed: ${why}`);
  };
  try {
    // Builds without mods have no `claude plugin test`.
    if (!/^\s+test\b/m.test(claude('--help'))) return skip('this Claude Code is too old for mods (`claude update`, then rerun setup)');
    const lines = [];
    const market = JSON.parse(claude('marketplace', 'list', '--json')).find(m => m.name === MARKETPLACE);
    if (market?.source === 'directory' && samePath(market.path, root)) lines.push([true, `marketplace ${MARKETPLACE} → ${root}`]);
    else {
      claude('marketplace', 'add', root); // also re-points an existing one
      lines.push([true, `marketplace ${MARKETPLACE} ${market ? 're-pointed' : 'added'} → ${root}`]);
    }
    const plugin = JSON.parse(claude('list', '--json')).find(p => p.id === PLUGIN && p.scope === 'user');
    if (!plugin) {
      claude('install', PLUGIN, '--scope', 'user');
      lines.push([true, `${PLUGIN} installed: open sessions load it with /reload-plugins`]);
    } else lines.push([true, plugin.enabled ? `${PLUGIN} installed and enabled` : `${PLUGIN} is disabled and stays so (on: \`claude plugin enable ${PLUGIN}\`)`]);
    if (!plugin || plugin.enabled) lines.push([true, `turn it off: \`claude plugin disable ${PLUGIN}\` (setup leaves it off)`]);
    lines.push(...modBlockers(env, managed).map(text => [false, text]));
    return [...lines, ...windows];
  } catch (e) {
    return [[false, `mod not installed: ${e.message}`], ...windows];
  }
}

const gitGet = (bin, key) => spawnSync(bin, ['config', '--global', key], { encoding: 'utf8' }).stdout?.trim() || '';

/** Local merges commit as you: copy the Windows git identity into WSL when WSL has none. */
function gitIdentity() {
  if (gitGet('git', 'user.name') && gitGet('git', 'user.email')) return ok(`git identity: ${gitGet('git', 'user.name')}`);
  const name = gitGet('git.exe', 'user.name');
  const email = gitGet('git.exe', 'user.email');
  if (name && email) {
    execFileSync('git', ['config', '--global', 'user.name', name]);
    execFileSync('git', ['config', '--global', 'user.email', email]);
    return ok(`git identity copied from Windows: ${name}`);
  }
  bad('git has no user.name/user.email: set them with `git config --global` (local merges commit as you)');
}

async function restartBroker() {
  ok(await restartRunningBroker());
}

/**
 * Per slot × vendor: signed in, or covered by an API key (`hauptling key set`), which every slot shares.
 * A key with a monthly budget covers nothing on its own: spawns fall back to the sign-ins once it is used up.
 * Nor does one with a ceiling: models above it run on the sign-ins. `ok`: usable as that vendor needs (signed in,
 * or a key that covers everything); `covered`: the key (without budget) can start workers on the slot regardless.
 */
export const logins = (slots, vendors) => {
  const keys = keyHints();
  const signedIn = (slot, v) => signinStamp(slot, v) != null;
  return slots.flatMap(slot => vendors.map(v => {
    if (!keys[v]) return { slot, vendor: v, ok: signedIn(slot, v) };
    const budget = getBudget(v), upTo = getUpTo(v);
    if (!budget && !upTo) return { slot, vendor: v, ok: true, key: keys[v], covered: true };
    return { slot, vendor: v, ok: signedIn(slot, v), key: keys[v], budget, ...(upTo ? { upTo } : {}), ...(budget ? {} : { covered: true }) };
  }));
};

async function loginMissing(slots, vendors) {
  step('Vendor sign-in (one per vendor serves every slot; more: `hauptling signins`)');
  const missing = logins(slots, vendors).filter(l => !l.ok);
  if (!missing.length) return ok('every slot is signed in to every vendor');
  if (!process.stdin.isTTY) {
    for (const m of missing) bad(`${m.slot} ${m.vendor}: run \`hauptling login ${m.slot} ${m.vendor}\``);
    return;
  }
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  for (const m of missing) {
    if (logins([m.slot], [m.vendor])[0].ok) continue; // an earlier sign-in in this loop serves this slot too
    const answer = (await rl.question(`  ${m.slot} → ${m.vendor}: sign in now? [Y/n/q] `)).trim().toLowerCase();
    if (answer === 'q') break;
    if (answer === 'n') continue;
    rl.pause();
    runLogin(m.slot, m.vendor);
    rl.resume();
  }
  rl.close();
}

/**
 * Signs a slot in on the host (browser OAuth callbacks reach the host, not containers), with each
 * vendor's config pointed at the slot's credentials dir.
 */
function runLogin(slot, vendor) {
  console.log(`    ${LOGIN_HINT[vendor]}`);
  const dir = vendorRoot(slot, vendor);
  const env = { ...process.env };
  if (vendor === 'claude') env.CLAUDE_CONFIG_DIR = join(dir, 'claude');
  if (vendor === 'codex') env.CODEX_HOME = join(dir, 'codex');
  if (vendor === 'agy') {
    const fake = join(dir, 'agy-home');
    mkdirSync(fake, { recursive: true });
    if (!existsSync(join(fake, '.gemini'))) symlinkSync(join(dir, 'gemini'), join(fake, '.gemini'));
    env.HOME = fake;
  }
  spawnSync(LOGIN[vendor][0], LOGIN[vendor].slice(1), { stdio: 'inherit', env, cwd: dir });
  logins([slot], [vendor])[0].ok ? ok(`${slot} ${vendor} signed in`) : bad(`${slot} ${vendor} still not signed in`);
}

/** Runs a shell snippet in a throwaway worker container on the internal network. */
const probe = (script) => docker(['run', '--rm', '--network', NET, ...proxyEnv(), baseImageTag(), 'sh', '-c', script], { timeout: 60e3 })
  .then(r => r.stdout.trim(), e => `ERR ${e.message}`);

/** Checks everything a worker needs; prints a report, returns true when all pass. */
export async function doctor({ slots, vendors = VENDORS } = {}) {
  step('Doctor');
  let all = true;
  const check = (cond, good, fail) => { if (cond) ok(good); else { bad(fail); all = false; } };
  const have = (bin) => spawnSync('sh', ['-c', `command -v ${bin}`]).status === 0;
  check(true, `Node ${process.versions.node}`);
  for (const bin of ['git', 'gh', 'docker', 'hauptling', ...vendors]) check(have(bin), `has ${bin}`, `${bin} not on PATH: rerun setup`);
  check(gitGet('git', 'user.name') && gitGet('git', 'user.email'), `git identity ${gitGet('git', 'user.name')}`, 'git has no user.name/user.email: rerun setup or `git config --global`');
  try {
    execFileSync('gh', ['auth', 'status'], { stdio: 'ignore' });
    execFileSync('gh', ['auth', 'setup-git'], { stdio: 'ignore' }); // git push uses the gh login too
    ok('gh signed in (PRs, merges, git push)');
  }
  catch { bad('gh not signed in: run `gh auth login` (needed for GitHub repos)'); all = false; }
  const dv = await dockerReady();
  check(dv, `Docker ${dv}`, 'Docker not reachable: start it (`sudo service docker start`) or open a new terminal after setup added you to the docker group');
  if (!dv) return report(all);
  const tag = baseImageTag();
  const hasImage = await docker(['image', 'inspect', tag]).then(() => true, () => false);
  check(hasImage, `image ${tag}`, `image ${tag} not built: rerun setup`);
  const proxyUp = (await docker(['inspect', '-f', '{{.State.Running}}', PROXY]).then(r => r.stdout.trim(), () => '')) === 'true';
  check(proxyUp, `egress proxy ${PROXY} running`, `${PROXY} not running: rerun setup`);
  let names;
  try {
    const info = await ensureBroker({ reason: 'doctor' });
    ok(`broker on 127.0.0.1:${info.port}`);
    const dash = await fetch(`http://127.0.0.1:${info.port}/`).then(r => r.status, () => 0);
    check(dash === 401 || dash === 200, `dashboard at http://127.0.0.1:${info.port}/ (open it: hauptling dashboard)`, `dashboard not served (HTTP ${dash}): restart the broker (\`hauptling broker restart\`)`);
    names = slots ? slotNames(slots) : await call('slots.get');
  } catch (e) { bad(`broker: ${e.message}`); return report(false); }
  if (hasImage && proxyUp) {
    const out = await probe(`node -e "fetch('${WORKER_BROKER_URL}/health').then(r=>console.log('broker', r.status),()=>console.log('broker fail'))"; `
      + `node -e "fetch('https://registry.npmjs.org/').then(r=>console.log('npmfetch', r.status),e=>console.log('npmfetch fail', e.cause?.code || e.message))"; `
      + `curl -s -o /dev/null -w 'allowed %{http_code}\\n' https://api.anthropic.com/ ; curl -s -o /dev/null -w 'blocked %{http_code}\\n' https://example.com/ ; true`);
    check(/broker 200/.test(out), 'containers reach the broker (via egress relay)', `containers cannot reach the broker: ${out.split('\n')[0]}`);
    check(/allowed [1-5]\d\d/.test(out), 'egress allows vendor APIs', `egress to api.anthropic.com failed: ${out}`);
    check(/npmfetch [1-5]\d\d/.test(out), "Node fetch reaches registry.npmjs.org through the proxy (corepack, pnpm)", `Node fetch to registry.npmjs.org failed (${(out.match(/npmfetch.*/) || ['no output'])[0]}): is NODE_USE_ENV_PROXY=1 set and the registry allowed?`);
    check(/blocked 000/.test(out) || /blocked 403/.test(out), 'egress blocks other hosts', `example.com was reachable: ${out}`);
  }
  if (config().gpu === false) ok('GPU: disabled in ~/.hauptling/config.json');
  else if (!hasGpu()) ok('GPU: none (GPU tests disabled)');
  else if (!(await gpuAvailable())) { bad('GPU found but Docker has no NVIDIA runtime: rerun setup (installs the NVIDIA Container Toolkit)'); all = false; }
  else if (hasImage) {
    const smi = await docker(['run', '--rm', '--gpus', 'all', baseImageTag(), 'nvidia-smi', '-L'], { timeout: 90e3 }).then(r => r.stdout.trim(), e => `ERR ${e.message}`);
    check(/^GPU \d/m.test(smi), `GPU in containers: ${smi.split('\n')[0].replace(/ \(UUID.*\)/, '')}`, `GPU container check failed: ${smi.slice(0, 200)}`);
  }
  for (const [v, h] of Object.entries(keyHints())) {
    if (!h || !vendors.includes(v)) continue;
    const b = getBudget(v);
    const cap = getUpTo(v);
    const upTo = cap ? ` for models up to ${tierName(loadModels(), v, cap)} (tier ${cap}; above it the slots' sign-ins)` : '';
    ok(b ? `${v}: API key ${h} first${upTo}, up to $${b.usd} a month (resets on day ${b.resets_on}), then the slots' sign-ins`
      : `${v}: API key ${h}${upTo} (billed per token; ${cap ? '' : 'every slot uses it — '}\`hauptling key rm ${v}\` to go back to sign-ins)`);
  }
  // One line per sign-in, not per slot: by default one sign-in per vendor serves every slot (`hauptling signins`).
  const seen = new Set();
  for (const v of vendors) for (const slot of names) {
    const s = signinSlot(slot, v);
    if (seen.has(`${s} ${v}`)) continue;
    seen.add(`${s} ${v}`);
    const [l] = logins([s], [v]);
    if (l.key && !l.budget && !l.upTo) continue;
    const served = names.filter(n => signinSlot(n, v) === s);
    const who = served.length > 1 ? `${v} sign-in (${s}, used by ${served.join(', ')})` : `${s} ${v}`;
    check(l.ok, `${who} signed in`, `${who} not signed in: \`hauptling login ${s} ${v}\`, the dashboard's Accounts page, or \`hauptling key set ${v}\``);
  }
  return report(all);
}

function report(all) {
  console.log(all ? '\nAll good. Start Claude, Codex or agy here and run /delegator.' : '\nFix the ✗ items above, then run `hauptling doctor` again.');
  return all;
}

/** Signs one slot in to one vendor, in this terminal. */
export async function login(slot, vendor, { force = false } = {}) {
  if (!/^hl-w\d+$/.test(slot || '') || !LOGIN[vendor]) throw new Error('login <hl-wN> <claude|codex|agy>');
  const own = signinSlot(slot, vendor);
  if (own !== slot) console.log(`  ${slot} uses ${own}'s ${vendor} sign-in (${signins(vendor)} sign-in${signins(vendor) === 1 ? '' : 's'}; change: hauptling signins ${vendor} N): signing ${own} in.`);
  const group = (s) => signinSlot(s, vendor) === own;
  slot = own;
  // Refresh tokens rotate: signing in while a worker of this vendor runs on the slot can sign that worker out.
  const busy = force ? null : (await call('agents', { all: true }).catch(() => []))
    .find(a => a.slot && group(a.slot) && a.vendor === vendor && ['spawning', 'restarting', 'paused', 'working', 'blocked', 'done'].includes(a.state) && !isHeld(a));
  if (busy) throw new Error(`${busy.id} is running on ${busy.slot} with this ${vendor} sign-in; signing in again now could sign it out mid-task. Wait until it ends (or kill it), or pass --force.`);
  const held = await call('signin.begin', { slot, vendor }).then(() => true, (e) => {
    if (/Unknown call|Broker/.test(e.message)) return false; // an older or stopped broker: nothing refreshes then
    throw e;
  });
  try { runLogin(slot, vendor); }
  finally { if (held) await call('signin.end', { slot, vendor }).catch(() => {}); }
}
export { BROKER_PORT };
