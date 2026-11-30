import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const root = process.cwd();
const CALL_RE = /\b(?:spawnSync|execFileSync|execFile|spawn)\s*\(/g;
const PEM_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/;
const TOKEN_RE = /(?:^|[^A-Za-z0-9_])(?:ghp_|gho_|ghu_|ghs_|ghr_|github_pat_|glpat-|gldt-|glrt-|xox[baprs]-|AKIA|AIza)[A-Za-z0-9+/_=-]{16,}/;
const HOST_RE = /(?:^|[^A-Za-z0-9@.-])(?:[a-z0-9-]+\.)+(?:internal|corp|intra|lan)(?![A-Za-z0-9-])/i;
const RFC1918_RE = /\b(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3})\b/;
const HOME_RE = /(?:[A-Za-z]:\\Users\\[^\\\s'"]+|\/Users\/[^/\s'"]+|\/home\/[^/\s'"]+)/;
const BANNED = [ 'quota_' + 'gate', 'pi-' + 'minimax', 'pi-' + 'glm', 'z' + 'code', 'tenant_' + 'slots_full', 'codex-' + 'sol', 'grok-4' + '.7', 'DOCS-' + '663', 'grok-' + 'cli' ];

function walkTs(dir: string): string[] {
  const out: string[] = [];
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) out.push(...walkTs(full));
    else if (ent.isFile() && ent.name.endsWith('.ts')) out.push(full);
  }
  return out;
}

function sources(): string[] {
  const scripts = fs.readdirSync(path.join(root, 'scripts')).filter((name) => name.endsWith('.ts')).map((name) => path.join(root, 'scripts', name));
  return [...walkTs(path.join(root, 'src')), ...scripts];
}

function leak(text: string): string {
  const pem = PEM_RE.exec(text);
  if (pem) return pem[0];
  const token = TOKEN_RE.exec(text);
  if (token) return token[0].slice(0, 24);
  const host = HOST_RE.exec(text);
  if (host) return host[0];
  const ip = RFC1918_RE.exec(text);
  if (ip) return ip[0];
  const home = HOME_RE.exec(text);
  if (home) return home[0];
  for (const word of BANNED) if (text.includes(word)) return word;
  return '';
}

test('recursive hygiene covers child_process spawns, runtime deps, and leaked secrets', () => {
  const files = sources();
  const rels = files.map((file) => path.relative(root, file).replaceAll('\\', '/'));
  assert.ok(rels.includes('src/mcp-server.ts'));
  assert.ok(rels.includes('src/mcp-cards.ts'));
  assert.ok(rels.includes('src/mcp-reconcile.ts'));
  assert.ok(rels.includes('src/mcp-snapshot.ts'));
  assert.ok(rels.includes('src/ui/panel.ts'));
  assert.ok(rels.includes('scripts/build.ts'));
  assert.equal(rels.some((rel) => rel.startsWith('tests/')), false);

  let calls = 0;
  for (const file of files) {
    const text = fs.readFileSync(file, 'utf8');
    const rel = path.relative(root, file).replaceAll('\\', '/');
    assert.equal(/\bshell\s*:\s*true\b/.test(text), false, `${rel} sets shell: true`);
    for (const match of text.matchAll(CALL_RE)) {
      calls += 1;
      const snippet = text.slice(match.index ?? 0, (match.index ?? 0) + 480);
      assert.match(snippet, /\bshell\s*:\s*false\b/, `${rel} child_process call missing shell: false`);
      assert.match(snippet, /\bwindowsHide\s*:\s*true\b/, `${rel} child_process call missing windowsHide: true`);
    }
    assert.equal(leak(text), '', `${rel} leaked secret or private host: ${leak(text)}`);
  }
  assert.ok(calls >= 10, `expected child_process callsites, found ${calls}`);

  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')) as { dependencies?: unknown };
  assert.deepEqual(pkg.dependencies ?? {}, {});
});
