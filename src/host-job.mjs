#!/usr/bin/env node
// A host job's child process (PRD "Host tests in the gate"), started by runHostJob in src/host-runner.mjs.
// stdin: { job, root, gitEnv }. stdout: one JSON object per line, { progress } while it runs, then { report }.
// Its environment is already minimal (hostJobEnv); gitEnv is used for `git clone` only. SIGTERM kills the
// commands it runs (their process groups) and exits.
import { runClaimed, defaultCheckout } from './host-runner.mjs';
import { killRunning } from './runner.mjs';

process.on('SIGTERM', () => { killRunning(); process.exit(143); });

let input = '';
for await (const chunk of process.stdin) input += chunk;
const { job, root, gitEnv } = JSON.parse(input);
const write = (m) => process.stdout.write(`${JSON.stringify(m)}\n`);
const report = await runClaimed(job, { root, checkout: (j, dir) => defaultCheckout(j, dir, gitEnv), onProgress: (progress) => write({ progress }) });
write({ report });
