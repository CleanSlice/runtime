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

If the PR changes UI, put a Before | After pair of screenshots right after the paragraphs. Take both with the Playwright plugin at the same viewport: the affected route on `main` is Before, and the same route on the branch is After. Keep the files in the scratchpad and never commit them. Attach them as assets of the repo's `pr-screenshots` pre-release, which is storage, not a release. Upload with `gh release upload pr-screenshots RANCH-<n>-before.png RANCH-<n>-after.png -R <owner>/<repo> --clobber`, then link each file as `https://github.com/<owner>/<repo>/releases/download/pr-screenshots/<file>`. If the repo has no such release yet, create it once with `gh release create pr-screenshots --target main --prerelease --title "PR screenshots (not a release)" --notes "Storage for PR screenshots."`. Never give it a `v*` tag, because that would start a real release. A PR with no UI change has no screenshots.

Then add a short tail and nothing more:

- `Task: RANCH-<n>` with its link.
- `Checked:` the commands you ran, plus the visual check or "no UI change".

Leave these out: file-by-file lists, type or interface listings, heading trees, jargon, and retelling the diff. Name code only where the reader needs that name to follow the change.

Example, for a change with UI:

> The agent page showed "Online" even after an agent's pod had crashed, so people kept writing to an agent that could not answer them.
>
> The status now comes from the agent's last heartbeat instead of from the deploy record. The badge turns grey after a minute without one, the same rule the bot channels already use.
>
> A cheaper option was to poll the pod from the browser, but that only works for admins and puts extra load on the cluster. Old agents send heartbeats already, so nothing needs to migrate.
>
> | Before | After |
> |---|---|
> | ![before](https://github.com/CleanSlice/ranch/releases/download/pr-screenshots/RANCH-42-before.png) | ![after](https://github.com/CleanSlice/ranch/releases/download/pr-screenshots/RANCH-42-after.png) |
>
> Task: [RANCH-42](https://tasks.dreamvention.com/dreamvention/browse/RANCH-42/)
> Checked: `bun test src/slices/agent/heartbeat`, `bun run build`; Playwright at 390 px and 1440 px on `/agents/:id`.
