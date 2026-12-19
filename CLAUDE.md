# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Delivery cycle (mandatory)

At the start of every task, run `bun run env:pull` and read `.env.project` (API keys). Never print key values.

- Tracker: Plane at `https://tasks.dreamvention.com`, workspace `dreamvention`, project `RANCH` — ranch and runtime tasks both go there. The cycle (task → In Progress → branch → PR → time through Shadow → Done) and the Plane calls are in ranch's `CLAUDE.md` and `.cursor/rules/project.mdc`.
- Branch: `{type}/RANCH-<n>-short-slug` from `origin/main`, PR into `main`. Do not commit, push, or open a PR without a `RANCH-` id. `CLEAN-<n>` in older commits is the Jira project RANCH replaced.
- Git author: keep this clone's existing `user.name` / `user.email`.
- Source of the keys: Infisical. `.env.project` is a copy that `bun run env:pull` (`scripts/env-pull.ts`) rewrites, using the read-only login in `.env.infisical` (gitignored, one per repo, copied into worktrees via `.worktreeinclude`). Do not edit `.env.project` by hand: a key that is missing or answers 401 is fixed in Infisical and pulled again. If the pull fails, say so and work from the file as it is.

## Pull request description

Write it so that someone who did not follow the work understands the PR in under a minute. Use two or three short paragraphs of plain language:

1. **What changed and why.** Describe the problem in the team's or the product's words, not the code's.
2. **How it was done.** Name the practice or pattern it follows, in plain words.
3. **Why this way** (optional, short). Explain why this beats the obvious alternative, and add anything the reviewer must know: risk, migration, follow-up.

Then add a short tail and nothing more:

- `Task: RANCH-<n>` with its link.
- `Checked:` the commands you ran, plus the visual check or "no UI change".

Leave these out: file-by-file lists, type or interface listings, heading trees, jargon, and retelling the diff. Name code only where the reader needs that name to follow the change.

Example:

> Agents sometimes lost their skills after a restart. A skill marked "always on" was read only when the agent first started, so a restart dropped it until someone edited the skill again.
>
> The runtime now reads always-on skills every time it starts, through the same loader it uses for the other skills, so both kinds follow one path.
>
> An alternative was to save the skill list on disk, but the saved copy would drift from the skill files. Agents that are already running pick up the fix on their next restart; nothing needs to migrate.
>
> Task: [RANCH-42](https://tasks.dreamvention.com/dreamvention/browse/RANCH-42/)
> Checked: `bun test src/slices/agent/skill`, `bun run build`; no UI change.
