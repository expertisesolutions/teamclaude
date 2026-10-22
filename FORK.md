# Expertise fork of TeamClaude: the `master` branch

This file is about our fork only. It is not part of upstream TeamClaude.

## What `master` is

`master` is the official branch of our fork. It already plays the role that a canonical branch plays, and it is already named after that role, so it keeps the name `master`. No rename is made. The role of a branch matters; the name only has to describe that role.

- It holds upstream TeamClaude plus every change we made on top of it.
- It is the only branch we deploy.
- It is the only branch that other work is merged into.

## Remotes

| Remote | URL | Use |
|---|---|---|
| `origin` | `https://github.com/D1DX/teamclaude.git` | Upstream. We only fetch from it. |
| `fork` | `git@github.com:expertisesolutions/teamclaude.git` | Our fork. We push here. |

This fork is public. Do not commit host names, IP addresses, credentials, or any private data. Keep deploy details for our own hosts in the private repositories that hold them.

## Rules

1. Every change to the gateway that we run ends up in `master`. A change that is not in `master` is not part of our TeamClaude.
2. Start new work from `master`. Use a short-lived branch (for example `fix/account-bench`).
3. When the work is done and tested, merge the branch into `master` and push it to `fork`.
4. Do not deploy from a feature branch. Downstream runs the gateway directly from a local checkout of this repository (a node server). That checkout must stay on `master`.
5. Do not rewrite the history of `master` (no force push, no rebase of published commits).
6. Run the gateway tests before you merge. The vendored request-shaping tree carries a drift test. Run it when you touch the vendor.
7. Keep our patches small and separate from upstream code where you can.

## Normal workflow

```sh
git fetch fork
git switch -c fix/my-change fork/master
# work, commit, test
git switch master
git pull --ff-only fork master
git merge --no-ff fix/my-change
git push fork master
```

## Taking in upstream changes

We follow upstream on purpose, not automatically. Upstream is nearly dormant, so this is rare.

```sh
git fetch origin
git switch -c sync/upstream-<date> master
git merge origin/master
# resolve conflicts, test
git switch master
git merge --no-ff sync/upstream-<date>
git push fork master
```

Merge upstream into our branch. Do not rebase our branch onto upstream.

## Where we started

As of 2026-10-22, `master` (`43618ff`) is upstream `master` plus these seventeen gateway commits:

- first-party header, body, and response shaping on the gateway forward path (gated, then full; a zero-hold instance leaves the shared path untouched)
- regression lock for the existing direct request path
- vendored claude-shape build plus drift test
- nonretryable-429 fast-fail and account error handling
- OAuth shaping made idempotent across all inference paths
- abort on response close so a client disconnect releases the upstream connection
- preserve native Claude tool name case
- fail over OAuth organization 403 responses
- IPv4 127.0.0.1 listener alongside IPv6
- exclude same-round failed accounts from session-affinity rebind
- clear rejection after quota reset
- Claude credential handling and auth refresh modules in the vendor
- updated Claude auth entrypoint and request shaping in the vendor
