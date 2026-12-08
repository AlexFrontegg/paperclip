import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { upstreamFilesChangedBetween } from '../frontegg-upstream-edits.mjs';
import { archiveUpstreamWorkflows } from '../frontegg-archive-upstream-workflows.mjs';

function forkWithUpstreamRelease() {
  const directory = mkdtempSync(path.join(tmpdir(), 'frontegg-upstream-edits-'));
  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args],
    { cwd: directory, encoding: 'utf8' }).trim();
  const write = (file, content) => {
    mkdirSync(path.dirname(path.join(directory, file)), { recursive: true });
    writeFileSync(path.join(directory, file), content);
  };
  const remove = (file) => rmSync(path.join(directory, file));
  const commit = () => { git('add', '-A'); git('commit', '-q', '-m', 'step'); return git('rev-parse', 'HEAD'); };
  git('init', '-q', '-b', 'deploy');
  write('.github/scripts/check.mjs', 'upstream check');
  write('.github/workflows/release.yml', 'upstream release');
  write('scripts/run.mjs', 'upstream runner');
  write('server/feature.ts', 'upstream feature');
  write('.github/CODEOWNERS', '* @upstream/owners');
  const release = commit();
  git('tag', 'v1');
  mkdirSync(path.join(directory, '.github/archive/workflows'), { recursive: true });
  git('mv', '.github/workflows/release.yml', '.github/archive/workflows/release.yml');
  write('.github/workflows/frontegg-ci.yml', 'fork ci');
  write('.github/frontegg-upstream-release', `v1 ${release}\n`);
  const base = commit();
  const changed = () => upstreamFilesChangedBetween(base, commit(), directory);
  return { directory, write, remove, git, changed, cleanup: () => rmSync(directory, { recursive: true, force: true }) };
}

test('flags a pull request that edits an upstream CI file or an archived upstream workflow', () => {
  const fork = forkWithUpstreamRelease();
  try {
    fork.write('.github/scripts/check.mjs', 'fork tweak');
    fork.write('.github/archive/workflows/release.yml', 'fork tweak');
    fork.write('scripts/run.mjs', 'fork tweak');
    assert.deepEqual(fork.changed().sort(), ['.github/archive/workflows/release.yml', '.github/scripts/check.mjs', 'scripts/run.mjs']);
  } finally {
    fork.cleanup();
  }
});

test('flags an upstream workflow made active again or an upstream CI file deleted', () => {
  const fork = forkWithUpstreamRelease();
  try {
    fork.write('.github/workflows/release.yml', 'upstream release');
    fork.remove('scripts/run.mjs');
    assert.deepEqual(fork.changed().sort(), ['.github/workflows/release.yml', 'scripts/run.mjs']);
  } finally {
    fork.cleanup();
  }
});

test('passes frontegg files, product code, known fork edits, and files restored to upstream', () => {
  const fork = forkWithUpstreamRelease();
  try {
    fork.write('.github/workflows/frontegg-ci.yml', 'fork ci, changed');
    fork.write('.github/scripts/frontegg-new.mjs', 'fork script');
    fork.write('server/feature.ts', 'fork feature');
    fork.write('.github/CODEOWNERS', '* @frontegg/owners');
    assert.deepEqual(fork.changed(), []);
    fork.write('.github/scripts/check.mjs', 'fork tweak');
    fork.changed();
    fork.write('.github/scripts/check.mjs', 'upstream check');
    assert.deepEqual(fork.changed(), []);
  } finally {
    fork.cleanup();
  }
});

test('checks a sync against the release it records, so a leftover fork edit still fails', () => {
  const fork = forkWithUpstreamRelease();
  try {
    fork.git('checkout', '-q', 'v1');
    fork.write('.github/scripts/check.mjs', 'upstream check, next release');
    fork.git('add', '-A');
    fork.git('commit', '-q', '-m', 'next release');
    fork.git('tag', 'v2');
    fork.git('checkout', '-q', 'deploy');
    fork.git('merge', '-q', '--no-edit', 'v2');
    archiveUpstreamWorkflows('v2', fork.directory);
    assert.deepEqual(fork.changed(), []);
    fork.write('scripts/run.mjs', 'fork tweak left by conflict resolution');
    assert.deepEqual(fork.changed(), ['scripts/run.mjs']);
  } finally {
    fork.cleanup();
  }
});

test('a sync archives new upstream workflows and records the release it merged', () => {
  const fork = forkWithUpstreamRelease();
  try {
    fork.write('.github/workflows/new-upstream.yml', 'new upstream workflow');
    fork.git('add', '-A');
    fork.git('commit', '-q', '-m', 'merge release');
    fork.git('tag', 'v2');
    assert.deepEqual(archiveUpstreamWorkflows('v2', fork.directory), ['new-upstream.yml']);
    assert.equal(existsSync(path.join(fork.directory, '.github/workflows/new-upstream.yml')), false);
    assert.equal(readFileSync(path.join(fork.directory, '.github/archive/workflows/new-upstream.yml'), 'utf8'), 'new upstream workflow');
    assert.equal(readFileSync(path.join(fork.directory, '.github/frontegg-upstream-release'), 'utf8'),
      `v2 ${fork.git('rev-parse', 'v2^{commit}')}\n`);
    assert.ok(existsSync(path.join(fork.directory, '.github/workflows/frontegg-ci.yml')));
  } finally {
    fork.cleanup();
  }
});
