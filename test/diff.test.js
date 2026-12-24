'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { diff, report, footer } = require('../src/diff');
const { defaultTemplate, labelFor } = require('../src/main');

const column = (name, type, nullable = true, def = null) => ({ name, type, nullable, default: def });
const table = (name, rows, columns, extra = {}) => ({ schema: 'public', name, rows, columns, constraints: [], indexes: [], triggers: [], ...extra });
const schema = (tables, extra = {}) => ({ tables, views: [], enums: [], functions: [], extensions: [], ...extra });

const before = schema(
  [
    table('customers', 100, [column('id', 'bigint', false), column('email', 'text', false), column('nickname', 'text')]),
    table('orders', 2341, [column('id', 'bigint', false), column('customer_note', 'text'), column('total', 'integer'), column('status', 'text')], {
      indexes: [{ name: 'orders_status', definition: 'CREATE INDEX orders_status ON public.orders USING btree (status)' }],
    }),
    table('legacy', 7, [column('id', 'integer')]),
    table('scratch', 0, [column('id', 'integer')]),
  ],
  { enums: [{ schema: 'public', name: 'mood', labels: ['sad', 'ok'] }] },
);

test('identical schemas report nothing', () => {
  assert.deepEqual(diff(before, structuredClone(before)), { changes: [], warnings: [], dataChanges: [] });
});

test('a migration is described and its risky parts are called out', () => {
  const after = structuredClone(before);
  after.tables = after.tables.filter((t) => t.name !== 'legacy' && t.name !== 'scratch');
  const orders = after.tables.find((t) => t.name === 'orders');
  orders.columns = [column('id', 'bigint', false), column('total', 'numeric(10,2)'), column('status', 'text', false), column('shipped_at', 'timestamp with time zone')];
  orders.indexes = [];
  orders.constraints = [{ name: 'orders_total_check', definition: 'CHECK ((total >= 0))' }];
  orders.rows = 2300;
  after.tables.push(table('invoices', 0, [column('id', 'bigint', false), column('order_id', 'bigint', false)]));
  after.enums[0].labels = ['ok', 'happy'];
  const result = diff(before, after);

  for (const expected of [
    'Added table `invoices` (2 columns)',
    'Dropped table `legacy`',
    'Dropped table `scratch`',
    '`orders`: added column `shipped_at` timestamp with time zone',
    '`orders`: dropped column `customer_note` (text)',
    '`orders`: column `total` type integer → numeric(10,2)',
    '`orders`: column `status` now not null',
    '`orders`: dropped index `orders_status`',
    '`orders`: added constraint `orders_total_check` CHECK ((total >= 0))',
    'Enum `mood`: added happy removed sad',
  ]) {
    assert.ok(result.changes.includes(expected), `${expected}\n${result.changes.join('\n')}`);
  }
  assert.equal(result.changes.length, 10);
  const warnings = result.warnings.join('\n');
  assert.match(warnings, /Table `legacy` was dropped with 7 rows/);
  assert.doesNotMatch(warnings, /scratch/, 'dropping an empty table is not a warning');
  assert.match(warnings, /`orders.customer_note` was dropped; the table has 2,341 rows/);
  assert.match(warnings, /`orders.total` changed type from integer to numeric\(10,2\)/);
  assert.match(warnings, /`orders.status` became NOT NULL/);
  assert.match(warnings, /`orders_total_check` was added to `orders`/);
  assert.match(warnings, /`orders` lost 41 rows/);
  assert.match(warnings, /Enum `mood` lost the value sad/);
  assert.deepEqual(result.dataChanges, ['`orders`: 2,341 → 2,300 rows']);
});

test('changes to empty tables and NOT VALID constraints do not warn', () => {
  const after = structuredClone(before);
  const scratch = after.tables.find((t) => t.name === 'scratch');
  scratch.columns = [column('id', 'bigint', false)];
  after.tables.find((t) => t.name === 'customers').constraints = [{ name: 'c', definition: 'CHECK ((email <> \'\'::text)) NOT VALID' }];
  const result = diff(before, after);
  assert.equal(result.changes.length, 2);
  assert.deepEqual(result.warnings, []);
});

test('objects outside public keep their schema name', () => {
  const after = structuredClone(before);
  after.tables.push({ ...table('events', 0, [column('id', 'bigint')]), schema: 'audit' });
  after.functions.push({ schema: 'audit', name: 'log', arguments: 'text', returns: 'void', hash: 'a' });
  assert.deepEqual(diff(before, after).changes, ['Added table `audit.events` (1 columns)', 'Added function `audit.log(text)`']);
});

const run = (extra) => ({
  template: 'shop-main', fromTemplate: true, version: 17, readyMs: 1340, willSave: false, saved: false, schemaKnown: true,
  steps: [{ name: 'migrate', ok: true, code: 0, ms: 4200 }], notes: [], changes: [], warnings: [], dataChanges: [], after: before, ...extra,
});

test('the report reads as a status, a summary and the details', () => {
  const clean = report(run());
  assert.match(clean, /^### 🟢 PGSandbox database report/);
  assert.match(clean, /PostgreSQL 17, copied from template `shop-main`, ready in 1\.3 s\./);
  assert.match(clean, /✅ `migrate` passed in 4\.2 s/);
  assert.match(clean, /\*\*Schema:\*\* no changes compared with `shop-main` \(4 tables, 2,448 rows\)/);

  const risky = report(run({ changes: ['Dropped table `legacy`'], warnings: ['Table `legacy` was dropped with 7 rows in it.'] }));
  assert.match(risky, /^### 🟡/);
  assert.match(risky, /\*\*Schema changes \(1\)\*\* compared with `shop-main`\n- Dropped table `legacy`/);
  assert.match(risky, /\*\*Worth a second look \(1\)\*\*\n- ⚠️ Table `legacy`/);

  const broken = report(run({ steps: [{ name: 'migrate', ok: false, code: 3, ms: 900 }] }));
  assert.match(broken, /^### 🔴/);
  assert.match(broken, /❌ `migrate` failed \(exit 3\) in 0\.9 s/);

  const first = report(run({ fromTemplate: false, willSave: true, saved: true }));
  assert.match(first, /started empty/);
  assert.match(first, /4 tables and 2,448 rows created from an empty database\. There is no template to compare with yet\./);
  assert.match(first, /Template `shop-main` now holds this schema and data/);

  const many = report(run({ changes: Array.from({ length: 45 }, (_, i) => `change ${i}`) }));
  assert.match(many, /- …and 5 more/);
});

test('the footer says what happened to the database', () => {
  assert.equal(footer({ deleted: true }), 'The database has been deleted.');
  const kept = footer({ kept: true, id: 'abc', expiresAt: 1798104000, site: 'https://pgsandbox.dev' });
  assert.match(kept, /still running until \d\d:\d\d UTC/);
  assert.match(kept, /id `abc`/);
  assert.match(kept, /run_sql/);
});

test('template names and labels are always valid for the service', () => {
  assert.equal(defaultTemplate('LVTD-LLC/pgsandbox'), 'pgsandbox-main');
  assert.equal(defaultTemplate('Acme/My.Shop'), 'my-shop-main');
  assert.equal(defaultTemplate('acme/2048'), 'db-2048-main');
  const long = defaultTemplate('acme/' + 'x'.repeat(100));
  assert.match(long, /^[a-z][a-z0-9_-]{0,47}$/);
  const label = labelFor({ GITHUB_REPOSITORY: 'acme/shop', GITHUB_JOB: 'test', GITHUB_RUN_ID: '123456', GITHUB_RUN_ATTEMPT: '2' }, 12);
  assert.equal(label, 'acme/shop#12 test 123456.2');
  const branch = labelFor({ GITHUB_REPOSITORY: 'acme/' + 'r'.repeat(90), GITHUB_JOB: 'build (ubuntu, 17)', GITHUB_RUN_ID: '9', GITHUB_REF_NAME: 'main' }, null);
  assert.match(branch, /^[A-Za-z0-9 ._/#:@-]{1,80}$/);
  assert.ok(branch.endsWith(' 9.1'));
});

test('a migration tool recording its own work is not a data change', () => {
  const old = schema([table('_sqlx_migrations', 33, [column('version', 'bigint', false)]), table('django_migrations', 10, [column('id', 'bigint', false)])]);
  const now = structuredClone(old);
  now.tables[0].rows = 34;
  now.tables[1].rows = 12;
  assert.deepEqual(diff(old, now), { changes: [], warnings: [], dataChanges: [] });
});
