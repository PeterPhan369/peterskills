#!/usr/bin/env node
// Polls the skills.sh security audit API and notifies the repo owner on GitHub
// whenever any skill receives a newer scan timestamp or changed risk level.
//
// Usage:
//   node scripts/check-skills-audit.mjs --dry-run
//   GITHUB_TOKEN=... GITHUB_REPOSITORY=owner/repo node scripts/check-skills-audit.mjs

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const AUDIT_API_BASE = 'https://add-skill.vercel.sh/audit';
const SKILL_BUCKETS = ['engineering', 'productivity', 'in-progress'];
const SCANNERS = ['snyk', 'socket', 'ath'];
const SCANNER_LABELS = {
  snyk: 'Snyk',
  socket: 'Socket',
  ath: 'Gen Agent Trust Hub',
};
const SCANNER_REPORT_SLUGS = {
  snyk: 'snyk',
  socket: 'socket',
  ath: 'agent-trust-hub',
};
const RISK_ORDER = {
  critical: 0,
  high: 1,
  medium: 2,
  low: 3,
  safe: 4,
  unknown: 5,
};
const STATE_PREFIX = '<!-- skills-audit-state: ';
const STATE_SUFFIX = ' -->';
export const TRACKER_ISSUE_TITLE = 'skills.sh security audit tracker';

export function collectSkillNames(repoRoot) {
  const names = new Set();
  for (const bucket of SKILL_BUCKETS) {
    const bucketDir = path.join(repoRoot, 'skills', bucket);
    if (!fs.existsSync(bucketDir)) continue;
    for (const entry of fs.readdirSync(bucketDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      if (fs.existsSync(path.join(bucketDir, entry.name, 'SKILL.md'))) {
        names.add(entry.name);
      }
    }
  }
  return [...names].sort();
}

export function normalizeAuditSnapshot(auditData, skillNames) {
  const snapshot = {};
  for (const skill of [...skillNames].sort()) {
    const raw = auditData?.[skill];
    if (!raw || typeof raw !== 'object') continue;
    const entry = {};
    for (const scanner of SCANNERS) {
      const scan = raw[scanner];
      if (!scan || typeof scan !== 'object') continue;
      const normalized = {
        risk: typeof scan.risk === 'string' ? scan.risk.toLowerCase() : 'unknown',
        analyzedAt: typeof scan.analyzedAt === 'string' ? scan.analyzedAt : null,
      };
      if (scanner === 'socket' && typeof scan.alerts === 'number') {
        normalized.alerts = scan.alerts;
      }
      entry[scanner] = normalized;
    }
    if (Object.keys(entry).length > 0) {
      snapshot[skill] = entry;
    }
  }
  return snapshot;
}

export function embedStateComment(snapshot) {
  const payload = JSON.stringify(snapshot).replace(/-->/g, '--\\u003e');
  return `${STATE_PREFIX}${payload}${STATE_SUFFIX}`;
}

export function extractSavedState(issueBody) {
  if (typeof issueBody !== 'string') return null;
  const start = issueBody.indexOf(STATE_PREFIX);
  if (start === -1) return null;
  const jsonStart = start + STATE_PREFIX.length;
  const end = issueBody.indexOf(STATE_SUFFIX, jsonStart);
  if (end === -1) return null;
  try {
    const parsed = JSON.parse(issueBody.slice(jsonStart, end));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

export function diffAuditSnapshots(previousState, currentState) {
  if (!previousState || typeof previousState !== 'object') {
    return { isInitial: true, changes: [] };
  }

  const changes = [];
  for (const skill of Object.keys(currentState).sort()) {
    const prevSkill = previousState[skill] ?? null;
    const currSkill = currentState[skill];
    for (const scanner of SCANNERS) {
      const curr = currSkill?.[scanner];
      if (!curr) continue;
      const prev = prevSkill?.[scanner] ?? null;

      const isNew = !prev;
      const timestampChanged = !isNew && prev.analyzedAt !== curr.analyzedAt;
      const riskChanged = !isNew && prev.risk !== curr.risk;
      const alertsChanged =
        !isNew && scanner === 'socket' && (prev.alerts ?? null) !== (curr.alerts ?? null);

      if (isNew || timestampChanged || riskChanged || alertsChanged) {
        changes.push({
          skill,
          scanner,
          previousRisk: prev ? prev.risk : 'unscanned',
          currentRisk: curr.risk,
          previousAnalyzedAt: prev ? prev.analyzedAt : null,
          currentAnalyzedAt: curr.analyzedAt,
          previousAlerts: prev?.alerts ?? null,
          currentAlerts: curr.alerts ?? null,
        });
      }
    }
  }

  return { isInitial: false, changes };
}

function reportUrl(source, skill, scanner) {
  const slug = SCANNER_REPORT_SLUGS[scanner] ?? scanner;
  return `https://skills.sh/${source}/${skill}/security/${slug}`;
}

function formatDate(iso) {
  if (!iso) return 'n/a';
  const match = String(iso).match(/^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2})/);
  return match ? `${match[1]}Z` : String(iso);
}

function highestRiskForSkill(entry) {
  let worst = 'safe';
  for (const scanner of SCANNERS) {
    const risk = entry?.[scanner]?.risk ?? 'unknown';
    if ((RISK_ORDER[risk] ?? 5) < (RISK_ORDER[worst] ?? 5)) {
      worst = risk;
    }
  }
  return worst;
}

function renderSkillRow(source, skill, entry) {
  const snyk = entry.snyk
    ? `[${entry.snyk.risk}](${reportUrl(source, skill, 'snyk')}) (${formatDate(entry.snyk.analyzedAt)})`
    : 'n/a';
  const socket = entry.socket
    ? `[${entry.socket.risk}](${reportUrl(source, skill, 'socket')}) (${entry.socket.alerts ?? 0} alerts)`
    : 'n/a';
  const ath = entry.ath
    ? `[${entry.ath.risk}](${reportUrl(source, skill, 'ath')})`
    : 'n/a';
  return `| \`${skill}\` | ${snyk} | ${socket} | ${ath} |`;
}

export function renderIssueBody(source, snapshot, checkedAt, notifyUser = null) {
  const skills = Object.keys(snapshot).sort();
  const flagged = [];
  const clean = [];

  for (const skill of skills) {
    const worst = highestRiskForSkill(snapshot[skill]);
    if (worst === 'critical' || worst === 'high' || worst === 'medium') {
      flagged.push(skill);
    } else {
      clean.push(skill);
    }
  }

  flagged.sort((a, b) => {
    const diff =
      (RISK_ORDER[highestRiskForSkill(snapshot[a])] ?? 5) -
      (RISK_ORDER[highestRiskForSkill(snapshot[b])] ?? 5);
    return diff !== 0 ? diff : a.localeCompare(b);
  });

  const lines = [];
  if (notifyUser) {
    lines.push(
      `@${notifyUser} Automated \`skills.sh\` security audit tracking is now active for \`${source}\`. Future scan updates will post a comment here to trigger a GitHub notification.`
    );
    lines.push('');
  }

  lines.push(
    `Tracks the latest \`skills.sh\` security audits (Snyk, Socket, and Gen Agent Trust Hub) for \`${source}\`.`
  );
  lines.push('');
  lines.push(`- **Last checked**: \`${formatDate(checkedAt)}\``);
  lines.push(`- **Skills tracked**: ${skills.length} (${flagged.length} with medium/high/critical notices, ${clean.length} safe/low)`);
  lines.push(`- **Overview**: https://skills.sh/${source}`);
  lines.push('');

  if (flagged.length > 0) {
    lines.push('### Skills with medium, high, or critical notices');
    lines.push('');
    lines.push('| Skill | Snyk | Socket | Gen Agent Trust Hub |');
    lines.push('| --- | --- | --- | --- |');
    for (const skill of flagged) {
      lines.push(renderSkillRow(source, skill, snapshot[skill]));
    }
    lines.push('');
  }

  lines.push(`<details><summary>Safe / low-risk skills (${clean.length})</summary>`);
  lines.push('');
  lines.push('| Skill | Snyk | Socket | Gen Agent Trust Hub |');
  lines.push('| --- | --- | --- | --- |');
  for (const skill of clean) {
    lines.push(renderSkillRow(source, skill, snapshot[skill]));
  }
  lines.push('');
  lines.push('</details>');
  lines.push('');
  lines.push(embedStateComment(snapshot));

  return lines.join('\n');
}

export function renderChangeComment(source, ownerToNotify, changes, checkedAt) {
  const uniqueSkills = new Set(changes.map((c) => c.skill));
  const lines = [
    `@${ownerToNotify} New \`skills.sh\` security scan detected for **${uniqueSkills.size} skill(s)** (checked \`${formatDate(checkedAt)}\`).`,
    '',
    '| Skill | Scanner | Previous | Latest | Report |',
    '| --- | --- | --- | --- | --- |',
  ];

  const sorted = [...changes].sort((a, b) => {
    const riskDiff = (RISK_ORDER[a.currentRisk] ?? 5) - (RISK_ORDER[b.currentRisk] ?? 5);
    if (riskDiff !== 0) return riskDiff;
    const skillDiff = a.skill.localeCompare(b.skill);
    return skillDiff !== 0 ? skillDiff : a.scanner.localeCompare(b.scanner);
  });

  for (const change of sorted) {
    const label = SCANNER_LABELS[change.scanner] ?? change.scanner;
    const prev = change.previousAnalyzedAt
      ? `\`${change.previousRisk}\` (${formatDate(change.previousAnalyzedAt)})`
      : `\`${change.previousRisk}\``;
    const curr = `\`${change.currentRisk}\` (${formatDate(change.currentAnalyzedAt)})`;
    const link = `[View](${reportUrl(source, change.skill, change.scanner)})`;
    lines.push(`| \`${change.skill}\` | ${label} | ${prev} | ${curr} | ${link} |`);
  }

  lines.push('');
  lines.push(`Repo overview: https://skills.sh/${source}`);
  return lines.join('\n');
}

async function fetchAuditData(source, skillNames) {
  const merged = {};
  const chunkSize = 40;
  for (let i = 0; i < skillNames.length; i += chunkSize) {
    const chunk = skillNames.slice(i, i + chunkSize);
    const url = `${AUDIT_API_BASE}?source=${encodeURIComponent(source)}&skills=${encodeURIComponent(chunk.join(','))}`;
    const response = await fetch(url, {
      headers: { Accept: 'application/json', 'User-Agent': 'peterskills-audit-monitor/1.0' },
    });
    if (!response.ok) {
      throw new Error(`skills.sh audit API returned HTTP ${response.status} for ${url}`);
    }
    const data = await response.json();
    Object.assign(merged, data);
  }
  return merged;
}

async function githubRequest(token, endpoint, options = {}) {
  const response = await fetch(`https://api.github.com${endpoint}`, {
    ...options,
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${token}`,
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'peterskills-audit-monitor/1.0',
      ...(options.body ? { 'Content-Type': 'application/json' } : {}),
      ...options.headers,
    },
  });
  if (!response.ok) {
    const text = await response.text();
    throw new Error(`GitHub API ${options.method ?? 'GET'} ${endpoint} failed (${response.status}): ${text}`);
  }
  return response.json();
}

async function findTrackerIssue(token, owner, repo) {
  for (let page = 1; page <= 5; page += 1) {
    const issues = await githubRequest(
      token,
      `/repos/${owner}/${repo}/issues?state=open&per_page=100&page=${page}`
    );
    if (!Array.isArray(issues) || issues.length === 0) break;
    const match = issues.find(
      (issue) =>
        !issue.pull_request &&
        issue.title === TRACKER_ISSUE_TITLE &&
        (issue.body?.includes(STATE_PREFIX) || issue.user?.login === 'github-actions[bot]')
    );
    if (match) return match;
    if (issues.length < 100) break;
  }
  return null;
}

function resolveRepository(repoRoot) {
  if (process.env.GITHUB_REPOSITORY) {
    return process.env.GITHUB_REPOSITORY;
  }
  const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
  const url = typeof pkg.repository === 'string' ? pkg.repository : pkg.repository?.url ?? '';
  const match = url.match(/github\.com[:/]([^/]+\/[^/.]+)(?:\.git)?$/i);
  if (!match) {
    throw new Error('Could not determine GitHub repository from GITHUB_REPOSITORY or package.json');
  }
  return match[1];
}

async function main() {
  const dryRun = process.argv.includes('--dry-run');
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const source = process.env.SKILLS_AUDIT_SOURCE || resolveRepository(repoRoot);
  const [owner, repo] = source.split('/');
  const notifyUser = process.env.SKILLS_AUDIT_NOTIFY_USER || owner;
  const now = new Date().toISOString();

  const skillNames = collectSkillNames(repoRoot);
  if (skillNames.length === 0) {
    throw new Error('No skills found under skills/engineering, skills/productivity, or skills/in-progress');
  }

  const rawAudit = await fetchAuditData(source, skillNames);
  const currentState = normalizeAuditSnapshot(rawAudit, skillNames);

  if (dryRun) {
    const count = Object.keys(currentState).length;
    console.log(`Checked ${count}/${skillNames.length} skills on skills.sh for ${source} at ${formatDate(now)}.`);
    for (const skill of Object.keys(currentState).sort()) {
      const snyk = currentState[skill].snyk;
      if (snyk && !['safe', 'low'].includes(snyk.risk)) {
        console.log(`- ${skill}: snyk=${snyk.risk} (${formatDate(snyk.analyzedAt)})`);
      }
    }
    return;
  }

  const token = process.env.GITHUB_TOKEN;
  if (!token) {
    throw new Error('GITHUB_TOKEN is required unless running with --dry-run');
  }

  const existing = await findTrackerIssue(token, owner, repo);
  if (!existing) {
    const created = await githubRequest(token, `/repos/${owner}/${repo}/issues`, {
      method: 'POST',
      body: JSON.stringify({
        title: TRACKER_ISSUE_TITLE,
        body: renderIssueBody(source, currentState, now, notifyUser),
        assignees: [notifyUser],
      }),
    });
    console.log(`Created tracking issue #${created.number}: ${created.html_url}`);
    return;
  }

  const previousState = extractSavedState(existing.body);
  const { isInitial, changes } = diffAuditSnapshots(previousState, currentState);

  if (!isInitial && changes.length === 0) {
    console.log(`No new skills.sh scans detected (tracking issue #${existing.number}).`);
    return;
  }

  // Post the notification comment first so a transient failure never advances saved state silently.
  if (changes.length > 0) {
    const comment = await githubRequest(
      token,
      `/repos/${owner}/${repo}/issues/${existing.number}/comments`,
      {
        method: 'POST',
        body: JSON.stringify({
          body: renderChangeComment(source, notifyUser, changes, now),
        }),
      }
    );
    console.log(`Posted scan update notification (${changes.length} change(s)): ${comment.html_url}`);
  }

  await githubRequest(token, `/repos/${owner}/${repo}/issues/${existing.number}`, {
    method: 'PATCH',
    body: JSON.stringify({
      body: renderIssueBody(source, currentState, now),
    }),
  });
  console.log(`Updated tracking issue #${existing.number} snapshot.`);
}

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isDirectRun) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
