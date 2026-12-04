import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { FACTS_FILE, FACTS_MAX_BYTES, advanceNotify, completeSignals, readStateSignals, renderMilestoneNotice, type BoardFacts } from '../src/hooks-notify.ts';
import { clipUtf8, hookCursorPath, inspectHandoff, readCounselTakeaways, readSessionHealth, redactSecrets, runHook, sessionHealthPath, updateNoticeLine } from '../src/hooks.ts';
import { writeStateDocument } from '../src/mcp-bulletin.ts';
import { extractReviewBlockers } from '../src/review-prompt.ts';
import { HufuStore } from '../src/store.ts';
import { loadConfig } from '../src/types.ts';

const NOTE = '\n…[已截断：STATE.md 超过 2KB]';
const MARKER = 'MARKER_SECRET_DO_NOT_LEAK';
const root = process.cwd();
const hook = path.join(root, 'src', 'hooks.ts');

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'hufu-hooks-'));
}

/** Pins `hooks.notify_mode` through an isolated user config for the duration of `fn` (CLI children inherit it). */
function withNotifyMode<T>(file: string, mode: string, fn: () => T): T {
  fs.writeFileSync(file, JSON.stringify({ hooks: { notify_mode: mode } }), 'utf8');
  const prev = process.env.HUFU_USER_CONFIG;
  process.env.HUFU_USER_CONFIG = file;
  try { return fn(); } finally { if (prev === undefined) delete process.env.HUFU_USER_CONFIG; else process.env.HUFU_USER_CONFIG = prev; }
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

test('notify_mode verbose: PreInvocation is silent on the same version and emits a compact delta outside the worktree', async () => {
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
  // 0.2.14 defaults to "milestone"; the legacy hash/version delta is the explicit "verbose" contract.
  const userCfg = path.join(main, 'user-verbose.json');
  fs.writeFileSync(userCfg, JSON.stringify({ hooks: { notify_mode: 'verbose' } }), 'utf8');
  const prevUser = process.env.HUFU_USER_CONFIG;
  process.env.HUFU_USER_CONFIG = userCfg;
  assert.equal(loadConfig(wt).hooks.notify_mode, 'verbose');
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
    if (prevUser === undefined) delete process.env.HUFU_USER_CONFIG; else process.env.HUFU_USER_CONFIG = prevUser;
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
    // (SessionStart of conv-b above moved the active-window pin; only a new prompt in window a takes it back.)
    fs.appendFileSync(txA, row({ type: 'GENERIC', content: `prefix ${'"type":"CHECKPOINT"'.repeat(2)} ${'g'.repeat(270000)}` }), 'utf8');
    runHook('PreInvocation', wt, txA, 'conv-a', { lastUserInput: 'continue in window a' });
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
    // A new prompt makes conv-hit the active window again (Stop and loop steps never take the pin over).
    const prompted = runHook('PreInvocation', dir, hit, 'conv-hit', { lastUserInput: 'keep going' });
    assert.match(messageOf(prompted), /【虎符滚动检查点（软提醒）】/);
    assert.doesNotMatch(prompted, /新开一个窗口/);
    assert.equal(readSessionHealth(dir).context_tokens, 358400);
    assert.equal(readSessionHealth(dir).context_level, 'warn');
    assert.equal(readSessionHealth(dir).user_turns, 3);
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

    // Bulletin prose only reaches a conversation through the legacy "verbose" delta — and redacted there too.
    const pre = messageOf(withNotifyMode(path.join(dir, 'user-verbose.json'), 'verbose', () => runHook('PreInvocation', dir, undefined, 'conv-redact-pre')));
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

/** STATE.md in the 0.2.14 folded layout: structured anchors plus whatever bulletin prose is passed in. */
function foldedState(v: number, lines: { cards?: string[]; waves?: string; failed?: string[]; bulletin?: string[] }): string {
  return [
    `<!-- hufu:v=${v} -->`, '# Hufu Live State',
    `- 待拍板: ${(lines.cards ?? []).length} | 待合入: 0 | 在飞: 1 | 待清理: 0${v % 2 ? ' | 待清理阻塞: 1' : ''}`,
    '- 目标: demo',
    `- 方向: 2（已合 1 · 待合 0 · 推进 1 · 待裁 0）| 波次: ${lines.waves ?? 'W1:1/3 W2:0/2'}`,
    ...(lines.cards ?? []), ...(lines.failed ?? []).map((id) => `- [failed] ${id} (2轮) worker stdout fragment`),
    '## Latest Bulletin', ...(lines.bulletin ?? []),
  ].join('\n');
}
/** Routine process events in their legacy prose form. None of them may ever reach the main conversation. */
const ROUTINE = [
  '- T1 已合入（done）', '- T4 清理提醒（工作树未提交干净或未产生新提交）', '- T4 暂缓清理（auth_revoked）', '- T1 基线已同步',
  '- T2 bind_mr', '- T1 追加需求', '- T1 claim_worktree', '- T1 impl_done', '- T1 enter_review', '- T2 自动重试',
];
const PROCESS_PROSE = /清理提醒|暂缓清理|基线已同步|bind_mr|追加需求|claim_worktree|impl_done|enter_review|已合入|自动重试/;
type HealthLike = { active_conv?: string | null; compactions: number; sessions?: Record<string, { compactions: number }> };

test('v0.2.14 milestone notify (default): routine churn is 0 bytes, each signal pushes once, no process prose leaks', async () => {
  const dir = tempDir();
  const prevUser = process.env.HUFU_USER_CONFIG;
  process.env.HUFU_USER_CONFIG = path.join(dir, 'absent-user.json');
  const conv = 'conv-milestone', state = path.join(dir, '.hufu', 'STATE.md');
  const write = (v: number, lines: Parameters<typeof foldedState>[1]): void => { fs.writeFileSync(state, foldedState(v, lines), 'utf8'); };
  const pre = (): string => runHook('PreInvocation', dir, undefined, conv);
  try {
    fs.mkdirSync(path.join(dir, '.git'), { recursive: true });
    fs.mkdirSync(path.join(dir, '.hufu'), { recursive: true });
    assert.equal(loadConfig(dir).hooks.notify_mode, 'milestone');
    write(1, { bulletin: ROUTINE.slice(0, 2) });
    assert.match(runHook('SessionStart', dir, undefined, conv), /Hufu Live State/);

    // 10 consecutive tool calls without a blocker: version stamp, hash and bulletin all change, nothing actionable does.
    let bytes = 0;
    for (let i = 2; i < 12; i++) { write(i, { bulletin: ROUTINE.slice(i % 5, i % 5 + 4) }); bytes += pre().length; }
    assert.equal(bytes, 0);
    write(12, { bulletin: ROUTINE.slice(0, 4) });
    const cli = await runCli(['--event', 'PreInvocation'], JSON.stringify({ conversationId: conv, cwd: dir }));
    assert.equal(cli.stdout, '', 'a real hook process must write 0 bytes');

    // The same pending card seen 10 times pushes exactly once, keyed by card id.
    const card = '- [CARD ask] T9 (card:T9:ask:1): 清理提醒 基线已同步 bind_mr 追加需求';
    let pushes = 0, first = '';
    for (let i = 13; i < 23; i++) {
      write(i, { cards: [card], bulletin: ROUTINE.slice(i % 5, i % 5 + 4) });
      const out = pre();
      if (out) { pushes += 1; first = first || out; }
    }
    assert.equal(pushes, 1);
    const cardPush = messageOf(first);
    assert.match(cardPush, /【虎符 · 里程碑】详情见 hufu_board_summary\(\{ compact: true \}\)/);
    assert.match(cardPush, /- 待拍板 \+1：card:T9:ask:1$/m);
    assert.doesNotMatch(cardPush, new RegExp(`${PROCESS_PROSE.source}|Hufu Live State|Latest Bulletin`));
    assert.deepEqual(JSON.parse(fs.readFileSync(hookCursorPath(dir, conv), 'utf8')).notified_card_ids, ['card:T9:ask:1']);

    // failed + fuse: one push naming tickets only, silent afterwards; a later second failure is new, the first is not repeated.
    write(23, { cards: [card], failed: ['T3'], bulletin: ['- fuse T3', ...ROUTINE.slice(0, 2)] });
    const failPush = messageOf(pre());
    assert.match(failPush, /- 失败\/熔断 2：T3, T3\(熔断\)$/m);
    assert.doesNotMatch(failPush, new RegExp(`card:T9:ask:1|worker stdout|${PROCESS_PROSE.source}`));
    assert.equal(pre(), '');
    write(24, { cards: [card], failed: ['T3', 'T5'], bulletin: ['- fuse T3', '- verify_failed T5'] });
    assert.match(messageOf(pre()), /- 失败\/熔断 1：T5$/m);
    assert.equal(pre(), '');

    // Wave completion and campaign final each push once.
    write(25, { cards: [card], failed: ['T3', 'T5'], waves: 'W1:3/3 W2:0/2', bulletin: ['- fuse T3'] });
    assert.match(messageOf(pre()), /- 整波完成：W1$/m);
    assert.equal(pre(), '');
    write(26, { cards: [card], failed: ['T3', 'T5'], waves: 'W1:3/3 W2:2/2', bulletin: ['- fuse T3'] });
    assert.match(messageOf(pre()), /- 整波完成：W2, 战役终局$/m);
    assert.equal(pre(), '');

    // Recovery re-arms: T3 fixed, card decided, then a fresh card is news again. A version bump alone never is.
    write(27, { failed: ['T5'], waves: 'W1:3/3 W2:2/2', bulletin: [] });
    assert.equal(pre(), '');
    write(28, { cards: ['- [CARD error] T7 (card:T7:error:1): needs a decision'], failed: ['T5'], waves: 'W1:3/3 W2:2/2', bulletin: [] });
    assert.match(messageOf(pre()), /- 待拍板 \+1：card:T7:error:1$/m);
    write(29, { cards: ['- [CARD error] T7 (card:T7:error:1): needs a decision'], failed: ['T5'], waves: 'W1:3/3 W2:2/2', bulletin: [] });
    assert.equal(pre(), '');
    const cursor = JSON.parse(fs.readFileSync(hookCursorPath(dir, conv), 'utf8')) as Record<string, unknown>;
    assert.deepEqual(cursor.notified_card_ids, ['card:T7:error:1']);
    assert.deepEqual(cursor.notified_failures, ['failed:T5']);
    assert.deepEqual(cursor.notified_milestones, ['wave:W1', 'wave:W2', 'campaign:done']);
  } finally {
    if (prevUser === undefined) delete process.env.HUFU_USER_CONFIG; else process.env.HUFU_USER_CONFIG = prevUser;
    cleanupCursor(dir, conv);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('v0.2.14 milestone cursor is per conversation: SessionStart seeds, first sight announces once, windows never silence each other', () => {
  const dir = tempDir();
  const prevUser = process.env.HUFU_USER_CONFIG;
  process.env.HUFU_USER_CONFIG = path.join(dir, 'absent-user.json');
  const state = path.join(dir, '.hufu', 'STATE.md');
  const write = (v: number, lines: Parameters<typeof foldedState>[1]): void => { fs.writeFileSync(state, foldedState(v, lines), 'utf8'); };
  const card = '- [CARD ask] T9 (card:T9:ask:1): review cap';
  try {
    fs.mkdirSync(path.join(dir, '.git'), { recursive: true });
    fs.mkdirSync(path.join(dir, '.hufu'), { recursive: true });
    write(1, { waves: 'W1:3/3 W2:0/2', bulletin: [] });
    assert.match(runHook('SessionStart', dir, undefined, 'win-a'), /Hufu Live State/);
    assert.equal(runHook('PreInvocation', dir, undefined, 'win-a'), '');
    // A window that never saw SessionStart treats finished waves as history: nothing to announce.
    assert.equal(runHook('PreInvocation', dir, undefined, 'win-d'), '');
    assert.equal(runHook('PreInvocation', dir, undefined, 'win-d'), '');

    write(2, { cards: [card], waves: 'W1:3/3 W2:0/2', bulletin: [] });
    assert.match(messageOf(runHook('PreInvocation', dir, undefined, 'win-a')), /card:T9:ask:1/);
    assert.match(messageOf(runHook('PreInvocation', dir, undefined, 'win-d')), /card:T9:ask:1/);
    assert.equal(runHook('PreInvocation', dir, undefined, 'win-a'), '');
    // A window opened after the card appeared gets the full document at SessionStart and is never pushed it again.
    assert.match(runHook('SessionStart', dir, undefined, 'win-b'), /card:T9:ask:1/);
    assert.equal(runHook('PreInvocation', dir, undefined, 'win-b'), '');
    assert.match(messageOf(runHook('PreInvocation', dir, undefined, 'win-c')), /card:T9:ask:1/);
    assert.equal(runHook('PreInvocation', dir, undefined, 'win-c'), '');

    // Each window keeps its own cursor: the same campaign final is news to every window that watched it finish.
    write(3, { cards: [card], waves: 'W1:3/3 W2:2/2', bulletin: [] });
    for (const win of ['win-a', 'win-b', 'win-c', 'win-d']) assert.match(messageOf(runHook('PreInvocation', dir, undefined, win)), /战役终局/);
    for (const win of ['win-a', 'win-b', 'win-c', 'win-d']) {
      assert.equal(runHook('PreInvocation', dir, undefined, win), '');
      assert.deepEqual(JSON.parse(fs.readFileSync(hookCursorPath(dir, win), 'utf8')).notified_milestones, ['wave:W1', 'wave:W2', 'campaign:done']);
    }
  } finally {
    if (prevUser === undefined) delete process.env.HUFU_USER_CONFIG; else process.env.HUFU_USER_CONFIG = prevUser;
    for (const win of ['win-a', 'win-b', 'win-c', 'win-d']) cleanupCursor(dir, win);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('v0.2.14 quiet mutes every board push and the checkpoint nag but keeps re-anchor, explicit resume and health warnings', () => {
  const row = (obj: Record<string, unknown>) => `${JSON.stringify(obj)}\n`;
  const card = '- [CARD ask] T9 (card:T9:ask:1): review cap';
  for (const mode of ['milestone', 'quiet'] as const) {
    const dir = tempDir(), tx = path.join(dir, 'tx.jsonl'), conv = `conv-${mode}`;
    const prevUser = process.env.HUFU_USER_CONFIG;
    process.env.HUFU_USER_CONFIG = path.join(dir, 'absent-user.json');
    try {
      fs.mkdirSync(path.join(dir, '.git'), { recursive: true });
      fs.mkdirSync(path.join(dir, '.hufu'), { recursive: true });
      const owner = crypto.createHash('sha256').update(conv).digest('hex').slice(0, 8);
      fs.writeFileSync(path.join(dir, '.hufu', 'HANDOFF.md'), `<!-- hufu-handoff:v=1 owner=${owner} -->\n## 1. 当前主线与未完目标\n- MODE_GOAL\n`, 'utf8');
      fs.writeFileSync(tx, row({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'start' }), 'utf8');
      const scenario = (): void => {
        assert.equal(loadConfig(dir).hooks.notify_mode, mode);
        const state = path.join(dir, '.hufu', 'STATE.md');
        fs.writeFileSync(state, foldedState(1, { bulletin: [] }), 'utf8');
        assert.match(runHook('SessionStart', dir, tx, conv), /Hufu Live State/);
        assert.equal(runHook('PreInvocation', dir, tx, conv), '');
        // New card, failed ticket, fuse and campaign final all at once.
        fs.writeFileSync(state, foldedState(2, { cards: [card], failed: ['T3'], waves: 'W1:3/3 W2:2/2', bulletin: ['- fuse T3'] }), 'utf8');
        const board = runHook('PreInvocation', dir, tx, conv);
        if (mode === 'quiet') assert.equal(board, '');
        else assert.match(board, /待拍板 \+1/);
        // The rolling checkpoint nag fires in milestone mode and is muted in quiet mode.
        for (let i = 0; i < 6; i++) fs.appendFileSync(tx, row({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: `turn ${i}` }), 'utf8');
        fs.appendFileSync(tx, row({ type: 'GENERIC', content: 'q'.repeat(420000) }), 'utf8');
        assert.equal(runHook('Stop', dir, tx, conv), '');
        assert.equal(runHook('PreInvocation', dir, tx, conv).includes('【虎符滚动检查点（软提醒）】'), mode === 'milestone');
        // Compaction re-anchor, explicit 接棒 and the 90% health warning survive in every mode.
        fs.appendFileSync(tx, row({ type: 'CHECKPOINT', source: 'SYSTEM', content: '# compacted' }), 'utf8');
        assert.match(runHook('PreInvocation', dir, tx, conv), /防偏移重锚/);
        assert.match(runHook('PreInvocation', dir, tx, conv, { lastUserInput: '接棒' }), /<hufu_handoff_snapshot[^>]*>[\s\S]*MODE_GOAL/);
        fs.appendFileSync(tx, row({ type: 'PLANNER_RESPONSE', input_tokens: 1000, cache_read_tokens: 469000 }), 'utf8');
        const warned = JSON.parse(runHook('PreInvocation', dir, tx, conv)) as { injectSteps: Array<{ systemMessage: { metadata?: { user_markdown?: string } } }> };
        assert.match(warned.injectSteps[0]?.systemMessage.metadata?.user_markdown ?? '', /新开一个窗口/);
      };
      if (mode === 'quiet') withNotifyMode(path.join(dir, 'user-quiet.json'), 'quiet', scenario);
      else scenario();
    } finally {
      if (prevUser === undefined) delete process.env.HUFU_USER_CONFIG; else process.env.HUFU_USER_CONFIG = prevUser;
      cleanupCursor(dir, conv);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('v0.2.14 two interleaved windows keep independent compaction slots and never overwrite each other', () => {
  const dir = tempDir();
  const row = (obj: Record<string, unknown>) => `${JSON.stringify(obj)}\n`;
  const txA = path.join(dir, 'tx-a.jsonl'), txB = path.join(dir, 'tx-b.jsonl');
  const prevUser = process.env.HUFU_USER_CONFIG;
  process.env.HUFU_USER_CONFIG = path.join(dir, 'absent-user.json');
  try {
    fs.mkdirSync(path.join(dir, '.git'), { recursive: true });
    fs.mkdirSync(path.join(dir, '.hufu'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.hufu', 'STATE.md'), foldedState(1, { bulletin: [] }), 'utf8');
    const hp = sessionHealthPath(dir);
    const slotOf = (conv: string): string => path.join(path.dirname(hp), 'sessions', `${crypto.createHash('sha256').update(conv).digest('hex').slice(0, 24)}.json`);
    const health = (): HealthLike => readSessionHealth(dir) as unknown as HealthLike;
    const pinned = (): string | null => (JSON.parse(fs.readFileSync(path.join(path.dirname(hp), 'active-conv.json'), 'utf8')) as { active_conv?: string }).active_conv ?? null;

    // The user drives window A through two compactions.
    fs.writeFileSync(txA, row({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'start a' }), 'utf8');
    runHook('SessionStart', dir, txA, 'win-a');
    for (let i = 0; i < 2; i++) {
      fs.appendFileSync(txA, row({ type: 'CHECKPOINT', source: 'SYSTEM' }), 'utf8');
      runHook('PreInvocation', dir, txA, 'win-a', { lastUserInput: `go ${i}` });
    }
    assert.equal(health().active_conv, 'win-a');
    assert.equal(health().compactions, 2);

    // Window B opens: it becomes the active window with its own zeroed projection.
    runHook('SessionStart', dir, txB, 'win-b');
    assert.equal(pinned(), 'win-b');
    assert.equal(health().active_conv, 'win-b');
    assert.equal(health().compactions, 0);
    const slotA = fs.readFileSync(slotOf('win-a'), 'utf8');

    // Interleaved: A's loop steps and late Stop, B's own compaction. Neither touches the other's slot or the pin.
    for (let i = 0; i < 3; i++) { fs.appendFileSync(txA, row({ type: 'GENERIC', content: `step ${i}` }), 'utf8'); runHook('PreInvocation', dir, txA, 'win-a'); }
    assert.equal(runHook('Stop', dir, txA, 'win-a'), '');
    fs.appendFileSync(txB, row({ type: 'CHECKPOINT', source: 'SYSTEM' }), 'utf8');
    runHook('PreInvocation', dir, txB, 'win-b');
    assert.equal(pinned(), 'win-b');
    assert.equal(health().compactions, 1);
    assert.equal(health().sessions?.['win-a']?.compactions, 2);
    assert.equal(health().sessions?.['win-b']?.compactions, 1);
    // The shared top-level projection always equals the pinned window's own slot.
    const top = JSON.parse(fs.readFileSync(hp, 'utf8')) as { active_conv?: string; compactions: number };
    assert.deepEqual([top.active_conv, top.compactions], ['win-b', 1]);

    // A new prompt in A takes the pin back with A's own counts, not B's.
    fs.appendFileSync(txA, row({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'back in a' }), 'utf8');
    runHook('PreInvocation', dir, txA, 'win-a');
    assert.equal(health().active_conv, 'win-a');
    assert.equal(health().compactions, 2);
    // B's background loop cannot steal it afterwards.
    fs.appendFileSync(txB, row({ type: 'CHECKPOINT', source: 'SYSTEM' }), 'utf8');
    runHook('PreInvocation', dir, txB, 'win-b');
    assert.equal(health().active_conv, 'win-a');
    assert.equal(health().compactions, 2);
    assert.equal(health().sessions?.['win-b']?.compactions, 2);
    assert.notEqual(fs.readFileSync(slotOf('win-a'), 'utf8'), slotA, 'slot A advanced only through its own hooks');
    // A pinned window whose slot went missing projects as itself at zero — never another window's counts.
    fs.rmSync(slotOf('win-a'), { force: true });
    assert.equal(health().active_conv, 'win-a');
    assert.equal(health().compactions, 0);
    assert.equal(health().sessions?.['win-b']?.compactions, 2);
  } finally {
    if (prevUser === undefined) delete process.env.HUFU_USER_CONFIG; else process.env.HUFU_USER_CONFIG = prevUser;
    cleanupCursor(dir, 'win-a');
    cleanupCursor(dir, 'win-b');
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('v0.2.14 STATE.md folding keeps every anchor, folds GC blockers into the header, and lists only event codes', () => {
  const dir = tempDir();
  try {
    fs.mkdirSync(path.join(dir, '.hufu'), { recursive: true });
    const meta = new Map<string, unknown>();
    const ctx = { cwd: dir, maxBytes: 2048, stateVersion: 0, store: { getMetaJson: () => 0, setMetaJson: (k: string, v: unknown) => { meta.set(k, v); } } } as unknown as Parameters<typeof writeStateDocument>[0];
    const track = (id: string, state: string, wave = 1) => ({ key: id, wave, title: `title ${id}`, state, active_id: id, attempts: 1, mr_iid: null, mr_url: null, branch: `feat/${id}`, executor: null, model_version: null, thinking: null, progress_pct: 0, merge_gate: null, history: [] });
    const gc = (id: string, state: string, reason: string | null) => ({ ticket_id: id, host: 'local', worktree: `/very/long/path/to/worktrees/${id}`, branch: `feat/${id}`, state, reason, attempts: 0, updated_at: '' });
    const entry = (seq: number, code: string, ticket_id: string) => ({ seq, code, ts: '', ticket_id, title: ticket_id, label: code, host: '', executor: '', level: 'info', text: `${ticket_id} ${code}（worker stdout fragment）` });
    const snap = {
      guard: { prior_debt: 0, prior_debt_ids: [] }, release: null,
      plan: { goal: 'ship 0.2.14', campaign_id: 'camp-1' },
      tracks: [track('T1', 'merged'), track('T2', 'running'), track('T3', 'failed', 2), track('T4', 'reviewing', 2)],
      waves: [{ wave: 1, total: 1, merged: 1, ready: 0, active: 0, attention: 0, failed: 0 }, { wave: 2, total: 2, merged: 0, ready: 0, active: 1, attention: 0, failed: 1 }],
      cards: [{ id: 'card:T9:ask:1', ticket_id: 'T9', kind: 'ask', title: 'needs a decision', expected_revision: 1, body: '', options_json: null, decision: null, decided_at: null }],
      ready: [], flying: [{ id: 'T2' }, { id: 'T4' }],
      gc_queue: [gc('T5', 'ready', null), gc('T6', 'blocked', 'clean_commit'), gc('T7', 'blocked', 'clean_commit')],
      bulletin: [entry(1, 'impl_done', 'T2'), entry(2, 'merged', 'T1'), entry(3, 'fuse', 'T3'), entry(4, 'fuse', 'T3'), entry(5, 'gc', 'T6'), entry(6, 'auto_gc_skip', 'T6'), entry(7, 'verify_failed', 'T4'), entry(8, 'base_synced', 'T2')],
    };
    writeStateDocument(ctx, (() => snap) as never);
    const md = fs.readFileSync(path.join(dir, '.hufu', 'STATE.md'), 'utf8');
    assert.match(md, /^<!-- hufu:v=1 campaign=camp-1 -->\n# Hufu Live State\n/);
    assert.match(md, /^- 待拍板: 1 \| 待合入: 0 \| 在飞: 2 \| 待清理: 3 \| 待清理阻塞: 2$/m);
    assert.match(md, /^- 目标: ship 0\.2\.14$/m);
    assert.match(md, /波次: W1:1\/1 W2:0\/2/);
    assert.match(md, /^- \[CARD ask\] T9 \(card:T9:ask:1\): needs a decision$/m);
    assert.match(md, /^- \[failed\] T3 \(1轮\) title T3$/m);
    assert.match(md, /^- \[GC blocked\] T6, T7（工作树未提交干净或未产生新提交）$/m);
    assert.deepEqual(md.split('## Latest Bulletin\n')[1]?.trim().split('\n'), ['- fuse T3', '- verify_failed T4']);
    assert.doesNotMatch(md, /worktrees\/T[567]|worker stdout|编码完成|清理提醒|基线已同步|已合入/);
    assert.ok(Buffer.byteLength(md, 'utf8') <= 2048);
    assert.equal(meta.get('state_version'), 1);
    assert.equal(fs.readFileSync(path.join(dir, '.hufu', 'states', 'camp-1.md'), 'utf8'), md);
    // The hook reads the same structured facts back out of the document.
    const signals = readStateSignals(md);
    assert.deepEqual(signals, { cards: ['card:T9:ask:1'], milestones: ['wave:W1'], failures: ['failed:T3', 'fuse:T3'] });
    const cursor = {};
    assert.deepEqual(advanceNotify(cursor, signals, 'seed'), { cards: [], failures: [], milestones: [] });
    assert.equal(renderMilestoneNotice(advanceNotify(cursor, signals, 'delta')), '');
    // The same snapshot is also filed unfolded next to the document, stamped with its version.
    const factsOf = (): BoardFacts => JSON.parse(fs.readFileSync(path.join(dir, '.hufu', FACTS_FILE), 'utf8')) as BoardFacts;
    assert.deepEqual(factsOf(), { v: 1, cards: ['card:T9:ask:1'], failed: ['T3'], fuse: ['T3'], waves: [[1, 1, 1], [2, 0, 2]] });

    // Idle board: the exact anchors tests/mcp-e2e.test.ts relies on, with no blocker suffix.
    writeStateDocument(ctx, (() => ({ ...snap, plan: null, tracks: [], cards: [], flying: [], gc_queue: [], waves: [], bulletin: [] })) as never);
    const idle = fs.readFileSync(path.join(dir, '.hufu', 'STATE.md'), 'utf8');
    assert.equal(idle, '<!-- hufu:v=2 -->\n# Hufu Live State\n- 待拍板: 0 | 待合入: 0 | 在飞: 0 | 待清理: 0\n## Latest Bulletin\n');
    assert.deepEqual(factsOf(), { v: 2, cards: [], failed: [], fuse: [], waves: [] });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('readStateSignals reads wave progress from the wave line only and never trusts a clipped list', () => {
  const doc = (waves: string) => `<!-- hufu:v=7 campaign=c-1 -->\n# Hufu Live State\n- 待拍板: 0 | 待合入: 0 | 在飞: 1 | 待清理: 0\n- 目标: ship\n- 方向: 9（已合 4 · 待合 0 · 推进 5 · 待裁 0）| 波次: ${waves}\n## Latest Bulletin\n`;
  assert.deepEqual(readStateSignals(doc('W1:2/2 W2:0/3')).milestones, ['wave:W1']);
  assert.deepEqual(readStateSignals(doc('W1:2/2 W2:3/3')).milestones, ['wave:W1', 'wave:W2', 'campaign:done']);
  // The last entry was cut by the STATE.md line budget: the finished waves are still news, the campaign is not "done".
  assert.deepEqual(readStateSignals(doc('W1:2/2 W2:3/3 W3:0/')).milestones, ['wave:W1', 'wave:W2']);
  assert.deepEqual(readStateSignals(doc('W1:0/0')).milestones, []);
  assert.deepEqual(readStateSignals('<!-- hufu:v=8 -->\n# Hufu Live State\n- 待拍板: 0 | 待合入: 0 | 在飞: 0 | 待清理: 0\n## Latest Bulletin\n'), { cards: [], milestones: [], failures: [] });
  // Progress-looking text outside the wave line (a card title, bulletin prose) is not a signal.
  assert.deepEqual(readStateSignals('- [CARD ask] T9 (card:T9:ask:1): W1:1/1 done\n## Latest Bulletin\n- merged T9 W2:1/1'), { cards: ['card:T9:ask:1'], milestones: [], failures: [] });
});

type WaveTriple = [wave: number, merged: number, total: number];
const trackOf = (id: string, state: string, wave = 1) => ({ key: id, wave, title: `title ${id}`, state, active_id: id, attempts: 1, mr_iid: null, mr_url: null, branch: `feat/${id}`, executor: null, model_version: null, thinking: null, progress_pct: 0, merge_gate: null, history: [] });
const cardOf = (n: number, title = `needs a decision ${n}`) => ({ id: `card:T${n}:ask:1`, ticket_id: `T${n}`, kind: 'ask', title, expected_revision: 1, body: '', options_json: null, decision: null, decided_at: null });
const evOf = (seq: number, code: string, ticket_id: string) => ({ seq, code, ts: '', ticket_id, title: ticket_id, label: code, host: '', executor: '', level: 'info', text: '' });
/** A snapshot in the shape `snapshot()` returns: tracks follow the waves, plus the failed tickets and bulletin rows given. */
function boardOf(b: { cards?: number[]; cardTitle?: string; failed?: string[]; bulletin?: ReturnType<typeof evOf>[]; waves?: WaveTriple[] }): Record<string, unknown> {
  const waves = b.waves ?? [[1, 0, 5]];
  const tracks = waves.flatMap(([wave, merged, total]) => [
    ...Array.from({ length: merged }, (_, i) => trackOf(`W${wave}-M${i + 1}`, 'merged', wave)),
    ...Array.from({ length: total - merged }, (_, i) => trackOf(`W${wave}-R${i + 1}`, 'running', wave)),
  ]);
  return {
    guard: { prior_debt: 0, prior_debt_ids: [] }, release: null, plan: { goal: 'ship 0.2.14', campaign_id: 'camp-1' },
    tracks: [...tracks, ...(b.failed ?? []).map((id) => trackOf(id, 'failed'))],
    waves: waves.map(([wave, merged, total]) => ({ wave, total, merged, ready: 0, active: total - merged, attention: 0, failed: 0 })),
    cards: (b.cards ?? []).map((n) => cardOf(n, b.cardTitle)), ready: [], flying: [], gc_queue: [], bulletin: b.bulletin ?? [],
  };
}
/** Drives the real writer: each call publishes one snapshot as the folded STATE.md plus the complete facts filed next to it. */
function boardPublisher(dir: string, maxBytes = 2048): (s: Record<string, unknown>) => { md: string; facts: BoardFacts } {
  const ctx = { cwd: dir, maxBytes, stateVersion: 0, store: { getMetaJson: () => 0, setMetaJson: () => {} } } as unknown as Parameters<typeof writeStateDocument>[0];
  return (s) => {
    writeStateDocument(ctx, (() => s) as never);
    return { md: fs.readFileSync(path.join(dir, '.hufu', 'STATE.md'), 'utf8'), facts: JSON.parse(fs.readFileSync(path.join(dir, '.hufu', FACTS_FILE), 'utf8')) as BoardFacts };
  };
}
const prePushes = (dir: string, conv: string, calls = 1): string[] => Array.from({ length: calls }, () => runHook('PreInvocation', dir, undefined, conv)).filter(Boolean).map(messageOf);
const won = (n: number): WaveTriple[] => Array.from({ length: n }, (_, i) => [i + 1, 2, 2]);
const TWELVE_WON = won(12);
/** Eleven finished waves fill the document's 120-char wave line exactly: it then never shows that the twelfth is still open. */
const OPEN_LAST: WaveTriple[] = [...won(11), [12, 0, 2]];
const NOTICE = '【虎符 · 里程碑】详情见 hufu_board_summary({ compact: true })';

test('v0.2.14 the writer files the complete board facts next to the still-folded STATE.md', () => {
  const dir = tempDir();
  try {
    fs.mkdirSync(path.join(dir, '.hufu'), { recursive: true });
    const buried = [evOf(1, 'fuse', 'T-fuse'), ...Array.from({ length: 12 }, (_, i) => evOf(i + 2, 'review_verdict', `W1-R${i + 1}`))];
    const { md, facts } = boardPublisher(dir)(boardOf({ cards: [1, 2, 3, 4, 5, 6], failed: ['T-f1', 'T-f2', 'T-f3', 'T-f4'], bulletin: buried, waves: OPEN_LAST }));
    // The document folds exactly as before: four cards, three failed tickets, no line for the buried fuse, a 120-char wave line.
    assert.match(md, /^<!-- hufu:v=1 campaign=camp-1 -->\n# Hufu Live State\n- 待拍板: 6 \|/m);
    assert.equal(md.match(/- \[CARD /g)?.length, 4);
    assert.equal(md.match(/- \[failed\] /g)?.length, 3);
    assert.doesNotMatch(md, /card:T5:ask:1|card:T6:ask:1|T-f4|fuse T-fuse|W12:/);
    assert.equal(md.split('## Latest Bulletin\n')[1]?.trim(), '');
    assert.ok(Buffer.byteLength(md, 'utf8') <= 2048);
    // Read alone, the cut wave line claims a finished campaign; the facts know the twelfth wave is still open.
    assert.deepEqual(readStateSignals(md).milestones, [...won(11).map(([w]) => `wave:W${w}`), 'campaign:done']);
    assert.deepEqual(facts, {
      v: 1, cards: [1, 2, 3, 4, 5, 6].map((n) => `card:T${n}:ask:1`), failed: ['T-f1', 'T-f2', 'T-f3', 'T-f4'], fuse: ['T-fuse'], waves: OPEN_LAST,
    });
    const text = JSON.stringify(facts);
    assert.deepEqual(completeSignals({ buf: Buffer.from(text), size: Buffer.byteLength(text) }, readStateSignals(md), 1), {
      cards: facts.cards, milestones: won(11).map(([w]) => `wave:W${w}`),
      failures: [...facts.failed.map((id) => `failed:${id}`), 'fuse:T-fuse'],
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('v0.2.14 the cursor reads the complete facts: cards, failures and fuses folded out of STATE.md still push exactly once', () => {
  const dir = tempDir();
  const prevUser = process.env.HUFU_USER_CONFIG;
  process.env.HUFU_USER_CONFIG = path.join(dir, 'absent-user.json');
  try {
    fs.mkdirSync(path.join(dir, '.git'), { recursive: true });
    fs.mkdirSync(path.join(dir, '.hufu'), { recursive: true });
    const pub = boardPublisher(dir), conv = 'conv-facts';
    const five = [1, 2, 3, 4, 5], failed = ['T-f1', 'T-f2', 'T-f3', 'T-f4'];

    // Four cards fit the folded document: SessionStart shows them all and nothing is ever pushed.
    assert.equal(pub(boardOf({ cards: five.slice(0, 4) })).md.match(/- \[CARD /g)?.length, 4);
    assert.match(runHook('SessionStart', dir, undefined, conv), /Hufu Live State/);
    assert.deepEqual(prePushes(dir, conv, 3), []);

    // The fifth card never reaches the document — only the header count moves — and still pushes once, by id.
    const withFive = pub(boardOf({ cards: five }));
    assert.match(withFive.md, /^- 待拍板: 5 \|/m);
    assert.doesNotMatch(withFive.md, /card:T5:ask:1/);
    assert.deepEqual(prePushes(dir, conv, 10), [`${NOTICE}\n- 待拍板 +1：card:T5:ask:1`]);
    // The byte budget folds the same way (tightened here so long card titles overflow it).
    const tight = boardPublisher(dir, 700)(boardOf({ cards: [1, 2, 3, 4, 5, 6], cardTitle: '标'.repeat(110) }));
    assert.ok(!tight.md.includes('card:T6:ask:1') && tight.md.match(/- \[CARD /g)!.length < 6, tight.md);
    assert.deepEqual(prePushes(dir, conv, 10), [`${NOTICE}\n- 待拍板 +1：card:T6:ask:1`]);

    // The fourth failed ticket is folded out the same way.
    pub(boardOf({ cards: five, failed: failed.slice(0, 3) }));
    assert.deepEqual(prePushes(dir, conv, 4), [`${NOTICE}\n- 失败/熔断 3：T-f1, T-f2, T-f3`]);
    const withFourFailed = pub(boardOf({ cards: five, failed }));
    assert.equal(withFourFailed.md.match(/- \[failed\] /g)?.length, 3);
    assert.deepEqual(prePushes(dir, conv, 10), [`${NOTICE}\n- 失败/熔断 1：T-f4`]);

    // A fuse older than the document's bulletin window (its last 12 rows) is invisible there; the facts still carry it.
    const buried = [evOf(1, 'fuse', 'T-fuse'), ...Array.from({ length: 12 }, (_, i) => evOf(i + 2, 'review_verdict', `W1-R${i + 1}`))];
    assert.equal(pub(boardOf({ cards: five, failed, bulletin: buried })).md.split('## Latest Bulletin\n')[1]?.trim(), '');
    assert.deepEqual(prePushes(dir, conv, 10), [`${NOTICE}\n- 失败/熔断 1：T-fuse(熔断)`]);
    // Five fuses inside the window: the document lists four lines, the fifth still arrives.
    const fuses = [31, 32, 33, 34, 35].map((n, i) => evOf(i + 1, 'fuse', `T-q${n}`));
    pub(boardOf({ cards: five, failed, bulletin: fuses.slice(0, 4) }));
    assert.deepEqual(prePushes(dir, conv, 4), [`${NOTICE}\n- 失败/熔断 4：T-q31(熔断), T-q32(熔断), T-q33(熔断) …+1`]);
    const fiveFuses = pub(boardOf({ cards: five, failed, bulletin: fuses }));
    assert.equal(fiveFuses.md.match(/^- fuse /gm)?.length, 4);
    assert.deepEqual(prePushes(dir, conv, 10), [`${NOTICE}\n- 失败/熔断 1：T-q35(熔断)`]);

    // Eleven finished waves fill the document's wave line, which then reads as a finished campaign while the twelfth
    // wave is still open: the cursor pushes the eleven waves and no final.
    const almost = pub(boardOf({ cards: five, failed, bulletin: [fuses[0]!], waves: OPEN_LAST }));
    assert.ok(readStateSignals(almost.md).milestones.includes('campaign:done'));
    assert.deepEqual(prePushes(dir, conv, 10), [`${NOTICE}\n- 整波完成：W1, W2, W3 …+8`]);
    // The twelfth wave lands: wave and campaign final, once each.
    pub(boardOf({ cards: five, failed, bulletin: [fuses[0]!], waves: TWELVE_WON }));
    assert.deepEqual(prePushes(dir, conv, 10), [`${NOTICE}\n- 整波完成：W12, 战役终局`]);
    const cursor = JSON.parse(fs.readFileSync(hookCursorPath(dir, conv), 'utf8')) as Record<string, string[]>;
    assert.deepEqual(cursor.notified_card_ids, five.map((n) => `card:T${n}:ask:1`));
    assert.deepEqual(cursor.notified_failures, [...failed.map((id) => `failed:${id}`), 'fuse:T-q31']);
    assert.deepEqual(cursor.notified_milestones, [...TWELVE_WON.map(([w]) => `wave:W${w}`), 'campaign:done']);

    // A window opened now is shown the folded document: the card it hides is still news, waves finished long ago are not.
    pub(boardOf({ cards: five, waves: TWELVE_WON }));
    assert.match(runHook('SessionStart', dir, undefined, 'win-late'), /card:T1:ask:1/);
    assert.deepEqual(prePushes(dir, 'win-late', 10), [`${NOTICE}\n- 待拍板 +1：card:T5:ask:1`]);
  } finally {
    if (prevUser === undefined) delete process.env.HUFU_USER_CONFIG; else process.env.HUFU_USER_CONFIG = prevUser;
    cleanupCursor(dir, 'conv-facts');
    cleanupCursor(dir, 'win-late');
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('v0.2.14 the milestone hook never reports a fuse row of a ticket that is already merged or stopped', () => {
  const dir = tempDir();
  const prevUser = process.env.HUFU_USER_CONFIG;
  process.env.HUFU_USER_CONFIG = path.join(dir, 'absent-user.json');
  try {
    fs.mkdirSync(path.join(dir, '.git'), { recursive: true });
    fs.mkdirSync(path.join(dir, '.hufu'), { recursive: true });
    const pub = boardPublisher(dir), conv = 'conv-fuse-history';
    const camp = ['W1-R1', 'W1-R2', 'W1-R3', 'W1-R4', 'W1-R5'];
    // The last campaign's ticket hit its quota breaker and was merged afterwards; both rows are still inside the bulletin window.
    const history = boardOf({ cards: [1], bulletin: [evOf(1, 'fuse', 'T13-S6-MERGE-AUTOPILOT'), evOf(2, 'merged', 'T13-S6-MERGE-AUTOPILOT'), evOf(3, 'fuse', 'T13-S6-STOPPED'), evOf(4, 'impl_done', 'W1-R1')] });
    const plan = { goal: 'ship 0.2.14', campaign_id: 'camp-1', ticket_ids: camp };
    const board = (tracks: ReturnType<typeof trackOf>[], p: unknown = plan): Record<string, unknown> => ({ ...history, plan: p, tracks: [...(history.tracks as ReturnType<typeof trackOf>[]).filter((t) => !tracks.some((x) => x.active_id === t.active_id)), ...tracks] });
    const published = pub(board([trackOf('T13-S6-MERGE-AUTOPILOT', 'merged'), trackOf('T13-S6-STOPPED', 'stopped')]));
    assert.doesNotMatch(published.md, /fuse T13/);
    assert.deepEqual([published.facts.failed, published.facts.fuse], [[], []]);
    assert.match(runHook('SessionStart', dir, undefined, conv), /Hufu Live State/);
    assert.deepEqual(prePushes(dir, conv, 3), []);

    // A failed ticket outside the campaign is the previous campaign's business, not this one's news.
    pub(board([trackOf('T13-S6-MERGE-AUTOPILOT', 'merged'), trackOf('T13-S6-STOPPED', 'stopped'), trackOf('T13-OLD-FAIL', 'failed')], { ...plan, ticket_ids: [...camp, 'T13-S6-MERGE-AUTOPILOT', 'T13-S6-STOPPED'] }));
    assert.deepEqual(prePushes(dir, conv, 2), []);

    // The campaign's own breaker still pushes, merged tickets inside the plan stay silent.
    const open = board([trackOf('T13-S6-MERGE-AUTOPILOT', 'merged'), trackOf('W1-R2', 'failed')]);
    open.bulletin = [...(open.bulletin as ReturnType<typeof evOf>[]), evOf(5, 'fuse', 'W1-R2')];
    const live = pub(open);
    assert.deepEqual(live.facts.fuse, ['W1-R2']);
    assert.match(live.md, /^- fuse W1-R2$/m);
    assert.deepEqual(prePushes(dir, conv, 10), [`${NOTICE}\n- 失败/熔断 2：W1-R2, W1-R2(熔断)`]);
    assert.deepEqual(prePushes(dir, conv, 3), []);
  } finally {
    if (prevUser === undefined) delete process.env.HUFU_USER_CONFIG; else process.env.HUFU_USER_CONFIG = prevUser;
    cleanupCursor(dir, 'conv-fuse-history');
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('v0.2.14 review feedback keeps the whole body of a `## [P0]` block ahead of a long preamble', () => {
  const dir = tempDir(), summaryPath = path.join(dir, 'review-summary.md');
  try {
    const preamble = Array.from({ length: 40 }, (_, i) => `背景说明第 ${i} 行：本次改动范围与审查过程的冗长前言。`).join('\n');
    fs.writeFileSync(summaryPath, [
      '# 审查报告', preamble,
      '## [P0] 支付金额算错', '复现步骤：下单 0 元商品后金额为负。', '修复要求：必须修改 src/pay.ts 的金额计算。', '### 影响面', '仅影响优惠卷叠加路径。',
      '## [P1] 日志缺少订单号', '修复要求：补上 order_id。',
      '## 其他建议', '建议补充注释。', 'VERDICT: FAIL',
    ].join('\n'), 'utf8');
    const feedback = extractReviewBlockers('fix edge case', summaryPath, 500);
    assert.ok(feedback.startsWith('## [P0] 支付金额算错 复现步骤：下单 0 元商品后金额为负。 修复要求：必须修改 src/pay.ts 的金额计算。 ### 影响面 仅影响优惠卷叠加路径。 ## [P1] 日志缺少订单号 修复要求：补上 order_id。'), feedback);
    assert.ok(feedback.indexOf('## [P1] 日志缺少订单号') < feedback.indexOf('# 审查报告'), 'both blocker blocks precede the preamble');
    assert.ok([...feedback].length <= 500);
    // A `P0` mentioned mid-sentence inside the block's first body line does not start a new item: the rest of the block still rides on top.
    fs.writeFileSync(summaryPath, ['# 审查报告', preamble, '## [P0] 支付金额算错', '此 P0 可在重试时触发，并非偶现。', '复现步骤：下单 0 元商品后金额为负。', '修复要求：必须修改 src/pay.ts 的金额计算。'].join('\n'), 'utf8');
    assert.ok(extractReviewBlockers('fix edge case', summaryPath, 500).startsWith('## [P0] 支付金额算错 此 P0 可在重试时触发，并非偶现。 复现步骤：下单 0 元商品后金额为负。 修复要求：必须修改 src/pay.ts 的金额计算。'));
    // A titled section counts as a block too; the rest follows in its original order, each line exactly once.
    fs.writeFileSync(summaryPath, ['## 阻塞项', '该问题阻塞发布，需先修复。', '- [P1] 次要问题', '## 其他建议', '建议补充注释。'].join('\n'), 'utf8');
    assert.equal(extractReviewBlockers('', summaryPath).split('（完整审查摘要：')[0], '## 阻塞项 该问题阻塞发布，需先修复。 - [P1] 次要问题 ## 其他建议 建议补充注释。');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('v0.2.14 saveTicket and insertDispatch bind only the columns their statements declare: a row read from a newer schema never crashes the write', () => {
  const dir = tempDir();
  const store = new HufuStore(path.join(dir, 'hufu.sqlite'));
  try {
    const SHA = 'a'.repeat(40);
    const ticket = { id: 'T-hot', title: 'hot upgrade', state: 'queued', revision: 1, host: 'local', worktree: '/wt/T-hot', branch: 'hufu/T-hot', target_branch: 'main', base_sha: SHA, head_sha: null, reviewed_sha: null, author_family: null, mr_iid: null, mr_url: null, start_fails: 0, review_fails: 0, hops: 0, pending_input_json: '[]', updated_at: '2026-12-03T00:00:00.000Z' } as const;
    store.saveTicket({ ...ticket });
    // A newer release added columns the running engine does not know: `SELECT *` hands them back on every row.
    store.db.exec("ALTER TABLE tickets ADD COLUMN future_note TEXT; ALTER TABLE dispatches ADD COLUMN future_metric INTEGER;");
    store.db.prepare('UPDATE tickets SET future_note=? WHERE id=?').run('from the next release', ticket.id);
    const row = store.db.prepare('SELECT * FROM tickets WHERE id=?').get(ticket.id) as Record<string, unknown>;
    assert.equal(row.future_note, 'from the next release');

    assert.doesNotThrow(() => store.saveTicket({ ...row, state: 'running', revision: 2, stray_key: 'never bound' } as never));
    const saved = store.getTicket(ticket.id)!;
    assert.equal(saved.state, 'running');
    assert.equal(saved.revision, 2);
    assert.equal(saved.title, 'hot upgrade');
    assert.equal(saved.wave, 1);
    assert.equal(saved.updated_at.length > 0, true);

    const dispatch = { dispatch_id: 'D-hot', ticket_id: ticket.id, revision: 2, role: 'impl', executor: 'x', family: 'f', host: 'local', state: 'open', remote_handle: 'h', exit_code: null, error_code: null, retry_after_at: null, receipt_path: '/run/D-hot/receipt.json', created_at: '2026-12-03T00:00:00.000Z', finished_at: null } as const;
    assert.doesNotThrow(() => store.insertDispatch({ ...dispatch, future_metric: 7, another_unknown: true } as never));
    assert.equal((store.db.prepare('SELECT future_metric FROM dispatches WHERE dispatch_id=?').get(dispatch.dispatch_id) as { future_metric: unknown }).future_metric, null, 'an unknown key is dropped, never written anywhere');
    assert.equal(store.dispatch(dispatch.dispatch_id)?.state, 'open');
    assert.equal((store.db.prepare(`SELECT value FROM meta WHERE key='schema_version'`).get() as { value: string }).value, '5', 'no schema bump');
  } finally {
    store.db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('v0.2.14 a linked worktree reads the facts filed beside whichever STATE.md it reads', () => {
  const { main, wt } = linkedWorktree();
  const prevUser = process.env.HUFU_USER_CONFIG;
  process.env.HUFU_USER_CONFIG = path.join(main, 'absent-user.json');
  try {
    const doc = foldedState(3, { cards: ['- [CARD ask] T9 (card:T9:ask:1): shown'] });
    const facts = JSON.stringify({ v: 3, cards: ['card:T9:ask:1', 'card:T5:ask:1'], failed: [], fuse: [], waves: [] });
    // No board of its own: the worktree reads the main root's document and the facts beside it.
    fs.mkdirSync(path.join(main, '.hufu'), { recursive: true });
    fs.writeFileSync(path.join(main, '.hufu', 'STATE.md'), doc, 'utf8');
    fs.writeFileSync(path.join(main, '.hufu', FACTS_FILE), facts, 'utf8');
    assert.deepEqual(prePushes(wt, 'conv-wt-main'), [`${NOTICE}\n- 待拍板 +2：card:T9:ask:1, card:T5:ask:1`]);
    // Its own document wins, and the main root's facts never complete it.
    fs.writeFileSync(path.join(wt, '.hufu', 'STATE.md'), doc, 'utf8');
    assert.deepEqual(prePushes(wt, 'conv-wt-own'), [`${NOTICE}\n- 待拍板 +1：card:T9:ask:1`]);
    fs.writeFileSync(path.join(wt, '.hufu', FACTS_FILE), facts, 'utf8');
    assert.deepEqual(prePushes(wt, 'conv-wt-own'), [`${NOTICE}\n- 待拍板 +1：card:T5:ask:1`]);
  } finally {
    if (prevUser === undefined) delete process.env.HUFU_USER_CONFIG; else process.env.HUFU_USER_CONFIG = prevUser;
    cleanupCursor(wt, 'conv-wt-main');
    cleanupCursor(wt, 'conv-wt-own');
    fs.rmSync(main, { recursive: true, force: true });
    fs.rmSync(wt, { recursive: true, force: true });
  }
});

test('v0.2.14 a missing, malformed or stale facts file falls back to the folded document and never throws', () => {
  const dir = tempDir();
  const prevUser = process.env.HUFU_USER_CONFIG;
  process.env.HUFU_USER_CONFIG = path.join(dir, 'absent-user.json');
  const conv = 'conv-stale', factsFile = path.join(dir, '.hufu', FACTS_FILE);
  const write = (v: number): void => fs.writeFileSync(path.join(dir, '.hufu', 'STATE.md'), foldedState(v, { cards: ['- [CARD ask] T9 (card:T9:ask:1): shown'] }), 'utf8');
  const file = (data: string): void => fs.writeFileSync(factsFile, data, 'utf8');
  const facts = (v: number, cards: string[]): string => JSON.stringify({ v, cards, failed: [], fuse: [], waves: [] });
  try {
    fs.mkdirSync(path.join(dir, '.git'), { recursive: true });
    fs.mkdirSync(path.join(dir, '.hufu'), { recursive: true });
    write(8);
    assert.match(runHook('SessionStart', dir, undefined, conv), /card:T9:ask:1/);
    // Absent, empty, broken, mistyped, or past the size cap: the document is all the cursor has.
    const inStep = facts(8, ['card:T9:ask:1', 'card:T5:ask:1']);
    for (const bad of ['', '{not json', JSON.stringify({ cards: ['card:T5:ask:1'] }), JSON.stringify({ v: 8, cards: 'card:T5:ask:1', failed: [], fuse: [], waves: [] }), JSON.stringify({ v: 8, cards: [], failed: [], fuse: [], waves: 'W1:1/1' }), `${inStep}${' '.repeat(FACTS_MAX_BYTES)}`]) {
      file(bad);
      assert.deepEqual(prePushes(dir, conv), [], bad.slice(0, 48));
    }
    // Filed before the document moved on (a hook landing between the two writes): too old to count.
    file(facts(7, ['card:T9:ask:1', 'card:T5:ask:1']));
    assert.deepEqual(prePushes(dir, conv), []);
    // In step with the document, or ahead of it: complete.
    file(inStep);
    assert.deepEqual(prePushes(dir, conv, 3), [`${NOTICE}\n- 待拍板 +1：card:T5:ask:1`]);
    write(9);
    file(facts(10, ['card:T9:ask:1', 'card:T5:ask:1', 'card:T6:ask:1']));
    assert.deepEqual(prePushes(dir, conv, 3), [`${NOTICE}\n- 待拍板 +1：card:T6:ask:1`]);
  } finally {
    if (prevUser === undefined) delete process.env.HUFU_USER_CONFIG; else process.env.HUFU_USER_CONFIG = prevUser;
    cleanupCursor(dir, conv);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('completeSignals trusts only a well-formed facts file that is not older than its document', () => {
  const shown = readStateSignals(foldedState(7, { cards: ['- [CARD ask] T1 (card:T1:ask:1): shown'] }));
  const facts: BoardFacts = { v: 7, cards: ['card:T1:ask:1', 'card:T2:ask:1', 'card:T5:ask:1'], failed: ['T7', 'T8'], fuse: ['T8', 'T9'], waves: [[1, 2, 2], [2, 0, 3], [3, 3, 3]] };
  const file = (data: string, size = Buffer.byteLength(data)) => ({ buf: Buffer.from(data), size });
  assert.deepEqual(completeSignals(file(JSON.stringify(facts)), shown, 7), {
    cards: facts.cards, milestones: ['wave:W1', 'wave:W3'], failures: ['failed:T7', 'failed:T8', 'fuse:T8', 'fuse:T9'],
  });
  assert.deepEqual(completeSignals(file(JSON.stringify({ ...facts, waves: [[1, 1, 1]] })), shown, 7).milestones, ['wave:W1', 'campaign:done']);
  // Absent, unreadable, oversized, mistyped or older than the document: exactly what the document shows.
  for (const bad of [null, file(''), file('{'), file(JSON.stringify(facts), FACTS_MAX_BYTES + 1), file(JSON.stringify({ ...facts, v: 6 })), file(JSON.stringify({ ...facts, v: '7' })), file(JSON.stringify({ ...facts, cards: 'card:T2:ask:1' }))]) {
    assert.equal(completeSignals(bad, shown, 7), shown);
  }
  // Filed ahead of its document (the writer files the facts first): still the truth.
  assert.deepEqual(completeSignals(file(JSON.stringify({ ...facts, v: 8 })), shown, 7).cards, facts.cards);
  // Ids only: prose, overlong entries and foreign types are dropped, secret-looking ids are redacted, lists are capped.
  const many = Array.from({ length: 250 }, (_, i) => `card:c${i}`);
  const dirty = { v: 7, cards: ['card:ok:1', 'has space', 'x'.repeat(97), 42, `sk-${'a'.repeat(24)}`, ...many], failed: [], fuse: [], waves: [[1, 1, 1], [2, -1, 3], 'W3:0/1', [3, 1], [4, 0, 0]] };
  assert.deepEqual(completeSignals(file(JSON.stringify(dirty)), shown, 7), {
    cards: ['card:ok:1', '[REDACTED_SECRET]', ...many.slice(0, 198)], milestones: ['wave:W1'], failures: [],
  });
});

test('v0.2.14 counsel reads recent observations with a 300-byte cap, silent fallback, and non-raw cues', (t) => {
  const home = tempDir(), repo = tempDir(), plain = tempDir(), prefs = path.join(home, '.hufu', 'counsel-prefs.jsonl');
  const prevUser = process.env.HUFU_USER_CONFIG;
  let main = '', wt = '';
  const row = (takeaway: string, kind = 'resonance') => JSON.stringify({ ts: '2026-12-03T00:00:00.000Z', kind, scene: '私有场景原文', takeaway });
  try {
    assert.equal(readCounselTakeaways(prefs), '');
    fs.mkdirSync(path.dirname(prefs), { recursive: true });
    fs.writeFileSync(prefs, `${row('旧观察')}\n${row('第二条', 'friction')}\n{bad json}\n${row('第三条')}\n${row('第四条')}\n`, 'utf8');
    assert.equal(readCounselTakeaways(prefs), '- 第二条\n- 第三条\n- 第四条');

    fs.writeFileSync(prefs, `${row('旧观察')}\n${row('中'.repeat(120))}\n${row('新'.repeat(120))}\n`, 'utf8');
    const capped = readCounselTakeaways(prefs);
    assert.ok(Buffer.byteLength(capped, 'utf8') <= 300);
    assert.ok(capped.includes('新'));
    assert.ok(!capped.includes('旧观察'));
    assert.ok(!capped.includes('\uFFFD'));
    fs.writeFileSync(prefs, '{broken\n', 'utf8');
    assert.equal(readCounselTakeaways(prefs), '');

    fs.writeFileSync(prefs, `${row('顺着当前思路继续')}\n${row('减少重复解释', 'friction')}\n`, 'utf8');
    const userConfig = path.join(home, 'user.json');
    const twelveTurns = Array.from({ length: 12 }, (_, i) => `${JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: `turn ${i}` })}\n`).join('');
    process.env.HUFU_USER_CONFIG = userConfig;
    t.mock.method(os, 'homedir', () => home);
    const tx = path.join(repo, 'tx.jsonl');
    fs.writeFileSync(tx, twelveTurns, 'utf8');
    fs.writeFileSync(userConfig, JSON.stringify({}), 'utf8');
    fs.mkdirSync(path.join(plain, '.git'));
    const plainTx = path.join(plain, 'tx.jsonl');
    fs.writeFileSync(plainTx, twelveTurns, 'utf8');
    assert.equal(runHook('PreInvocation', plain, plainTx, 'conv-counsel-plain'), '');
    fs.mkdirSync(path.join(repo, '.hufu'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.hufu', 'STATE.md'), '<!-- hufu:v=1 -->\n# Hufu\n', 'utf8');
    const outDefault = messageOf(runHook('PreInvocation', repo, tx, 'conv-counsel-default'));
    assert.match(outDefault, /虎符参谋 · 心流陪伴/);
    ({ main, wt } = linkedWorktree());
    fs.mkdirSync(path.join(main, '.hufu'), { recursive: true });
    fs.writeFileSync(path.join(main, '.hufu', 'STATE.md'), '<!-- hufu:v=1 -->\n# Main\n', 'utf8');
    const wtTx = path.join(wt, 'tx.jsonl');
    fs.writeFileSync(wtTx, twelveTurns, 'utf8');
    assert.match(messageOf(runHook('PreInvocation', wt, wtTx, 'conv-counsel-wt')), /虎符参谋 · 心流陪伴/);
    fs.writeFileSync(userConfig, JSON.stringify({ hooks: { notify_mode: 'quiet' } }), 'utf8');
    assert.equal(runHook('PreInvocation', repo, tx, 'conv-counsel-quiet-default'), '');
    fs.writeFileSync(userConfig, JSON.stringify({ display: { counsel_active: false } }), 'utf8');
    assert.equal(runHook('PreInvocation', repo, tx, 'conv-counsel-off'), '');
    fs.writeFileSync(userConfig, JSON.stringify({ display: { counsel_active: true } }), 'utf8');
    const out = messageOf(runHook('PreInvocation', repo, tx, 'conv-counsel'));
    assert.match(out, /虎符参谋 · 心流陪伴/);
    assert.match(out, /默契提示/);
    assert.match(out, /延续已验证的顺畅节奏/);
    assert.match(out, /减少已确认的打断与重复/);
    assert.doesNotMatch(out, /顺着当前思路继续|减少重复解释|私有场景原文/);
    assert.equal(runHook('PreInvocation', repo, tx, 'conv-counsel'), '');
    fs.appendFileSync(tx, `${JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'turn 13' })}\n`, 'utf8');
    assert.equal(runHook('PreInvocation', repo, tx, 'conv-counsel'), '');
    fs.appendFileSync(tx, Array.from({ length: 11 }, (_, i) => `${JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: `turn ${i + 14}` })}\n`).join(''), 'utf8');
    assert.match(messageOf(runHook('PreInvocation', repo, tx, 'conv-counsel')), /虎符参谋 · 心流陪伴/);

    fs.writeFileSync(userConfig, JSON.stringify({ display: { counsel_active: true }, hooks: { notify_mode: 'quiet' } }), 'utf8');
    assert.equal(runHook('PreInvocation', repo, tx, 'conv-counsel-quiet'), '');

    fs.writeFileSync(userConfig, JSON.stringify({ display: { counsel_active: true } }), 'utf8');
    runHook('SessionStart', repo, tx, 'conv-counsel-reanchor');
    fs.appendFileSync(tx, `${JSON.stringify({ type: 'CHECKPOINT', source: 'SYSTEM' })}\n`, 'utf8');
    const reanchored = messageOf(runHook('PreInvocation', repo, tx, 'conv-counsel-reanchor'));
    assert.match(reanchored, /防偏移重锚|虎符参谋 · 心流陪伴/);
    assert.match(reanchored, /默契提示/);
    assert.doesNotMatch(reanchored, /顺着当前思路继续|减少重复解释|私有场景原文/);

    fs.writeFileSync(prefs, '{broken\n', 'utf8');
    const degraded = messageOf(runHook('PreInvocation', repo, tx, 'conv-counsel-degraded'));
    assert.match(degraded, /虎符参谋 · 心流陪伴/);
    assert.doesNotMatch(degraded, /默契观察|默契提示/);

    fs.writeFileSync(userConfig, JSON.stringify({ display: { counsel_active: true, terms: { counsel: '随行参谋' } } }), 'utf8');
    const custom = messageOf(runHook('PreInvocation', repo, tx, 'conv-counsel-custom'));
    assert.match(custom, /随行参谋 · 心流陪伴/);
    assert.doesNotMatch(custom, /虎符参谋 · 心流陪伴/);
  } finally {
    if (prevUser === undefined) delete process.env.HUFU_USER_CONFIG; else process.env.HUFU_USER_CONFIG = prevUser;
    for (const conv of ['conv-counsel-default', 'conv-counsel-quiet-default', 'conv-counsel-off', 'conv-counsel', 'conv-counsel-quiet', 'conv-counsel-reanchor', 'conv-counsel-degraded', 'conv-counsel-custom']) cleanupCursor(repo, conv);
    cleanupCursor(plain, 'conv-counsel-plain');
    if (wt) cleanupCursor(wt, 'conv-counsel-wt');
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(plain, { recursive: true, force: true });
    if (main) fs.rmSync(main, { recursive: true, force: true });
    if (wt) fs.rmSync(wt, { recursive: true, force: true });
  }
});

test('SessionStart appends one local update notice per session and never rewrites the cache', () => {
  const dir = tempDir();
  const user = path.join(dir, 'user.json');
  const cache = path.join(dir, 'update-check.json');
  const prevUser = process.env.HUFU_USER_CONFIG, prevCache = process.env.HUFU_UPDATE_CACHE_PATH;
  const text = (out: string): string => (out ? messageOf(out) : '');
  process.env.HUFU_USER_CONFIG = user;
  process.env.HUFU_UPDATE_CACHE_PATH = cache;
  fs.mkdirSync(path.join(dir, '.hufu'), { recursive: true });
  fs.writeFileSync(user, JSON.stringify({ hooks: { notify_mode: 'milestone' } }), 'utf8');
  fs.writeFileSync(cache, JSON.stringify({ schema_version: 1, checked_at: Date.now(), latest_version: '9.9.9', published_at: null, next_retry_at: null }), 'utf8');
  const before = fs.readFileSync(cache, 'utf8');
  try {
    const first = text(runHook('SessionStart', dir, undefined, 'conv-update'));
    assert.match(first, /9\.9\.9/);
    assert.match(first, /releases\/tag\/9\.9\.9/);
    assert.equal(JSON.parse(fs.readFileSync(hookCursorPath(dir, 'conv-update'), 'utf8')).update_notified_version, '9.9.9');
    // 每会话每版本仅提醒一次；新会话仍会提醒。
    assert.doesNotMatch(text(runHook('SessionStart', dir, undefined, 'conv-update')), /9\.9\.9/);
    assert.match(text(runHook('SessionStart', dir, undefined, 'conv-update-2')), /9\.9\.9/);
    // 0ms 纯读：缓存一个字节都不能被改写，绝不与 mcp-server 的 RMW 竞态。
    assert.equal(fs.readFileSync(cache, 'utf8'), before);
  } finally {
    if (prevUser === undefined) delete process.env.HUFU_USER_CONFIG; else process.env.HUFU_USER_CONFIG = prevUser;
    if (prevCache === undefined) delete process.env.HUFU_UPDATE_CACHE_PATH; else process.env.HUFU_UPDATE_CACHE_PATH = prevCache;
    for (const conv of ['conv-update', 'conv-update-2']) cleanupCursor(dir, conv);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the update notice yields to a caught-up disk plugin and to every opt-out', () => {
  // 纯本地模板：磁盘已追平远端时静默让位给 mcp-drift 的重载提醒。
  assert.equal(updateNoticeLine('0.2.15', '0.2.15'), '');
  assert.equal(updateNoticeLine('9.9.9', '9.9.9'), '');
  assert.equal(updateNoticeLine('9.9.9', '9.9.10'), '');
  assert.equal(updateNoticeLine('9.9.9', null), '');
  assert.equal(updateNoticeLine(null, '0.2.15'), '');
  assert.equal(updateNoticeLine('9.9.9', 'nightly'), '');
  assert.equal(updateNoticeLine('9.9.9', '0.2.15', '9.9.9'), '');
  const line = updateNoticeLine('9.9.9', '0.2.15');
  assert.match(line, /9\.9\.9/);
  assert.match(line, /releases\/tag\/9\.9\.9$/);

  const dir = tempDir();
  const user = path.join(dir, 'user.json');
  const cache = path.join(dir, 'update-check.json');
  const prevUser = process.env.HUFU_USER_CONFIG, prevCache = process.env.HUFU_UPDATE_CACHE_PATH, prevNo = process.env.HUFU_NO_UPDATE_CHECK;
  process.env.HUFU_USER_CONFIG = user;
  process.env.HUFU_UPDATE_CACHE_PATH = cache;
  fs.mkdirSync(path.join(dir, '.hufu'), { recursive: true });
  fs.writeFileSync(cache, JSON.stringify({ schema_version: 1, checked_at: Date.now(), latest_version: '9.9.9', published_at: null, next_retry_at: null }), 'utf8');
  try {
    fs.writeFileSync(user, JSON.stringify({ updates: { check: false } }), 'utf8');
    assert.equal(runHook('SessionStart', dir, undefined, 'conv-off'), '');
    fs.writeFileSync(user, JSON.stringify({ hooks: { notify_mode: 'quiet' } }), 'utf8');
    assert.equal(runHook('SessionStart', dir, undefined, 'conv-quiet'), '');
    fs.writeFileSync(user, JSON.stringify({}), 'utf8');
    process.env.HUFU_NO_UPDATE_CHECK = '1';
    assert.equal(runHook('SessionStart', dir, undefined, 'conv-env'), '');
  } finally {
    if (prevUser === undefined) delete process.env.HUFU_USER_CONFIG; else process.env.HUFU_USER_CONFIG = prevUser;
    if (prevCache === undefined) delete process.env.HUFU_UPDATE_CACHE_PATH; else process.env.HUFU_UPDATE_CACHE_PATH = prevCache;
    if (prevNo === undefined) delete process.env.HUFU_NO_UPDATE_CHECK; else process.env.HUFU_NO_UPDATE_CHECK = prevNo;
    for (const conv of ['conv-off', 'conv-quiet', 'conv-env']) cleanupCursor(dir, conv);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
