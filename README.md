# PGSandbox database action

Give a GitHub Actions job its own PostgreSQL database from [PGSandbox](https://pgsandbox.dev), and get a report on every pull request of what its migrations changed.

Add one step and leave it alone:

- **On your default branch** it runs your migrations and saves the result as a template.
- **On a pull request** it starts a copy of that template, applies only the migrations the pull request adds, and comments with the schema changes and anything risky in them, such as a dropped column on a table that has rows.
- **When a run fails** the database stays up until it expires, and an agent connected to PGSandbox over MCP can look inside it.

No service container, no public database port, nothing to clean up.

## Use it

Create an API key in [PGSandbox Settings](https://pgsandbox.dev/settings) and save it as the repository secret `PGSANDBOX_API_KEY`.

```yaml
name: database
on:
  pull_request:
  push:
    branches: [main]

permissions:
  contents: read
  pull-requests: write # the report comment
  actions: read        # lets the action see a failure in a later step

jobs:
  database:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v6
      - uses: LVTD-LLC/pgsandbox-action@v1
        with:
          api-key: ${{ secrets.PGSANDBOX_API_KEY }}
          migrate: npx prisma migrate deploy   # or: python manage.py migrate, sqlx migrate run, bin/rails db:migrate
          seed: psql -f test/seed.sql           # optional, synthetic data only
      - run: npm test                           # DATABASE_URL is set
```

`migrate`, `seed` and `test` are ordinary shell commands. They and every later step in the job get `DATABASE_URL` and the standard `PGHOST`, `PGPORT`, `PGUSER`, `PGPASSWORD`, `PGDATABASE` and `PGSSLMODE` variables. The database role can create further databases, which the Django and sqlx test runners need.

## Examples by stack

Only the `migrate` line changes. Install your tools in earlier steps as usual.

```yaml
# Django
migrate: python manage.py migrate --noinput

# Rails
migrate: bin/rails db:migrate

# sqlx (Rust)
migrate: sqlx migrate run

# Prisma
migrate: npx prisma migrate deploy

# Alembic
migrate: alembic upgrade head

# Plain SQL files, applied in name order
migrate: for f in migrations/*.sql; do psql -v ON_ERROR_STOP=1 -q -f "$f"; done
```

Tools that record applied migrations (all of the above except plain files) apply only what the pull request adds, because the template already holds the default branch's migrations. With plain SQL files, set `fresh: true` so every run starts empty.

## The report

On a pull request the action posts one comment and updates it on every push:

> ### 🟡 PGSandbox database report
>
> PostgreSQL 17, copied from template `shop-main`, ready in 1.1 s.
>
> - ✅ `migrate` passed in 2.4 s
>
> **Schema changes (3)** compared with `shop-main`
> - `orders`: added column `shipped_at` timestamp with time zone
> - `orders`: dropped column `note` (text)
> - `orders`: added index `orders_created_at`
>
> **Worth a second look (1)**
> - ⚠️ Column `orders.note` was dropped; the table has 500 rows. That data cannot be recovered after deploy.
>
> The database has been deleted.

The same text goes to the job summary, and is available as the `report` output.

Warnings come from comparing the database before and after your `migrate` command, with real row counts from the template: dropped tables and columns that hold rows, type changes and new `NOT NULL` on populated tables, constraints validated against existing rows, rows lost during the migration, and removed enum values. They are only as good as the data in the template, so `seed` it with rows shaped like production. Never use production data itself.

## How a run works

1. On a pull request, deletes any database an earlier run of the same job kept for that pull request.
2. Starts a database from the template named by `template` (default: the repository name plus `-main`). If the template does not exist yet, starts an empty database with `version` and `extensions`.
3. Opens a tunnel on `127.0.0.1` and exports the connection variables.
4. Reads the schema, runs `migrate` (and `seed` if the database started empty), reads the schema again and compares the two.
5. On a push to the default branch, saves the database as the template, replacing the previous copy. This happens before `test`, so test data never ends up in it.
6. Runs `test` if you set it.
7. When the job ends, deletes the database, or keeps it if something failed.

## Inputs

| Input | Default | |
| --- | --- | --- |
| `api-key` | | PGSandbox API key. Empty on a fork or Dependabot pull request means the step is skipped. |
| `template` | `<repo>-main` | Template to start from and to save to. |
| `version` | `17` | PostgreSQL major version, 13 to 18, when starting empty. |
| `extensions` | | Comma-separated: `pgcrypto`, `uuid-ossp`, `hstore`, `citext`, `pg_trgm`, `btree_gist`. Used when starting empty. |
| `migrate` | | Command that applies migrations. |
| `seed` | | Command that inserts synthetic data. Runs only when the database started empty. |
| `test` | | Command that runs tests. |
| `working-directory` | | Where the commands run. |
| `save-template` | `auto` | `auto` saves on pushes to the default branch. `true` or `false` to force. |
| `fresh` | `false` | Ignore the template and start empty. With `save-template: true` this rebuilds the template from scratch. |
| `ttl-minutes` | `30` | Lifetime, 1 to 180. The database deletes itself after this even if the runner dies. |
| `keep-on-failure` | `true` | Keep the database until it expires when a command or the job fails. |
| `comment` | `auto` | `auto` comments on pull request events. `true` or `false` to force. |
| `github-token` | `github.token` | Used for the comment and to read the job's result. |
| `wait-minutes` | `5` | How long to wait for a free database slot. |

## Outputs

`skipped`, `id`, `database-url`, `template`, `from-template`, `changes`, `warnings` and `report`.

## Let an agent inspect a failed run

When a command or a later step fails, the report ends with the database id and the time it expires. Connect your coding agent to PGSandbox once:

```bash
claude mcp add --transport http pgsandbox https://pgsandbox.dev/mcp
```

Then ask it something like "the database job failed on my pull request, look at the kept database and tell me why". It finds the database with `list_sandboxes` (each is labelled with the repository, pull request and job), reads it with `get_schema` and queries it with `run_sql`. No tunnel or password is involved.

The next run of the same job on that pull request deletes the kept database before it starts. Otherwise it deletes itself after `ttl-minutes`.

## Security

- The API key is read by this step only. The tunnel that later steps talk to runs with a token for this one database, which can connect to it, query it and delete it, and stops working when the database expires. It cannot list or start databases or touch templates.
- The password, token and connection string are masked in logs.
- Pull requests from forks and Dependabot do not receive secrets. The step then does nothing and sets `skipped` to `true`, so guard dependent steps with `if: steps.<id>.outputs.skipped != 'true'`. Do not switch the workflow to `pull_request_target` to work around this: that would run untrusted code next to your secrets.
- The database has no public port. Traffic goes through an authenticated WebSocket over HTTPS.

## Limits to know about

- An account runs three databases at a time and keeps five templates. Add a `concurrency` group to the job if many pull requests run at once; the action waits `wait-minutes` for a free slot.
- A database has 320 MiB of storage and 20 connections.
- The database runs in PGSandbox's data centre, so each query pays a network round trip from the runner. Migration checks and integration tests are fine; a suite of thousands of small queries will be slower than a Postgres service container on the runner. As a reference from one of our own repositories on a GitHub-hosted runner: applying 33 sqlx migrations to an empty database took 27 seconds, while a pull request that started from the template and applied its one new migration took 1.9 seconds, with the database ready in 1.0 second.
- Saving the template restarts the database for about a second. Connections open at that moment are dropped.

## Without the report

To get only a database, leave out `migrate`:

```yaml
- uses: LVTD-LLC/pgsandbox-action@v1
  with:
    api-key: ${{ secrets.PGSANDBOX_API_KEY }}
    template: orders-v3
- run: npm test
```

## License

MIT
