import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const root = process.cwd();
const CALL_RE = /\b(?:spawnSync|execFileSync|execFile|spawn)\s*\(/g;
const PEM_RE = /-----BEGIN ([A-Z0-9 ]*PRIVATE KEY)-----/;
const PLAIN_TOKEN_RE = /\b(?:gh[pousr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16})\b/;
const DASH_TOKEN_RE = /(?<![A-Za-z0-9_-])(?:glpat-[A-Za-z0-9\-_]{16,}|gldt-[A-Za-z0-9\-_]{16,}|glrt-[A-Za-z0-9\-_]{16,}|sk-[A-Za-z0-9\-_]{20,}|xox[baprs]-[A-Za-z0-9\-]{16,}|AIza[0-9A-Za-z\-_]{35})(?![A-Za-z0-9_-])/;
const HOST_RE = /(?:^|[^A-Za-z0-9@.-])(?:[a-z0-9-]+\.)+(?:internal|corp|intra|lan)(?![A-Za-z0-9-])/i;
const RFC1918_RE = /\b(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3})\b/;
const HOME_RE = /(?:[A-Za-z]:\\Users\\[^\\\s'"]+|\/Users\/[^/\s'"]+|\/home\/[^/\s'"]+)/;
const BANNED = ['quota_' + 'gate', 'pi-' + 'minimax', 'pi-' + 'glm', 'z' + 'code', 'tenant_' + 'slots_full', 'codex-' + 'sol', 'grok-4' + '.7', 'DOCS-' + '663', 'grok-' + 'cli'];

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

function lineOfIndex(text: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index && i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

export function findLeak(text: string): { rule: string; line: number } | null {
  const checks: Array<[string, RegExp]> = [
    ['pem', PEM_RE],
    ['token', PLAIN_TOKEN_RE],
    ['token', DASH_TOKEN_RE],
    ['private_host', HOST_RE],
    ['rfc1918', RFC1918_RE],
    ['home_path', HOME_RE],
  ];
  for (const [rule, re] of checks) {
    const m = re.exec(text);
    if (m) return { rule, line: lineOfIndex(text, m.index) };
  }
  for (const word of BANNED) {
    const idx = text.indexOf(word);
    if (idx >= 0) return { rule: 'banned_term', line: lineOfIndex(text, idx) };
  }
  return null;
}

export function extractCallSnippet(text: string, openParenIdx: number): string {
  let depth = 0;
  let quote: "'" | '"' | '`' | null = null;
  let inLineComment = false;
  let inBlockComment = false;
  for (let i = openParenIdx; i < text.length; i += 1) {
    const ch = text[i]!;
    const next = text[i + 1] ?? '';
    if (inLineComment) {
      if (ch === '\n') inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      if (ch === '*' && next === '/') { inBlockComment = false; i += 1; }
      continue;
    }
    if (quote) {
      if (ch === '\\') { i += 1; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '/' && next === '/') { inLineComment = true; i += 1; continue; }
    if (ch === '/' && next === '*') { inBlockComment = true; i += 1; continue; }
    if (ch === "'" || ch === '"' || ch === '`') { quote = ch; continue; }
    if (ch === '(') depth += 1;
    else if (ch === ')') {
      depth -= 1;
      if (depth === 0) return text.slice(openParenIdx, i + 1);
    }
  }
  return text.slice(openParenIdx);
}

export function checkChildProcessCalls(text: string, rel: string): number {
  assert.equal(/\bshell\s*:\s*true\b/.test(text), false, `${rel} sets shell: true`);
  let calls = 0;
  for (const match of text.matchAll(CALL_RE)) {
    calls += 1;
    const matchIdx = match.index ?? 0;
    const openIdx = text.indexOf('(', matchIdx);
    const snippet = extractCallSnippet(text, openIdx);
    const line = lineOfIndex(text, matchIdx);
    assert.match(snippet, /\bshell\s*:\s*false\b/, `${rel}:${line} child_process call missing shell: false`);
    assert.match(snippet, /\bwindowsHide\s*:\s*true\b/, `${rel}:${line} child_process call missing windowsHide: true`);
  }
  return calls;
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
    calls += checkChildProcessCalls(text, rel);
    const hit = findLeak(text);
    assert.equal(hit, null, hit ? `${rel}:${hit.line} violated hygiene rule ${hit.rule}` : '');
  }
  assert.ok(calls >= 10, `expected child_process callsites, found ${calls}`);

  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')) as { dependencies?: unknown };
  assert.deepEqual(pkg.dependencies ?? {}, {});
});

test('hygiene helpers catch sk- tokens without leaking values and reject missing windowsHide on adjacent spawns', () => {
  const synthToken = 'sk-' + 'syntheticTestSecretToken123456';
  const hit = findLeak(`line1\nconst key = "${synthToken}";\n`);
  assert.deepEqual(hit, { rule: 'token', line: 2 });

  const twoSpawns = [
    "spawn('node', ['a.js'], { shell: false });",
    "spawn('node', ['b.js'], { shell: false, windowsHide: true });",
  ].join('\n');
  assert.throws(() => checkChildProcessCalls(twoSpawns, 'synthetic.ts'), /synthetic\.ts:1 child_process call missing windowsHide: true/);
});
