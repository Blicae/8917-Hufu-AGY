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

test('install-plugin copies all verified files, supports --check, and blocks self-overwrite', () => {
  const root = process.cwd();
  const script = path.join(root, 'scripts', 'install-plugin.ts');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hufu-install-test-'));

  try {
    const installOut = execFileSync(process.execPath, [script, '--dest', tmpDir], {
      cwd: root,
      encoding: 'utf8',
      windowsHide: true,
    });
    const n = String(PLUGIN_FILES.length);
    assert.match(installOut, new RegExp(`${n}/${n} files verified`));

    for (const rel of PLUGIN_FILES) {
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
    assert.match(checkOut, new RegExp(`check .*\\(${n}/${n} files verified\\)`));

    assert.throws(
      () => execFileSync(process.execPath, [script, '--dest', root], { cwd: root, encoding: 'utf8', windowsHide: true, stdio: 'pipe' }),
      /Refusing to overwrite source repository/,
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
