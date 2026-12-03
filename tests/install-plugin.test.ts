import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { PLUGIN_FILES } from '../scripts/install-plugin.ts';

function sha256(filePath: string): string {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

const EXPECTED_PLUGIN_FILES = [
  'plugin.json',
  'hooks.json',
  'mcp_config.json',
  'assets/logo.png',
  'rules/AGENTS.md',
  'skills/hufu-setup/SKILL.md',
  'skills/hufu-counsel/SKILL.md',
  'skills/hufu-handoff/SKILL.md',
  'dist/mcp-server.mjs',
  'dist/hooks.mjs',
  'dist/local-runner.mjs',
  'dist/ssh-runner.mjs',
  'dist/remote-worker.mjs',
  'dist/app.html',
] as const;

test('install-plugin copies all verified files, supports --check, and blocks self-overwrite', () => {
  const root = process.cwd();
  const script = path.join(root, 'scripts', 'install-plugin.ts');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hufu-install-test-'));

  try {
    assert.deepEqual([...PLUGIN_FILES], [...EXPECTED_PLUGIN_FILES]);
    const installOut = execFileSync(process.execPath, [script, '--dest', tmpDir], {
      cwd: root,
      encoding: 'utf8',
      windowsHide: true,
    });
    assert.match(installOut, /14\/14 files verified/);

    for (const rel of EXPECTED_PLUGIN_FILES) {
      const src = path.join(root, rel);
      const dst = path.join(tmpDir, rel);
      assert.equal(fs.existsSync(dst), true, `missing installed file ${rel}`);
      assert.equal(sha256(dst), sha256(src), `sha256 mismatch for ${rel}`);
    }

    const checkOut = execFileSync(process.execPath, [script, '--check', '--dest', tmpDir], {
      cwd: root,
      encoding: 'utf8',
      windowsHide: true,
    });
    assert.match(checkOut, /check .*\(14\/14 files verified\)/);

    const retired = path.join(tmpDir, 'dist', 'remote-worker.py');
    const extra = path.join(tmpDir, 'dist', 'local-note.txt');
    fs.writeFileSync(retired, 'retired worker');
    fs.writeFileSync(extra, 'keep');
    assert.throws(
      () => execFileSync(process.execPath, [script, '--check', '--dest', tmpDir], { cwd: root, encoding: 'utf8', windowsHide: true, stdio: 'pipe' }),
      /retired file present: dist\/remote-worker\.py/,
    );
    assert.equal(fs.readFileSync(retired, 'utf8'), 'retired worker');
    execFileSync(process.execPath, [script, '--dest', tmpDir], { cwd: root, encoding: 'utf8', windowsHide: true });
    assert.equal(fs.existsSync(retired), false);
    assert.equal(fs.readFileSync(extra, 'utf8'), 'keep');

    const source = fs.readFileSync(script, 'utf8');
    assert.match(source, /const tmp = `\$\{dst\}\.tmp\.\$\{process\.pid\}`/);
    assert.match(source, /fs\.copyFileSync\(src, tmp\)/);
    assert.match(source, /fs\.renameSync\(tmp, dst\)/);
    assert.doesNotMatch(source, /fs\.copyFileSync\(src, dst\)/);

    assert.throws(
      () => execFileSync(process.execPath, [script, '--dest', root], { cwd: root, encoding: 'utf8', windowsHide: true, stdio: 'pipe' }),
      /Refusing to overwrite source repository/,
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('loc gate exits 0 at 800 lines and fails non-zero at 801 lines', () => {
  const locScript = path.join(process.cwd(), 'scripts', 'loc.ts');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hufu-loc-test-'));
  try {
    fs.mkdirSync(path.join(tmpDir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, 'src', 'ok.ts'), `${'const x = 1;\n'.repeat(799)}const y = 2;`, 'utf8');
    const okOut = execFileSync(process.execPath, [locScript], { cwd: tmpDir, encoding: 'utf8', windowsHide: true });
    assert.match(okOut, /^800\t/m);

    fs.writeFileSync(path.join(tmpDir, 'src', 'over.ts'), `${'const x = 1;\n'.repeat(800)}const y = 2;`, 'utf8');
    assert.throws(
      () => execFileSync(process.execPath, [locScript], { cwd: tmpDir, encoding: 'utf8', windowsHide: true, stdio: 'pipe' }),
      /has 801 lines \(max 800\)/,
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
