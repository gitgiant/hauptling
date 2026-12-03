import { test } from 'node:test';
import assert from 'node:assert/strict';
import { shortId, modelEffort, branchLabel, billingLabel, costLine, kfmt, money } from '../web/dashboard/facts.js';

test('shortId: suffix after the last underscore, fallback to full id', () => {
  assert.equal(shortId('agy_gemini-4-neon-high_7997b'), '7997b');
  assert.equal(shortId('claude_sonnet-5-5_abc12'), 'abc12');
  assert.equal(shortId('a_b_c_tail'), 'tail');
  assert.equal(shortId('plain'), 'plain');
  assert.equal(shortId('trailing_'), 'trailing_');
  assert.equal(shortId(''), '');
  assert.equal(shortId(null), '');
});

test('modelEffort: model and effort once without repeating the vendor name', () => {
  assert.equal(modelEffort({ vendor: 'agy', model: 'gemini-4-neon-high' }), 'gemini 4 neon · high');
  assert.equal(modelEffort({ vendor: 'agy', model: 'gemini-3.8-flash-medium' }), 'gemini 3.8 flash · medium');
  assert.equal(modelEffort({ vendor: 'agy', model: 'gemini-4-neon-low' }), 'gemini 4 neon · low');
  assert.equal(modelEffort({ vendor: 'agy', model: 'claude-sonnet-5-5-medium' }), 'claude sonnet 5 5 · medium', 'claude on agy keeps claude');
  assert.equal(modelEffort({ vendor: 'claude', model: 'claude-sonnet-5-5', effort: 'medium' }), 'sonnet 5 5 · medium', 'strips matching vendor prefix');
  assert.equal(modelEffort({ vendor: 'claude', model: 'opus-5-5', effort: 'high' }), 'opus 5 5 · high');
  assert.equal(modelEffort({ vendor: 'codex', model: 'gpt-6.2-sol' }), 'gpt 6.2 sol');
  assert.equal(modelEffort({ vendor: 'agy', model: 'gemini-4-neon-high', effort: 'medium' }), 'gemini 4 neon · medium', 'explicit effort wins without duplicating suffix');
  assert.equal(modelEffort({ vendor: 'local', model: 'local/qwen3-coder' }), 'qwen3 coder');
  assert.equal(modelEffort({ vendor: 'claude', model: null, effort: 'low' }), 'low');
  assert.equal(modelEffort({}), '');
});

test('branchLabel: hides default hl/<id> branch and default base (main/master or default_branch)', () => {
  const id = 'agy_gemini-4-neon-high_7997b';
  assert.equal(branchLabel({ id, branch: `hl/${id}`, base: 'main' }), null);
  assert.equal(branchLabel({ id, branch: `hl/${id}`, base: 'master' }), null);
  assert.equal(branchLabel({ id, branch: 'feat/custom', base: 'main' }), 'feat/custom');
  assert.equal(branchLabel({ id, branch: `hl/${id}`, base: 'release/v2' }), '→ release/v2');
  assert.equal(branchLabel({ id, branch: 'feat/custom', base: 'release/v2' }), 'feat/custom → release/v2');
  assert.equal(branchLabel({ id, branch: `hl/${id}`, base: 'develop', default_branch: 'develop' }), null);
  assert.equal(branchLabel({ id, branch: `hl/${id}`, base: 'main', default_branch: 'develop' }), '→ main');
  assert.equal(branchLabel({ id }), null);
});

test('billingLabel: shown only for api', () => {
  assert.equal(billingLabel({ billing: 'api' }), 'API');
  assert.equal(billingLabel({ billing: 'plan' }), null);
  assert.equal(billingLabel({ billing: null }), null);
  assert.equal(billingLabel({}), null);
});

test('costLine: merges live usage with spend windows and omits 0 test rounds', () => {
  const usage = { context_pct: 12.2, cost_usd: 0.71, cost_estimated: true, tokens_in: 125000, tokens_out: 23000 };
  const spend = '125k in/23k out tok · ~$0.71 · week +1 · 5h +5 · 0 test rounds';
  assert.equal(costLine({ usage, spend }), 'context 12% · ~$0.71 · 125k in / 23k out · week +1 · 5h +5');

  const spendRounds = '125k in/23k out tok · ~$0.71 · week +1 · 5h +5 · 2 test rounds';
  assert.equal(costLine({ usage, spend: spendRounds }), 'context 12% · ~$0.71 · 125k in / 23k out · week +1 · 5h +5 · 2 test rounds');

  // Only live usage
  assert.equal(costLine({ usage, spend: null }), 'context 12% · ~$0.71 · 125k in / 23k out');
  assert.equal(costLine({ usage: { tokens_in: 125000, tokens_out: 23000 }, spend: null }), '125k in / 23k out');

  // Only spend line
  assert.equal(costLine({ usage: null, spend: 'week +1 · 5h +5 · 0 test rounds' }), 'week +1 · 5h +5');
  assert.equal(costLine({ usage: null, spend: '1.6M in (1.4M cached)/5k out tok · $1.20 · week +2 · 1 test round' }), '$1.20 · 1.6M in (1.4M cached) / 5k out · week +2 · 1 test round');
  assert.equal(costLine({ usage: null, spend: '0 test rounds' }), null);
  assert.equal(costLine({ usage: null, spend: null }), null);
});

test('costLine: own-share values replace window parts', () => {
  const usage = { context_pct: 12.2, cost_usd: 0.71, cost_estimated: true, tokens_in: 125000, tokens_out: 23000 };
  // Own-share overrides spend windows
  const spend = '125k in/23k out tok · ~$0.71 · week +99 · 5h +99 · 1 test round';
  assert.equal(costLine({ usage, spend, points5h: 5, pointsWeek: 2 }), 'context 12% · ~$0.71 · 125k in / 23k out · week +2 (own share) · 5h +5 (own share) · 1 test round');

  // Only 5h own-share
  assert.equal(costLine({ usage, spend, points5h: 3 }), 'context 12% · ~$0.71 · 125k in / 23k out · 5h +3 (own share) · 1 test round');

  // Only week own-share
  assert.equal(costLine({ usage, spend, pointsWeek: 4 }), 'context 12% · ~$0.71 · 125k in / 23k out · week +4 (own share) · 1 test round');

  // No own-share: falls back to spend windows
  assert.equal(costLine({ usage, spend }), 'context 12% · ~$0.71 · 125k in / 23k out · week +99 · 5h +99 · 1 test round');

  // Null own-share values: treated as absent, falls back to spend windows
  assert.equal(costLine({ usage, spend, points5h: null, pointsWeek: null }), 'context 12% · ~$0.71 · 125k in / 23k out · week +99 · 5h +99 · 1 test round');

  // Fractional values are rounded
  assert.equal(costLine({ usage: null, spend: null, points5h: 3.7, pointsWeek: 12.1 }), 'week +12 (own share) · 5h +4 (own share)');

  // No spend, no windows: just own-share
  assert.equal(costLine({ usage: null, spend: null, points5h: 7 }), '5h +7 (own share)');
});

test('kfmt and money helpers', () => {
  assert.equal(kfmt(1600000), '1.6M');
  assert.equal(kfmt(125000), '125k');
  assert.equal(kfmt(500), '500');
  assert.equal(kfmt(null), '?');
  assert.equal(money(0.71, true), '~$0.71');
  assert.equal(money(1.5, false), '$1.50');
  assert.equal(money(null, false), null);
});
