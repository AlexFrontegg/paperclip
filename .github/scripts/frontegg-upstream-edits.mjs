#!/usr/bin/env node
// Upstream syncs conflict wherever the fork edits upstream's CI files. See doc/CI.md.
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const RELEASE_RECORD = '.github/frontegg-upstream-release';
export const GUARDED_DIRECTORIES = ['.github/', 'scripts/'];
export const KNOWN_FORK_EDITS = new Set(['.github/CODEOWNERS', '.github/dependabot.yml', 'scripts/run-vitest-stable.mjs']);
const ACTIVE_WORKFLOWS = '.github/workflows/';
const ARCHIVED_WORKFLOWS = '.github/archive/workflows/';

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
}

function blobAt(cwd, revision, file) {
  try {
    return git(cwd, ['rev-parse', '--verify', '--quiet', `${revision}:${file}`]).trim();
  } catch {
    return null;
  }
}

export function upstreamCommitAt(cwd, revision) {
  return git(cwd, ['show', `${revision}:${RELEASE_RECORD}`]).trim().split(/\s+/)[1];
}

export function upstreamFilesChangedBetween(baseSha, headSha, cwd = process.cwd()) {
  const upstreamCommit = upstreamCommitAt(cwd, headSha);
  const changedFiles = git(cwd, ['diff', '--name-only', '--no-renames', '-z', `${baseSha}...${headSha}`])
    .split('\0').filter(Boolean);
  return changedFiles
    .filter((file) => GUARDED_DIRECTORIES.some((directory) => file.startsWith(directory)) && !KNOWN_FORK_EDITS.has(file))
    .filter((file) => {
      const workflowName = [ACTIVE_WORKFLOWS, ARCHIVED_WORKFLOWS].find((directory) => file.startsWith(directory));
      const upstreamPath = workflowName ? `${ACTIVE_WORKFLOWS}${file.slice(workflowName.length)}` : file;
      const forkPath = workflowName ? `${ARCHIVED_WORKFLOWS}${file.slice(workflowName.length)}` : file;
      const upstreamBlob = blobAt(cwd, upstreamCommit, upstreamPath);
      if (upstreamBlob === null) return false;
      const activeUpstreamWorkflow = file.startsWith(ACTIVE_WORKFLOWS) && blobAt(cwd, headSha, file) !== null;
      return activeUpstreamWorkflow || blobAt(cwd, headSha, forkPath) !== upstreamBlob;
    });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [baseSha, headSha] = process.argv.slice(2);
  const edited = upstreamFilesChangedBetween(baseSha, headSha);
  if (edited.length > 0) {
    const message = [
      'This PR leaves upstream-owned CI files different from upstream:',
      ...edited.map((file) => `- ${file}`),
      'Put Frontegg changes in a frontegg-* file instead, or restore these files. See doc/CI.md.',
    ].join('\n');
    console.error(`::error title=Upstream CI file edited::${message.replaceAll('\n', '%0A')}`);
    console.error(message);
    process.exit(1);
  }
  console.log('Upstream-owned CI files match upstream.');
}
