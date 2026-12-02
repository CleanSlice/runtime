# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Delivery cycle (mandatory)

At the start of every task, run `bun run env:pull` and read `.env.project` (API keys). Never print key values.

- Tracker: Plane at `https://tasks.dreamvention.com`, workspace `dreamvention`, project `RANCH` — ranch and runtime tasks both go there. The cycle (task → In Progress → branch → PR → time through Shadow → Done) and the Plane calls are in ranch's `CLAUDE.md` and `.cursor/rules/project.mdc`.
- Branch: `{type}/RANCH-<n>-short-slug` from `origin/main`, PR into `main`. Do not commit, push, or open a PR without a `RANCH-` id. `CLEAN-<n>` in older commits is the Jira project RANCH replaced.
- Git author: keep this clone's existing `user.name` / `user.email`.
- Source of the keys: Infisical. `.env.project` is a copy that `bun run env:pull` (`scripts/env-pull.ts`) rewrites, using the read-only login in `.env.infisical` (gitignored, one per repo, copied into worktrees via `.worktreeinclude`). Do not edit `.env.project` by hand: a key that is missing or answers 401 is fixed in Infisical and pulled again. If the pull fails, say so and work from the file as it is.
