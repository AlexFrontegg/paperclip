# Frontegg CI and Docker Hub

The maintained branch is `deploy` in `frontegg/paperclip`. CI is owned by this
repository; it does not call upstream or AlexFrontegg reusable workflows.

## Pull requests

`frontegg-pr.yml` calls the repository-local `frontegg-ci.yml` from the same commit. The workflow
checks repository policies, TypeScript, builds, general and serialized Vitest
partitions, native Runner TypeScript/Rust contracts, native server integrations,
browser journeys with fixture providers, and Docker build-context integrity.
It needs no Docker Hub, npm, cloud, or model-provider credentials. Draft pull
requests skip CI; marking a pull request ready for review runs it. CI runs for a
pull request into any branch, so a pull request stacked on another pull
request's branch is checked too.

Pull requests and image verification retry a failed Vitest test once
(`PAPERCLIP_VITEST_RETRY=1`), as upstream's own PR CI does, and upstream's retry
reporter prints every test that needed it. Upstream turns that on only for a
workflow named `PR`; this fork sets it explicitly because that name also changes
upstream's PR test grouping. `frontegg-full.yml` runs every suite without
retries nightly and on demand, and `sync-upstream*` pull requests run it too.
Read a red nightly before deploying the image built from that `deploy` commit.

Upstream-owned files under `.github/` and `scripts/` stay as the synced release
ships them (see `doc/FORK.md`, CI). The archived upstream workflows are copied
into each job's checkout by `.github/scripts/frontegg-stage-upstream-workflows.sh`;
the copies exist only on that runner, and GitHub runs only pushed workflows.

Migration numbering is checked by `.github/scripts/frontegg-migration-order.mjs`,
which runs only the ordering half of upstream's `check-pr-migration-order.mjs`.
Upstream's compatibility half asks whether a migration is safe while the previous
release keeps serving. This fork's deploys stop the old release before the new
one migrates, and in an upstream sync every upstream migration is new, so that
half failed on every sync. Review a fork-only migration's locks by hand.

`CI required` depends on every verification lane and rejects failures,
cancellations, and skipped lanes. Configure branch protection for `deploy` to
require the check emitted by `ci / required` (`CI required` in the job display).
Use the exact check name shown by the first PR run. Keep the existing review
requirement and also require code-owner review. A pull request runs the
`frontegg-ci.yml` from its own commit, so CODEOWNERS approval of `.github/**` and the CI
scripts is what stops a pull request from weakening its own checks.

Node 24.11 or newer, pnpm 9.15.4, and the Runner's `rust-toolchain.toml` are the
runtime/toolchain baseline. GitHub-hosted Ubuntu 24.04 runners execute all active
jobs. Pin the OS label: Ubuntu 26.04's multicall coreutils break executable-copy
fixtures that require distinct `echo` and `sleep` binaries.
The existing server/chat/route/browser partitions keep their process and database
isolation. Runner integration has an explicit lane on both PR and publish runs.

## Dependency policy

Commit `pnpm-lock.yaml` with dependency, workspace, override, or patch changes.
Generate it with `pnpm install` using the repository's pinned pnpm version.
CI and Docker use `pnpm install --frozen-lockfile` and fail on a stale lockfile.
There is no automated refresh PR and no per-job dependency re-resolution.
After an upstream merge, resolve any manifest/lockfile conflicts locally and
commit the resulting lockfile together. This fork policy replaces the archived
upstream lockfile bot policy and inherited upstream release instructions.

The image still refreshes its globally installed provider CLIs weekly through
`CLI_TOOLS_CACHE_EPOCH`; several Dockerfile tool installs follow `@latest`.
A commit identifies source, not byte-identical rebuilds. Record the published
manifest digest for deployments and rollback.

## Docker Hub publication

`frontegg-publish-image.yml` runs after a push to `deploy`, or a manual dispatch on `deploy`.
It verifies the triggering commit with the same `frontegg-ci.yml` while it builds the image.
The build pushes only untagged digests; the `sha-` and `latest` tags wait for both to pass.
If a test lane fails, rerun the failed jobs: the built digests are reused, not rebuilt.
Dispatching on another branch or from a different repository fails authorization.
There is no application/infrastructure rollout in this workflow.

Configuration:

| Setting | Purpose |
| --- | --- |
| Repository variable `DOCKERHUB_IMAGE` | Destination, default `frontegg/paperclip` |
| Repository variable `DOCKERHUB_VISIBILITY` | Expected visibility, default `private`; set `public` only for an intentional public image |
| Organization secret `DOCKER_HUB_ACTION_USER` | Docker Hub publishing identity |
| Organization secret `DOCKER_HUB_ACTION_PASSWORD` | Token with push access to the destination |

Create the destination repository in Docker Hub and explicitly set its visibility
before the first publish. CI checks that it exists, has the configured visibility,
and permits this credential to push, before building and again before tagging.
The GitHub source repository is private; keep the image
private unless publishing its contents is intentional. The workflow does not
create repositories or change registry visibility. The existing organization
credentials must have write access to the chosen destination. Never put their
values in repository variables, build arguments, `.npmrc`, or build context.

Native AMD64 and ARM64 runners build `target: production` and push candidate
digests. The image jobs remove unused preinstalled SDKs from their disposable
hosted runners and require 42 GiB of free disk before building. AMD64 builds on
the organization's `ubuntu-latest-4-cores` runner, because a full rebuild does
not fit on a standard x64 runner's disk. Each exact
digest must pass the real image smoke: process reaping,
server readiness, UI HTML, source commit, Runner executable, and remote provider
pack. Only after both pass does the publisher assemble the multi-platform image.
Build cache tags are separate per architecture and only publishing jobs log in.

Published tags:

- `sha-<full commit SHA>`: the source commit built by this run.
- `latest`: advanced only when the triggering commit is still the current
  `deploy` head. Publication runs are serialized and never cancel running builds.
  GitHub keeps one waiting run per group, so a merge whose run is still waiting
  when a newer merge lands gets no `sha-` tag. Rerun that workflow run if the
  commit needs its own image.
- `buildcache-amd64` and `buildcache-arm64`: internal BuildKit caches, not releases.

The workflow summary reports the manifest digest. Pull or deploy that immutable
reference, for example `docker.io/frontegg/paperclip@sha256:<digest>`. A manual
rerun can rebuild a SHA tag, so use the digest when exact artifact identity matters.
The source/version and database migration labels remain attached to the images.

## Verification and maintenance

### Initial rollout

This repository originally had its PR and legacy Docker workflows manually
disabled. Enable `frontegg-pr.yml` in Actions before the first validation push. The new
`frontegg-publish-image.yml` has its own workflow identity and activates on the merge
push to `deploy`; leave the old `docker.yml` disabled. No manual publisher
activation is required. Require the emitted `ci / CI required` check in branch
protection and keep the existing review requirement.

### Local checks

Run `node --test .github/scripts/tests/frontegg-*.test.mjs` for workflow/helper regression
tests. Run `actionlint .github/workflows/frontegg-*.yml` for workflow syntax and expression
checks. The image smoke can run locally against a stamped production build:

```sh
bash scripts/ci/docker-image-smoke.sh IMAGE FULL_SOURCE_SHA
```

The first hosted acceptance run must show all source lanes green, both native
image smokes green, and a successful authenticated pull from Docker Hub by
manifest digest. Registry permission failures remain visible and block tagging.

Unused upstream workflows are preserved in `.github/archive/workflows/`; GitHub
does not execute them. They include npm release/canary flows, upstream Cloud
deployment/proofs, Storybook publication, AWS routing, and paid evaluations.
Keep upstream syncs from restoring them to `.github/workflows/`: run
`.github/scripts/frontegg-archive-upstream-workflows.mjs` on the sync branch.
