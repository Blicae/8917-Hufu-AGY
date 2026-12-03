import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { openCtx } from '../src/mcp-snapshot.ts';
import { runSubmitWave } from '../src/mcp-submit.ts';
import { writeSetsOverlap } from '../src/slots.ts';
import { assertSha40, fileMatchesAllowed, hasUnsupportedAllowedGlob, type Sha40 } from '../src/types.ts';
import { replayVerifyPatch, type VerifyPatchDetail } from '../src/verify-gate.ts';

test('allowed_files matches exact paths, directory prefixes, and normalized single or recursive globs', () => {
  const cases = [
    ['src/a.ts', 'src/a.ts', true],
    ['src/a.tsx', 'src/a.ts', false],
    ['src/deep/a.ts', './src/', true],
    ['src2/a.ts', 'src', false],
    ['tests\\parser.test.ts', 'tests\\*.test.ts', true],
    ['tests/deep/parser.test.ts', 'tests/*.test.ts', false],
    ['tests/parser.test.ts/more', 'tests/*.test.ts', false],
    ['src/a.ts', 'src/**/*.ts', true],
    ['src/deep/a.ts', 'src/**/*.ts', true],
    ['src/deep/a.js', 'src/**/*.ts', false],
    ['apps/backend/tests/modules/deep/test_a.py', 'apps/backend/tests/**/*.py', true],
    ['dir/ab', 'dir/a*b', true],
    ['dir/a/x/b', 'dir/a*b', false],
    ['dir/sub', 'dir/sub/**', true],
    ['dir/[old].ts', 'dir/[old].ts', true],
    ['dir/o.ts', 'dir/[old].ts', false],
    ['dir/a.ts', '**/*.ts', false],
  ] as const;
  for (const [file, pattern, expected] of cases) {
    assert.equal(fileMatchesAllowed(file, [pattern]), expected, `${file} vs ${pattern}`);
  }
});

const overlaps = [
  ['dir/*.py', 'dir/sub/**', false],
  ['dir/*.py', 'dir/sub', false],
  ['dir/*.py', 'dir/foo.py', true],
  ['dir/*.py', 'dir/*.ts', false],
  ['dir/**/*.py', 'dir/sub/**', true],
  ['dir/a*b*c', 'dir/ab*bc', true],
  ['dir/a*b*c', 'dir/a*c*b', false],
  ['dir/*/a.py', 'dir/sub/**/a.py', true],
  ['dir/sub/**/a.py', 'dir/other/**/a.py', false],
] as const;

test('slot write sets intersect at the correct depth and segment language', () => {
  for (const [a, b, expected] of overlaps) {
    assert.equal(writeSetsOverlap([a], [b], false), expected, `${a} vs ${b}`);
    assert.equal(writeSetsOverlap([b], [a], false), expected, `${b} vs ${a}`);
  }
  assert.equal(writeSetsOverlap(['DIR/*.PY'], ['dir/foo.py'], true), true);
});

function repoFixture(t: TestContext) {
  const repo = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'hufu-glob-')));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const git = (cwd: string, args: string[]) => {
    const run = spawnSync('git', ['-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=', ...args], { cwd, encoding: 'utf8', shell: false, windowsHide: true });
    assert.ifError(run.error);
    return { code: run.status, stdout: run.stdout, stderr: run.stderr };
  };
  const checkedGit = (...args: string[]) => {
    const run = git(repo, args);
    assert.equal(run.code, 0, `${args.join(' ')}: ${run.stderr}`);
    return run.stdout.trim();
  };
  const commit = (message: string) => {
    checkedGit('add', '-A');
    checkedGit('commit', '-m', message);
    return assertSha40(checkedGit('rev-parse', 'HEAD'), 'fixture commit');
  };
  checkedGit('init', '-b', 'main');
  checkedGit('config', 'user.name', 'Glob Fixture');
  checkedGit('config', 'user.email', 'glob-fixture@example.com');
  return { repo, git, checkedGit, commit };
}

test('hufu_submit_wave rejects unsupported globs and shares slot collision rules', async (t) => {
  const { repo, commit } = repoFixture(t);
  fs.writeFileSync(path.join(repo, 'README.md'), 'base\n');
  const base_sha = commit('base');
  fs.mkdirSync(path.join(repo, '.hufu'));
  fs.writeFileSync(path.join(repo, '.hufu', 'config.json'), JSON.stringify({ tracker: { kind: 'local' } }));
  const saved = { HUFU_USER_CONFIG: process.env.HUFU_USER_CONFIG, HUFU_DB_PATH: process.env.HUFU_DB_PATH };
  process.env.HUFU_USER_CONFIG = path.join(repo, 'no-user-config.json');
  delete process.env.HUFU_DB_PATH;
  let ctx: ReturnType<typeof openCtx>;
  try { ctx = openCtx(repo, ''); }
  finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
  try {
    const item = (id: string, pattern: string) => ({ id, title: id, base_sha, allowed_files: [pattern] });
    for (const pattern of ['dir/?.py', 'dir/[ab].py', 'dir/a].py', 'dir/{a,b}.py', 'dir/a}.py', './!dir/*.py', '*', '**', './**/*', '**/*.ts', 'src/**.ts', 'src/a**/file', 'src/foo*/', 'src\\foo*\\']) {
      assert.equal(hasUnsupportedAllowedGlob(pattern), true, pattern);
      const ticket = { ...item('invalid', pattern), base_sha: undefined };
      const result = await runSubmitWave(ctx, { kick: false, target_branch: 'missing-ref', tickets: [ticket] }, { mutated: false });
      assert.match(result.content[0]!.text, /^invalid_allowed_files: .*\*\/\*\*/, pattern);
    }
    for (const [index, [a, b, collision]] of overlaps.entries()) {
      const tickets = [item(`a-${index}`, a), item(`b-${index}`, b)];
      const result = await runSubmitWave(ctx, { kick: false, slot: 'parallel-test-fill', tickets }, { mutated: false });
      const response = result.content[0]!.text;
      if (collision) {
        assert.match(response, /^allowed_files_collision:/, response);
        assert.equal(ctx.store.getTicket(tickets[0]!.id), undefined);
      } else {
        assert.match(response, /【虎符 · 派单】/, response);
        for (const ticket of tickets) assert.deepEqual(ctx.store.getTicket(ticket.id)?.allowed_files, ticket.allowed_files);
      }
    }
  } finally { ctx.store.db.close(); }
});

test('local and remote clean rooms replay actual files matching glob and stop out-of-scope changes', async (t) => {
  const { repo, git, checkedGit, commit } = repoFixture(t);
  fs.mkdirSync(path.join(repo, 'src', 'deep'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'src', '[direct].ts'), 'base\n');
  const base = commit('base');
  fs.writeFileSync(path.join(repo, 'src', '[direct].ts'), 'updated\n');
  fs.writeFileSync(path.join(repo, 'src', 'deep', 'added.ts'), 'added\n');
  const head = commit('allowed');
  fs.writeFileSync(path.join(repo, 'src', 'outside.js'), 'outside\n');
  const wide = commit('outside');
  const commands = [[process.execPath, '-e', `
    const assert = require('node:assert/strict'), fs = require('node:fs');
    assert.ok(fs.statSync('.git').isFile());
    assert.equal(fs.readFileSync('src/[direct].ts', 'utf8').trim(), 'updated');
    assert.equal(fs.readFileSync('src/deep/added.ts', 'utf8').trim(), 'added');
    assert.equal(fs.existsSync('src/outside.js'), false);
  `]];
  const port = { git: async (cwd: string, args: string[]) => git(cwd, args), linkDeps: () => Promise.resolve() };
  const allowed = ['src/**/*.ts'];
  const checkReplay = async (verify: (sha: Sha40) => Promise<VerifyPatchDetail>) => {
    const replayed = await verify(head);
    assert.equal(replayed.ok, true, replayed.summary);
    assert.equal(replayed.verifier_cleaned, true);
    const blocked = await verify(wide);
    assert.equal(blocked.code, 'scope_violation', blocked.summary);
    assert.deepEqual(blocked.outside, ['src/outside.js']);
    assert.equal(blocked.verifier_cleaned, true);
    assert.equal(checkedGit('worktree', 'list', '--porcelain').split(/\r?\n\r?\n/).length, 1);
  };
  await t.test('replayVerifyPatch', () => checkReplay((sha) => replayVerifyPatch(port, repo, base, sha, allowed, commands)));
  await t.test('remote verify-patch', () => checkReplay(async (sha) => {
    const input = JSON.stringify({
      op: 'verify-patch', host_cfg: { worktrees_root: path.join(repo, '.git', 'hufu', 'rooms') },
      req: { worktree: repo, base_sha: base, head_sha: sha, allowed_files: allowed, verify_commands: commands },
    });
    const boot = "import fs from 'node:fs'; globalThis.__HUFU_PAYLOAD__ = JSON.parse(fs.readFileSync(0, 'utf8')); await import(process.argv[1]);";
    const worker = new URL('../src/remote-worker.ts', import.meta.url).href;
    const run = spawnSync(process.execPath, ['--input-type=module', '-e', boot, worker], { input, encoding: 'utf8', shell: false, windowsHide: true });
    assert.equal(run.status, 0, run.error?.message ?? `${run.stderr}\n${run.stdout}`);
    return JSON.parse(run.stdout) as VerifyPatchDetail;
  }));
});
