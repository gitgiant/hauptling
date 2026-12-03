import * as A from './agents.mjs';
import { localReports, localTurnStats, transcriptMetrics, turnCount } from './improve.mjs';

/** Commit d41d0ed, Richer pi harness for local workers (#127). */
export const PI_HARNESS_MERGED_AT = '2026-12-03T02:32:48.000Z';

const parse = (value) => JSON.parse(value ?? 'null');

/** Per-task measurements. The transcript supplies detail; spend and ended-agent metrics cover missing transcripts. */
export function localTaskStats(db, agent, transcript, now = Date.now()) {
  const saved = db.prepare('SELECT * FROM agent_metrics WHERE agent = ?').get(agent.id);
  const metrics = transcript ? transcriptMetrics(transcript) : saved;
  const turnStats = transcript
    ? localTurnStats(transcript, localReports(db, agent.id))
    : parse(saved?.local_turn_stats);
  const usage = parse(agent.usage);
  const useSpend = usage?.tokens_in != null && usage.tokens_in >= (metrics?.tokens_in ?? 0);
  const input = useSpend ? usage.tokens_in : metrics?.tokens_in ?? null;
  const cached = useSpend
    ? usage.cache_read_tokens ?? (input === metrics?.tokens_in ? metrics?.tokens_cached : null) ?? null
    : metrics?.tokens_cached ?? null;
  const escalation = parse(agent.escalated);
  const settled = Boolean(escalation) || A.settled(agent);
  const start = Date.parse(agent.created_at);
  const end = settled ? Date.parse(escalation?.at ?? agent.updated_at) : now;
  const gateRounds = db.prepare(`
    SELECT COUNT(DISTINCT sha) AS n FROM tests
    WHERE agent = ? AND purpose = 'gate' AND json_extract(report, '$.status') IS NOT 'cancelled'
  `).get(agent.id).n;
  return {
    id: agent.id,
    createdAt: agent.created_at,
    rounds: turnStats?.rounds ?? null,
    turns: transcript ? turnCount(transcript) : turnStats?.rounds.reduce((total, count) => total + count, 0) ?? saved?.turns ?? null,
    tools: metrics?.tool_calls ?? null,
    rereads: metrics?.repeated_reads ?? null,
    streak: turnStats?.streak ?? null,
    cached,
    uncached: input == null || cached == null ? null : Math.max(0, input - cached),
    peak: metrics?.ctx_max ?? null,
    wall: Number.isFinite(end - start) ? Math.max(0, Math.round((end - start) / 1000)) : null,
    gateRounds,
    outcome: escalation ? 'escalated' : A.shown(agent),
    settled,
  };
}

function median(values) {
  const known = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (!known.length) return null;
  const mid = Math.floor(known.length / 2);
  return known.length % 2 ? known[mid] : (known[mid - 1] + known[mid]) / 2;
}

/** Metric medians per cohort and the local merge rate among settled tasks. */
export function localStatsSummary(tasks) {
  const cutoff = Date.parse(PI_HARNESS_MERGED_AT);
  return ['before', 'after'].map((period) => {
    const rows = tasks.filter(t => (Date.parse(t.createdAt) < cutoff) === (period === 'before'));
    const settled = rows.filter(t => t.settled);
    const medians = Object.fromEntries(['turns', 'tools', 'rereads', 'streak', 'cached', 'uncached', 'peak', 'gateRounds']
      .map(key => [key, median(rows.map(t => t[key]))]));
    medians.turnsPerRound = median(rows.flatMap(t => t.rounds ?? []));
    medians.wall = median(settled.map(t => t.wall));
    return { period, count: rows.length, settled: settled.length, merged: settled.filter(t => t.outcome === 'merged').length, medians };
  });
}

const number = (n) => n == null ? '?' : n.toLocaleString('en-US');
function metricsText(t, turnsPerRound) {
  return [
    `turns/round ${turnsPerRound} (${number(t.turns)} total)`,
    `tools ${number(t.tools)}`, `re-reads ${number(t.rereads)}`, `longest serial-read streak ${number(t.streak)}`,
    `input tokens ${number(t.cached)} cached / ${number(t.uncached)} uncached`, `peak context tokens ${number(t.peak)}`,
    `wall ${number(t.wall)} s`, `gate rounds ${number(t.gateRounds)}`,
  ].join(' · ');
}

export const localTaskLine = (t, { id = true } = {}) => (
  `${id ? `${t.id} · ` : ''}${metricsText(t, t.rounds?.join('/') ?? '?')} · ${t.outcome}`
);

export function localStatsText({ tasks, summary }) {
  return [
    ...(tasks.length ? tasks.map(t => localTaskLine(t)) : ['No local tasks.']),
    ...summary.map(({ period, count, settled, merged, medians }) => {
      const rate = settled ? `${number(Math.round(1000 * merged / settled) / 10)}% (${merged}/${settled})` : '?';
      const label = `Medians ${period} #127 (${count} tasks)`;
      return count ? `${label} · ${metricsText(medians, number(medians.turnsPerRound))} · merge rate ${rate}` : label;
    }),
  ].join('\n');
}
