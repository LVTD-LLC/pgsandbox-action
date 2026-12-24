'use strict';
// Compare two schema documents from GET /sandboxes/{id}/schema and say what a
// migration changed and what deserves a second look. Pure functions.

const EMPTY = { tables: [], views: [], enums: [], functions: [], extensions: [] };

// Where migration tools record what they applied. A new row there is not news.
const BOOKKEEPING = new Set([
  '_sqlx_migrations', 'django_migrations', 'schema_migrations', 'ar_internal_metadata', 'alembic_version',
  '_prisma_migrations', 'flyway_schema_history', 'knex_migrations', 'knex_migrations_lock',
  '__diesel_schema_migrations', '__drizzle_migrations', 'goose_db_version', 'schema_version', '__EFMigrationsHistory',
]);

const qualified = (item) => (item.schema === 'public' ? item.name : `${item.schema}.${item.name}`);
const byKey = (items, key) => new Map((items || []).map((item) => [key(item), item]));
const number = (n) => Number(n).toLocaleString('en-US');
const rowsOf = (n) => `${number(n)} ${n === 1 ? 'row' : 'rows'}`;

/** Added, removed and changed members of two keyed lists. */
function compare(before, after, key, same) {
  const old = byKey(before, key);
  const now = byKey(after, key);
  const out = { added: [], removed: [], changed: [] };
  for (const [name, item] of now) {
    if (!old.has(name)) out.added.push(item);
    else if (!same(old.get(name), item)) out.changed.push([old.get(name), item]);
  }
  for (const [name, item] of old) if (!now.has(name)) out.removed.push(item);
  return out;
}

function columnText(column) {
  return (
    `\`${column.name}\` ${column.type}` +
    (column.nullable ? '' : ' not null') +
    (column.default === null || column.default === undefined ? '' : ` default ${column.default}`)
  );
}

/**
 * Returns { changes: [text], warnings: [text], dataChanges: [text] }.
 * Every entry is one Markdown line without a leading bullet.
 */
function diff(before, after) {
  before = before || EMPTY;
  after = after || EMPTY;
  const changes = [];
  const warnings = [];
  const dataChanges = [];
  const defs = (a, b) => a.definition === b.definition;

  const tables = compare(before.tables, after.tables, qualified, () => false);
  for (const table of tables.added) {
    changes.push(`Added table \`${qualified(table)}\` (${table.columns.length} columns)`);
  }
  for (const table of tables.removed) {
    changes.push(`Dropped table \`${qualified(table)}\``);
    if (table.rows > 0) warnings.push(`Table \`${qualified(table)}\` was dropped with ${rowsOf(table.rows)} in it.`);
  }
  for (const [old, now] of tables.changed) {
    const name = qualified(now);
    const populated = old.rows > 0;
    const columns = compare(old.columns, now.columns, (c) => c.name, (a, b) =>
      a.type === b.type && a.nullable === b.nullable && a.default === b.default);
    for (const column of columns.added) {
      changes.push(`\`${name}\`: added column ${columnText(column)}`);
    }
    for (const column of columns.removed) {
      changes.push(`\`${name}\`: dropped column \`${column.name}\` (${column.type})`);
      if (populated) {
        warnings.push(`Column \`${name}.${column.name}\` was dropped; the table has ${rowsOf(old.rows)}. That data cannot be recovered after deploy.`);
      }
    }
    for (const [was, is] of columns.changed) {
      const parts = [];
      if (was.type !== is.type) parts.push(`type ${was.type} → ${is.type}`);
      if (was.nullable !== is.nullable) parts.push(is.nullable ? 'now nullable' : 'now not null');
      if (was.default !== is.default) parts.push(`default ${was.default ?? 'none'} → ${is.default ?? 'none'}`);
      changes.push(`\`${name}\`: column \`${is.name}\` ${parts.join(', ')}`);
      if (populated && was.type !== is.type) {
        warnings.push(`Column \`${name}.${is.name}\` changed type from ${was.type} to ${is.type} on a table with ${rowsOf(old.rows)}. A type change can rewrite the table while blocking reads and writes.`);
      }
      if (populated && was.nullable && !is.nullable) {
        warnings.push(`Column \`${name}.${is.name}\` became NOT NULL on a table with ${rowsOf(old.rows)}. PostgreSQL scans the whole table under an exclusive lock to check it.`);
      }
    }
    for (const [kind, label] of [['constraints', 'constraint'], ['indexes', 'index'], ['triggers', 'trigger']]) {
      const items = compare(old[kind], now[kind], (i) => i.name, defs);
      for (const item of items.added) {
        changes.push(`\`${name}\`: added ${label} \`${item.name}\` ${kind === 'indexes' ? '' : item.definition}`.trimEnd());
        if (populated && kind === 'constraints' && /^(FOREIGN KEY|UNIQUE|CHECK|EXCLUDE)/.test(item.definition) && !/NOT VALID$/.test(item.definition)) {
          warnings.push(`Constraint \`${item.name}\` was added to \`${name}\`, which has ${rowsOf(old.rows)}. Existing rows are checked while the table is locked; on large tables add it NOT VALID, then VALIDATE.`);
        }
      }
      for (const item of items.removed) changes.push(`\`${name}\`: dropped ${label} \`${item.name}\``);
      for (const [, item] of items.changed) changes.push(`\`${name}\`: changed ${label} \`${item.name}\` to ${item.definition}`);
    }
    if (old.rows !== now.rows && !BOOKKEEPING.has(now.name)) {
      dataChanges.push(`\`${name}\`: ${number(old.rows)} → ${rowsOf(now.rows)}`);
      if (now.rows < old.rows) {
        warnings.push(`\`${name}\` lost ${rowsOf(old.rows - now.rows)} during the migration (${number(old.rows)} → ${number(now.rows)}).`);
      }
    }
  }

  const views = compare(before.views, after.views, qualified, defs);
  for (const view of views.added) changes.push(`Added ${view.materialized ? 'materialized view' : 'view'} \`${qualified(view)}\``);
  for (const view of views.removed) changes.push(`Dropped view \`${qualified(view)}\``);
  for (const [, view] of views.changed) changes.push(`Changed view \`${qualified(view)}\``);

  const enums = compare(before.enums, after.enums, qualified, (a, b) => a.labels.join('\0') === b.labels.join('\0'));
  for (const item of enums.added) changes.push(`Added enum \`${qualified(item)}\` (${item.labels.join(', ')})`);
  for (const item of enums.removed) changes.push(`Dropped enum \`${qualified(item)}\``);
  for (const [old, now] of enums.changed) {
    const gained = now.labels.filter((label) => !old.labels.includes(label));
    const lost = old.labels.filter((label) => !now.labels.includes(label));
    changes.push(`Enum \`${qualified(now)}\`:${gained.length ? ` added ${gained.join(', ')}` : ''}${lost.length ? ` removed ${lost.join(', ')}` : ''}${!gained.length && !lost.length ? ' reordered' : ''}`);
    if (lost.length) warnings.push(`Enum \`${qualified(now)}\` lost the value${lost.length > 1 ? 's' : ''} ${lost.join(', ')}. Code that still writes ${lost.length > 1 ? 'them' : 'it'} will fail.`);
  }

  const signature = (f) => `${qualified(f)}(${f.arguments})`;
  const functions = compare(before.functions, after.functions, signature, (a, b) => a.hash === b.hash && a.returns === b.returns);
  for (const item of functions.added) changes.push(`Added function \`${signature(item)}\``);
  for (const item of functions.removed) changes.push(`Dropped function \`${signature(item)}\``);
  for (const [, item] of functions.changed) changes.push(`Changed function \`${signature(item)}\``);

  const extensions = compare(before.extensions, after.extensions, (e) => e.name, (a, b) => a.version === b.version);
  for (const item of extensions.added) changes.push(`Added extension \`${item.name}\` ${item.version}`);
  for (const item of extensions.removed) changes.push(`Dropped extension \`${item.name}\``);
  for (const [old, now] of extensions.changed) changes.push(`Extension \`${now.name}\` ${old.version} → ${now.version}`);

  return { changes, warnings, dataChanges };
}

const seconds = (ms) => (ms < 10000 ? (ms / 1000).toFixed(1) : Math.round(ms / 1000)) + ' s';

function list(lines, limit = 40) {
  const shown = lines.slice(0, limit).map((line) => `- ${line}`);
  if (lines.length > limit) shown.push(`- …and ${lines.length - limit} more`);
  return shown.join('\n');
}

/** The Markdown report shown in the job summary and the pull request comment. */
function report(run) {
  const out = [];
  const failed = run.steps.find((step) => !step.ok);
  out.push(`### ${failed ? '🔴' : run.warnings.length ? '🟡' : '🟢'} PGSandbox database report`);
  const origin = run.fromTemplate ? `copied from template \`${run.template}\`` : 'started empty';
  out.push(`PostgreSQL ${run.version}, ${origin}, ready in ${seconds(run.readyMs)}.`);
  const marks = run.steps.map((step) => `${step.ok ? '✅' : '❌'} \`${step.name}\` ${step.ok ? 'passed' : `failed (exit ${step.code})`} in ${seconds(step.ms)}`);
  if (marks.length) out.push(list(marks));

  if (run.schemaKnown) {
    const tables = run.after.tables.length;
    const rows = run.after.tables.reduce((sum, table) => sum + (table.rows || 0), 0);
    if (!run.fromTemplate) {
      out.push(`**Schema:** ${tables} ${tables === 1 ? 'table' : 'tables'} and ${rowsOf(rows)} created from an empty database. There is no template to compare with yet${run.willSave ? '' : `; it is saved the next time this runs on the default branch`}.`);
    } else if (!run.changes.length && !run.dataChanges.length) {
      out.push(`**Schema:** no changes compared with \`${run.template}\` (${tables} ${tables === 1 ? 'table' : 'tables'}, ${rowsOf(rows)}).`);
    } else {
      if (run.changes.length) out.push(`**Schema changes (${run.changes.length})** compared with \`${run.template}\`\n${list(run.changes)}`);
      if (run.dataChanges.length) out.push(`**Row counts**\n${list(run.dataChanges, 20)}`);
    }
    if (run.warnings.length) out.push(`**Worth a second look (${run.warnings.length})**\n${list(run.warnings.map((w) => '⚠️ ' + w))}`);
  }
  if (run.saved) out.push(`Template \`${run.template}\` now holds this schema and data. Pull requests start from it.`);
  if (run.notes && run.notes.length) out.push(list(run.notes));
  return out.join('\n\n');
}

/** The closing line, known only when the job ends. */
function footer(end) {
  if (end.kept) {
    const until = new Date(end.expiresAt * 1000).toISOString().slice(11, 16);
    return `The database is still running until ${until} UTC for inspection (id \`${end.id}\`). An agent connected to [PGSandbox over MCP](${end.site}/docs/mcp) can look inside: ask it to call \`get_schema\` and \`run_sql\` with that id.`;
  }
  return end.deleted ? 'The database has been deleted.' : 'The database deletes itself when it expires.';
}

module.exports = { EMPTY, diff, report, footer, seconds };
