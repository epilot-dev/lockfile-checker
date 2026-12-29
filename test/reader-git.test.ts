import { describe, it, expect, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { devNull, tmpdir } from 'node:os';
import { join } from 'node:path';
import { createFileReader, extractPackagesUnderReview } from '../src/extract.js';
import { FIXTURES_ROOT } from './util/reader.js';

// These tests run the production reader against a real git repository. The
// path semantics under test are git's own (`<ref>:<path>` is resolved from the
// repository root, `ls-tree` filters by the working directory), so a faked
// `exec` would only restate the implementation.

const NESTED = 'services/api';

function run(cmd: string, args: readonly string[], cwd: string) {
  const r = spawnSync(cmd, [...args], { cwd, encoding: 'utf8' });
  return { stdout: r.stdout ?? '', stderr: r.stderr ?? '', code: r.status ?? 1 };
}

function git(cwd: string, ...args: string[]): void {
  const r = run(
    'git',
    [
      '-c', 'user.name=test',
      '-c', 'user.email=test@example.com',
      '-c', 'commit.gpgsign=false',
      '-c', `core.hooksPath=${devNull}`,
      ...args,
    ],
    cwd,
  );
  if (r.code !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
}

const repos: string[] = [];
afterEach(async () => {
  await Promise.all(repos.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

/**
 * Build the layout the CI job meets in a repository with more than one
 * project: one lockfile at the root, another one in a sub-project. The base
 * commit holds `root` and `nestedBase`; the working tree then moves the
 * sub-project to `nestedHead` and leaves the root alone. Returns the
 * sub-project's directory, which is where the tool runs.
 */
async function repoWithNestedProject(fixtures: {
  root: string;
  nestedBase: string;
  nestedHead: string;
}): Promise<string> {
  const repo = await mkdtemp(join(tmpdir(), 'lq-git-'));
  repos.push(repo);
  const nested = join(repo, NESTED);
  await cp(join(FIXTURES_ROOT, fixtures.root), repo, { recursive: true });
  await cp(join(FIXTURES_ROOT, fixtures.nestedBase), nested, { recursive: true });
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'base');
  await cp(join(FIXTURES_ROOT, fixtures.nestedHead), nested, { recursive: true });
  return nested;
}

function realReader(cwd: string) {
  return createFileReader({
    cwd,
    fs: { readFile: (p, e) => readFile(p, e), readdir: (p, o) => readdir(p, o) },
    exec: async (cmd, args, dir) => run(cmd, args, dir),
  });
}

function diffAgainstHead(cwd: string) {
  return extractPackagesUnderReview({ mode: 'diff', baseRef: 'HEAD', reader: realReader(cwd) });
}

const fmtKey = (p: { name: string; version: string }) => `${p.name}@${p.version}`;

describe('createFileReader — run from a sub-project of a real git repository', () => {
  // The root lockfile is the same kind as the nested one but locks a different
  // version of `is-number`. Compared with it, the nested lockfile would also
  // report `is-number@6.0.0`, which the change under review did not add.
  it.each(['pnpm', 'npm', 'yarn-v1', 'yarn-berry'])(
    '%s: the base is the same lockfile at the ref, not the one at the repository root',
    async (fmt) => {
      const cwd = await repoWithNestedProject({
        root: `${fmt}/head-bump`,
        nestedBase: `${fmt}/base`,
        nestedHead: `${fmt}/head-add`,
      });
      const r = await diffAgainstHead(cwd);
      expect(r.setUnderReview.map(fmtKey)).toEqual(['lodash.snakecase@4.1.1']);
      expect(r.warnings).toEqual([]);
    },
  );

  // Yarn workspace members are found by listing directories at the ref. From a
  // sub-project those listings have to be of the sub-project's directories.
  it('yarn workspace: members at the ref are listed from the sub-project', async () => {
    const cwd = await repoWithNestedProject({
      root: 'yarn-v1/head-bump',
      nestedBase: 'yarn-v1/workspace/base',
      nestedHead: 'yarn-v1/workspace/head-add-via-member',
    });
    const r = await diffAgainstHead(cwd);
    expect(r.setUnderReview.map(fmtKey)).toEqual(['lodash.camelcase@4.3.0']);
    expect(r.warnings).toEqual([]);
  });

  // Workspace globs reach the reader as written in the manifest (`./apps/*`
  // is as valid as `apps/*`), while git prints the names it lists normalised,
  // and quoted when a path has non-ASCII characters.
  it('listAtRefDir returns child names however the path is written', async () => {
    const repo = await mkdtemp(join(tmpdir(), 'lq-git-'));
    repos.push(repo);
    const cwd = join(repo, NESTED);
    for (const dir of ['apps/a', 'apps/b', 'straße/group/x']) {
      await mkdir(join(cwd, dir), { recursive: true });
      await writeFile(join(cwd, dir, 'package.json'), '{}');
    }
    git(repo, 'init', '-q', '-b', 'main');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'base');

    const reader = realReader(cwd);
    expect(await reader.listAtRefDir('HEAD', 'apps')).toEqual(['a', 'b']);
    expect(await reader.listAtRefDir('HEAD', './apps')).toEqual(['a', 'b']);
    expect(await reader.listAtRefDir('HEAD', 'straße/group')).toEqual(['x']);
    expect(await reader.listAtRefDir('HEAD', '.')).toEqual(['apps', 'straße']);
    expect(await reader.listAtRefDir('HEAD', 'not-there')).toEqual([]);
    await expect(reader.listAtRefDir('no-such-ref', 'apps')).rejects.toThrow(/not a valid object name/i);
  });
});
