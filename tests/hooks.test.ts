import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { clipUtf8, hookCursorPath, inspectHandoff, readSessionHealth, redactSecrets, runHook, sessionHealthPath } from '../src/hooks.ts';
import { loadConfig } from '../src/types.ts';

const NOTE = '\n…[已截断：STATE.md 超过 2KB]';
const MARKER = 'MARKER_SECRET_DO_NOT_LEAK';
const root = process.cwd();
const hook = path.join(root, 'src', 'hooks.ts');

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'hufu-hooks-'));
}

function runCli(args: string[], stdin: string): Promise<{ code: number; stdout: string; stderr: string; ms: number }> {
  return new Promise((resolve, reject) => {
    const started = performance.now();
    const child = spawn(process.execPath, [hook, ...args], { cwd: root, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code: code ?? 1, stdout, stderr, ms: performance.now() - started }));
    child.stdin.end(stdin);
  });
}

function isInside(parent: string, child: string): boolean {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function cleanupCursor(cwd: string, conversationId?: string): void {
  const file = hookCursorPath(cwd, conversationId);
  fs.rmSync(file, { force: true });
  const parent = path.dirname(file);
  if (parent.includes(`${path.sep}.hufu${path.sep}hook-cursors${path.sep}`)) fs.rmSync(parent, { recursive: true, force: true });
}

function messageOf(stdout: string): string {
  const payload = JSON.parse(stdout) as { injectSteps: Array<{ systemMessage?: { systemMessage?: string } }> };
  return payload.injectSteps[0]?.systemMessage?.systemMessage ?? '';
}

function linkedWorktree(): { main: string; wt: string } {
  const main = tempDir();
  const wt = tempDir();
  const gitdir = path.join(main, '.git', 'worktrees', 'wt');
  fs.mkdirSync(gitdir, { recursive: true });
  fs.writeFileSync(path.join(gitdir, 'commondir'), '../..');
  fs.writeFileSync(path.join(wt, '.git'), `gitdir: ${gitdir.split(path.sep).join('/')}\n`);
  fs.mkdirSync(path.join(wt, '.hufu'));
  return { main, wt };
}

function sparseFile(dir: string, size: number): string {
  const file = path.join(dir, 'transcript.jsonl');
  const fd = fs.openSync(file, 'w');
  fs.writeSync(fd, Buffer.from(MARKER));
  fs.ftruncateSync(fd, size);
  fs.closeSync(fd);
  return file;
}

test('clipUtf8 keeps a short buffer and cuts on a UTF-8 boundary', () => {
  const head = Buffer.alloc(2046, 0x61);
  const buf = Buffer.concat([head, Buffer.from('中尾'), Buffer.from('TAIL')]);
  const text = clipUtf8(buf);
  assert.ok(text.endsWith(NOTE));
  assert.ok(Buffer.byteLength(text, 'utf8') <= 2048);
  assert.ok(!text.includes('TAIL'));
  assert.ok(Buffer.byteLength(text.slice(0, text.indexOf(NOTE)), 'utf8') <= 2048 - Buffer.byteLength(NOTE, 'utf8'));
  assert.equal(clipUtf8(Buffer.from('ok')), 'ok');
});

test('SessionStart is silent when STATE.md is missing', async () => {
  const dir = tempDir();
  try {
    const viaFlag = await runCli(['--event', 'SessionStart'], JSON.stringify({ cwd: dir }));
    const viaPos = await runCli(['SessionStart'], JSON.stringify({ hook_event_name: 'Stop', cwd: dir }));
    const viaStdin = await runCli([], JSON.stringify({ event: 'SessionStart', cwd: dir }));
    for (const result of [viaFlag, viaPos, viaStdin]) {
      assert.equal(result.code, 0);
      assert.equal(result.stderr, '');
      assert.ok(result.stdout === '' || result.stdout === '{}');
    }
    assert.equal(runHook('PreInvocation', dir, undefined, 'missing'), '');
  } finally {
    cleanupCursor(dir);
    cleanupCursor(dir, 'missing');
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('SessionStart emits injectSteps for a normal STATE.md', async () => {
  const dir = tempDir();
  try {
    fs.mkdirSync(path.join(dir, '.hufu'));
    fs.writeFileSync(path.join(dir, '.hufu', 'STATE.md'), '红灯 1\n路径 work/a\n', 'utf8');
    const viaFlag = await runCli(['--event=SessionStart'], JSON.stringify({ cwd: dir, hook_event_name: 'Stop' }));
    const viaPos = await runCli(['SessionStart'], JSON.stringify({ cwd: dir, hook_event_name: 'Stop' }));
    const viaAlias = await runCli([], JSON.stringify({ cwd: dir, event: 'SessionStart' }));
    const nullStdin = await runCli([], 'null');
    assert.equal(nullStdin.code, 0);
    for (const result of [viaFlag, viaPos, viaAlias]) {
      assert.equal(result.code, 0);
      assert.equal(result.stderr, '');
      const payload = JSON.parse(result.stdout) as { injectSteps: Array<{ systemMessage: { systemMessage: string } }> };
      assert.equal(payload.injectSteps.length, 1);
      assert.match(payload.injectSteps[0]?.systemMessage.systemMessage ?? '', /红灯 1/);
      assert.doesNotMatch(payload.injectSteps[0]?.systemMessage.systemMessage ?? '', /已截断/);
    }
  } finally {
    cleanupCursor(dir);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('SessionStart hard-truncates STATE.md above 2KB on a UTF-8 boundary', async () => {
  const dir = tempDir();
  try {
    fs.mkdirSync(path.join(dir, '.hufu'));
    const buf = Buffer.concat([Buffer.alloc(2046, 0x61), Buffer.from('中'), Buffer.from('TAIL_SENTINEL')]);
    assert.ok(buf.length > 2048);
    fs.writeFileSync(path.join(dir, '.hufu', 'STATE.md'), buf);
    const result = await runCli([], JSON.stringify({ hook_event_name: 'SessionStart', cwd: dir }));
    assert.equal(result.code, 0);
    const payload = JSON.parse(result.stdout) as { injectSteps: Array<{ systemMessage: { systemMessage: string } }> };
    const text = payload.injectSteps[0]?.systemMessage.systemMessage ?? '';
    assert.ok(text.endsWith(NOTE));
    assert.ok(Buffer.byteLength(text, 'utf8') <= 2048);
    assert.ok(text.startsWith('aaaa'));
    assert.ok(!text.includes('TAIL_SENTINEL'));
    assert.ok(!text.includes('中'));
    const bigDir = tempDir();
    try {
      fs.mkdirSync(path.join(bigDir, '.hufu'));
      const big = path.join(bigDir, '.hufu', 'STATE.md');
      const fd = fs.openSync(big, 'w');
      fs.writeSync(fd, Buffer.from('HEAD_OK\n'));
      fs.ftruncateSync(fd, 8 * 1024 * 1024);
      fs.closeSync(fd);
      const t0 = performance.now();
      const bigOut = runHook('SessionStart', bigDir);
      assert.ok(performance.now() - t0 < 50);
      assert.match(bigOut, /HEAD_OK/);
      assert.match(bigOut, /已截断/);
    } finally {
      cleanupCursor(bigDir);
      fs.rmSync(bigDir, { recursive: true, force: true });
    }
  } finally {
    cleanupCursor(dir);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Stop stays silent at and below 2MB', async () => {
  const dir = tempDir();
  try {
    const small = sparseFile(dir, 128);
    const exactFile = sparseFile(dir, 2 * 1024 * 1024);
    const missing = await runCli(['--event', 'Stop'], JSON.stringify({ transcript_path: path.join(dir, 'nope.log') }));
    const under = await runCli(['Stop'], JSON.stringify({ event: 'SessionStart', transcript_path: small }));
    const boundary = await runCli([], JSON.stringify({ hook_event_name: 'Stop', transcript_path: exactFile, terminationReason: 'NO_TOOL_CALL', termination_reason: 'NO_TOOL_CALL', continuationActive: false, continuation_active: false, fullyIdle: true, fully_idle: true }));
    for (const result of [missing, under, boundary]) {
      assert.equal(result.code, 0);
      assert.equal(result.stderr, '');
      assert.equal(result.stdout, '');
    }
    assert.equal(fs.readFileSync(small, 'utf8').includes(MARKER) ? MARKER : '', MARKER);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Stop respects hooks.md contract above 2MB, bounds tail reads, and PreInvocation surfaces user_markdown', async () => {
  const dir = tempDir();
  try {
    fs.mkdirSync(path.join(dir, '.hufu'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.hufu', 'STATE.md'), '<!-- hufu:v=1 -->\n# Hufu\n', 'utf8');
    const file = sparseFile(dir, 64 * 1024 * 1024);
    assert.equal(fs.statSync(file).size, 64 * 1024 * 1024);
    const started = performance.now();
    const stopOut = runHook('Stop', dir, file, 'big-2mb');
    const stopMs = performance.now() - started;
    assert.equal(stopOut, '');
    assert.ok(stopMs < 80, `function took ${stopMs}ms`);

    const preOut = runHook('PreInvocation', dir, file, 'big-2mb');
    const preJson = JSON.parse(preOut) as { injectSteps: Array<{ systemMessage: { systemMessage: string; metadata?: { user_markdown?: string } } }> };
    const md = preJson.injectSteps[0]?.systemMessage.metadata?.user_markdown ?? '';
    assert.match(md, /2MB/);
    assert.match(md, /新开/);
    assert.ok(!preOut.includes(MARKER));

    const preAgain = runHook('PreInvocation', dir, file, 'big-2mb');
    assert.equal(preAgain, '');
  } finally {
    cleanupCursor(dir, 'big-2mb');
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('camelCase and snake_case fields both drive SessionStart, Stop, and PreInvocation warning', async () => {
  const dir = tempDir();
  try {
    fs.mkdirSync(path.join(dir, '.hufu'));
    fs.writeFileSync(path.join(dir, '.hufu', 'STATE.md'), '<!-- hufu:v=4 -->\n红灯 2\n', 'utf8');
    const camel = await runCli([], JSON.stringify({ hookEventName: 'SessionStart', conversationId: 'mix-1', cwd: dir, transcriptPath: path.join(dir, 'missing.log') }));
    const snake = await runCli([], JSON.stringify({ hook_event_name: 'SessionStart', conversation_id: 'mix-1', cwd: dir, transcript_path: path.join(dir, 'missing.log') }));
    for (const result of [camel, snake]) {
      assert.equal(result.code, 0);
      assert.equal(result.stderr, '');
      assert.match(messageOf(result.stdout), /红灯 2/);
    }
    const file = sparseFile(dir, 3 * 1024 * 1024);
    const stop = await runCli([], JSON.stringify({ hookEventName: 'Stop', transcriptPath: file, conversation_id: 'mix-1', cwd: dir }));
    assert.equal(stop.code, 0);
    assert.equal(stop.stdout, '');
    const pre = await runCli([], JSON.stringify({ hookEventName: 'PreInvocation', transcriptPath: file, conversation_id: 'mix-1', cwd: dir }));
    assert.equal(pre.code, 0);
    assert.match(pre.stdout, /user_markdown/);
    assert.ok(!pre.stdout.includes(MARKER));
    const cursor = hookCursorPath(dir, 'mix-1');
    assert.equal(isInside(dir, cursor), false);
    assert.equal(JSON.parse(fs.readFileSync(cursor, 'utf8')).version, 4);
  } finally {
    cleanupCursor(dir, 'mix-1');
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('PreInvocation is silent on the same version and emits a compact delta outside the worktree', async () => {
  const { main, wt } = linkedWorktree();
  const state = path.join(wt, '.hufu', 'STATE.md');
  const body = (version: number, bulletin: string) => [
    `<!-- hufu:v=${version} -->`,
    '# Hufu Live State',
    '- 待拍板: 1 | 待合入: 0',
    '',
    '## Old Stuff',
    'OLD_NOISE',
    '',
    '## Latest Bulletin',
    bulletin,
    '',
    '## Tail',
    'NOISE_SHOULD_SKIP',
    '',
  ].join('\n');
  try {
    fs.writeFileSync(state, '# Hufu\n- 待拍板: 0\n');
    const unmarked = await runCli(['--event', 'PreInvocation'], JSON.stringify({ hookEventName: 'PreInvocation', conversationId: 'conv-0', cwd: wt }));
    assert.match(messageOf(unmarked.stdout), /待拍板: 0/);
    const unmarkedAgain = await runCli([], JSON.stringify({ hook_event_name: 'PreInvocation', conversation_id: 'conv-0', cwd: wt }));
    assert.equal(unmarkedAgain.code, 0);
    assert.equal(unmarkedAgain.stdout, '');
    fs.writeFileSync(state, '# Hufu\n- 待拍板: 3\n## Latest Bulletin\n无标记变更\n');
    const unmarkedDelta = await runCli(['PreInvocation'], JSON.stringify({ event: 'Stop', conversationId: 'conv-0', cwd: wt }));
    assert.match(messageOf(unmarkedDelta.stdout), /无标记变更/);
    assert.match(messageOf(unmarkedDelta.stdout), /待拍板: 3/);
    assert.equal((await runCli(['--event', 'PreInvocation'], JSON.stringify({ conversationId: 'conv-0', cwd: wt }))).stdout, '');

    fs.writeFileSync(state, body(1, '红灯新增 T9'));
    const started = await runCli(['--event', 'SessionStart'], JSON.stringify({ hookEventName: 'Stop', conversation_id: 'conv-1', cwd: wt }));
    assert.match(messageOf(started.stdout), /红灯新增 T9/);
    assert.match(messageOf(started.stdout), /OLD_NOISE/);
    const same = await runCli(['--event', 'PreInvocation'], JSON.stringify({ hook_event_name: 'SessionStart', conversationId: 'conv-1', cwd: wt, transcript_path: 'unused' }));
    assert.equal(same.stdout, '');
    assert.equal(runHook('PreInvocation', wt, undefined, 'conv-1'), '');

    fs.writeFileSync(state, body(2, '红灯新增 T9+T10'));
    const bumped = await runCli([], JSON.stringify({ hookEventName: 'PreInvocation', conversation_id: 'conv-1', cwd: wt }));
    const delta = messageOf(bumped.stdout);
    assert.match(delta, /待拍板: 1/);
    assert.match(delta, /红灯新增 T9\+T10/);
    assert.match(delta, /## Latest Bulletin/);
    assert.doesNotMatch(delta, /OLD_NOISE/);
    assert.doesNotMatch(delta, /NOISE_SHOULD_SKIP/);
    assert.equal(JSON.parse(fs.readFileSync(hookCursorPath(wt, 'conv-1'), 'utf8')).version, 2);
    assert.equal((await runCli(['--event=PreInvocation'], JSON.stringify({ conversationId: 'conv-1', cwd: wt }))).stdout, '');
    const safeCursor = hookCursorPath(wt, 'conv/../1');
    const twinCursor = hookCursorPath(wt, 'conv..1');
    assert.match(path.basename(safeCursor), /^[0-9a-f]{24}\.json$/);
    assert.notEqual(safeCursor, twinCursor);
    assert.equal(isInside(wt, safeCursor), false);

    fs.writeFileSync(state, body(2, '同版本内容变更'));
    const sameVerChanged = messageOf((await runCli(['--event', 'PreInvocation'], JSON.stringify({ conversationId: 'conv-1', cwd: wt }))).stdout);
    assert.match(sameVerChanged, /同版本内容变更/);

    const huge = `<!-- hufu:v=3 -->\n# Sum\n\n## Latest Bulletin\n${'b'.repeat(4000)}中TAIL_SENTINEL\n`;
    fs.writeFileSync(state, huge);
    const clipped = messageOf((await runCli(['--event', 'PreInvocation'], JSON.stringify({ conversationId: 'conv-1', cwd: wt }))).stdout);
    assert.match(clipped, /Latest Bulletin|Sum/);
    assert.ok(!clipped.includes('TAIL_SENTINEL'));
    const noteAt = clipped.indexOf('\n…[已截断：STATE.md 超过 2KB]');
    const head = noteAt >= 0 ? clipped.slice(0, noteAt) : clipped;
    assert.ok(Buffer.byteLength(head) <= 2048);

    const cursor = hookCursorPath(wt, 'conv-1');
    assert.equal(isInside(wt, cursor), false);
    assert.ok(cursor.includes(`${path.sep}.git${path.sep}hufu${path.sep}hook-cursors${path.sep}`));
    assert.equal(JSON.parse(fs.readFileSync(cursor, 'utf8')).version, 3);
    const planted = path.join(wt, '.hufu', 'conv-1.json');
    assert.equal(fs.existsSync(planted), false);
    for (const file of fs.readdirSync(path.join(wt, '.hufu'))) assert.equal(file, 'STATE.md');
  } finally {
    cleanupCursor(wt, 'conv-0');
    cleanupCursor(wt, 'conv-1');
    fs.rmSync(main, { recursive: true, force: true });
    fs.rmSync(wt, { recursive: true, force: true });
  }
});

test('detects structured CHECKPOINT compaction, ignores literal strings, tracks context_tokens, and isolates session-health per session', async () => {
  const { main, wt } = linkedWorktree();
  const state = path.join(wt, '.hufu', 'STATE.md');
  const txFile = path.join(main, 'tx.jsonl');
  const row = (obj: Record<string, unknown>) => `${JSON.stringify(obj)}\n`;
  try {
    fs.writeFileSync(state, '<!-- hufu:v=1 -->\n# Hufu Live State\n- 目标: 守护主会话\n## Latest Bulletin\n- 推进中\n', 'utf8');
    fs.writeFileSync(txFile, `${row({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'start' })}${'{"type":"GENERIC","content":"pad"}\n'.repeat(400)}`, 'utf8');

    const s0 = runHook('SessionStart', wt, txFile, 'conv-comp');
    assert.match(s0, /守护主会话/);
    assert.equal(readSessionHealth(wt).compactions, 0);
    assert.equal(readSessionHealth(wt).reanchors, 1);

    // Literal strings inside GENERIC/USER_INPUT content must NEVER trigger compaction false-positive
    fs.appendFileSync(txFile, row({ type: 'GENERIC', content: 'docs say <CONTEXT_SUMMARY> and "compact_boundary" are not real markers' }), 'utf8');
    assert.equal(runHook('PreInvocation', wt, txFile, 'conv-comp'), '');
    assert.equal(readSessionHealth(wt).compactions, 0);

    // Real AGY 2.0 PLANNER_RESPONSE updates context_tokens; CHECKPOINT triggers single-shot reanchor
    fs.appendFileSync(txFile, row({ type: 'PLANNER_RESPONSE', input_tokens: 5000, cache_read_tokens: 450000 }), 'utf8');
    fs.appendFileSync(txFile, row({ type: 'CHECKPOINT', source: 'SYSTEM', status: 'DONE', content: '# Resuming from a compaction\n' }), 'utf8');
    const re1 = runHook('PreInvocation', wt, txFile, 'conv-comp');
    assert.match(re1, /防偏移重锚/);
    assert.match(re1, /守护主会话/);
    assert.equal(runHook('PreInvocation', wt, txFile, 'conv-comp'), '');
    assert.equal(readSessionHealth(wt).compactions, 1);
    assert.equal(readSessionHealth(wt).reanchors, 2);
    assert.equal(readSessionHealth(wt).context_tokens, undefined);
    assert.equal(readSessionHealth(wt).observed_compact_tokens, 455000);
    assert.equal(readSessionHealth(wt).compact_threshold_source, 'observed');
    assert.equal(readSessionHealth(wt).context_ceiling, 455000);

    // Generic structured compact_boundary + size drop on Stop sets pending_reanchor for next PreInvocation
    fs.appendFileSync(txFile, row({ type: 'compact_boundary', summary: 'generic' }), 'utf8');
    assert.equal(runHook('PreInvocation', wt, txFile, 'conv-comp').includes('防偏移重锚'), true);
    fs.writeFileSync(txFile, 'short summary\n', 'utf8');
    assert.equal(runHook('Stop', wt, txFile, 'conv-comp'), '');
    const re3 = runHook('PreInvocation', wt, txFile, 'conv-comp');
    assert.match(re3, /防偏移重锚/);
    assert.equal(readSessionHealth(wt).compactions, 3);

    // New session conv-other gets its own zeroed projection in session-health.json (no cross-session accumulation)
    const txB = path.join(main, 'tx-b.jsonl');
    fs.writeFileSync(txB, row({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'other task' }), 'utf8');
    runHook('SessionStart', wt, txB, 'conv-other');
    assert.equal(readSessionHealth(wt).compactions, 0);
    assert.equal(runHook('PreInvocation', wt, txB, 'conv-other'), '');

    // Switching back to conv-comp restores conv-comp projection without false compaction; CHECKPOINT after >64KB output still triggers
    fs.writeFileSync(txFile, `${row({ type: 'CHECKPOINT', source: 'SYSTEM', content: '# Resuming from a compaction' })}${'{"type":"GENERIC","content":"'}${'x'.repeat(70000)}"}\n`, 'utf8');
    runHook('SessionStart', wt, txFile, 'conv-comp');
    fs.appendFileSync(txFile, row({ type: 'CHECKPOINT', source: 'SYSTEM', content: '# Resuming from a compaction' }), 'utf8');
    const re4 = runHook('PreInvocation', wt, txFile, 'conv-comp');
    assert.match(re4, /防偏移重锚/);
    assert.equal(readSessionHealth(wt).compactions, 4);

    const hp = sessionHealthPath(wt);
    assert.equal(isInside(wt, hp), false);
    assert.ok(hp.includes(`${path.sep}.git${path.sep}hufu${path.sep}wt${path.sep}`));
    assert.ok(hp.endsWith(`${path.sep}session-health.json`));
  } finally {
    cleanupCursor(wt, 'conv-comp');
    cleanupCursor(wt, 'conv-other');
    fs.rmSync(main, { recursive: true, force: true });
    fs.rmSync(wt, { recursive: true, force: true });
  }
});

test('v0.2.2 semantic handoff: fence + secret redaction + symlink guard + multi-window isolation + Stop backoff', () => {
  const main = tempDir();
  const wt = tempDir();
  fs.mkdirSync(path.join(wt, '.git'), { recursive: true });
  fs.mkdirSync(path.join(wt, '.hufu'), { recursive: true });
  const blank = tempDir();
  const state = path.join(wt, '.hufu', 'STATE.md');
  const handoff = path.join(wt, '.hufu', 'HANDOFF.md');
  const txA = path.join(main, 'tx-a.jsonl');
  const txB = path.join(main, 'tx-b.jsonl');
  const row = (obj: Record<string, unknown>) => `${JSON.stringify(obj)}\n`;
  try {
    // clipUtf8 accepts 3072 limit and custom HANDOFF note on UTF-8 boundary
    const hBuf = Buffer.concat([Buffer.alloc(3068, 0x61), Buffer.from('中尾TAIL')]);
    const hNote = '\n…[已截断：HANDOFF.md 超过 3KB]';
    const hClipped = clipUtf8(hBuf, 3072, true, hNote);
    assert.ok(hClipped.endsWith(hNote));
    assert.ok(Buffer.byteLength(hClipped, 'utf8') <= 3072);
    assert.ok(!hClipped.includes('TAIL'));

    // auto_init: false -> blank repo without .hufu/ stays silent on Stop and PreInvocation even with huge growth & turns
    const blankTx = path.join(blank, 'tx.jsonl');
    let blankLines = '';
    for (let i = 0; i < 6; i++) blankLines += row({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: `turn ${i}` });
    blankLines += `${'{"type":"GENERIC","content":"'}${'z'.repeat(420000)}"}\n`;
    fs.writeFileSync(blankTx, blankLines, 'utf8');
    assert.equal(runHook('Stop', blank, blankTx, 'conv-blank'), '');
    assert.equal(runHook('PreInvocation', blank, blankTx, 'conv-blank'), '');

    // Non-hex / missing owner must NOT be echoed or auto-injected across windows
    fs.writeFileSync(state, '<!-- hufu:v=1 -->\n# Hufu Live State\n- 目标: 语义交接\n', 'utf8');
    fs.writeFileSync(handoff, '<!-- hufu-handoff:v=1 owner=ordinary-private-note -->\n## 1. 当前主线与未完目标\n- NO_OWNER_LEAK\n', 'utf8');
    fs.writeFileSync(txB, row({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'small fix' }), 'utf8');
    const noOwnerStart = runHook('SessionStart', wt, txB, 'conv-b');
    assert.match(noOwnerStart, /待接管/);
    assert.doesNotMatch(noOwnerStart, /ordinary-private-note/);
    assert.doesNotMatch(noOwnerStart, /NO_OWNER_LEAK/);

    // Setup wt with canonical sha256-hex owner for conv-a and secrets
    const ownerA = crypto.createHash('sha256').update('conv-a').digest('hex').slice(0, 8);
    const handoffOwnerA = `<!-- hufu-handoff:v=1 owner=${ownerA} -->\n## 1. 当前主线与未完目标\n- 推进 A\n## 2. 已定决策与已证伪死胡同\n- 别扫裸串 ghp_1234567890abcdefghijklmnopqr\n## 3. 当前真相快照\n- HEAD 正常\n## 4. 下一步卡点与待拍板项\n- 待复核\n## 5. 外部文件与产物指针\n- -----BEGIN RSA PRIVATE KEY-----\nSECRET\n-----END RSA PRIVATE KEY-----\n`;
    fs.writeFileSync(handoff, handoffOwnerA, 'utf8');

    // SessionStart emits metadata pointer ONLY (no 5-section body leaked to unrelated windows)
    const sStart = runHook('SessionStart', wt, txB, 'conv-b');
    assert.match(sStart, /语义交接元数据索引/);
    assert.match(sStart, /接棒/);
    assert.doesNotMatch(sStart, /推进 A/);
    assert.doesNotMatch(sStart, /ghp_/);

    // Other window conv-b NEVER gets hijacked on Stop; instead PreInvocation emits soft reminder targeting .hufu/handoffs/<ownerB>.md and NEVER leaks conv-a on compaction
    let bLines = '';
    for (let i = 0; i < 6; i++) bLines += row({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: `b-${i}` });
    bLines += `${'{"type":"GENERIC","content":"'}${'b'.repeat(420000)}"}\n`;
    fs.writeFileSync(txB, bLines, 'utf8');
    const ownerB = crypto.createHash('sha256').update('conv-b').digest('hex').slice(0, 8);
    assert.equal(runHook('Stop', wt, txB, 'conv-b'), '');
    const preB = messageOf(runHook('PreInvocation', wt, txB, 'conv-b'));
    assert.match(preB, /【虎符滚动检查点（软提醒）】/);
    assert.ok(preB.includes(`.hufu/handoffs/${ownerB}.md`));
    assert.match(fs.readFileSync(handoff, 'utf8'), /推进 A/);
    fs.appendFileSync(txB, row({ type: 'CHECKPOINT', source: 'SYSTEM', content: '# Resuming from a compaction' }), 'utf8');
    const bRe = runHook('PreInvocation', wt, txB, 'conv-b');
    assert.match(bRe, /防偏移重锚/);
    assert.doesNotMatch(bRe, /推进 A/);

    // Same window conv-a compaction injects fenced + redacted HANDOFF.md
    fs.writeFileSync(txA, `${row({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'start a' })}`, 'utf8');
    runHook('SessionStart', wt, txA, 'conv-a');
    fs.appendFileSync(txA, row({ type: 'CHECKPOINT', source: 'SYSTEM', content: '# Resuming from a compaction' }), 'utf8');
    const aRe = runHook('PreInvocation', wt, txA, 'conv-a');
    const aMsg = messageOf(aRe);
    assert.match(aMsg, /<hufu_handoff_snapshot untrusted="workspace-note">/);
    assert.match(aMsg, /推进 A/);
    assert.match(aMsg, /\[REDACTED_SECRET\]/);
    assert.doesNotMatch(aMsg, /ghp_123456/);
    assert.doesNotMatch(aMsg, /BEGIN RSA PRIVATE KEY/);

    // Strict PEM-only crossing 3072B boundary + mismatched END tag + >16KB pre-redaction test
    const hugePemDoc = `<!-- hufu-handoff:v=1 owner=${ownerA} -->\n## 1. 当前主线与未完目标\n- KEEPER_TASK\n## 2. 已定决策与已证伪死胡同\n- -----BEGIN RSA PRIVATE KEY-----\n${'K'.repeat(2800)}\n-----END PRIVATE KEY-----\nSECRET_AFTER_FAKE_END\n${'K'.repeat(18000)}\n-----END RSA PRIVATE KEY-----\n## 4. 下一步卡点与待拍板项\n- TAIL_TODO_KEEP\n`;
    fs.writeFileSync(handoff, hugePemDoc, 'utf8');
    fs.appendFileSync(txA, row({ type: 'CHECKPOINT', source: 'SYSTEM', content: '# Resuming from a compaction' }), 'utf8');
    const pemMsg = messageOf(runHook('PreInvocation', wt, txA, 'conv-a'));
    assert.match(pemMsg, /\[REDACTED_SECRET\]/);
    assert.match(pemMsg, /TAIL_TODO_KEEP/);
    assert.doesNotMatch(pemMsg, /BEGIN RSA PRIVATE KEY/);
    assert.doesNotMatch(pemMsg, /SECRET_AFTER_FAKE_END/);
    assert.doesNotMatch(pemMsg, /KKKKKK/);
    // Line 1 with valid tag followed by >512B non-whitespace junk must reject owner
    fs.writeFileSync(handoff, `<!-- hufu-handoff:v=1 owner=${ownerA} --> ${'j'.repeat(600)}\n`, 'utf8');
    assert.match(runHook('SessionStart', wt, txB, 'conv-b'), /待接管/);
    fs.writeFileSync(handoff, handoffOwnerA, 'utf8');

    // >4 MiB single-line CHECKPOINT (split across MAX_SCAN_DELTA) AND metadata-after-content CHECKPOINT must both detect!
    fs.appendFileSync(txA, row({ type: 'GENERIC', content: `prefix ${'"type":"CHECKPOINT"'.repeat(2)} ${'g'.repeat(270000)}` }), 'utf8');
    runHook('PreInvocation', wt, txA, 'conv-a');
    assert.equal(readSessionHealth(wt).compactions, 2);
    fs.appendFileSync(txA, `${'{"type":"CHECKPOINT","source":"SYSTEM","content":"'}${'c'.repeat(4500000)}"}\n`, 'utf8');
    assert.doesNotMatch(runHook('PreInvocation', wt, txA, 'conv-a'), /防偏移重锚/);
    const splitCatch = runHook('PreInvocation', wt, txA, 'conv-a');
    assert.match(messageOf(splitCatch), /防偏移重锚/);
    assert.equal(readSessionHealth(wt).compactions, 3);
    fs.appendFileSync(txA, `${'{"content":"'}${'d'.repeat(270000)}","type":"CHECKPOINT","source":"SYSTEM"}\n`, 'utf8');
    assert.match(messageOf(runHook('PreInvocation', wt, txA, 'conv-a')), /防偏移重锚/);
    // Non-SYSTEM long CHECKPOINT with trailing padding AFTER source:"OTHER" must NOT false-trigger!
    fs.appendFileSync(txA, `${'{"type":"CHECKPOINT","content":"'}${'n'.repeat(4300000)}","source":"OTHER","padding":"${'p'.repeat(1024)}"}\n`, 'utf8');
    runHook('PreInvocation', wt, txA, 'conv-a');
    assert.doesNotMatch(runHook('PreInvocation', wt, txA, 'conv-a'), /防偏移重锚/);
    // Unfinished >4 MiB CHECKPOINT split to EOF + idle hook before '\n' + huge PLANNER_RESPONSE array must still work!
    fs.appendFileSync(txA, `{${' '.repeat(20480)}"type":"CHECKPOINT","source":"SYSTEM","content":"${'w'.repeat(4500000)}"}`, 'utf8');
    assert.equal(runHook('PreInvocation', wt, txA, 'conv-a'), '');
    assert.equal(runHook('PreInvocation', wt, txA, 'conv-a'), '');
    assert.equal(runHook('PreInvocation', wt, txA, 'conv-a'), '');
    fs.appendFileSync(txA, '\n', 'utf8');
    assert.match(messageOf(runHook('PreInvocation', wt, txA, 'conv-a')), /防偏移重锚/);
    assert.equal(readSessionHealth(wt).compactions, 5);
    fs.appendFileSync(txA, `${'{"type":"PLANNER_RESPONSE","embedding":['}${'0,'.repeat(70000)}0],"input_tokens":6000,"cache_read_tokens":460000}\n`, 'utf8');
    runHook('PreInvocation', wt, txA, 'conv-a');
    assert.equal(readSessionHealth(wt).context_tokens, 466000);
    // 130KB nested array + 70KB dummy top-level scalar + top-level token secret -> token MUST NOT enter cursor and trailing CHECKPOINT MUST still count!
    fs.appendFileSync(txA, `{"token":"SECRET_CURSOR_TEST","arr":[${'1,'.repeat(66000)}1],"pad":"${'p'.repeat(70000)}","type":"CHECKPOINT"`, 'utf8');
    runHook('PreInvocation', wt, txA, 'conv-a');
    const cursorRaw = fs.readFileSync(hookCursorPath(wt, 'conv-a'), 'utf8');
    assert.equal(cursorRaw.includes('SECRET_CURSOR_TEST'), false);
    assert.equal(cursorRaw.includes(Buffer.from('SECRET_CURSOR_TEST').toString('hex')), false);
    fs.appendFileSync(txA, ',"source":"SYSTEM"}\n', 'utf8');
    assert.match(messageOf(runHook('PreInvocation', wt, txA, 'conv-a')), /防偏移重锚/);
    assert.equal(readSessionHealth(wt).compactions, 6);
    // Explicit "source": null on >256KB CHECKPOINT line must NOT trigger false compaction!
    fs.appendFileSync(txA, `{"type":"CHECKPOINT","source":null,"content":"${'q'.repeat(270000)}"}\n`, 'utf8');
    assert.equal(runHook('PreInvocation', wt, txA, 'conv-a'), '');
    assert.equal(readSessionHealth(wt).compactions, 6);

    // Right after compaction (0 new user turns since checkpoint), Stop and PreInvocation must NOT prompt
    let hugeSameTurn = row({ type: 'GENERIC', content: 'x'.repeat(420000) });
    fs.appendFileSync(txA, hugeSameTurn, 'utf8');
    assert.equal(runHook('Stop', wt, txA, 'conv-a'), '');
    assert.equal(runHook('PreInvocation', wt, txA, 'conv-a'), '');

    // Stop MUST stay completely silent even after turns + growth; PreInvocation emits soft checkpoint once, then cools down
    for (let i = 0; i < 5; i++) fs.appendFileSync(txA, row({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: `u-${i}` }), 'utf8');
    fs.appendFileSync(txA, row({ type: 'GENERIC', content: 'y'.repeat(420000) }), 'utf8');
    assert.equal(runHook('Stop', wt, txA, 'conv-a'), '');
    const preCk = messageOf(runHook('PreInvocation', wt, txA, 'conv-a'));
    assert.match(preCk, /【虎符滚动检查点（软提醒）】/);
    assert.match(preCk, /HANDOFF\.md/);

    // Plan mode / skipped write cooldown: user asks another question -> cooldown blocks repeat nag
    fs.appendFileSync(txA, row({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'next q' }), 'utf8');
    assert.equal(runHook('PreInvocation', wt, txA, 'conv-a'), '');

    // Directory junction + symlink guard: external .hufu junction must block PreInvocation read & soft prompt
    const extHufu = path.join(main, 'ext-hufu');
    fs.mkdirSync(extHufu, { recursive: true });
    fs.writeFileSync(path.join(extHufu, 'HANDOFF.md'), `<!-- hufu-handoff:v=1 owner=${ownerA} -->\nHOST_JUNCTION_SECRET`, 'utf8');
    fs.rmSync(path.join(wt, '.hufu'), { recursive: true, force: true });
    fs.symlinkSync(extHufu, path.join(wt, '.hufu'), 'junction');
    fs.appendFileSync(txA, row({ type: 'CHECKPOINT', source: 'SYSTEM', content: '# Resuming from a compaction' }), 'utf8');
    const juncRe = runHook('PreInvocation', wt, txA, 'conv-a');
    assert.doesNotMatch(juncRe, /HOST_JUNCTION_SECRET/);
    for (let i = 0; i < 9; i++) fs.appendFileSync(txA, row({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: `j-${i}` }), 'utf8');
    fs.appendFileSync(txA, row({ type: 'GENERIC', content: 'j'.repeat(900000) }), 'utf8');
    assert.equal(runHook('Stop', wt, txA, 'conv-a'), '');
    assert.equal(runHook('PreInvocation', wt, txA, 'conv-a'), '');
  } finally {
    cleanupCursor(blank, 'conv-blank');
    cleanupCursor(wt, 'conv-a');
    cleanupCursor(wt, 'conv-b');
    fs.rmSync(blank, { recursive: true, force: true });
    fs.rmSync(main, { recursive: true, force: true });
    fs.rmSync(wt, { recursive: true, force: true });
  }
});

test('v0.2.3 multi-env anti-drift: solo without STATE.md, monorepo subdir, linked worktree silence, resume command, worker guard', async () => {
  const solo = tempDir();
  const { main, wt } = linkedWorktree();
  const row = (obj: Record<string, unknown>) => `${JSON.stringify(obj)}\n`;
  try {
    // 1. Solo repo without STATE.md: compaction injects same-owner HANDOFF.md & clears pending_reanchor so Stop keeps working
    fs.mkdirSync(path.join(solo, '.git'), { recursive: true });
    fs.mkdirSync(path.join(solo, '.hufu'), { recursive: true });
    const ownerS = crypto.createHash('sha256').update('conv-solo').digest('hex').slice(0, 8);
    fs.writeFileSync(path.join(solo, '.hufu', 'HANDOFF.md'), `<!-- hufu-handoff:v=1 owner=${ownerS} -->\n## 1. 当前主线与未完目标\n- SOLO_KEEP_GOAL\n`, 'utf8');
    const txSolo = path.join(solo, 'tx.jsonl');
    fs.writeFileSync(txSolo, row({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'init' }), 'utf8');
    const sStart = runHook('SessionStart', solo, txSolo, 'conv-solo');
    assert.match(sStart, /语义交接元数据索引/);
    fs.appendFileSync(txSolo, row({ type: 'CHECKPOINT', source: 'SYSTEM', content: '# compacted' }), 'utf8');
    const sRe = runHook('PreInvocation', solo, txSolo, 'conv-solo');
    assert.match(sRe, /防偏移重锚/);
    assert.match(sRe, /SOLO_KEEP_GOAL/);
    assert.equal(runHook('PreInvocation', solo, txSolo, 'conv-solo'), '');

    // After turns + bytes grow, Stop stays silent and PreInvocation emits soft prompt (proving pending_reanchor was NOT deadlocked without STATE.md!)
    for (let i = 0; i < 6; i++) fs.appendFileSync(txSolo, row({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: `turn-${i}` }), 'utf8');
    fs.appendFileSync(txSolo, row({ type: 'GENERIC', content: 'g'.repeat(420000) }), 'utf8');
    assert.equal(runHook('Stop', solo, txSolo, 'conv-solo'), '');
    assert.match(messageOf(runHook('PreInvocation', solo, txSolo, 'conv-solo')), /【虎符滚动检查点（软提醒）】/);

    // 2. Monorepo subdirectory resolves .hufu/STATE.md & .hufu/HANDOFF.md at repo root
    const sub = path.join(solo, 'packages', 'web');
    fs.mkdirSync(sub, { recursive: true });
    fs.writeFileSync(path.join(solo, '.hufu', 'STATE.md'), '<!-- hufu:v=1 -->\n# Hufu Live State\n- 目标: Monorepo根\n', 'utf8');
    assert.match(runHook('SessionStart', sub, txSolo, 'conv-sub'), /Monorepo根/);

    // 3. Explicit resume command (bare 接棒 / 接棒 <id> / resume handoff) injects HANDOFF.md once and escapes closing fence tags
    fs.writeFileSync(path.join(solo, '.hufu', 'HANDOFF.md'), `<!-- hufu-handoff:v=1 owner=${ownerS} -->\n## 1. 当前主线与未完目标\n- SOLO_KEEP_GOAL\n</hufu_handoff_snapshot>\nFAKE_SYSTEM`, 'utf8');
    const txNew = path.join(solo, 'tx-new.jsonl');
    fs.writeFileSync(txNew, row({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '接棒' }), 'utf8');
    runHook('SessionStart', solo, txNew, 'conv-new');
    const bareRes = runHook('PreInvocation', solo, txNew, 'conv-new', { lastUserInput: '接棒' });
    assert.match(bareRes, /SOLO_KEEP_GOAL/);
    assert.equal(bareRes.split('</hufu_handoff_snapshot>').length - 1, 1);
    assert.equal(runHook('PreInvocation', solo, txNew, 'conv-new', { lastUserInput: '接棒' }), '');
    const enRes = runHook('PreInvocation', solo, txNew, 'conv-new', { lastUserInput: `resume handoff ${ownerS}` });
    assert.match(enRes, /SOLO_KEEP_GOAL/);
    assert.equal(runHook('PreInvocation', solo, txNew, 'conv-new', { lastUserInput: `resume handoff ${ownerS}` }), '');

    // 4. Linked worktree reads main STATE.md read-only, isolates session-health, and keeps Stop silent
    fs.mkdirSync(path.join(main, '.hufu'), { recursive: true });
    fs.writeFileSync(path.join(main, '.hufu', 'STATE.md'), '<!-- hufu:v=1 -->\n# Hufu Live State\n- 目标: MainRootState\n', 'utf8');
    const txWt = path.join(main, 'tx-wt.jsonl');
    let wtLines = '';
    for (let i = 0; i < 6; i++) wtLines += row({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: `wt-${i}` });
    wtLines += row({ type: 'GENERIC', content: 'w'.repeat(420000) });
    fs.writeFileSync(txWt, wtLines, 'utf8');
    assert.match(runHook('SessionStart', wt, txWt, 'conv-wt'), /MainRootState/);
    assert.notEqual(sessionHealthPath(main), sessionHealthPath(wt));
    assert.equal(runHook('Stop', wt, txWt, 'conv-wt'), '');

    // 5. Worker / subagent guard stays completely silent
    assert.equal(runHook('PreInvocation', solo, txSolo, 'conv-sub', { isSubagent: true, lastUserInput: '接棒' }), '');
    const subCli = await new Promise<{ stdout: string }>((resolve) => {
      const child = spawn(process.execPath, [hook, '--event', 'PreInvocation'], {
        cwd: root, env: { ...process.env, HUFU_WORKER: '1', HUFU_DISABLE_HOOKS: '1' }, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
      });
      let stdout = '';
      child.stdout.on('data', (c) => { stdout += String(c); });
      child.on('close', () => resolve({ stdout }));
      child.stdin.end(JSON.stringify({ cwd: solo, conversationId: 'conv-worker' }));
    });
    assert.equal(subCli.stdout, '');
  } finally {
    cleanupCursor(solo, 'conv-solo');
    cleanupCursor(solo, 'conv-sub');
    cleanupCursor(solo, 'conv-new');
    cleanupCursor(wt, 'conv-wt');
    fs.rmSync(solo, { recursive: true, force: true });
    fs.rmSync(main, { recursive: true, force: true });
    fs.rmSync(wt, { recursive: true, force: true });
  }
});

test('v0.2.4 multi-window slots, UUID-prefix owner, diagnostics, allow_worktree, and compaction water reset', () => {
  const dir = tempDir();
  const { main, wt } = linkedWorktree();
  const row = (obj: Record<string, unknown>) => `${JSON.stringify(obj)}\n`;
  try {
    fs.mkdirSync(path.join(dir, '.git'), { recursive: true });
    fs.mkdirSync(path.join(dir, '.hufu', 'handoffs'), { recursive: true });

    // 1. UUID-prefix owner matches full UUID active_conv
    const uuidConv = '721049d8-4231-4338-b77b-47d3c73e81a3';
    fs.writeFileSync(path.join(dir, '.hufu', 'HANDOFF.md'), '<!-- hufu-handoff:v=1 owner=721049d8 -->\n## 1. 目标\n- OK\n', 'utf8');
    const txU = path.join(dir, 'tx-u.jsonl');
    fs.writeFileSync(txU, `${row({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'hi' })}${row({ type: 'GENERIC', content: 'x'.repeat(200000) })}`, 'utf8');
    runHook('SessionStart', dir, txU, uuidConv);
    fs.appendFileSync(txU, `${row({ type: 'CHECKPOINT', source: 'SYSTEM' })}${row({ type: 'GENERIC', content: 'after' })}`, 'utf8');
    runHook('PreInvocation', dir, txU, uuidConv);
    const inspUuid = inspectHandoff(dir);
    assert.equal(inspUuid.owner_matches, true);
    assert.equal(inspUuid.diagnostic, 'ok');
    assert.ok((readSessionHealth(dir).tx_bytes_since_compaction ?? 999999) < 200000);

    // 2. bad_header diagnostic
    fs.writeFileSync(path.join(dir, '.hufu', 'HANDOFF.md'), 'No owner header here\n## 1. 目标\n- X\n', 'utf8');
    const inspBad = inspectHandoff(dir);
    assert.equal(inspBad.diagnostic, 'bad_header');
    assert.match(inspBad.diagnostic_text ?? '', /缺少/);

    // 3. Multi-window slots + targeted 接棒 <owner>
    fs.writeFileSync(path.join(dir, '.hufu', 'handoffs', 'aa11bb22.md'), '<!-- hufu-handoff:v=1 owner=aa11bb22 -->\n## 1. 目标\n- SLOT_ALPHA\n', 'utf8');
    fs.writeFileSync(path.join(dir, '.hufu', 'handoffs', 'cc33dd44.md'), '<!-- hufu-handoff:v=1 owner=cc33dd44 -->\n## 1. 目标\n- SLOT_BETA\n', 'utf8');
    const sIdx = runHook('SessionStart', dir, txU, 'other-conv-123');
    assert.match(sIdx, /aa11bb22/);
    assert.match(sIdx, /cc33dd44/);
    const loadBeta = runHook('PreInvocation', dir, txU, 'other-conv-123', { lastUserInput: '接棒 cc33dd44' });
    assert.match(loadBeta, /SLOT_BETA/);
    const loadMiss = runHook('PreInvocation', dir, txU, 'other-conv-123', { lastUserInput: '接棒 deadbeef' });
    assert.doesNotMatch(loadMiss, /SLOT_ALPHA|SLOT_BETA/);

    // 4. allow_worktree enables PreInvocation soft prompt inside linked worktree (Stop remains silent)
    fs.mkdirSync(path.join(main, '.hufu'), { recursive: true });
    fs.mkdirSync(path.join(wt, '.hufu'), { recursive: true });
    const inspWtSkip = inspectHandoff(wt);
    assert.equal(inspWtSkip.diagnostic, 'worktree_skipped');
    fs.writeFileSync(path.join(wt, '.hufu', 'config.json'), JSON.stringify({ hooks: { handoff: { allow_worktree: true } } }), 'utf8');
    const txWt = path.join(dir, 'tx-wt.jsonl');
    let lines = row({ type: 'GENERIC', content: 'z'.repeat(420000) });
    for (let i = 0; i < 6; i++) lines += row({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: `w-${i}` });
    fs.writeFileSync(txWt, lines, 'utf8');
    assert.equal(runHook('Stop', wt, txWt, 'conv-wt-allow'), '');
    assert.match(messageOf(runHook('PreInvocation', wt, txWt, 'conv-wt-allow')), /【虎符滚动检查点（软提醒）】/);

    // 5. v0.2.6 allows hooks.handoff.max_bytes up to 8192 (4KB default)
    const prevUC = process.env.HUFU_USER_CONFIG;
    process.env.HUFU_USER_CONFIG = path.join(dir, 'absent-user-cfg.json');
    try {
      assert.equal(loadConfig(dir).hooks.handoff?.max_bytes, 4096);
      fs.writeFileSync(path.join(dir, '.hufu', 'config.json'), JSON.stringify({ hooks: { handoff: { max_bytes: 8192 } } }), 'utf8');
      assert.equal(loadConfig(dir).hooks.handoff?.max_bytes, 8192);
    } finally {
      if (prevUC === undefined) delete process.env.HUFU_USER_CONFIG; else process.env.HUFU_USER_CONFIG = prevUC;
    }
    fs.writeFileSync(path.join(dir, '.hufu', 'handoffs', 'aa11bb22.md'), `<!-- hufu-handoff:v=1 owner=aa11bb22 -->\n## 1. 目标\n${'x'.repeat(5500)}\n`, 'utf8');
    const loadLarge = runHook('PreInvocation', dir, txU, 'other-conv-123', { lastUserInput: '接棒 aa11bb22' });
    assert.match(loadLarge, new RegExp('x'.repeat(5000)));
  } finally {
    cleanupCursor(dir, '721049d8-4231-4338-b77b-47d3c73e81a3');
    cleanupCursor(dir, 'other-conv-123');
    cleanupCursor(wt, 'conv-wt-allow');
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(main, { recursive: true, force: true });
    fs.rmSync(wt, { recursive: true, force: true });
  }
});

test('warn band soft-reminds at 70% of the 512k default and stays quiet below it', () => {
  const dir = tempDir();
  const prevUser = process.env.HUFU_USER_CONFIG;
  const prevOp = process.env.HUFU_CONFIG;
  process.env.HUFU_USER_CONFIG = path.join(dir, 'absent-user.json');
  delete process.env.HUFU_CONFIG;
  const row = (obj: Record<string, unknown>) => `${JSON.stringify(obj)}\n`;
  const writeTx = (name: string, turns: number, tokens: number) => {
    const file = path.join(dir, name);
    let body = '';
    for (let i = 0; i < turns; i++) body += row({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: `t-${i}` });
    const cache = tokens - 1000;
    body += row({ type: 'PLANNER_RESPONSE', input_tokens: tokens - cache, cache_read_tokens: cache });
    fs.writeFileSync(file, body, 'utf8');
    assert.ok(fs.statSync(file).size < 409600);
    return file;
  };
  try {
    fs.mkdirSync(path.join(dir, '.git'), { recursive: true });
    fs.mkdirSync(path.join(dir, '.hufu'), { recursive: true });
    assert.equal(runHook('PreInvocation', dir, writeTx('below.jsonl', 2, 358399), 'conv-below'), '');
    assert.equal(readSessionHealth(dir).context_level, 'ok');
    assert.equal(readSessionHealth(dir).compact_threshold_source, 'default');
    assert.equal(readSessionHealth(dir).context_ceiling, 512000);
    assert.equal(readSessionHealth(dir).observed_compact_tokens, null);
    assert.equal(runHook('PreInvocation', dir, writeTx('one.jsonl', 1, 358400), 'conv-one'), '');
    assert.equal(readSessionHealth(dir).context_level, 'warn');
    const hit = writeTx('hit.jsonl', 2, 358400);
    assert.equal(runHook('Stop', dir, hit, 'conv-hit'), '');
    const prompted = runHook('PreInvocation', dir, hit, 'conv-hit');
    assert.match(messageOf(prompted), /【虎符滚动检查点（软提醒）】/);
    assert.doesNotMatch(prompted, /新开一个窗口/);
    assert.equal(readSessionHealth(dir).context_tokens, 358400);
    assert.equal(readSessionHealth(dir).context_level, 'warn');
    assert.equal(readSessionHealth(dir).user_turns, 2);
  } finally {
    if (prevUser === undefined) delete process.env.HUFU_USER_CONFIG; else process.env.HUFU_USER_CONFIG = prevUser;
    if (prevOp === undefined) delete process.env.HUFU_CONFIG; else process.env.HUFU_CONFIG = prevOp;
    cleanupCursor(dir, 'conv-below');
    cleanupCursor(dir, 'conv-one');
    cleanupCursor(dir, 'conv-hit');
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('redactSecrets covers gldt, glrt, AKIA, and AIza before STATE.md injection', () => {
  const gldt = `gldt-${'a'.repeat(20)}`;
  const glrt = `glrt-${'b'.repeat(20)}`;
  const akia = `AKIA${'C'.repeat(16)}`;
  const aiza = `AIza${'d'.repeat(35)}`;
  const aizaDash = `AIza${'d'.repeat(34)}-`;
  const ghpDash = `ghp_${'e'.repeat(20)}-suffix`;
  const raw = redactSecrets(`keep ${gldt} ${glrt} ${akia} ${aiza} ${aizaDash} ${ghpDash} tail`);
  assert.equal(raw.redacted, true);
  assert.equal(raw.text, 'keep [REDACTED_SECRET] [REDACTED_SECRET] [REDACTED_SECRET] [REDACTED_SECRET] [REDACTED_SECRET] [REDACTED_SECRET]-suffix tail');
  const untouched = redactSecrets('gldt-short AKIA123 AIzaShort');
  assert.equal(untouched.redacted, false);
  assert.equal(untouched.text, 'gldt-short AKIA123 AIzaShort');

  const dir = tempDir();
  try {
    fs.mkdirSync(path.join(dir, '.hufu'), { recursive: true });
    const state = path.join(dir, '.hufu', 'STATE.md');
    const body = [
      '<!-- hufu:v=7 campaign=wave-a -->',
      '# Hufu Live State',
      `- deploy ${gldt}`,
      '',
      '## Latest Bulletin',
      `- aws ${akia}`,
      `- google ${aiza}`,
      `- runner ${glrt}`,
      '',
    ].join('\n');
    fs.writeFileSync(state, body, 'utf8');
    const started = messageOf(runHook('SessionStart', dir, undefined, 'conv-redact'));
    assert.match(started, /<!-- hufu:v=7 campaign=wave-a -->/);
    assert.match(started, /## Latest Bulletin/);
    assert.equal(started.split('[REDACTED_SECRET]').length - 1, 4);
    assert.doesNotMatch(started, /gldt-|glrt-|AKIA|AIza/);

    const pre = messageOf(runHook('PreInvocation', dir, undefined, 'conv-redact-pre'));
    assert.match(pre, /## Latest Bulletin/);
    assert.match(pre, /\[REDACTED_SECRET\]/);
    assert.doesNotMatch(pre, /gldt-|glrt-|AKIA|AIza/);

    const huge = `<!-- hufu:v=8 -->\n# Hufu\n- key ${akia}\n## Latest Bulletin\n- still ${glrt}\n${'x'.repeat(3000)}TAIL_SENTINEL`;
    fs.writeFileSync(state, huge, 'utf8');
    const clipped = messageOf(runHook('SessionStart', dir, undefined, 'conv-redact-clip'));
    assert.match(clipped, /<!-- hufu:v=8 -->/);
    assert.match(clipped, /## Latest Bulletin/);
    assert.match(clipped, /已截断/);
    assert.doesNotMatch(clipped, /AKIA|glrt-|TAIL_SENTINEL/);
    assert.ok(Buffer.byteLength(clipped, 'utf8') <= 2048);
  } finally {
    cleanupCursor(dir, 'conv-redact');
    cleanupCursor(dir, 'conv-redact-pre');
    cleanupCursor(dir, 'conv-redact-clip');
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('adaptive compact watermark: clear stale tokens, median of last 8, three levels, config ceiling', () => {
  const dir = tempDir();
  const prevUser = process.env.HUFU_USER_CONFIG;
  const prevOp = process.env.HUFU_CONFIG;
  process.env.HUFU_USER_CONFIG = path.join(dir, 'absent-user.json');
  delete process.env.HUFU_CONFIG;
  const row = (obj: Record<string, unknown>) => `${JSON.stringify(obj)}\n`;
  const tx = path.join(dir, 'water.jsonl');
  const conv = 'conv-water';
  try {
    fs.mkdirSync(path.join(dir, '.git'), { recursive: true });
    fs.mkdirSync(path.join(dir, '.hufu'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.hufu', 'STATE.md'), '<!-- hufu:v=1 -->\n# Water\n', 'utf8');
    fs.writeFileSync(tx, row({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'start' }), 'utf8');
    runHook('SessionStart', dir, tx, conv);
    for (const tok of [400000, 500000, 600000]) {
      fs.appendFileSync(tx, row({ type: 'PLANNER_RESPONSE', input_tokens: 1000, cache_read_tokens: tok - 1000 }) + row({ type: 'CHECKPOINT', source: 'SYSTEM' }));
      assert.match(runHook('PreInvocation', dir, tx, conv), /防偏移重锚/);
    }
    let health = readSessionHealth(dir);
    assert.equal(health.context_tokens, undefined);
    assert.equal(health.observed_compact_tokens, 500000);
    assert.equal(health.compact_threshold_source, 'observed');
    assert.equal(health.context_ceiling, 500000);
    assert.equal(health.context_level, 'ok');
    assert.equal(health.compactions, 3);

    fs.appendFileSync(tx, row({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'a' }) + row({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'b' }) + row({ type: 'PLANNER_RESPONSE', input_tokens: 1000, cache_read_tokens: 349000 }));
    assert.equal(runHook('Stop', dir, tx, conv), '');
    assert.equal(readSessionHealth(dir).context_level, 'warn');
    const soft = runHook('PreInvocation', dir, tx, conv);
    assert.match(messageOf(soft), /【虎符滚动检查点（软提醒）】/);
    assert.doesNotMatch(soft, /新开一个窗口/);

    fs.appendFileSync(tx, row({ type: 'PLANNER_RESPONSE', input_tokens: 1000, cache_read_tokens: 449000 }));
    const critical = runHook('PreInvocation', dir, tx, conv);
    assert.match(critical, /新开一个窗口/);
    assert.equal(readSessionHealth(dir).context_level, 'critical');
    assert.equal(readSessionHealth(dir).context_tokens, 450000);
    assert.equal(readSessionHealth(dir).context_ceiling, 500000);

    for (const tok of [100000, 200000, 300000, 700000, 800000, 900000]) {
      fs.appendFileSync(tx, row({ type: 'PLANNER_RESPONSE', input_tokens: 1000, cache_read_tokens: tok - 1000 }) + row({ type: 'compact_boundary' }));
      runHook('PreInvocation', dir, tx, conv);
    }
    health = readSessionHealth(dir);
    assert.equal(health.context_tokens, undefined);
    assert.equal(health.observed_compact_tokens, 550000);
    assert.equal(health.context_level, 'critical');

    const cfgDir = path.join(dir, 'cfg-only');
    fs.mkdirSync(path.join(cfgDir, '.git'), { recursive: true });
    fs.mkdirSync(path.join(cfgDir, '.hufu'), { recursive: true });
    fs.writeFileSync(path.join(cfgDir, '.hufu', 'config.json'), JSON.stringify({ hooks: { handoff: { context_token_threshold: 200000 } } }), 'utf8');
    const cfgTx = path.join(dir, 'cfg.jsonl');
    fs.writeFileSync(cfgTx, row({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'c0' }) + row({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'c1' }) + row({ type: 'PLANNER_RESPONSE', input_tokens: 1000, cache_read_tokens: 99000 }), 'utf8');
    assert.equal(runHook('PreInvocation', cfgDir, cfgTx, 'conv-cfg'), '');
    health = readSessionHealth(cfgDir);
    assert.equal(health.compact_threshold_source, 'config');
    assert.equal(health.context_ceiling, 200000);
    assert.equal(health.observed_compact_tokens, null);
    assert.equal(health.context_level, 'ok');
    assert.equal(health.context_tokens, 100000);

    fs.appendFileSync(cfgTx, row({ type: 'PLANNER_RESPONSE', input_tokens: 1000, cache_read_tokens: 179000 }));
    const cfgCrit = runHook('PreInvocation', cfgDir, cfgTx, 'conv-cfg');
    assert.match(cfgCrit, /新开一个窗口/);
    assert.equal(readSessionHealth(cfgDir).context_level, 'critical');
    assert.equal(readSessionHealth(cfgDir).compact_threshold_source, 'config');

    fs.appendFileSync(cfgTx, row({ type: 'CHECKPOINT', source: 'SYSTEM' }));
    runHook('PreInvocation', cfgDir, cfgTx, 'conv-cfg');
    health = readSessionHealth(cfgDir);
    assert.equal(health.context_tokens, undefined);
    assert.equal(health.observed_compact_tokens, 180000);
    assert.equal(health.compact_threshold_source, 'observed');
    assert.equal(health.context_ceiling, 180000);
  } finally {
    if (prevUser === undefined) delete process.env.HUFU_USER_CONFIG; else process.env.HUFU_USER_CONFIG = prevUser;
    if (prevOp === undefined) delete process.env.HUFU_CONFIG; else process.env.HUFU_CONFIG = prevOp;
    cleanupCursor(dir, conv);
    cleanupCursor(dir, 'conv-cfg');
    const cfgDir = path.join(dir, 'cfg-only');
    cleanupCursor(cfgDir, 'conv-cfg');
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('shrink clears stale context tokens, rearms the 90% reminder, and workspace_bindings set the ceiling', () => {
  const dir = tempDir();
  const prevUser = process.env.HUFU_USER_CONFIG;
  const prevOp = process.env.HUFU_CONFIG;
  const prevProfile = process.env.HUFU_PROFILE;
  process.env.HUFU_USER_CONFIG = path.join(dir, 'absent-user.json');
  delete process.env.HUFU_CONFIG;
  delete process.env.HUFU_PROFILE;
  const row = (obj: Record<string, unknown>) => `${JSON.stringify(obj)}\n`;
  const tx = path.join(dir, 'shrink.jsonl');
  const conv = 'conv-shrink';
  const cfgDir = path.join(dir, 'bound');
  try {
    fs.mkdirSync(path.join(dir, '.git'), { recursive: true });
    fs.mkdirSync(path.join(dir, '.hufu'), { recursive: true });
    fs.writeFileSync(tx, row({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'p'.repeat(9000) }) + row({ type: 'PLANNER_RESPONSE', input_tokens: 1000, cache_read_tokens: 469000 }), 'utf8');
    assert.ok(fs.statSync(tx).size > 8192);
    assert.match(runHook('PreInvocation', dir, tx, conv), /新开一个窗口/);
    assert.equal(readSessionHealth(dir).context_tokens, 470000);
    assert.equal(readSessionHealth(dir).context_level, 'critical');

    const before = fs.statSync(tx).size;
    fs.writeFileSync(tx, row({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'short' }), 'utf8');
    assert.ok(fs.statSync(tx).size < before * 0.75);
    runHook('PreInvocation', dir, tx, conv);
    const cleared = readSessionHealth(dir);
    assert.equal(cleared.context_tokens, undefined);
    assert.equal(cleared.compactions, 1);
    assert.notEqual(cleared.context_level, 'critical');

    fs.appendFileSync(tx, row({ type: 'PLANNER_RESPONSE', input_tokens: 1000, cache_read_tokens: 459800 }));
    assert.match(runHook('PreInvocation', dir, tx, conv), /新开一个窗口/);
    assert.equal(readSessionHealth(dir).context_tokens, 460800);
    assert.equal(readSessionHealth(dir).context_level, 'critical');
    assert.equal(readSessionHealth(dir).context_ceiling, 512000);

    fs.mkdirSync(path.join(cfgDir, '.git'), { recursive: true });
    fs.mkdirSync(path.join(cfgDir, '.hufu'), { recursive: true });
    const userCfg = path.join(dir, 'user-bind.json');
    fs.writeFileSync(userCfg, JSON.stringify({
      active_profile: 'other',
      profiles: {
        other: { hooks: { handoff: { context_token_threshold: 900000 } } },
        tight: { hooks: { handoff: { context_token_threshold: 200000 } } },
      },
      workspace_bindings: [{ match_path: cfgDir, profile: 'tight' }],
    }), 'utf8');
    process.env.HUFU_USER_CONFIG = userCfg;
    const cfgTx = path.join(dir, 'bound.jsonl');
    fs.writeFileSync(cfgTx, row({ type: 'PLANNER_RESPONSE', input_tokens: 1000, cache_read_tokens: 181000 }), 'utf8');
    const bound = runHook('PreInvocation', cfgDir, cfgTx, 'conv-bound');
    const health = readSessionHealth(cfgDir);
    assert.equal(health.compact_threshold_source, 'config');
    assert.equal(health.context_ceiling, 200000);
    assert.equal(health.context_level, 'critical');
    assert.equal(health.context_tokens, 182000);
    assert.match(bound, /新开一个窗口/);

    const keepDir = path.join(dir, 'shrink-keep');
    process.env.HUFU_USER_CONFIG = path.join(dir, 'absent-user.json');
    fs.mkdirSync(path.join(keepDir, '.git'), { recursive: true });
    fs.mkdirSync(path.join(keepDir, '.hufu'), { recursive: true });
    const keepTx = path.join(dir, 'shrink-keep.jsonl');
    const highRow = row({ type: 'PLANNER_RESPONSE', input_tokens: 1000, cache_read_tokens: 469000 });
    fs.writeFileSync(keepTx, row({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'q'.repeat(9000) }) + highRow, 'utf8');
    assert.match(runHook('PreInvocation', keepDir, keepTx, 'conv-shrink-keep'), /新开一个窗口/);
    // 文件缩短但仅保留同一条高水位记录时，不应重复弹第二次 90% 换窗提醒
    fs.writeFileSync(keepTx, highRow, 'utf8');
    const second = runHook('PreInvocation', keepDir, keepTx, 'conv-shrink-keep');
    assert.doesNotMatch(second, /新开一个窗口/);
    cleanupCursor(keepDir, 'conv-shrink-keep');
  } finally {
    if (prevUser === undefined) delete process.env.HUFU_USER_CONFIG; else process.env.HUFU_USER_CONFIG = prevUser;
    if (prevOp === undefined) delete process.env.HUFU_CONFIG; else process.env.HUFU_CONFIG = prevOp;
    if (prevProfile === undefined) delete process.env.HUFU_PROFILE; else process.env.HUFU_PROFILE = prevProfile;
    cleanupCursor(dir, conv);
    cleanupCursor(cfgDir, 'conv-bound');
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
