#!/usr/bin/env node
// Run on a sync branch after merging an upstream release, before pushing. See doc/CI.md.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { RELEASE_RECORD } from './frontegg-upstream-edits.mjs';

export function archiveUpstreamWorkflows(releaseTag, cwd = process.cwd()) {
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  const releaseCommit = git('rev-parse', '--verify', `${releaseTag}^{commit}`);
  mkdirSync(`${cwd}/.github/archive/workflows`, { recursive: true });
  const archived = [];
  for (const name of readdirSync(`${cwd}/.github/workflows`).sort()) {
    if (name.startsWith('frontegg-')) continue;
    const destination = `.github/archive/workflows/${name}`;
    if (existsSync(`${cwd}/${destination}`)) throw new Error(`${destination} already exists; resolve it by hand`);
    git('mv', `.github/workflows/${name}`, destination);
    archived.push(name);
  }
  writeFileSync(`${cwd}/${RELEASE_RECORD}`, `${releaseTag} ${releaseCommit}\n`);
  git('add', RELEASE_RECORD);
  return archived;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [releaseTag] = process.argv.slice(2);
  if (!releaseTag) {
    console.error('Usage: frontegg-archive-upstream-workflows.mjs <upstream release tag>');
    process.exit(2);
  }
  const archived = archiveUpstreamWorkflows(releaseTag);
  console.log(archived.length ? `Archived: ${archived.join(', ')}` : 'No new upstream workflows.');
}
