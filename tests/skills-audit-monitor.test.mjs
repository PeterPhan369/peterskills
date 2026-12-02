import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  collectSkillNames,
  diffAuditSnapshots,
  embedStateComment,
  extractSavedState,
  normalizeAuditSnapshot,
  renderChangeComment,
  renderIssueBody,
} from '../scripts/check-skills-audit.mjs';

const WORKFLOW_PATH = path.resolve('.github/workflows/skills-audit-notify.yml');
const SCRIPT_PATH = path.resolve('scripts/check-skills-audit.mjs');

test('skills-audit-monitor: collectSkillNames finds engineering, productivity, and in-progress skills sorted without misc/deprecated', () => {
  const names = collectSkillNames(path.resolve('.'));
  assert.ok(names.includes('ask-matt'), 'must include promoted engineering skill ask-matt');
  assert.ok(names.includes('improve-codebase-architecture'), 'must include improve-codebase-architecture');
  assert.ok(names.includes('grill-me'), 'must include promoted productivity skill grill-me');
  assert.ok(names.includes('chief-of-staff'), 'must include in-progress skill chief-of-staff');
  assert.ok(!names.includes('deprecated'), 'must not include bucket directories');

  const sorted = [...names].sort();
  assert.deepStrictEqual(names, sorted, 'skill names must be sorted alphabetically');
  assert.strictEqual(new Set(names).size, names.length, 'skill names must be deduplicated');
});

test('skills-audit-monitor: embedStateComment and extractSavedState round-trip state cleanly', () => {
  const snapshot = normalizeAuditSnapshot(
    {
      'improve-codebase-architecture': {
        ath: { risk: 'safe', analyzedAt: '2026-11-26T08:18:05.288Z' },
        socket: { risk: 'safe', alerts: 0, score: 90, analyzedAt: '2026-11-26T08:18:22.806Z' },
        snyk: { risk: 'critical', analyzedAt: '2026-11-26T08:17:53.714146+00:00' },
      },
    },
    ['improve-codebase-architecture']
  );

  const body = renderIssueBody('PeterPhan369/peterskills', snapshot, '2026-12-02T08:50:00.000Z');
  assert.ok(!body.includes('\u2014'), 'issue body must contain zero em-dashes');
  assert.ok(body.includes(embedStateComment(snapshot)), 'issue body must embed state comment');

  const parsed = extractSavedState(body);
  assert.deepStrictEqual(parsed, snapshot, 'extracted state must match embedded snapshot');
  assert.strictEqual(extractSavedState('Plain issue body with no state'), null, 'missing marker returns null');
  assert.strictEqual(
    extractSavedState('<!-- skills-audit-state: {not valid json -->'),
    null,
    'corrupted JSON marker returns null safely'
  );
});

test('skills-audit-monitor: diffAuditSnapshots reports zero changes when timestamps and risks match', () => {
  const prev = normalizeAuditSnapshot(
    {
      'improve-codebase-architecture': {
        ath: { risk: 'safe', analyzedAt: '2026-11-26T08:18:05.288Z' },
        socket: { risk: 'safe', alerts: 0, analyzedAt: '2026-11-26T08:18:22.806Z' },
        snyk: { risk: 'critical', analyzedAt: '2026-11-26T08:17:53.714146+00:00' },
      },
    },
    ['improve-codebase-architecture']
  );

  const curr = structuredClone(prev);
  const diff = diffAuditSnapshots(prev, curr);
  assert.strictEqual(diff.isInitial, false);
  assert.deepStrictEqual(diff.changes, []);
});

test('skills-audit-monitor: diffAuditSnapshots detects new scan timestamp, risk change, and newly indexed skills', () => {
  const prev = normalizeAuditSnapshot(
    {
      'improve-codebase-architecture': {
        ath: { risk: 'safe', analyzedAt: '2026-11-26T08:18:05.288Z' },
        socket: { risk: 'safe', alerts: 0, analyzedAt: '2026-11-26T08:18:22.806Z' },
        snyk: { risk: 'critical', analyzedAt: '2026-11-26T08:17:53.714146+00:00' },
      },
    },
    ['improve-codebase-architecture']
  );

  const curr = normalizeAuditSnapshot(
    {
      'improve-codebase-architecture': {
        ath: { risk: 'safe', analyzedAt: '2026-11-26T08:18:05.288Z' },
        socket: { risk: 'safe', alerts: 0, analyzedAt: '2026-11-26T08:18:22.806Z' },
        snyk: { risk: 'medium', analyzedAt: '2026-12-02T09:15:00.000000+00:00' },
      },
      'new-skill': {
        ath: { risk: 'safe', analyzedAt: '2026-12-02T09:15:05.000Z' },
        socket: { risk: 'safe', alerts: 0, analyzedAt: '2026-12-02T09:15:06.000Z' },
        snyk: { risk: 'low', analyzedAt: '2026-12-02T09:15:07.000Z' },
      },
    },
    ['improve-codebase-architecture', 'new-skill']
  );

  const diff = diffAuditSnapshots(prev, curr);
  assert.strictEqual(diff.isInitial, false);
  assert.strictEqual(diff.changes.length, 4, 'must report snyk update + 3 scanners for newly indexed skill');

  const archSnyk = diff.changes.find(
    (c) => c.skill === 'improve-codebase-architecture' && c.scanner === 'snyk'
  );
  assert.ok(archSnyk, 'must include improve-codebase-architecture snyk change');
  assert.strictEqual(archSnyk.previousRisk, 'critical');
  assert.strictEqual(archSnyk.currentRisk, 'medium');
  assert.strictEqual(archSnyk.currentAnalyzedAt, '2026-12-02T09:15:00.000000+00:00');

  const comment = renderChangeComment(
    'PeterPhan369/peterskills',
    'PeterPhan369',
    diff.changes,
    '2026-12-02T09:20:00.000Z'
  );
  assert.ok(comment.includes('@PeterPhan369'), 'change comment must mention repo owner to trigger GitHub notification');
  assert.ok(
    comment.includes('https://skills.sh/PeterPhan369/peterskills/improve-codebase-architecture/security/snyk'),
    'change comment must link directly to skills.sh Snyk report'
  );
  assert.ok(comment.includes('critical'), 'comment must show previous risk');
  assert.ok(comment.includes('medium'), 'comment must show updated risk');
  assert.ok(!comment.includes('\u2014'), 'change comment must contain zero em-dashes');
});

test('skills-audit-monitor: GitHub Actions workflow is scheduled, dispatchable, least-privilege, and em-dash free', () => {
  assert.ok(fs.existsSync(WORKFLOW_PATH), '.github/workflows/skills-audit-notify.yml must exist');
  assert.ok(fs.existsSync(SCRIPT_PATH), 'scripts/check-skills-audit.mjs must exist');

  const workflow = fs.readFileSync(WORKFLOW_PATH, 'utf8');
  const script = fs.readFileSync(SCRIPT_PATH, 'utf8');

  assert.match(workflow, /schedule:/, 'workflow must run on a cron schedule');
  assert.match(workflow, /workflow_dispatch:/, 'workflow must allow manual trigger');
  assert.match(workflow, /concurrency:/, 'workflow must configure concurrency to avoid duplicate notifications');
  assert.match(workflow, /issues:\s*write/, 'workflow must request issues: write permission');
  assert.match(workflow, /contents:\s*read/, 'workflow must request contents: read permission');
  assert.match(workflow, /scripts\/check-skills-audit\.mjs/, 'workflow must execute scripts/check-skills-audit.mjs');

  assert.ok(!workflow.includes('\u2014'), 'workflow must contain zero em-dashes');
  assert.ok(!script.includes('\u2014'), 'script must contain zero em-dashes');
});
