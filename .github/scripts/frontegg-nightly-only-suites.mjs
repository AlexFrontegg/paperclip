#!/usr/bin/env node
// Fork PR CI skips upstream's nightly-only suites, except the files that hold fork tests. See doc/FORK.md.
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const UPSTREAM_MANIFEST = 'scripts/ci/nightly-only-suites.json';
export const FORK_MANIFEST = '.github/frontegg-nightly-only-suites.json';
export const FORK_PR_SUITES = [
  'server/src/__tests__/generic-mcp-connection.test.ts',
  'server/src/__tests__/heartbeat-process-recovery-part-1.test.ts',
  'server/src/services/native-runtime/native-session-executor.test.ts',
];

const repoRoot = new URL('../../', import.meta.url);

export function forkNightlyOnlyManifest(upstreamSource) {
  const upstream = JSON.parse(upstreamSource);
  const suites = upstream.suites.filter((suite) => !FORK_PR_SUITES.includes(suite.path));
  return `${JSON.stringify({ ...upstream, suites }, null, 2)}\n`;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const upstreamSource = readFileSync(new URL(UPSTREAM_MANIFEST, repoRoot), 'utf8');
  writeFileSync(new URL(FORK_MANIFEST, repoRoot), forkNightlyOnlyManifest(upstreamSource));
  console.log(`Wrote ${FORK_MANIFEST}.`);
}
