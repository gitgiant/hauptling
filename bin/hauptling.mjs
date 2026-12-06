#!/usr/bin/env node
import { readFileSync, readdirSync, writeFileSync, existsSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { githubSlug, home, parseArgs, parseSince, testTiming, timingText, withUserBin } from '../src/util.mjs';
import { cliArgs, raiseBudget, onOff } from '../src/cliargs.mjs';
import { budgetLine } from '../src/goals.mjs';
import { briefWarning, handoffWarning } from '../src/concise.mjs';
import { trendsText } from '../src/trends.mjs';
import { qualityText } from '../src/triage.mjs';
import { candidatesText } from '../src/candidates.mjs';
import { toolSummary } from '../src/improve.mjs';
import { REVIEW_SEVERITIES } from '../src/reviewbrief.mjs';
import { parseSpawnBrief, spawnBriefOptions } from '../src/spawn-brief.mjs';
import { REPO_CHECK_USAGE, repoCheck } from '../src/repo-check.mjs';
import { spawnSync } from 'node:child_process';

process.env.PATH = withUserBin(process.env.PATH); // the vendor CLIs' home; the broker and its tmux inherit it

const REVIEW_FINDINGS_HELP = `Each new finding requires severity ${REVIEW_SEVERITIES.join(' or ')}.`;

const USAGE = `hauptling — delegate coding tasks to Claude, Codex and agy workers

Delegator (host): pass --delegator ID on spawn, wait, status, handoff and resume
  (optional when only one delegator is active; required when several are)
  delegator start [--repo R] [--cli claude|codex|agy] [--max N|auto] [--no-gate] [--no-automerge] [--review [--review-order O] [--fix-rounds 3]] [--no-rules] [--host H]
                                           new delegator session; --review: another vendor's worker reviews each PR before it merges;
                                           --no-rules: routine events (exited, stuck, …) wake you instead of being handled by the broker
  delegator set [--delegator ID] [--max N|auto] [--gate on|off] [--automerge on|off] [--review on|off] [--review-order after-gate|parallel|before-gate]
        [--fix-rounds N] [--rules on|off] [--nudge on|off] [--host H|auto]   gate off: reports merge with no test job
                                           (cancels a queued gate and merges); automerge off: stop at [ready]
                                           --host: run its agents on H (hub = this machine, or a satellite); auto: place each
                                           --nudge off: no reminder mail before an idle worker is marked blocked
  delegator run [--repo R] [--cli claude|codex|agy]   run the CLI with /delegator in Hauptling's tmux (R: path or
                                           owner/name, cloned if needed; default: here, claude) and attach; the dashboard shows it
  delegator stats                          what \`wait\` delivered per event kind: events, bytes, wake-ups
  delegator attach ID|SESSION              attach to a delegator started with \`delegator run\` (detach: Ctrl-b d)
  delegator end [--delegator ID]           mark it ended (refused while it has agents)
  delegator list                           all delegators
  resume [--repo R | --delegator ID] [--cli C]  state + handoff for a new CLI (--repo: only that repo's delegator)
  handoff <text|--file F>                  store a handoff note
  spawn --brief FILE [--check '<argv json>' …] [--vendor V] [--model M | --mode cheapest|rule] [--difficulty easy|normal|hard] [--force-vendor]
                                           --brief: file path; --difficulty: easy, normal or hard
        [--repo R] [--base B] [--title T] [--allow-tier] [--effort N] [--test-writer] [--test-writer-vendor V] [--test-writer-model M]
        [--host H] [--gpu] [--review [--review-vendor V] [--review-model M]]   --host: run it on H (overrides the delegator's);
        --force-vendor: keep a pinned vendor even in its reserve; --gpu: only on a host with a GPU; --review: review this task even with the delegator's review off
                                           --check: repeat a JSON argv array; the gate runs each beside the suite, failing on start point and passing on head
  backlog add --delegator ID --brief FILE [spawn options] | backlog list [--json] | backlog rm ID
  review show AGENT                        a task's review verdicts and findings
  plan submit PLAN.json [--delegator ID]   a task graph: {"title", "tasks": [{"name", "brief" | "briefFile", "dependsOn": [..],
                                           "paths": ["src/x/**"], spawn options (vendor, model, testWriter, review, …)}]};
                                           dependents start from their dependencies' heads once those pass gate and review
  plan show [PLAN] | plan retry PLAN TASK [--model M] [--brief F] | plan map-script PLAN TASK FILE | plan detach PLAN TASK | plan cancel PLAN [--all]
                                           retry only a killed or failed task; --brief: file path; --model: model id
                                           tasks may also carry "goal", "acceptance", "notes" (the brief), "covers" (ids from
                                           the plan's "requirements"), "checks" ([argv], must fail before and pass after) and "difficulty"
  improve stats [--json] [--since D|span] [--role R] [--model M] [--judge M] [--days N] | improve show AGENT|PROPOSAL | improve list [--state S] [--json]
        | improve approve PROPOSAL [--vendor V] [--model M] [--effort E] | improve reject PROPOSAL | improve set [--sample N] [--cap N] [--repo R] | improve submit SCORES.json | improve backfill
        | improve candidates [--since D|span] [--question Q]   quality improvement system: measure agent performance, review proposals, submit scores
                                           --since: a date or a span back from now (90m, 6h, 2d, 1w)
  local stats | local add NAME URL [--type llama.cpp|ollama] [--workers N] [--key-stdin] [--no-key] [--json]
        | local set NAME [--url U] [--type T] [--workers N] [--key-stdin | --no-key]
        | local model NAME MODEL [--jobs a,b] [--tier N] [--load on|off] [--ctx N] | local rm NAME | local list
        | local test [ENDPOINT] | local pause|unpause [ENDPOINT] | local set JOB on|off
        | local decisions | local calibrate [--question Q] [--target P] | local label ID TRUTH   local models (llama.cpp router on the tailnet)
  flow run SCRIPT [--fresh] [--id ID] [--sample N] [--items FILE] | flow status ID | flow exec ID SCRIPT [--sample N] [--items FILE]   automated flow scripts
Goals (unattended: a spec becomes merged PRs; a Claude planner plans and steers, the broker runs the rest):
  goal start --spec FILE | --issue N [--repo R] [--base B] [--max 3] [--approve-plan] [--approve-amendments] [--budget B] [--planner-model M]
                                           B: $20 or 5M / 500k tokens (API keys; a bare number is refused), or usage-window points per vendor:
                                           claude:30pt/5h,codex:20pt/week,claude:200pt/total (a vendor at a cap
                                           gets no new tasks: they go to another; all capped: pause or block)
  goal list | goal status [ID] [--spec]    state, tasks, budget, planner, blocks
  goal notes [ID]                          the planner's latest saved notes (.hauptling/notes.md)
  goal approve ID | goal revise ID <text>  the waiting plan (--approve-plan) or amendment (--approve-amendments)
  goal set ID --approve-amendments on|off  amendments wait for you (small ones don't); off applies a waiting one
  goal ask ID <text>                       a note to the planner (wakes it)
  goal raise ID [BUDGET | --budget B] [--max N] [--amendments N] [--retries N]   more room (a budget needs a unit
                                           and must be above what is used; point caps given replace those of the
                                           same vendor and period); with no option: clear its blocks
  goal spec ID --file F                    edit the spec (counts as an amendment); the planner replans
  goal task ID TASK retry|detach|cancel    the planner's task verbs, yourself (a retry may pass the limit)
  goal again ID                            a new goal with an ended one's spec, repo, limits and budget
  goal pause ID | goal unpause ID | goal adopt ID | goal release ID | goal kill ID
                                           adopt: a delegator session (/delegator) drives it; release hands it back
  wait [--timeout 270] [--until-event] [--json]   block until the next event (max 280 s; run again on timeout); --until-event
                                           never times out; --json: one object per line with the event's typed fields (data)
  status [AGENT] [--all]                   agents of the current delegator (or just AGENT)
  models                                   models.json table (suggest mode reasons over this)
  models prefer [cheap|balanced|best|local]   show or set the highest tier workers may use (spawn --allow-tier overrides)
  models prefer [cheap|balanced|best] --vendor V   show or set one vendor's cap (--clear inherits the global preference)
  local add NAME URL [--type T] [--workers N] [--key-stdin]   add a local endpoint (type: llama.cpp|ollama|lmstudio|openai; key read from stdin)
  local set NAME [--url U] [--type T] [--workers N] [--key-stdin | --no-key]   edit an endpoint or its key (stored in ~/.hauptling/secrets.json)
  local model NAME MODEL [--jobs a,b] [--tier N] [--load on|off] [--ctx N]   configure a model on an endpoint
  local rm NAME                            remove a local endpoint and its stored key
  local list | local test [ENDPOINT]       endpoints (up/down/paused), models with context and loaded state; a tiny call's latency
  local stats [--since D|span]            per-task local worker metrics and medians before and after the pi harness; --since: date or span (90m, 6h, 2d, 1w)
  local pause|unpause [ENDPOINT] | local restart ENDPOINT | local set JOB on|off   restart safely parks workers before stopping the endpoint
  local set triage on|off                  enable or disable local triage calls
  local decisions | local calibrate [--question Q] [--target 0.9]   decision questions: calls, labels, threshold or advisory; fit thresholds
  local label ID yes|no|OPTION|LEVEL       ground truth for a logged decision answer (its id from decide's output)
  vendor disable VENDOR | vendor enable VENDOR   no new workers on that vendor (running and explicitly queued ones keep going)
  pause AGENT | unpause AGENT | restart AGENT   (AGENT is an agent id; a queued agent too: it is skipped until unpaused)
  start-now AGENT | wait-reset AGENT       start a waiting task on the best vendor with headroom (never spends a reserve), or hold a queued task for its vendor's next reset
  queue [--delegator ID]                   queued agents in the order they start
  queue move AGENT --before OTHER | --after OTHER | --top | --bottom
  attach AGENT | reply AGENT <≤300 chars> | kill AGENT | merge AGENT   (merge: local repos, or when automerge is off)
  allow AGENT                              merge a report held for protected paths or its size ([protected]; this head only)
  unstick AGENT                            check one agent (start, fields, CLI, screen), repair what it can, say what it did
  test request --sha S [--selector X] [--gpu|--host] [--timeout S] | test wait ID | test get ID | test report ID FILE
  ${REPO_CHECK_USAGE}        check a GitHub owner/name or local repo in a scratch test container
  host-tests [allow|deny <repo>]           repos whose "host" test command (hauptling.json) runs on this host, unsandboxed, in their gate
  flaky list [--repo R] | flaky clear [--repo R] [--test T]   gate tests that failed, then passed when rerun (known flaky:
                                           3+ times in 14 days; still rerun, never skipped)
  improve stats [--repo R] [--role R] [--since D|span]   ended agents' metrics per role × model, flagged ones, lint hits,
        [--model M] [--judge M] [--days N]   then trends (90 days; scores of one judge model) and merged fixes; --since: date or span (90m, 6h, 2d, 1w)
  improve show AGENT                       an ended agent's metrics, outlier flags and transcript lint hits
  improve backfill                         keep and measure ended agents whose transcripts are still in the slots
  improve candidates [--since D|span] [--question Q]   turns a decision model suspects of an anti-pattern, per question;
                                           --since: also look through agents ended since then (date or span: 90m, 6h, 2d, 1w) not looked through yet
  improve list [--state S|all]             fix proposals from judged transcripts, most seen first (default: not closed)
  improve show PROPOSAL                    a proposal: failure, cause, suggested change, evidence, its fixing worker
  improve approve PROPOSAL [--vendor V] [--model M] [--effort E]   approve: one \`Improve:\` worker on its target repo
  improve reject PROPOSAL                     close a proposal
  improve set [--sample N] [--cap Npt] [--repo R]   judge N% of unflagged agents (20), ≤ N points per judge vendor a
                                           day (10pt), Score workers' repo (gitgiant/hauptling); no options: show them
  improve submit FILE                      (Score workers) the scores and proposals for your batch
  test scale                               what the host has free and what each repo's test jobs are counted as
  test times                               where test time goes per repo: queue, setup, install, tests (medians)
  dashboard [--print] [--host H] [--new-token]  open the dashboard (--print: show the sign-in link). The link uses your
                                           \`tailscale serve\` URL when one proxies to the broker (--print adds the loopback
                                           link), else 127.0.0.1; --host: link via H instead (a name or URL)
  usage [--json]                           each vendor's plan type, windows, pace and reserve (used for balancing)
  usage --messages                         median and p90 length of briefs, reports, mail and asks, last 7 days
  usage refresh                            read every vendor's current 5h/week usage now (no model tokens; once per 30 s)
  gpu status | gpu pause [--now] | gpu resume   hold the GPU test queue (--now kills and requeues the running job)
  runner [--gpu] [--once] [--dir D] | runner token   run test jobs on this machine, no container (GPU: set "gpuRunner": "host"
                                           in config.json; on another OS, e.g. Windows, set HAUPTLING_BROKER and HAUPTLING_TOKEN=<runner token>)
Worker (inside a slot; HAUPTLING_AGENT is set):
  report <≤300 chars> [--status done|partial|question] [--open O…] [--question Q…] | report --file R.json
                                           finish: hauptling pushes, opens the PR, gates the merge; partial: PR only, no
                                           merge; question: nothing pushed, your delegator answers by mail. The report
                                           and each followup and question: at most 300 characters, longer is refused
  ask <question> --choice A [--choice B…]  ask the user (notification + answer page); end your turn after
  test request --sha S [--selector X] [--gpu|--host] [--timeout S]   the result arrives as mail (--sha names the commit under test, required; --gpu runs hauptling.json "gpu", --host its "host" on the host)
  flow run SCRIPT [--id ID] [--fresh] | flow status [ID] | flow exec ID SCRIPT [--sample N] [--items FILE] | flow help   many calls from a script; only a digest comes back
  decide --noul|--choice|--score "Q" … [TEXT | --file F | --each F.jsonl]   a local decision model's answer (decide --help); exit 3: needs a look
  review facts | review approve [--summary S] | review changes --file FINDINGS.json [--summary S] | review fixup --summary S | review show   (reviewers;
                                           facts: what Hauptling checked for this head before you, no model)
                                           ${REVIEW_FINDINGS_HELP}
  goal submit PLAN.json | goal status | goal mail TASK <text> | goal retry TASK [--model M] [--brief F]
                                           retry only a killed or failed task; --brief: file path
        goal detach TASK | goal cancel-task TASK | goal map-script TASK FILE   (a goal's planner)
  goal verdict --file VERDICT.json         (a goal's final reviewer: [{"id": "R1", "met": true|false, "severity": "blocking"|"minor", "reason": "…"}])
  goal submit PLAN.json                    a goal planner's task plan
  improve submit FILE                      a Score worker's scores
Mailbox (any session):
  mail send <you> <to|family> <text> | mail check <you> | mail status <you> <text>
  mail peers [--all] | mail need <you> <to> <path> [why] | mail give <you> <to> <path> | mail prune [hours] [--force]
Setup:
  setup [--slots 3] [--vendors claude,codex,agy] [--no-host] [--no-login] [--no-mod]
                                           everything: skill, Docker, worker image, egress proxy, broker, sign-ins, doctor
  doctor                                   check tools, Docker, image, egress, broker and sign-ins
  image                                    build the worker image if hauptling changed
  update [--check]                         update this checkout to origin/main, rebuild the image if needed, restart
                                           the broker (--check: only report)
  clip URL                                 copy URL to the terminal client clipboard (OSC 52)
  key set VENDOR | key rm VENDOR | key list   API key instead of slot sign-ins (one key for all slots; billed per token)
  key set claude --console                 use this host's Claude Console sign-in as the API account (no key to paste)
  key budget VENDOR USD|off [--resets-on DAY] API first up to USD a month (new API spawns stop at 90%), then slot sign-ins
  key up-to VENDOR TIER|MODEL|off          the key pays only for models up to this tier (also --up-to on set/budget); above it: plan
  login SLOT VENDOR [--force]              sign one slot in to claude|codex|agy (refused while a worker of that vendor runs on the slot)
  signins [VENDOR|all [N]]                 sign-ins per vendor (default 1: one sign-in serves every slot); N sets it, up to the number of slots
  logout SLOT|all VENDOR                   sign a slot (or every slot) out of a vendor, to sign in with another account
  init [DIR]                               write the detected hauptling.json
  broker start|stop|restart|status|run
  hub token                                one-time join token for a satellite (15 min)
  satellite join HUB_URL TOKEN [--name H]  make this host a satellite of the hub (then \`broker restart\`)
  satellite list | satellite revoke HOST   on the hub: joined satellites; cut one off
  satellite pause|resume HOST              on the hub: stop/resume new placements on a satellite (running work finishes)
  satellite role HOST local|agents|mixed|auto|off  on the hub: pin a satellite's role (off = paused; auto = observed)
  satellite status                         on a satellite: which hub it is joined to
Internal: hook VENDOR EVENT, prepare VENDOR DIR, usage VENDOR (status line), egress, test-exec`;

const out = (v) => console.log(typeof v === 'string' ? v : JSON.stringify(v, null, 2));
const num = (v) => (v == null ? '-' : v >= 1e6 ? `${(v / 1e6).toFixed(1)}M` : v >= 1e4 ? `${Math.round(v / 1e3)}k` : String(Math.round(v * 100) / 100));
const mins = (s) => (s == null ? '-' : s >= 3600 ? `${(s / 3600).toFixed(1)}h` : `${Math.round(s / 60)}m`);
const pct = (v) => (v == null ? '-' : `${Math.round(v * 100)}%`);
/** `improve stats` as text: one line per role × model (medians), then lint hits. */
function improveStatsText(r) {
  if (!r.agents) return 'No ended agents measured yet (`hauptling improve backfill` measures earlier ones).';
  const lines = [`${r.agents} agent(s) measured, ${r.flagged} flagged (a lint hit or an outlier). Medians per role × model:`];
  for (const g of r.groups) {
    const m = g.median;
    lines.push(`  ${g.role.padEnd(9)} ${String(g.model).padEnd(22)} ${String(g.agents).padStart(4)} agents ${String(g.flagged).padStart(3)} flagged  ${mins(m.duration_s)}  in ${num(m.tokens_in)} out ${num(m.tokens_out)}  $${num(m.cost_usd)} (total $${g.cost_usd})  tools ${num(m.tool_calls)}  re-reads ${num(m.repeated_reads)}  repeats ${num(m.repeated_commands)}  tests ${num(m.test_runs)}  turns ${num(m.turns)}  ctx ${num(m.ctx_avg)}  parallel ${pct(m.parallel_share)}`);
  }
  lines.push(r.lints.length ? 'Transcript lint hits:' : 'No transcript lint hits.');
  for (const l of r.lints) lines.push(`  ${l.lint.padEnd(26)} ${String(l.hits).padStart(4)} hit(s) in ${l.agents} agent(s)`);
  return lines.join('\n');
}
const splitCount = (p) => (p.merged_at && p.before_fix != null && p.since_fix != null ? `${p.before_fix} before fix · ${p.since_fix} since fix` : null);
/** `improve list` as text. */
export function improveListText(list) {
  if (!list.length) return 'No proposals.';
  return list.map(p => `${p.id}  ${p.state.padEnd(9)} ${splitCount(p) || `${String(p.count).padStart(3)}×`}  ${p.rubric.padEnd(10)} ${p.difficulty.padEnd(6)} → ${p.target}${p.worker ? ` (${p.worker})` : p.state === 'approved' ? ' (worker lost)' : ''}  ${p.title}`).join('\n');
}
/** `improve show PROPOSAL` as text. */
export function proposalText(p) {
  return [`${p.id}: ${p.title}  [${p.state}, ${splitCount(p) || `seen ${p.count}×`}]`, `  rubric ${p.rubric}, ${p.role || '?'} on ${p.repo || '?'}; fix → ${p.target} (${p.difficulty})${p.worker ? `, worker ${p.worker}` : p.state === 'approved' ? ', worker lost' : ''}${p.merged_at ? `, merged ${p.merged_at}` : ''}`,
    `  failure: ${p.failure_mode}`, `  cause: ${p.cause}`, `  suggested: ${p.suggested}`, 'Evidence:', ...p.evidence.map(e => `  ${e.agent}: ${e.excerpt}`)].join('\n');
}
/** `improve show` as text. */
function improveShowText(r) {
  const m = r.metrics;
  const lines = [];
  if (m) {
    lines.push(`${r.agent}: ${m.role || m.kind} ${m.vendor || ''} ${m.model || ''} ${m.repo || ''}, ${m.state} ${m.ended_at}${m.flagged ? '  [flagged]' : ''}`);
    lines.push(`  duration ${mins(m.duration_s)}  tokens in ${num(m.tokens_in)} (cached ${num(m.tokens_cached)}) out ${num(m.tokens_out)}  cost $${num(m.cost_usd)}  points 5h ${num(m.points_5h)} week ${num(m.points_week)}`);
    lines.push(`  tool calls ${num(m.tool_calls)} (${toolSummary(m.tools)}), ${num(m.tool_errors)} failed`);
    lines.push(`  re-reads ${num(m.repeated_reads)}  repeated commands ${num(m.repeated_commands)}  test runs ${num(m.test_runs)}  test rounds ${num(m.test_rounds)}  gate failures ${num(m.gate_failures)}  CI failures ${num(m.ci_failures)}  review rounds ${num(m.review_rounds)}  mail in ${num(m.mail_in)} out ${num(m.mail_out)}`);
    lines.push(`  turns ${num(m.turns)}  context per turn avg ${num(m.ctx_avg)} max ${num(m.ctx_max)}  parallel turns ${pct(m.parallel_share)}  big outputs ${num(m.big_outputs)}`);
    for (const o of m.outliers || []) lines.push(`  outlier: ${o.metric} ${num(o.value)} > p90 ${num(o.p90)} of its role × model`);
  } else lines.push(`${r.agent}: not measured yet`);
  lines.push(r.hits.length ? 'Lint hits:' : 'No lint hits.');
  for (const h of r.hits) lines.push(`  ${h.lint}${h.at ? ` @ ${h.at}` : ''}: ${h.note}`);
  if (r.queue && r.queue.outcome !== 'unpicked') lines.push(`Judging: ${r.queue.reason}${r.queue.outcome ? `, ${r.queue.outcome}` : r.queue.judge ? `, with ${r.queue.judge}` : ', waiting for a batch'}.`);
  for (const x of r.decisions || []) lines.push(`  decision ${x.rubric.padEnd(10)} p(failed) ${Math.round(x.p * 100) / 100}${x.active ? `, ${x.flagged ? 'at or over' : 'under'} ${x.threshold}` : ', advisory'} (${x.model || '?'})`);
  for (const x of r.triage || []) lines.push(`  triage ${x.rubric.padEnd(10)} likely ${x.failed ? 'failed' : 'fine'}${x.reason_only ? ' (reason for the decision flag)' : ''}: ${x.note} (${x.model || '?'})`);
  for (const x of r.scores || []) lines.push(`  ${x.rubric.padEnd(10)} ${x.label == null ? 'n/a' : x.label}  ${x.reason} (${x.judge_model || x.judge})`);
  const t = r.transcript;
  lines.push(!t ? 'No transcript kept.' : t.pruned_at ? `Transcript pruned ${t.pruned_at}.` : `Transcript: ${t.files.length} file(s), ${num(t.bytes)} bytes, kept ${t.saved_at}${t.pinned ? ' (pinned)' : ''}.`);
  return lines.join('\n');
}
const [cmd, ...rest] = process.argv.slice(2);

async function main() {
  const { call } = await import('../src/client.mjs');
  const args = cmd === 'decide' ? { _: [] } : cmd === 'local' ? parseArgs(rest, { bool: ['key-stdin', 'no-key', 'json', 'unload', 'help'] }) : cliArgs(cmd, rest); // decide's flags are ordered: it parses its own
  const text = () => args._.join(' ');
  /** The agent id to use for what was typed; says so when it is the old id of a renamed agent. */
  const target = async (agent) => {
    const r = await call('agent.resolve', { agent });
    if (r.renamed) console.error(`note: ${agent} was renamed to ${r.id}`);
    return r.id;
  };
  switch (cmd) {
    case undefined: case 'help': case '--help': case '-h': return out(USAGE);

    // ----- broker -----
    case 'broker': {
      const sub = args._[0];
      if (sub === 'run') { const { runBroker } = await import('../src/server.mjs'); await runBroker(); return new Promise(() => {}); }
      if (sub === 'restart') {
        const { restartBroker } = await import('../src/broker-control.mjs');
        return out(await restartBroker());
      }
      const { ensureBroker } = await import('../src/client.mjs');
      const { readBrokerFile } = await import('../src/brokerfile.mjs');
      if (sub === 'start') { const i = await ensureBroker({ reason: 'broker start' }); return out(`broker ${i.pid} on 127.0.0.1:${i.port}`); }
      const info = readBrokerFile();
      const up = info && await fetch(`http://127.0.0.1:${info.port}/health`).then(r => r.ok, () => false);
      if (sub === 'status') return out(up ? `running: pid ${info.pid}, port ${info.port}` : 'not running');
      if (sub === 'stop') {
        if (!up) return out('not running');
        await fetch(`http://127.0.0.1:${info.port}/api/shutdown`, { method: 'POST', headers: { authorization: `Bearer ${info.adminToken}` } });
        return out('stopped');
      }
      throw new Error('broker start|stop|restart|status|run');
    }

    // ----- delegator -----
    // ----- several hosts (PRD "Several hosts") -----
    case 'hub': {
      if (args._[0] !== 'token') throw new Error('hub token');
      const r = await call('hub.token');
      return out(`${r.token}\nOne use, expires ${r.expiresAt}. On the other host run:\n  hauptling satellite join <hub-url> ${r.token}\n<hub-url>: this broker's tailnet address, e.g. its \`tailscale serve\` https://<name>.<tailnet>.ts.net`);
    }
    case 'satellite': {
      if (args.help) return out('satellite join HUB KEY [--name NAME] | list | status | revoke HOST | pause HOST | resume HOST | role HOST ROLE');
      const sub = args._[0];
      if (sub === 'join') {
        const { joinHub } = await import('../src/satellite.mjs');
        const r = await joinHub(args._[1], args._[2], args.name ? { name: args.name } : {});
        return out(`Joined ${r.hub} as ${r.host}; key saved in ~/.hauptling/satellite.json. Run \`hauptling broker restart\` to connect.`);
      }
      if (sub === 'status') {
        const { readSatellite } = await import('../src/satellite.mjs');
        const s = readSatellite();
        return out(s ? `satellite ${s.host} of ${s.hub} (joined ${s.joinedAt}); the link's state is in ~/.hauptling/broker.log` : 'Not a satellite (this host is a hub).');
      }
      if (sub === 'revoke') { const r = await call('satellite.revoke', { host: args._[1] }); return out(`${r.host}: key revoked; it can join again with a new \`hauptling hub token\`.`); }
      if (sub === 'pause') {
        const r = await call('satellite.pause', { host: args._[1] });
        return out(r.changed ? `${r.host}: paused (no new placements; running work finishes).` : `${r.host}: already paused.`);
      }
      if (sub === 'resume') {
        const r = await call('satellite.resume', { host: args._[1] });
        return out(r.changed ? `${r.host}: resumed (accepting new placements).` : `${r.host}: already accepting placements.`);
      }
      if (sub === 'role') {
        const r = await call('satellite.role', { host: args._[1], role: args._[2] });
        const pin = r.pin ? `pinned ${r.pin}` : 'auto';
        return out(r.role === 'off' && !r.pin ? `${r.host}: paused (role off).` : `${r.host}: role ${r.role} (${pin}).`);
      }
      if (sub === 'list' || !sub) {
        const hosts = await call('satellite.list');
        if (!hosts.length) return out('No satellites. `hauptling hub token` starts a join.');
        return out(hosts.map(h => {
          const c = h.capabilities || {};
          const vendors = Object.entries(c.vendors || {}).map(([v, s]) => `${v} ${c.free?.[v] ?? '?'}/${s.length} free`).join(', ') || 'no sign-ins';
          const state = h.revoked ? 'revoked'
            : !h.online ? `offline${h.paused ? ', paused' : ''}${h.offlineSince ? ` since ${h.offlineSince}` : ''}`
            : h.paused ? 'paused' : 'online';
          return `${h.name.padEnd(16)} ${state.padEnd(10)} ${vendors}${c.gpu ? ', GPU' : ''};${h.version?.short ? ` ${h.version.short}` : ' commit unknown'}${h.version?.status ? ` (${h.version.status})` : ''}; role ${h.revoked ? '-' : h.role}; ${h.agents} agents; last seen ${h.lastSeen || 'never'}`;
        }).join('\n'));
      }
      throw new Error('satellite join|list|pause|resume|role|revoke|status');
    }
    case 'delegator': {
      if (args._[0] === 'end') { const r = await call('delegator.end', { delegator: args.delegator }); return out(`Delegator ${r.delegator} ended.`); }
      if (args._[0] === 'set') {
        const onoff = (k) => { if (args[k] == null) return undefined; if (!['on', 'off'].includes(args[k])) throw new Error(`--${k} takes on or off`); return args[k] === 'on'; };
        // --review is also spawn's flag (no value), so its on|off arrives as the next word.
        if (args.review === true) { if (!['on', 'off'].includes(args._[1])) throw new Error('--review takes on or off'); args.review = args._[1]; }
        const r = await call('delegator.set', { delegator: args.delegator, max: args.max, gate: onoff('gate'), automerge: onoff('automerge'), nudge: onoff('nudge'), review: onoff('review'), reviewOrder: args.reviewOrder, fixRounds: args.fixRounds == null ? undefined : Number(args.fixRounds), rules: onoff('rules'), host: args.host });
        return out(`Delegator ${r.delegator}: gate ${r.gate ? 'on' : 'off'}, automerge ${r.automerge ? 'on' : 'off'}, review ${r.review ? `on (${r.reviewOrder}, ${r.fixRounds} fix rounds)` : 'off'}, rules ${r.rules ? 'on' : 'off'}, nudge ${r.nudge ? 'on' : 'off'}, host ${r.host || 'auto'}.`);
      }
      if (args._[0] === 'stats') {
        const r = await call('delegator.stats', { delegator: args.delegator });
        const sum = (k) => r.kinds.reduce((n, x) => n + x[k], 0);
        const line = (kind, events, bytes, wakes) => `${String(kind).padEnd(16)} ${String(events).padStart(6)} ${String(bytes).padStart(8)} ${String(wakes).padStart(8)}`;
        return out([`Delegator ${r.delegator}: what \`wait\` delivered`, line('kind', 'events', 'bytes', 'wake-ups'),
          ...r.kinds.map(k => line(k.kind, k.events, k.bytes, k.wakes)), line('(empty timeout)', '', '', r.timeouts),
          line('total', sum('events'), sum('bytes'), sum('wakes') + r.timeouts), `${r.held} not delivered yet.`].join('\n'));
      }
      if (args._[0] === 'run') return delegatorRun(call, args);
      if (args._[0] === 'attach') {
        if (!args._[1]) throw new Error('delegator attach ID|SESSION');
        const s = await call('delegator.session', { target: args._[1] });
        return attachSession(s.sid);
      }
      if (args._[0] !== 'start') { const list = await call('delegator.list'); return out(list.map(d => `${d.id} ${d.active ? 'active' : 'ended'} ${d.cli || ''} ${d.repo || ''} max ${d.effective_max_agents}${d.auto_max_agents ? ' (3 per host)' : ''}${d.host ? ` host ${d.host}` : ''}`).join('\n') || 'none'); }
      const r = await call('delegator.start', { repo: args.repo && normalizeRepo(args.repo), cli: args.cli, max: args.max ?? 'auto', gate: !args.noGate, automerge: !args.noAutomerge, review: Boolean(args.review), reviewOrder: args.reviewOrder, fixRounds: args.fixRounds == null ? undefined : Number(args.fixRounds), rules: !args.noRules, host: args.host, tmux: process.env.HAUPTLING_DELEGATOR_SESSION });
      return out(`Delegator ${r.id} started${r.host ? ` on ${r.host}` : ''}. Pass --delegator ${r.id} on every spawn, wait, status, handoff and resume.`);
    }
    case 'resume': {
      if (args.help) return out('resume [--repo R] [--cli claude|codex|agy] [--delegator ID]');
      const names = args.repo ? repoNames(args.repo) : null;
      const r = await call('resume', { delegator: args.delegator, cli: args.cli, repo: names, tmux: process.env.HAUPTLING_DELEGATOR_SESSION });
      const d = r.delegator;
      // Suggest the GitHub owner/name when there is one, so workers get PRs.
      if (!d) return out(`No active delegator for ${r.repo}. Start one: hauptling delegator start --repo ${names.at(-1)} --cli <claude|codex|agy>`);
      out(`Delegator ${d.id} (${d.repo || 'no default repo'}, max ${d.effective_max_agents} agents${d.auto_max_agents ? ', 3 per host' : ''}), ${r.pendingEvents} unread events.`);
      if (r.state) out(`State (from Hauptling, now):\n${r.state}`);
      out(d.handoff ? `Handoff note (${d.handoff_at}):\n${d.handoff}` : 'No handoff note.');
      return out(board(r.agents));
    }
    case 'handoff': {
      const t = args.file ? readFileSync(args.file, 'utf8') : text();
      const warn = handoffWarning(t);
      if (warn) throw new Error(warn);
      const r = await call('handoff', { delegator: args.delegator, text: t });
      return out(`Handoff stored for ${r.delegator}. \`hauptling resume\` shows it after this state, which Hauptling keeps itself (your note needs only decisions and next steps):\n${r.state}\nStart the next CLI and run \`hauptling resume\`.`);
    }
    case 'spawn': {
      if (args.help) return out('spawn --brief FILE [--check \'<argv json>\' …] [--vendor V] [--model M | --mode cheapest|rule] [--difficulty easy|normal|hard|1|2|3] [--force-vendor] [--allow-tier] [--effort N] [--gpu] [--test-writer] [--test-writer-vendor V] [--test-writer-model M] [--review] [--review-vendor V] [--review-model M] [--repo R] [--base B] [--title T] [--host H] [--delegator ID] [--print] [--no-gate] [--no-automerge]');
      if (!args.brief) throw new Error('--brief FILE is required');
      const parsedBrief = parseSpawnBrief(readFileSync(args.brief, 'utf8'));
      const briefOptions = spawnBriefOptions(parsedBrief, args);
      const briefText = briefOptions.brief;
      const briefNote = briefWarning(briefText);
      const r = await call('spawn', {
        delegator: args.delegator, vendor: args.vendor, model: args.model, mode: briefOptions.mode, difficulty: briefOptions.difficulty,
        repo: args.repo && normalizeRepo(args.repo), base: args.base, title: briefOptions.title, allowTier: args.allowTier, effort: args.effort,
        forceVendor: Boolean(args.forceVendor),
        testWriter: args.testWriter || args.testWriterModel ? { vendor: args.testWriterVendor, model: args.testWriterModel } : false,
        brief: briefText, paths: briefOptions.paths, host: args.host, gpu: Boolean(args.gpu),
        review: Boolean(args.review), reviewVendor: args.reviewVendor, reviewModel: args.reviewModel, checks: briefOptions.checks,
      });
      out(`${r.id} (${r.vendor} ${r.model}${r.effort ? `, effort ${r.effort}` : ''}${bill(r)}) ${r.state}${r.host && r.host !== 'hub' ? ` on ${r.host}` : ''}${r.scores ? ` [${r.scores}]` : ''}${r.difficultyBy ? ` — difficulty ${r.difficulty} (decision model)` : ''}`);
      if (r.testWriter) out(`${r.testWriter.id} (${r.testWriter.vendor} ${r.testWriter.model}${bill(r.testWriter)}) ${r.testWriter.state}${r.testWriter.scores ? ` [${r.testWriter.scores}]` : ''} — writes spec tests first`);
      for (const note of new Set([briefNote, r.moved, r.testWriter?.moved, r.warning, r.testWriter?.warning, r.waiting, r.testWriter?.waiting].filter(Boolean))) out(note);
      return;
    }
    case 'backlog': {
      const sub = args._[0];
      if (args.help) return out('backlog add --delegator ID --brief FILE [spawn options] | backlog list [--json] | backlog rm ID');
      if (sub === 'add') {
        if (!args.delegator || !args.brief) throw new Error('backlog add requires --delegator ID and --brief FILE');
        const briefText = readFileSync(args.brief, 'utf8');
        const difficulty = args.difficulty == null ? null : ({ 1: 'easy', 2: 'normal', 3: 'hard' }[String(args.difficulty)] ?? args.difficulty);
        const options = {
          vendor: args.vendor, model: args.model, mode: args.mode, difficulty, repo: args.repo && normalizeRepo(args.repo),
          base: args.base, title: args.title, effort: args.effort, host: args.host, gpu: Boolean(args.gpu),
          allowTier: Boolean(args.allowTier), forceVendor: Boolean(args.forceVendor), review: Boolean(args.review),
          reviewVendor: args.reviewVendor, reviewModel: args.reviewModel,
          testWriter: args.testWriter || args.testWriterModel ? { vendor: args.testWriterVendor, model: args.testWriterModel } : false,
        };
        const r = await call('backlog.add', { delegator: args.delegator, brief: briefText, options });
        return out(`Backlog item ${r.id} added.`);
      }
      if (sub === 'list') {
        const rows = await call('backlog.list');
        return out(args.json ? JSON.stringify(rows, null, 2) : rows.length
          ? rows.map(r => `${r.id}  ${r.delegator}  ${r.options.vendor || 'auto'}  ${r.brief.split(/\r?\n/, 1)[0]}`).join('\n')
          : 'Backlog is empty.');
      }
      if (sub === 'rm') {
        if (!args._[1]) throw new Error('backlog rm requires an item ID');
        const r = await call('backlog.rm', { id: args._[1] });
        return out(`Backlog item ${r.id} removed.`);
      }
      throw new Error('backlog add|list|rm');
    }
    case 'wait': {
      if (args.help) return out('wait [--delegator ID] [--timeout S] [--until-event] [--json]');
      // --until-event: for delegators whose CLI runs it in the background and wakes on exit (Claude Code); no empty turns.
      let r;
      do r = await call('wait', { delegator: args.delegator, timeout: Math.min(Number(args.timeout || 270), 280), untilEvent: Boolean(args.untilEvent) });
      while (args.untilEvent && !r.events.length);
      // --json: one JSON object per line ({kind, agent, text, at, data}), for scripts that read the typed fields.
      if (args.json) return out(r.events.map(e => JSON.stringify(e)).join('\n'));
      return out(r.events.length ? r.events.map(e => `[${e.kind}] ${e.text}`).join('\n') : 'No events yet (timed out). Run `hauptling wait` again.');
    }
    case 'allow': {
      if (args.help) return out('allow AGENT');
      const r = await call('allow', { agent: await target(args._[0]) });
      return out(`${r.allowed}: allowed at ${String(r.sha).slice(0, 8)}; its merge goes on.`);
    }
    case 'improve': {
      if (args.help) return out('improve stats [--json] [--since D|span] [--role R] [--model M] [--judge M] [--days N] | improve show AGENT|PROPOSAL | improve list [--state S] [--json] | improve approve PROPOSAL [--vendor V] [--model M] [--effort E] | improve reject PROPOSAL | improve set [--sample N] [--cap N] [--repo R] | improve submit SCORES.json | improve backfill | improve candidates [--since D|span] [--question Q]');
      const sub = args._[0] || 'stats';
      if (sub === 'backfill') { const r = await call('improve.backfill', {}); return out(`${r.agents} ended agent(s): ${r.kept} transcript(s) kept, ${r.measured} measured, turn measures filled for ${r.filled}.`); }
      if (sub === 'show') {
        if (!args._[1]) throw new Error('improve show AGENT|PROPOSAL');
        if (/^ip_/.test(args._[1])) { const p = await call('improve.proposal', { proposal: args._[1] }); return out(args.json ? p : proposalText(p)); }
        const r = await call('improve.show', { agent: args._[1] });
        return out(args.json ? r : improveShowText(r));
      }
      if (sub === 'candidates') {
        const r = await call('improve.candidates', { since: args.since ? parseSince(args.since).toISOString() : undefined, question: args.question });
        return out(args.json ? r : candidatesText(r));
      }
      if (sub === 'list') { const r = await call('improve.list', { state: args.state }); return out(args.json ? r : improveListText(r)); }
      if (sub === 'approve') {
        if (!args._[1]) throw new Error('improve approve PROPOSAL');
        const r = await call('improve.approve', { proposal: args._[1], vendor: args.vendor, model: args.model, effort: args.effort });
        return out(`${r.proposal} approved: ${r.worker} (${r.vendor} ${r.model}) ${r.state}.`);
      }
      if (sub === 'reject') {
        if (!args._[1]) throw new Error('improve reject PROPOSAL');
        const r = await call('improve.reject', { proposal: args._[1] });
        return out(`${r.proposal} rejected.`);
      }
      if (sub === 'set') {
        const r = args.sample == null && args.cap == null && args.repo == null ? await call('improve.settings', {}) : await call('improve.set', { sample: args.sample, cap: args.cap, repo: args.repo });
        return out(args.json ? r : `Judging ${r.sample}% of unflagged agents (every flagged one), ≤ ${r.cap} points per judge vendor a day; Score workers run on ${r.repo}.`);
      }
      if (sub === 'submit') {
        if (!args._[1]) throw new Error('improve submit SCORES.json');
        let scores;
        try { scores = JSON.parse(readFileSync(args._[1], 'utf8')); } catch (e) { throw new Error(`${args._[1]}: not readable JSON (${e.message})`); }
        const r = await call('improve.submit', { scores });
        return out(`${r.recorded} score(s) recorded${r.proposals.length ? `; ${r.proposals.map(p => p.text).join('; ')}` : ''}. ${r.note}`);
      }
      if (sub !== 'stats') throw new Error('improve stats|show|list|approve|reject|set|submit|backfill|candidates (`hauptling help`)');
      const sinceAt = args.since ? parseSince(args.since) : null;
      const r = await call('improve.stats', { repo: args.repo && normalizeRepo(args.repo), role: args.role, since: sinceAt ? sinceAt.toISOString() : undefined });
      const t = await call('improve.trends', { repo: args.repo && normalizeRepo(args.repo), role: args.role, model: args.model, judge: args.judge, days: sinceAt ? Math.max(1, Math.ceil((Date.now() - sinceAt.getTime()) / 86400e3)) : args.days });
      return out(args.json ? { ...r, trends: t } : [improveStatsText(r), qualityText(r.triage), trendsText(t)].filter(Boolean).join('\n'));
    }
    case 'flaky': {
      if (args.help) return out('flaky list [--repo R] | flaky clear [--repo R] [--test T]');
      const sub = args._[0] || 'list';
      if (sub === 'clear') { const r = await call('flaky.clear', { repo: args.repo, test: args.test }); return out(`Cleared ${r.cleared} test record(s).`); }
      if (sub !== 'list') throw new Error('flaky list [--repo R] | flaky clear [--repo R] [--test T]');
      const rows = await call('flaky.list', { repo: args.repo });
      return out(rows.length ? rows.map(r => `${r.known ? 'known flaky' : '           '}  ${String(r.recent).padStart(2)} flaky in 14 d (${r.hits} total)  ${r.base_recent ?? 0} on base in 14 d (${r.base_hits ?? 0} total)  ${r.repo}  ${r.test}  last ${r.last}`).join('\n') : 'No flaky or base failures recorded.');
    }
    case 'status': {
      if (args.help) return out('status [--all] [AGENT] [--delegator ID]');
      const one = args._[0] && await target(args._[0]);
      const agents = (await call('agents', { delegator: args.delegator, all: args.all || Boolean(one) })).filter(a => !one || a.id === one);
      const satellites = await call('satellite.list').catch(() => []);
      return out(board(agents, { hosts: satellites.length > 0 }));
    }
    case 'models': {
      if (args._[0] === 'prefer') {
        const vendor = args.vendor;
        const value = await call('models.prefer', { value: args._[1], vendor, clear: args.clear });
        return out(vendor ? `${vendor} prefer: ${value ?? 'global'}` : `prefer: ${value}`);
      }
      const { loadModels, table, localPreferNote } = await import('../src/models.mjs');
      const cfg = loadModels();
      out(table(cfg));
      // Local models (PRD "Local models"): what the broker discovered; without a running broker, the configured endpoints.
      // `prefer local` with no usable endpoint says so: tier ≤ 1 tasks go paid at once (PRD 2026-12-04).
      const { localConfig, listText } = await import('../src/local.mjs');
      // Asked even with no endpoint, so a switched-off worker job is reported the same as by `local list`.
      const r = await call('local.list', {}, { autoStart: false }).catch(() => null);
      const note = localPreferNote(cfg, { workerOn: !r?.off?.includes('worker'), workerModels: r?.worker_usable !== false });
      // Same output as `local list` when there are no endpoints: the note, then the broker's list.
      if (!localConfig(cfg).endpoints.length) { if (note) out(r ? `${note}\n${listText(r)}` : note); return; }
      const body = r ? listText(r) : localConfig(cfg).endpoints.map(e => `${e.name}  ${e.url}  (broker not running: models unknown)`).join('\n');
      // With no usable local, the routing sentence would be wrong: the note says tier ≤ 1 tasks go paid instead.
      if (note) return out(`${note}\nlocal endpoints:\n${body}`);
      return out(`local (pi workers: Qwen tier 1, others tier 0, $0, no usage windows; tier ≤ 1 tasks go here first while an endpoint has free worker slots):\n${body}`);
    }
    case 'local': {
      if (args.help) return out('local stats | local add NAME URL [--type llama.cpp|ollama] [--workers N] [--key-stdin] [--no-key] [--json]');
      const [sub, a, b] = args._;
      if (sub === 'stats') {
        const { localStatsText } = await import('../src/local-stats.mjs');
        return out(localStatsText(await call('local.stats', { since: args.since })));
      }
      const L = await import('../src/local.mjs');
      const readStdinKey = async (label) => {
        const { parseKeyLine } = await import('../src/secrets.mjs');
        const raw = process.stdin.isTTY
          ? await hiddenPrompt(`API key for ${label}: `)
          : await (async () => { let s = ''; for await (const c of process.stdin) s += c; return s; })();
        return parseKeyLine(raw);
      };
      if (sub === 'add') {
        const { addLocalEndpoint } = await import('../src/models.mjs');
        const { setSecret } = await import('../src/secrets.mjs');
        const ep = L.checkEndpoint(a, b);
        const type = L.checkEndpointType(args.type ?? 'llama.cpp');
        if (args.workers !== undefined) L.checkWorkers(args.workers);
        const key = args.keyStdin ? await readStdinKey(ep.name) : null;
        let workers = 1;
        if (args.workers !== undefined) {
          const knownCtx = await L.probeEndpointContext(ep.url, { type, key });
          workers = L.checkWorkers(args.workers, knownCtx);
        }
        const r = addLocalEndpoint(ep.name, ep.url, { type, workers });
        if (key != null) setSecret(ep.name, key);
        out(`${r.existed ? 'Updated' : 'Added'} ${ep.name} → ${ep.url} (type ${type}, workers ${workers}${key != null ? ', key set' : ''}; ~/.hauptling/models.json).`);
        const l = await call('local.refresh', { endpoint: ep.name }, { autoStart: false }).catch(() => null);
        return out(l ? L.listText(l) : 'The broker is not running: it checks the endpoint when it starts.');
      }
      if (sub === 'rm') {
        const { removeLocalEndpoint } = await import('../src/models.mjs');
        const { deleteSecret } = await import('../src/secrets.mjs');
        if (!a) throw new Error('local rm NAME');
        const r = removeLocalEndpoint(a);
        if (!r.existed) throw new Error(`No local endpoint "${a}"`);
        const hadKey = deleteSecret(a);
        await call('local.refresh', {}, { autoStart: false }).catch(() => null);
        return out(`Removed ${a}${hadKey ? ' (and its key)' : ''}.`);
      }
      if (sub === 'list' || !sub) {
        // `prefer local` with no usable endpoint says so: tier ≤ 1 tasks go paid at once (PRD 2026-12-04).
        const { loadModels, localPreferNote } = await import('../src/models.mjs');
        const r = await call('local.list');
        const note = localPreferNote(loadModels(), { workerOn: !r.off?.includes('worker'), workerModels: r.worker_usable !== false });
        const text = L.listText(r);
        return out(note ? `${note}\n${text}` : text);
      }
      if (sub === 'test') return out(L.testText(await call('local.test', { endpoint: a })));
      if (sub === 'restart') {
        if (!a) throw new Error('local restart ENDPOINT');
        const r = await call('local.restart', { endpoint: a });
        return out(`Safe to restart ${a}; parked ${r.parked} local worker(s). It will resume them when the model is ready.`);
      }
      if (sub === 'pause' || sub === 'unpause') {
        if (sub === 'unpause' && args.unload) throw new Error('local unpause does not accept --unload');
        const r = await call('local.pause', { endpoint: a, paused: sub === 'pause', unload: args.unload });
        const ep = Array.isArray(r.endpoint) ? r.endpoint : [r.endpoint];
        if (!ep.length) return out('No local endpoints.');
        const parts = [`${sub === 'pause' ? 'Paused' : 'Unpaused'}: ${ep.join(', ')}`];
        if (sub === 'pause') {
          parts.push('every job takes its fallback');
          if (args.unload && r.unloaded != null) {
            if (r.failed) parts.push(`${r.unloaded} unloaded, ${r.failed} failed`);
            else if (r.unloaded) parts.push(`${r.unloaded} unloaded`);
          }
        }
        return out(parts.join('; '));
      }
      if (sub === 'set') {
        const hasEpFlags = args.url !== undefined || args.type !== undefined || args.workers !== undefined || args.keyStdin || args.noKey;
        if (!hasEpFlags && L.JOBS.includes(a) && ['on', 'off'].includes(b)) {
          const r = await call('local.set', { job: a, on: b === 'on' });
          return out(`${r.job}: ${r.on ? 'on (asks a local model)' : 'off (takes its fallback)'}${r.resumed ? '; it escalates to the judge again' : ''}`);
        }
        if (!a || !hasEpFlags) throw new Error(`local set NAME [--url U] [--type T] [--workers N] [--key-stdin | --no-key] | local set JOB on|off (jobs: ${L.JOBS.join(', ')})`);
        if (args.keyStdin && args.noKey) throw new Error('Pass --key-stdin or --no-key, not both');
        const { loadModels, updateLocalEndpoint } = await import('../src/models.mjs');
        const { deleteSecret, getSecret, setSecret } = await import('../src/secrets.mjs');
        const cur = L.localConfig(loadModels()).endpoints.find(e => e.name === a);
        if (!cur) throw new Error(`No local endpoint "${a}"`);
        const nextUrl = args.url !== undefined ? L.checkEndpoint(a, args.url).url : cur.url;
        const nextType = args.type !== undefined ? L.checkEndpointType(args.type) : cur.type;
        if (args.workers !== undefined) L.checkWorkers(args.workers);
        const key = args.keyStdin ? await readStdinKey(a) : null;
        let nextWorkers;
        if (args.workers !== undefined) {
          const listed = await call('local.list', {}, { autoStart: false }).catch(() => null);
          const brokerEp = listed?.endpoints?.find(e => e.name === a) || null;
          let knownCtx = L.knownEndpointContext(cur, brokerEp);
          if (knownCtx == null) {
            const probeKey = args.noKey ? null : (key ?? getSecret(a));
            knownCtx = await L.probeEndpointContext(nextUrl, { type: nextType, key: probeKey });
          }
          nextWorkers = L.checkWorkers(args.workers, knownCtx);
        }
        const patch = {};
        if (args.url !== undefined) patch.url = nextUrl;
        if (args.type !== undefined) patch.type = nextType;
        if (nextWorkers !== undefined) patch.workers = nextWorkers;
        if (Object.keys(patch).length) updateLocalEndpoint(a, patch);
        if (key != null) setSecret(a, key);
        if (args.noKey) deleteSecret(a);
        const changes = [
          args.url !== undefined ? `url ${nextUrl}` : null,
          args.type !== undefined ? `type ${nextType}` : null,
          nextWorkers !== undefined ? `workers ${nextWorkers}` : null,
          key != null ? 'key set' : null,
          args.noKey ? 'key removed' : null,
        ].filter(Boolean);
        out(`Updated ${a}: ${changes.join(', ')}.`);
        const l = await call('local.refresh', { endpoint: a }, { autoStart: false }).catch(() => null);
        return out(l ? L.listText(l) : 'The broker is not running: it checks the endpoint when it starts.');
      }
      if (sub === 'model') {
        const hasModelFlags = args.jobs !== undefined || args.tier !== undefined || args.load !== undefined || args.ctx !== undefined;
        if (!a || !b || !hasModelFlags) throw new Error('local model NAME MODEL [--jobs a,b] [--tier N] [--load on|off] [--ctx N]');
        const { setLocalModel } = await import('../src/models.mjs');
        const patch = {};
        if (args.jobs !== undefined) patch.jobs = L.parseModelJobs(args.jobs);
        if (args.tier !== undefined) patch.tier = L.parseModelTier(args.tier);
        if (args.load !== undefined) patch.load = onOff(args.load, 'load');
        if (args.ctx !== undefined) patch.ctx = L.parseModelCtx(args.ctx);
        const r = setLocalModel(a, b, patch);
        const changes = [
          patch.jobs !== undefined ? `jobs ${patch.jobs.join(',') || 'none'}` : null,
          patch.tier !== undefined ? `tier ${patch.tier}` : null,
          patch.load !== undefined ? `load ${patch.load ? 'on' : 'off'}` : null,
          patch.ctx !== undefined ? `ctx ${Math.round(patch.ctx / 1024)}k` : null,
        ].filter(Boolean);
        out(`Updated ${r.name} / ${r.model}: ${changes.join(', ')} (~/.hauptling/models.json).`);
        const l = await call('local.refresh', { endpoint: a }, { autoStart: false }).catch(() => null);
        return out(l ? L.listText(l) : 'The broker is not running: it checks the endpoint when it starts.');
      }
      if (sub === 'decisions') {
        const { summaryText, outcomesText } = await import('../src/decisions.mjs');
        return out(`${summaryText(await call('local.decisions'))}\n${outcomesText(await call('local.decisionOutcomes'))}`);
      }
      if (sub === 'calibrate') {
        const { calibrateText } = await import('../src/decisions.mjs');
        return out(calibrateText(await call('local.calibrate', { question: [].concat(args.question ?? [])[0], target: args.target })));
      }
      if (sub === 'label') {
        if (!a || b === undefined) throw new Error('local label ID TRUTH (noul: yes|no; choice: the option; score: the level or its index)');
        const r = await call('local.label', { id: Number(a), truth: b });
        return out(`${r.question} v${r.version} #${r.id}: answered ${r.answer}, labelled ${r.truth}.`);
      }
      throw new Error('local add NAME URL [--type T] [--workers N] [--key-stdin] | local set NAME [--url U] [--type T] [--workers N] [--key-stdin | --no-key] | local model NAME MODEL [--jobs a,b] [--tier N] [--load on|off] [--ctx N] | local rm NAME | local list | local stats [--since D|span] | local test [ENDPOINT] | local pause|unpause [ENDPOINT] | local restart ENDPOINT | local set JOB on|off | local decisions | local calibrate [--question Q] [--target P] | local label ID TRUTH');
    }
    case 'vendor': {
      if (args.help) return out('vendor enable|disable <claude|codex|agy|local>');
      const [what, vendor] = args._;
      if (!['enable', 'disable'].includes(what) || !vendor) throw new Error('vendor enable|disable <claude|codex|agy|local>');
      await call('vendor.enable', { vendor, enabled: what === 'enable' });
      return out(what === 'enable' ? `${vendor} enabled: new workers may use it` : `${vendor} disabled: new workers skip it. Back on: hauptling vendor enable ${vendor}`);
    }
    case 'attach': {
      if (args.help) return out('attach AGENT');
      const agent = await target(args._[0]);
      const r = await call('attach', { agent });
      if (r.remote) {
        // An agent on a satellite: the hub relays its screen and keys over the link (PRD "Part 3").
        out(`Attaching to ${agent} on ${r.remote} through the hub (detach: Ctrl-])…${r.online ? '' : ` ${r.remote} is offline right now.`}`);
        const { attachRemote } = await import('../src/terminal.mjs');
        return out(`Detached: ${await attachRemote({ call, agent: agent, host: r.remote })}`);
      }
      const { argv } = r;
      out(`Attaching to ${agent} (detach: Ctrl-b d)…`);
      const { spawnSync } = await import('node:child_process');
      spawnSync(argv[0], argv.slice(1), { stdio: 'inherit' });
      return;
    }
    case 'reply': {
      if (args.help) return out('reply AGENT <text>');
      const [agent, ...t] = args._;
      return out(await call('reply', { agent: await target(agent), text: t.join(' ') }));
    }
    case 'pause': case 'unpause': case 'restart': case 'kill': case 'merge': {
      if (args.help) return out(`${cmd} AGENT`);
      return out(await call(cmd, { agent: await target(args._[0]) }));
    }
    case 'start-now': {
      if (args.help) return out('start-now AGENT');
      const r = await call('start.now', { agent: await target(args._[0]) });
      return out(args.json ? r : `${r.id}: ${r.started ? `starting on ${r.vendor} ${r.model}` : `queued to start now on ${r.vendor} ${r.model}`}`);
    }
    case 'wait-reset': {
      if (args.help) return out('wait-reset AGENT');
      const r = await call('wait.reset', { agent: await target(args._[0]) });
      const { formatResetWait } = await import('../src/balance.mjs');
      return out(args.json ? r : `${r.id}: ${formatResetWait(r.wait)}`);
    }
    case 'unstick': {
      if (args.help) return out('unstick AGENT');
      const r = await call('unstick', { agent: await target(args._[0]) });
      return out([`${r.agent}: ${r.state}`, ...r.found.map(f => `  found: ${f}`), ...r.did.map(d => `  ${d}`)].join('\n'));
    }

    case 'queue': {
      if (args.help) return out('queue [--delegator ID] | queue move AGENT [--before OTHER] [--after OTHER] [--top] [--bottom]');
      let r;
      if (args._[0] === 'move') {
        const other = async (x) => (x ? target(x) : undefined);
        r = await call('queue.move', { agent: await target(args._[1]), before: await other(args.before), after: await other(args.after), top: args.top, bottom: args.bottom });
      } else if (args._.length) throw new Error('queue [--delegator ID] | queue move AGENT --before OTHER|--after OTHER|--top|--bottom');
      else r = await call('queue.list', { delegator: args.delegator });
      return out(r.queue.map(q => `#${q.position} ${q.id}${q.paused ? ' (paused)' : ''}${q.unparking ? ' (unparking)' : ''}  ${q.title}`).join('\n') || `Nothing queued for ${r.delegator}.`);
    }

    // ----- worker -----
    case 'decide': {
      // PRD "Decision models": through the broker (worker token), which picks the endpoint and model and logs the answer.
      const D = await import('../src/decisions.mjs');
      const o = D.parseDecideArgs(rest);
      if (o.help) return out(D.DECIDE_HELP);
      const base = { questions: D.decideQuestions(o), model: o.model, ...(o.timeout ? { timeoutMs: Number(o.timeout) * 1000 } : {}) };
      let items;
      if (o.each) {
        items = readFileSync(o.each, 'utf8').split('\n').map((l, i) => [l, i + 1]).filter(([l]) => l.trim()).map(([l, n]) => {
          let j;
          try { j = JSON.parse(l); } catch { throw new Error(`${o.each}:${n}: not JSON`); }
          if (typeof j === 'string') return { state: j, subject: o.subject };
          if (j && (typeof j.state === 'string' || Array.isArray(j.state))) return { state: j.state, subject: j.subject ?? o.subject };
          throw new Error(`${o.each}:${n}: a JSON string or {"state", "subject"}`);
        });
        if (!items.length) throw new Error(`${o.each}: no states`);
      } else {
        let state = o.state ?? (o.file ? readFileSync(o.file, 'utf8') : o.text || null);
        if (state == null) {
          if (process.stdin.isTTY) throw new Error(`decide: no state (text, --state, --file or stdin)\n${D.DECIDE_HELP}`);
          state = '';
          for await (const c of process.stdin) state += c;
        }
        items = [{ state, subject: o.subject }];
      }
      let look = false;
      for (let i = 0; i < items.length; i += D.ASK_ITEMS_MAX) {
        const chunk = items.slice(i, i + D.ASK_ITEMS_MAX);
        let r;
        try { r = await call('decision.ask', { ...base, items: chunk }); } catch (e) {
          if (!/Broker unreachable|No broker is running|restarting|has not answered/.test(e.message)) throw e;
          console.error(`needs a look: no decision model (${e.message})`);
          process.exitCode = 3;
          return;
        }
        r.results.forEach((answers, k) => {
          out(JSON.stringify(answers));
          for (const l of D.lookLines(answers, items.length > 1 ? `line ${i + k + 1}: ` : '')) console.error(l);
          if (Object.values(answers).some(a => a.fallback)) look = true;
        });
      }
      if (look) process.exitCode = 3;
      return;
    }
    case 'usage': {
      if (args.messages) {
        const s = await call('usage.messages');
        const { formatMessageSizes } = await import('../src/message-sizes.mjs');
        return out(args.json ? s : formatMessageSizes(s));
      }
      if (!args._[0]) {
        const s = await call('usage.summary');
        const { formatUsageSummary } = await import('../src/balance.mjs');
        return out(args.json ? s : formatUsageSummary(s));
      }
      if (args._[0] === 'refresh') {
        const { vendors } = await call('usage.refresh');
        const { noReset, windowLabel } = await import('../src/usage.mjs');
        const { formatPace, scoreWindow } = await import('../src/balance.mjs');
        return out(vendors.map(v => `${v.vendor.padEnd(7)}${v.plan ? `[${v.plan}] ` : ''}${v.status === 'ok' ? `${v.limits.map(l => { const sw = scoreWindow(l, { reserve: v.reserve ?? 20 }); return `${windowLabel(l.window, v.vendor)} ${Math.round(l.used_pct)}% (${sw.inReserve ? 'in reserve' : `pace ${formatPace(sw.pace)}`}${l.resets_at ? `, resets ${new Date(l.resets_at).toLocaleString()}` : `, ${noReset(l.used_pct)}`})`; }).join(' · ')}  [${v.slot}]` : `${v.status}: ${v.note}`}`).join('\n'));
      }
      // A worker's status line command: forward the vendor's JSON, print a short line. Never blocks the TUI for long.
      let raw = '';
      for await (const c of process.stdin) raw += c;
      try {
        const { scrub } = await import('../src/usage.mjs');
        // --host: the delegator's own CLI (installed by setup); the user's previous status line, if any, is what shows.
        // The host's status line only reads along: it starts no broker, and waits no longer than it prints.
        const opts = args.host ? { autoStart: false, graceMs: 2000 } : {};
        const payload = JSON.parse(raw || '{}');
        await Promise.race([call(args.host ? 'usage.host' : 'usage.report', { vendor: args._[0], payload: scrub(payload), ...(args.host && process.env.HAUPTLING_DELEGATOR_SESSION ? { session: process.env.HAUPTLING_DELEGATOR_SESSION } : {}) }, opts), new Promise((_, no) => setTimeout(() => no(new Error('timeout')), 3000))]).catch(() => null);
        if (args.host) { const { chained } = await import('../src/hoststatus.mjs'); const c = chained(args._[0], raw); if (c != null) return out(c); }
        // The line itself comes from the vendor's JSON, so it shows with the broker down too.
        const { statusLine, lineLabel, sessionTokens } = await import('../src/statusline.mjs');
        const { home } = await import('../src/util.mjs');
        const tokens = args._[0] === 'claude' ? sessionTokens(payload.transcript_path, join(home(), 'statusline')) : null;
        return out(statusLine(args._[0], payload, { label: lineLabel(join(home(), 'statusline')), tokens }));
      } catch { return out('hauptling'); }
    }
    case 'report': {
      // Structured part (PRD "Software Factory" part 3): --status done|partial|question, --followup/--question lines,
      // --decisions/--decisions-file (or .hauptling/decisions.md; PRD "Lean fix rounds"), or --file r.json.
      // `--open` (PRD "Concise agent-to-agent text"): work seen outside the task, ≤150 characters each; `--followup` is the same.
      const opens = [].concat(args.open || []);
      if (opens.some(x => String(x).length > 150)) throw new Error('Each --open is at most 150 characters');
      let body = { status: args.status || 'done', followups: [...[].concat(args.followup || []), ...opens], questions: [].concat(args.question || []) };
      let summary = args._.length ? text() : '';
      let decisions = args.decisionsFile ? readFileSync(args.decisionsFile, 'utf8') : (args.decisions ?? null);
      if (args.file) {
        let f;
        try { f = JSON.parse(readFileSync(args.file, 'utf8')); } catch (e) { throw new Error(`${args.file}: not readable JSON (${e.message})`); }
        if (!f || typeof f !== 'object' || Array.isArray(f)) throw new Error(`${args.file}: expected {"status", "summary", "followups", "questions", "decisions"}`);
        body = { status: f.status ?? body.status, followups: f.followups ?? body.followups, questions: f.questions ?? body.questions };
        summary = f.summary ?? summary;
        if (decisions == null && typeof f.decisions === 'string') decisions = f.decisions;
      }
      const { submitReport } = await import('../src/worker-actions.mjs');
      return out(await submitReport({ summary, ...body, decisions }));
    }
    case 'review': {
      const [sub, agent] = args._;
      if (args.help) return out(`review approve [--summary S] | review changes --file FINDINGS.json [--summary S] | review fixup [--summary S] | review show [AGENT] | review facts\n${REVIEW_FINDINGS_HELP}`);
      if (sub === 'show') return out((await call('review.show', { agent: agent && await target(agent) })).text);
      if (sub === 'facts') return out((await call('review.facts', {})).text);
      if (sub === 'approve') return out((await call('review.submit', { verdict: 'approve', summary: args.summary || '' })).note);
      if (sub === 'changes') {
        if (!args.file) throw new Error('review changes --file FINDINGS.json [--summary S]');
        let findings;
        try { findings = JSON.parse(readFileSync(args.file, 'utf8')); } catch (e) { throw new Error(`${args.file}: not readable JSON (${e.message})`); }
        return out((await call('review.submit', { verdict: 'changes', summary: args.summary || '', findings })).note);
      }
      if (sub === 'fixup') return out((await call('review.fixup', { summary: args.summary || '' })).note);
      throw new Error('review approve [--summary S] | review changes --file FINDINGS.json [--summary S] | review fixup [--summary S] | review show [AGENT] | review facts');
    }
    case 'plan': {
      if (args.help) return out('plan submit PLAN.json | show [PLAN] | retry PLAN TASK [--model M] | map-script PLAN TASK FILE | detach PLAN TASK | cancel PLAN [--all]');
      // Plans and stacking (PRD "Software Factory", part 2).
      const [sub, plan, task] = args._;
      if (sub === 'submit') {
        if (!plan) throw new Error('plan submit PLAN.json [--delegator ID]');
        let spec;
        try { spec = JSON.parse(readFileSync(plan, 'utf8')); } catch (e) { throw new Error(`${plan}: not readable JSON (${e.message})`); }
        // "briefFile": a brief in its own file, relative to the plan's.
        for (const t of Array.isArray(spec?.tasks) ? spec.tasks : []) {
          if (t && typeof t.briefFile === 'string' && t.brief == null) { t.brief = readFileSync(resolve(plan, '..', t.briefFile), 'utf8'); delete t.briefFile; }
        }
        const r = await call('plan.submit', { delegator: args.delegator, plan: spec });
        return out([`Plan ${r.plan}: ${r.tasks.length} tasks`, ...r.tasks.map(t => `  ${t.task}: ${t.id}${t.testWriter ? ` (test writer ${t.testWriter})` : ''} ${t.state}${t.dependsOn ? `, waits for ${t.dependsOn.join(', ')}` : ''}`)].join('\n'));
      }
      if (sub === 'show') {
        const r = await call('plan.show', { delegator: args.delegator, plan });
        if (!plan) return out(r.plans.length ? r.plans.map(p => `${p.id}  ${p.state.padEnd(9)} ${p.tasks} tasks  ${p.title}`).join('\n') : 'No plans.');
        return out([`Plan ${r.plan}${r.title ? ` (${r.title})` : ''}: ${r.state}`, ...r.tasks.flatMap(t => [`  ${t.task.padEnd(16)} ${(t.agent || '-').padEnd(30)} ${(t.state || '-').padEnd(8)}${t.dependsOn.length ? ` after ${t.dependsOn.join(', ')}` : ''}${t.status ? `  · ${t.status}` : ''}${t.pr ? `  ${t.pr}` : ''}`, ...mapLines(t.map)])].join('\n'));
      }
      if (sub === 'retry') {
        if (args.help) return out('plan retry PLAN TASK [--vendor V] [--model M] [--brief FILE]');
        if (!plan || !task) throw new Error('plan retry PLAN TASK [--vendor V] [--model M] [--brief FILE]');
        const r = await call('plan.retry', { plan, task, vendor: args.vendor, model: args.model, brief: args.brief ? readFileSync(args.brief, 'utf8') : undefined });
        return out(`${task}: ${r.id} (${r.state})${r.replaces ? `, replaces ${r.replaces}` : ''}`);
      }
      if (sub === 'map-script') {
        if (!plan || !task || !args._[3]) throw new Error('plan map-script PLAN TASK SCRIPT.mjs');
        return out(mapScriptLine(await call('plan.mapScript', { plan, task, script: readFileSync(args._[3], 'utf8') })));
      }
      if (sub === 'detach') {
        if (!plan || !task) throw new Error('plan detach PLAN TASK');
        const r = await call('plan.detach', { plan, task });
        return out(`${task} no longer waits for ${r.dropped.join(', ')}; it goes on from base.`);
      }
      if (sub === 'cancel') {
        if (!plan) throw new Error('plan cancel PLAN [--all]');
        const r = await call('plan.cancel', { plan, all: Boolean(args.all) });
        return out(`Plan ${r.plan} cancelled: ${r.killed.length ? `killed ${r.killed.join(', ')}` : 'nothing to kill'}${r.running.length ? `; still running to merge: ${r.running.join(', ')} (kill them one by one, or --all)` : ''}.`);
      }
      throw new Error('plan submit PLAN.json | show [PLAN] | retry PLAN TASK [--model M] | map-script PLAN TASK FILE | detach PLAN TASK | cancel PLAN [--all]');
    }
    case 'goal': return goalCmd(call, args);
    case 'flow': {
      if (args.help) return out('flow run SCRIPT [--fresh] [--id ID] [--sample N] [--items FILE] | flow status ID | flow exec ID SCRIPT [--sample N] [--items FILE]');
      const flow = await import('../src/flow.mjs');
      const [sub, a, b] = args._;
      if (sub === 'run') return out(flow.startFlow({ script: a, id: args.id, fresh: Boolean(args.fresh), bin: process.argv[1] }));
      if (sub === 'status') return out(flow.flowStatus({ id: a }));
      // Internal: the detached runner `flow run` starts. Only a worker has a broker to tell.
      // A script map's run (PRD "Software Factory" part 5) adds --sample N and --items FILE (a JSON list).
      if (sub === 'exec') {
        const items = args.items ? JSON.parse(readFileSync(args.items, 'utf8')) : null;
        await flow.execFlow({ id: a, script: b, call: process.env.HAUPTLING_AGENT ? call : null, log: (m) => console.error(m), sample: args.sample ? Number(args.sample) : null, items });
        return;
      }
      return out(flow.HELP);
    }
    case 'ask': {
      const { askUser } = await import('../src/worker-actions.mjs');
      return out(await askUser({ question: text(), choices: args.choice, still: Boolean(args.still) }));
    }
    case 'repo': {
      if (args.help) return out(REPO_CHECK_USAGE);
      const [sub, repo, extra] = args._;
      if (sub !== 'check' || !repo || extra) throw new Error(REPO_CHECK_USAGE);
      process.exitCode = await repoCheck({ repo: normalizeRepo(repo), base: args.base, timeout: args.timeout }, { call, out });
      return;
    }
    case 'test': {
      if (args.help) return out('test request --sha S [--selector X] [--gpu|--host] [--timeout S] [--repo R] [--artifacts A,…) | test wait|get|report [--timeout S] ID FILE | test scale | test times');
      const [sub, id, file] = args._;
      if (sub === 'scale') {
        const s = await call('test.scale');
        const h = s.host;
        const lines = [s.scaling ? `Test jobs start when they fit: ${h.memFreeMB} of ${h.memTotalMB} MiB RAM free, ${h.cores} cores at load ${Number(h.load1).toFixed(1)}; ${s.running} running (CPU at most ${s.cpuLimit}, GPU ${s.gpuLimit ?? 'as many as fit'})`
          : `Fixed limits: ${s.cpuLimit} CPU jobs, one per repo, ${s.gpuLimit ?? 1} GPU job ("testScaling": "fixed", or this host can't report its resources)`];
        for (const r of s.repos) lines.push(`${r.gpu ? 'gpu' : 'cpu'} ${r.repo}: counted as ${r.memMB} MiB RAM, ${r.cores} cores${r.vramMB ? `, ${r.vramMB} MiB VRAM` : ''} (from ${r.runs} run${r.runs === 1 ? '' : 's'})`);
        if (!s.repos.length) lines.push('No measured runs yet: a repo counts as its container limits until one finishes.');
        return out(lines.join('\n'));
      }
      if (sub === 'request') {
        if (!/^[0-9a-f]{4,40}$/i.test(args.sha || '')) throw new Error(`test request needs --sha <commit> (got ${JSON.stringify(args.sha ?? '')})`);
        const r = await call('test.request', { sha: args.sha, selector: args.selector || '', gpu: Boolean(args.gpu), ...(args.host ? { host: true } : {}), artifacts: args.artifacts || [], timeout_s: Number(args.timeout || 1800), repo: args.repo && normalizeRepo(args.repo) });
        return out(`${r.id} (round ${r.round})${process.env.HAUPTLING_AGENT ? '. Its result arrives as a message when it is done: keep working or end your turn; don\'t wait or poll.' : ''}`);
      }
      if (sub === 'times') {
        const rows = await call('test.times');
        return out(rows.length ? rows.map(r => `${r.kind} ${r.repo}: ${timingText(r)} (median of ${r.runs} run${r.runs === 1 ? '' : 's'})`).join('\n') : 'No finished test jobs yet.');
      }
      if (sub === 'wait') return out(fmtTest(await call('test.wait', { id, timeout: Math.min(Number(args.timeout || 270), 280) })));
      if (sub === 'get') return out(fmtTest(await call('test.get', { id })));
      if (sub === 'report') return out(await call('test.report', { id, report: JSON.parse(readFileSync(file, 'utf8')) }));
      throw new Error('test request|wait|get|report|scale|times');
    }
    case 'dashboard': {
      // Printing the link starts no broker (the mod runs it whenever a poll fails); opening or rotating does.
      const { token: t, url } = await call('dashboard.token', { rotate: Boolean(args.newToken) }, { autoStart: !args.print || Boolean(args.newToken) });
      if (args.newToken) console.error('New dashboard token: browsers signed in with the old one must open this link again.');
      const { dashboardLinks } = await import('../src/dashboard-link.mjs');
      const { base, link, local } = await dashboardLinks({ token: t, url, host: args.host });
      if (args.print) return out(local ? `${link}\non this machine: ${local}` : link);
      const { platform } = await import('../src/platform/index.mjs');
      (await platform()).openUrl(link);
      return out(`Opening ${base}/ (sign-in link: hauptling dashboard --print)`);
    }
    case 'clip': {
      const url = args._[0];
      if (!url || args._.length !== 1 || !/^https?:\/\/[^\s\u001b]+$/i.test(url)) throw new Error('clip <http(s) URL>');
      const osc = `\x1b]52;c;${Buffer.from(url).toString('base64')}\x07`;
      process.stdout.write(process.env.TMUX
        ? `\x1bPtmux;${osc.replace(/\x1b/g, '\x1b\x1b')}\x1b\\`
        : osc);
      return;
    }
    case 'host-tests': {
      // PRD "Host tests in the gate": the host's own allowlist, written here, never by a repo or a worker.
      if (process.env.HAUPTLING_AGENT) throw new Error('host-tests runs on the host, not in a worker');
      const { hostTests, setHostTests } = await import('../src/docker.mjs');
      const [sub, repo] = args._;
      if (sub === 'allow' || sub === 'deny') {
        if (!repo) throw new Error(`host-tests ${sub} <repo> (GitHub owner/name or a local repo's path)`);
        const list = setHostTests(normalizeRepo(repo), sub === 'allow');
        return out(`${sub === 'allow' ? 'Allowed' : 'Denied'}: ${normalizeRepo(repo)}. Host tests run for: ${list.join(', ') || 'no repo'}`);
      }
      if (sub) throw new Error('host-tests [allow|deny <repo>]');
      const list = hostTests();
      return out(list.length ? `Host tests ("host" in hauptling.json) run on this host for:\n${list.map(r => `  ${r}`).join('\n')}` : 'Host tests run for no repo. Allow one: hauptling host-tests allow <repo>');
    }
    case 'gpu': {
      if (args.help) return out('gpu pause [--now] | gpu resume | gpu status');
      const sub = args._[0];
      if (sub === 'pause') { const r = await call('gpu.pause', { now: Boolean(args.now) }); return out(r.requeued ? `GPU queue paused; killed and requeued ${r.requeued.join(', ') || 'nothing'}` : `GPU queue paused${r.running.length ? `; ${r.running.join(', ')} still running (finishes first; --now kills and requeues it)` : ''}`); }
      if (sub === 'resume') { await call('gpu.resume'); return out('GPU queue resumed'); }
      if (sub === 'status' || !sub) {
        const g = await call('gpu.status');
        const lines = [`GPU: ${g.available ? 'available' : 'none/disabled'}${g.paused ? ', PAUSED' : ''}; free ${g.freeMB ?? '?'} MiB; ${g.concurrency ? `up to ${g.concurrency} job${g.concurrency === 1 ? '' : 's'} at once` : 'as many jobs as fit'} (unmeasured repos count as ${g.needMB} MiB)`];
        for (const m of g.measured || []) lines.push(`measured ${m.repo}: peaks ${m.peaksMB.join(', ')} MiB → counted as ${m.needMB} MiB`);
        for (const t of g.running) lines.push(`running ${t.id} ${t.purpose} ${t.agent || ''} (${t.needMB} MiB) since ${t.claimed_at} (timeout ${t.timeout_s}s)`);
        for (const t of g.queued) lines.push(`queued  ${t.id} ${t.purpose} ${t.agent || ''} (${t.needMB} MiB)${t.waiting_since ? ` (waiting for VRAM since ${t.waiting_since})` : ''}`);
        return out(lines.join('\n'));
      }
      throw new Error('gpu pause [--now]|resume|status');
    }

    // ----- mailbox -----
    case 'mail': {
      if (args.help) return out('mail send|check|status|peers [--all] | mail need <you> <to> <path> [why] | mail give <you> <to> <path> | mail prune [hours] [--force]');
      const [sub, a, b, ...m] = args._;
      const sent = (r) => out(r.length ? `Sent to ${r.join(', ')}` : 'No other recipient (you were the only match).');
      if (sub === 'send') return sent(await call('mail.send', { from: a, to: b, text: m.join(' ') }));
      if (sub === 'need' || sub === 'give') {
        const [path, ...why] = m;
        if (!b || !path) throw new Error(`mail ${sub} <you> <to> <path>${sub === 'need' ? ' [reason]' : ''}`);
        const t = `${sub.toUpperCase()} ${path}${sub === 'need' && why.length ? `: ${why.join(' ')}` : ''}`;
        return sent(await call('mail.send', { from: a, to: b, text: t }));
      }
      if (sub === 'check') { const lines = await call('mail.check', { identity: a }); if (lines.length) out(lines.join('\n')); return; }
      if (sub === 'status') return void await call('mail.status', { identity: a, text: [b, ...m].filter(Boolean).join(' ') });
      if (sub === 'peers') { const lines = await call('mail.peers', { all: args.all }); return out(lines.length ? lines.join('\n') : 'No one has a status (mail peers --all lists every identity).'); }
      if (sub === 'prune') { const r = await call('mail.prune', { hours: a ?? 12, force: args.force }); return out(r.length ? `Removed ${r.length}: ${r.join(', ')}` : 'Nothing to prune.'); }
      throw new Error('mail send|check|status|peers|need|give|prune');
    }

    // ----- internal / setup -----
    case 'hook': return hook(args._[0], args._[1], call);
    case 'prepare': { const { prepare, installDeps } = await import('../src/vendors.mjs'); prepare(args._[0], args._[1]); installDeps(args._[1]); return; }
    case 'egress': { const { runEgress, keepServing } = await import('../src/egress.mjs'); keepServing(); runEgress({ allow: args.allow, map: args.map, log: args.log, relay: args.relay }); return new Promise(() => {}); }
    case 'runner': {
      if (args._[0] === 'token') {
        const { readBrokerFile } = await import('../src/brokerfile.mjs');
        const info = readBrokerFile();
        if (!info?.runnerToken) throw new Error('No broker file with a runner token here; run this on the broker host');
        return out(info.runnerToken);
      }
      const { runnerLoop } = await import('../src/host-runner.mjs');
      const { home } = await import('../src/util.mjs');
      const { join } = await import('node:path');
      const report = await runnerLoop({ call, gpu: Boolean(args.gpu), once: Boolean(args.once), root: resolve(args.dir || join(home(), 'runner')), log: (s) => console.log(`${new Date().toISOString()} ${s}`) });
      if (args.once && report && report.status !== 'pass') process.exitCode = 1;
      return;
    }
    case 'test-exec': {
      // Inside a test container: /work is the checkout, /artifacts receives log, artifacts and report.json.
      const { execTests } = await import('../src/runner.mjs');
      const report = await execTests('/work', { selector: args.selector || '', timeout_s: Number(args.timeout || 1800), artifacts: JSON.parse(args.artifacts || '[]'), gpu: Boolean(args.gpu),
        depsReady: Boolean(args.depsReady), treeOut: args.treeOut || null, shards: Number(args.shards || 1), changedFile: args.changed || null, gatePolicy: args.gateSelect ? JSON.parse(args.gateSelect) : null,
        checks: args.checks ? JSON.parse(args.checks) : null, checkFrom: args.checkFrom || null, repoCheck: Boolean(args.repoCheck) }, '/artifacts');
      writeFileSync('/artifacts/report.json', JSON.stringify(report));
      return;
    }
    case 'image': {
      const { ensureBaseImage, pruneWorkerImages } = await import('../src/docker.mjs');
      const tag = await ensureBaseImage({ log: out, stdio: ['ignore', 'inherit', 'inherit'] });
      await pruneWorkerImages(tag, { log: out });
      return;
    }
    case 'update': {
      if (process.env.HAUPTLING_AGENT) throw new Error('update runs on the host, not in a worker');
      const { createUpdater, runCli } = await import('../src/update.mjs');
      const { appendFileSync, mkdirSync } = await import('node:fs');
      const show = { stdio: 'inherit' };
      const updater = createUpdater({
        log: (m) => { mkdirSync(home(), { recursive: true }); appendFileSync(join(home(), 'broker.log'), `${new Date().toISOString()} ${m}\n`); },
        announce: (from, to) => call('update.announce', { from, to }),
        build: () => runCli(['image'], show),
        restart: () => runCli(['broker', 'restart'], show),
      });
      if (args.check) return out(await updater.check());
      const { run, ...r } = await updater.start();
      if (!run) return out(`Up to date (${r.current})`);
      out(`${r.from} → ${r.to}\n${r.commits.map(c => `  ${c}`).join('\n')}`);
      updater.onChange((s) => { if (!s.error) out(`${s.phase}…`); });
      await run();
      const end = updater.status();
      if (end.error) throw new Error(end.error);
      return out(`Updated to ${r.to}`);
    }
    case 'init': {
      const { detect } = await import('../src/detect.mjs');
      const dir = resolve(args._[0] || '.');
      const path = resolve(dir, 'hauptling.json');
      if (existsSync(path)) throw new Error(`${path} exists`);
      const { source: _s, ...cfg } = detect(dir);
      writeFileSync(path, JSON.stringify(cfg, null, 2) + '\n');
      return out(`Wrote ${path}`);
    }
    case 'setup': {
      const { setup } = await import('../src/setup.mjs');
      const good = await setup({ slots: Number(args.slots || 3), vendors: args.vendors ? args.vendors.split(',') : undefined, host: !args.noHost, login: !args.noLogin, mod: !args.noMod });
      if (!good) process.exitCode = 1;
      return;
    }
    case 'doctor': {
      const { doctor } = await import('../src/setup.mjs');
      if (!await doctor({ vendors: args.vendors ? args.vendors.split(',') : undefined })) process.exitCode = 1;
      return stuckReport(call);
    }
    case 'key': {
      const keys = await import('../src/keys.mjs');
      const { ceilingTier, loadModels, tierName } = await import('../src/models.mjs');
      const [sub, vendor] = args._;
      const upTo = (v) => { const t = keys.getUpTo(v); return t ? ` up to ${tierName(loadModels(), v, t)} (tier ${t})` : ''; };
      const mode = (v, h, b = keys.getBudget(v)) => (!h ? 'slot sign-ins (subscription)'
        : b ? `API key ${h}${upTo(v)} first, up to $${b.usd} a month (new API spawns stop at $${Math.round(b.usd * keys.STOP_AT * 100) / 100}; resets on day ${b.resets_on}), then slot sign-ins`
        : keys.getUpTo(v) ? `API key ${h}${upTo(v)} (billed per token; models above it use the slot sign-ins)`
        : `API key ${h} (all slots, billed per token)`);
      // --up-to: resolved before anything is stored, so an unknown name changes nothing. undefined = not given.
      const ceiling = (value) => {
        if (value == null) return undefined;
        if (value === true || value === '') throw new Error('--up-to needs a tier (1–3), a model name, or off');
        return ceilingTier(loadModels(), vendor, value);
      };
      /** A key for every slot with a ceiling still sends the models above it to the plan: those slots need a sign-in. */
      const signInWarning = async () => {
        if (!keys.getUpTo(vendor) || keys.getBudget(vendor)) return '';
        const { logins } = await import('../src/setup.mjs');
        let names = [];
        try { names = readdirSync(join(home(), 'slots')).sort(); } catch {}
        if (!names.length) names = ['hl-w1', 'hl-w2', 'hl-w3'];
        const missing = logins(names, [vendor]).filter(l => !l.ok);
        return missing.length ? `\nwarning: models above the ceiling use your plan, but ${missing.map(l => l.slot).join(', ')} ${missing.length > 1 ? 'are' : 'is'} not signed in to ${vendor}: ${missing.map(l => `\`hauptling login ${l.slot} ${vendor}\``).join(', ')}` : '';
      };
      if (sub === 'list' || !sub) return out(Object.entries(keys.keyHints()).map(([v, h]) => `${v.padEnd(7)} ${mode(v, h)}`).join('\n'));
      if (sub === 'budget') {
        if (!keys.getKey(vendor)) throw new Error(`${vendor}: no API key; first: hauptling key set ${vendor}`);
        const amount = args._[2] ?? args.budget;
        if (amount == null) throw new Error('key budget VENDOR USD [--resets-on DAY] [--up-to TIER|MODEL|off] | key budget VENDOR off');
        const tier = ceiling(args.upTo);
        keys.setBudget(vendor, amount === 'off' ? null : amount, args.resetsOn ?? 1);
        if (tier !== undefined) keys.setUpTo(vendor, tier);
        return out(`${vendor}: ${mode(vendor, keys.keyHints()[vendor])}.\nApplies to new workers; spend so far shows on the dashboard's usage page.${await signInWarning()}`);
      }
      if (sub === 'up-to') {
        if (!keys.getKey(vendor)) throw new Error(`${vendor}: no API key; first: hauptling key set ${vendor}`);
        const tier = ceiling(args._[2]);
        if (tier === undefined) throw new Error('key up-to VENDOR TIER|MODEL|off');
        keys.setUpTo(vendor, tier);
        return out(`${vendor}: ${mode(vendor, keys.keyHints()[vendor])}.\nApplies to new workers.${await signInWarning()}`);
      }
      if (sub === 'rm') { const r = keys.removeKey(vendor); return out(r.removed ? `${vendor}: key removed; new workers use the slots' sign-ins again.` : `${vendor}: no key was set.`); }
      if (sub === 'set') {
        const tier = ceiling(args.upTo);
        // Read the key from stdin (pipe) or a hidden prompt; never from argv, so it stays out of shell history.
        let r;
        if (args.console) r = keys.setConsole(vendor);
        else {
          const key = process.stdin.isTTY ? await hiddenPrompt(`${keys.KEY_ENV[vendor] || 'API key'} for ${vendor}: `) : (await (async () => { let s = ''; for await (const c of process.stdin) s += c; return s; })());
          r = keys.setKey(vendor, key);
        }
        if (tier !== undefined) keys.setUpTo(vendor, tier);
        const stored = args.console ? `${vendor}: this host's Console sign-in${r.workspace ? ` (workspace ${r.workspace})` : ''} is now its API account.` : `${vendor}: API key ${r.hint} stored (~/.hauptling/keys/${vendor}, mode 600).`;
        if (args.budget != null) keys.setBudget(vendor, args.budget, args.resetsOn ?? 1);
        await call('key.changed', {}, { autoStart: false, graceMs: 2000 }).catch(e => {
          if (!e.message.startsWith('No broker is running')) console.error(`Queue update: ${e.message}`);
        });
        if (args.budget != null) return out(`${stored}\n${mode(vendor, r.hint)}. Keep the slots signed in for the fallback.\nKey for every spawn instead: hauptling key budget ${vendor} off`);
        if (keys.getBudget(vendor)) return out(`${stored}\n${mode(vendor, r.hint)}.`);
        if (keys.getUpTo(vendor)) return out(`${stored}\nNew ${vendor} workers${upTo(vendor).replace(' up to', ' on models up to')} use it and are billed per token by the API; models above it use your subscription, so keep the slots signed in. Running workers are unchanged.\nSwitch back: hauptling key rm ${vendor}${await signInWarning()}`);
        return out(`${stored}\nNew ${vendor} workers on every slot now use it and are billed per token by the API, not your subscription. Running workers are unchanged.\nAPI first, then your plan: hauptling key budget ${vendor} USD [--resets-on DAY]\nSwitch back: hauptling key rm ${vendor}`);
      }
      throw new Error('key set VENDOR [--budget USD [--resets-on DAY]] [--up-to TIER|MODEL] (reads the key from stdin or a hidden prompt) | key budget VENDOR USD|off [--resets-on DAY] [--up-to …] | key up-to VENDOR TIER|MODEL|off | key rm VENDOR | key list');
    }
    case 'login': { const { login } = await import('../src/setup.mjs'); return login(args._[0], args._[1], { force: Boolean(args.force) }); }
    case 'signins': {
      const [which = 'all', n] = args._;
      const { VENDORS } = await import('../src/util.mjs');
      for (const vendor of which === 'all' ? VENDORS : [which]) {
        const r = await call('signin.count', { vendor, ...(n == null ? {} : { n: Number(n) }) });
        out(`${vendor.padEnd(7)}${r.signins} sign-in${r.signins === 1 ? '' : 's'} for ${r.slots} slots (${r.signin_slots.join(', ')})`);
      }
      return;
    }
    case 'logout': {
      const [slot, vendor] = args._;
      if (!slot || !vendor) throw new Error('logout <hl-wN|all> <claude|codex|agy>');
      const names = slot === 'all' ? (await call('signin.count', { vendor })).signin_slots : [slot];
      for (const s of names) {
        const r = await call('signin.out', { slot: s, vendor }).catch(e => ({ error: e.message }));
        out(r.error ? `${s} ${vendor}: not signed out (${r.error})` : `${s} ${vendor}: ${r.was_signed_in ? 'signed out' : 'was not signed in'}. Sign in: hauptling login ${s} ${vendor}`);
      }
      return;
    }
    default: throw new Error(`Unknown command ${cmd}\n\n${USAGE}`);
  }
}

/** ", api" | ", plan" | ", plan (above API ceiling)" for a spawned agent; nothing while its billing is open. */
function bill(r) {
  return r.billing ? `, ${r.billing}${r.aboveCeiling ? ' (above API ceiling)' : ''}` : '';
}

/**
 * `delegator run`: the broker prepares the repo and starts the CLI in its host tmux (src/delegators.mjs), printing
 * each step as it comes; then this terminal attaches.
 */
async function delegatorRun(call, args) {
  const repo = normalizeRepo(args.repo || '.');
  const { launch } = await call('delegator.launch', { repo, cli: args.cli || 'claude', strict: false });
  let shown = 0, p;
  for (;;) {
    p = await call('delegator.progress', { launch });
    for (const s of p.steps.slice(shown)) out(`${s.note ? '!' : '✓'} ${s.text}`);
    shown = p.steps.length;
    if (p.done) break;
    await new Promise(r => setTimeout(r, 400));
  }
  if (p.error) throw new Error(p.error);
  return attachSession(p.sid);
}

/** Attaches this terminal to a host tmux session of Hauptling's (none when stdin isn't a terminal: says how). */
function attachSession(sid) {
  const argv = ['tmux', '-L', 'hauptling', 'attach-session', '-t', sid];
  if (!process.stdin.isTTY) return out(`Running in tmux session ${sid}. Attach from a terminal: hauptling delegator attach ${sid}  (or ${argv.join(' ')})`);
  out(`Attaching to ${sid} (detach: Ctrl-b d; it keeps running, and the dashboard shows it)…`);
  const { TMUX: _t, ...env } = process.env; // from inside another tmux too
  spawnSync(argv[0], argv.slice(1), { stdio: 'inherit', env });
}

function normalizeRepo(r) {
  if (/^[\w.-]+\/[\w.-]+$/.test(r) && !existsSync(r)) return r;
  if (/^(https?:|git@)/.test(r)) return r;
  return resolve(r);
}

/** Every name a repo may be stored under: as given (normalized), plus the GitHub owner/name of a local clone's origin. */
function repoNames(r) {
  const names = [normalizeRepo(r)];
  if (existsSync(names[0])) {
    const url = spawnSync('git', ['-C', names[0], 'remote', 'get-url', 'origin'], { encoding: 'utf8' }).stdout?.trim();
    const slug = url && githubSlug(url);
    if (slug) names.push(slug);
  }
  return names;
}

/** `hosts`: show where each agent runs (any satellite joined), and "host offline" for those whose host is. */
/** A map task's lines under it in `plan show` / `goal status` (PRD "Software Factory" part 5): what it maps, then its batches. */
function mapLines(m) {
  if (!m) return [];
  if (m.kind === 'script') {
    const where = { queued: 'queued', sample: 'running its sample', full: 'running on all items', 'sample-failed': 'sample not clean: waits for a fixed script', reported: 'reported', failed: 'failed', starting: 'starting' }[m.state] || 'not started';
    const n = m.counts ? `: ${m.counts.ok} ok, ${m.counts.failed} failed${m.counts.look ? `, ${m.counts.look} need a look` : ''}${m.counts.pending ? `, ${m.counts.pending} not attempted` : ''}` : '';
    return [`    script map${m.items != null ? ` over ${m.items} items` : ''}${m.version > 1 ? ` (script v${m.version})` : ''}: ${where}${n}${m.error ? `; ${m.error}` : ''}`,
      ...(m.digest && m.state !== 'reported' ? m.digest.split('\n').map(l => `      ${l}`) : []), ...(m.ledger ? [`      ledger: ${m.ledger}`] : [])];
  }
  const head = `map: ${m.items ?? '?'} items${m.itemsFrom ? ` from \`${m.itemsFrom.join(' ')}\`` : ''}, batches of ${m.batch}`;
  return [`    ${head}${m.error ? `; ${m.error}` : ''}`, ...m.batches.map(b => `    ${b.task.padEnd(14)} ${(b.agent || '-').padEnd(30)} ${(b.state || '-').padEnd(8)} ${b.items} items${b.status ? `  · ${b.status}` : ''}${b.pr ? `  ${b.pr}` : ''}`)];
}

/** `plan map-script` / `goal map-script`: what happened to the script. */
const mapScriptLine = (r) => (r.stored ? `${r.task}: script stored${r.agent ? ` (${r.agent} is ${r.state}: it runs when the task runs again)` : '; it runs when the task starts'}.` : `${r.task}: script v${r.version} queued; ${r.agent} runs a fresh sample first.`);

function board(agents, { hosts = false } = {}) {
  if (!agents.length) return 'No agents.';
  return agents.map(a => {
    const age = Math.round((Date.now() - Date.parse(a.created_at)) / 60e3);
    const where = hosts ? ` ${(a.host || 'hub').padEnd(10)}${a.host_offline ? ' (host offline)' : ''}` : '';
    return `${a.id.padEnd(34)} ${a.state.padEnd(8)}${where} ${a.slot || '-'}  ${age}m  ${a.pr_url || a.branch}${a.gate ? ` gate:${a.gate}` : ''}\n    ${a.headroom || a.status || a.title}${a.report ? `\n    report: ${a.report}` : ''}`;
  }).join('\n');
}

function fmtTest(t) {
  const where = t.on_host ? ' (host)' : '';
  if (!t.report) return `${t.id}${where}: ${t.state}${t.note ? ` — ${t.note}` : ''}`;
  const r = t.report;
  const lines = [`${t.id}${where} ${r.status} on ${r.sha.slice(0, 8)}: ${r.passed} passed, ${r.failed} failed, ${r.skipped} skipped in ${Math.round(r.duration_s)}s (round ${t.round})`];
  for (const f of r.failures || []) lines.push(`- ${f.test_id}${f.loc ? ` (${f.loc})` : ''}: ${f.message}${f.excerpt ? `\n${f.excerpt.split('\n').map(l => `    ${l}`).join('\n')}` : ''}`);
  if (r.notes) lines.push(`notes: ${r.notes}`);
  const time = timingText(testTiming(t, r));
  if (time) lines.push(`time: ${time}`);
  // PRD "Faster test loop", stages 2 and 3.
  const how = [r.deps && `dependencies ${r.deps}`, r.shards > 1 && `${r.shards} shards`, r.selected && `selected: ${r.selected}`].filter(Boolean);
  if (how.length) lines.push(`run: ${how.join(', ')}`);
  lines.push(`log: ${r.log_path}`);
  return lines.join('\n');
}

/** `hauptling doctor`'s last part: agents with open [stuck] causes, from the broker when one runs (never started for it). */
async function stuckReport(call) {
  const { healthy } = await import('../src/client.mjs');
  const { readBrokerFile } = await import('../src/brokerfile.mjs');
  const info = readBrokerFile();
  if (!info || !await healthy(info.port)) return out('\nStuck agents: broker not running, not checked.');
  const rows = await call('stuck.list');
  if (!rows.length) return out('\nStuck agents: none.');
  out(['\nStuck agents (`hauptling unstick <agent>` checks and repairs one):', ...rows.flatMap(r => r.stuck.map(x => `  ${r.id} (${r.state}): ${x.text} since ${x.since.slice(0, 16).replace('T', ' ')}`))].join('\n'));
}

/**
 * Core hook logic, importable for tests: evaluates local PreToolUse guards, forwards the hook event
 * to the broker, and returns the vendor-specific JSON payload (or null when nothing should be printed).
 */
export async function runHook(vendor, event, raw, call, { env = process.env, cwd = process.cwd(), onError = (m) => console.error(m) } = {}) {
  const { hookInput, hookOutput, sizeHint, pathGuard, readSizeGuard } = await import('../src/vendors.mjs');
  const { focusedTestCommand, guardCommand } = await import('../src/guard.mjs');
  const ev = event || raw?.hook_event_name;
  const input = hookInput(vendor, raw || {});
  const before = ev === 'GuardCommand' || ev === 'PreToolUse';
  const toolUseId = raw?.tool_use_id;
  const commandGuard = before && (vendor === 'guard' || vendor === 'claude') ? guardCommand(input.command, { cwd: input.cwd || cwd }) : null;
  const commandBlock = commandGuard?.reason;
  const guard = pathGuard(vendor, ev, raw, { cwd }) || readSizeGuard(vendor, ev, raw, { cwd });
  if (input.subagent) {
    return (commandBlock || guard) ? hookOutput(vendor, ev, { block: commandBlock || guard }) : null;
  }
  // tmux: a `delegator run` CLI's session, so the broker can keep that delegator's transcript (PRD "Self-improvement loop").
  const testCommand = vendor === 'local' ? raw?.tool_input?.command : input.command;
  const testStart = before && !guard && !commandGuard && toolUseId && focusedTestCommand(testCommand, input.cwd || cwd);
  const r = await call('hook', { vendor, event: ev, ...input, ...(toolUseId ? { toolUseId } : {}), ...(testStart ? { testStart, cwd: input.cwd || cwd } : {}), ...(commandGuard ? { guardRule: commandGuard.rule, guardReason: commandGuard.reason } : {}), ...(env.HAUPTLING_DELEGATOR_SESSION ? { tmux: env.HAUPTLING_DELEGATOR_SESSION } : {}) }).catch((e) => {
    if (!guard && !commandGuard) throw e;
    onError(`hauptling hook: ${e.message}`);
    return {};
  });
  if (commandBlock) return hookOutput(vendor, ev, { ...r, block: commandBlock });
  if (guard) return hookOutput(vendor, ev, { ...r, block: guard });
  // A big tool result is hinted beside any mail (the broker answers with mail or nothing).
  const hint = sizeHint(vendor, ev, raw);
  const o = hookOutput(vendor, ev, hint ? { ...r, context: [r?.context, hint].filter(Boolean).join('\n\n') } : r || {});
  if (o) return o;
  if (vendor === 'agy' && ev === 'PostToolUse') return {};
  return null;
}

/** Hook entry: never breaks the agent. Errors go to stderr; exit code stays 0. */
async function hook(vendor, event, call) {
  try {
    const raw = JSON.parse(readFileSync(0, 'utf8') || '{}');
    const o = await runHook(vendor, event, raw, call);
    if (o) out(JSON.stringify(o));
  } catch (e) {
    console.error(`hauptling hook: ${e.message}`);
  }
}

const isMain = (() => {
  try { return Boolean(process.argv[1]) && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]); }
  catch { return false; }
})();
if (isMain) main().catch((e) => { console.error(`hauptling: ${e.message}`); process.exitCode = 1; });

/** Reads a line from the terminal without echoing it. */
function hiddenPrompt(question) {
  return new Promise((resolve, reject) => {
    process.stderr.write(question);
    const stdin = process.stdin;
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');
    let value = '';
    const onData = (ch) => {
      for (const c of ch) {
        if (c === '\r' || c === '\n') { done(); return resolve(value); }
        if (c === '\u0003') { done(); return reject(new Error('cancelled')); }
        if (c === '\u007f' || c === '\b') value = value.slice(0, -1); else value += c;
      }
    };
    const done = () => { stdin.setRawMode(false); stdin.pause(); stdin.off('data', onData); process.stderr.write('\n'); };
    stdin.on('data', onData);
  });
}

/** Formats a goal's stored planner notes for `hauptling goal notes ID`. */
export function formatGoalNotes(s) {
  if (!s?.notes) return 'No planner notes yet.';
  const author = s.notes_by || s.planner?.id;
  const by = author ? ` by ${author}` : '';
  const at = s.notes_at || 'unknown time';
  return `Planner notes for ${s.id} (written ${at}${by}):\n\n${s.notes}`;
}

/** `hauptling goal …` (PRD "Software Factory" part 4): your verbs on the host, the planner's and final reviewer's in a worker. */
async function goalCmd(call, args) {
  const [sub, ...more] = args._;
  const worker = Boolean(process.env.HAUPTLING_AGENT);
  const json = (file) => { try { return JSON.parse(readFileSync(file, 'utf8')); } catch (e) { throw new Error(`${file}: not readable JSON (${e.message})`); } };
  const money = (b) => (!b ? '' : budgetLine(b));
  const verdictOf = (s, id) => { const v = s.verdict?.find(x => x.id === id); return v ? (v.met ? ' [met]' : ` [${v.severity === 'minor' ? 'minor gap' : 'gap'}: ${v.reason}]`) : ''; };
  const followLines = (s) => (!s.minor?.length ? [] : [
    `  minor gaps${s.state === 'done' ? '' : ' (carried to the end)'}: ${s.minor.map(x => `${x.id}: ${x.reason}`).join('; ')}`,
    ...(s.followup ? [`  follow-up: ${s.followup.agent ? `${s.followup.agent} (${s.followup.state || '-'})${s.followup.pr ? `  ${s.followup.pr}` : ''}` : s.followup.budget ? `not started${s.followup.error ? ` (${s.followup.error})` : ''}` : 'listed only (no budget left)'}`] : []),
  ]);
  const status = (s) => [
    `Goal ${s.id} (${s.title}) on ${s.repo}: ${s.state}${s.paused ? ' (paused)' : ''}; ${s.merged}/${s.tasks.length} tasks merged; amendments ${s.amendments}/${s.amend_limit}${s.budget ? `; budget ${money(s.budget)}` : ''}`,
    ...(s.approve_amend ? ['  approve amendments: on'] : []),
    ...(s.estimate ? [`  last plan ${s.estimate}`] : []),
    ...(s.planner ? [`  planner ${s.planner.id} (${s.planner.model}): ${s.planner.state}${s.planner.warmMinutes != null ? `, warm ${s.planner.warmMinutes} min more` : ''}`] : []),
    ...s.blocks.map(b => `  BLOCKED (${b.kind}): ${b.text}`),
    ...(s.requirements.length ? ['  requirements:', ...s.requirements.map(r => `    ${r.id}: ${r.text}${verdictOf(s, r.id)}`)] : []),
    ...s.tasks.flatMap(t => [`  ${t.task.padEnd(16)} ${(t.agent || '-').padEnd(30)} ${(t.state || '-').padEnd(8)}${t.dependsOn.length ? ` after ${t.dependsOn.join(', ')}` : ''}${t.covers.length ? ` covers ${t.covers.join(',')}` : ''}${t.retries ? ` retried ${t.retries}x` : ''}${t.status ? `  · ${t.status}` : ''}${t.pr ? `  ${t.pr}` : ''}`, ...mapLines(t.map)]),
    ...(s.final ? [`  end: ${s.final.stage || '-'}${s.final.culprit ? `, culprit ${s.final.culprit.slice(0, 8)}` : ''}${s.final.fix ? `, fix ${s.final.fix}` : ''}${s.final.verifier ? `, final reviewer ${s.final.verifier}${s.final.incremental ? ' (incremental)' : ''}` : ''}`] : []),
    ...followLines(s),
  ].join('\n');
  if (worker) {
    if (sub === 'submit') {
      if (!more[0]) throw new Error('goal submit PLAN.json');
      return out((await call('goal.submit', { plan: json(more[0]) })).note);
    }
    if (sub === 'status') { const s = await call('goal.status', {}); return out(args.spec ? s.spec : status(s)); }
    if (sub === 'mail') {
      const [task, ...t] = more;
      if (!task || !t.length) throw new Error('goal mail TASK <text>');
      const r = await call('goal.mail', { task, text: t.join(' ') });
      return out(`Sent to ${r.agent} (${task}).`);
    }
    if (sub === 'retry') {
      if (!more[0]) throw new Error('goal retry TASK [--model M] [--brief FILE]');
      const r = await call('goal.retry', { task: more[0], model: args.model, brief: args.brief ? readFileSync(args.brief, 'utf8') : undefined });
      return out(`${more[0]}: retried as ${r.id} (${r.state}).`);
    }
    if (sub === 'detach') { if (!more[0]) throw new Error('goal detach TASK'); const r = await call('goal.detach', { task: more[0] }); return out(`${more[0]} no longer waits for ${r.dropped.join(', ')}.`); }
    if (sub === 'map-script') {
      if (!more[0] || !more[1]) throw new Error('goal map-script TASK SCRIPT.mjs');
      return out(mapScriptLine(await call('goal.mapScript', { task: more[0], script: readFileSync(more[1], 'utf8') })));
    }
    if (sub === 'cancel-task') { if (!more[0]) throw new Error('goal cancel-task TASK'); await call('goal.cancelTask', { task: more[0] }); return out(`${more[0]} dropped from the plan.`); }
    if (sub === 'verdict') { if (!args.file) throw new Error('goal verdict --file VERDICT.json'); return out((await call('goal.verdict', { verdict: json(args.file) })).note); }
    throw new Error('In a worker: goal submit PLAN.json | status | mail TASK <text> | retry TASK | detach TASK | cancel-task TASK | map-script TASK FILE | verdict --file F');
  }
  const id = more[0];
  const rest = () => more.slice(1).join(' ');
  switch (sub) {
    case 'start': {
      if (!args.spec && !args.issue) throw new Error('goal start --spec FILE | --issue N [--repo R] [--max 3] [--approve-plan] [--approve-amendments] [--budget $20|5M|claude:30pt/5h,…]');
      const repo = args.repo ? normalizeRepo(args.repo) : repoNames('.').at(-1);
      const r = await call('goal.start', { spec: args.spec ? readFileSync(args.spec, 'utf8') : undefined, issue: args.issue ? Number(args.issue) : undefined, repo, base: args.base, title: args.title, max: args.max ? Number(args.max) : 3, approvePlan: Boolean(args.approvePlan), approveAmendments: Boolean(args.approveAmendments), budget: args.budget, plannerModel: args.plannerModel });
      return out(`Goal ${r.goal} (${r.title}) started: planner ${r.planner} (claude ${r.model}) reads the spec. \`hauptling goal status ${r.goal}\` or the dashboard follow it.`);
    }
    case 'list': case undefined: {
      const rows = await call('goal.list');
      return out(rows.length ? rows.map(g => `${g.id}  ${g.state.padEnd(9)} ${g.merged}/${g.tasks} merged${g.blocks ? `  BLOCKED x${g.blocks}` : ''}${g.budget ? `  ${money(g.budget)}` : ''}${g.approveAmendments ? '  approve amendments: on' : ''}  ${g.title}`).join('\n') : 'No goals.');
    }
    case 'status': { const s = await call('goal.status', { goal: id }); return out(args.spec ? s.spec : status(s)); }
    case 'notes': { const s = await call('goal.status', { goal: id }); return out(formatGoalNotes(s)); }
    case 'approve': { const r = await call('goal.approve', { goal: id }); return out(`Goal ${r.goal}: approved; plan ${r.plan} runs.`); }
    case 'revise': { const r = await call('goal.revise', { goal: id, text: rest() }); return out(`Goal ${r.goal}: sent back to the planner ${r.planner}.`); }
    case 'ask': { const r = await call('goal.ask', { goal: id, text: rest() }); return out(`Goal ${r.goal}: told the planner ${r.planner}.`); }
    case 'raise': {
      const n = (k) => (args[k] == null ? undefined : Number(args[k]));
      const r = await call('goal.raise', { goal: id, budget: raiseBudget(more.slice(1), args.budget), max: n('max'), amendments: n('amendments'), retries: n('retries') });
      return out(`Goal ${r.goal}: ${r.blocks.length ? `still blocked: ${r.blocks.map(b => b.kind).join(', ')}` : 'no blocks'}${r.budget ? `; budget ${money(r.budget)}` : ''}.`);
    }
    case 'spec': { if (!args.file) throw new Error('goal spec ID --file F'); const r = await call('goal.spec', { goal: id, spec: readFileSync(args.file, 'utf8') }); return out(`Goal ${r.goal}: spec changed; the planner ${r.planner} replans.`); }
    case 'set': {
      if (!id || args.approveAmendments === undefined) throw new Error('goal set ID --approve-amendments on|off');
      const r = await call('goal.set', { goal: id, approveAmendments: onOff(args.approveAmendments) });
      return out(`Goal ${r.goal}: approve amendments ${r.approveAmendments ? 'on' : 'off'}${r.released ? '; the waiting amendment is applied' : ''}.`);
    }
    case 'pause': case 'unpause': { const r = await call('goal.pause', { goal: id, paused: sub === 'pause' }); return out(`Goal ${r.goal} ${r.paused ? 'paused: nothing new starts' : 'unpaused'}.`); }
    case 'adopt': { const r = await call('goal.adopt', { goal: id }); return out(`Goal ${r.goal} adopted. ${r.note}`); }
    case 'release': { const r = await call('goal.release', { goal: id }); return out(`Goal ${r.goal} released: ${r.state}.`); }
    case 'kill': { const r = await call('goal.kill', { goal: id }); return out(`Goal ${r.goal} killed: ${r.killed.length} worker(s) stopped; merged work stays.`); }
    case 'task': {
      const [, task, action] = more;
      if (!task || !['retry', 'detach', 'cancel'].includes(action)) throw new Error('goal task ID TASK retry|detach|cancel [--model M]');
      await call('goal.task', { goal: id, task, action, model: args.model });
      return out(`Goal ${id}: ${action} on ${task} done.`);
    }
    case 'again': { const r = await call('goal.again', { goal: id }); return out(`Goal ${r.goal} (${r.title}) started from ${id}: planner ${r.planner}.`); }
    default: throw new Error('goal start | list | status | notes | approve | revise | set | ask | raise | spec | task | again | pause | unpause | adopt | release | kill');
  }
}
