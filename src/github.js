'use strict';
// The few GitHub calls the action makes, plus workflow commands. No toolkit dependency.
const fs = require('node:fs');
const os = require('node:os');
const crypto = require('node:crypto');

const input = (name) => (process.env['INPUT_' + name.replace(/ /g, '_').toUpperCase()] || '').trim();
const escape = (text) => String(text).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
const command = (name, text) => process.stdout.write(`::${name}::${escape(text)}${os.EOL}`);

function fileCommand(variable, name, value) {
  const file = process.env[variable];
  if (!file) return;
  const delimiter = 'pgsb_' + crypto.randomUUID();
  fs.appendFileSync(file, `${name}<<${delimiter}${os.EOL}${value}${os.EOL}${delimiter}${os.EOL}`);
}

const core = {
  input,
  notice: (text) => command('notice', text),
  warning: (text) => command('warning', text),
  error: (text) => command('error', text),
  info: (text) => process.stdout.write(text + os.EOL),
  mask: (text) => text && command('add-mask', text),
  group: (title) => command('group', title),
  endGroup: () => command('endgroup', ''),
  output: (name, value) => fileCommand('GITHUB_OUTPUT', name, value),
  exportVariable: (name, value) => fileCommand('GITHUB_ENV', name, value),
  saveState: (name, value) => fileCommand('GITHUB_STATE', name, value),
  state: (name) => process.env['STATE_' + name] || '',
  summary: (markdown) => process.env.GITHUB_STEP_SUMMARY && fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, markdown + os.EOL),
};

function event() {
  try {
    return JSON.parse(fs.readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'));
  } catch {
    return {};
  }
}

async function github(token, method, path, body) {
  const response = await fetch((process.env.GITHUB_API_URL || 'https://api.github.com') + path, {
    method,
    headers: {
      Authorization: 'Bearer ' + token,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'pgsandbox-action',
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(20000),
  });
  if (!response.ok) throw new Error(`GitHub answered HTTP ${response.status} for ${method} ${path.split('?')[0]}`);
  return response.status === 204 ? null : response.json();
}

/** Create the report comment or update the one this job posted earlier. Returns its id. */
async function upsertComment(token, repo, pull, marker, body, known) {
  const text = `${marker}\n${body}`;
  if (!known) {
    for (let page = 1; page <= 5 && !known; page++) {
      const comments = await github(token, 'GET', `/repos/${repo}/issues/${pull}/comments?per_page=100&page=${page}`);
      known = comments.find((comment) => comment.body && comment.body.startsWith(marker))?.id;
      if (comments.length < 100) break;
    }
  }
  if (known) {
    await github(token, 'PATCH', `/repos/${repo}/issues/comments/${known}`, { body: text });
    return known;
  }
  return (await github(token, 'POST', `/repos/${repo}/issues/${pull}/comments`, { body: text })).id;
}

/** Whether an earlier step of this job failed. Unknown (null) without `actions: read`. */
async function jobFailed(token, repo) {
  try {
    const run = process.env.GITHUB_RUN_ID;
    const attempt = process.env.GITHUB_RUN_ATTEMPT || '1';
    const data = await github(token, 'GET', `/repos/${repo}/actions/runs/${run}/attempts/${attempt}/jobs?per_page=100`);
    const jobs = data.jobs.filter((job) => job.runner_name === process.env.RUNNER_NAME && job.status === 'in_progress');
    if (jobs.length !== 1) return null;
    return jobs[0].steps.some((step) => step.conclusion === 'failure');
  } catch {
    return null;
  }
}

module.exports = { core, event, github, upsertComment, jobFailed };
