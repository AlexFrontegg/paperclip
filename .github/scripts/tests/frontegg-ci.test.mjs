import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { checkDockerHubRepository } from "../../../scripts/ci/dockerhub-repository.mjs";
import { FORK_MANIFEST, FORK_PR_SUITES, UPSTREAM_MANIFEST, forkNightlyOnlyManifest } from "../frontegg-nightly-only-suites.mjs";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const read = (path) => readFileSync(new URL(`../../../${path}`, import.meta.url), "utf8");
const ci = read(".github/workflows/frontegg-ci.yml");
const pr = read(".github/workflows/frontegg-pr.yml");
const docker = read(".github/workflows/frontegg-publish-image.yml");
const full = read(".github/workflows/frontegg-full.yml");
const jobs = (source) => new Map([...source.split(/^jobs:\n/m)[1].matchAll(/^  ([a-z_][a-z_0-9]*):\n([\s\S]*?)(?=^  [a-z_][a-z_0-9]*:\n|(?![\s\S]))/gm)]
  .map(([, name, body]) => [name, body]));

test("active workflows are repository-owned and verification receives no external credentials", () => {
  const activeWorkflows = spawnSync("git", ["ls-files", ".github/workflows"], { cwd: root, encoding: "utf8" }).stdout.split("\n").filter(Boolean);
  assert.deepEqual(activeWorkflows.sort(), [".github/workflows/frontegg-ci.yml", ".github/workflows/frontegg-full.yml",
    ".github/workflows/frontegg-pr.yml", ".github/workflows/frontegg-publish-image.yml"], "upstream workflows stay in .github/archive");
  for (const source of [ci, pr, docker, full]) {
    assert.doesNotMatch(source, /uses: (?:paperclipai|AlexFrontegg)\/paperclip\/|runs-on\/fleet=|refs\/heads\/master|secrets:\s*inherit/);
  }
  for (const source of [ci, pr, full]) assert.doesNotMatch(source, /secrets\.|pull_request_target|contents: write|packages: write/);
  assert.doesNotMatch(pr, /^\s+branches:/m, "stacked pull requests must get CI too");
  assert.match(ci, /node \.github\/scripts\/frontegg-migration-order\.mjs /);
  assert.doesNotMatch(ci, /check-pr-migration-order\.mjs/, "upstream's compatibility check fails every sync");
  assert.match(pr, /if: \$\{\{ !github\.event\.pull_request\.draft \}\}\n\s+uses: \.\/\.github\/workflows\/frontegg-ci.yml/);
});

test("pull requests retry a contention flake once, and the full suite runs nightly and on upstream syncs", () => {
  const settings = ci.split(/^jobs:\n/m)[0];
  assert.match(settings, /PAPERCLIP_VITEST_RETRY: \$\{\{ inputs\.full && '0' \|\| '1' \}\}/);
  assert.match(settings, /PAPERCLIP_CI_EXCLUDE_NIGHTLY: \$\{\{ inputs\.full && '0' \|\| '1' \}\}/);
  assert.match(settings, /PAPERCLIP_CI_FULL: \$\{\{ inputs\.full && '1' \|\| '0' \}\}/);
  assert.match(pr, /full: \$\{\{ startsWith\(github\.head_ref, 'sync-upstream'\) \}\}/);
  assert.match(full, /schedule:/);
  assert.match(full, /uses: \.\/\.github\/workflows\/frontegg-ci\.yml\n\s+with:\n\s+full: true/);
  assert.doesNotMatch(jobs(docker).get("verify"), /full:/, "publishing verifies the pull request suite");
});

test("pull requests still run the upstream nightly-only suites that hold fork tests", () => {
  assert.match(ci.split(/^jobs:\n/m)[0], /PAPERCLIP_CI_NIGHTLY_SUITES_FILE: \.github\/frontegg-nightly-only-suites\.json/);
  assert.equal(read(FORK_MANIFEST), forkNightlyOnlyManifest(read(UPSTREAM_MANIFEST)),
    "run node .github/scripts/frontegg-nightly-only-suites.mjs after an upstream sync");
  for (const suite of FORK_PR_SUITES) assert.ok(existsSync(new URL(`../../../${suite}`, import.meta.url)), `${suite} was moved or renamed`);
});

test("the image smoke starts the server with a bind mode the server accepts", async () => {
  const { validateConfiguredBindMode } = await import("../../../packages/shared/src/network-bind.ts");
  const productionStage = read("Dockerfile").split(/^FROM base AS production$/m)[1];
  const imageSetting = (name) => productionStage.match(new RegExp(`\\b${name}=(\\S+)`))[1];
  const smokeMode = read("scripts/ci/docker-image-smoke.sh").match(/PAPERCLIP_DEPLOYMENT_MODE=(\w+)/)?.[1];
  const errors = validateConfiguredBindMode({
    deploymentMode: smokeMode ?? imageSetting("PAPERCLIP_DEPLOYMENT_MODE"),
    deploymentExposure: imageSetting("PAPERCLIP_DEPLOYMENT_EXPOSURE"),
    host: imageSetting("HOST"),
  });
  assert.deepEqual(errors, []);
});

test("the authenticated image smoke supplies a per-run auth secret", () => {
  const smoke = read("scripts/ci/docker-image-smoke.sh");
  assert.match(smoke, /--env BETTER_AUTH_SECRET="\$\(openssl rand -hex 32\)"/);
});

test("the completion gate rejects failed, cancelled, skipped, and missing verification lanes", () => {
  const all = jobs(ci);
  const required = all.get("required");
  const names = required.match(/needs: \[([^\]]+)\]/)[1].split(",").map((value) => value.trim());
  assert.deepEqual(names.sort(), [...all.keys()].filter((name) => name !== "required").sort());
  assert.match(required, /if: always\(\)/);
  const expression = required.match(/jq -e '([^']+)'/)[1];
  const results = Object.fromEntries(names.map((name) => [name, { result: "success" }]));
  const check = (value) => spawnSync("jq", ["-e", expression], { input: JSON.stringify(value), encoding: "utf8" }).status;
  assert.equal(check(results), 0);
  for (const name of names) {
    for (const result of ["failure", "cancelled", "skipped", null]) {
      assert.notEqual(check({ ...results, [name]: { result } }), 0, `${name}: ${result} must block completion`);
    }
  }
  assert.notEqual(check({}), 0);
});

test("active general shards cover every server test once including the explicit native lane", () => {
  const matrix = [...ci.matchAll(/\{ group: ([^,]+), index: (\d+), count: (\d+) \}/g)]
    .map(([, group, index, count]) => ({ group, index, count }));
  const inventory = (args) => {
    const result = spawnSync(process.execPath, ["scripts/run-vitest-stable.mjs", "--mode", "general", ...args, "--dry-run"], {
      // The partition must cover every suite, whichever suites this job's own PR mode skips.
      cwd: root, encoding: "utf8", maxBuffer: 8 * 1024 * 1024, env: { ...process.env, PAPERCLIP_CI_FULL: "1" },
    });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  const full = inventory(["--group", "general-server", "--shard-index", "0", "--shard-count", "1"]);
  const selected = matrix.filter(({ group }) => group === "general-server-without-chat-or-native-runner")
    .flatMap(({ group, index, count }) => inventory(["--group", group, "--shard-index", index, "--shard-count", count]).selectedGeneralServerSuites);
  const native = inventory(["--group", "general-server-native-runner"]).selectedGeneralServerSuites;
  assert.match(jobs(ci).get("native_server"), /pnpm test:run:general -- --group general-server-native-runner/);
  const chat = matrix.filter(({ group }) => group === "general-chat")
    .flatMap(({ group, index, count }) => inventory(["--group", group, "--shard-index", index, "--shard-count", count]).selectedChatSuites);
  assert.ok(chat.length > 1, "the general-chat shards must run the split chat suites");
  const actual = [...selected, ...native, ...chat];
  assert.equal(new Set(actual).size, actual.length, "server partitions must not overlap");
  assert.deepEqual(actual.sort(), full.selectedGeneralServerSuites.sort());
  for (const [group, count] of [["general-chat", 3], ["general-workspaces-a", 2]]) {
    const entries = matrix.filter((entry) => entry.group === group);
    assert.deepEqual(entries.map((entry) => Number(entry.index)), Array.from({ length: count }, (_, i) => i));
    assert.ok(entries.every((entry) => Number(entry.count) === count));
  }
  for (const group of ["general-workspaces-b", "general-workspaces-c"]) {
    assert.equal(matrix.filter((entry) => entry.group === group && entry.count === "0").length, 1);
  }
  // Avoid the legacy PR-only wrapper implicitly adding the native group again.
  assert.doesNotMatch(pr, /^name: PR$/m);
});

test("registry jobs depend on successful authorization, source checks, and image smoke", () => {
  const all = jobs(docker);
  assert.match(all.get("verify"), /needs: authorize\n\s+uses: \.\/\.github\/workflows\/frontegg-ci.yml/);
  assert.match(all.get("build"), /needs: authorize\n/);
  assert.match(all.get("publish"), /needs: \[authorize, verify, build\]/);
  const guard = all.get("authorize");
  const script = guard.split("        run: |\n")[1].split("\n").map((line) => line.replace(/^ {10}/, "")).join("\n");
  const authorize = (env) => spawnSync("bash", ["-e", "-c", script], { env: { ...process.env, ...env } }).status;
  const valid = { REPOSITORY: "frontegg/paperclip", REF: "refs/heads/deploy", EVENT: "push" };
  assert.equal(authorize(valid), 0);
  assert.equal(authorize({ ...valid, EVENT: "workflow_dispatch" }), 0);
  for (const change of [{ REPOSITORY: "someone/paperclip" }, { REF: "refs/heads/feature" }, { EVENT: "pull_request" }]) {
    assert.notEqual(authorize({ ...valid, ...change }), 0);
  }
  const build = all.get("build");
  assert.match(build, /target: production/);
  assert.match(build, /PAPERCLIP_BUILD_COMMIT=\$\{\{ github.sha \}\}/);
  assert.match(build, /platform: linux\/amd64/);
  assert.match(build, /platform: linux\/arm64/);
  assert.ok(build.indexOf("docker-image-smoke.sh") < build.indexOf("name: Export the verified digest"));
  assert.ok(build.indexOf("data-root") < build.indexOf("docker/setup-buildx-action"), "BuildKit starts on the moved Docker storage");
  assert.doesNotMatch(build, /secrets\.(?:NPM|OPENAI|ANTHROPIC)|NPM_TOKEN|no-frozen-lockfile/);
  assert.match(all.get("publish"), /\[\[ "\$current" == "\$GITHUB_SHA" \]\]/);
  assert.match(all.get("publish"), /--tag "\$DOCKERHUB_IMAGE:latest" "\$DOCKERHUB_IMAGE@\$digest"/);
});

test("publication keeps one deploy lane, a reaping smoke, and the build commit stamp", () => {
  assert.match(docker, /^concurrency:\n  group: frontegg-docker-deploy\n  cancel-in-progress: false$/m);
  assert.match(read("scripts/ci/docker-image-smoke.sh"), /sh -s < scripts\/assert-orphan-reaping\.sh/);
  assert.doesNotMatch(jobs(docker).get("build"), /PAPERCLIP_RUNNER_(?:SOURCE_REVISION|IMAGE_PUBLICATION)/);
});

test("upstream's tests read upstream's workflows from the archive, never from an active workflow", () => {
  const staging = spawnSync("bash", [".github/scripts/frontegg-stage-upstream-workflows.sh"], { cwd: root, encoding: "utf8" });
  assert.equal(staging.status, 0, staging.stderr);
  const untracked = spawnSync("git", ["ls-files", "--others", "--exclude-standard", ".github/workflows"], { cwd: root, encoding: "utf8" })
    .stdout.split("\n").filter(Boolean);
  try {
    const archived = spawnSync("git", ["ls-files", ".github/archive/workflows"], { cwd: root, encoding: "utf8" }).stdout
      .split("\n").filter(Boolean).map((file) => file.replace(".github/archive/workflows/", ".github/workflows/"));
    assert.deepEqual(untracked.sort(), archived.sort());
    for (const file of untracked) assert.equal(read(file), read(file.replace(".github/workflows/", ".github/archive/workflows/")));
    assert.equal(read(".github/workflows/frontegg-ci.yml"), ci, "staging never overwrites a Frontegg workflow");
  } finally {
    for (const file of untracked) rmSync(`${root}${file}`);
  }
  assert.match(read(".github/actions/setup-paperclip/action.yml"), /run: bash \.github\/scripts\/frontegg-stage-upstream-workflows\.sh/);
  const policy = jobs(ci).get("policy");
  assert.doesNotMatch(policy, /frontegg-stage-upstream-workflows/, "repository contracts check only the workflows that run here");
  assert.match(policy, /node --test \.github\/scripts\/tests\/frontegg-\*\.test\.mjs/);
  assert.match(policy, /node \.github\/scripts\/frontegg-upstream-edits\.mjs "\$BASE_SHA" "\$HEAD_SHA"/);
  assert.match(jobs(ci).get("e2e"), /--config tests\/e2e\/frontegg\.playwright\.config\.ts/);
});

test("source checks and images share a frozen lockfile without npm credentials", () => {
  const setup = read(".github/actions/setup-paperclip/action.yml");
  const dockerfile = read("Dockerfile");
  assert.match(setup, /pnpm install --frozen-lockfile/);
  assert.match(dockerfile, /^RUN pnpm install --frozen-lockfile$/m);
  assert.doesNotMatch(setup + docker, /no-frozen-lockfile|NPM_TOKEN|_authToken/);
});

test("Docker Hub preflight rejects absent, public-by-accident, or unwritable destinations without exposing credentials", async () => {
  const input = { image: "frontegg/paperclip", visibility: "private", username: "ci-user", token: "secret-must-not-appear" };
  const info = { namespace: "frontegg", name: "paperclip", is_private: true, permissions: { write: true } };
  const fixture = (repository = info, status = 200) => async (url, options) => {
    assert.equal(options.redirect, "error");
    if (url.endsWith("/auth/token")) {
      assert.deepEqual(JSON.parse(options.body), { identifier: input.username, secret: input.token });
      return Response.json({ access_token: "short-lived-token" });
    }
    assert.equal(url, "https://hub.docker.com/v2/namespaces/frontegg/repositories/paperclip");
    assert.equal(options.headers.Authorization, "Bearer short-lived-token");
    return Response.json(repository, { status });
  };
  assert.deepEqual(await checkDockerHubRepository(input, fixture()), { image: input.image, visibility: "private" });
  for (const repository of [{ ...info, is_private: false }, { ...info, name: "other" }, { ...info, permissions: { write: false } }, {}]) {
    await assert.rejects(checkDockerHubRepository(input, fixture(repository)));
  }
  for (const status of [401, 403, 404, 500]) {
    await assert.rejects(checkDockerHubRepository(input, fixture({ message: input.token }, status)), (error) => {
      assert.doesNotMatch(error.message, /secret-must-not-appear/);
      return error.message.includes(`HTTP ${status}`);
    });
  }
  await assert.rejects(checkDockerHubRepository({ ...input, image: "ghcr.io/frontegg/paperclip" }, fixture()));
  await assert.rejects(checkDockerHubRepository({ ...input, token: "" }, fixture()));
  await assert.rejects(checkDockerHubRepository(input, async () => new Response("secret-must-not-appear")), (error) => {
    assert.equal(error.message, "Docker Hub returned an invalid JSON response");
    return true;
  });
  assert.equal((docker.match(/run: node scripts\/ci\/dockerhub-repository.mjs/g) ?? []).length, 2);
});
