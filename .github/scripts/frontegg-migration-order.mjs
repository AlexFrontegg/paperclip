#!/usr/bin/env node
// Frontegg CI runs only the ordering half of upstream's check-pr-migration-order.mjs, skipping base migrations a PR moves with identical SQL. See doc/CI.md.
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { checkMigrationOrder } from './check-pr-migration-order.mjs';

const MIGRATIONS_DIRECTORY = 'packages/db/src/migrations/';

function gitPaths(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' })
    .split('\0')
    .filter(Boolean);
}

function migrationBlobs(cwd, sha) {
  return new Map(gitPaths(cwd, ['ls-tree', '-r', '-z', sha, '--', MIGRATIONS_DIRECTORY])
    .map((entry) => {
      const [meta, file] = entry.split('\t');
      return [file, meta.split(' ')[2]];
    })
    .filter(([file]) => file.endsWith('.sql')));
}

export function migrationOrderBetween(baseSha, headSha, cwd = process.cwd()) {
  const baseMigrationFiles = gitPaths(cwd, ['ls-tree', '-r', '--name-only', '-z', baseSha, '--', MIGRATIONS_DIRECTORY])
    .filter((file) => file.endsWith('.sql'));
  const prMigrationFiles = gitPaths(cwd, [
    'diff', '--name-only', '--no-renames', '--diff-filter=A', '-z', `${baseSha}...${headSha}`, '--', MIGRATIONS_DIRECTORY,
  ]).filter((file) => file.endsWith('.sql'));
  const baseBlobs = migrationBlobs(cwd, baseSha);
  const headBlobs = migrationBlobs(cwd, headSha);
  const addedBlobs = new Set(prMigrationFiles.map((file) => headBlobs.get(file)));
  const movedBaseMigrations = new Set(
    [...baseBlobs].filter(([file, blob]) => !headBlobs.has(file) && addedBlobs.has(blob)).map(([file]) => file),
  );
  return checkMigrationOrder(baseMigrationFiles.filter((file) => !movedBaseMigrations.has(file)), prMigrationFiles);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [baseSha, headSha] = process.argv.slice(2);
  if (!/^[0-9a-f]{40}$/i.test(baseSha ?? '') || !/^[0-9a-f]{40}$/i.test(headSha ?? '')) {
    console.error('Usage: frontegg-migration-order.mjs <40-character base SHA> <40-character head SHA>');
    process.exit(2);
  }
  const result = migrationOrderBetween(baseSha, headSha);
  if (!result.passed) {
    console.error(`::error title=Migration numbers must follow the target branch::${result.message.replaceAll('%', '%25').replaceAll('\n', '%0A')}`);
    console.error(result.message);
    process.exit(1);
  }
  console.log(result.message);
}
