# Guide for coding agents and contributors

This file is read by AI coding assistants (Claude Code, Codex, Copilot,
Cursor and others) and by people. Everything here applies to both. Read
the README for what this repository is and how to build it.

## Issues, wiki, comments and other developers

This repository is public. The rules below are shared by every WxAlerts
repository; links to the private forge pages only work for WxAlerts team
members. Personal preferences and machine-specific setup go in your own
`~/.claude/CLAUDE.md` (or your tool's equivalent), never here.

- **Work tracking: Forgejo issues** in this repo (or the WxAlerts repo whose
  code changes). Labels: `bug`, `enhancement`, `question`, `deferred`. Put
  progress and findings in issue comments and close the issue from the PR
  (`Closes #123`).
- **No build without an issue.** Every branch, PR and build starts from a
  Forgejo issue: reference it in the PR (`Closes #123`, or `Refs #123` for
  partial work). If no issue exists for the work, stop and ask the user to
  create one (or offer to file it for them) before writing code.
- **Public docs stay in this repo** (README, `docs/`), because outside users
  read them. Internal notes, research and runbooks for the team go in the
  private handbook wiki, https://git.thechance.family/wxalerts/handbook/wiki .
  Never copy internal details (hosts, credentials, private repos) into this
  repo.
- **Code comments stay minimal.** A comment says what is not obvious from the
  code in a line or two. The longer explanation goes in the docs.
- **Docs move with the change.** A change to behavior, a payload, a setting or
  a release step updates every doc that describes it, and the PR says which
  docs changed or why none needed to.
- **Forge:** `origin` is Forgejo (git.thechance.family) and is the primary.
  Any GitHub copy is a mirror: never push branches or open PRs there.
- **Branches and merges:** `main` is protected. Work on a branch, open a
  PR, and leave the merge to a maintainer. Release tags (`v*`) are
  maintainer-only too.
- **Secrets** never go in the repo or an issue.
- **Pull requests:** keep `WIP:` at the start of the title while the work is
  unfinished. When a PR is ready to merge, remove the `WIP:` prefix as you push,
  then wait for the external review on the PR for at most 3 minutes. If no
  review has arrived by then, say so and carry on; do not keep waiting.
- **File length:** 400 lines per file is preferred and 500 is a hard limit. The
  review gate blocks a PR that adds a file over 500 lines, or makes a file longer
  when the result is over 500 lines. Move code into helper files; there is no
  justification line. A file already over 500 that the PR does not grow is
  reported as debt and does not block. Fixtures, snapshots, vendored code, the
  SQL schema mirror and generated code are exempt.
- **Pull request size:** a pull request whose diff is over 250,000 characters
  is split into multiple pull requests.
- **Style:** plain commits and PRs written for people, saying what changed and
  why. No emojis and no em or en dashes in prose, comments or commit messages.
