'use strict';
// Runs when the job ends, whatever happened: delete the database (or keep it
// for inspection after a failure), stop the tunnel and finish the report.
const { client } = require('./api');
const { core, upsertComment, jobFailed } = require('./github');
const { footer } = require('./diff');

async function post() {
  const saved = core.state('run');
  if (!saved) return; // skipped, or the database never started
  const state = JSON.parse(saved);
  const token = core.input('github-token');
  const failed = state.failed || (token ? (await jobFailed(token, process.env.GITHUB_REPOSITORY)) === true : false);
  const end = { id: state.id, expiresAt: state.expiresAt, site: state.site, kept: failed && state.keep, deleted: false };
  if (!end.kept) {
    try {
      await client(state.site, state.token).delete(`/sandboxes/${state.id}`);
      end.deleted = true;
    } catch (error) {
      end.deleted = error.status === 404 || error.status === 401; // already expired
      if (!end.deleted) core.warning(`Early cleanup was not confirmed (${error.message}); the database still deletes itself when it expires.`);
    }
  }
  try {
    process.kill(state.pid, 'SIGTERM');
  } catch {
    // The tunnel already exited.
  }
  const closing = footer(end);
  core.info(closing.replace(/[`[\]]/g, ''));
  if (!state.report) return;
  const markdown = `${state.report}\n\n${closing}`;
  core.summary(markdown);
  if (state.comment && token) {
    try {
      await upsertComment(token, process.env.GITHUB_REPOSITORY, state.pull, state.marker, markdown, state.comment);
    } catch (error) {
      core.warning(error.message);
    }
  }
}

post().catch((error) => core.warning(error.message));
