import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const usage = 'node scripts/contrib-report.mjs OWNER/REPO START_ISO END_ISO members.json [ref=main]';
// members.json: [{"role":"A","login":"github-login","emails":["author@example.org"]}, ...]
// Dates bound a half-open interval. Count non-merge commits reachable from the integration ref.
function register(members) {
  const byEmail = new Map();
  const byLogin = new Map();
  for (const { role, login, emails } of members) {
    if (!/^[A-F]$/.test(role) || !login || !Array.isArray(emails) || !emails.length) {
      throw new Error('Each role needs a verified GitHub login and at least one Git author email.');
    }
    const key = login.toLowerCase();
    if (byLogin.has(key)) throw new Error('Duplicate GitHub login');
    byLogin.set(key, role);
    for (const email of emails) {
      const normalized = email.trim().toLowerCase();
      if (!normalized || byEmail.has(normalized)) throw new Error('Empty or duplicate Git email');
      byEmail.set(normalized, role);
    }
  }
  if ([...byLogin.values()].sort().join('') !== 'ABCDEF') throw new Error('Expected roles A through F.');
  return { byEmail, byLogin };
}

function gitCounts(ref, within, byEmail, rows) {
  const sha = execFileSync('git', ['rev-parse', '--verify', '--end-of-options', ref + '^{commit}'], { encoding: 'utf8' }).trim();
  const log = execFileSync('git', ['log', '--no-merges', '--numstat', '--format=%x1e%ct%x09%aE', sha], {
    encoding: 'utf8', maxBuffer: 128 * 1024 * 1024,
  });
  let unmappedCommits = 0;
  for (const entry of log.split('\x1e').filter(Boolean)) {
    const [header, ...stats] = entry.split('\n');
    const [time, email] = header.split('\t');
    if (!within(Number(time) * 1000)) continue;
    const role = byEmail.get(email.toLowerCase());
    if (!role) { unmappedCommits++; continue; }
    const row = rows[role];
    row.commits++;
    for (const line of stats.filter(Boolean)) {
      const [added, deleted] = line.split('\t');
      if (added === '-' && deleted === '-') { row.binaryChanges++; continue; }
      if (!/^\d+$/.test(added) || !/^\d+$/.test(deleted)) throw new Error('Invalid numstat');
      row.added += Number(added);
      row.deleted += Number(deleted);
    }
  }
  return { sha, unmappedCommits };
}

async function* pages(endpoint, request) {
  for (let page = 1; ; page++) {
    const url = new URL(endpoint);
    url.searchParams.set('per_page', '100');
    url.searchParams.set('page', String(page));
    const headers = { Accept: 'application/vnd.github+json' };
    if (process.env.GITHUB_TOKEN) headers.Authorization = 'Bearer ' + process.env.GITHUB_TOKEN;
    const response = await request(url, { headers });
    if (!response.ok) throw new Error('GitHub HTTP ' + response.status);
    const items = await response.json();
    if (!Array.isArray(items)) throw new Error('GitHub returned no collection');
    yield* items;
    if (items.length < 100) return;
  }
}

async function githubCounts(repo, start, within, byLogin, request) {
  const result = Object.fromEntries([...byLogin.values()].map(role => [role, { opened: 0, merged: 0, reviewedPRs: 0, reviews: 0 }]));
  const endpoint = 'https://api.github.com/repos/' + repo + '/pulls';
  for await (const pr of pages(endpoint + '?state=all&sort=updated&direction=desc', request)) {
    if (Date.parse(pr.updated_at) < start) break;
    const author = pr.user.login.toLowerCase();
    const row = result[byLogin.get(author)];
    if (row && within(Date.parse(pr.created_at))) row.opened++;
    if (row && pr.merged_at && within(Date.parse(pr.merged_at))) row.merged++;
    const seen = new Set();
    for await (const review of pages(endpoint + '/' + pr.number + '/reviews', request)) {
      const login = review.user?.login.toLowerCase();
      const role = byLogin.get(login);
      if (!role || login === author || !within(Date.parse(review.submitted_at))) continue;
      result[role].reviews++;
      seen.add(role);
    }
    for (const role of seen) result[role].reviewedPRs++;
  }
  return result;
}

export async function report({ repo, from, until, members, ref = 'main', request = fetch }) {
  const start = Date.parse(from);
  const end = Date.parse(until);
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo) || !(start < end)) throw new Error(usage);
  const within = time => start <= time && time < end;
  const { byLogin, byEmail } = register(members);
  const rows = Object.fromEntries([...byLogin.values()].map(role => [role, { commits: 0, added: 0, deleted: 0, binaryChanges: 0 }]));
  const git = gitCounts(ref, within, byEmail, rows);
  const github = await githubCounts(repo, start, within, byLogin, request);
  for (const role of byLogin.values()) Object.assign(rows[role], github[role]);
  return { repo, from, until, ref, ...git, rows };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [repo, from, until, file, ref] = process.argv.slice(2);
  if (!file) throw new Error(usage);
  const members = JSON.parse(readFileSync(file, 'utf8'));
  console.log(JSON.stringify(await report({ repo, from, until, members, ref }), null, 2));
}
