import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { migrationOrderBetween } from '../frontegg-migration-order.mjs';

const MIGRATIONS = 'packages/db/src/migrations';

function repository() {
  const directory = mkdtempSync(path.join(tmpdir(), 'frontegg-migration-order-'));
  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args],
    { cwd: directory, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'deploy');
  mkdirSync(path.join(directory, MIGRATIONS), { recursive: true });
  const write = (name, sql) => writeFileSync(path.join(directory, MIGRATIONS, `${name}.sql`), sql);
  const remove = (name) => rmSync(path.join(directory, MIGRATIONS, `${name}.sql`));
  const commit = () => { git('add', '-A'); git('commit', '-q', '-m', 'step'); return git('rev-parse', 'HEAD'); };
  return { directory, write, remove, commit, cleanup: () => rmSync(directory, { recursive: true, force: true }) };
}

test('passes new migrations that follow the target branch', () => {
  const repo = repository();
  try {
    repo.write('0001_base', 'create table a ();');
    const base = repo.commit();
    repo.write('0002_next', 'create table b ();');
    const head = repo.commit();
    assert.equal(migrationOrderBetween(base, head, repo.directory).passed, true);
  } finally {
    repo.cleanup();
  }
});

test('fails a new migration numbered inside the target branch history', () => {
  const repo = repository();
  try {
    repo.write('0001_base', 'create table a ();');
    repo.write('0003_base', 'create table c ();');
    const base = repo.commit();
    repo.write('0002_late', 'create table b ();');
    const head = repo.commit();
    const result = migrationOrderBetween(base, head, repo.directory);
    assert.equal(result.passed, false);
    assert.match(result.message, /0002_late\.sql/);
  } finally {
    repo.cleanup();
  }
});

test('passes a sync that replaces a fork migration with the same SQL under an upstream number', () => {
  const repo = repository();
  try {
    repo.write('0451_upstream', 'create table a ();');
    repo.write('0452_fork_indexes', 'create index i on a (id);');
    const base = repo.commit();
    repo.remove('0452_fork_indexes');
    repo.write('0452_upstream_other', 'create table b ();');
    repo.write('0456_upstream_indexes', 'create index i on a (id);');
    const head = repo.commit();
    assert.equal(migrationOrderBetween(base, head, repo.directory).passed, true);
  } finally {
    repo.cleanup();
  }
});
