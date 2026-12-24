'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { client, createWithRetry, sleep } = require('./api');
const { core, event, upsertComment } = require('./github');
const { EMPTY, diff, report } = require('./diff');

const NAME = /^[a-z][a-z0-9_-]{0,47}$/;

/** `Acme/My.Shop` → `my-shop-main`: a valid template name derived from the repository. */
function defaultTemplate(repository) {
  let base = (repository.split('/').pop() || 'app').toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '');
  if (!/^[a-z]/.test(base)) base = 'db-' + base;
  return base.slice(0, 43).replace(/-+$/, '') + '-main';
}

/** What listings show for this database, ending in the run so later runs can tell theirs apart. */
function labelFor(env, pull) {
  const run = `${env.GITHUB_RUN_ID || '0'}.${env.GITHUB_RUN_ATTEMPT || '1'}`;
  const where = pull ? `#${pull}` : `@${(env.GITHUB_REF_NAME || '').slice(0, 20)}`;
  const clean = (text) => text.replace(/[^A-Za-z0-9 ._/#:@-]/g, '-');
  const head = clean(`${env.GITHUB_REPOSITORY || 'local'}${where} ${env.GITHUB_JOB || 'job'}`).slice(0, 79 - run.length);
  return `${head} ${run}`;
}

const choice = (value, automatic) => (value === 'true' ? true : value === 'false' ? false : automatic);

function startTunnel(config) {
  const child = spawn(process.execPath, [path.join(__dirname, 'tunnel.js')], {
    detached: true,
    stdio: ['pipe', 'ignore', 'ignore'],
    env: { PATH: process.env.PATH || '' }, // nothing from this step's environment, least of all the API key
  });
  child.stdin.end(JSON.stringify(config));
  child.unref();
  return child.pid;
}

async function waitForPort(file) {
  for (let i = 0; i < 100; i++) {
    if (fs.existsSync(file)) return Number(fs.readFileSync(file, 'utf8'));
    await sleep(50);
  }
  throw new Error('The local tunnel did not start.');
}

function runCommand(name, script, env, cwd) {
  core.group(`${name}: ${script.split('\n')[0]}`);
  const started = Date.now();
  const result = spawnSync('bash', ['-eo', 'pipefail', '-c', script], { stdio: 'inherit', env, cwd: cwd || undefined });
  core.endGroup();
  const code = result.status === null ? 1 : result.status;
  return { name, ok: code === 0, code, ms: Date.now() - started };
}

async function main() {
  const env = process.env;
  const payload = event();
  const pull = payload.pull_request ? payload.pull_request.number : null;
  const key = core.input('api-key');
  if (!key) {
    const fork = payload.pull_request && payload.pull_request.head.repo?.full_name !== env.GITHUB_REPOSITORY;
    if (fork || env.GITHUB_ACTOR === 'dependabot[bot]') {
      core.notice('PGSandbox skipped: secrets are not available to pull requests from forks or Dependabot. Check `steps.<id>.outputs.skipped` to skip dependent steps.');
      core.output('skipped', 'true');
      return;
    }
    throw new Error('Set the api-key input, for example `api-key: ${{ secrets.PGSANDBOX_API_KEY }}`. Create a key in PGSandbox Settings.');
  }
  core.mask(key);
  core.output('skipped', 'false');

  const site = core.input('api-url') || 'https://pgsandbox.dev';
  const account = client(site, key);
  const template = core.input('template') || defaultTemplate(env.GITHUB_REPOSITORY || 'app');
  if (!NAME.test(template)) throw new Error(`Template name "${template}" must be a lowercase letter followed by up to 47 lowercase letters, digits, hyphens or underscores.`);
  const ttl = Math.min(180, Math.max(1, Number(core.input('ttl-minutes')) || 30));
  const defaultBranch = payload.repository?.default_branch;
  const willSave = choice(core.input('save-template'), env.GITHUB_EVENT_NAME === 'push' && !!defaultBranch && env.GITHUB_REF === `refs/heads/${defaultBranch}`);
  const label = labelFor(env, pull);

  // A database an earlier run of this job kept for the same pull request gives its slot back:
  // that run is superseded. Runs on branches are left alone, since two pushes can be in flight.
  const mine = label.slice(0, label.lastIndexOf(' ') + 1);
  const { sandboxes } = pull ? await account.get('/sandboxes') : { sandboxes: [] };
  for (const old of sandboxes) {
    if (old.label && old.label.startsWith(mine) && old.label !== label) {
      await account.delete(`/sandboxes/${old.id}`).catch(() => {});
      core.info(`Deleted the database an earlier run kept (${old.label}).`);
    }
  }

  const { templates } = await account.get('/templates');
  let fromTemplate = core.input('fresh') !== 'true' && templates.some((item) => item.name === template);
  const empty = {
    version: Number(core.input('version')) || 17,
    extensions: core.input('extensions').split(',').map((item) => item.trim()).filter(Boolean),
  };
  const wait = (Number(core.input('wait-minutes')) || 5) * 60000;
  const started = Date.now();
  let db;
  try {
    db = await createWithRetry(account, { ...(fromTemplate ? { template } : empty), ttl_seconds: ttl * 60, label }, wait, core.info);
  } catch (error) {
    if (!(fromTemplate && error.status === 404)) throw error;
    fromTemplate = false; // deleted between the listing and now
    db = await createWithRetry(account, { ...empty, ttl_seconds: ttl * 60, label }, wait, core.info);
  }
  const readyMs = Date.now() - started;
  core.mask(db.password);
  core.mask(db.token);

  // From here on only the database's own token is used, and only it is handed to the tunnel.
  const scoped = client(site, db.token);
  const portFile = path.join(env.RUNNER_TEMP || os.tmpdir(), `pgsandbox-${db.id}.port`);
  const pid = startTunnel({
    url: scoped.root.replace(/^http/, 'ws') + `/sandboxes/${db.id}/connect`,
    token: db.token,
    expiresAt: db.expires_at,
    portFile,
  });
  const state = { id: db.id, token: db.token, pid, expiresAt: db.expires_at, site, failed: false, keep: core.input('keep-on-failure') !== 'false' };
  core.saveState('run', JSON.stringify(state));
  const port = await waitForPort(portFile);

  const url = `postgresql://${db.user}:${db.password}@127.0.0.1:${port}/${db.database}?sslmode=disable`;
  core.mask(url);
  const variables = {
    DATABASE_URL: url, PGHOST: '127.0.0.1', PGPORT: String(port), PGUSER: db.user,
    PGPASSWORD: db.password, PGDATABASE: db.database, PGSSLMODE: 'disable', PGSANDBOX_ID: db.id,
  };
  for (const [name, value] of Object.entries(variables)) core.exportVariable(name, value);
  core.output('id', db.id);
  core.output('database-url', url);
  core.output('template', template);
  core.output('from-template', String(fromTemplate));
  core.info(`PostgreSQL ${db.version} ${fromTemplate ? `copied from template ${template}` : 'started empty'} in ${readyMs} ms. DATABASE_URL is set for the rest of the job.`);

  const run = { template, fromTemplate, version: db.version, readyMs, willSave, steps: [], notes: [], changes: [], warnings: [], dataChanges: [], schemaKnown: false, saved: false, after: EMPTY };
  const describe = () => scoped.get(`/sandboxes/${db.id}/schema`);
  const childEnv = { ...env, ...variables };
  for (const name of Object.keys(childEnv)) if (name.startsWith('INPUT_') || name.startsWith('STATE_')) delete childEnv[name];
  const cwd = core.input('working-directory');
  const step = (name) => {
    const script = core.input(name);
    if (!script) return true;
    const result = runCommand(name, script, childEnv, cwd);
    run.steps.push(result);
    return result.ok;
  };

  let before = EMPTY;
  let ok = true;
  try {
    if (fromTemplate) before = await describe();
    ok = step('migrate') && (fromTemplate || step('seed'));
    run.after = await describe();
    Object.assign(run, diff(before, run.after), { schemaKnown: true });
  } catch (error) {
    run.notes.push(`The schema could not be compared: ${error.message}`);
  }

  if (ok && willSave) {
    try {
      await account.post(`/sandboxes/${db.id}/template`, { name: template });
      run.saved = true;
      // The database restarts while it is saved; wait until it answers again.
      for (let i = 0; i < 40; i++) {
        if (await scoped.post(`/sandboxes/${db.id}/sql`, { sql: 'select 1' }).then(() => true, () => false)) break;
        await sleep(250);
      }
    } catch (error) {
      run.notes.push(`The template could not be saved: ${error.message}`);
      core.warning(`The template could not be saved: ${error.message}`);
    }
  }
  if (ok) ok = step('test');

  const markdown = report(run);
  core.output('changes', String(run.changes.length));
  core.output('warnings', String(run.warnings.length));
  core.output('report', markdown);
  state.failed = !ok;
  state.report = markdown;
  const token = core.input('github-token');
  if (pull && token && choice(core.input('comment'), true)) {
    state.pull = pull;
    state.marker = `<!-- pgsandbox-report ${env.GITHUB_WORKFLOW || ''}/${env.GITHUB_JOB || ''} -->`;
    try {
      state.comment = await upsertComment(token, env.GITHUB_REPOSITORY, pull, state.marker, markdown);
    } catch (error) {
      core.warning(`${error.message}. Grant the job \`pull-requests: write\` to get the report as a comment.`);
    }
  }
  core.saveState('run', JSON.stringify(state));
  if (!ok) {
    const failed = run.steps.find((item) => !item.ok);
    throw new Error(`The ${failed.name} command failed with exit code ${failed.code}.`);
  }
}

module.exports = { defaultTemplate, labelFor };

if (require.main === module) {
  main().catch((error) => {
    core.error(error.message);
    process.exitCode = 1;
  });
}
