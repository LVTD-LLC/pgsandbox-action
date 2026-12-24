# Changelog

## 2026-12-24

- Add migrate examples for Django, Rails, sqlx, Prisma, Alembic and plain SQL files to the README.
- First release. Starts a PGSandbox database for a job from the default branch's template, runs migrate, seed and test commands, compares the schema before and after, posts the report as a pull request comment and job summary, saves the template on pushes to the default branch, keeps the database after a failure and deletes it otherwise. Skips fork and Dependabot pull requests.
