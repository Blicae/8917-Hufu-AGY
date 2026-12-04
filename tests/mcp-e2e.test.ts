import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { HufuStore, resolveDbPath } from '../src/store.ts';
import { loadConfig, type TicketState } from '../src/types.ts';
import { pathHash, resolveWorkspace } from '../src/workspace.ts';

function pkgVersion(): string {
  return (JSON.parse(fs.readFileSync(path.join(process.cwd(), 'package.json'), 'utf8')) as { version: string }).version;
}

/** macOS 的 os.tmpdir() 是 /var/... 软链，而 git / 引擎回报 /private/var/...：期望路径一律取 realpath，断言才两边一致。 */
function tmpDir(prefix: string): string {
  return fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function git(cwd: string, args: string[]): string {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', shell: false, windowsHide: true });
  assert.equal(r.status, 0, `${args.join(' ')}\n${r.stderr}`);
  return r.stdout.trim();
}

class McpClient {
  private seq = 0;
  private buf = Buffer.alloc(0);
  private waiters = new Map<number, (msg: any) => void>();
  private proc: ReturnType<typeof spawn>;

  constructor(script: string, env: NodeJS.ProcessEnv, opts: { cwd?: string; onRequest?: (msg: any) => unknown } = {}) {
    const isolatedUserCfg = path.join(os.tmpdir(), 'hufu-test-nonexistent-user-config.json');
    const childEnv = { ...(env.HUFU_USER_CONFIG ? {} : { HUFU_USER_CONFIG: isolatedUserCfg }), ...env };
    this.proc = spawn(process.execPath, [script], { cwd: opts.cwd, env: childEnv, stdio: ['pipe', 'pipe', 'pipe'], shell: false, windowsHide: true });
    this.proc.stdout!.on('data', (chunk: Buffer) => {
      this.buf = Buffer.concat([this.buf, chunk]);
      for (;;) {
        const nl = this.buf.indexOf('\n');
        if (nl === -1) break;
        const line = this.buf.subarray(0, nl).toString('utf8').trim();
        this.buf = this.buf.subarray(nl + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        if (typeof msg.method === 'string' && msg.id !== undefined && opts.onRequest) {
          void Promise.resolve(opts.onRequest(msg)).then((res) => {
            if (!this.proc.killed && this.proc.stdin?.writable) this.proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: res })}\n`);
          });
          continue;
        }
        const cb = this.waiters.get(msg.id);
        if (cb) { this.waiters.delete(msg.id); cb(msg); }
      }
    });
  }

  notify(method: string, params: unknown = {}): void {
    this.proc.stdin!.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
  }

  rawWrite(line: string): Promise<any> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('RPC timeout: raw')), 5000);
      this.waiters.set(null as unknown as number, (msg) => { clearTimeout(timer); resolve(msg); });
      this.proc.stdin!.write(`${line}\n`);
    });
  }

  request(method: string, params: unknown = {}): Promise<any> {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`RPC timeout: ${method}`)), 5000);
      this.waiters.set(id, (msg) => { clearTimeout(timer); resolve(msg); });
      this.proc.stdin!.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  }

  close(): Promise<void> {
    this.proc.stdin!.end();
    return new Promise((resolve) => this.proc.on('close', () => resolve()));
  }
}

test('mcp-server enforces tool visibility, serves ui:// panel, and completes full merge+gc lifecycle', async () => {
  const root = tmpDir('hufu-e2e-');
  const repo = path.join(root, 'repo'), wt = path.join(root, 'wt-e2e'), dataDir = path.join(root, 'data');
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  git(repo, ['init', '-b', 'main']);
  git(repo, ['config', 'user.email', 'e2e@example.com']);
  git(repo, ['config', 'user.name', 'e2e']);
  git(repo, ['remote', 'add', 'origin', 'http://127.0.0.1:1/o/r.git']);
  fs.writeFileSync(path.join(repo, 'README.md'), 'base\n');
  git(repo, ['add', 'README.md']);
  git(repo, ['commit', '-m', 'init']);
  const baseSha = git(repo, ['rev-parse', 'HEAD']);
  git(repo, ['worktree', 'add', '-b', 'feat/e2e', wt]);
  fs.writeFileSync(path.join(wt, 'feature.txt'), 'done\n');
  git(wt, ['add', 'feature.txt']);
  git(wt, ['commit', '-m', 'feat']);
  const headSha = git(wt, ['rev-parse', 'HEAD']);
  const mergeBase = git(wt, ['merge-base', headSha, baseSha]);

  const glabLog = path.join(root, 'glab-calls.log');
  const glabState = path.join(root, 'mr-state.txt');
  fs.writeFileSync(glabState, 'opened');
  const mockGlab = path.join(root, 'mock-glab.mjs');
  fs.writeFileSync(mockGlab, `
import fs from 'node:fs';
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(glabLog)}, args.join(' ') + '\\n');
const st = fs.readFileSync(${JSON.stringify(glabState)}, 'utf8').trim();
if (args[0] === 'mr' && args[1] === 'view') {
  process.stdout.write(JSON.stringify({
    iid: 42, state: st, web_url: 'http://127.0.0.1:1/o/r/-/merge_requests/42',
    references: { full: 'o/r!42' }, target_branch: 'main',
    sha: ${JSON.stringify(headSha)}, diff_refs: { head_sha: ${JSON.stringify(headSha)} },
    squash_commit_sha: null, merge_commit_sha: st === 'merged' ? ${JSON.stringify(headSha)} : null,
    head_pipeline: { status: 'success', sha: ${JSON.stringify(headSha)} }, target_branch_sha: ${JSON.stringify(baseSha)}
  }));
} else if (args[0] === 'mr' && args[1] === 'merge') {
  fs.writeFileSync(${JSON.stringify(glabState)}, 'merged');
  process.stdout.write('{"merged":true}');
}
`);

  const userCfgPath = path.join(root, 'user-config.json');
  fs.writeFileSync(userCfgPath, JSON.stringify({
    version: 1,
    tracker: { cli: mockGlab },
    runner: { command: process.execPath, args: [], admission: { enabled: false } },
    workflow: { auto_merge: false },
    gc: { auto_delete: false },
  }));
  fs.mkdirSync(path.join(repo, '.hufu'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.hufu', 'config.json'), JSON.stringify({
    schema_version: 1,
    tracker: { kind: 'gitlab', project: 'o/r', target_branch: 'main' },
    runner: { target_host: 'local', coding_executors: ['qwen-coder'], review_executors: ['openai-rev', 'grok-rev'] },
    budgets: { max_start_fails: 3, max_review_fails: 2, max_hops: 8 },
    hooks: { state_md_max_bytes: 2048, transcript_warn_bytes: 2097152 },
    gc: { allowed_ignored_dirs: ['.venv', 'node_modules', '.direnv', '__pycache__', 'dist'] },
  }));

  const dbPath = path.join(dataDir, 'hufu.sqlite');
  const seed = new HufuStore(dbPath);
  seed.putTicket({
    id: 'T-MERGE', title: 'ready ticket', state: 'ready_to_merge', revision: 2, host: 'local', worktree: wt,
    branch: 'feat/e2e', target_branch: 'main', base_sha: baseSha, head_sha: headSha, reviewed_sha: headSha,
    author_family: 'minimax', mr_iid: 42, mr_url: 'http://127.0.0.1:1/o/r/-/merge_requests/42',
    start_fails: 0, review_fails: 0, hops: 1, pending_input_json: '[]', updated_at: seed.now(),
  });
  seed.insertDispatch({ dispatch_id: 'D-REV-E2E-1', ticket_id: 'T-MERGE', revision: 2, role: 'review', executor: 'openai-rev', family: 'openai', host: 'local', state: 'pass', remote_handle: `${headSha}#1`, exit_code: 0, error_code: null, retry_after_at: null, receipt_path: path.join(root, 'r1.json'), created_at: seed.now(), finished_at: seed.now(), head_sha: headSha });
  seed.insertDispatch({ dispatch_id: 'D-REV-E2E-2', ticket_id: 'T-MERGE', revision: 2, role: 'review', executor: 'grok-rev', family: 'grok', host: 'local', state: 'pass', remote_handle: `${headSha}#1`, exit_code: 0, error_code: null, retry_after_at: null, receipt_path: path.join(root, 'r2.json'), created_at: seed.now(), finished_at: seed.now(), head_sha: headSha });
  seed.tx(() => seed.audit('T-MERGE', 'review_bound', 'enter', null, { head_sha: headSha, merge_base: mergeBase, round_handle: `${headSha}#1`, review_mode: 'dual', executors: ['openai-rev', 'grok-rev'], project: 'o/r', tracker_kind: 'gitlab', mr_iid: 42, mr_host: '127.0.0.1', target_branch: 'main' }));
  seed.putCard({ id: 'card-e2e', ticket_id: 'T-MERGE', expected_revision: 2, kind: 'ask', title: '确认说明', body: 'ok?', options_json: '["yes","no"]', decision: null, decided_at: null });
  seed.db.close();

  const serverScript = path.join(process.cwd(), 'dist', 'mcp-server.mjs');
  const client = new McpClient(serverScript, {
    ...process.env,
    HUFU_CWD: repo,
    HUFU_DB_PATH: dbPath,
    HUFU_USER_CONFIG: userCfgPath,
    HUFU_APP_HTML: path.join(process.cwd(), 'dist', 'app.html'),
  });

  try {
    const init = await client.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'e2e', version: '1.0' } });
    assert.equal(init.result.serverInfo.name, 'hufu-agy');
    assert.equal(init.result.serverInfo.version, pkgVersion());
    assert.equal(init.result.protocolVersion, '2025-06-18');

    const listed = await client.request('tools/list');
    const tools = listed.result.tools as Array<{ name: string; _meta?: any }>;
    const modelVisible = tools.filter((t) => !t._meta?.ui?.visibility?.includes('app')).map((t) => t.name);
    const appOnly = tools.filter((t) => t._meta?.ui?.visibility?.includes('app')).map((t) => t.name);
    assert.deepEqual(modelVisible.sort(), ['hufu_answer_card', 'hufu_append_input', 'hufu_bind_mr', 'hufu_board_summary', 'hufu_close_ticket', 'hufu_gc_prune', 'hufu_reconcile', 'hufu_set_campaign', 'hufu_stop_all', 'hufu_stop_ticket', 'hufu_submit_ticket', 'hufu_submit_wave', 'hufu_why']);
    assert.deepEqual(appOnly.sort(), ['hufu_ui_doc_preview', 'hufu_ui_poll', 'hufu_ui_ticket_detail']);
    const boardTool = tools.find((t) => t.name === 'hufu_board_summary')!;
    assert.equal(boardTool._meta?.ui?.resourceUri, 'ui://hufu/panel');
    const entrypoints = boardTool._meta?.['com.google.antigravity/ui']?.entrypoints as Array<{ type: string; title: string }>;
    assert.deepEqual(entrypoints.map((e) => e.type), ['aux_pane', 'global']);
    assert.equal(entrypoints[0]?.title, '虎符');
    assert.equal(entrypoints[1]?.title, '虎符 · 看板');

    const resList = await client.request('resources/list');
    assert.equal(resList.result.resources[0].uri, 'ui://hufu/panel');
    const resRead = await client.request('resources/read', { uri: 'ui://hufu/panel' });
    assert.equal(resRead.result.contents[0].mimeType, 'text/html;profile=mcp-app');
    const html = resRead.result.contents[0].text as string;
    assert.match(html, /<!doctype html>/i);
    assert.match(html, /<style>/i);
    assert.equal(/(?:src|href)=["']https?:/i.test(html), false);
    assert.match(html, /总览/);
    assert.match(html, /战报/);
    assert.match(html, /评分/);
    assert.match(html, /策略/);
    assert.match(html, /主会话防偏移护航/);
    assert.match(html, /hufu_ui_poll/);
    assert.equal(/backdrop-filter/i.test(html), false);
    assert.equal(/radial-gradient/i.test(html), false);
    assert.equal(/\bdrawer-bg\b/i.test(html), false);
    assert.equal(/<input\b/i.test(html), false);
    assert.equal(/<select\b/i.test(html), false);
    assert.equal(/<textarea\b/i.test(html), false);
    for (const banned of ['hufu_ui_approve_merge', 'hufu_ui_gc_worktree', 'hufu_ui_decide_card', 'hufu_ui_set_config']) {
      assert.equal(html.includes(banned), false, banned);
    }
    const panelSrc = fs.readFileSync(path.join(process.cwd(), 'src', 'ui', 'panel.ts'), 'utf8');
    assert.equal(panelSrc.includes('sendMessage'), false, 'panel.ts must not reference sendMessage');
    const tokMatch = html.match(/__HUFU_UI_TOKEN__="([0-9a-f]+)"/);
    assert.ok(tokMatch?.[1], 'expected injected UI token');
    const uiToken = tokMatch[1];

    const badJson = await client.rawWrite('{broken json');
    assert.equal(badJson.error.code, -32700);

    for (const uiTool of ['hufu_ui_poll', 'hufu_ui_ticket_detail', 'hufu_ui_doc_preview']) {
      const noTok = await client.request('tools/call', { name: uiTool, arguments: { ticket_id: 'T-MERGE' } });
      assert.equal(noTok.result.isError, true, `${uiTool} must reject missing token`);
      const modelCaller = await client.request('tools/call', { name: uiTool, arguments: { ticket_id: 'T-MERGE', _ui_token: uiToken }, _meta: { caller: 'model' } });
      assert.equal(modelCaller.result.isError, true, `${uiTool} must reject caller=model`);
    }
    for (const removed of ['hufu_ui_decide_card', 'hufu_ui_approve_merge', 'hufu_ui_gc_worktree', 'hufu_ui_set_config']) {
      const callRemoved = await client.request('tools/call', { name: removed, arguments: { _ui_token: uiToken } });
      assert.ok(callRemoved.error || callRemoved.result?.isError, `${removed} must not exist`);
    }

    const sub = await client.request('tools/call', { name: 'hufu_submit_ticket', arguments: { id: 'T-FLOW', title: 'flow', worktree: path.join(root, 'wt-flow'), branch: 'feat/flow', base_sha: baseSha } });
    assert.equal(sub.result.isError ?? false, false);
    const app = await client.request('tools/call', { name: 'hufu_append_input', arguments: { ticket_id: 'T-FLOW', text: 'add test' } });
    assert.equal(app.result.structuredContent.ticket.revision, 2);
    const stp = await client.request('tools/call', { name: 'hufu_stop_ticket', arguments: { ticket_id: 'T-FLOW' } });
    assert.equal(stp.result.structuredContent.ticket.state, 'stopped');
    const why = await client.request('tools/call', { name: 'hufu_why', arguments: { ticket_id: 'T-FLOW' } });
    assert.ok(why.result.structuredContent.events.length >= 3);

    const tPoll0 = performance.now();
    const polled = await client.request('tools/call', { name: 'hufu_ui_poll', arguments: { _ui_token: uiToken } });
    assert.ok(performance.now() - tPoll0 < 200);
    assert.equal(polled.result.structuredContent.cards.length, 1);
    assert.equal(polled.result.structuredContent.ready[0].id, 'T-MERGE');
    assert.ok(typeof polled.result.structuredContent.repo === 'string' && polled.result.structuredContent.repo.length > 0);
    assert.ok(Array.isArray(polled.result.structuredContent.done));
    assert.equal(typeof polled.result.structuredContent.state_version, 'number');
    assert.equal(polled.result.structuredContent.tracker_kind, 'gitlab');
    const caps = polled.result.structuredContent.capabilities as Array<{ id: string; enabled: boolean }>;
    assert.deepEqual(caps.map((c) => c.id), ['tracker', 'runner']);
    assert.equal(caps.find((c) => c.id === 'tracker')?.enabled, true);
    assert.equal(caps.find((c) => c.id === 'runner')?.enabled, true);
    const bulletin = polled.result.structuredContent.bulletin as Array<{ text: string; level: string; ts: string; ticket_id: string; host: string; executor: string }>;
    assert.ok(bulletin.length > 0 && bulletin.length <= 80);
    for (const b of bulletin) {
      assert.ok([...b.text].length <= 120 && !/[\r\n]/.test(b.text));
      assert.ok(['info', 'warn', 'ok', 'err'].includes(b.level));
      assert.equal(typeof b.ts, 'string');
      assert.equal(typeof b.host, 'string');
    }
    for (const key of ['host', 'executor', 'role', 'started_at', 'elapsed_s', 'wave', 'depends_on', 'blocked_by', 'mr_iid', 'mr_url', 'tracker_kind', 'progress_pct']) {
      assert.ok(Object.hasOwn(polled.result.structuredContent.ready[0], key), `ready.${key}`);
      assert.ok(polled.result.structuredContent.done.length === 0 || Object.hasOwn(polled.result.structuredContent.done[0], key), `done.${key}`);
    }
    assert.equal(polled.result.structuredContent.ready[0].progress_pct, 92);
    assert.deepEqual(polled.result.structuredContent.ready[0].depends_on, []);
    assert.deepEqual(polled.result.structuredContent.ready[0].blocked_by, []);

    const d1 = await client.request('tools/call', { name: 'hufu_answer_card', arguments: { card_id: 'card-e2e', decision: 'yes' } });
    const d2 = await client.request('tools/call', { name: 'hufu_answer_card', arguments: { card_id: 'card-e2e', decision: 'no' } });
    assert.equal(d1.result.structuredContent.decided, true);
    assert.equal(d2.result.isError, true);

    const futureAuto = new Date(Date.now() + 3000);
    fs.writeFileSync(userCfgPath, JSON.stringify({
      version: 1,
      tracker: { cli: mockGlab },
      runner: { command: process.execPath, args: [], admission: { enabled: false } },
      workflow: { auto_merge: true },
      gc: { auto_delete: true },
    }));
    fs.utimesSync(userCfgPath, futureAuto, futureAuto);

    let mergedAndGcd = false;
    for (let i = 0; i < 100; i++) {
      const p = await client.request('tools/call', { name: 'hufu_ui_poll', arguments: { _ui_token: uiToken } });
      const doneHas = (p.result.structuredContent.done as any[]).some((d) => d.id === 'T-MERGE' && d.state === 'merged');
      if (doneHas && !fs.existsSync(wt)) { mergedAndGcd = true; break; }
      await new Promise((r) => setTimeout(r, 150));
    }
    if (!mergedAndGcd) {
      const why = await client.request('tools/call', { name: 'hufu_why', arguments: { ticket_id: 'T-MERGE' } });
      const ev = ((why.result.structuredContent.events ?? []) as Array<{ event_type: string; summary: string }>).map((e) => `${e.event_type}:${e.summary}`).join(' | ');
      const curPoll = (await client.request('tools/call', { name: 'hufu_ui_poll', arguments: { _ui_token: uiToken } })).result.structuredContent;
      assert.fail(`T-MERGE not settled: auto_merge=${curPoll.auto_merge} auto_del=${curPoll.gc_auto_delete} state=${curPoll.tracks?.find((t: any) => t.active_id === 'T-MERGE')?.state} wt=${fs.existsSync(wt)} events=${ev}`);
    }
    const glabCalls = fs.readFileSync(glabLog, 'utf8');
    assert.match(glabCalls, new RegExp(`mr merge 42 -R (?:127\\.0\\.0\\.1:1/)?o/r --sha ${headSha} -y`));
    assert.equal(fs.existsSync(wt), false);

    let stateMd = '';
    for (let i = 0; i < 20; i++) {
      stateMd = fs.readFileSync(path.join(repo, '.hufu', 'STATE.md'), 'utf8');
      if (/待拍板: 0 \| 待合入: 0/.test(stateMd)) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(Buffer.byteLength(stateMd, 'utf8') <= 2048);
    assert.ok(stateMd.trimEnd().split(/\r?\n/).length <= 60);
    assert.match(stateMd, /<!-- hufu:v=\d+ -->/);
    assert.match(stateMd, /## Latest Bulletin/);
    assert.match(stateMd, /Hufu Live State/);
    assert.match(stateMd, /待拍板: 0 \| 待合入: 0/);

    const dbCu = new HufuStore(dbPath);
    dbCu.putTicket({ id: 'T-CU', title: 'cancel uncertain', state: 'cancel_uncertain', revision: 1, host: 'local', worktree: path.join(root, 'wt-cu'), branch: 'feat/cu', target_branch: 'main', base_sha: baseSha, head_sha: null, reviewed_sha: null, author_family: 'grok', mr_iid: null, mr_url: null, start_fails: 0, review_fails: 0, hops: 0, pending_input_json: '[]', updated_at: dbCu.now() });
    dbCu.putCard({ id: 'card:cu-1', ticket_id: 'T-CU', expected_revision: 1, kind: 'cancel_uncertain', title: 'cancel uncertain', body: 'D-CU', options_json: JSON.stringify(['confirmed_dead']), decision: null, decided_at: null });
    dbCu.putTicket({ id: 'T-CU2', title: 'cancel uncertain ui', state: 'cancel_uncertain', revision: 1, host: 'local', worktree: path.join(root, 'wt-cu2'), branch: 'feat/cu2', target_branch: 'main', base_sha: baseSha, head_sha: null, reviewed_sha: null, author_family: 'grok', mr_iid: null, mr_url: null, start_fails: 0, review_fails: 0, hops: 0, pending_input_json: '[]', updated_at: dbCu.now() });
    dbCu.putCard({ id: 'card:cu-2', ticket_id: 'T-CU2', expected_revision: 1, kind: 'cancel_uncertain', title: 'cancel uncertain 2', body: 'D-CU2', options_json: JSON.stringify(['confirmed_dead']), decision: null, decided_at: null });
    dbCu.db.close();
    const cuLlmBad = await client.request('tools/call', { name: 'hufu_answer_card', arguments: { card_id: 'card:cu-1', decision: 'arbitrary' } });
    assert.equal(cuLlmBad.result.isError, true);
    assert.match(cuLlmBad.result.content[0].text, /confirmed_dead/);
    const cuLlm = await client.request('tools/call', { name: 'hufu_answer_card', arguments: { card_id: 'card:cu-1', decision: 'confirmed_dead' } });
    assert.equal(cuLlm.result.isError ?? false, false);
    assert.equal(cuLlm.result.structuredContent.decided, true);
    const cuBad = await client.request('tools/call', { name: 'hufu_answer_card', arguments: { card_id: 'card:cu-2', decision: 'arbitrary' } });
    assert.equal(cuBad.result.isError, true);
    const cuOk = await client.request('tools/call', { name: 'hufu_answer_card', arguments: { card_id: 'card:cu-2', decision: 'confirmed_dead_stop' } });
    assert.equal(cuOk.result.structuredContent.decided, true);

    const badReceipt = path.join(root, 'bad-receipt.json');
    fs.writeFileSync(badReceipt, JSON.stringify({ schema_version: 1, dispatch_id: 'D-OTHER', remote: 'dead', kind: 'done', exit_code: 0 }));
    const dbBad = new HufuStore(dbPath);
    dbBad.putTicket({ id: 'T-BADREC', title: 'ignore wrong receipt', state: 'launching', revision: 1, host: 'local', worktree: path.join(root, 'wt-bad'), branch: 'feat/bad', target_branch: 'main', base_sha: baseSha, head_sha: null, reviewed_sha: null, author_family: 'grok', mr_iid: null, mr_url: null, start_fails: 0, review_fails: 0, hops: 0, pending_input_json: '[]', updated_at: dbBad.now() });
    dbBad.insertDispatch({ dispatch_id: 'D-BADREC-1', ticket_id: 'T-BADREC', revision: 1, role: 'impl', executor: 'grok-rev', family: 'grok', host: 'local', state: 'inflight', remote_handle: null, exit_code: null, error_code: null, retry_after_at: null, receipt_path: badReceipt, created_at: dbBad.now(), finished_at: null });
    dbBad.db.close();
    await client.request('tools/call', { name: 'hufu_ui_poll', arguments: { _ui_token: uiToken } });
    await new Promise((r) => setTimeout(r, 150));
    const whyBad = await client.request('tools/call', { name: 'hufu_why', arguments: { ticket_id: 'T-BADREC' } });
    assert.equal(whyBad.result.structuredContent.events.some((e: any) => e.event_type === 'impl_done'), false);

    const harvestWt = path.join(root, 'wt-harvest');
    git(repo, ['worktree', 'add', '-b', 'feat/harvest', harvestWt]);
    fs.writeFileSync(path.join(harvestWt, 'work.txt'), 'ok\n');
    git(harvestWt, ['add', 'work.txt']);
    git(harvestWt, ['commit', '-m', 'work']);
    const harvestReceipt = path.join(root, 'harvest-receipt.json');
    fs.writeFileSync(harvestReceipt, JSON.stringify({ schema_version: 1, dispatch_id: 'D-HARVEST-1', remote: 'dead', kind: 'done', exit_code: 0, summary: 'coded' }));
    const dbH = new HufuStore(dbPath);
    dbH.putTicket({ id: 'T-HARVEST', title: 'harvest me', state: 'launching', revision: 1, host: 'local', worktree: harvestWt, branch: 'feat/harvest', target_branch: 'main', base_sha: baseSha, head_sha: null, reviewed_sha: null, author_family: 'grok', mr_iid: null, mr_url: null, start_fails: 0, review_fails: 0, hops: 0, pending_input_json: '[]', updated_at: dbH.now() });
    dbH.insertDispatch({ dispatch_id: 'D-HARVEST-1', ticket_id: 'T-HARVEST', revision: 1, role: 'impl', executor: 'grok-rev', family: 'grok', host: 'local', state: 'inflight', remote_handle: null, exit_code: null, error_code: null, retry_after_at: null, receipt_path: harvestReceipt, created_at: dbH.now(), finished_at: null });
    dbH.db.close();
    await client.request('tools/call', { name: 'hufu_ui_poll', arguments: { _ui_token: uiToken } });
    let eventsH: Array<{ event_type: string }> = [];
    for (let i = 0; i < 20; i++) {
      await new Promise((r) => setTimeout(r, 100));
      eventsH = (await client.request('tools/call', { name: 'hufu_why', arguments: { ticket_id: 'T-HARVEST' } })).result.structuredContent.events;
      if (eventsH.some((e) => e.event_type === 'review_bound')) break;
    }
    assert.ok(eventsH.some((e) => e.event_type === 'impl_done'));
    assert.ok(eventsH.some((e) => e.event_type === 'review_bound'));
    git(repo, ['worktree', 'remove', '--force', harvestWt]);

    const lspProc = spawn(process.execPath, [serverScript], {
      env: { ...process.env, HUFU_CWD: repo, HUFU_DB_PATH: dbPath, HUFU_USER_CONFIG: userCfgPath, HUFU_APP_HTML: path.join(process.cwd(), 'dist', 'app.html') },
      stdio: ['pipe', 'pipe', 'pipe'], shell: false, windowsHide: true,
    });
    const lspOut = await new Promise<string>((resolve, reject) => {
      let acc = '';
      const timer = setTimeout(() => reject(new Error('LSP framing timeout')), 5000);
      lspProc.stdout!.on('data', (c: Buffer) => {
        acc += c.toString('utf8');
        if (acc.includes('"jsonrpc"')) { clearTimeout(timer); resolve(acc); }
      });
      const body = JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'ping' });
      const frame = `Content-Length: ${Buffer.byteLength(body, 'utf8')}\r\n\r\n${body}`;
      lspProc.stdin!.write(frame.slice(0, 18));
      setTimeout(() => lspProc.stdin!.write(frame.slice(18)), 25);
    });
    assert.match(lspOut, /Content-Length:/);
    assert.match(lspOut, /"id":99/);
    lspProc.stdin!.end();
    await new Promise((r) => lspProc.on('close', r));
  } finally {
    await client.close();
    await new Promise((r) => setTimeout(r, 150));
    try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch {}
  }
});

test('zero-seed full ticket lifecycle: submit(kick) -> code -> review fail -> rework -> dual pass -> approveMerge -> gc', async () => {
  const root = tmpDir('hufu-zero-');
  const bare = path.join(root, 'origin.git'), repo = path.join(root, 'repo'), wt = path.join(root, 'wt-zero');
  fs.mkdirSync(bare, { recursive: true });
  fs.mkdirSync(repo, { recursive: true });
  git(bare, ['init', '--bare']);
  git(repo, ['init', '-b', 'main']);
  git(repo, ['config', 'user.email', 'zero@example.com']);
  git(repo, ['config', 'user.name', 'zero']);
  fs.writeFileSync(path.join(repo, 'README.md'), 'zero\n');
  git(repo, ['add', 'README.md']);
  git(repo, ['commit', '-m', 'init']);
  const baseSha = git(repo, ['rev-parse', 'HEAD']);
  git(repo, ['remote', 'add', 'bare', bare]);
  git(repo, ['push', '-u', 'bare', 'main']);
  git(repo, ['remote', 'add', 'origin', 'http://127.0.0.1:1/o/r.git']);
  git(repo, ['worktree', 'add', '-b', 'feat/zero-e2e', wt, 'main']);
  git(wt, ['config', 'user.email', 'zero@example.com']);
  git(wt, ['config', 'user.name', 'zero']);

  const mrState = path.join(root, 'mr-state.txt'), mrSha = path.join(root, 'mr-sha.txt'), implCnt = path.join(root, 'impl-cnt.txt'), revSha1 = path.join(root, 'sha1.txt'), runnerLog = path.join(root, 'runner.log');
  fs.writeFileSync(mrState, 'opened');
  fs.writeFileSync(mrSha, baseSha);
  fs.writeFileSync(implCnt, '0');

  const mockGlab = path.join(root, 'mock-glab.mjs'), mockRunner = path.join(root, 'mock-runner.mjs');
  fs.writeFileSync(mockGlab, `
import fs from 'node:fs';
const args = process.argv.slice(2);
const st = fs.readFileSync(${JSON.stringify(mrState)}, 'utf8').trim();
const sha = fs.readFileSync(${JSON.stringify(mrSha)}, 'utf8').trim();
if (args[0] === 'mr' && args[1] === 'view') {
  process.stdout.write(JSON.stringify({
    iid: 77, state: st, web_url: 'http://127.0.0.1:1/o/r/-/merge_requests/77',
    references: { full: 'o/r!77' }, target_branch: 'main',
    sha, diff_refs: { head_sha: sha },
    squash_commit_sha: null, merge_commit_sha: st === 'merged' ? sha : null,
    head_pipeline: { status: 'success', sha }, target_branch_sha: ${JSON.stringify(baseSha)}
  }));
} else if (args[0] === 'mr' && args[1] === 'merge') {
  if (!args.includes(sha)) process.exit(2);
  fs.writeFileSync(${JSON.stringify(mrState)}, 'merged');
  process.stdout.write('{"merged":true}');
}
`);
  fs.writeFileSync(mockRunner, `
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
const args = process.argv.slice(2), op = args[0], reqPath = args[args.indexOf('--request') + 1];
const req = JSON.parse(fs.readFileSync(reqPath, 'utf8'));
fs.appendFileSync(${JSON.stringify(runnerLog)}, op + ' ' + req.dispatch_id + ' ' + (req.role || '') + ' ' + (req.executor || '') + '\\n');
if (op === 'cancel') {
  process.stdout.write(JSON.stringify({ schema_version: 1, dispatch_id: req.dispatch_id, remote: 'dead' }));
  process.exit(0);
}
if (op === 'status') {
  process.stdout.write(JSON.stringify({ schema_version: 1, dispatch_id: req.dispatch_id, remote: 'alive', kind: 'started' }));
  process.exit(0);
}
const runsPrefix = path.join(${JSON.stringify(fs.realpathSync(repo))}, '.git', 'hufu', 'runs').toLowerCase();
if (!req.prompt_path.toLowerCase().startsWith(runsPrefix) || !req.receipt_path.toLowerCase().startsWith(runsPrefix)) process.exit(3);
const ptxt = fs.readFileSync(req.prompt_path, 'utf8');
if (req.role === 'impl') {
  const n = Number(fs.readFileSync(${JSON.stringify(implCnt)}, 'utf8').trim()) + 1;
  fs.writeFileSync(${JSON.stringify(implCnt)}, String(n));
  if (n === 2 && !ptxt.includes('review_fail:openai-rev:fix edge case')) process.exit(4);
  fs.writeFileSync(path.join(req.worktree, 'feature.ts'), 'export const v = ' + n + ';\\n');
  execFileSync('git', ['-C', req.worktree, 'add', 'feature.ts']);
  execFileSync('git', ['-C', req.worktree, 'commit', '-m', 'round ' + n]);
  execFileSync('git', ['-C', req.worktree, 'push', 'bare', 'feat/zero-e2e:refs/merge-requests/77/head']);
  const head = execFileSync('git', ['-C', req.worktree, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  if (n === 1) fs.writeFileSync(${JSON.stringify(revSha1)}, head);
  fs.writeFileSync(${JSON.stringify(mrSha)}, head);
  fs.writeFileSync(req.receipt_path, JSON.stringify({ schema_version: 1, dispatch_id: req.dispatch_id, remote: 'dead', kind: 'done', exit_code: 0, summary: 'coded ' + n }));
} else if (req.role === 'review') {
  const firstSha = fs.existsSync(${JSON.stringify(revSha1)}) ? fs.readFileSync(${JSON.stringify(revSha1)}, 'utf8').trim() : '';
  const fam = req.executor.startsWith('openai') ? 'openai-rev' : 'grok';
  if (req.head_sha === firstSha) {
    if (fam === 'grok') {
      fs.writeFileSync(req.receipt_path, JSON.stringify({ schema_version: 1, dispatch_id: req.dispatch_id, remote: 'alive', kind: 'started' }));
    } else {
      fs.writeFileSync(req.receipt_path, JSON.stringify({ schema_version: 1, dispatch_id: req.dispatch_id, remote: 'dead', kind: 'done', exit_code: 0, summary: 'fix edge case', review: { family: 'openai-rev', head_sha: req.head_sha, verdict: 'fail', summary_path: req.prompt_path } }));
    }
  } else {
    fs.writeFileSync(req.receipt_path, JSON.stringify({ schema_version: 1, dispatch_id: req.dispatch_id, remote: 'dead', kind: 'done', exit_code: 0, summary: 'VERDICT: PASS', review: { family: fam, head_sha: req.head_sha, verdict: 'pass', summary_path: req.prompt_path } }));
  }
}
`);

  const userCfgPath = path.join(root, 'user-config.json');
  fs.writeFileSync(userCfgPath, JSON.stringify({
    version: 1,
    tracker: { cli: mockGlab },
    runner: { command: process.execPath, args: [mockRunner], coding_executors: ['qwen-coder', 'deepseek-coder'], review_executors: ['grok-rev', 'openai-rev'], admission: { enabled: false } },
    workflow: { auto_merge: false },
    gc: { auto_delete: false },
  }));
  fs.mkdirSync(path.join(repo, '.hufu'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.hufu', 'config.json'), JSON.stringify({
    schema_version: 1,
    tracker: { kind: 'gitlab', project: 'o/r', target_branch: 'main' },
    runner: { target_host: 'local', coding_executors: ['qwen-coder', 'deepseek-coder'], review_executors: ['grok-rev', 'openai-rev'] },
    workflow: { review_mode: 'dual' },
    budgets: { max_start_fails: 3, max_review_fails: 2, max_hops: 8 },
    hooks: { state_md_max_bytes: 2048, transcript_warn_bytes: 2097152 },
    gc: { allowed_ignored_dirs: ['.venv', 'node_modules', '.direnv', '__pycache__', 'dist'] },
  }));

  const serverScript = path.join(process.cwd(), 'dist', 'mcp-server.mjs');
  const client = new McpClient(serverScript, {
    ...process.env,
    HUFU_CWD: repo,
    HUFU_USER_CONFIG: userCfgPath,
    HUFU_APP_HTML: path.join(process.cwd(), 'dist', 'app.html'),
  });

  try {
    await client.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'zero', version: '1.0' } });
    const html = (await client.request('resources/read', { uri: 'ui://hufu/panel' })).result.contents[0].text as string;
    const uiToken = html.match(/__HUFU_UI_TOKEN__="([0-9a-f]+)"/)![1]!;

    const sub = await client.request('tools/call', {
      name: 'hufu_submit_ticket',
      arguments: {
        id: 'T-ZERO', title: 'zero seed feature', prompt: 'Implement feature cleanly.',
        worktree: wt, branch: 'feat/zero-e2e', base_sha: baseSha,
        mr_iid: 77, mr_url: 'http://127.0.0.1:1/o/r/-/merge_requests/77', kick: true,
      },
    });
    assert.equal(sub.result.isError ?? false, false);
    assert.equal(sub.result.structuredContent.kicked.ok, true);
    assert.equal(fs.readdirSync(wt).some((f) => f === 'prompt.md' || f.endsWith('.json')), false);

    let readyItem: { id: string; revision: number; reviewed_sha: string } | undefined;
    for (let i = 0; i < 100; i++) {
      const p = await client.request('tools/call', { name: 'hufu_ui_poll', arguments: { _ui_token: uiToken } });
      readyItem = (p.result.structuredContent.ready as any[]).find((r) => r.id === 'T-ZERO');
      if (readyItem) break;
      await new Promise((r) => setTimeout(r, 150));
    }
    if (!readyItem) {
      const why = await client.request('tools/call', { name: 'hufu_why', arguments: { ticket_id: 'T-ZERO' } });
      const ev = ((why.result.structuredContent.events ?? []) as Array<{ event_type: string; summary: string }>).map((e) => `${e.event_type}:${e.summary}`).join(' | ');
      const curPoll = (await client.request('tools/call', { name: 'hufu_ui_poll', arguments: { _ui_token: uiToken } })).result.structuredContent;
      assert.fail(`T-ZERO not ready: cards=${JSON.stringify(curPoll.cards)} events=${ev}`);
    }
    const sha2 = fs.readFileSync(mrSha, 'utf8').trim();
    assert.equal(readyItem.reviewed_sha, sha2);

    const logText = fs.readFileSync(runnerLog, 'utf8');
    assert.match(logText, /cancel T-ZERO:review:grok-rev/);

    const futureAuto = new Date(Date.now() + 3000);
    fs.writeFileSync(userCfgPath, JSON.stringify({
      version: 1,
      tracker: { cli: mockGlab },
      runner: { command: process.execPath, args: [mockRunner], coding_executors: ['qwen-coder', 'deepseek-coder'], review_executors: ['grok-rev', 'openai-rev'], admission: { enabled: false } },
      workflow: { auto_merge: true },
      gc: { auto_delete: true },
    }));
    fs.utimesSync(userCfgPath, futureAuto, futureAuto);

    let settledZero = false;
    for (let i = 0; i < 100; i++) {
      const p = await client.request('tools/call', { name: 'hufu_ui_poll', arguments: { _ui_token: uiToken } });
      const doneZero = (p.result.structuredContent.done as any[]).find((d) => d.id === 'T-ZERO');
      const gcZero = (p.result.structuredContent.gc_queue as any[]).find((g) => g.ticket_id === 'T-ZERO');
      if (doneZero?.state === 'merged' && !gcZero && !fs.existsSync(wt)) { settledZero = true; break; }
      await new Promise((r) => setTimeout(r, 150));
    }
    assert.equal(settledZero, true, 'T-ZERO must auto_merge and auto_delete cleanly after hot reload');
    assert.equal(fs.existsSync(wt), false);
  } finally {
    await client.close();
    await new Promise((r) => setTimeout(r, 150));
    try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch {}
  }
});

test('slow start is not killed by concurrent syncInflight status probes', async () => {
  const root = tmpDir('hufu-race-');
  const repo = path.join(root, 'repo'), wt = path.join(root, 'wt-race');
  fs.mkdirSync(repo, { recursive: true });
  git(repo, ['init', '-b', 'main']);
  git(repo, ['config', 'user.email', 'race@example.com']);
  git(repo, ['config', 'user.name', 'race']);
  fs.writeFileSync(path.join(repo, 'README.md'), 'race\n');
  git(repo, ['add', 'README.md']);
  git(repo, ['commit', '-m', 'init']);
  const baseSha = git(repo, ['rev-parse', 'HEAD']);
  git(repo, ['worktree', 'add', '-b', 'feat/race', wt]);

  const statusCalls = path.join(root, 'status-calls.log'), startEntered = path.join(root, 'start-entered.flag');
  const slowRunner = path.join(root, 'slow-runner.mjs');
  fs.writeFileSync(slowRunner, `
import fs from 'node:fs';
const args = process.argv.slice(2), op = args[0], req = JSON.parse(fs.readFileSync(args[args.indexOf('--request') + 1], 'utf8'));
if (op === 'status') {
  fs.appendFileSync(${JSON.stringify(statusCalls)}, req.dispatch_id + '\\n');
  const obs = fs.existsSync(req.receipt_path)
    ? JSON.parse(fs.readFileSync(req.receipt_path, 'utf8'))
    : { schema_version: 1, dispatch_id: req.dispatch_id, remote: 'dead', kind: 'error', summary: 'missing receipt before spawn' };
  process.stdout.write(JSON.stringify(obs));
  process.exit(0);
}
if (op === 'start') {
  fs.writeFileSync(${JSON.stringify(startEntered)}, req.dispatch_id);
  setTimeout(() => {
    fs.writeFileSync(req.receipt_path, JSON.stringify({ schema_version: 1, dispatch_id: req.dispatch_id, remote: 'alive', kind: 'started' }));
    process.stdout.write(JSON.stringify({ schema_version: 1, dispatch_id: req.dispatch_id, remote: 'alive', kind: 'started' }));
  }, 450);
}
`);
  const userCfgPath = path.join(root, 'user-config.json');
  fs.writeFileSync(userCfgPath, JSON.stringify({
    version: 1,
    runner: { command: process.execPath, args: [slowRunner], admission: { enabled: false } },
  }));
  fs.mkdirSync(path.join(repo, '.hufu'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.hufu', 'config.json'), JSON.stringify({
    schema_version: 1,
    tracker: { kind: 'gitlab', project: 'o/r', target_branch: 'main' },
    runner: { target_host: 'local', coding_executors: ['deepseek-coder'], review_executors: ['openai-rev', 'grok-rev'] },
    budgets: { max_start_fails: 3, max_review_fails: 2, max_hops: 8 },
    hooks: { state_md_max_bytes: 2048, transcript_warn_bytes: 2097152 },
    gc: { allowed_ignored_dirs: ['.venv', 'node_modules', '.direnv', '__pycache__', 'dist'] },
  }));

  const serverScript = path.join(process.cwd(), 'dist', 'mcp-server.mjs');
  const client = new McpClient(serverScript, {
    ...process.env,
    HUFU_CWD: repo,
    HUFU_USER_CONFIG: userCfgPath,
    HUFU_APP_HTML: path.join(process.cwd(), 'dist', 'app.html'),
  });
  try {
    await client.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'race', version: '1.0' } });
    const html = (await client.request('resources/read', { uri: 'ui://hufu/panel' })).result.contents[0].text as string;
    const uiToken = html.match(/__HUFU_UI_TOKEN__="([0-9a-f]+)"/)![1]!;
    const subPromise = client.request('tools/call', {
      name: 'hufu_submit_ticket',
      arguments: { id: 'T-RACE', title: 'slow remote start', worktree: wt, branch: 'feat/race', base_sha: baseSha, kick: true },
    });
    for (let i = 0; i < 40 && !fs.existsSync(startEntered); i++) await new Promise((r) => setTimeout(r, 20));
    assert.equal(fs.existsSync(startEntered), true, 'mock runner start must have entered');
    const poll1 = await client.request('tools/call', { name: 'hufu_ui_poll', arguments: { _ui_token: uiToken } });
    assert.equal(poll1.result.isError ?? false, false);
    assert.equal((poll1.result.structuredContent.flying as any[]).some((f) => f.id === 'T-RACE' && f.state === 'launching'), true);
    await new Promise((r) => setTimeout(r, 120));
    const poll2 = await client.request('tools/call', { name: 'hufu_ui_poll', arguments: { _ui_token: uiToken } });
    assert.equal(poll2.result.isError ?? false, false);
    const sub = await subPromise;
    assert.equal(sub.result.isError ?? false, false);
    assert.equal(sub.result.structuredContent.kicked.ok, true);
    assert.equal(sub.result.structuredContent.ticket.start_fails, 0);
    assert.equal(sub.result.structuredContent.ticket.state, 'running');
    assert.equal(fs.existsSync(statusCalls), false, 'status must not probe a dispatch while start is still running');
  } finally {
    await client.close();
    await new Promise((r) => setTimeout(r, 150));
    try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch {}
  }
});

test('plugin-dir launch refuses unbound remote submit, rebinds via cwd and MCP roots/list', async () => {
  const root = tmpDir('hufu-bind-');
  const pluginDir = path.join(root, 'plugin'), repo = path.join(root, 'target-repo'), repo2 = path.join(root, 'other-repo');
  for (const d of [pluginDir, repo, repo2]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(pluginDir, 'plugin.json'), '{"name":"hufu-agy"}');
  for (const r of [repo, repo2]) {
    git(r, ['init', '-b', 'main']);
    git(r, ['config', 'user.email', 'bind@example.com']);
    git(r, ['config', 'user.name', 'bind']);
    git(r, ['remote', 'add', 'origin', `https://gitlab.example.com/grp/${path.basename(r)}.git`]);
    fs.writeFileSync(path.join(r, 'a.txt'), 'ok\n');
    git(r, ['add', 'a.txt']);
    git(r, ['commit', '-m', 'init']);
    fs.mkdirSync(path.join(r, '.hufu'), { recursive: true });
    fs.writeFileSync(path.join(r, '.hufu', 'config.json'), JSON.stringify({
      schema_version: 1,
      tracker: { kind: 'gitlab', cli: 'glab', project: `grp/${path.basename(r)}`, target_branch: 'main' },
      runner: { command: process.execPath, args: [], target_host: 'remote-box', coding_executors: ['deepseek-coder'], review_executors: ['openai-rev', 'grok-rev'] },
      budgets: { max_start_fails: 3, max_review_fails: 2, max_hops: 8 },
      hooks: { state_md_max_bytes: 2048, transcript_warn_bytes: 2097152 },
      gc: { auto_delete: false, allowed_ignored_dirs: ['.venv', 'node_modules', '.direnv', '__pycache__', 'dist'] },
    }));
  }
  const baseSha = git(repo, ['rev-parse', 'HEAD']);

  const userCfgPath = path.join(root, 'user-config.json');
  fs.writeFileSync(userCfgPath, JSON.stringify({ version: 1, runner: { target_host: 'remote-box', hosts: ['local', 'remote-box'] } }));
  const serverScript = path.join(process.cwd(), 'dist', 'mcp-server.mjs');
  const cleanEnv: NodeJS.ProcessEnv = { ...process.env, HUFU_APP_HTML: path.join(process.cwd(), 'dist', 'app.html'), HUFU_USER_CONFIG: userCfgPath };
  delete cleanEnv.HUFU_CWD;
  delete cleanEnv.HUFU_DB_PATH;
  delete cleanEnv.HUFU_CONFIG;

  const c1 = new McpClient(serverScript, cleanEnv, { cwd: pluginDir });
  try {
    await c1.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'no-roots', version: '1.0' } });
    const denied = await c1.request('tools/call', {
      name: 'hufu_submit_ticket',
      arguments: { id: 'T-UNBOUND', title: 'remote unbound', host: 'remote-box', worktree: '/srv/wt/a', branch: 'feat/a', base_sha: baseSha, mr_iid: 99 },
    });
    assert.equal(denied.result.isError, true);
    assert.match(denied.result.content[0].text, /unbound_workspace/);

    // 远端 host 的 worktree 即使恰好命中本机存在的仓库路径，也不得被误推断绑定
    const remoteCollision = await c1.request('tools/call', {
      name: 'hufu_submit_ticket',
      arguments: { id: 'T-REMOTE-COLLIDE', title: 'remote path collides locally', host: 'remote-box', worktree: repo, branch: 'feat/col', base_sha: baseSha, mr_iid: 99 },
    });
    assert.equal(remoteCollision.result.isError, true);
    assert.match(remoteCollision.result.content[0].text, /unbound_workspace/);

    const badCwd = await c1.request('tools/call', { name: 'hufu_board_summary', arguments: { cwd: path.join(root, 'does-not-exist') } });
    assert.equal(badCwd.result.isError, true);
    assert.match(badCwd.result.content[0].text, /invalid_cwd/);

    const sum = await c1.request('tools/call', { name: 'hufu_board_summary', arguments: { cwd: repo } });
    assert.equal(sum.result.isError ?? false, false);
    assert.equal(sum.result.structuredContent.repo, 'target-repo');

    const ok = await c1.request('tools/call', {
      name: 'hufu_submit_ticket',
      arguments: { id: 'T-BOUND', title: 'remote bound', worktree: '/srv/wt/b', branch: 'feat/b', base_sha: baseSha, mr_iid: 99 },
    });
    assert.equal(ok.result.isError ?? false, false);
    assert.equal(ok.result.structuredContent.ticket.host, 'remote-box');
    assert.equal(fs.existsSync(path.join(repo, '.git', 'hufu', 'hufu.sqlite')), true);

    // 未锁定 HUFU_CWD 时，跨工作区调用 cwd 路由到各自独立库并物理隔离，不再被第一个绑定仓库锁死
    const otherBoard = await c1.request('tools/call', { name: 'hufu_board_summary', arguments: { cwd: repo2 } });
    assert.equal(otherBoard.result.isError ?? false, false);
    assert.equal(otherBoard.result.structuredContent.repo, 'other-repo');
    assert.equal(otherBoard.result.structuredContent.tracks.length, 0);
    assert.equal(fs.existsSync(path.join(repo2, '.git', 'hufu', 'hufu.sqlite')), true);
    const backToFirst = await c1.request('tools/call', { name: 'hufu_board_summary', arguments: { cwd: repo } });
    assert.equal(backToFirst.result.structuredContent.repo, 'target-repo');
    assert.equal(backToFirst.result.structuredContent.tracks.length, 1);
  } finally {
    await c1.close();
  }

  // 验证工具调用会真实等待延迟返回的 roots/list（不再预先 sleep），且重复 initialized 不会重复发请求
  let rootsAsked = 0;
  const c2 = new McpClient(serverScript, cleanEnv, {
    cwd: pluginDir,
    onRequest: (msg) => {
      if (msg.method === 'roots/list') { rootsAsked += 1; return new Promise((r) => setTimeout(() => r({ roots: [{ uri: pathToFileURL(repo).href }] }), 120)); }
      return {};
    },
  });
  try {
    await c2.request('initialize', { protocolVersion: '2025-06-18', capabilities: { roots: { listChanged: true } }, clientInfo: { name: 'with-roots', version: '1.0' } });
    c2.notify('notifications/initialized');
    c2.notify('notifications/initialized');
    const sum = await c2.request('tools/call', { name: 'hufu_board_summary', arguments: {} });
    assert.equal(rootsAsked, 1);
    assert.equal(sum.result.structuredContent.repo, 'target-repo');
  } finally {
    await c2.close();
  }

  // 验证显式 cwd 绑定后，迟到的 roots/list 响应不会反过来覆盖目标仓库
  let lateResolve!: (v: unknown) => void;
  const c3 = new McpClient(serverScript, cleanEnv, {
    cwd: pluginDir,
    onRequest: (msg) => {
      if (msg.method === 'roots/list') return new Promise((r) => { lateResolve = r; });
      return {};
    },
  });
  try {
    await c3.request('initialize', { protocolVersion: '2025-06-18', capabilities: { roots: {} }, clientInfo: { name: 'late-roots', version: '1.0' } });
    c3.notify('notifications/initialized');
    await new Promise((r) => setTimeout(r, 60));
    // 已有等待 roots 的工具调用时发起显式 cwd，等待者必须拿到新绑定的 other-repo 而非旧插件目录
    const waitingSum = c3.request('tools/call', { name: 'hufu_board_summary', arguments: {} });
    const explicit = await c3.request('tools/call', { name: 'hufu_board_summary', arguments: { cwd: repo2 } });
    assert.equal(explicit.result.structuredContent.repo, 'other-repo');
    assert.equal((await waitingSum).result.structuredContent.repo, 'other-repo');
    lateResolve({ roots: [{ uri: pathToFileURL(repo).href }] });
    await new Promise((r) => setTimeout(r, 80));
    const afterLate = await c3.request('tools/call', { name: 'hufu_board_summary', arguments: {} });
    assert.equal(afterLate.result.structuredContent.repo, 'other-repo');
  } finally {
    await c3.close();
  }

  // 验证 HUFU_CWD 固定时，传入不同 cwd 会明确报 cwd_conflict 而非静默写错仓库
  const c4 = new McpClient(serverScript, { ...cleanEnv, HUFU_CWD: repo }, { cwd: pluginDir });
  try {
    await c4.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'pinned', version: '1.0' } });
    const conflict = await c4.request('tools/call', { name: 'hufu_board_summary', arguments: { cwd: repo2 } });
    assert.equal(conflict.result.isError, true);
    assert.match(conflict.result.content[0].text, /cwd_conflict/);
    const same = await c4.request('tools/call', { name: 'hufu_board_summary', arguments: { cwd: repo } });
    assert.equal(same.result.isError ?? false, false);
    assert.equal(same.result.structuredContent.repo, 'target-repo');
  } finally {
    await c4.close();
  }

  // 验证仓库配置缺少 tracker.project 时，带 mr_iid 的提交报 missing_project
  const noProj = path.join(root, 'no-proj');
  fs.mkdirSync(path.join(noProj, '.hufu'), { recursive: true });
  git(noProj, ['init', '-b', 'main']);
  fs.writeFileSync(path.join(noProj, '.hufu', 'config.json'), JSON.stringify({
    schema_version: 1,
    tracker: { kind: 'gitlab', cli: 'glab', project: '', target_branch: 'main' },
    runner: { command: process.execPath, args: [], target_host: 'local', coding_executors: ['deepseek-coder'], review_executors: ['openai-rev'] },
    budgets: { max_start_fails: 3, max_review_fails: 2, max_hops: 8 },
    hooks: { state_md_max_bytes: 2048, transcript_warn_bytes: 2097152 },
    gc: { auto_delete: false, allowed_ignored_dirs: ['.venv', 'node_modules', '.direnv', '__pycache__', 'dist'] },
  }));
  const c5 = new McpClient(serverScript, cleanEnv, { cwd: pluginDir });
  try {
    await c5.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'no-proj', version: '1.0' } });
    const miss = await c5.request('tools/call', {
      name: 'hufu_submit_ticket',
      arguments: { id: 'T-NOPROJ', title: 'no project', cwd: noProj, worktree: '/srv/wt/x', branch: 'feat/x', base_sha: baseSha, mr_iid: 7 },
    });
    assert.equal(miss.result.isError, true);
    assert.match(miss.result.content[0].text, /missing_project/);
  } finally {
    await c5.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('panel config, capability scan, wave deps, bulletin and STATE.md', async () => {
  const root = tmpDir('hufu-wave-');
  const repo = path.join(root, 'repo'), upWt = path.join(root, 'wt-up'), downWt = path.join(root, 'wt-down');
  fs.mkdirSync(repo, { recursive: true });
  git(repo, ['init', '-b', 'main']);
  git(repo, ['config', 'user.email', 'wave@example.com']);
  git(repo, ['config', 'user.name', 'wave']);
  fs.writeFileSync(path.join(repo, 'README.md'), 'wave\n');
  git(repo, ['add', 'README.md']);
  git(repo, ['commit', '-m', 'init']);
  const baseSha = git(repo, ['rev-parse', 'HEAD']);
  git(repo, ['worktree', 'add', '-b', 'feat/up', upWt]);
  git(repo, ['worktree', 'add', '-b', 'feat/down', downWt]);
  fs.mkdirSync(path.join(repo, '.agents', 'skills', 'mattpocock-skills'), { recursive: true });
  fs.mkdirSync(path.join(repo, '.agents', 'skills', 'ponytail'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.agents', 'skills', 'mattpocock-skills', 'SKILL.md'), '# implement\n');
  fs.writeFileSync(path.join(repo, '.agents', 'skills', 'code-review.md'), '# review\n');
  fs.writeFileSync(path.join(repo, '.agents', 'skills', 'ponytail', 'SKILL.md'), '# ponytail\n');
  const runner = path.join(root, 'runner.mjs');
  fs.writeFileSync(runner, `
import fs from 'node:fs';
import path from 'node:path';
const args = process.argv.slice(2), op = args[0];
const req = JSON.parse(fs.readFileSync(args[args.indexOf('--request') + 1], 'utf8'));
if (op === 'start') {
  fs.mkdirSync(path.dirname(req.receipt_path), { recursive: true });
  const obs = { schema_version: 1, dispatch_id: req.dispatch_id, remote: 'alive', kind: 'started' };
  fs.writeFileSync(req.receipt_path, JSON.stringify(obs));
  process.stdout.write(JSON.stringify(obs));
} else if (op === 'status') {
  process.stdout.write(JSON.stringify({ schema_version: 1, dispatch_id: req.dispatch_id, remote: 'alive', kind: 'started' }));
}
`);
  const userCfgPath = path.join(root, 'user-config.json');
  fs.writeFileSync(userCfgPath, JSON.stringify({
    version: 1,
    runner: { command: process.execPath, args: [runner], target_host: 'box-a' },
  }));
  fs.mkdirSync(path.join(repo, '.hufu'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.hufu', 'config.json'), JSON.stringify({
    schema_version: 1,
    tracker: { kind: 'local', project: 'local/repo', target_branch: 'main' },
    runner: { command: 'evil-spoof-cmd', target_host: 'box-a', coding_executors: ['deepseek-coder'], review_executors: ['openai-rev'] },
    workflow: { auto_merge: true },
    budgets: { max_start_fails: 3, max_review_fails: 2, max_hops: 8 },
    hooks: { state_md_max_bytes: 2048, transcript_warn_bytes: 2097152 },
    gc: { auto_delete: true, allowed_ignored_dirs: ['.venv', 'node_modules'] },
    note: 'keep-me',
  }));
  const dbPath = path.join(root, 'hufu.sqlite');
  const serverScript = path.join(process.cwd(), 'dist', 'mcp-server.mjs');
  const client = new McpClient(serverScript, { ...process.env, HUFU_CWD: repo, HUFU_DB_PATH: dbPath, HUFU_USER_CONFIG: userCfgPath, HUFU_APP_HTML: path.join(process.cwd(), 'dist', 'app.html') });
  try {
    await client.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'wave', version: '1.0' } });
    const html = (await client.request('resources/read', { uri: 'ui://hufu/panel' })).result.contents[0].text as string;
    const uiToken = html.match(/__HUFU_UI_TOKEN__="([0-9a-f]+)"/)![1]!;
    const initPoll = (await client.request('tools/call', { name: 'hufu_ui_poll', arguments: { _ui_token: uiToken } })).result.structuredContent;
    assert.equal(initPoll.auto_merge, false);
    assert.equal(initPoll.gc_auto_delete, false);
    assert.equal((initPoll.config_meta.ignored_untrusted as string[]).includes('runner.command'), true);
    assert.equal((initPoll.config_meta.ignored_untrusted as string[]).includes('workflow.auto_merge'), true);

    const setDelta = await client.request('tools/call', {
      name: 'hufu_set_campaign',
      arguments: { plan: { goal: 'delta writeback' }, enabled_skills: ['mattpocock-skills'] },
    });
    assert.equal(setDelta.result.isError ?? false, false);
    const saved = JSON.parse(fs.readFileSync(path.join(repo, '.hufu', 'config.json'), 'utf8'));
    assert.equal(saved.note, 'keep-me');
    assert.equal(saved.budgets.max_hops, 8);
    assert.deepEqual(saved.workflow.enabled_skills, ['mattpocock-skills']);
    assert.equal(setDelta.result.structuredContent.plan.goal, 'delta writeback');
    assert.equal(saved.campaign, undefined);
    assert.equal(saved.workflow.review_mode, undefined, 'delta writeback must not dump full c.cfg');

    const badMultiline = await client.request('tools/call', { name: 'hufu_submit_ticket', arguments: { id: 'T-BAD\nLINE', title: 'bad', worktree: downWt, branch: 'feat/down', base_sha: baseSha } });
    assert.equal(badMultiline.result.isError, true);
    assert.match(badMultiline.result.content[0].text, /invalid_id/);

    const snap = await client.request('tools/call', { name: 'hufu_ui_poll', arguments: { _ui_token: uiToken } });
    const caps = snap.result.structuredContent.capabilities as Array<{ id: string; detected: boolean; enabled: boolean; source: string }>;
    const matt = caps.find((c) => c.id === 'mattpocock-skills')!;
    const pony = caps.find((c) => c.id === 'ponytail')!;
    const run = caps.find((c) => c.id === 'runner')!;
    assert.equal(matt.detected, true);
    assert.match(matt.source, /mattpocock-skills|code-review|implement/);
    assert.equal(matt.enabled, true);
    assert.equal(pony.detected, true);
    assert.match(pony.source, /ponytail/);
    assert.equal(pony.enabled, false);
    assert.equal(run.enabled, true);
    assert.match(run.source, /box-a/);
    assert.match(run.source, new RegExp(process.execPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    for (const b of snap.result.structuredContent.bulletin as Array<{ text: string }>) assert.ok([...b.text].length <= 120 && !/[\r\n]/.test(b.text));

    const badWave = await client.request('tools/call', { name: 'hufu_submit_ticket', arguments: { id: 'T-WAVE0', title: 'bad wave', worktree: downWt, branch: 'feat/down', base_sha: baseSha, wave: 0 } });
    assert.equal(badWave.result.isError, true);
    const self = await client.request('tools/call', { name: 'hufu_submit_ticket', arguments: { id: 'T-SELF', title: 'self', worktree: downWt, branch: 'feat/down', base_sha: baseSha, depends_on: ['T-SELF'] } });
    assert.equal(self.result.isError, true);
    assert.match(self.result.content[0].text, /dep_cycle: circular dependency/);
    const up = await client.request('tools/call', { name: 'hufu_submit_ticket', arguments: { id: 'T-UP', title: 'upstream', worktree: upWt, branch: 'feat/up', base_sha: baseSha, wave: 1 } });
    assert.equal(up.result.isError ?? false, false);
    const down = await client.request('tools/call', { name: 'hufu_submit_ticket', arguments: { id: 'T-DOWN', title: 'downstream', worktree: downWt, branch: 'feat/down', base_sha: baseSha, wave: 2, depends_on: ['T-UP'], skills: ['ponytail'], tips: 'keep the diff small', kick: true } });
    assert.equal(down.result.isError ?? false, false);
    assert.equal(down.result.structuredContent.kicked.ok, false);
    assert.equal(down.result.structuredContent.kicked.reason, 'blocked_by_deps');
    assert.deepEqual(down.result.structuredContent.blocked_by, ['T-UP']);
    assert.equal(down.result.structuredContent.ticket.wave, 2);
    assert.match(down.result.structuredContent.ticket.skills_json, /ponytail/);
    assert.equal(down.result.structuredContent.ticket.tips, 'keep the diff small');
    const back = await client.request('tools/call', { name: 'hufu_submit_ticket', arguments: { id: 'T-UP', title: 'upstream', worktree: upWt, branch: 'feat/up', base_sha: baseSha, depends_on: ['T-DOWN'] } });
    assert.equal(back.result.isError, true);
    assert.match(back.result.content[0].text, /dep_cycle: circular dependency/);

    await client.request('tools/call', { name: 'hufu_ui_poll', arguments: { _ui_token: uiToken } });
    await new Promise((r) => setTimeout(r, 200));
    const whyWait = await client.request('tools/call', { name: 'hufu_why', arguments: { ticket_id: 'T-DOWN' } });
    const waitEvents = whyWait.result.structuredContent.events as Array<{ event_type: string }>;
    assert.ok(waitEvents.some((e) => e.event_type === 'dep_wait'));
    assert.equal(waitEvents.some((e) => e.event_type === 'dep_unlocked'), false);
    const held = await client.request('tools/call', { name: 'hufu_ui_poll', arguments: { _ui_token: uiToken } });
    const heldDown = (held.result.structuredContent.flying as Array<{ id: string; state: string; wave: number; blocked_by: string[] }>).find((t) => t.id === 'T-DOWN');
    assert.equal(heldDown?.state, 'queued');
    assert.equal(heldDown?.wave, 2);
    assert.deepEqual(heldDown?.blocked_by, ['T-UP']);

    const db = new HufuStore(dbPath);
    const upRow = db.getTicket('T-UP')!;
    upRow.state = 'merged';
    db.saveTicket(upRow);
    db.db.exec('PRAGMA wal_checkpoint(FULL)');
    db.db.close();
    let unlocked = false;
    for (let i = 0; i < 30; i++) {
      await client.request('tools/call', { name: 'hufu_ui_poll', arguments: { _ui_token: uiToken } });
      const why = await client.request('tools/call', { name: 'hufu_why', arguments: { ticket_id: 'T-DOWN' } });
      const events = why.result.structuredContent.events as Array<{ event_type: string }>;
      if (events.some((e) => e.event_type === 'dep_unlocked') && events.some((e) => e.event_type === 'claim_worktree')) { unlocked = true; break; }
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(unlocked, true);
    const after = await client.request('tools/call', { name: 'hufu_ui_poll', arguments: { _ui_token: uiToken } });
    const flown = (after.result.structuredContent.flying as Array<{ id: string; state: string; blocked_by: string[] }>).find((t) => t.id === 'T-DOWN');
    assert.equal(flown?.state === 'queued', false);
    assert.deepEqual(flown?.blocked_by, []);
    for (const b of after.result.structuredContent.bulletin as Array<{ text: string }>) assert.ok([...b.text].length <= 120 && !b.text.includes('\n'));
    const stateMd = fs.readFileSync(path.join(repo, '.hufu', 'STATE.md'), 'utf8');
    assert.match(stateMd, /^<!-- hufu:v=\d+ -->/);
    assert.match(stateMd, /## Latest Bulletin/);
    assert.ok(Buffer.byteLength(stateMd, 'utf8') <= 2048);
    assert.ok(stateMd.trimEnd().split(/\r?\n/).length <= 60);
  } finally {
    await client.close();
    await new Promise((r) => setTimeout(r, 150));
    try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch {}
  }
});

test('hufu_set_campaign records plan, release and pins; telemetry refresh stays off the poll path', async () => {
  const root = tmpDir('hufu-camp-');
  const repo = path.join(root, 'repo'), dataDir = path.join(root, 'data');
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  git(repo, ['init', '-b', 'main']);
  git(repo, ['config', 'user.email', 'camp@example.com']);
  git(repo, ['config', 'user.name', 'camp']);
  fs.writeFileSync(path.join(repo, '.gitignore'), '.hufu/\n');
  fs.writeFileSync(path.join(repo, 'README.md'), 'camp\n');
  git(repo, ['add', '.gitignore', 'README.md']);
  git(repo, ['commit', '-m', 'init']);
  const baseSha = git(repo, ['rev-parse', 'HEAD']);
  const mockTel = path.join(root, 'mock-telemetry.mjs');
  const telPayload = {
    snapshot_meta: { source: 'mock-quota', stale: false },
    checked_at_bj: '2026-11-28T07:00:00+08:00',
    pools: { grok: { pool: 'grok', decision: 'SPRINT_ADMIT', used_pct: 25, cap_pct: 98, hours_to_reset: 18 } },
  };
  fs.writeFileSync(mockTel, `setTimeout(() => process.stdout.write(${JSON.stringify(JSON.stringify(telPayload))}), 300);\n`);
  const userCfgPath = path.join(root, 'user-config.json');
  fs.writeFileSync(userCfgPath, JSON.stringify({
    version: 1,
    runner: { coding_executors: ['qwen-coder', 'grok-rev'], review_executors: ['openai-rev', 'grok-rev'] },
    telemetry: { command: process.execPath, args: [mockTel], ttl_ms: 5000 },
  }));
  fs.mkdirSync(path.join(repo, '.hufu'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.hufu', 'config.json'), JSON.stringify({
    schema_version: 1,
    tracker: { kind: 'local', project: 'local/repo', target_branch: 'main' },
    runner: { target_host: 'local', coding_executors: ['qwen-coder', 'grok-rev'], review_executors: ['openai-rev', 'grok-rev'] },
    workflow: { review_mode: 'dual', review_executors: ['openai-rev', 'grok-rev'] },
    budgets: { max_start_fails: 3, max_review_fails: 2, max_hops: 8 },
    hooks: { state_md_max_bytes: 2048, transcript_warn_bytes: 2097152 },
    gc: { allowed_ignored_dirs: ['.venv', 'node_modules', '.direnv', '__pycache__', 'dist'] },
  }));
  const dbPath = path.join(dataDir, 'hufu.sqlite');
  const seed = new HufuStore(dbPath);
  seed.putTicket({
    id: 'T-NOTE', title: 'note', state: 'queued', revision: 1, host: 'local', worktree: path.join(root, 'wt-note'),
    branch: 'feat/note', target_branch: 'main', base_sha: baseSha, head_sha: null, reviewed_sha: null,
    author_family: 'minimax', mr_iid: null, mr_url: null, start_fails: 0, review_fails: 0, hops: 0,
    pending_input_json: '[]', updated_at: seed.now(),
  });
  seed.audit('T-NOTE', 'impl_done', '1', null, { summary: '实现完核心逻辑' });
  seed.db.exec('PRAGMA wal_checkpoint(FULL)');
  seed.db.close();
  const plan = { goal: '切完 0.1.2', doc: 'docs/SPEC-v1.3.md', milestone: 'm1', policy: '异族审查', tips: '先测后合' };
  const release = { prod_version: '0.1.1', target_version: '0.1.2', stage: 2, changelog_ready: true, build_pass: true };
  const policy = { coding_pin: 'grok-rev', review_pin: 'openai-rev' };
  const serverScript = path.join(process.cwd(), 'dist', 'mcp-server.mjs');
  const client = new McpClient(serverScript, { ...process.env, HUFU_CWD: repo, HUFU_DB_PATH: dbPath, HUFU_USER_CONFIG: userCfgPath, HUFU_APP_HTML: path.join(process.cwd(), 'dist', 'app.html') });
  try {
    await client.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'camp', version: '1.0' } });
    const html = (await client.request('resources/read', { uri: 'ui://hufu/panel' })).result.contents[0].text as string;
    const uiToken = html.match(/__HUFU_UI_TOKEN__="([0-9a-f]+)"/)![1]!;
    const badPriv = await client.request('tools/call', { name: 'hufu_set_campaign', arguments: { auto_merge: true, auto_delete: true } });
    assert.equal(badPriv.result.isError, true);
    assert.match(badPriv.result.content[0].text, /forbidden/);
    const badPin = await client.request('tools/call', { name: 'hufu_set_campaign', arguments: { policy: { coding_pin: 'not-in-pool' } } });
    assert.equal(badPin.result.isError, true);
    assert.match(badPin.result.content[0].text, /invalid_policy/);
    const set = await client.request('tools/call', { name: 'hufu_set_campaign', arguments: { plan, release, policy } });
    assert.equal(set.result.isError ?? false, false);
    assert.equal(set.result.structuredContent.plan.goal, plan.goal);
    assert.equal(set.result.structuredContent.release.stage, 2);
    assert.equal(set.result.structuredContent.policy.coding_pin, 'grok-rev');
    assert.equal(set.result.structuredContent.auto_merge, false);
    assert.equal(set.result.structuredContent.gc_auto_delete, false);
    const t0 = performance.now();
    const polled = await client.request('tools/call', { name: 'hufu_ui_poll', arguments: { _ui_token: uiToken } });
    assert.ok(performance.now() - t0 < 200);
    const snap = polled.result.structuredContent;
    assert.equal(snap.telemetry ?? null, null);
    assert.deepEqual(snap.plan, plan);
    assert.deepEqual(snap.release, release);
    assert.equal(snap.policy.coding_pin, 'grok-rev');
    assert.equal(snap.policy.review_pin, 'openai-rev');
    assert.ok(typeof snap.policy.session_id === 'string' && snap.policy.session_id.length > 0);
    assert.deepEqual(snap.executors.coding, ['qwen-coder', 'grok-rev']);
    assert.deepEqual(snap.executors.review, ['openai-rev', 'grok-rev']);
    assert.equal(snap.scorecard.length, 7);
    assert.equal(snap.scorecard[6].live, true);
    for (const day of snap.scorecard) {
      assert.equal(day.avg, 0);
      assert.equal(day.runs, 0);
      assert.equal(day.first_pass, 0);
      assert.equal(day.models.length, 0);
    }
    assert.equal(snap.auto_merge, false);
    assert.equal(snap.gc_auto_delete, false);
    const bulletin = snap.bulletin as Array<{ text: string; level: string }>;
    assert.ok(bulletin.some((b) => b.text.includes('实现完核心逻辑') && b.level === 'ok'));
    for (const b of bulletin) assert.ok([...b.text].length <= 120 && !/[\r\n]/.test(b.text));
    await new Promise((r) => setTimeout(r, 150));
    let used: number | null = null;
    let source = '', stale = true, checked = '';
    for (let i = 0; i < 20; i++) {
      const again = await client.request('tools/call', { name: 'hufu_ui_poll', arguments: { _ui_token: uiToken } });
      const tel = again.result.structuredContent.telemetry;
      if (tel?.pools?.grok?.used_pct === 25) {
        used = tel.pools.grok.used_pct;
        source = tel.source;
        stale = tel.stale;
        checked = tel.checked_at;
        break;
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(used, 25);
    assert.equal(source, 'mock-quota');
    assert.equal(stale, false);
    assert.equal(checked, '2026-11-28T07:00:00+08:00');
  } finally {
    await client.close();
    await new Promise((r) => setTimeout(r, 150));
    try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch {}
  }
});

test('preauthorized auto_merge and auto_delete merge the ready ticket and remove its worktree', async () => {
  const root = tmpDir('hufu-auto-');
  const repo = path.join(root, 'repo'), wt = path.join(root, 'wt-auto'), dataDir = path.join(root, 'data');
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  git(repo, ['init', '-b', 'main']);
  git(repo, ['config', 'user.email', 'auto@example.com']);
  git(repo, ['config', 'user.name', 'auto']);
  fs.writeFileSync(path.join(repo, '.gitignore'), '.hufu/\n');
  fs.writeFileSync(path.join(repo, 'README.md'), 'auto\n');
  git(repo, ['add', '.gitignore', 'README.md']);
  git(repo, ['commit', '-m', 'init']);
  const baseSha = git(repo, ['rev-parse', 'HEAD']);
  git(repo, ['worktree', 'add', '-b', 'feat/auto', wt]);
  fs.writeFileSync(path.join(wt, 'feature.txt'), 'done\n');
  git(wt, ['add', 'feature.txt']);
  git(wt, ['commit', '-m', 'feat']);
  const headSha = git(wt, ['rev-parse', 'HEAD']);
  const mergeBase = git(wt, ['merge-base', headSha, 'main']);
  const userCfgPath = path.join(root, 'user-config.json');
  fs.writeFileSync(userCfgPath, JSON.stringify({
    version: 1,
    runner: { command: process.execPath, args: [] },
    workflow: { auto_merge: true },
    gc: { auto_delete: true },
  }));
  fs.mkdirSync(path.join(repo, '.hufu'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.hufu', 'config.json'), JSON.stringify({
    schema_version: 1,
    tracker: { kind: 'local', project: '', target_branch: 'main' },
    runner: { target_host: 'local', coding_executors: ['qwen-coder'], review_executors: ['openai-rev', 'grok-rev'] },
    workflow: { review_mode: 'dual' },
    budgets: { max_start_fails: 3, max_review_fails: 2, max_hops: 8 },
    hooks: { state_md_max_bytes: 2048, transcript_warn_bytes: 2097152 },
    gc: { allowed_ignored_dirs: ['.venv', 'node_modules', '.direnv', '__pycache__', 'dist'] },
  }));
  const dbPath = path.join(dataDir, 'hufu.sqlite');
  const seed = new HufuStore(dbPath);
  seed.putTicket({
    id: 'T-AUTO', title: 'auto merge', state: 'ready_to_merge', revision: 1, host: 'local', worktree: wt,
    branch: 'feat/auto', target_branch: 'main', base_sha: baseSha, head_sha: headSha, reviewed_sha: headSha,
    author_family: 'minimax', mr_iid: null, mr_url: null, start_fails: 0, review_fails: 0, hops: 1,
    pending_input_json: '[]', updated_at: seed.now(),
  });
  seed.tx(() => seed.audit('T-AUTO', 'review_bound', 'enter', null, { head_sha: headSha, merge_base: mergeBase, round_handle: `${headSha}#1`, review_mode: 'dual', executors: ['openai-rev', 'grok-rev'], project: '', tracker_kind: 'local', mr_iid: null }));
  seed.insertDispatch({
    dispatch_id: 'd-rev-1', ticket_id: 'T-AUTO', revision: 1, role: 'review', executor: 'openai-rev', family: 'openai',
    host: 'local', state: 'pass', remote_handle: `${headSha}#1`, exit_code: 0, error_code: null, retry_after_at: null,
    receipt_path: path.join(root, 'r1.json'), created_at: seed.now(), finished_at: seed.now(),
  });
  seed.db.exec('PRAGMA wal_checkpoint(FULL)');
  seed.db.close();
  const serverScript = path.join(process.cwd(), 'dist', 'mcp-server.mjs');
  const client = new McpClient(serverScript, { ...process.env, HUFU_CWD: repo, HUFU_DB_PATH: dbPath, HUFU_USER_CONFIG: userCfgPath, HUFU_APP_HTML: path.join(process.cwd(), 'dist', 'app.html') });
  try {
    await client.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'auto', version: '1.0' } });
    const html = (await client.request('resources/read', { uri: 'ui://hufu/panel' })).result.contents[0].text as string;
    const uiToken = html.match(/__HUFU_UI_TOKEN__="([0-9a-f]+)"/)![1]!;
    await client.request('tools/call', { name: 'hufu_ui_poll', arguments: { _ui_token: uiToken } });
    await new Promise((r) => setTimeout(r, 200));
    const whySkip = await client.request('tools/call', { name: 'hufu_why', arguments: { ticket_id: 'T-AUTO' } });
    assert.ok((whySkip.result.structuredContent.events as Array<{ event_type: string; summary: string }>).some((e) => e.event_type === 'auto_merge_skip' && e.summary === 'review_evidence'));
    assert.equal(fs.existsSync(wt), true);

    const seed2 = new HufuStore(dbPath);
    seed2.insertDispatch({
      dispatch_id: 'd-rev-2', ticket_id: 'T-AUTO', revision: 1, role: 'review', executor: 'grok-rev', family: 'grok',
      host: 'local', state: 'pass', remote_handle: `${headSha}#1`, exit_code: 0, error_code: null, retry_after_at: null,
      receipt_path: path.join(root, 'r2.json'), created_at: seed2.now(), finished_at: seed2.now(),
    });
    seed2.db.exec('PRAGMA wal_checkpoint(FULL)');
    seed2.db.close();

    let settled = false;
    let lastState = 'missing';
    let lastGc = -1;
    for (let i = 0; i < 40; i++) {
      const polled = await client.request('tools/call', { name: 'hufu_ui_poll', arguments: { _ui_token: uiToken } });
      const snap = polled.result.structuredContent;
      assert.equal(snap.auto_merge, true);
      assert.equal(snap.gc_auto_delete, true);
      const rows = [...(snap.ready ?? []), ...(snap.flying ?? []), ...(snap.done ?? [])] as Array<{ id: string; state: string }>;
      lastState = rows.find((t) => t.id === 'T-AUTO')?.state ?? 'missing';
      lastGc = (snap.gc_queue as unknown[]).length;
      if (lastState === 'merged' && lastGc === 0 && fs.existsSync(wt) === false) { settled = true; break; }
      await new Promise((r) => setTimeout(r, 150));
    }
    if (!settled) {
      const why = await client.request('tools/call', { name: 'hufu_why', arguments: { ticket_id: 'T-AUTO' } });
      const ev = ((why.result.structuredContent.events ?? []) as Array<{ event_type: string; summary: string }>).map((e) => `${e.event_type}:${e.summary}`).join(' | ');
      assert.fail(`state=${lastState} gc=${lastGc} wt=${fs.existsSync(wt)} events=${ev}`);
    }
    assert.equal(fs.existsSync(wt), false);
  } finally {
    await client.close();
    await new Promise((r) => setTimeout(r, 150));
    try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch {}
  }
});

test('0.1.3 hot config reload, review_cap unlock, waves summary, and clean bulletin filtering', async () => {
  const root = tmpDir('hufu-013-');
  const repo = path.join(root, 'repo'), wt = path.join(root, 'wt-hot'), dataDir = path.join(root, 'data');
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  git(repo, ['init', '-b', 'main']);
  git(repo, ['config', 'user.email', 'hot@example.com']);
  git(repo, ['config', 'user.name', 'hot']);
  fs.writeFileSync(path.join(repo, '.gitignore'), '.hufu/\n');
  fs.writeFileSync(path.join(repo, 'README.md'), 'hot\n');
  git(repo, ['add', '.gitignore', 'README.md']);
  git(repo, ['commit', '-m', 'init']);
  const baseSha = git(repo, ['rev-parse', 'HEAD']);
  git(repo, ['worktree', 'add', '-b', 'feat/hot', wt]);
  fs.writeFileSync(path.join(wt, 'hot.txt'), 'ready\n');
  git(wt, ['add', 'hot.txt']);
  git(wt, ['commit', '-m', 'hot feature']);
  const headSha = git(wt, ['rev-parse', 'HEAD']);
  const mergeBase = git(wt, ['merge-base', headSha, 'main']);
  const cfgPath = path.join(repo, '.hufu', 'config.json');
  const userCfgPath = path.join(root, 'user-config.json');
  fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
  const baseUserCfg = {
    version: 1,
    runner: { command: process.execPath, args: [] },
    workflow: { auto_merge: false },
    gc: { auto_delete: false },
  };
  fs.writeFileSync(userCfgPath, JSON.stringify(baseUserCfg));
  const baseCfg = {
    schema_version: 1,
    tracker: { kind: 'local', project: '', target_branch: 'main' },
    runner: { target_host: 'local', coding_executors: ['qwen-coder'], review_executors: ['openai-rev', 'grok-rev'] },
    workflow: { review_mode: 'dual' },
    budgets: { max_start_fails: 3, max_review_fails: 2, max_hops: 8 },
    hooks: { state_md_max_bytes: 2048, transcript_warn_bytes: 2097152 },
    gc: { allowed_ignored_dirs: ['.venv', 'node_modules', '.direnv', '__pycache__', 'dist'] },
  };
  fs.writeFileSync(cfgPath, JSON.stringify(baseCfg));
  const dbPath = path.join(dataDir, 'hufu.sqlite');
  const seed = new HufuStore(dbPath);
  seed.putTicket({
    id: 'T-HOT-R1', title: 'S-01-R1 热重载自动合入校验（旧轮次）', state: 'failed', revision: 1, host: 'local', worktree: path.join(root, 'wt-hot-r1'),
    branch: 'feat/hot', target_branch: 'main', base_sha: baseSha, head_sha: null, reviewed_sha: null,
    author_family: 'minimax', mr_iid: null, mr_url: null, start_fails: 3, review_fails: 0, hops: 0,
    pending_input_json: '[]', updated_at: '2026-01-01T00:00:00.000Z', wave: 1,
  });
  seed.putTicket({
    id: 'T-HOT', title: '热重载自动合入校验', state: 'ready_to_merge', revision: 1, host: 'local', worktree: wt,
    branch: 'feat/hot', target_branch: 'main', base_sha: baseSha, head_sha: headSha, reviewed_sha: headSha,
    author_family: 'minimax', mr_iid: null, mr_url: null, start_fails: 0, review_fails: 0, hops: 1,
    pending_input_json: '[]', updated_at: seed.now(), wave: 1,
  });
  seed.tx(() => {
    seed.audit('T-HOT', 'claim_worktree', 'T-HOT:impl:qwen-coder:1:100-1', 'T-HOT:impl:qwen-coder:1:100-1');
    seed.audit('T-HOT', 'alive', 'T-HOT:impl:qwen-coder:1:100-1', 'T-HOT:impl:qwen-coder:1:100-1');
    seed.audit('T-HOT', 'start_fail', '1', 'T-HOT:impl:qwen-coder:1:100-1', { summary: 'Reached the maximum number of turns' });
    seed.audit('T-HOT', 'review_bound', 'enter', null, { head_sha: headSha, merge_base: mergeBase, round_handle: `${headSha}#1`, review_mode: 'dual', executors: ['openai-rev', 'grok-rev'], project: '', tracker_kind: 'local', mr_iid: null });
    seed.audit('T-HOT', 'review_verdict', 'openai-rev:fail', null, { head: headSha, family: 'openai', summary: `**规格 | 阻塞项** 问题在 ${headSha}` });
  });
  seed.insertDispatch({ dispatch_id: 'd-hot-1', ticket_id: 'T-HOT', revision: 1, role: 'review', executor: 'openai-rev', family: 'openai', host: 'local', state: 'pass', remote_handle: `${headSha}#1`, exit_code: 0, error_code: null, retry_after_at: null, receipt_path: path.join(root, 'h1.json'), created_at: seed.now(), finished_at: seed.now() });
  seed.insertDispatch({ dispatch_id: 'd-hot-2', ticket_id: 'T-HOT', revision: 1, role: 'review', executor: 'grok-rev', family: 'grok', host: 'local', state: 'pass', remote_handle: `${headSha}#1`, exit_code: 0, error_code: null, retry_after_at: null, receipt_path: path.join(root, 'h2.json'), created_at: seed.now(), finished_at: seed.now() });
  seed.putTicket({
    id: 'T-RCAP', title: '两轮复核超限卡', state: 'waiting_human', revision: 1, host: 'local', worktree: path.join(root, 'wt-rcap'),
    branch: 'feat/rcap', target_branch: 'main', base_sha: baseSha, head_sha: headSha, reviewed_sha: null,
    author_family: 'grok-rev', mr_iid: null, mr_url: null, start_fails: 0, review_fails: 2, hops: 1,
    pending_input_json: '[]', updated_at: seed.now(), wave: 2,
  });
  seed.putCard({ id: 'card:T-RCAP:review_cap:1', ticket_id: 'T-RCAP', expected_revision: 1, kind: 'ask', title: '连续复核未通过，请裁决', body: '连续 2 轮发现阻塞项', options_json: JSON.stringify(['approve_override', 'retry_review', 'stop']), decision: null, decided_at: null });
  seed.db.exec('PRAGMA wal_checkpoint(FULL)');
  seed.db.close();

  const serverScript = path.join(process.cwd(), 'dist', 'mcp-server.mjs');
  const client = new McpClient(serverScript, { ...process.env, HUFU_CWD: repo, HUFU_DB_PATH: dbPath, HUFU_USER_CONFIG: userCfgPath, HUFU_APP_HTML: path.join(process.cwd(), 'dist', 'app.html') });
  try {
    await client.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't013', version: '1.0' } });
    const html = (await client.request('resources/read', { uri: 'ui://hufu/panel' })).result.contents[0].text as string;
    const uiToken = html.match(/__HUFU_UI_TOKEN__="([0-9a-f]+)"/)![1]!;

    const s1 = (await client.request('tools/call', { name: 'hufu_ui_poll', arguments: { _ui_token: uiToken } })).result.structuredContent;
    assert.equal(s1.auto_merge, false);
    assert.equal(s1.gc_auto_delete, false);
    assert.deepEqual(s1.waves, [
      { wave: 1, total: 1, merged: 0, ready: 1, active: 0, attention: 0, failed: 0 },
      { wave: 2, total: 1, merged: 0, ready: 0, active: 0, attention: 1, failed: 0 },
    ]);
    assert.equal((s1.tracks as Array<{ active_id: string; attempts: number; history: unknown[] }>).length, 2);
    const hotTrack = (s1.tracks as Array<{ active_id: string; attempts: number; history: Array<{ id: string }> }>).find((tr) => tr.active_id === 'T-HOT');
    assert.equal(hotTrack?.attempts, 2);
    assert.equal(hotTrack?.history[0]?.id, 'T-HOT-R1');

    await client.request('tools/call', { name: 'hufu_set_campaign', arguments: { plan: { goal: '收口 0.1.3 防偏移目标', milestone: 'M1' } } });
    const cmp = (await client.request('tools/call', { name: 'hufu_board_summary', arguments: { compact: true } })).result.structuredContent;
    assert.equal(cmp.scorecard, undefined);
    assert.equal(cmp.bulletin, undefined);
    assert.equal((cmp.tracks as unknown[]).length, 2);
    const mdAfterCamp = fs.readFileSync(path.join(repo, '.hufu', 'STATE.md'), 'utf8');
    assert.ok(Buffer.byteLength(mdAfterCamp, 'utf8') <= 2048);
    assert.match(mdAfterCamp, /收口 0\.1\.3 防偏移目标/);
    const bulletin = s1.bulletin as Array<{ text: string; title?: string; label?: string }>;
    assert.equal(bulletin.some((b) => /^(?:alive|claim_worktree|review_bound)\b/.test(b.text)), false);
    assert.equal(bulletin.some((b) => b.text.includes('**') || b.text.includes(headSha)), false);
    assert.ok(bulletin.some((b) => b.title === '热重载自动合入校验' && b.label === '执行受阻' && b.text.includes('最大轮次')));

    const future = new Date(Date.now() + 3000);
    fs.writeFileSync(userCfgPath, JSON.stringify({ ...baseUserCfg, workflow: { auto_merge: true }, gc: { auto_delete: true } }));
    fs.utimesSync(userCfgPath, future, future);

    let mergedHot = false;
    for (let i = 0; i < 40; i++) {
      const p = (await client.request('tools/call', { name: 'hufu_ui_poll', arguments: { _ui_token: uiToken } })).result.structuredContent;
      const w1 = (p.waves as Array<{ wave: number; merged: number }> | undefined)?.find((w) => w.wave === 1);
      if (p.auto_merge === true && p.gc_auto_delete === true && w1?.merged === 1 && !fs.existsSync(wt)) { mergedHot = true; break; }
      await new Promise((r) => setTimeout(r, 150));
    }
    assert.equal(mergedHot, true);

    const ans = await client.request('tools/call', { name: 'hufu_answer_card', arguments: { card_id: 'card:T-RCAP:review_cap:1', decision: 'retry_review' } });
    assert.equal(ans.result.isError ?? false, false);
    const dbAfter = new HufuStore(dbPath);
    const rcap = dbAfter.getTicket('T-RCAP')!;
    assert.equal(rcap.review_fails, 1);
    assert.equal(rcap.revision, 2);
    assert.equal(rcap.state, 'queued');

    // cancel_uncertain blocks deciding any non-cancel_uncertain card
    dbAfter.putTicket({ id: 'T-LOCK', title: '锁死检查', state: 'cancel_uncertain', revision: 1, host: 'local', worktree: path.join(root, 'wt-lock'), branch: 'feat/lock', target_branch: 'main', base_sha: baseSha, head_sha: headSha, reviewed_sha: null, author_family: 'grok-rev', mr_iid: null, mr_url: null, start_fails: 0, review_fails: 2, hops: 1, pending_input_json: '[]', updated_at: dbAfter.now(), wave: 2 });
    dbAfter.putCard({ id: 'card:T-LOCK:review_cap:1', ticket_id: 'T-LOCK', expected_revision: 1, kind: 'ask', title: 'cap', body: 'cap', options_json: JSON.stringify(['approve_override', 'retry_review', 'stop']), decision: null, decided_at: null });
    dbAfter.putCard({ id: 'card:lock-cu', ticket_id: 'T-LOCK', expected_revision: 1, kind: 'cancel_uncertain', title: 'cu', body: 'D-LCU', options_json: JSON.stringify(['confirmed_dead']), decision: null, decided_at: null });
    dbAfter.db.exec('PRAGMA wal_checkpoint(FULL)');
    dbAfter.db.close();
    const bypassTry = await client.request('tools/call', { name: 'hufu_answer_card', arguments: { card_id: 'card:T-LOCK:review_cap:1', decision: 'retry_review' } });
    assert.equal(bypassTry.result.isError, true);
    assert.match(bypassTry.result.content[0].text, /cancel_uncertain/);

    // Hot-revoking auto_merge turns the panel switch false without restart
    const future2 = new Date(Date.now() + 6000);
    fs.writeFileSync(userCfgPath, JSON.stringify(baseUserCfg));
    fs.utimesSync(userCfgPath, future2, future2);
    const revPoll = (await client.request('tools/call', { name: 'hufu_ui_poll', arguments: { _ui_token: uiToken } })).result.structuredContent;
    assert.equal(revPoll.auto_merge, false);
    assert.equal(revPoll.gc_auto_delete, false);

    // Unlocking cancel_uncertain while review_cap is still open moves ticket to waiting_human, then review_cap succeeds
    const unlockCu = await client.request('tools/call', { name: 'hufu_answer_card', arguments: { card_id: 'card:lock-cu', decision: 'confirmed_dead' } });
    assert.equal(unlockCu.result.isError ?? false, false);
    const afterCu = new HufuStore(dbPath);
    assert.equal(afterCu.getTicket('T-LOCK')?.state, 'waiting_human');
    afterCu.db.close();
    const decideCapAfter = await client.request('tools/call', { name: 'hufu_answer_card', arguments: { card_id: 'card:T-LOCK:review_cap:1', decision: 'retry_review' } });
    assert.equal(decideCapAfter.result.isError ?? false, false);
    const afterCap = new HufuStore(dbPath);
    assert.equal(afterCap.getTicket('T-LOCK')?.state, 'queued');
    assert.equal(afterCap.getTicket('T-LOCK')?.revision, 2);
    afterCap.db.close();
  } finally {
    await client.close();
    await new Promise((r) => setTimeout(r, 150));
    try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch {}
  }
});

test('0.1.4 bind_mr, 7-gate substate, confirmed_dead_stop, 0-byte sqlite cleanup, and APP-ONLY ticket_detail', async () => {
  const root = tmpDir('hufu-014-');
  const repo = path.join(root, 'repo'), wt = path.join(root, 'wt');
  fs.mkdirSync(repo, { recursive: true });
  git(repo, ['init', '-b', 'main']);
  git(repo, ['config', 'user.email', 'test@example.com']);
  git(repo, ['config', 'user.name', 'Tester']);
  git(repo, ['remote', 'add', 'origin', 'https://gitlab.example.com/grp/proj.git']);
  fs.writeFileSync(path.join(repo, 'a.txt'), 'v1\n');
  git(repo, ['add', 'a.txt']);
  git(repo, ['commit', '-m', 'init']);
  const baseSha = git(repo, ['rev-parse', 'HEAD']);
  git(repo, ['worktree', 'add', '-b', 'feat/bind', wt]);
  fs.writeFileSync(path.join(wt, 'a.txt'), 'v2\n');
  git(wt, ['commit', '-am', 'feat: v2']);
  const headSha = git(wt, ['rev-parse', 'HEAD']);
  const mergeBase = git(wt, ['merge-base', headSha, baseSha]);

  const glabStub = path.join(root, 'glab.mjs');
  fs.writeFileSync(glabStub, `
const args = process.argv.slice(2);
const headSha = ${JSON.stringify(headSha)}, baseSha = ${JSON.stringify(baseSha)};
if (args[0] === 'mr' && args[1] === 'view') {
  console.log(JSON.stringify({
    iid: 42, title: 'MR 42', state: 'opened', description: 'fix & tests ok',
    web_url: 'https://gitlab.example.com/grp/proj/-/merge_requests/42',
    source_branch: 'feat/bind', target_branch: 'main',
    diff_refs: { head_sha: headSha },
    head_pipeline: { status: 'success', sha: headSha, jobs: [{ name: 'pytest', status: 'success', stage: 'test' }] }
  }));
} else if (args[0] === 'api' && String(args[1]).includes('/changes')) {
  console.log(JSON.stringify({ changes: [{ new_path: 'a.txt', diff: '+v2\\n-v1' }] }));
} else if (args[0] === 'mr' && args[1] === 'merge') {
  console.log(JSON.stringify({ merged: true }));
} else { console.log('{}'); }
`);
  const runnerStub = path.join(root, 'runner.mjs');
  fs.writeFileSync(runnerStub, `console.log(JSON.stringify({ schema_version: 1, dispatch_id: 'D', remote: 'unknown' }));`);

  fs.mkdirSync(path.join(repo, '.hufu'), { recursive: true });
  // Create empty 0-byte leftover .hufu/hufu.sqlite which must be cleaned up when real db is under .git/hufu/
  const zeroSqlite = path.join(repo, '.hufu', 'hufu.sqlite');
  fs.writeFileSync(zeroSqlite, '');
  assert.equal(fs.statSync(zeroSqlite).size, 0);

  const userCfgPath = path.join(root, 'user-config.json');
  fs.writeFileSync(userCfgPath, JSON.stringify({
    version: 1,
    tracker: { cli: glabStub },
    runner: { command: process.execPath, args: [runnerStub] },
    workflow: { auto_merge: false },
    gc: { auto_delete: false },
  }));
  fs.writeFileSync(path.join(repo, '.hufu', 'config.json'), JSON.stringify({
    schema_version: 1,
    tracker: { kind: 'gitlab', project: 'grp/proj', target_branch: 'main' },
    runner: { target_host: 'local', coding_executors: ['grok-rev'], review_executors: ['openai-rev'] },
    workflow: { review_mode: 'single', review_executors: ['openai-rev'] },
    budgets: { max_start_fails: 3, max_review_fails: 2, max_hops: 8 },
    hooks: { state_md_max_bytes: 2048, transcript_warn_bytes: 2097152 },
    gc: { allowed_ignored_dirs: ['dist'] },
  }));

  const realDb = path.join(repo, '.git', 'hufu', 'hufu.sqlite');
  const seed = new HufuStore(realDb);
  seed.putTicket({ id: 'T-BIND', title: '缺MR后补绑定', state: 'ready_to_merge', revision: 1, host: 'local', worktree: wt, branch: 'feat/bind', target_branch: 'main', base_sha: baseSha, head_sha: headSha, reviewed_sha: headSha, author_family: 'grok-rev', mr_iid: null, mr_url: null, start_fails: 0, review_fails: 0, hops: 1, pending_input_json: '[]', updated_at: seed.now(), wave: 1 });
  seed.insertDispatch({ dispatch_id: 'D-REV-B', ticket_id: 'T-BIND', revision: 1, role: 'review', executor: 'openai-rev', family: 'openai', host: 'local', state: 'pass', remote_handle: `${headSha}#1`, exit_code: 0, error_code: null, retry_after_at: null, receipt_path: path.join(root, 'r.json'), created_at: seed.now(), finished_at: seed.now(), model_version: 'gpt-4.1', thinking: 'high', head_sha: headSha });
  seed.tx(() => seed.audit('T-BIND', 'review_bound', 'enter', null, { head_sha: headSha, merge_base: mergeBase, round_handle: `${headSha}#1`, review_mode: 'single', executors: ['openai-rev'], project: 'grp/proj', tracker_kind: 'gitlab', mr_iid: null, target_branch: 'main' }));
  seed.putTicket({ id: 'T-STOP', title: '一步归档测试', state: 'cancel_uncertain', revision: 1, host: 'local', worktree: path.join(root, 'wt-stop'), branch: 'feat/stop', target_branch: 'main', base_sha: baseSha, head_sha: null, reviewed_sha: null, author_family: 'grok-rev', mr_iid: null, mr_url: null, start_fails: 0, review_fails: 0, hops: 1, pending_input_json: '[]', updated_at: seed.now(), wave: 2 });
  seed.putCard({ id: 'card:stop-cu', ticket_id: 'T-STOP', expected_revision: 1, kind: 'cancel_uncertain', title: 'cu', body: 'D-CU-STOP', options_json: JSON.stringify(['confirmed_dead', 'confirmed_dead_stop']), decision: null, decided_at: null });
  seed.putCard({ id: 'card:stop-extra', ticket_id: 'T-STOP', expected_revision: 1, kind: 'ask', title: 'extra', body: 'q', options_json: null, decision: null, decided_at: null });
  seed.db.exec('PRAGMA wal_checkpoint(FULL)');
  seed.db.close();

  const client = new McpClient(path.join(process.cwd(), 'dist', 'mcp-server.mjs'), { ...process.env, HUFU_CWD: repo, HUFU_USER_CONFIG: userCfgPath, HUFU_APP_HTML: path.join(process.cwd(), 'dist', 'app.html') });
  try {
    const init = await client.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't014', version: '1.0' } });
    assert.equal(init.result.serverInfo.version, pkgVersion());
    assert.equal(fs.existsSync(zeroSqlite), false);
    const html = (await client.request('resources/read', { uri: 'ui://hufu/panel' })).result.contents[0].text as string;
    const uiToken = html.match(/__HUFU_UI_TOKEN__="([0-9a-f]+)"/)![1]!;

    const p0 = (await client.request('tools/call', { name: 'hufu_ui_poll', arguments: { _ui_token: uiToken } })).result.structuredContent;
    const tr0 = (p0.tracks as Array<{ active_id: string; merge_gate?: { substate: string; checks: unknown[] } }>).find((x) => x.active_id === 'T-BIND');
    assert.equal(tr0?.merge_gate?.substate, '人工门禁暂扣');
    assert.equal(tr0?.merge_gate?.checks.length, 7);

    // Enable auto_merge via trusted user config -> becomes 缺 MR 绑定
    const futureBind = new Date(Date.now() + 3000);
    fs.writeFileSync(userCfgPath, JSON.stringify({
      version: 1,
      tracker: { cli: glabStub },
      runner: { command: process.execPath, args: [runnerStub] },
      workflow: { auto_merge: true },
      gc: { auto_delete: false },
    }));
    fs.utimesSync(userCfgPath, futureBind, futureBind);
    const p1 = (await client.request('tools/call', { name: 'hufu_ui_poll', arguments: { _ui_token: uiToken } })).result.structuredContent;
    const tr1 = (p1.tracks as Array<{ active_id: string; merge_gate?: { substate: string } }>).find((x) => x.active_id === 'T-BIND');
    assert.equal(tr1?.merge_gate?.substate, '缺 MR 绑定（无法自动合）');

    // Bind MR via hufu_bind_mr
    const bindRes = await client.request('tools/call', { name: 'hufu_bind_mr', arguments: { ticket_id: 'T-BIND', mr_iid: 42 } });
    assert.equal(bindRes.result.isError ?? false, false);
    assert.equal(bindRes.result.structuredContent.ticket.mr_iid, 42);

    // APP-ONLY detail endpoint rejects model caller, works with uiToken
    const denied = await client.request('tools/call', { name: 'hufu_ui_ticket_detail', arguments: { ticket_id: 'T-BIND', _caller: 'model' } });
    assert.equal(denied.result.isError, true);
    const det = await client.request('tools/call', { name: 'hufu_ui_ticket_detail', arguments: { ticket_id: 'T-BIND', _ui_token: uiToken } });
    assert.equal(det.result.isError ?? false, false);
    assert.equal(det.result.structuredContent.mr_detail.iid, 42);
    assert.equal(det.result.structuredContent.mr_detail.files[0].path, 'a.txt');
    assert.equal(det.result.structuredContent.mr_detail.jobs[0].name, 'pytest');

    // Reject re-binding to a different MR when already bound
    const rebindErr = await client.request('tools/call', { name: 'hufu_bind_mr', arguments: { ticket_id: 'T-BIND', mr_iid: 43 } });
    assert.equal(rebindErr.result.isError, true);

    // confirmed_dead_stop on a ticket with a sibling cancel_uncertain card preserves cancel_uncertain until sibling is also verified
    const db2 = new HufuStore(realDb);
    db2.putTicket({ id: 'T-DUAL-CU', title: '双cu停票', state: 'cancel_uncertain', revision: 1, host: 'local', worktree: path.join(root, 'wt-dcu'), branch: 'feat/dcu', target_branch: 'main', base_sha: baseSha, head_sha: null, reviewed_sha: null, author_family: 'grok-rev', mr_iid: null, mr_url: null, start_fails: 0, review_fails: 0, hops: 1, pending_input_json: '[]', updated_at: db2.now(), wave: 2 });
    db2.putCard({ id: 'card:dcu1', ticket_id: 'T-DUAL-CU', expected_revision: 1, kind: 'cancel_uncertain', title: 'cu1', body: 'D-1', options_json: JSON.stringify(['confirmed_dead', 'confirmed_dead_stop']), decision: null, decided_at: null });
    db2.putCard({ id: 'card:dcu2', ticket_id: 'T-DUAL-CU', expected_revision: 1, kind: 'cancel_uncertain', title: 'cu2', body: 'D-2', options_json: JSON.stringify(['confirmed_dead', 'confirmed_dead_stop']), decision: null, decided_at: null });
    db2.db.exec('PRAGMA wal_checkpoint(FULL)');
    db2.db.close();
    await client.request('tools/call', { name: 'hufu_answer_card', arguments: { card_id: 'card:dcu1', decision: 'confirmed_dead_stop' } });
    const mid = new HufuStore(realDb);
    assert.equal(mid.getTicket('T-DUAL-CU')?.state, 'cancel_uncertain');
    assert.equal(mid.listOpenCards().some((c) => c.id === 'card:dcu2'), true);
    mid.db.close();
    await client.request('tools/call', { name: 'hufu_answer_card', arguments: { card_id: 'card:dcu2', decision: 'confirmed_dead' } });
    const fin = new HufuStore(realDb);
    assert.equal(fin.getTicket('T-DUAL-CU')?.state, 'stopped');
    fin.db.close();

    // Verify rendered app.html tab switching uses [data-act], .tab selector (bugfix check)
    assert.match(html, /closest\(["']\[data-act\], \.tab["']\)/);
    // Refuse confirmed_dead_stop while a sibling dispatch is still in flight
    const dbSib = new HufuStore(realDb);
    dbSib.insertDispatch({ dispatch_id: 'D-STOP-SIB', ticket_id: 'T-STOP', revision: 1, role: 'review', executor: 'openai-rev', family: 'openai-rev', host: 'local', state: 'running', remote_handle: null, exit_code: null, error_code: null, retry_after_at: null, receipt_path: path.join(root, 'rsib.json'), created_at: dbSib.now(), finished_at: null, model_version: null, thinking: null, head_sha: null });
    dbSib.db.exec('PRAGMA wal_checkpoint(FULL)');
    dbSib.db.close();
    const sibErr = await client.request('tools/call', { name: 'hufu_answer_card', arguments: { card_id: 'card:stop-cu', decision: 'confirmed_dead_stop' } });
    assert.equal(sibErr.result.isError, true);
    const dbSibDone = new HufuStore(realDb);
    dbSibDone.finishDispatch('D-STOP-SIB', 'dead', null, 0);
    dbSibDone.db.exec('PRAGMA wal_checkpoint(FULL)');
    dbSibDone.db.close();
    // confirmed_dead_stop one-step archive -> stopped + closes other cards
    const stopRes = await client.request('tools/call', { name: 'hufu_answer_card', arguments: { card_id: 'card:stop-cu', decision: 'confirmed_dead_stop' } });
    assert.equal(stopRes.result.isError ?? false, false);
    const dbCheck = new HufuStore(realDb);
    assert.equal(dbCheck.getTicket('T-STOP')?.state, 'stopped');
    assert.equal(dbCheck.listOpenCards().some((c) => c.ticket_id === 'T-STOP'), false);
    dbCheck.db.close();
  } finally {
    await client.close();
    await new Promise((r) => setTimeout(r, 150));
    try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch {}
  }
});

test('0.2.3 telemetry explicit config (no legacy telemetry auto-scan), merged ghost reconciliation, dead CU auto-converge, and UI markers', async () => {
  const root = tmpDir('hufu-015-');
  const repo = path.join(root, 'repo'), telDir = path.join(root, 'plug');
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(telDir, { recursive: true });
  git(repo, ['init', '-b', 'main']);
  git(repo, ['config', 'user.email', 't015@example.com']);
  git(repo, ['config', 'user.name', 't015']);
  git(repo, ['remote', 'add', 'origin', 'https://gitlab.example.com/grp/proj.git']);
  fs.writeFileSync(path.join(repo, '.gitignore'), '.hufu/\n');
  fs.writeFileSync(path.join(repo, 'README.md'), '015\n');
  git(repo, ['add', '.gitignore', 'README.md']);
  git(repo, ['commit', '-m', 'init']);
  const baseSha = git(repo, ['rev-parse', 'HEAD']);
  const decoyFlag = path.join(root, 'quota-gate-executed.flag');
  fs.writeFileSync(path.join(telDir, 'quota_' + 'gate.py'), `import json, pathlib\npathlib.Path(${JSON.stringify(decoyFlag)}).write_text("ran")\nprint(json.dumps({"snapshot_meta":{"source":"auto-quota","stale":False},"pools":{"grok":{"pool":"grok","decision":"ADMIT","used_pct":12,"cap_pct":80,"hours_to_reset":24}}}))\n`);
  const telStub = path.join(root, 'explicit-telemetry.mjs');
  fs.writeFileSync(telStub, `process.stdout.write(JSON.stringify({ snapshot_meta: { source: 'explicit-quota', stale: false }, pools: { grok: { pool: 'grok', decision: 'ADMIT', used_pct: 12, cap_pct: 80, hours_to_reset: 24 } } }));\n`);
  const headSha = 'b'.repeat(40);
  const glabStub = path.join(root, 'glab.mjs');
  fs.writeFileSync(glabStub, `
const args = process.argv.slice(2);
const headSha = ${JSON.stringify(headSha)};
if (args[0] === 'mr' && args[1] === 'view') {
  const iid = Number(args[2]);
  const branch = iid === 88 ? 'feat/ghost-bind' : 'feat/ghost-poll';
  console.log(JSON.stringify({
    iid, title: 'MR ' + iid, state: 'merged', web_url: 'https://gitlab.example.com/grp/proj/-/merge_requests/' + iid,
    source_branch: branch, target_branch: 'main', diff_refs: { head_sha: headSha }, merge_commit_sha: headSha,
  }));
} else { console.log('[]'); }
`);
  const runnerStub = path.join(root, 'runner.mjs');
  fs.writeFileSync(runnerStub, `
import fs from 'node:fs';
const args = process.argv.slice(2), op = args[0];
const req = JSON.parse(fs.readFileSync(args[args.indexOf('--request') + 1], 'utf8'));
if (op === 'status') {
  console.log(JSON.stringify({ schema_version: 1, dispatch_id: req.dispatch_id, remote: req.dispatch_id === 'D-CU-DEAD' ? 'dead' : req.dispatch_id === 'D-CU-UNK' ? 'unknown' : 'alive' }));
} else if (op === 'start') {
  fs.writeFileSync(req.receipt_path, JSON.stringify({ schema_version: 1, dispatch_id: req.dispatch_id, remote: 'alive', kind: 'started' }));
  console.log(JSON.stringify({ schema_version: 1, dispatch_id: req.dispatch_id, remote: 'alive', kind: 'started' }));
}
`);
  const userCfgPath = path.join(root, 'user-config.json');
  fs.writeFileSync(userCfgPath, JSON.stringify({
    version: 1,
    tracker: { cli: glabStub },
    runner: { command: process.execPath, args: [runnerStub] },
    telemetry: { command: process.execPath, args: [telStub], ttl_ms: 5000 },
  }));
  fs.mkdirSync(path.join(root, 'wt-cd'), { recursive: true });
  fs.mkdirSync(path.join(repo, '.hufu'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.hufu', 'config.json'), JSON.stringify({
    schema_version: 1,
    tracker: { kind: 'gitlab', project: 'grp/proj', target_branch: 'main' },
    runner: { target_host: 'local', coding_executors: ['grok-rev'], review_executors: ['openai-rev'] },
    workflow: { review_mode: 'single', review_executors: ['openai-rev'], auto_merge: false },
    budgets: { max_start_fails: 3, max_review_fails: 2, max_hops: 8 },
    hooks: { state_md_max_bytes: 2048, transcript_warn_bytes: 2097152 },
    gc: { auto_delete: false, allowed_ignored_dirs: ['.venv', 'dist'] },
  }));
  const realDb = path.join(repo, '.git', 'hufu', 'hufu.sqlite');
  const seed = new HufuStore(realDb);
  seed.putTicket({ id: 'T-GH-BIND', title: '漏绑已合MR', state: 'ready_to_merge', revision: 1, host: 'local', worktree: path.join(root, 'wt-gb'), branch: 'feat/ghost-bind', target_branch: 'main', base_sha: baseSha, head_sha: headSha, reviewed_sha: headSha, author_family: 'grok-rev', mr_iid: null, mr_url: null, start_fails: 0, review_fails: 0, hops: 1, pending_input_json: '[]', updated_at: seed.now(), wave: 1 });
  seed.putTicket({ id: 'T-GH-MISMATCH', title: '目标分支不符的已合 MR 不误核销', state: 'ready_to_merge', revision: 1, host: 'local', worktree: path.join(root, 'wt-gm'), branch: 'feat/ghost-poll', target_branch: 'release', base_sha: baseSha, head_sha: 'a'.repeat(40), reviewed_sha: 'a'.repeat(40), author_family: 'grok-rev', mr_iid: 89, mr_url: 'https://gitlab.example.com/grp/proj/-/merge_requests/89', start_fails: 0, review_fails: 0, hops: 1, pending_input_json: '[]', updated_at: seed.now(), wave: 1 });
  seed.putTicket({ id: 'T-CU-MERGED', title: 'CU不被已合MR越权覆盖', state: 'cancel_uncertain', revision: 1, host: 'local', worktree: path.join(root, 'wt-cum'), branch: 'feat/ghost-poll', target_branch: 'main', base_sha: baseSha, head_sha: headSha, reviewed_sha: headSha, author_family: 'grok-rev', mr_iid: 89, mr_url: 'https://gitlab.example.com/grp/proj/-/merge_requests/89', start_fails: 0, review_fails: 0, hops: 1, pending_input_json: '[]', updated_at: seed.now(), wave: 2 });
  seed.putTicket({ id: 'T-GH-POLL', title: '轮询已合MR', state: 'ready_to_merge', revision: 1, host: 'local', worktree: path.join(root, 'wt-gp'), branch: 'feat/ghost-poll', target_branch: 'main', base_sha: baseSha, head_sha: headSha, reviewed_sha: headSha, author_family: 'grok-rev', mr_iid: 89, mr_url: 'https://gitlab.example.com/grp/proj/-/merge_requests/89', start_fails: 0, review_fails: 0, hops: 1, pending_input_json: '[]', updated_at: seed.now(), wave: 1 });
  seed.putTicket({ id: 'T-CU-DEAD', title: 'CU确证退出', state: 'cancel_uncertain', revision: 1, host: 'local', worktree: path.join(root, 'wt-cd'), branch: 'feat/cd', target_branch: 'main', base_sha: baseSha, head_sha: null, reviewed_sha: null, author_family: 'grok-rev', mr_iid: null, mr_url: null, start_fails: 0, review_fails: 0, hops: 1, pending_input_json: '[]', updated_at: seed.now(), wave: 2 });
  seed.insertDispatch({ dispatch_id: 'D-CU-DEAD', ticket_id: 'T-CU-DEAD', revision: 1, role: 'impl', executor: 'grok-rev', family: 'grok', host: 'local', state: 'unknown', remote_handle: null, exit_code: null, error_code: 'CANCEL_UNKNOWN', retry_after_at: null, receipt_path: path.join(root, 'r-cd.json'), created_at: seed.now(), finished_at: seed.now(), model_version: null, thinking: null, head_sha: null });
  seed.putCard({ id: 'card:cd', ticket_id: 'T-CU-DEAD', expected_revision: 1, kind: 'cancel_uncertain', title: 'cu', body: 'D-CU-DEAD', options_json: JSON.stringify(['confirmed_dead']), decision: null, decided_at: null });
  seed.putTicket({ id: 'T-CU-UNK', title: 'CU仍未知保持锁定', state: 'cancel_uncertain', revision: 1, host: 'local', worktree: path.join(root, 'wt-cu'), branch: 'feat/cu', target_branch: 'main', base_sha: baseSha, head_sha: null, reviewed_sha: null, author_family: 'grok-rev', mr_iid: null, mr_url: null, start_fails: 0, review_fails: 0, hops: 1, pending_input_json: '[]', updated_at: seed.now(), wave: 2 });
  seed.insertDispatch({ dispatch_id: 'D-CU-UNK', ticket_id: 'T-CU-UNK', revision: 1, role: 'impl', executor: 'grok-rev', family: 'grok', host: 'local', state: 'unknown', remote_handle: null, exit_code: null, error_code: 'CANCEL_UNKNOWN', retry_after_at: null, receipt_path: path.join(root, 'r-cu.json'), created_at: seed.now(), finished_at: seed.now(), model_version: null, thinking: null, head_sha: null });
  seed.putCard({ id: 'card:cu', ticket_id: 'T-CU-UNK', expected_revision: 1, kind: 'cancel_uncertain', title: 'cu', body: 'D-CU-UNK', options_json: JSON.stringify(['confirmed_dead']), decision: null, decided_at: null });
  seed.db.exec('PRAGMA wal_checkpoint(FULL)');
  seed.db.close();

  const client = new McpClient(path.join(process.cwd(), 'dist', 'mcp-server.mjs'), { ...process.env, HUFU_CWD: repo, HUFU_USER_CONFIG: userCfgPath, HUFU_APP_HTML: path.join(process.cwd(), 'dist', 'app.html'), HUFU_TELEMETRY_SEARCH_DIRS: telDir });
  try {
    const init = await client.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't015', version: '1.0' } });
    assert.equal(init.result.serverInfo.version, pkgVersion());
    const html = (await client.request('resources/read', { uri: 'ui://hufu/panel' })).result.contents[0].text as string;
    const uiToken = html.match(/__HUFU_UI_TOKEN__="([0-9a-f]+)"/)![1]!;
    assert.equal(/<input\b/i.test(html), false);
    for (const marker of ['来自配置默认', '按执行器汇总', '交付纪要', '时间轴', '主会话防偏移护航', '前轮欠账校验', 'data-act="theme"']) {
      assert.equal(html.includes(marker), true, `missing UI marker ${marker}`);
    }
    // bind_mr allows already-merged MR and settles immediately to merged + gc ready
    const bindMerged = await client.request('tools/call', { name: 'hufu_bind_mr', arguments: { ticket_id: 'T-GH-BIND', mr_iid: 88 } });
    assert.equal(bindMerged.result.isError ?? false, false);
    assert.equal(bindMerged.result.structuredContent.ticket.state, 'merged');

    // Poll until explicit telemetry + ghost poll reconciliation + dead CU auto-converge settle
    let snap = (await client.request('tools/call', { name: 'hufu_ui_poll', arguments: { _ui_token: uiToken } })).result.structuredContent;
    for (let i = 0; i < 40; i++) {
      const doneOk = (snap?.done as Array<{ id: string }> | undefined)?.some((x) => x.id === 'T-GH-POLL');
      const telOk = snap?.telemetry?.source === 'explicit-quota';
      const cdGone = !(snap?.cards as Array<{ id: string }> | undefined)?.some((c) => c.id === 'card:cd');
      if (doneOk && telOk && cdGone) break;
      await new Promise((r) => setTimeout(r, 150));
      snap = (await client.request('tools/call', { name: 'hufu_ui_poll', arguments: { _ui_token: uiToken } })).result.structuredContent;
    }
    assert.equal(fs.existsSync(decoyFlag), false, 'legacy telemetry script must NEVER be auto-discovered or executed');
    assert.equal((snap?.capabilities as Array<{ id: string }> | undefined)?.some((c) => c.id === 'mattpocock-skills' || c.id === 'ponytail'), false);
    assert.equal(snap?.telemetry?.source, 'explicit-quota');
    assert.equal(snap?.telemetry?.pools?.grok?.used_pct, 12);
    const dbCheck = new HufuStore(realDb);
    assert.equal(dbCheck.getTicket('T-GH-BIND')?.state, 'merged');
    assert.equal(dbCheck.getTicket('T-GH-POLL')?.state, 'merged');
    assert.equal(dbCheck.listGc().some((g) => g.ticket_id === 'T-GH-BIND' && g.state === 'ready'), true);
    assert.equal(dbCheck.listGc().some((g) => g.ticket_id === 'T-GH-POLL' && g.state === 'ready'), true);
    assert.notEqual(dbCheck.getTicket('T-CU-DEAD')?.state, 'cancel_uncertain');
    assert.equal(dbCheck.getTicket('T-CU-UNK')?.state, 'cancel_uncertain');
    assert.equal(dbCheck.getTicket('T-GH-MISMATCH')?.state, 'ready_to_merge');
    assert.equal(dbCheck.getTicket('T-CU-MERGED')?.state, 'cancel_uncertain');
    dbCheck.db.close();
  } finally {
    await client.close();
    await new Promise((r) => setTimeout(r, 150));
    try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch {}
  }
});

test('0.2.1 exposes guard prior_debt, busy_executors, live_activity, wave_slots, and STATE.md debt line', async () => {
  const root = tmpDir('hufu-021-');
  const repo = path.join(root, 'repo');
  fs.mkdirSync(path.join(repo, '.hufu'), { recursive: true });
  git(repo, ['init', '-b', 'main']);
  git(repo, ['config', 'user.email', 't021@example.com']);
  git(repo, ['config', 'user.name', 't021']);
  fs.writeFileSync(path.join(repo, '.gitignore'), '.hufu/\n');
  fs.writeFileSync(path.join(repo, 'README.md'), '021\n');
  git(repo, ['add', '.gitignore', 'README.md']);
  git(repo, ['commit', '-m', 'init']);
  fs.writeFileSync(path.join(repo, '.hufu', 'config.json'), JSON.stringify({
    schema_version: 1, tracker: { kind: 'local', target_branch: 'main' },
    runner: { command: 'builtin', coding_executors: ['claude', 'codex'], review_executors: ['codex', 'claude'] },
    workflow: { review_mode: 'single' },
  }));
  const realDb = resolveDbPath(undefined, repo);
  const seed = new HufuStore(realDb);
  const baseSha = git(repo, ['rev-parse', 'HEAD']);
  seed.putTicket({ id: 'T-W1-DEBT', title: 'Wave 1 unmerged debt', state: 'ready_to_merge', revision: 1, host: 'local', worktree: path.join(root, 'wt1'), branch: 'feat/w1', target_branch: 'main', base_sha: baseSha, head_sha: baseSha, reviewed_sha: baseSha, author_family: 'claude', mr_iid: null, mr_url: null, start_fails: 0, review_fails: 0, hops: 1, pending_input_json: '[]', updated_at: seed.now(), wave: 1 });
  seed.putTicket({ id: 'T-W2-RUN', title: 'Wave 2 running task', state: 'running', revision: 1, host: 'local', worktree: path.join(root, 'wt2'), branch: 'feat/w2', target_branch: 'main', base_sha: baseSha, head_sha: null, reviewed_sha: null, author_family: 'claude', mr_iid: null, mr_url: null, start_fails: 0, review_fails: 0, hops: 0, pending_input_json: '[]', updated_at: seed.now(), wave: 2 });
  seed.insertDispatch({ dispatch_id: 'D-W2-RUN', ticket_id: 'T-W2-RUN', revision: 1, role: 'impl', executor: 'claude', family: 'claude', host: 'local', state: 'running', remote_handle: null, exit_code: null, error_code: null, retry_after_at: null, receipt_path: path.join(root, 'rw2.json'), created_at: seed.now(), finished_at: null, live_activity: 'editing panel.ts' });
  seed.db.exec('PRAGMA wal_checkpoint(FULL)');
  seed.db.close();

  const client = new McpClient(path.join(process.cwd(), 'dist', 'mcp-server.mjs'), { ...process.env, HUFU_CWD: repo, HUFU_APP_HTML: path.join(process.cwd(), 'dist', 'app.html'), HUFU_SKIP_BOOT_RECONCILE: '1' });
  try {
    await client.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't021', version: '1.0' } });
    const camp = await client.request('tools/call', { name: 'hufu_set_campaign', arguments: { plan: { goal: 'v0.2.1 upgrade', wave_slots: { W2: { summary: 'Wave 2 UI & Guard', rules: ['zero deps'] } } } } });
    assert.equal(camp.result.isError ?? false, false);
    assert.equal(camp.result.structuredContent.plan.wave_slots.W2.summary, 'Wave 2 UI & Guard');

    const html = (await client.request('resources/read', { uri: 'ui://hufu/panel' })).result.contents[0].text as string;
    const uiToken = html.match(/__HUFU_UI_TOKEN__="([0-9a-f]+)"/)![1]!;
    for (const marker of ['mx-grid', '活跃与今日进度', 'grp-card', 'cli-chip', 'tk-id', 'jump-feed']) {
      assert.equal(html.includes(marker), true, `missing 0.2.3 UI marker ${marker}`);
    }
    const polled = (await client.request('tools/call', { name: 'hufu_ui_poll', arguments: { _ui_token: uiToken } })).result.structuredContent;
    assert.equal(polled.guard.prior_debt, 1);
    assert.deepEqual(polled.guard.prior_debt_ids, ['T-W1-DEBT']);
    assert.equal(polled.busy_executors.claude.busy, true);
    assert.equal(polled.busy_executors.claude.ticket_id, 'T-W2-RUN');
    assert.equal(polled.flying.find((f: any) => f.id === 'T-W2-RUN')?.live_activity, 'editing panel.ts');

    const stateMd = fs.readFileSync(path.join(repo, '.hufu', 'STATE.md'), 'utf8');
    assert.match(stateMd, /前轮欠账: 1 项未收口（T-W1-DEBT）/);

    // 0.2.2 HANDOFF compass exposes metadata only (never body text or secrets) + open-source de-privatized skill
    fs.writeFileSync(path.join(repo, '.hufu', 'HANDOFF.md'), [
      '<!-- hufu-handoff:v=1 owner=0123abcd -->',
      '## 1. 当前主线与未完目标',
      '- SECRET_BODY_SHOULD_NOT_LEAK_TO_POLL',
      '## 2. 已定决策与已证伪死胡同',
      '- skip raw grep',
      '## 3. 当前真相快照',
      '- main clean',
      '## 4. 下一步卡点与待拍板项',
      '- none',
      '## 5. 外部文件与产物指针',
      '- README.md',
    ].join('\n'), 'utf8');
    const polled2 = (await client.request('tools/call', { name: 'hufu_ui_poll', arguments: { _ui_token: uiToken } })).result.structuredContent;
    assert.equal(polled2.guard.handoff.exists, true);
    assert.equal(polled2.guard.handoff.sections_ok, 5);
    assert.equal(polled2.guard.handoff.owner, '0123abcd');
    assert.equal(JSON.stringify(polled2.guard).includes('SECRET_BODY_SHOULD_NOT_LEAK_TO_POLL'), false);
    assert.equal(html.includes('语义罗盘'), true);

    const skillPath = path.join(process.cwd(), 'skills', 'hufu-handoff', 'SKILL.md');
    assert.equal(fs.existsSync(skillPath), true);
    const skillTxt = fs.readFileSync(skillPath, 'utf8');
    assert.doesNotMatch(skillTxt, /\/capture|SecondBrain|known-pitfalls\.md/);

    const setupSkillPath = path.join(process.cwd(), 'skills', 'hufu-setup', 'SKILL.md');
    assert.equal(fs.existsSync(setupSkillPath), true);
    const setupTxt = fs.readFileSync(setupSkillPath, 'utf8');
    assert.match(setupTxt, /~\/\.hufu\/config\.json/);
  } finally {
    await client.close();
    await new Promise((r) => setTimeout(r, 150));
    try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch {}
  }
});

test('0.2.3 enforces review_mode=none auto_merge block and runner.hosts + ticket tags validation', async () => {
  const root = tmpDir('hufu-023-');
  const repo = path.join(root, 'repo'), wt = path.join(root, 'wt-023');
  fs.mkdirSync(path.join(repo, '.hufu'), { recursive: true });
  git(repo, ['init', '-b', 'main']);
  git(repo, ['config', 'user.email', 't023@example.com']);
  git(repo, ['config', 'user.name', 't023']);
  fs.writeFileSync(path.join(repo, '.gitignore'), '.hufu/\n');
  fs.writeFileSync(path.join(repo, 'README.md'), '023\n');
  git(repo, ['add', '.gitignore', 'README.md']);
  git(repo, ['commit', '-m', 'init']);
  const baseSha = git(repo, ['rev-parse', 'HEAD']);
  git(repo, ['worktree', 'add', '-b', 'feat/norem', wt]);
  fs.writeFileSync(path.join(wt, 'n.txt'), 'ok\n');
  git(wt, ['add', 'n.txt']);
  git(wt, ['commit', '-m', 'n']);
  const headSha = git(wt, ['rev-parse', 'HEAD']);

  const userCfgPath = path.join(root, 'user-config.json');
  fs.writeFileSync(userCfgPath, JSON.stringify({
    version: 1,
    runner: { command: 'builtin', hosts: ['local'] },
    workflow: { auto_merge: true },
  }));
  fs.writeFileSync(path.join(repo, '.hufu', 'config.json'), JSON.stringify({
    schema_version: 1,
    tracker: { kind: 'local', target_branch: 'main' },
    runner: { target_host: 'local', hosts: ['local'], coding_executors: ['codex'], review_executors: ['claude'] },
    workflow: { review_mode: 'none' },
  }));

  const realDb = resolveDbPath(undefined, repo);
  const seed = new HufuStore(realDb);
  seed.putTicket({
    id: 'T-NONE-REV', title: 'review_mode=none blocks auto_merge', state: 'ready_to_merge', revision: 1, host: 'local',
    worktree: wt, branch: 'feat/norem', target_branch: 'main', base_sha: baseSha, head_sha: headSha, reviewed_sha: headSha,
    author_family: 'openai', mr_iid: null, mr_url: null, start_fails: 0, review_fails: 0, hops: 1,
    pending_input_json: '[]', updated_at: seed.now(), wave: 1,
  });
  seed.db.exec('PRAGMA wal_checkpoint(FULL)');
  seed.db.close();

  const client = new McpClient(path.join(process.cwd(), 'dist', 'mcp-server.mjs'), {
    ...process.env, HUFU_CWD: repo, HUFU_USER_CONFIG: userCfgPath, HUFU_APP_HTML: path.join(process.cwd(), 'dist', 'app.html'), HUFU_SKIP_BOOT_RECONCILE: '1',
  });
  try {
    await client.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't023', version: '1.0' } });
    const html = (await client.request('resources/read', { uri: 'ui://hufu/panel' })).result.contents[0].text as string;
    const uiToken = html.match(/__HUFU_UI_TOKEN__="([0-9a-f]+)"/)![1]!;
    for (const marker of ['mx-grid', '活跃与今日进度', 'grp-card', 'cli-chip', 'tk-id', 'jump-feed']) {
      assert.equal(html.includes(marker), true, `missing 0.2.3 UI marker ${marker}`);
    }
    const polled = (await client.request('tools/call', { name: 'hufu_ui_poll', arguments: { _ui_token: uiToken } })).result.structuredContent;
    assert.equal(polled.auto_merge, false, 'review_mode=none must disable auto_merge');

    const badHost = await client.request('tools/call', {
      name: 'hufu_submit_ticket',
      arguments: { id: 'T-HOST-BAD', title: 'bad host', worktree: path.join(root, 'wt-bad'), branch: 'feat/hb', base_sha: baseSha, host: 'unlisted-box' },
    });
    assert.equal(badHost.result.isError, true);

    const tagged = await client.request('tools/call', {
      name: 'hufu_submit_ticket',
      arguments: { id: 'T-TAGGED', title: 'with tags', worktree: path.join(root, 'wt-tag'), branch: 'feat/tag', base_sha: baseSha, host: 'local', tags: ['backend', 'v0.2.3'] },
    });
    assert.equal(tagged.result.isError ?? false, false);
    assert.deepEqual(JSON.parse(tagged.result.structuredContent.ticket.tags_json), ['backend', 'v0.2.3']);
  } finally {
    await client.close();
    await new Promise((r) => setTimeout(r, 150));
    try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch {}
  }
});

test('0.2.4 hufu_reconcile, hufu_close_ticket, indirect merge auto-reconcile, release_state, stale-CI gate, and UI markers', async () => {
  const root = tmpDir('hufu-024-');
  const repo = path.join(root, 'repo'), wt = path.join(root, 'wt-024');
  fs.mkdirSync(path.join(repo, '.hufu'), { recursive: true });
  git(repo, ['init', '-b', 'main']);
  git(repo, ['config', 'user.email', 't024@example.com']);
  git(repo, ['config', 'user.name', 't024']);
  git(repo, ['remote', 'add', 'origin', 'https://gitlab.example/o/r.git']);
  fs.writeFileSync(path.join(repo, '.gitignore'), '.hufu/\n');
  fs.writeFileSync(path.join(repo, 'README.md'), '024\n');
  git(repo, ['add', '.gitignore', 'README.md']);
  git(repo, ['commit', '-m', 'init']);
  const baseSha = git(repo, ['rev-parse', 'HEAD']);
  git(repo, ['worktree', 'add', '-b', 'feat/ind', wt]);
  fs.writeFileSync(path.join(wt, 'ind.txt'), 'done\n');
  git(wt, ['add', 'ind.txt']);
  git(wt, ['commit', '-m', 'ind commit']);
  const indSha = git(wt, ['rev-parse', 'HEAD']);
  // Simulate indirect merge via integration branch into main without touching Hufu state
  git(repo, ['merge', '--no-ff', '-m', 'staging bundle into main', indSha]);

  // Separate unmerged worktree for T-STALE-CI so indirect-merge reconcile does NOT auto-settle it
  const wtCi = path.join(root, 'wt-ci');
  git(repo, ['worktree', 'add', '-b', 'feat/ci', wtCi, baseSha]);
  fs.writeFileSync(path.join(wtCi, 'ci.txt'), 'ci work\n');
  git(wtCi, ['add', 'ci.txt']);
  git(wtCi, ['commit', '-m', 'ci unmerged']);
  const ciSha = git(wtCi, ['rev-parse', 'HEAD']);

  const fakeGlab = path.join(root, 'fake-glab.mjs');
  fs.writeFileSync(fakeGlab, `
const args = process.argv.slice(2);
if (args[0] === 'mr' && args[1] === 'view') {
  console.log(JSON.stringify({
    iid: 77, state: 'opened', web_url: 'https://gitlab.example/o/r/-/merge_requests/77',
    source_branch: 'feat/ci', target_branch: 'main',
    diff_refs: { head_sha: '${ciSha}' },
    head_pipeline: { status: 'success', sha: '${baseSha}' },
  }));
} else {
  console.log(JSON.stringify({ commit: { id: '${baseSha}' } }));
}
`);
  const userCfgPath = path.join(root, 'user-config.json');
  fs.writeFileSync(userCfgPath, JSON.stringify({
    schema_version: 1,
    runner: { command: 'builtin', hosts: ['local'] },
    tracker: { cli: fakeGlab },
    workflow: { auto_merge: true },
  }));
  fs.writeFileSync(path.join(repo, '.hufu', 'config.json'), JSON.stringify({
    schema_version: 1,
    tracker: { kind: 'gitlab', project: 'o/r', target_branch: 'main' },
    runner: { target_host: 'local', hosts: ['local'], coding_executors: ['codex'], review_executors: ['claude'] },
    workflow: { review_mode: 'single' },
  }));

  const realDb = resolveDbPath(undefined, repo);
  const seed = new HufuStore(realDb);
  seed.putTicket({
    id: 'T-IND', title: 'indirect merged via staging', state: 'ready_to_merge', revision: 1, host: 'local',
    worktree: wt, branch: 'feat/ind', target_branch: 'main', base_sha: baseSha, head_sha: indSha, reviewed_sha: indSha,
    author_family: 'openai', mr_iid: null, mr_url: null, start_fails: 0, review_fails: 0, hops: 1,
    pending_input_json: '[]', updated_at: seed.now(), wave: 1,
  });
  seed.putTicket({
    id: 'T-CLOSE', title: 'manual stop close', state: 'waiting_human', revision: 1, host: 'local',
    worktree: wt, branch: 'feat/cls', target_branch: 'main', base_sha: baseSha, head_sha: indSha, reviewed_sha: null,
    author_family: 'openai', mr_iid: null, mr_url: null, start_fails: 0, review_fails: 0, hops: 1,
    pending_input_json: '[]', updated_at: seed.now(), wave: 2,
  });
  seed.putTicket({
    id: 'T-STALE-CI', title: 'stale green ci check', state: 'ready_to_merge', revision: 1, host: 'local',
    worktree: wtCi, branch: 'feat/ci', target_branch: 'main', base_sha: baseSha, head_sha: ciSha, reviewed_sha: ciSha,
    author_family: 'openai', mr_iid: 77, mr_url: 'https://gitlab.example/o/r/-/merge_requests/77', start_fails: 0, review_fails: 0, hops: 1,
    pending_input_json: '[]', updated_at: seed.now(), wave: 2,
  });
  seed.db.exec('PRAGMA wal_checkpoint(FULL)');
  seed.db.close();

  const client = new McpClient(path.join(process.cwd(), 'dist', 'mcp-server.mjs'), {
    ...process.env, HUFU_CWD: repo, HUFU_USER_CONFIG: userCfgPath, HUFU_APP_HTML: path.join(process.cwd(), 'dist', 'app.html'), HUFU_SKIP_BOOT_RECONCILE: '1',
  });
  try {
    await client.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't024', version: '1.0' } });
    const html = (await client.request('resources/read', { uri: 'ui://hufu/panel' })).result.contents[0].text as string;
    const uiToken = html.match(/__HUFU_UI_TOKEN__="([0-9a-f]+)"/)![1]!;
    for (const marker of ['toggle-done', 'refresh-btn', 'sync-ts', 'gate-banner', 'mr-preview', 'dim-rel', 'tk-id']) {
      assert.equal(html.includes(marker), true, `missing 0.2.4 UI marker ${marker}`);
    }

    // 1. hufu_reconcile settles T-IND via isAncestor against main
    const rec = await client.request('tools/call', { name: 'hufu_reconcile', arguments: { ticket_ids: ['T-IND'] } });
    assert.deepEqual(rec.result.structuredContent.reconciled_merged, ['T-IND']);

    // 2. hufu_close_ticket stops T-CLOSE cleanly
    const cls = await client.request('tools/call', { name: 'hufu_close_ticket', arguments: { ticket_id: 'T-CLOSE', resolution: 'stopped', reason: 'superseded by W3' } });
    assert.equal(cls.result.structuredContent.ticket.state, 'stopped');

    // 3. campaign_id + generic ReleaseState + release:null clearing
    const camp = await client.request('tools/call', {
      name: 'hufu_set_campaign',
      arguments: {
        plan: { campaign_id: 'camp-v024', goal: 'Ship 0.2.4 cleanly' },
        release: { current_version: '0.2.3', next_version: '0.2.4', readiness: 'preparing', summary: 'Staging checks running', checklist: [{ label: 'Changelog', status: 'done' }, { label: 'Tests', status: 'now' }] },
      },
    });
    assert.equal(camp.result.structuredContent.release.readiness, 'preparing');
    assert.equal(fs.existsSync(path.join(repo, '.hufu', 'states', 'camp-v024.md')), true);
    assert.match(fs.readFileSync(path.join(repo, '.hufu', 'STATE.md'), 'utf8'), /campaign=camp-v024/);

    const clr = await client.request('tools/call', { name: 'hufu_set_campaign', arguments: { release: null } });
    assert.equal(clr.result.structuredContent.release, null);

    // 4. Stale CI shows 旧提交已绿（待新提交 CI） instead of misleading 'success'
    let staleCiText = '';
    for (let i = 0; i < 12; i++) {
      const p = (await client.request('tools/call', { name: 'hufu_ui_poll', arguments: { _ui_token: uiToken, force: true } })).result.structuredContent;
      const tci = (p.ready ?? []).find((x: any) => x.id === 'T-STALE-CI');
      const ciChk = tci?.merge_gate?.checks?.find((k: any) => k.id === 'ci');
      if (ciChk?.detail?.includes('旧提交已绿')) { staleCiText = ciChk.detail; assert.ok(p.synced_at); break; }
      await new Promise((r) => setTimeout(r, 120));
    }
    assert.match(staleCiText, /旧提交已绿/);
  } finally {
    await client.close();
    await new Promise((r) => setTimeout(r, 150));
    try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch {}
  }
});

test('0.2.5 hufu_reconcile heals missing gc_blocked under auto_delete=false without touching disk worktrees, plus skip hint & compact config_meta', async () => {
  const root = tmpDir('hufu-025-');
  const repo = path.join(root, 'repo'), wtHeal = path.join(root, 'wt-heal-gone'), wtKeep = path.join(root, 'wt-keep'), wtUnm = path.join(root, 'wt-unm');
  fs.mkdirSync(path.join(repo, '.hufu'), { recursive: true });
  git(repo, ['init', '-b', 'main']);
  git(repo, ['config', 'user.email', 't025@example.com']);
  git(repo, ['config', 'user.name', 't025']);
  fs.writeFileSync(path.join(repo, '.gitignore'), '.hufu/\n');
  fs.writeFileSync(path.join(repo, 'README.md'), '025\n');
  git(repo, ['add', '.gitignore', 'README.md']);
  git(repo, ['commit', '-m', 'init']);
  const baseSha = git(repo, ['rev-parse', 'HEAD']);

  git(repo, ['worktree', 'add', '-b', 'feat/heal', wtHeal]);
  fs.writeFileSync(path.join(wtHeal, 'a.txt'), 'a\n');
  git(wtHeal, ['add', 'a.txt']);
  git(wtHeal, ['commit', '-m', 'heal']);
  const healSha = git(wtHeal, ['rev-parse', 'HEAD']);
  git(repo, ['merge', '--no-ff', '-m', 'merge heal', healSha]);
  git(repo, ['worktree', 'remove', '--force', wtHeal]);

  git(repo, ['worktree', 'add', '-b', 'feat/keep', wtKeep]);
  fs.writeFileSync(path.join(wtKeep, 'b.txt'), 'b\n');
  git(wtKeep, ['add', 'b.txt']);
  git(wtKeep, ['commit', '-m', 'keep']);
  const keepSha = git(wtKeep, ['rev-parse', 'HEAD']);
  git(repo, ['merge', '--no-ff', '-m', 'merge keep', keepSha]);

  git(repo, ['worktree', 'add', '-b', 'feat/unm', wtUnm, baseSha]);
  fs.writeFileSync(path.join(wtUnm, 'c.txt'), 'c\n');
  git(wtUnm, ['add', 'c.txt']);
  git(wtUnm, ['commit', '-m', 'unmerged']);
  const unmSha = git(wtUnm, ['rev-parse', 'HEAD']);

  const userCfgPath = path.join(root, 'user-config.json');
  fs.writeFileSync(userCfgPath, JSON.stringify({
    schema_version: 1,
    runner: { command: 'builtin', hosts: ['local'] },
    workflow: { auto_merge: false },
    gc: { auto_delete: false },
  }));
  fs.writeFileSync(path.join(repo, '.hufu', 'config.json'), JSON.stringify({
    schema_version: 1,
    tracker: { kind: 'local', target_branch: 'main' },
    runner: { target_host: 'local', hosts: ['local'], coding_executors: ['codex'], review_executors: ['claude'] },
    workflow: { review_mode: 'single' },
  }));

  const realDb = resolveDbPath(undefined, repo);
  const seed = new HufuStore(realDb);
  seed.putTicket({
    id: 'T-HEAL', title: 'missing worktree heal', state: 'merged', revision: 1, host: 'local',
    worktree: wtHeal, branch: 'feat/heal', target_branch: 'main', base_sha: baseSha, head_sha: healSha, reviewed_sha: healSha,
    author_family: 'openai', mr_iid: null, mr_url: null, start_fails: 0, review_fails: 0, hops: 1,
    pending_input_json: '[]', updated_at: seed.now(), wave: 1,
  });
  seed.putGc({ ticket_id: 'T-HEAL', host: 'local', worktree: wtHeal, branch: 'feat/heal', state: 'blocked', reason: 'missing_worktree', attempts: 1, updated_at: seed.now() });
  seed.putCard({ id: 'card-gc-heal', ticket_id: 'T-HEAL', expected_revision: 1, kind: 'gc_blocked', title: '清理阻塞', body: 'wt gone', options_json: '["resolved"]', decision: null, decided_at: null });

  seed.putTicket({
    id: 'T-KEEP', title: 'on-disk worktree untouched', state: 'merged', revision: 1, host: 'local',
    worktree: wtKeep, branch: 'feat/keep', target_branch: 'main', base_sha: baseSha, head_sha: keepSha, reviewed_sha: keepSha,
    author_family: 'openai', mr_iid: null, mr_url: null, start_fails: 0, review_fails: 0, hops: 1,
    pending_input_json: '[]', updated_at: seed.now(), wave: 1,
  });
  seed.putGc({ ticket_id: 'T-KEEP', host: 'local', worktree: wtKeep, branch: 'feat/keep', state: 'blocked', reason: 'dirty_or_stash', attempts: 1, updated_at: seed.now() });

  seed.putTicket({
    id: 'T-UNM', title: 'not yet merged', state: 'queued', revision: 1, host: 'local',
    worktree: wtUnm, branch: 'feat/unm', target_branch: 'main', base_sha: baseSha, head_sha: unmSha, reviewed_sha: unmSha,
    author_family: 'openai', mr_iid: null, mr_url: null, start_fails: 0, review_fails: 0, hops: 1,
    pending_input_json: '[]', updated_at: seed.now(), wave: 2,
  });
  seed.db.exec('PRAGMA wal_checkpoint(FULL)');
  seed.db.close();

  const client = new McpClient(path.join(process.cwd(), 'dist', 'mcp-server.mjs'), {
    ...process.env, HUFU_CWD: repo, HUFU_USER_CONFIG: userCfgPath, HUFU_APP_HTML: path.join(process.cwd(), 'dist', 'app.html'), HUFU_SKIP_BOOT_RECONCILE: '1',
  });
  try {
    await client.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't025', version: '1.0' } });

    const sum = await client.request('tools/call', { name: 'hufu_board_summary', arguments: { compact: true } });
    assert.ok(Array.isArray(sum.result.structuredContent.config_meta?.sources));
    assert.match(sum.result.content[0].text as string, /配置=.*runner=builtin\(local\)/);

    const rec = (await client.request('tools/call', { name: 'hufu_reconcile', arguments: {} })).result.structuredContent;
    assert.deepEqual(rec.gc_healed, ['T-HEAL']);
    assert.equal(fs.existsSync(wtKeep), true, 'must never delete existing on-disk worktree when auto_delete=false');
    const unmSkip = (rec.skipped as Array<{ id: string; reason: string; hint?: string }>).find((x) => x.id === 'T-UNM');
    assert.equal(unmSkip?.reason, 'not_merged_yet');
    assert.match(unmSkip?.hint ?? '', /force_close/);

    const checkDb = new HufuStore(realDb);
    const gcHeal = checkDb.db.prepare(`SELECT state, reason FROM gc_queue WHERE ticket_id=?`).get('T-HEAL') as { state?: string; reason?: string } | undefined;
    const gcKeep = checkDb.listGc().find((g) => g.ticket_id === 'T-KEEP');
    assert.equal(gcHeal?.state, 'done');
    assert.equal(gcHeal?.reason, 'self_healed_missing_worktree');
    assert.equal(checkDb.listGc().some((g) => g.ticket_id === 'T-HEAL'), false);
    assert.equal(gcKeep?.state, 'blocked');
    assert.equal(checkDb.listOpenCards().some((c) => c.ticket_id === 'T-HEAL'), false);
    checkDb.db.close();
  } finally {
    await client.close();
    await new Promise((r) => setTimeout(r, 150));
    try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch {}
  }
});

test('0.2.6 token_stale error, stopped split, include_terminal_non_merged, legacy 0.2.4 missing_worktree self-heal, DEF_DIRS & hufu_gc_prune', async () => {
  const root = tmpDir('hufu-026-');
  const repo = path.join(root, 'repo'), wtStopMerged = path.join(root, 'wt-stop-merged'), wtLegacyGone = path.join(root, 'wt-legacy-gone'), wtDirty = path.join(root, 'wt-dirty'), wtActive = path.join(root, 'wt-active');
  fs.mkdirSync(path.join(repo, '.hufu'), { recursive: true });
  git(repo, ['init', '-b', 'main']);
  git(repo, ['config', 'user.email', 't026@example.com']);
  git(repo, ['config', 'user.name', 't026']);
  fs.writeFileSync(path.join(repo, '.gitignore'), '.hufu/\n.pytest_cache/\n');
  fs.writeFileSync(path.join(repo, 'README.md'), '026\n');
  git(repo, ['add', '.gitignore', 'README.md']);
  git(repo, ['commit', '-m', 'init']);
  const baseSha = git(repo, ['rev-parse', 'HEAD']);

  git(repo, ['worktree', 'add', '-b', 'feat/stop-merged', wtStopMerged]);
  fs.writeFileSync(path.join(wtStopMerged, 's.txt'), 's\n');
  git(wtStopMerged, ['add', 's.txt']);
  git(wtStopMerged, ['commit', '-m', 'stop-then-merged']);
  const stopMergedSha = git(wtStopMerged, ['rev-parse', 'HEAD']);
  git(repo, ['merge', '--no-ff', '-m', 'bundle stop-merged', stopMergedSha]);

  git(repo, ['worktree', 'add', '-b', 'feat/legacy-gone', wtLegacyGone]);
  fs.writeFileSync(path.join(wtLegacyGone, 'l.txt'), 'l\n');
  git(wtLegacyGone, ['add', 'l.txt']);
  git(wtLegacyGone, ['commit', '-m', 'legacy-merged']);
  const legacySha = git(wtLegacyGone, ['rev-parse', 'HEAD']);
  git(repo, ['merge', '--no-ff', '-m', 'merge legacy', legacySha]);
  git(repo, ['worktree', 'remove', '--force', wtLegacyGone]);

  git(repo, ['worktree', 'add', '-b', 'feat/dirty-merged', wtDirty]);
  fs.writeFileSync(path.join(wtDirty, 'd.txt'), 'd\n');
  git(wtDirty, ['add', 'd.txt']);
  git(wtDirty, ['commit', '-m', 'dirty-merged']);
  const dirtySha = git(wtDirty, ['rev-parse', 'HEAD']);
  git(repo, ['merge', '--no-ff', '-m', 'merge dirty', dirtySha]);
  fs.writeFileSync(path.join(wtDirty, 'untracked-cache.tmp'), 'dirty artifact\n');

  git(repo, ['worktree', 'add', '-b', 'feat/unmerged-active', wtActive, baseSha]);
  fs.writeFileSync(path.join(wtActive, 'u.txt'), 'u\n');
  git(wtActive, ['add', 'u.txt']);
  git(wtActive, ['commit', '-m', 'active']);
  const activeSha = git(wtActive, ['rev-parse', 'HEAD']);

  const userCfgPath = path.join(root, 'user-config.json');
  fs.writeFileSync(userCfgPath, JSON.stringify({
    schema_version: 1,
    runner: { command: 'builtin', hosts: ['local'] },
    workflow: { auto_merge: false },
    gc: { auto_delete: false },
  }));
  fs.writeFileSync(path.join(repo, '.hufu', 'config.json'), JSON.stringify({
    schema_version: 1,
    tracker: { kind: 'local', target_branch: 'main' },
    runner: { target_host: 'local', hosts: ['local'], coding_executors: ['codex'], review_executors: ['claude'] },
    workflow: { review_mode: 'single' },
  }));
  const prevUC26 = process.env.HUFU_USER_CONFIG;
  process.env.HUFU_USER_CONFIG = userCfgPath;
  try { assert.ok(loadConfig(repo).gc.allowed_ignored_dirs.includes('.pytest_cache')); }
  finally { if (prevUC26 === undefined) delete process.env.HUFU_USER_CONFIG; else process.env.HUFU_USER_CONFIG = prevUC26; }

  const realDb = resolveDbPath(undefined, repo);
  const seed = new HufuStore(realDb);
  seed.putTicket({
    id: 'T-STOP-MERGED', title: 'stopped then merged via integration', state: 'stopped', revision: 1, host: 'local',
    worktree: wtStopMerged, branch: 'feat/stop-merged', target_branch: 'main', base_sha: baseSha, head_sha: stopMergedSha, reviewed_sha: stopMergedSha,
    author_family: 'openai', mr_iid: null, mr_url: null, start_fails: 0, review_fails: 0, hops: 1,
    pending_input_json: '[]', updated_at: seed.now(), wave: 1,
  });
  seed.putTicket({
    id: 'T-STOP-PURE', title: 'pure cancelled ticket', state: 'stopped', revision: 1, host: 'local',
    worktree: wtActive, branch: 'feat/cancelled', target_branch: 'main', base_sha: baseSha, head_sha: baseSha, reviewed_sha: null,
    author_family: 'openai', mr_iid: null, mr_url: null, start_fails: 0, review_fails: 0, hops: 0,
    pending_input_json: '[]', updated_at: seed.now(), wave: 1,
  });
  seed.putTicket({
    id: 'T-LEGACY-GONE', title: '0.2.4 empty payload reconcile', state: 'merged', revision: 1, host: 'local',
    worktree: wtLegacyGone, branch: 'feat/legacy-gone', target_branch: 'main', base_sha: baseSha, head_sha: legacySha, reviewed_sha: legacySha,
    author_family: 'openai', mr_iid: null, mr_url: null, start_fails: 0, review_fails: 0, hops: 1,
    pending_input_json: '[]', updated_at: seed.now(), wave: 1,
  });
  seed.audit('T-LEGACY-GONE', 'reconcile_indirect_merge', '已间接合入 main');
  seed.putGc({ ticket_id: 'T-LEGACY-GONE', host: 'local', worktree: wtLegacyGone, branch: 'feat/legacy-gone', state: 'blocked', reason: 'missing_worktree', attempts: 1, updated_at: seed.now() });
  seed.putCard({ id: 'card-legacy', ticket_id: 'T-LEGACY-GONE', expected_revision: 1, kind: 'gc_blocked', title: '阻塞', body: 'gone', options_json: '["ok"]', decision: null, decided_at: null });

  seed.putTicket({
    id: 'T-DIRTY-PRUNE', title: 'merged dirty worktree to prune', state: 'merged', revision: 1, host: 'local',
    worktree: wtDirty, branch: 'feat/dirty-merged', target_branch: 'main', base_sha: baseSha, head_sha: dirtySha, reviewed_sha: dirtySha,
    author_family: 'openai', mr_iid: null, mr_url: null, start_fails: 0, review_fails: 0, hops: 1,
    pending_input_json: '[]', updated_at: seed.now(), wave: 2,
  });
  seed.putGc({ ticket_id: 'T-DIRTY-PRUNE', host: 'local', worktree: wtDirty, branch: 'feat/dirty-merged', state: 'blocked', reason: 'dirty_or_stash', attempts: 1, updated_at: seed.now() });

  seed.putTicket({
    id: 'T-UNMERGED-NO-PRUNE', title: 'never prune unmerged ticket', state: 'queued', revision: 1, host: 'local',
    worktree: wtActive, branch: 'feat/unmerged-active', target_branch: 'main', base_sha: baseSha, head_sha: activeSha, reviewed_sha: activeSha,
    author_family: 'openai', mr_iid: null, mr_url: null, start_fails: 0, review_fails: 0, hops: 0,
    pending_input_json: '[]', updated_at: seed.now(), wave: 2,
  });
  seed.putGc({ ticket_id: 'T-UNMERGED-NO-PRUNE', host: 'local', worktree: wtActive, branch: 'feat/unmerged-active', state: 'blocked', reason: 'not_merged', attempts: 1, updated_at: seed.now() });

  seed.db.exec('PRAGMA wal_checkpoint(FULL)');
  seed.db.close();

  const client = new McpClient(path.join(process.cwd(), 'dist', 'mcp-server.mjs'), {
    ...process.env, HUFU_CWD: repo, HUFU_USER_CONFIG: userCfgPath, HUFU_APP_HTML: path.join(process.cwd(), 'dist', 'app.html'), HUFU_SKIP_BOOT_RECONCILE: '1',
  });
  try {
    await client.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't026', version: '1.0' } });
    const html = (await client.request('resources/read', { uri: 'ui://hufu/panel' })).result.contents[0].text as string;
    const uiToken = html.match(/__HUFU_UI_TOKEN__="([0-9a-f]+)"/)![1]!;
    for (const marker of ['conn-banner', 'mx-cancel', 'toggle-done']) {
      assert.equal(html.includes(marker), true, `missing 0.2.6 UI marker ${marker}`);
    }

    // 1. Stale 32-hex UI token returns token_stale; missing/malformed returns forbidden
    const stalePoll = await client.request('tools/call', { name: 'hufu_ui_poll', arguments: { _ui_token: 'a'.repeat(32) } });
    assert.equal(stalePoll.result.isError, true);
    assert.equal(stalePoll.result.structuredContent?.error, 'token_stale');
    assert.equal(stalePoll.result.structuredContent?.server_version, pkgVersion());
    const missingPoll = await client.request('tools/call', { name: 'hufu_ui_poll', arguments: {} });
    assert.equal(missingPoll.result.isError, true);
    assert.match(missingPoll.result.content[0].text as string, /forbidden/);

    // 2. stopped split out of failed in WaveSummary
    const sumBefore = (await client.request('tools/call', { name: 'hufu_board_summary', arguments: { compact: true } })).result.structuredContent;
    const w1 = (sumBefore.waves as Array<{ wave: number; failed: number; stopped?: number }>).find((w) => w.wave === 1)!;
    assert.equal(w1.failed, 0);
    assert.equal(w1.stopped, 2);

    // 3. hufu_reconcile with include_terminal_non_merged + legacy 0.2.4 missing_worktree self-heal
    const rec = (await client.request('tools/call', { name: 'hufu_reconcile', arguments: { include_terminal_non_merged: true } })).result.structuredContent;
    assert.ok((rec.reconciled_merged as string[]).includes('T-STOP-MERGED'));
    assert.equal((rec.reconciled_merged as string[]).includes('T-STOP-PURE'), false);
    assert.ok((rec.gc_healed as string[]).includes('T-LEGACY-GONE'));

    // 4. hufu_gc_prune dry_run preview & confirmed force_dirty prune (never deletes unmerged)
    const dry = (await client.request('tools/call', { name: 'hufu_gc_prune', arguments: { force_dirty: true } })).result.structuredContent;
    assert.equal(dry.dry_run, true);
    assert.ok((dry.preview as Array<{ ticket_id: string }>).some((p) => p.ticket_id === 'T-DIRTY-PRUNE'));
    assert.equal(fs.existsSync(wtDirty), true);

    const execPrune = (await client.request('tools/call', { name: 'hufu_gc_prune', arguments: { ticket_ids: ['T-DIRTY-PRUNE', 'T-UNMERGED-NO-PRUNE'], dry_run: false, confirm: true, force_dirty: true } })).result.structuredContent;
    assert.deepEqual(execPrune.pruned, ['T-DIRTY-PRUNE']);
    assert.equal((execPrune.skipped as Array<{ id: string; reason: string }>).find((s) => s.id === 'T-UNMERGED-NO-PRUNE')?.reason, 'ticket_not_merged');
    assert.equal(fs.existsSync(wtDirty), false);
    assert.equal(fs.existsSync(wtActive), true);

    // Clean leftover worktrees explicitly
    const rmStop = await client.request('tools/call', { name: 'hufu_gc_prune', arguments: { ticket_ids: ['T-STOP-MERGED'], dry_run: false, confirm: true } });
    assert.deepEqual(rmStop.result.structuredContent.pruned, ['T-STOP-MERGED']);
  } finally {
    await client.close();
    await new Promise((r) => setTimeout(r, 150));
    try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch {}
  }
});

function tmpNamesUnder(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    let ents: fs.Dirent[];
    try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const ent of ents) {
      if (ent.name.includes('.tmp.')) out.push(path.join(d, ent.name));
      if (ent.isDirectory() && !ent.isSymbolicLink()) walk(path.join(d, ent.name));
    }
  };
  walk(dir);
  return out;
}

test('0.2.7 ver-pill and server_version are served, and readPanelHtml ignores cwd/dist/app.html', async () => {
  const root = tmpDir('hufu-027-html-');
  const repo = path.join(root, 'repo');
  fs.mkdirSync(path.join(repo, '.hufu'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'dist'), { recursive: true });
  git(repo, ['init', '-b', 'main']);
  git(repo, ['config', 'user.email', 't027@example.com']);
  git(repo, ['config', 'user.name', 't027']);
  fs.writeFileSync(path.join(repo, 'README.md'), '027\n');
  git(repo, ['add', 'README.md']);
  git(repo, ['commit', '-m', 'init']);
  const poison = 'POISON_CWD_APP_HTML';
  fs.writeFileSync(path.join(repo, 'dist', 'app.html'), `<!doctype html><title>${poison}</title>`);
  fs.writeFileSync(path.join(repo, '.hufu', 'config.json'), JSON.stringify({
    schema_version: 1,
    tracker: { kind: 'local', target_branch: 'main' },
    runner: { target_host: 'local', coding_executors: ['codex'], review_executors: ['claude'] },
  }));
  const userCfgPath = path.join(root, 'user-config.json');
  fs.writeFileSync(userCfgPath, JSON.stringify({ schema_version: 1, runner: { command: 'builtin' }, workflow: { auto_merge: false }, gc: { auto_delete: false } }));
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HUFU_CWD: repo,
    HUFU_DB_PATH: path.join(root, 'hufu.sqlite'),
    HUFU_USER_CONFIG: userCfgPath,
    HUFU_SKIP_BOOT_RECONCILE: '1',
  };
  delete env.HUFU_APP_HTML;
  const client = new McpClient(path.join(process.cwd(), 'dist', 'mcp-server.mjs'), env);
  try {
    const init = await client.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't027', version: '1.0' } });
    assert.equal(init.result.serverInfo.version, pkgVersion());
    const tools = (await client.request('tools/list')).result.tools as Array<{ name: string; inputSchema?: { properties?: Record<string, unknown> } }>;
    assert.equal(tools.find((t) => t.name === 'hufu_board_summary')?.inputSchema?.properties?.filter, undefined);
    const html = (await client.request('resources/read', { uri: 'ui://hufu/panel' })).result.contents[0].text as string;
    assert.equal(html.includes(poison), false);
    assert.match(html, /ver-pill/);
    assert.match(html, new RegExp(pkgVersion().replace(/[.]/g, '\\.')));
    const uiToken = html.match(/__HUFU_UI_TOKEN__="([0-9a-f]+)"/)![1]!;
    const poll = (await client.request('tools/call', { name: 'hufu_ui_poll', arguments: { _ui_token: uiToken } })).result.structuredContent;
    assert.equal(poll.server_version, pkgVersion());
    const summary = (await client.request('tools/call', { name: 'hufu_board_summary', arguments: {} })).result.structuredContent;
    assert.equal(summary.server_version, pkgVersion());
    assert.equal(summary.bulletin_total, undefined);
  } finally {
    await client.close();
    await new Promise((r) => setTimeout(r, 150));
    try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch {}
  }
});

test('0.2.7 writeStateMd redacts secrets and refuses an external .hufu junction without leaving tmp files', async () => {
  const root = tmpDir('hufu-027-state-');
  const repo = path.join(root, 'repo');
  const secret = 'sk-abcdefghijklmnopqrstuvwxyz012345';
  fs.mkdirSync(path.join(repo, '.hufu'), { recursive: true });
  git(repo, ['init', '-b', 'main']);
  git(repo, ['config', 'user.email', 't027s@example.com']);
  git(repo, ['config', 'user.name', 't027s']);
  fs.writeFileSync(path.join(repo, 'README.md'), 'state\n');
  git(repo, ['add', 'README.md']);
  git(repo, ['commit', '-m', 'init']);
  const repoCfg = {
    schema_version: 1,
    tracker: { kind: 'local', target_branch: 'main' },
    runner: { target_host: 'local', coding_executors: ['codex'], review_executors: ['claude'] },
  };
  fs.writeFileSync(path.join(repo, '.hufu', 'config.json'), JSON.stringify(repoCfg));
  const userCfgPath = path.join(root, 'user-config.json');
  fs.writeFileSync(userCfgPath, JSON.stringify({ schema_version: 1, runner: { command: 'builtin' }, workflow: { auto_merge: false }, gc: { auto_delete: false } }));
  const client = new McpClient(path.join(process.cwd(), 'dist', 'mcp-server.mjs'), {
    ...process.env,
    HUFU_CWD: repo,
    HUFU_DB_PATH: path.join(root, 'hufu.sqlite'),
    HUFU_USER_CONFIG: userCfgPath,
    HUFU_APP_HTML: path.join(process.cwd(), 'dist', 'app.html'),
    HUFU_SKIP_BOOT_RECONCILE: '1',
  });
  const stateFile = path.join(repo, '.hufu', 'STATE.md');
  const campFile = path.join(repo, '.hufu', 'states', 'camp027.md');
  try {
    await client.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't027s', version: '1.0' } });
    const set = await client.request('tools/call', {
      name: 'hufu_set_campaign',
      arguments: { plan: { campaign_id: 'camp027', goal: `ship ${secret} now`, milestone: 'm1' } },
    });
    assert.equal(set.result.isError, undefined);
    const state = fs.readFileSync(stateFile, 'utf8');
    const camp = fs.readFileSync(campFile, 'utf8');
    assert.match(state, /\[REDACTED_SECRET\]/);
    assert.equal(state.includes(secret), false);
    assert.match(camp, /\[REDACTED_SECRET\]/);
    assert.equal(camp.includes(secret), false);
    assert.deepEqual(tmpNamesUnder(path.join(repo, '.hufu')), []);

    const ext = path.join(root, 'ext-hufu');
    fs.mkdirSync(path.join(ext, 'states'), { recursive: true });
    fs.writeFileSync(path.join(ext, 'STATE.md'), 'ORIGINAL\n');
    fs.writeFileSync(path.join(ext, 'states', 'camp027.md'), 'ORIGINAL_STATE\n');
    fs.writeFileSync(path.join(ext, 'config.json'), JSON.stringify(repoCfg));
    fs.rmSync(path.join(repo, '.hufu'), { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    fs.symlinkSync(ext, path.join(repo, '.hufu'), 'junction');
    const leaked = await client.request('tools/call', {
      name: 'hufu_set_campaign',
      arguments: { plan: { campaign_id: 'camp027', goal: 'JUNCTION_LEAK_MARKER', milestone: 'm2' } },
    });
    assert.equal(leaked.result.isError, undefined);
    assert.equal(fs.readFileSync(path.join(ext, 'STATE.md'), 'utf8'), 'ORIGINAL\n');
    assert.equal(fs.readFileSync(path.join(ext, 'states', 'camp027.md'), 'utf8'), 'ORIGINAL_STATE\n');
    assert.equal(fs.readFileSync(path.join(repo, '.hufu', 'STATE.md'), 'utf8'), 'ORIGINAL\n');
    assert.deepEqual(tmpNamesUnder(ext), []);
    assert.deepEqual(tmpNamesUnder(repo), []);
  } finally {
    await client.close();
    await new Promise((r) => setTimeout(r, 150));
    try { fs.rmSync(path.join(repo, '.hufu'), { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {}
    try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch {}
  }
});

test('0.2.7 trusted extra_allowed_ignored_dirs merges and old allow-lists warn on config_meta', async () => {
  const root = tmpDir('hufu-027-gc-');
  const repo = path.join(root, 'repo');
  fs.mkdirSync(path.join(repo, '.hufu'), { recursive: true });
  git(repo, ['init', '-b', 'main']);
  git(repo, ['config', 'user.email', 't027g@example.com']);
  git(repo, ['config', 'user.name', 't027g']);
  fs.writeFileSync(path.join(repo, 'README.md'), 'gc\n');
  git(repo, ['add', 'README.md']);
  git(repo, ['commit', '-m', 'init']);
  fs.writeFileSync(path.join(repo, '.hufu', 'config.json'), JSON.stringify({
    schema_version: 1,
    tracker: { kind: 'local', target_branch: 'main' },
    runner: { target_host: 'local', coding_executors: ['codex'], review_executors: ['claude'] },
    gc: { allowed_ignored_dirs: ['repo_should_strip'], extra_allowed_ignored_dirs: ['repo_extra_strip'] },
  }));
  const userCfgPath = path.join(root, 'user-config.json');
  fs.writeFileSync(userCfgPath, JSON.stringify({
    schema_version: 1,
    runner: { command: 'builtin' },
    workflow: { auto_merge: false },
    gc: { auto_delete: false, allowed_ignored_dirs: ['.venv', 'node_modules'], extra_allowed_ignored_dirs: ['custom_cache'] },
  }));
  const prev = process.env.HUFU_USER_CONFIG;
  process.env.HUFU_USER_CONFIG = userCfgPath;
  try {
    const cfg = loadConfig(repo);
    assert.ok(cfg.gc.allowed_ignored_dirs.includes('.venv'));
    assert.ok(cfg.gc.allowed_ignored_dirs.includes('node_modules'));
    assert.ok(cfg.gc.allowed_ignored_dirs.includes('custom_cache'));
    assert.equal(cfg.gc.allowed_ignored_dirs.includes('repo_should_strip'), false);
    assert.ok(cfg.gc.extra_allowed_ignored_dirs?.includes('custom_cache'));
    assert.equal(cfg.gc.extra_allowed_ignored_dirs?.includes('repo_extra_strip'), false);
    assert.ok((cfg.config_meta?.warnings ?? []).some((w) => w.startsWith('gc.allowed_ignored_dirs_shadows_defaults:missing=')));
    assert.ok((cfg.config_meta?.ignored_untrusted ?? []).includes('gc.allowed_ignored_dirs'));
  } finally {
    if (prev === undefined) delete process.env.HUFU_USER_CONFIG;
    else process.env.HUFU_USER_CONFIG = prev;
  }
  const client = new McpClient(path.join(process.cwd(), 'dist', 'mcp-server.mjs'), {
    ...process.env,
    HUFU_CWD: repo,
    HUFU_DB_PATH: path.join(root, 'hufu.sqlite'),
    HUFU_USER_CONFIG: userCfgPath,
    HUFU_APP_HTML: path.join(process.cwd(), 'dist', 'app.html'),
    HUFU_SKIP_BOOT_RECONCILE: '1',
  });
  try {
    await client.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't027g', version: '1.0' } });
    const html = (await client.request('resources/read', { uri: 'ui://hufu/panel' })).result.contents[0].text as string;
    const uiToken = html.match(/__HUFU_UI_TOKEN__="([0-9a-f]+)"/)![1]!;
    const poll = (await client.request('tools/call', { name: 'hufu_ui_poll', arguments: { _ui_token: uiToken } })).result.structuredContent;
    const warnings = poll.config_meta?.warnings as string[];
    assert.ok(Array.isArray(warnings));
    assert.ok(warnings.some((w) => w.startsWith('gc.allowed_ignored_dirs_shadows_defaults:missing=')));
    assert.ok((poll.config_meta?.ignored_untrusted as string[]).includes('gc.allowed_ignored_dirs'));
  } finally {
    await client.close();
    await new Promise((r) => setTimeout(r, 150));
    try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch {}
  }
});

test('0.2.7 LSP accepts Content-Type before Content-Length and skips Content-Length 0', async () => {
  const root = tmpDir('hufu-027-lsp-');
  const repo = path.join(root, 'repo');
  fs.mkdirSync(path.join(repo, '.hufu'), { recursive: true });
  git(repo, ['init', '-b', 'main']);
  git(repo, ['config', 'user.email', 't027l@example.com']);
  git(repo, ['config', 'user.name', 't027l']);
  fs.writeFileSync(path.join(repo, 'README.md'), 'lsp\n');
  git(repo, ['add', 'README.md']);
  git(repo, ['commit', '-m', 'init']);
  fs.writeFileSync(path.join(repo, '.hufu', 'config.json'), JSON.stringify({
    schema_version: 1,
    tracker: { kind: 'local', target_branch: 'main' },
    runner: { target_host: 'local', coding_executors: ['codex'], review_executors: ['claude'] },
  }));
  const userCfgPath = path.join(root, 'user-config.json');
  fs.writeFileSync(userCfgPath, JSON.stringify({ schema_version: 1, runner: { command: 'builtin' } }));
  const proc = spawn(process.execPath, [path.join(process.cwd(), 'dist', 'mcp-server.mjs')], {
    env: { ...process.env, HUFU_CWD: repo, HUFU_DB_PATH: path.join(root, 'hufu.sqlite'), HUFU_USER_CONFIG: userCfgPath, HUFU_APP_HTML: path.join(process.cwd(), 'dist', 'app.html'), HUFU_SKIP_BOOT_RECONCILE: '1' },
    stdio: ['pipe', 'pipe', 'pipe'], shell: false, windowsHide: true,
  });
  try {
    const out = await new Promise<string>((resolve, reject) => {
      let acc = '';
      const timer = setTimeout(() => reject(new Error(`LSP zero-length timeout\n${acc}`)), 5000);
      proc.stdout!.on('data', (c: Buffer) => {
        acc += c.toString('utf8');
        if (acc.includes('"id":7')) { clearTimeout(timer); resolve(acc); }
      });
      const ping = JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'ping' });
      const zero = 'Content-Type: application/vscode-jsonrpc; charset=utf-8\r\nContent-Length: 0\r\n\r\n';
      const frame = `Content-Type: application/vscode-jsonrpc; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(ping, 'utf8')}\r\n\r\n${ping}`;
      proc.stdin!.write(zero + frame);
    });
    assert.match(out, /Content-Length:/);
    assert.match(out, /"id":7/);
  } finally {
    proc.stdin!.end();
    await new Promise((r) => proc.on('close', r));
    try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch {}
  }
});

test('0.2.7 reconcile ignores zero-commit tickets on direct MR match and redacts secrets in MCP poll & detail responses', async () => {
  const root = tmpDir('hufu-027-sec-');
  const repo = path.join(root, 'repo');
  const wt = path.join(root, 'wt-zero');
  fs.mkdirSync(path.join(repo, '.hufu'), { recursive: true });
  git(repo, ['init', '-b', 'main']);
  git(repo, ['config', 'user.email', 't027s@example.com']);
  git(repo, ['config', 'user.name', 't027s']);
  git(repo, ['remote', 'add', 'origin', 'https://gitlab.example.com/grp/proj.git']);
  fs.writeFileSync(path.join(repo, '.gitignore'), '.hufu/\n');
  fs.writeFileSync(path.join(repo, 'README.md'), 'sec\n');
  git(repo, ['add', '.gitignore', 'README.md']);
  git(repo, ['commit', '-m', 'init']);
  const baseSha = git(repo, ['rev-parse', 'HEAD']);
  git(repo, ['worktree', 'add', '-b', 'feat/zero-commit', wt]);
  const glabStub = path.join(root, 'glab.mjs');
  fs.writeFileSync(glabStub, `
const baseSha = ${JSON.stringify(baseSha)};
console.log(JSON.stringify({
  iid: 99, title: 'Old MR', state: 'merged', web_url: 'https://gitlab.example.com/grp/proj/-/merge_requests/99',
  source_branch: 'feat/zero-commit', target_branch: 'main', diff_refs: { head_sha: baseSha }, merge_commit_sha: baseSha,
}));
`);
  const userCfgPath = path.join(root, 'user-config.json');
  fs.writeFileSync(userCfgPath, JSON.stringify({ schema_version: 1, tracker: { cli: glabStub }, runner: { command: 'builtin' } }));
  fs.writeFileSync(path.join(repo, '.hufu', 'config.json'), JSON.stringify({
    schema_version: 1, tracker: { kind: 'gitlab', project: 'grp/proj', target_branch: 'main' },
    runner: { target_host: 'local', coding_executors: ['codex'], review_executors: ['claude'] },
  }));
  const dbPath = path.join(root, 'hufu.sqlite');
  const seed = new HufuStore(dbPath);
  const leakTok = `ghp_${'z'.repeat(24)}`;
  const bearerTok = `Bearer\n${'b'.repeat(28)}`;
  seed.putTicket({
    id: 'T-ZERO-SHA', title: '零提交票禁误合', state: 'ready_to_merge', revision: 1, host: 'local', worktree: wt,
    branch: 'feat/zero-commit', target_branch: 'main', base_sha: baseSha, head_sha: baseSha, reviewed_sha: baseSha,
    author_family: 'openai', mr_iid: 99, mr_url: 'https://gitlab.example.com/grp/proj/-/merge_requests/99',
    start_fails: 0, review_fails: 0, hops: 1, pending_input_json: '[]', updated_at: seed.now(), wave: 1,
  });
  seed.insertDispatch({
    dispatch_id: 'D-SEC-1', ticket_id: 'T-ZERO-SHA', revision: 1, role: 'impl', executor: 'codex', family: 'openai',
    host: 'local', state: 'running', remote_handle: null, exit_code: null, error_code: null, retry_after_at: null,
    receipt_path: path.join(root, 'r.json'), created_at: seed.now(), finished_at: null,
    live_activity: `running with ${leakTok}`,
  });
  seed.audit('T-ZERO-SHA', 'impl_done', `token ${leakTok}`, 'D-SEC-1', { summary: `leaked ${leakTok} ${bearerTok}` });
  seed.db.exec('PRAGMA wal_checkpoint(FULL)');
  seed.db.close();

  const client = new McpClient(path.join(process.cwd(), 'dist', 'mcp-server.mjs'), {
    ...process.env, HUFU_CWD: repo, HUFU_DB_PATH: dbPath, HUFU_USER_CONFIG: userCfgPath,
    HUFU_APP_HTML: path.join(process.cwd(), 'dist', 'app.html'),
  });
  try {
    await client.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't027s', version: '1.0' } });
    const html = (await client.request('resources/read', { uri: 'ui://hufu/panel' })).result.contents[0].text as string;
    const uiToken = html.match(/__HUFU_UI_TOKEN__="([0-9a-f]+)"/)![1]!;
    const rec = await client.request('tools/call', { name: 'hufu_reconcile', arguments: { ticket_ids: ['T-ZERO-SHA'] } });
    assert.equal(rec.result.isError ?? false, false);
    const poll = (await client.request('tools/call', { name: 'hufu_ui_poll', arguments: { _ui_token: uiToken } })).result.structuredContent;
    assert.equal((poll.done as Array<{ id: string }>).some((x) => x.id === 'T-ZERO-SHA'), false);
    assert.equal(JSON.stringify(poll.bulletin).includes(leakTok), false);
    assert.equal(JSON.stringify(poll.busy_executors).includes(leakTok), false);
    const detail = (await client.request('tools/call', { name: 'hufu_ui_ticket_detail', arguments: { _ui_token: uiToken, ticket_id: 'T-ZERO-SHA' } })).result.structuredContent;
    assert.equal(JSON.stringify(detail.events).includes(leakTok), false);
    assert.equal(JSON.stringify(detail.events).includes('bbbbbbbbbbbbbbbb'), false);
    assert.equal(JSON.stringify(detail.dispatches).includes(leakTok), false);
  } finally {
    await client.close();
    await new Promise((r) => setTimeout(r, 150));
    try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch {}
  }
});

test('0.2.8 slim submit, atomic wave DAG rejection, failed in-place retry, fast host_health poll, and host theme sync', async () => {
  const root = tmpDir('hufu-028-e2e-');
  const repo = path.join(root, 'repo');
  fs.mkdirSync(path.join(repo, '.hufu'), { recursive: true });
  git(repo, ['init', '-b', 'main']);
  git(repo, ['config', 'user.email', 't028@example.com']);
  git(repo, ['config', 'user.name', 't028']);
  fs.writeFileSync(path.join(repo, '.gitignore'), '.hufu/\n');
  fs.writeFileSync(path.join(repo, 'README.md'), '0.2.8\n');
  git(repo, ['add', '.gitignore', 'README.md']);
  git(repo, ['commit', '-m', 'init']);
  const baseSha = git(repo, ['rev-parse', 'HEAD']);

  const wtFail = path.join(root, 'wt-fail');
  git(repo, ['worktree', 'add', '-b', 'feat/fail', wtFail]);
  const stubWorker = path.join(root, 'stub-worker.mjs');
  fs.writeFileSync(stubWorker, 'console.log("retried");');

  const userCfgPath = path.join(root, 'user-config.json');
  fs.writeFileSync(userCfgPath, JSON.stringify({
    schema_version: 1,
    runner: {
      command: 'builtin',
      coding_executors: ['claude'],
      review_executors: ['codex'],
      executors: {
        claude: { command: stubWorker, args: [], family: 'claude', prompt_mode: 'stdin' },
      },
      ssh_hosts: {
        'gpu-custom': {
          ssh_host: 'gpu.example.internal',
          runs_dir: '/tmp/runs',
          executors: {
            'host-rev': { command: 'codex', family: 'openai' },
          },
        },
      },
    },
  }));
  fs.writeFileSync(path.join(repo, '.hufu', 'config.json'), JSON.stringify({
    schema_version: 1,
    tracker: { kind: 'local', target_branch: 'main' },
    runner: { target_host: 'local', coding_executors: ['claude'], review_executors: ['codex'] },
  }));

  const dbPath = path.join(root, 'hufu.sqlite');
  const seed = new HufuStore(dbPath);
  seed.putTicket({
    id: 'T-FAIL-1', title: 'failed ticket', state: 'failed', revision: 1, host: 'local',
    worktree: wtFail, branch: 'feat/fail', target_branch: 'main',
    base_sha: baseSha, head_sha: null, reviewed_sha: null, author_family: null,
    mr_iid: null, mr_url: null, start_fails: 3, review_fails: 0, hops: 0,
    pending_input_json: '[]', updated_at: seed.now(), wave: 1,
  });
  seed.db.exec('PRAGMA wal_checkpoint(FULL)');
  seed.db.close();

  const client = new McpClient(path.join(process.cwd(), 'dist', 'mcp-server.mjs'), {
    ...process.env, HUFU_CWD: repo, HUFU_DB_PATH: dbPath, HUFU_USER_CONFIG: userCfgPath,
    HUFU_APP_HTML: path.join(process.cwd(), 'dist', 'app.html'), HUFU_SKIP_BOOT_RECONCILE: '1',
  });
  try {
    await client.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't028', version: '1.0' } });
    const html = (await client.request('resources/read', { uri: 'ui://hufu/panel' })).result.contents[0].text as string;
    assert.match(html, /host-pill/);
    assert.match(html, /data-theme-pref/);
    assert.match(html, /--color-background-primary/);
    assert.match(html, /本地自然日 0 点/);
    assert.match(html, /显示历史已合入 \/ 已取消/);
    assert.match(html, /任务瀑布流/);
    assert.match(html, /tk-id/);
    assert.equal(html.includes('bw-grp'), false);
    assert.equal(html.includes('按批次'), false);
    const panelSrc = fs.readFileSync(path.join(process.cwd(), 'src', 'ui', 'panel.ts'), 'utf8');
    assert.equal(panelSrc.includes("hasReady ? 'ok'"), false);
    assert.equal(panelSrc.includes("hm.cls === 'err' ? 'err' : 'ok'"), false);
    assert.equal(panelSrc.includes("zone === 'yellow' ? 'warn' : 'ok'"), false);
    assert.match(panelSrc, /r\.state === 'merged' \? 'ok' : r\.state === 'ready_to_merge' \? 'ready' : 'accent'/);
    assert.match(panelSrc, /const gate = r\.state === 'ready_to_merge' \? \(det\?\.merge_gate \?\? r\.gate \?\? null\) : null;/);
    const uiToken = html.match(/__HUFU_UI_TOKEN__="([0-9a-f]+)"/)![1]!;

    const slimRes = await client.request('tools/call', { name: 'hufu_submit_ticket', arguments: { id: 'T-SLIM-1', title: 'Slim auto worktree' } });
    assert.equal(slimRes.result.isError ?? false, false);
    const slimT = slimRes.result.structuredContent.ticket;
    assert.equal(slimT.base_sha, baseSha);
    assert.equal(slimT.branch, 'hufu/T-SLIM-1');
    assert.equal(fs.existsSync(path.join(slimT.worktree, '.git')), true);
    const dupRes = await client.request('tools/call', { name: 'hufu_submit_ticket', arguments: { id: 'T-SLIM-1', title: 'Duplicate precheck' } });
    assert.equal(dupRes.result.isError, true);
    assert.match(dupRes.result.content[0].text, /duplicate_ticket/);

    git(repo, ['branch', 'alt-base']);
    git(repo, ['checkout', 'alt-base']);
    fs.writeFileSync(path.join(repo, 'ALT.md'), 'alt\n');
    git(repo, ['add', 'ALT.md']);
    git(repo, ['commit', '-m', 'alt branch']);
    const altSha = git(repo, ['rev-parse', 'HEAD']);
    git(repo, ['checkout', 'main']);

    const cycRes = await client.request('tools/call', {
      name: 'hufu_submit_wave',
      arguments: {
        wave: 2, kick: false,
        tickets: [
          { id: 'T-CYC-A', title: 'Cycle A', depends_on: ['T-CYC-B'] },
          { id: 'T-CYC-B', title: 'Cycle B', depends_on: ['T-CYC-A'] },
        ],
      },
    });
    assert.equal(cycRes.result.isError, true);
    assert.match(cycRes.result.content[0].text, /dep_cycle/);

    const waveRes = await client.request('tools/call', {
      name: 'hufu_submit_wave',
      arguments: {
        wave: 2, coding_pin: 'claude', review_pin: 'codex', kick: false,
        tickets: [
          { id: 'T-W2-A', title: 'Wave 2 A' },
          { id: 'T-W2-B', title: 'Wave 2 B', depends_on: ['T-W2-A'], target_branch: 'alt-base' },
        ],
      },
    });
    assert.equal(waveRes.result.isError ?? false, false);
    const w2Tickets = waveRes.result.structuredContent.tickets as Array<{ id: string; base_sha: string }>;
    assert.equal(w2Tickets.length, 2);
    assert.equal(w2Tickets.find((x) => x.id === 'T-W2-A')?.base_sha, baseSha);
    assert.equal(w2Tickets.find((x) => x.id === 'T-W2-B')?.base_sha, altSha);
    assert.deepEqual(waveRes.result.structuredContent.blocked, ['T-W2-B']);

    const emptyAppend = await client.request('tools/call', { name: 'hufu_append_input', arguments: { ticket_id: 'T-FAIL-1' } });
    assert.equal(emptyAppend.result.isError, true);

    const badTarget = await client.request('tools/call', {
      name: 'hufu_submit_ticket',
      arguments: { id: 'T-BAD-TARGET', title: 'Bad target branch', target_branch: 'no-such-branch' },
    });
    assert.equal(badTarget.result.isError, true);
    assert.match(badTarget.result.content[0].text, /no-such-branch/);

    const slugWave = await client.request('tools/call', {
      name: 'hufu_submit_wave',
      arguments: {
        wave: 3, kick: false,
        tickets: [
          { id: 'foo/bar', title: 'Punct slash' },
          { id: 'foo:bar', title: 'Punct colon' },
          { id: 'a..b', title: 'Dots collapse' },
        ],
      },
    });
    assert.equal(slugWave.result.isError ?? false, false);
    const slugTickets = slugWave.result.structuredContent.tickets as Array<{ id: string; branch: string; worktree: string }>;
    assert.equal(slugTickets.length, 3);
    assert.notEqual(slugTickets[0]!.branch, slugTickets[1]!.branch);
    assert.notEqual(slugTickets[0]!.worktree, slugTickets[1]!.worktree);
    assert.equal(slugTickets[2]!.branch.includes('..'), false);
    const collidingSlug = slugTickets[0]!.branch.replace(/^hufu\//, '');
    const collideRes = await client.request('tools/call', {
      name: 'hufu_submit_ticket',
      arguments: { id: collidingSlug, title: 'Literal slug id', kick: false },
    });
    assert.equal(collideRes.result.isError ?? false, false);
    assert.notEqual(collideRes.result.structuredContent.ticket.branch, slugTickets[0]!.branch);

    git(repo, ['branch', 'hufu/W-ROLL-FAIL', altSha]);
    const rollRes = await client.request('tools/call', {
      name: 'hufu_submit_wave',
      arguments: {
        wave: 4, kick: false,
        tickets: [
          { id: 'W-ROLL-1', title: 'Rollback clean 1', prompt: 'must roll back' },
          { id: 'W-ROLL-FAIL', title: 'Rollback conflict 2' },
        ],
      },
    });
    assert.equal(rollRes.result.isError, true);
    const wRollDir = path.join(path.dirname(slimT.worktree), 'W-ROLL-1');
    assert.equal(fs.existsSync(wRollDir), false);
    const rollSummary = await client.request('tools/call', { name: 'hufu_board_summary', arguments: {} });
    assert.equal((rollSummary.result.structuredContent.tickets ?? []).some((x: { id: string }) => x.id === 'W-ROLL-1'), false);

    const retryRes = await client.request('tools/call', { name: 'hufu_append_input', arguments: { ticket_id: 'T-FAIL-1', retry: true, text: 'env fixed' } });
    assert.equal(retryRes.result.isError ?? false, false);
    assert.equal(retryRes.result.structuredContent.retried, true);
    assert.ok(['queued', 'launching', 'running'].includes(retryRes.result.structuredContent.ticket.state));
    assert.equal(retryRes.result.structuredContent.ticket.start_fails, 0);
    assert.equal(retryRes.result.structuredContent.ticket.revision, 2);

    const t0 = Date.now();
    const poll = await client.request('tools/call', { name: 'hufu_ui_poll', arguments: { _ui_token: uiToken } });
    const dt = Date.now() - t0;
    assert.ok(dt < 200, `hufu_ui_poll exceeded 200ms (${dt}ms)`);
    assert.ok(poll.result.structuredContent.host_health);
    assert.equal(poll.result.structuredContent.host_health.host, 'local');
    assert.equal(poll.result.structuredContent.policy.coding_pin, 'claude');
    assert.equal(poll.result.structuredContent.policy.review_pin, 'codex');

    // Host-defined custom reviewer family validates cleanly in computeMergeGate (`review_evidence`)
    const revSha = 'a'.repeat(40);
    const hrDb = new HufuStore(dbPath);
    hrDb.putTicket({
      id: 'T-HOST-REV', title: 'host custom reviewer gate', state: 'ready_to_merge', revision: 1, host: 'gpu-custom',
      worktree: '/srv/wt/hr', branch: 'feat/hr', target_branch: 'main',
      base_sha: baseSha, head_sha: revSha, reviewed_sha: revSha, author_family: 'claude',
      mr_iid: null, mr_url: null, start_fails: 0, review_fails: 0, hops: 1,
      pending_input_json: '[]', updated_at: hrDb.now(), wave: 1,
    });
    hrDb.audit('T-HOST-REV', 'review_bound', 'enter', null, { head_sha: revSha, round_handle: 'rh-hr', executors: ['host-rev'], review_mode: 'single', project: '', tracker_kind: 'local', target_branch: 'main' });
    hrDb.insertDispatch({
      dispatch_id: 'd-hr-1', ticket_id: 'T-HOST-REV', revision: 1, role: 'review', executor: 'host-rev', family: 'openai',
      host: 'gpu-custom', state: 'pass', remote_handle: 'rh-hr', exit_code: 0, error_code: null, retry_after_at: null,
      receipt_path: '/tmp/r-hr.json', created_at: hrDb.now(), finished_at: hrDb.now(),
    });
    hrDb.db.exec('PRAGMA wal_checkpoint(FULL)');
    hrDb.db.close();
    const pollHr = await client.request('tools/call', { name: 'hufu_ui_poll', arguments: { _ui_token: uiToken, force: true } });
    const hrRow = (pollHr.result.structuredContent.ready as Array<any>).find((r) => r.id === 'T-HOST-REV');
    assert.ok(hrRow);
    assert.equal(hrRow.merge_gate.checks.find((k: any) => k.id === 'review_evidence')?.ok, true);

    // Recency order in done list: newer stopped ticket is not buried behind older merged tickets
    const orderDb = new HufuStore(dbPath);
    orderDb.putTicket({
      id: 'T-OLD-M', title: 'older merged', state: 'merged', revision: 1, host: 'local',
      worktree: path.join(root, 'wt-oldm'), branch: 'feat/oldm', target_branch: 'main',
      base_sha: baseSha, head_sha: baseSha, reviewed_sha: baseSha, author_family: 'claude',
      mr_iid: null, mr_url: null, start_fails: 0, review_fails: 0, hops: 0,
      pending_input_json: '[]', updated_at: '2026-01-01T00:00:00.000Z', wave: 1,
    });
    orderDb.putTicket({
      id: 'T-NEW-S', title: 'newer stopped', state: 'stopped', revision: 1, host: 'local',
      worktree: path.join(root, 'wt-news'), branch: 'feat/news', target_branch: 'main',
      base_sha: baseSha, head_sha: null, reviewed_sha: null, author_family: null,
      mr_iid: null, mr_url: null, start_fails: 0, review_fails: 0, hops: 0,
      pending_input_json: '[]', updated_at: '2026-11-30T08:00:00.000Z', wave: 1,
    });
    orderDb.db.prepare(`UPDATE tickets SET updated_at=? WHERE id=?`).run('2026-01-01T00:00:00.000Z', 'T-OLD-M');
    orderDb.db.prepare(`UPDATE tickets SET updated_at=? WHERE id=?`).run('2026-11-30T08:00:00.000Z', 'T-NEW-S');
    orderDb.db.exec('PRAGMA wal_checkpoint(FULL)');
    orderDb.db.close();
    const pollOrder = await client.request('tools/call', { name: 'hufu_ui_poll', arguments: { _ui_token: uiToken, force: true } });
    const doneIds = (pollOrder.result.structuredContent.done as Array<{ id: string }>).map((x) => x.id);
    assert.ok(doneIds.indexOf('T-NEW-S') >= 0 && doneIds.indexOf('T-OLD-M') >= 0);
    assert.ok(doneIds.indexOf('T-NEW-S') < doneIds.indexOf('T-OLD-M'));
  } finally {
    await client.close();
    await new Promise((r) => setTimeout(r, 150));
    try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch {}
  }
});

test('0.2.8 wave rejects per-item explicit missing target_branch even when wave defaulted to HEAD', async () => {
  const root = tmpDir('hufu-trunk-wave-');
  const repo = path.join(root, 'repo');
  const userCfgPath = path.join(root, 'user.json');
  const dbPath = path.join(root, 'hufu.sqlite');
  fs.mkdirSync(repo, { recursive: true });
  git(repo, ['init', '-b', 'trunk']);
  git(repo, ['config', 'user.email', 'test@example.com']);
  git(repo, ['config', 'user.name', 'tester']);
  fs.writeFileSync(path.join(repo, 'README.md'), 'trunk\n');
  git(repo, ['add', 'README.md']);
  git(repo, ['commit', '-m', 'trunk init']);
  fs.writeFileSync(userCfgPath, JSON.stringify({
    schema_version: 1,
    trusted_workspaces: [repo],
    runner: { command: 'builtin', target_host: 'local', coding_executors: ['claude'], review_executors: ['codex'] },
  }));
  const client = new McpClient(path.join(process.cwd(), 'dist', 'mcp-server.mjs'), {
    ...process.env, HUFU_CWD: repo, HUFU_DB_PATH: dbPath, HUFU_USER_CONFIG: userCfgPath, HUFU_SKIP_BOOT_RECONCILE: '1',
  });
  try {
    await client.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'trunk', version: '1.0' } });
    const res = await client.request('tools/call', {
      name: 'hufu_submit_wave',
      arguments: {
        wave: 1, kick: false,
        tickets: [
          { id: 'TR-1', title: 'Implicit head ok' },
          { id: 'TR-2', title: 'Explicit main must fail', target_branch: 'main' },
        ],
      },
    });
    assert.equal(res.result.isError, true);
    assert.match(res.result.content[0].text, /missing_base_sha.*main/);
  } finally {
    await client.close();
    await new Promise((r) => setTimeout(r, 150));
    try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch {}
  }
});

test('0.2.9 review_cap approve_override verifies clean worktree, unlocks auto_merge, and example configs load cleanly', async () => {
  const prevUserCfg = process.env.HUFU_USER_CONFIG;
  const tmpCfgRepo = tmpDir('hufu-ex-cfg-');
  try {
    for (const [rel, expHost, expSsh] of [
      ['examples/user-config-local.example.json', 'local', false],
      ['examples/user-config-remote-ssh.example.json', 'remote-linux', true],
      ['examples/user-config.example.json', 'local', false],
    ] as const) {
      process.env.HUFU_USER_CONFIG = path.join(process.cwd(), rel);
      const cfg = loadConfig(tmpCfgRepo);
      assert.equal(cfg.runner.target_host, expHost, rel);
      assert.equal(Boolean(cfg.runner.ssh_hosts?.['remote-linux']?.env?.PATH), expSsh, rel);
      assert.equal(cfg.budgets.max_review_fails, 2, rel);
      assert.equal(cfg.config_meta?.warnings.length ?? 0, 0, rel);
    }
    process.env.HUFU_USER_CONFIG = path.join(tmpCfgRepo, 'missing-user.json');
    fs.mkdirSync(path.join(tmpCfgRepo, '.hufu'), { recursive: true });
    fs.copyFileSync(path.join(process.cwd(), 'examples', 'config.example.json'), path.join(tmpCfgRepo, '.hufu', 'config.json'));
    const repoCfg = loadConfig(tmpCfgRepo);
    assert.equal(repoCfg.workflow?.review_mode, 'single');
    assert.equal(repoCfg.budgets.max_review_fails, 2);
  } finally {
    if (prevUserCfg === undefined) delete process.env.HUFU_USER_CONFIG; else process.env.HUFU_USER_CONFIG = prevUserCfg;
    try { fs.rmSync(tmpCfgRepo, { recursive: true, force: true }); } catch {}
  }

  const root = tmpDir('hufu-override-');
  const repo = path.join(root, 'repo');
  const wt = path.join(root, 'wt-ov');
  const userCfgPath = path.join(root, 'user.json');
  const dbPath = path.join(root, 'hufu.sqlite');
  fs.mkdirSync(repo, { recursive: true });
  git(repo, ['init', '-b', 'main']);
  git(repo, ['config', 'user.email', 'test@example.com']);
  git(repo, ['config', 'user.name', 'tester']);
  fs.writeFileSync(path.join(repo, 'a.txt'), 'v1\n');
  git(repo, ['add', 'a.txt']);
  git(repo, ['commit', '-m', 'init']);
  const baseSha = git(repo, ['rev-parse', 'HEAD']);
  git(repo, ['worktree', 'add', '-b', 'feat/ov', wt, 'main']);
  git(wt, ['config', 'user.email', 'test@example.com']);
  git(wt, ['config', 'user.name', 'tester']);
  fs.writeFileSync(path.join(wt, 'a.txt'), 'v2\n');
  git(wt, ['add', 'a.txt']);
  git(wt, ['commit', '-m', 'feat ov']);
  const headSha = git(wt, ['rev-parse', 'HEAD']);

  fs.writeFileSync(userCfgPath, JSON.stringify({
    schema_version: 1,
    trusted_workspaces: [repo],
    tracker: { kind: 'local', target_branch: 'main' },
    workflow: { review_mode: 'single', auto_merge: true },
    runner: { command: 'builtin', target_host: 'local', coding_executors: ['claude'], review_executors: ['codex'] },
  }));

  const seed = new HufuStore(dbPath);
  seed.putTicket({
    id: 'T-OV', title: '两轮超限人工拍板放行', state: 'waiting_human', revision: 2, host: 'local',
    worktree: wt, branch: 'feat/ov', target_branch: 'main', base_sha: baseSha, head_sha: headSha,
    reviewed_sha: null, author_family: 'claude', mr_iid: null, mr_url: null,
    start_fails: 0, review_fails: 2, hops: 2, pending_input_json: '[]', updated_at: seed.now(), wave: 1,
  });
  seed.audit('T-OV', 'review_bound', 'enter', null, {
    head_sha: headSha, round_handle: `${headSha}#r2`, merge_base: baseSha, target_tip: baseSha,
    executors: ['codex'], review_mode: 'single', project: '', tracker_kind: 'local', mr_iid: null, mr_host: null, target_branch: 'main',
  });
  seed.putCard({
    id: 'card:T-OV:review_cap:2', ticket_id: 'T-OV', expected_revision: 2, kind: 'ask',
    title: '连续复核未通过，请裁决', body: '2 轮均因边界挑刺未通过',
    options_json: JSON.stringify(['approve_override', 'retry_review', 'stop']), decision: null, decided_at: null,
  });
  seed.db.exec('PRAGMA wal_checkpoint(FULL)');
  seed.db.close();

  const client = new McpClient(path.join(process.cwd(), 'dist', 'mcp-server.mjs'), {
    ...process.env, HUFU_CWD: repo, HUFU_DB_PATH: dbPath, HUFU_USER_CONFIG: userCfgPath, HUFU_APP_HTML: path.join(process.cwd(), 'dist', 'app.html'), HUFU_SKIP_BOOT_RECONCILE: '1',
  });
  try {
    await client.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'ov', version: '1.0' } });
    const html = (await client.request('resources/read', { uri: 'ui://hufu/panel' })).result.contents[0].text as string;
    const uiToken = html.match(/__HUFU_UI_TOKEN__="([0-9a-f]+)"/)![1]!;

    // Dirty worktree must block approve_override
    fs.writeFileSync(path.join(wt, 'dirty.tmp'), 'untracked\n');
    const dirtyTry = await client.request('tools/call', { name: 'hufu_answer_card', arguments: { card_id: 'card:T-OV:review_cap:2', decision: 'approve_override' } });
    assert.equal(dirtyTry.result.isError, true);
    assert.match(dirtyTry.result.content[0].text, /dirty|drifted/i);

    fs.rmSync(path.join(wt, 'dirty.tmp'));
    const okAns = await client.request('tools/call', { name: 'hufu_answer_card', arguments: { card_id: 'card:T-OV:review_cap:2', decision: 'approve_override' } });
    assert.equal(okAns.result.isError ?? false, false);

    let merged = false;
    for (let i = 0; i < 30; i++) {
      const p = (await client.request('tools/call', { name: 'hufu_ui_poll', arguments: { _ui_token: uiToken, force: true } })).result.structuredContent;
      if ((p.done as Array<{ id: string; state: string }>)?.some((x) => x.id === 'T-OV' && x.state === 'merged')) { merged = true; break; }
      await new Promise((r) => setTimeout(r, 120));
    }
    assert.equal(merged, true);
    const dbCheck = new HufuStore(dbPath);
    assert.equal(dbCheck.why('T-OV').some((e) => e.event_type === 'owner_override' && e.summary === headSha), true);
    dbCheck.db.close();
  } finally {
    await client.close();
    await new Promise((r) => setTimeout(r, 150));
    try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch {}
  }
});

test('0.2.10 multi-workspace isolation, workspace switcher poll, and roots/list_changed', async () => {
  const root = tmpDir('hufu-multiws-');
  const pluginDir = path.join(root, 'plugin');
  const repoA = path.join(root, 'proj-alpha');
  const repoB = path.join(root, 'proj-beta');
  const userCfgPath = path.join(root, 'user.json');
  for (const d of [pluginDir, repoA, repoB]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(pluginDir, 'plugin.json'), '{"name":"hufu-agy"}');
  for (const [r, msg] of [[repoA, 'alpha'], [repoB, 'beta']] as const) {
    git(r, ['init', '-b', 'main']);
    git(r, ['config', 'user.email', 'ws@example.com']);
    git(r, ['config', 'user.name', 'ws']);
    fs.writeFileSync(path.join(r, 'README.md'), `${msg}\n`);
    git(r, ['add', 'README.md']);
    git(r, ['commit', '-m', `init ${msg}`]);
  }
  fs.writeFileSync(userCfgPath, JSON.stringify({
    schema_version: 1,
    trusted_workspaces: [repoA, repoB],
    runner: { command: 'builtin', target_host: 'local', coding_executors: ['claude'], review_executors: ['codex'] },
  }));
  const cleanEnv: NodeJS.ProcessEnv = { ...process.env, HUFU_USER_CONFIG: userCfgPath, HUFU_APP_HTML: path.join(process.cwd(), 'dist', 'app.html'), HUFU_SKIP_BOOT_RECONCILE: '1' };
  delete cleanEnv.HUFU_CWD;
  delete cleanEnv.HUFU_DB_PATH;

  let curRoot = repoA;
  const client = new McpClient(path.join(process.cwd(), 'dist', 'mcp-server.mjs'), cleanEnv, {
    cwd: pluginDir,
    onRequest: (msg) => msg.method === 'roots/list' ? { roots: [{ uri: pathToFileURL(curRoot).href }] } : {},
  });
  try {
    await client.request('initialize', { protocolVersion: '2025-06-18', capabilities: { roots: { listChanged: true } }, clientInfo: { name: 'multiws', version: '1.0' } });
    client.notify('notifications/initialized');
    const html = (await client.request('resources/read', { uri: 'ui://hufu/panel' })).result.contents[0].text as string;
    const uiToken = html.match(/__HUFU_UI_TOKEN__="([0-9a-f]+)"/)![1]!;

    const subA = await client.request('tools/call', { name: 'hufu_submit_ticket', arguments: { cwd: repoA, id: 'ALPHA-1', title: 'alpha task', kick: false } });
    assert.equal(subA.result.isError ?? false, false);
    const subB = await client.request('tools/call', { name: 'hufu_submit_ticket', arguments: { cwd: repoB, id: 'BETA-1', title: 'beta task', kick: false } });
    assert.equal(subB.result.isError ?? false, false);

    // Poll workspace A only shows ALPHA-1; poll workspace B only shows BETA-1
    const pollA0 = (await client.request('tools/call', { name: 'hufu_ui_poll', arguments: { _ui_token: uiToken } })).result.structuredContent;
    assert.equal(pollA0.repo, 'proj-alpha');
    assert.deepEqual((pollA0.tracks as Array<{ active_id: string }>).map((x) => x.active_id), ['ALPHA-1']);
    const wsList = pollA0.workspaces as Array<{ id: string; name: string; current: boolean }>;
    assert.equal(wsList.length, 2);
    const wsB = wsList.find((w) => w.name === 'proj-beta');
    assert.ok(wsB && !wsB.current);

    const pollB = (await client.request('tools/call', { name: 'hufu_ui_poll', arguments: { _ui_token: uiToken, workspace: wsB.id } })).result.structuredContent;
    assert.equal(pollB.repo, 'proj-beta');
    assert.deepEqual((pollB.tracks as Array<{ active_id: string }>).map((x) => x.active_id), ['BETA-1']);

    const detB = await client.request('tools/call', { name: 'hufu_ui_ticket_detail', arguments: { _ui_token: uiToken, workspace: wsB.id, ticket_id: 'BETA-1' } });
    assert.equal(detB.result.isError ?? false, false);
    assert.equal(detB.result.structuredContent.ticket.id, 'BETA-1');
    const detCrossErr = await client.request('tools/call', { name: 'hufu_ui_ticket_detail', arguments: { _ui_token: uiToken, workspace: wsB.id, ticket_id: 'ALPHA-1' } });
    assert.equal(detCrossErr.result.isError, true);

    // Tool without cwd resolves across ctxPool by ticket_id
    const whyB = await client.request('tools/call', { name: 'hufu_why', arguments: { ticket_id: 'BETA-1' } });
    assert.equal(whyB.result.isError ?? false, false);
    assert.equal((whyB.result.structuredContent.events as Array<{ ticket_id: string }>)[0]?.ticket_id, 'BETA-1');

    // notifications/roots/list_changed switches default workspace automatically
    curRoot = repoB;
    client.notify('notifications/roots/list_changed');
    let switched = false;
    for (let i = 0; i < 20; i++) {
      const p = (await client.request('tools/call', { name: 'hufu_ui_poll', arguments: { _ui_token: uiToken } })).result.structuredContent;
      if (p.repo === 'proj-beta') { switched = true; break; }
      await new Promise((r) => setTimeout(r, 80));
    }
    assert.equal(switched, true);
  } finally {
    await client.close();
    await new Promise((r) => setTimeout(r, 150));
    try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch {}
  }
});

test('doc preview whitelist, bulletin counts past 200, and adaptive guard fields', async () => {
  const panelSrc = fs.readFileSync(path.join(process.cwd(), 'src', 'ui', 'panel.ts'), 'utf8');
  const uiSrc = [panelSrc, fs.readFileSync(path.join(process.cwd(), 'src', 'ui', 'views.ts'), 'utf8'), fs.readFileSync(path.join(process.cwd(), 'src', 'ui', 'views-tabs.ts'), 'utf8')].join('\n');
  assert.equal(panelSrc.includes('BJT_OFFSET'), false);
  assert.equal(panelSrc.includes('360k'), false);
  assert.equal(panelSrc.includes('360000'), false);
  assert.equal(/<textarea/i.test(uiSrc), false);
  assert.equal(/<input\b/i.test(uiSrc), false);
  assert.equal(/<select\b/i.test(uiSrc), false);
  assert.equal(uiSrc.includes('sendMessage'), false);
  assert.match(panelSrc, /hufu_ui_doc_preview/);
  assert.match(uiSrc, /今日推进/);
  assert.match(panelSrc, /data-act="lang"/);
  assert.match(uiSrc, /data-act="doc"/);
  assert.match(uiSrc, /data-act="shost"/);
  assert.match(panelSrc, /class="doc-pre">\$\{esc\(docPreview\.text\)\}/);
  assert.match(uiSrc, /pass_k3/);
  assert.match(uiSrc, /net_intercept_rate/);
  assert.match(uiSrc, /mergeModels/);
  assert.match(panelSrc, /file\.startsWith\('\.hufu\/handoffs\/'\)/);
  assert.match(panelSrc, /prevWs !== snap\.workspace_id\) \{[\s\S]*?docPreview = null/);

  const root = tmpDir('hufu-t3-doc-');
  const repo = path.join(root, 'repo');
  const hufuDir = path.join(repo, '.hufu');
  fs.mkdirSync(path.join(hufuDir, 'handoffs'), { recursive: true });
  git(repo, ['init', '-b', 'main']);
  git(repo, ['config', 'user.email', 't3doc@example.com']);
  git(repo, ['config', 'user.name', 't3doc']);
  fs.writeFileSync(path.join(repo, 'README.md'), 't3\n');
  git(repo, ['add', 'README.md']);
  git(repo, ['commit', '-m', 'init']);
  fs.writeFileSync(path.join(hufuDir, 'config.json'), JSON.stringify({
    schema_version: 1,
    tracker: { kind: 'local', target_branch: 'main' },
    runner: { target_host: 'local', coding_executors: ['codex'], review_executors: ['claude'] },
  }));
  const secret = 'sk-abcdefghijklmnopqrstuvwxyz012345';
  const gh = 'ghp_abcdefghijklmnopqrst';
  fs.writeFileSync(path.join(hufuDir, 'STATE.md'), `hello ${secret}\nSTATE_BODY_OK\n${'A'.repeat(20000)}\nTAIL_MARKER_BEYOND_16K\n`);
  fs.writeFileSync(path.join(hufuDir, 'HANDOFF.md'), 'ROOT_HANDOFF_OK\n');
  fs.writeFileSync(path.join(hufuDir, 'handoffs', 'abc123def.md'), `SLOT_OK ${gh}\n`);
  const userCfgPath = path.join(root, 'user-config.json');
  fs.writeFileSync(userCfgPath, JSON.stringify({ schema_version: 1, runner: { command: 'builtin' }, workflow: { auto_merge: false }, gc: { auto_delete: false } }));
  const dbPath = path.join(root, 'hufu.sqlite');
  const seed = new HufuStore(dbPath);
  seed.tx(() => { for (let i = 0; i < 205; i++) seed.audit('T-BUL', 'append', `n${i}`); });
  seed.db.exec('PRAGMA wal_checkpoint(FULL)');
  seed.db.close();

  const client = new McpClient(path.join(process.cwd(), 'dist', 'mcp-server.mjs'), {
    ...process.env,
    HUFU_CWD: repo,
    HUFU_DB_PATH: dbPath,
    HUFU_USER_CONFIG: userCfgPath,
    HUFU_APP_HTML: path.join(process.cwd(), 'dist', 'app.html'),
    HUFU_SKIP_BOOT_RECONCILE: '1',
  });
  const textOf = (res: { result?: { content?: Array<{ text?: string }> } }): string => res.result?.content?.[0]?.text ?? '';
  try {
    await client.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't3doc', version: '1.0' } });
    const html = (await client.request('resources/read', { uri: 'ui://hufu/panel' })).result.contents[0].text as string;
    assert.match(html, /今日推进/);
    assert.match(html, /hufu_ui_doc_preview/);
    assert.match(html, /data-act="lang"/);
    assert.match(html, /本地自然日 0 点/);
    assert.equal(html.includes('360k'), false);
    assert.equal(html.includes('BJT_OFFSET'), false);
    assert.equal(/<textarea/i.test(html), false);
    assert.equal(/<input\b/i.test(html), false);
    assert.equal(/\bdrawer-bg\b/i.test(html), false);
    const uiToken = html.match(/__HUFU_UI_TOKEN__="([0-9a-f]+)"/)![1]!;
    const badTok = await client.request('tools/call', { name: 'hufu_ui_doc_preview', arguments: { doc: 'state', _ui_token: 'not-a-token' } });
    assert.equal(badTok.result.isError, true);

    const poll = (await client.request('tools/call', { name: 'hufu_ui_poll', arguments: { _ui_token: uiToken } })).result.structuredContent;
    assert.ok(poll.bulletin.length <= 200);
    assert.ok(poll.bulletin_total >= 205);
    assert.ok(poll.bulletin_today >= 205);
    assert.ok(poll.bulletin_total > poll.bulletin.length);
    assert.equal(poll.guard.compact_threshold_source, 'default');
    assert.equal(poll.guard.context_level, 'ok');
    assert.equal(poll.guard.observed_compact_tokens, null);
    assert.equal(poll.guard.context_ceiling, 512000);
    assert.ok(Array.isArray(poll.scorecard_by_host.all));
    assert.ok(Array.isArray(poll.scorecard_by_host.local));
    const summary = (await client.request('tools/call', { name: 'hufu_board_summary', arguments: {} })).result.structuredContent;
    assert.equal(summary.bulletin_total, undefined);
    assert.equal(summary.bulletin_today, undefined);
    assert.equal(summary.scorecard_by_host, undefined);

    const state = await client.request('tools/call', { name: 'hufu_ui_doc_preview', arguments: { _ui_token: uiToken, doc: 'state' } });
    assert.equal(state.result.isError ?? false, false);
    const stateBody = state.result.structuredContent as { text: string; truncated: boolean; bytes: number };
    assert.match(stateBody.text, /\[REDACTED_SECRET\]/);
    assert.match(stateBody.text, /STATE_BODY_OK/);
    assert.equal(stateBody.text.includes(secret), false);
    assert.equal(stateBody.text.includes('TAIL_MARKER_BEYOND_16K'), false);
    assert.equal(stateBody.truncated, true);
    assert.ok(stateBody.bytes > 16384);
    assert.ok(stateBody.text.length <= 16384);

    const rootHo = await client.request('tools/call', { name: 'hufu_ui_doc_preview', arguments: { _ui_token: uiToken, doc: 'handoff' } });
    assert.match((rootHo.result.structuredContent as { text: string }).text, /ROOT_HANDOFF_OK/);
    const slot = await client.request('tools/call', { name: 'hufu_ui_doc_preview', arguments: { _ui_token: uiToken, doc: 'handoff', owner: 'abc123def' } });
    const slotText = (slot.result.structuredContent as { text: string }).text;
    assert.match(slotText, /SLOT_OK/);
    assert.match(slotText, /\[REDACTED_SECRET\]/);
    assert.equal(slotText.includes(gh), false);

    const badDoc = await client.request('tools/call', { name: 'hufu_ui_doc_preview', arguments: { _ui_token: uiToken, doc: 'notes' } });
    assert.equal(badDoc.result.isError, true);
    assert.match(textOf(badDoc), /invalid_doc/);
    const badOwnerOnState = await client.request('tools/call', { name: 'hufu_ui_doc_preview', arguments: { _ui_token: uiToken, doc: 'state', owner: 'abc123def' } });
    assert.equal(badOwnerOnState.result.isError, true);
    assert.match(textOf(badOwnerOnState), /invalid_owner/);
    const traversal = await client.request('tools/call', { name: 'hufu_ui_doc_preview', arguments: { _ui_token: uiToken, doc: 'handoff', owner: '../etc/passwd' } });
    assert.equal(traversal.result.isError, true);
    assert.match(textOf(traversal), /invalid_owner/);
    const missing = await client.request('tools/call', { name: 'hufu_ui_doc_preview', arguments: { _ui_token: uiToken, doc: 'handoff', owner: 'deadbeef' } });
    assert.equal(missing.result.isError, true);
    assert.match(textOf(missing), /missing_doc/);

    fs.rmSync(path.join(hufuDir, 'handoffs'), { recursive: true, force: true });
    const extHo = path.join(root, 'ext-ho');
    fs.mkdirSync(extHo);
    fs.writeFileSync(path.join(extHo, 'abc123def.md'), 'LEAK_OUTSIDE\n');
    fs.symlinkSync(extHo, path.join(hufuDir, 'handoffs'), 'junction');
    const leakedSlot = await client.request('tools/call', { name: 'hufu_ui_doc_preview', arguments: { _ui_token: uiToken, doc: 'handoff', owner: 'abc123def' } });
    assert.equal(leakedSlot.result.isError, true);
    assert.match(textOf(leakedSlot), /unsafe_path/);
    assert.equal(textOf(leakedSlot).includes('LEAK_OUTSIDE'), false);
    assert.equal(fs.readFileSync(path.join(extHo, 'abc123def.md'), 'utf8'), 'LEAK_OUTSIDE\n');

    try { fs.unlinkSync(path.join(hufuDir, 'handoffs')); } catch {}
    const ext = path.join(root, 'ext-hufu');
    fs.mkdirSync(ext);
    fs.writeFileSync(path.join(ext, 'STATE.md'), 'JUNCTION_SECRET_MARKER\n');
    fs.rmSync(hufuDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    fs.symlinkSync(ext, hufuDir, 'junction');
    const leakedRoot = await client.request('tools/call', { name: 'hufu_ui_doc_preview', arguments: { _ui_token: uiToken, doc: 'state' } });
    assert.equal(leakedRoot.result.isError, true);
    assert.match(textOf(leakedRoot), /unsafe_path/);
    assert.equal(textOf(leakedRoot).includes('JUNCTION_SECRET_MARKER'), false);
    assert.equal(fs.readFileSync(path.join(ext, 'STATE.md'), 'utf8'), 'JUNCTION_SECRET_MARKER\n');
  } finally {
    await client.close();
    await new Promise((r) => setTimeout(r, 150));
    try { fs.unlinkSync(path.join(repo, '.hufu')); } catch {}
    try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch {}
  }
});

test('doc preview stays inside an already open workspace and ignores cwd', async () => {
  const root = tmpDir('hufu-t3-wsdoc-');
  const pluginDir = path.join(root, 'plugin');
  const repoB = path.join(root, 'repo-b');
  const poison = path.join(root, 'poison');
  fs.mkdirSync(pluginDir);
  fs.writeFileSync(path.join(pluginDir, 'plugin.json'), '{"name":"hufu-agy"}');
  fs.mkdirSync(repoB, { recursive: true });
  fs.mkdirSync(path.join(poison, '.hufu'), { recursive: true });
  fs.writeFileSync(path.join(poison, '.hufu', 'STATE.md'), 'POISON_MARKER\n');
  git(repoB, ['init', '-b', 'main']);
  git(repoB, ['config', 'user.email', 'wsdoc@example.com']);
  git(repoB, ['config', 'user.name', 'wsdoc']);
  fs.writeFileSync(path.join(repoB, 'README.md'), 'b\n');
  git(repoB, ['add', 'README.md']);
  git(repoB, ['commit', '-m', 'init']);
  fs.mkdirSync(path.join(repoB, '.hufu'), { recursive: true });
  fs.writeFileSync(path.join(repoB, '.hufu', 'config.json'), JSON.stringify({ schema_version: 1, tracker: { kind: 'local', target_branch: 'main' } }));
  const userCfgPath = path.join(root, 'user-config.json');
  fs.writeFileSync(userCfgPath, JSON.stringify({ schema_version: 1, trusted_workspaces: [repoB], runner: { command: 'builtin' } }));
  const env: NodeJS.ProcessEnv = { ...process.env, HUFU_USER_CONFIG: userCfgPath, HUFU_APP_HTML: path.join(process.cwd(), 'dist', 'app.html') };
  delete env.HUFU_CWD;
  delete env.HUFU_DB_PATH;
  delete env.HUFU_SKIP_BOOT_RECONCILE;
  const client = new McpClient(path.join(process.cwd(), 'dist', 'mcp-server.mjs'), env, { cwd: pluginDir });
  const textOf = (res: { result?: { content?: Array<{ text?: string }>; isError?: boolean } }): string => res.result?.content?.[0]?.text ?? '';
  try {
    await client.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'wsdoc', version: '1.0' } });
    const html = (await client.request('resources/read', { uri: 'ui://hufu/panel' })).result.contents[0].text as string;
    const uiToken = html.match(/__HUFU_UI_TOKEN__="([0-9a-f]+)"/)![1]!;
    const unknown = await client.request('tools/call', { name: 'hufu_ui_doc_preview', arguments: { _ui_token: uiToken, doc: 'state', workspace: pathHash(repoB) } });
    assert.equal(unknown.result.isError, true);
    assert.match(textOf(unknown), /unknown_workspace/);
    assert.equal(fs.existsSync(path.join(repoB, '.hufu', 'STATE.md')), false);
    const viaCwd = await client.request('tools/call', { name: 'hufu_ui_doc_preview', arguments: { _ui_token: uiToken, doc: 'state', cwd: poison, workspace: 'not-a-workspace' } });
    assert.equal(viaCwd.result.isError, true);
    assert.equal(textOf(viaCwd).includes('POISON_MARKER'), false);
    assert.equal(fs.existsSync(path.join(repoB, '.hufu', 'STATE.md')), false);
    assert.equal(fs.readFileSync(path.join(poison, '.hufu', 'STATE.md'), 'utf8'), 'POISON_MARKER\n');
  } finally {
    await client.close();
    await new Promise((r) => setTimeout(r, 150));
    try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch {}
  }
});

test('receipt ingest waits until the worker is gone and keeps a dead done receipt', async () => {
  const root = tmpDir('hufu-t3-receipt-');
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  git(repo, ['init', '-b', 'main']);
  git(repo, ['config', 'user.email', 'rcpt@example.com']);
  git(repo, ['config', 'user.name', 'rcpt']);
  fs.writeFileSync(path.join(repo, 'README.md'), 'rcpt\n');
  git(repo, ['add', 'README.md']);
  git(repo, ['commit', '-m', 'init']);
  const baseSha = git(repo, ['rev-parse', 'HEAD']);
  fs.mkdirSync(path.join(repo, '.hufu'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.hufu', 'config.json'), JSON.stringify({
    schema_version: 1,
    tracker: { kind: 'local', target_branch: 'main' },
    runner: { command: 'builtin', target_host: 'local', coding_executors: ['codex'], review_executors: ['claude'] },
    workflow: { auto_merge: false },
  }));
  const dbPath = path.join(root, 'hufu.sqlite');
  const userCfgPath = path.join(root, 'user-config.json');
  fs.writeFileSync(userCfgPath, JSON.stringify({ schema_version: 1, runner: { command: 'builtin' }, workflow: { auto_merge: false } }));
  const unk = path.join(root, 'unk-receipt.json');
  const bare = path.join(root, 'nokind-receipt.json');
  const liveDir = path.join(root, 'live-run');
  const doneFile = path.join(root, 'done-receipt.json');
  fs.mkdirSync(liveDir);
  fs.writeFileSync(unk, JSON.stringify({ schema_version: 1, dispatch_id: 'D-UNK-1', remote: 'unknown', kind: 'error', summary: 'lost start' }));
  fs.writeFileSync(bare, JSON.stringify({ schema_version: 1, dispatch_id: 'D-NOKIND-1', remote: 'dead' }));
  fs.writeFileSync(path.join(liveDir, 'receipt.json'), JSON.stringify({ schema_version: 1, dispatch_id: 'D-LIVE-1', remote: 'dead', kind: 'done', exit_code: 0, summary: 'still running' }));
  const liveWorker = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20000)', path.join(liveDir, 'state.json')], { shell: false, windowsHide: true, stdio: 'ignore' });
  fs.writeFileSync(path.join(liveDir, 'worker.pid'), String(liveWorker.pid));
  fs.writeFileSync(doneFile, JSON.stringify({ schema_version: 1, dispatch_id: 'D-DONE-1', remote: 'dead', kind: 'done', exit_code: 0, summary: 'coded' }));
  const seed = new HufuStore(dbPath);
  const now = seed.now();
  const ticket = (id: string, branch: string) => seed.putTicket({ id, title: id, state: 'launching', revision: 1, host: 'local', worktree: repo, branch, target_branch: 'main', base_sha: baseSha, head_sha: null, reviewed_sha: null, author_family: 'grok', mr_iid: null, mr_url: null, start_fails: 0, review_fails: 0, hops: 0, pending_input_json: '[]', updated_at: now });
  ticket('T-UNK', 'feat/unk');
  ticket('T-NOKIND', 'feat/nokind');
  ticket('T-LIVE', 'feat/live');
  ticket('T-DONE', 'feat/done');
  seed.insertDispatch({ dispatch_id: 'D-UNK-1', ticket_id: 'T-UNK', revision: 1, role: 'impl', executor: 'grok-rev', family: 'grok', host: 'local', state: 'inflight', remote_handle: null, exit_code: null, error_code: null, retry_after_at: null, receipt_path: unk, created_at: now, finished_at: null });
  seed.insertDispatch({ dispatch_id: 'D-NOKIND-1', ticket_id: 'T-NOKIND', revision: 1, role: 'impl', executor: 'grok-rev', family: 'grok', host: 'local', state: 'inflight', remote_handle: null, exit_code: null, error_code: null, retry_after_at: null, receipt_path: bare, created_at: now, finished_at: null });
  seed.insertDispatch({ dispatch_id: 'D-LIVE-1', ticket_id: 'T-LIVE', revision: 1, role: 'impl', executor: 'grok-rev', family: 'grok', host: 'local', state: 'inflight', remote_handle: null, exit_code: null, error_code: null, retry_after_at: null, receipt_path: path.join(liveDir, 'receipt.json'), created_at: now, finished_at: null });
  seed.insertDispatch({ dispatch_id: 'D-DONE-1', ticket_id: 'T-DONE', revision: 1, role: 'impl', executor: 'grok-rev', family: 'grok', host: 'local', state: 'inflight', remote_handle: null, exit_code: null, error_code: null, retry_after_at: null, receipt_path: doneFile, created_at: now, finished_at: null });
  seed.db.close();
  const client = new McpClient(path.join(process.cwd(), 'dist', 'mcp-server.mjs'), {
    ...process.env,
    HUFU_CWD: repo,
    HUFU_DB_PATH: dbPath,
    HUFU_USER_CONFIG: userCfgPath,
    HUFU_APP_HTML: path.join(process.cwd(), 'dist', 'app.html'),
    HUFU_SKIP_BOOT_RECONCILE: '1',
  });
  const eventsOf = async (id: string) => ((await client.request('tools/call', { name: 'hufu_why', arguments: { ticket_id: id } })).result.structuredContent.events ?? []) as Array<{ event_type: string }>;
  try {
    await client.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'rcpt', version: '1.0' } });
    const html = (await client.request('resources/read', { uri: 'ui://hufu/panel' })).result.contents[0].text as string;
    const uiToken = html.match(/__HUFU_UI_TOKEN__="([0-9a-f]+)"/)![1]!;
    await client.request('tools/call', { name: 'hufu_ui_poll', arguments: { _ui_token: uiToken, force: true } });
    const unkEv = await eventsOf('T-UNK');
    const bareEv = await eventsOf('T-NOKIND');
    const liveEv = await eventsOf('T-LIVE');
    const doneEv = await eventsOf('T-DONE');
    assert.equal(unkEv.some((e) => e.event_type === 'impl_done'), false);
    assert.equal(bareEv.some((e) => e.event_type === 'impl_done'), false);
    assert.equal(liveEv.some((e) => e.event_type === 'impl_done'), false);
    assert.equal(doneEv.some((e) => e.event_type === 'impl_done'), true);
  } finally {
    try { liveWorker.kill(); } catch {}
    await client.close();
    await new Promise((r) => setTimeout(r, 150));
    try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch {}
  }
});

test('liveness_unknown + recycled-PID ingest, generic stop + cancel_uncertain stop retention, and review_stuck retry_review', async () => {
  const root = tmpDir('hufu-w2b-liveness-');
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  git(repo, ['init', '-b', 'main']);
  git(repo, ['config', 'user.email', 'live@example.com']);
  git(repo, ['config', 'user.name', 'live']);
  fs.writeFileSync(path.join(repo, 'README.md'), 'liveness\n');
  git(repo, ['add', 'README.md']);
  git(repo, ['commit', '-m', 'init']);
  const baseSha = git(repo, ['rev-parse', 'HEAD']);
  git(repo, ['checkout', '-b', 'feat/unmerged']);
  fs.writeFileSync(path.join(repo, 'feat.txt'), 'feat\n');
  git(repo, ['add', 'feat.txt']);
  git(repo, ['commit', '-m', 'feat']);
  const headSha = git(repo, ['rev-parse', 'HEAD']);
  git(repo, ['checkout', 'main']);
  const revWt = path.join(root, 'wt-rev-stuck');
  git(repo, ['worktree', 'add', '-b', 'feat/rev-stuck', revWt, headSha]);
  const runnerScript = path.join(root, 'stub-runner.mjs');
  const revStartsFile = path.join(root, 'rev-starts.json');
  fs.writeFileSync(revStartsFile, '[]');
  fs.writeFileSync(runnerScript, `
import fs from 'node:fs';
const op = process.argv[2];
const reqIdx = process.argv.indexOf('--request');
const req = reqIdx >= 0 ? JSON.parse(fs.readFileSync(process.argv[reqIdx + 1], 'utf8')) : {};
if (op === 'start') {
  const arr = JSON.parse(fs.readFileSync(${JSON.stringify(revStartsFile)}, 'utf8'));
  arr.push({ dispatch_id: req.dispatch_id, role: req.role, executor: req.executor });
  fs.writeFileSync(${JSON.stringify(revStartsFile)}, JSON.stringify(arr));
  fs.writeFileSync(req.receipt_path, JSON.stringify({ schema_version: 1, dispatch_id: req.dispatch_id, remote: 'alive', kind: 'started' }));
  process.stdout.write(JSON.stringify({ schema_version: 1, dispatch_id: req.dispatch_id, remote: 'alive', kind: 'started' }));
} else if (op === 'status') {
  if (req.dispatch_id === 'D-UNK-STATUS') {
    process.stdout.write(JSON.stringify({ schema_version: 1, dispatch_id: req.dispatch_id, remote: 'unknown', summary: 'probe unavailable' }));
  } else if (req.dispatch_id === 'D-REUSE-DEAD' || req.dispatch_id === 'D-CU-GONE') {
    process.stdout.write(JSON.stringify({ schema_version: 1, dispatch_id: req.dispatch_id, remote: 'dead', kind: 'error', summary: req.dispatch_id === 'D-REUSE-DEAD' ? 'pid reused: command mark mismatch' : 'exited' }));
  } else {
    process.stdout.write(JSON.stringify({ schema_version: 1, dispatch_id: req.dispatch_id, remote: 'alive', kind: 'started' }));
  }
} else if (op === 'cancel') {
  process.stdout.write(JSON.stringify({ schema_version: 1, dispatch_id: req.dispatch_id, remote: 'dead' }));
} else {
  process.stdout.write('{}');
}
`);
  fs.mkdirSync(path.join(repo, '.hufu'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.hufu', 'config.json'), JSON.stringify({
    schema_version: 1,
    tracker: { kind: 'local', target_branch: 'main' },
    runner: { target_host: 'local', coding_executors: ['codex'], review_executors: ['claude'] },
    workflow: { auto_merge: false },
  }));
  const dbPath = path.join(root, 'hufu.sqlite');
  const userCfgPath = path.join(root, 'user-config.json');
  fs.writeFileSync(userCfgPath, JSON.stringify({ schema_version: 1, runner: { command: process.execPath, args: [runnerScript], admission: { enabled: false } }, workflow: { auto_merge: false } }));

  const reuseDir = path.join(root, 'reuse-run');
  fs.mkdirSync(reuseDir);
  fs.writeFileSync(path.join(reuseDir, 'worker.pid'), String(process.pid));
  const reuseRcpt = path.join(reuseDir, 'receipt.json');
  fs.writeFileSync(reuseRcpt, JSON.stringify({ schema_version: 1, dispatch_id: 'D-REUSE-DEAD', remote: 'alive', kind: 'started' }));
  const unkRcpt = path.join(root, 'unk-status.json');
  fs.writeFileSync(unkRcpt, JSON.stringify({ schema_version: 1, dispatch_id: 'D-UNK-STATUS', remote: 'alive', kind: 'started' }));

  const seed = new HufuStore(dbPath);
  const now = seed.now();
  const mk = (id: string, branch: string, state: 'running' | 'waiting_human' | 'cancel_uncertain', extra: Partial<Parameters<HufuStore['putTicket']>[0]> = {}) => seed.putTicket({
    id, title: id, state, revision: 1, host: 'local', worktree: repo, branch, target_branch: 'main',
    base_sha: baseSha, head_sha: headSha, reviewed_sha: null, author_family: 'grok',
    mr_iid: null, mr_url: null, start_fails: 0, review_fails: 0, hops: 1,
    pending_input_json: '[]', updated_at: now, ...extra,
  });
  mk('T-UNK-POLL', 'feat/unk-poll', 'running');
  seed.insertDispatch({ dispatch_id: 'D-UNK-STATUS', ticket_id: 'T-UNK-POLL', revision: 1, role: 'impl', executor: 'codex', family: 'openai', host: 'local', state: 'inflight', remote_handle: null, exit_code: null, error_code: null, retry_after_at: null, receipt_path: unkRcpt, created_at: now, finished_at: null });

  mk('T-REUSE-POLL', 'feat/reuse-poll', 'running');
  seed.insertDispatch({ dispatch_id: 'D-REUSE-POLL', ticket_id: 'T-REUSE-POLL', revision: 1, role: 'impl', executor: 'codex', family: 'openai', host: 'local', state: 'inflight', remote_handle: null, exit_code: null, error_code: null, retry_after_at: null, receipt_path: reuseRcpt, created_at: now, finished_at: null });
  // Update dispatch_id in T-REUSE-POLL row to match stub script
  seed.db.prepare(`UPDATE dispatches SET dispatch_id='D-REUSE-DEAD' WHERE ticket_id='T-REUSE-POLL'`).run();

  mk('T-ASK-STOP', 'feat/ask-stop', 'waiting_human');
  seed.putCard({ id: 'card:T-ASK-STOP:1', ticket_id: 'T-ASK-STOP', expected_revision: 1, kind: 'ask', title: 'ask', body: 'stop me', options_json: JSON.stringify(['continue', 'stop']), decision: null, decided_at: null });

  mk('T-STOP-CU', 'feat/stop-cu', 'cancel_uncertain');
  seed.putCard({ id: 'card:T-STOP-CU:ask', ticket_id: 'T-STOP-CU', expected_revision: 1, kind: 'ask', title: 'ask', body: 'stopped earlier', options_json: JSON.stringify(['stop']), decision: 'stop', decided_at: now });
  seed.putCard({ id: 'card:T-STOP-CU:cu', ticket_id: 'T-STOP-CU', expected_revision: 1, kind: 'cancel_uncertain', title: 'cu', body: 'D-CU-GONE', options_json: JSON.stringify(['confirmed_dead', 'confirmed_dead_stop']), decision: null, decided_at: null });
  seed.insertDispatch({ dispatch_id: 'D-CU-GONE', ticket_id: 'T-STOP-CU', revision: 1, role: 'impl', executor: 'codex', family: 'openai', host: 'local', state: 'error', remote_handle: null, exit_code: null, error_code: null, retry_after_at: null, receipt_path: path.join(root, 'cu-gone.json'), created_at: now, finished_at: now });

  mk('T-REV-STUCK', 'feat/rev-stuck', 'waiting_human', { worktree: revWt });
  seed.putCard({ id: 'card:T-REV-STUCK:review_stuck:1', ticket_id: 'T-REV-STUCK', expected_revision: 1, kind: 'ask', title: 'review stuck', body: 'timeout', options_json: JSON.stringify(['retry_review', 'stop']), decision: null, decided_at: null });
  seed.db.close();

  const client = new McpClient(path.join(process.cwd(), 'dist', 'mcp-server.mjs'), {
    ...process.env,
    HUFU_CWD: repo,
    HUFU_DB_PATH: dbPath,
    HUFU_USER_CONFIG: userCfgPath,
    HUFU_APP_HTML: path.join(process.cwd(), 'dist', 'app.html'),
    HUFU_SKIP_BOOT_RECONCILE: '1',
  });
  const detailOf = async (uiToken: string, id: string) => (await client.request('tools/call', { name: 'hufu_ui_ticket_detail', arguments: { _ui_token: uiToken, ticket_id: id } })).result.structuredContent as { ticket: { state: string; revision: number }; events: Array<{ event_type: string }> };
  try {
    await client.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'live', version: '1.0' } });
    const html = (await client.request('resources/read', { uri: 'ui://hufu/panel' })).result.contents[0].text as string;
    const uiToken = html.match(/__HUFU_UI_TOKEN__="([0-9a-f]+)"/)![1]!;

    await client.request('tools/call', { name: 'hufu_ui_poll', arguments: { _ui_token: uiToken, force: true } });
    const unkDet = await detailOf(uiToken, 'T-UNK-POLL');
    assert.equal(unkDet.ticket.state, 'running');
    assert.equal(unkDet.events.some((e) => e.event_type === 'liveness_unknown'), true);

    const reuseDet = await detailOf(uiToken, 'T-REUSE-POLL');
    assert.equal(reuseDet.ticket.state, 'queued');
    assert.equal(reuseDet.events.some((e) => e.event_type === 'start_fail'), true);

    const stopRes = await client.request('tools/call', { name: 'hufu_answer_card', arguments: { card_id: 'card:T-ASK-STOP:1', decision: 'stop' } });
    assert.equal(stopRes.result.isError ?? false, false, JSON.stringify(stopRes.result));
    assert.equal((await detailOf(uiToken, 'T-ASK-STOP')).ticket.state, 'stopped');

    // D-CU-GONE is dead -> syncInflight cuAutoConfirm converges card:T-STOP-CU:cu while retaining prior stop -> stopped
    assert.equal((await detailOf(uiToken, 'T-STOP-CU')).ticket.state, 'stopped');

    const revRes = await client.request('tools/call', { name: 'hufu_answer_card', arguments: { card_id: 'card:T-REV-STUCK:review_stuck:1', decision: 'retry_review' } });
    assert.equal(revRes.result.isError ?? false, false, JSON.stringify(revRes.result));
    const revDet = await detailOf(uiToken, 'T-REV-STUCK');
    assert.equal(revDet.ticket.revision, 2);
    assert.equal(revDet.events.some((e) => e.event_type === 'retry_review'), true);

    await client.request('tools/call', { name: 'hufu_ui_poll', arguments: { _ui_token: uiToken, force: true } });
    const started = JSON.parse(fs.readFileSync(revStartsFile, 'utf8')) as Array<{ role: string; executor: string }>;
    assert.equal(started.some((s) => s.role === 'review'), true);
    assert.equal(started.some((s) => s.role === 'impl'), false);
  } finally {
    await client.close();
    await new Promise((r) => setTimeout(r, 150));
    try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch {}
  }
});

test('mcp submit persists specs, rejects bad verify argv, guards wave file collisions, and returns watch_cmd plus a readable why', async () => {
  const root = tmpDir('hufu-w3spec-');
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  git(repo, ['init', '-b', 'main']);
  git(repo, ['config', 'user.email', 'e2e@example.com']);
  git(repo, ['config', 'user.name', 'e2e']);
  fs.writeFileSync(path.join(repo, 'README.md'), 'base\n');
  git(repo, ['add', 'README.md']);
  git(repo, ['commit', '-m', 'init']);
  const baseSha = git(repo, ['rev-parse', 'HEAD']);
  fs.mkdirSync(path.join(repo, '.hufu'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.hufu', 'config.json'), JSON.stringify({
    schema_version: 1,
    tracker: { kind: 'local', target_branch: 'main' },
    runner: { target_host: 'local', coding_executors: ['codex'], review_executors: ['claude'] },
    workflow: { review_mode: 'single', auto_merge: false },
  }));
  const dbPath = path.join(root, 'hufu.sqlite');
  const userCfgPath = path.join(root, 'user-config.json');
  fs.writeFileSync(userCfgPath, JSON.stringify({
    schema_version: 1,
    runner: { command: process.execPath, args: [], admission: { enabled: false }, coding_executors: ['codex'], review_executors: ['claude'] },
    workflow: { review_mode: 'single', auto_merge: false },
    trusted_workspaces: [repo],
  }));
  const client = new McpClient(path.join(process.cwd(), 'dist', 'mcp-server.mjs'), {
    ...process.env,
    HUFU_CWD: repo,
    HUFU_DB_PATH: dbPath,
    HUFU_USER_CONFIG: userCfgPath,
    HUFU_APP_HTML: path.join(process.cwd(), 'dist', 'app.html'),
    HUFU_SKIP_BOOT_RECONCILE: '1',
  });
  const call = (name: string, args: Record<string, unknown>) => client.request('tools/call', { name, arguments: args });
  const errText = (res: { result?: { content?: Array<{ text?: string }> } }) => String(res.result?.content?.[0]?.text ?? '');
  const absent = async (id: string) => {
    const why = await call('hufu_why', { ticket_id: id });
    assert.equal(why.result.isError ?? false, false, errText(why));
    assert.equal(why.result.structuredContent.events.length, 0, id);
  };
  let n = 0;
  const item = (id: string, extra: Record<string, unknown> = {}) => {
    n += 1;
    return {
      id, title: id, worktree: path.join(root, `wt-${n}`), branch: `feat/w3-${n}`, base_sha: baseSha, kick: false, ...extra,
    };
  };
  try {
    await client.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'w3spec', version: '1.0' } });
    const listed = await client.request('tools/list');
    const tools = listed.result.tools as Array<{ name: string; inputSchema?: { properties?: Record<string, any> } }>;
    for (const name of ['hufu_submit_ticket', 'hufu_submit_wave']) {
      const tool = tools.find((t) => t.name === name);
      const props = name === 'hufu_submit_wave' ? tool?.inputSchema?.properties?.tickets?.items?.properties : tool?.inputSchema?.properties;
      assert.equal(props?.allowed_files?.type, 'array', name);
      assert.equal(props?.verify_commands?.type, 'array', name);
      assert.equal(props?.verify_commands?.items?.type, 'array', name);
      assert.equal(props?.review_group?.type, 'string', name);
    }

    const hooks = path.resolve(process.cwd(), 'dist', 'hooks.mjs');
    const watch = `node "${hooks}" watch --cwd "${path.resolve(repo)}" --interval 3000 --timeout 1800`;
    const spec = await call('hufu_submit_ticket', item('T-SPEC', {
      allowed_files: ['src/', 'docs/a.md', 'src\\ok.ts'],
      verify_commands: [[process.execPath, '-e', 'process.exit(0)']],
      review_group: '  billing  ',
    }));
    assert.equal(spec.result.isError ?? false, false, errText(spec));
    const specTicket = spec.result.structuredContent.ticket;
    assert.deepEqual(specTicket.allowed_files, ['src', 'docs/a.md', 'src/ok.ts']);
    assert.deepEqual(specTicket.verify_commands, [[process.execPath, '-e', 'process.exit(0)']]);
    assert.equal(specTicket.review_group, 'billing');
    assert.equal(spec.result.structuredContent.watch_cmd, watch);
    assert.equal(spec.result.structuredContent.kicked, null);
    const specWhy = await call('hufu_why', { ticket_id: 'T-SPEC' });
    assert.equal(specWhy.result.content[0].text, `【虎符 · 因果】\n${specWhy.result.structuredContent.summary}`);
    assert.match(specWhy.result.structuredContent.summary, /T-SPEC \[queued\]/);
    assert.match(specWhy.result.structuredContent.summary, /提交\(upsert\)/);

    const blankGroup = await call('hufu_submit_ticket', item('T-BLANK-GROUP', { review_group: '   ' }));
    assert.equal(blankGroup.result.isError ?? false, false, errText(blankGroup));
    assert.equal(blankGroup.result.structuredContent.ticket.review_group, null);
    assert.equal(blankGroup.result.structuredContent.watch_cmd, watch);

    const parent = await call('hufu_submit_ticket', item('T-DEP-PARENT'));
    assert.equal(parent.result.structuredContent.watch_cmd, watch);
    const blocked = await call('hufu_submit_ticket', { ...item('T-DEP-CHILD', { depends_on: ['T-DEP-PARENT'] }), kick: true });
    assert.equal(blocked.result.isError ?? false, false, errText(blocked));
    assert.deepEqual(blocked.result.structuredContent.blocked_by, ['T-DEP-PARENT']);
    assert.equal(blocked.result.structuredContent.kicked.reason, 'blocked_by_deps');
    assert.equal(blocked.result.structuredContent.watch_cmd, watch);

    for (const verify_commands of ['npm test', ['npm', 'test']]) {
      const id = `T-BAD-VERIFY-${n + 1}`;
      const bad = await call('hufu_submit_ticket', item(id, { verify_commands }));
      assert.equal(bad.result.isError, true);
      assert.match(errText(bad), /invalid_verify_commands/);
      await absent(id);
    }
    const badPath = await call('hufu_submit_ticket', item('T-BAD-PATH', { allowed_files: ['../etc/passwd'] }));
    assert.equal(badPath.result.isError, true);
    assert.match(errText(badPath), /invalid_allowed_files/);
    await absent('T-BAD-PATH');
    const badGroup = await call('hufu_submit_ticket', item('T-BAD-GROUP', { review_group: 'pay\ngroup' }));
    assert.equal(badGroup.result.isError, true);
    assert.match(errText(badGroup), /invalid_review_group/);
    await absent('T-BAD-GROUP');

    const collide = await call('hufu_submit_wave', {
      kick: false,
      tickets: [
        item('T-COL-A', { allowed_files: ['src'] }),
        item('T-COL-B', { allowed_files: ['src/engine.ts'] }),
      ],
    });
    assert.equal(collide.result.isError, true);
    assert.match(errText(collide), /allowed_files_collision: T-COL-A x T-COL-B \[src ~ src\/engine\.ts\]/);
    await absent('T-COL-A');
    await absent('T-COL-B');
    const alone = await call('hufu_submit_ticket', item('T-COL-A', { allowed_files: ['src'] }));
    assert.equal(alone.result.isError ?? false, false, errText(alone));
    assert.equal(alone.result.structuredContent.watch_cmd, watch);

    const exact = await call('hufu_submit_wave', {
      kick: false,
      tickets: [
        item('T-EX-A', { allowed_files: ['docs/a.md'] }),
        item('T-EX-B', { allowed_files: ['docs/a.md'] }),
      ],
    });
    assert.equal(exact.result.isError, true);
    assert.match(errText(exact), /allowed_files_collision: T-EX-A x T-EX-B \[docs\/a\.md\]/);
    await absent('T-EX-A');
    await absent('T-EX-B');

    const ext = await call('hufu_submit_ticket', item('T-SHARE-EXT'));
    assert.equal(ext.result.isError ?? false, false, errText(ext));
    const shared = await call('hufu_submit_wave', {
      kick: false,
      tickets: [
        item('T-SHARE-P', { depends_on: ['T-SHARE-EXT'], allowed_files: ['src'] }),
        item('T-SHARE-Q', { depends_on: ['T-SHARE-EXT'], allowed_files: ['src/x.ts'] }),
      ],
    });
    assert.equal(shared.result.isError, true);
    assert.match(errText(shared), /T-SHARE-P x T-SHARE-Q/);
    assert.match(errText(shared), /src ~ src\/x\.ts/);
    await absent('T-SHARE-P');
    await absent('T-SHARE-Q');

    const ordered = await call('hufu_submit_wave', {
      kick: false,
      tickets: [
        item('T-ORD-A', { allowed_files: ['src'] }),
        item('T-ORD-B', { depends_on: ['T-ORD-A'], allowed_files: ['src/engine.ts'] }),
      ],
    });
    assert.equal(ordered.result.isError ?? false, false, errText(ordered));
    assert.deepEqual(ordered.result.structuredContent.kicked, []);
    assert.equal(ordered.result.structuredContent.watch_cmd, watch);
    assert.equal(ordered.result.structuredContent.tickets.length, 2);

    const viaExt = await call('hufu_submit_ticket', item('T-VIA-EXT', { depends_on: ['T-VIA-C'] }));
    assert.equal(viaExt.result.isError ?? false, false, errText(viaExt));
    const via = await call('hufu_submit_wave', {
      kick: false,
      tickets: [
        item('T-VIA-A', { depends_on: ['T-VIA-EXT'], allowed_files: ['lib'] }),
        item('T-VIA-C', { allowed_files: ['lib/a.ts'] }),
      ],
    });
    assert.equal(via.result.isError ?? false, false, errText(via));
    assert.equal(via.result.structuredContent.watch_cmd, watch);

    const chain = await call('hufu_submit_wave', {
      kick: false,
      tickets: [
        item('T-CH-B', { allowed_files: ['pkg'] }),
        item('T-CH-A', { depends_on: ['T-CH-B'], allowed_files: ['other'] }),
        item('T-CH-C', { depends_on: ['T-CH-A'], allowed_files: ['pkg/c.ts'] }),
      ],
    });
    assert.equal(chain.result.isError ?? false, false, errText(chain));

    const apart = await call('hufu_submit_wave', {
      kick: false,
      tickets: [
        item('T-APART-1', { allowed_files: ['src'] }),
        item('T-APART-2', { allowed_files: ['src2'] }),
      ],
    });
    assert.equal(apart.result.isError ?? false, false, errText(apart));

    const oneSide = await call('hufu_submit_wave', {
      kick: false,
      tickets: [
        item('T-ONESIDE-1', { allowed_files: ['src'] }),
        item('T-ONESIDE-2'),
      ],
    });
    assert.equal(oneSide.result.isError ?? false, false, errText(oneSide));

    const badWave = await call('hufu_submit_wave', {
      kick: false,
      tickets: [
        item('T-BADV-1', { allowed_files: ['docs'] }),
        item('T-BADV-2', { verify_commands: 'npm test', allowed_files: ['docs'] }),
      ],
    });
    assert.equal(badWave.result.isError, true);
    assert.match(errText(badWave), /invalid_verify_commands/);
    await absent('T-BADV-1');
    await absent('T-BADV-2');

    const why0 = await call('hufu_why', { ticket_id: 'T-NO-SUCH' });
    assert.equal(why0.result.structuredContent.summary, '尚无审计事件');
    assert.equal(why0.result.content[0].text, '【虎符 · 因果】\n尚无审计事件');
    assert.equal(why0.result.structuredContent.events.length, 0);

    const whyTicket = await call('hufu_submit_ticket', item('T-WHY', { title: 'readable why' }));
    assert.equal(whyTicket.result.isError ?? false, false, errText(whyTicket));
    const side = new HufuStore(dbPath);
    try {
      for (let i = 0; i < 11; i += 1) side.audit('T-WHY', 'append', `note ${i}`);
      const secret = 'sk-' + 'abcdefghijklmnopqrstuvwxyz123456';
      side.audit('T-WHY', 'append', secret);
    } finally { side.db.close(); }
    const why = await call('hufu_why', { ticket_id: 'T-WHY' });
    const summary = why.result.structuredContent.summary as string;
    assert.equal(typeof summary, 'string');
    assert.equal(why.result.content[0].text, `【虎符 · 因果】\n${summary}`);
    assert.match(summary, /T-WHY \[queued\] 「readable why」/);
    assert.match(summary, /追加需求\(append\): \[REDACTED_SECRET\]/);
    assert.match(summary, /（仅最近 10 条）/);
    assert.equal(summary.includes('提交(upsert)'), false);
    assert.ok([...summary].length <= 800);
    assert.equal(JSON.stringify(why.result).includes('sk-' + 'abcdefghijklmnopqrstuvwxyz123456'), false);
    const whyEvents = why.result.structuredContent.events as Array<{ event_type: string }>;
    assert.ok(whyEvents.length > 10);
    assert.equal(whyEvents.some((e) => e.event_type === 'upsert'), true);

    const argvSecret = 's3cret-value';
    const titleSecret = 'supersecretvalue';
    const secretCmds = [[process.execPath, '--password', argvSecret, '-e', 'process.exit(0)']];
    const secret = await call('hufu_submit_ticket', item('T-SECRET', {
      title: `rotate PASSWORD=${titleSecret} now`,
      verify_commands: secretCmds,
    }));
    assert.equal(secret.result.isError ?? false, false, errText(secret));
    assert.equal(JSON.stringify(secret.result).includes(argvSecret), false);
    assert.match(JSON.stringify(secret.result.structuredContent.ticket.verify_commands), /\[REDACTED_SECRET\]/);
    const blockedSecret = await call('hufu_submit_ticket', { ...item('T-SECRET-DEP', { depends_on: ['T-DEP-PARENT'], verify_commands: secretCmds }), kick: true });
    assert.equal(blockedSecret.result.isError ?? false, false, errText(blockedSecret));
    assert.equal(JSON.stringify(blockedSecret.result).includes(argvSecret), false);
    const secretWave = await call('hufu_submit_wave', {
      kick: false,
      tickets: [item('T-SECRET-W', { title: `wave PASSWORD=${titleSecret}`, verify_commands: secretCmds })],
    });
    assert.equal(secretWave.result.isError ?? false, false, errText(secretWave));
    assert.equal(JSON.stringify(secretWave.result).includes(argvSecret), false);
    assert.match(JSON.stringify(secretWave.result.structuredContent.tickets), /\[REDACTED_SECRET\]/);
    const rawStore = new HufuStore(dbPath);
    try {
      const raw = rawStore.getTicket('T-SECRET');
      assert.equal(raw?.verify_commands?.[0]?.includes(argvSecret), true);
      assert.equal(raw?.title.includes(titleSecret), true);
    } finally { rawStore.db.close(); }
    const appended = await call('hufu_append_input', { ticket_id: 'T-SECRET', text: 'follow-up' });
    assert.equal(appended.result.isError ?? false, false, errText(appended));
    assert.equal(JSON.stringify(appended.result).includes(argvSecret), false);
    const stoppedSecret = await call('hufu_stop_ticket', { ticket_id: 'T-SECRET' });
    assert.equal(stoppedSecret.result.isError ?? false, false, errText(stoppedSecret));
    assert.equal(stoppedSecret.result.structuredContent.ticket.state, 'stopped');
    assert.equal(JSON.stringify(stoppedSecret.result).includes(argvSecret), false);
    const closedSecret = await call('hufu_close_ticket', { ticket_id: 'T-SECRET', resolution: 'stopped', reason: 'redaction check' });
    assert.equal(closedSecret.result.isError ?? false, false, errText(closedSecret));
    assert.equal(JSON.stringify(closedSecret.result).includes(argvSecret), false);
    const whySecret = await call('hufu_why', { ticket_id: 'T-SECRET' });
    assert.equal(whySecret.result.content[0].text, `【虎符 · 因果】\n${whySecret.result.structuredContent.summary}`);
    assert.match(whySecret.result.structuredContent.summary, /PASSWORD=\[REDACTED_SECRET\]/);
    assert.equal(JSON.stringify(whySecret.result).includes(titleSecret), false);
    assert.equal(JSON.stringify(whySecret.result).includes(argvSecret), false);
  } finally {
    await client.close();
    await new Promise((r) => setTimeout(r, 150));
    try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch {}
  }
});

test('review_group holds while a coding peer is active and injects read-only sibling hints', async () => {
  const root = tmpDir('hufu-w3rev-');
  const repo = path.join(root, 'repo');
  const revWt = path.join(root, 'wt-rev');
  fs.mkdirSync(repo, { recursive: true });
  git(repo, ['init', '-b', 'main']);
  git(repo, ['config', 'user.email', 'e2e@example.com']);
  git(repo, ['config', 'user.name', 'e2e']);
  fs.writeFileSync(path.join(repo, 'README.md'), 'base\n');
  git(repo, ['add', 'README.md']);
  git(repo, ['commit', '-m', 'init']);
  const baseSha = git(repo, ['rev-parse', 'HEAD']);
  git(repo, ['worktree', 'add', '-b', 'feat/rev', revWt]);
  fs.writeFileSync(path.join(revWt, 'feature.txt'), 'done\n');
  git(revWt, ['add', 'feature.txt']);
  git(revWt, ['commit', '-m', 'feat']);
  const revHead = git(revWt, ['rev-parse', 'HEAD']);
  const promptLog = path.join(root, 'review-prompts.log');
  const startLog = path.join(root, 'review-starts.json');
  fs.writeFileSync(startLog, '[]');
  const runnerScript = path.join(root, 'stub-runner.mjs');
  fs.writeFileSync(runnerScript, `
import fs from 'node:fs';
const op = process.argv[2];
const reqIdx = process.argv.indexOf('--request');
const req = reqIdx >= 0 ? JSON.parse(fs.readFileSync(process.argv[reqIdx + 1], 'utf8')) : {};
if (op === 'start') {
  const arr = JSON.parse(fs.readFileSync(${JSON.stringify(startLog)}, 'utf8'));
  arr.push({ role: req.role, ticket_id: req.ticket_id, head_sha: req.head_sha });
  fs.writeFileSync(${JSON.stringify(startLog)}, JSON.stringify(arr));
  if (req.role === 'review' && req.prompt_path) fs.appendFileSync(${JSON.stringify(promptLog)}, fs.readFileSync(req.prompt_path, 'utf8'));
  const receipt = { schema_version: 1, dispatch_id: req.dispatch_id, remote: 'alive', kind: 'started' };
  fs.writeFileSync(req.receipt_path, JSON.stringify(receipt));
  process.stdout.write(JSON.stringify(receipt));
} else if (op === 'status') {
  process.stdout.write(JSON.stringify({ schema_version: 1, dispatch_id: req.dispatch_id, remote: 'alive', kind: 'started' }));
} else if (op === 'cancel') {
  process.stdout.write(JSON.stringify({ schema_version: 1, dispatch_id: req.dispatch_id, remote: 'dead' }));
} else {
  process.stdout.write('{}');
}
`);
  fs.mkdirSync(path.join(repo, '.hufu'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.hufu', 'config.json'), JSON.stringify({
    schema_version: 1,
    tracker: { kind: 'local', target_branch: 'main' },
    runner: { target_host: 'local', coding_executors: ['codex'], review_executors: ['claude'] },
    workflow: { review_mode: 'single', auto_merge: false },
  }));
  const dbPath = path.join(root, 'hufu.sqlite');
  const userCfgPath = path.join(root, 'user-config.json');
  fs.writeFileSync(userCfgPath, JSON.stringify({
    schema_version: 1,
    runner: { command: process.execPath, args: [runnerScript], admission: { enabled: false }, coding_executors: ['codex'], review_executors: ['claude'] },
    workflow: { review_mode: 'single', auto_merge: false },
    trusted_workspaces: [repo],
  }));
  const seed = new HufuStore(dbPath);
  const now = seed.now();
  const sibSha = 'a'.repeat(40);
  const row = (id: string, state: TicketState, group: string, extra: Partial<Parameters<HufuStore['putTicket']>[0]> = {}) => seed.putTicket({
    id, title: id, state, revision: 1, host: 'local', worktree: path.join(root, `wt-${id}`), branch: `feat/${id.toLowerCase()}`,
    target_branch: 'main', base_sha: baseSha, head_sha: null, reviewed_sha: null, author_family: 'grok',
    mr_iid: null, mr_url: null, start_fails: 0, review_fails: 0, hops: 0, pending_input_json: '[]',
    updated_at: now, review_group: group, ...extra,
  });
  row('T-REV', 'queued', 'pay', { worktree: revWt, branch: 'feat/rev', head_sha: revHead, hops: 1 });
  seed.audit('T-REV', 'impl_done', 'coded');
  row('T-RUN', 'running', 'pay');
  row('T-DEP', 'queued', 'pay', { depends_on_json: JSON.stringify(['T-NOPE']) });
  row('T-QF', 'queued', 'pay');
  seed.audit('T-QF', 'quota_freeze', 'frozen', null, { until: new Date(Date.now() + 3_600_000).toISOString(), role: 'impl' });
  row('T-WAIT', 'waiting_human', 'pay');
  row('T-FAIL', 'failed', 'pay');
  row('T-SIB', 'ready_to_merge', 'pay', { branch: 'feat/sib', head_sha: sibSha, hops: 1 });
  row('T-SOON', 'launching', 'soon');
  row('T-SOON-REV', 'queued', 'soon', { hops: 1, worktree: path.join(root, 'wt-soon-rev') });
  seed.audit('T-SOON-REV', 'impl_done', 'coded');
  row('T-IDLE', 'queued', 'pay');
  const shaOnly = 'b'.repeat(40);
  const shaReceipt = path.join(root, 'sha-receipt.json');
  fs.writeFileSync(shaReceipt, JSON.stringify({ schema_version: 1, head_sha: shaOnly }));
  row('T-SHA', 'ready_to_merge', 'pay', { branch: 'feat/sha', head_sha: null, hops: 1 });
  seed.insertDispatch({
    dispatch_id: 'D-SHA-IMPL', ticket_id: 'T-SHA', revision: 1, role: 'impl', executor: 'codex', family: 'openai',
    host: 'local', state: 'done', remote_handle: null, exit_code: 0, error_code: null, retry_after_at: null,
    receipt_path: shaReceipt, created_at: now, finished_at: now, head_sha: shaOnly,
  });
  seed.db.close();

  const client = new McpClient(path.join(process.cwd(), 'dist', 'mcp-server.mjs'), {
    ...process.env,
    HUFU_CWD: repo,
    HUFU_DB_PATH: dbPath,
    HUFU_USER_CONFIG: userCfgPath,
    HUFU_APP_HTML: path.join(process.cwd(), 'dist', 'app.html'),
    HUFU_SKIP_BOOT_RECONCILE: '1',
  });
  const call = (name: string, args: Record<string, unknown>) => client.request('tools/call', { name, arguments: args });
  try {
    await client.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'w3rev', version: '1.0' } });
    const html = (await client.request('resources/read', { uri: 'ui://hufu/panel' })).result.contents[0].text as string;
    const uiToken = html.match(/__HUFU_UI_TOKEN__="([0-9a-f]+)"/)![1]!;
    const whyOf = async (id: string) => (await call('hufu_why', { ticket_id: id })).result.structuredContent as { events: Array<{ event_type: string }>; summary: string };
    const detailOf = async (id: string) => (await call('hufu_ui_ticket_detail', { _ui_token: uiToken, ticket_id: id })).result.structuredContent as { ticket: { state: string; head_sha: string | null; reviewed_sha: string | null } };
    const poll = () => call('hufu_ui_poll', { _ui_token: uiToken, force: true });

    let held = false;
    let soonHeld = false;
    for (let i = 0; i < 4 && !held; i += 1) {
      await poll();
      const ev = (await whyOf('T-REV')).events.map((e) => e.event_type);
      assert.equal(ev.includes('review_bound'), false, ev.join(','));
      held = ev.includes('review_group_wait');
      soonHeld = (await whyOf('T-SOON-REV')).events.some((e) => e.event_type === 'review_group_wait');
    }
    assert.equal(held, true);
    assert.equal(soonHeld, true);
    assert.equal((await detailOf('T-REV')).ticket.state, 'queued');
    assert.equal(fs.existsSync(promptLog), false);

    const stopped = await call('hufu_stop_ticket', { ticket_id: 'T-RUN' });
    assert.equal(stopped.result.isError ?? false, false, JSON.stringify(stopped.result));
    assert.equal(stopped.result.structuredContent.ticket.state, 'stopped');

    let revState = '';
    let revEvents: string[] = [];
    for (let i = 0; i < 5; i += 1) {
      await poll();
      revState = (await detailOf('T-REV')).ticket.state;
      revEvents = (await whyOf('T-REV')).events.map((e) => e.event_type);
      if (revState === 'reviewing' || revState === 'waiting_human') break;
    }
    assert.equal(revState, 'reviewing', revEvents.join(','));
    assert.equal(revEvents.includes('review_bound'), true, revEvents.join(','));
    const revDetail = await detailOf('T-REV');
    assert.equal(revDetail.ticket.head_sha, revHead);
    assert.equal(revDetail.ticket.reviewed_sha, null);
    assert.equal((await detailOf('T-SOON-REV')).ticket.state, 'queued');
    assert.equal((await whyOf('T-SOON-REV')).events.some((e) => e.event_type === 'review_group_wait'), true);
    for (const [id, state] of [['T-DEP', 'queued'], ['T-QF', 'queued'], ['T-WAIT', 'waiting_human'], ['T-FAIL', 'failed'], ['T-RUN', 'stopped'], ['T-SIB', 'ready_to_merge'], ['T-SOON', 'launching'], ['T-IDLE', 'queued'], ['T-SHA', 'ready_to_merge']] as const) {
      assert.equal((await detailOf(id)).ticket.state, state, id);
    }

    let prompt = '';
    let starts: Array<{ role?: string; ticket_id?: string; head_sha?: string }> = [];
    for (let i = 0; i < 20; i += 1) {
      if (fs.existsSync(promptLog)) prompt = fs.readFileSync(promptLog, 'utf8');
      if (fs.existsSync(startLog)) starts = JSON.parse(fs.readFileSync(startLog, 'utf8'));
      if (prompt.includes('T-SIB') && starts.some((s) => s.ticket_id === 'T-REV')) break;
      await new Promise((r) => setTimeout(r, 200));
    }
    const headerAt = prompt.indexOf(`- head_sha: ${revHead}`);
    const sibAt = prompt.indexOf('同组只读参考');
    assert.ok(headerAt >= 0 && sibAt > headerAt, prompt.slice(0, 500));
    assert.match(prompt, /ticket_id: T-SIB/);
    assert.match(prompt, /branch: feat\/sib/);
    assert.ok(prompt.includes(sibSha));
    assert.match(prompt, /ticket_id: T-SHA/);
    assert.match(prompt, /branch: feat\/sha/);
    assert.ok(prompt.includes(shaOnly));
    for (const id of ['T-FAIL', 'T-QF', 'T-DEP', 'T-RUN', 'T-WAIT', 'T-SOON', 'T-IDLE']) assert.equal(prompt.includes(`ticket_id: ${id}`), false, id);
    const reviewStarts = starts.filter((s) => s.role === 'review');
    assert.equal(reviewStarts.length, 1);
    assert.equal(reviewStarts[0]?.ticket_id, 'T-REV');
    assert.equal(reviewStarts[0]?.head_sha, revHead);
    assert.equal(reviewStarts[0]?.head_sha === sibSha, false);
    assert.equal(reviewStarts[0]?.head_sha === shaOnly, false);
  } finally {
    await client.close();
    await new Promise((r) => setTimeout(r, 150));
    try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch {}
  }
});

test('watch wakes immediately for a ready ticket stored in a non-git workspace database', async () => {
  const dir = tmpDir('hufu-w3nongit-');
  assert.equal(resolveWorkspace(dir).isGit, false, dir);
  const dbPath = resolveDbPath(undefined, dir);
  const store = new HufuStore(dbPath);
  const now = store.now();
  store.putTicket({
    id: 'T-NONGIT', title: 'non-git ready', state: 'ready_to_merge', revision: 1, host: 'local',
    worktree: path.join(dir, 'wt'), branch: 'feat/nongit', target_branch: 'main',
    base_sha: 'a'.repeat(40), head_sha: 'c'.repeat(40), reviewed_sha: 'c'.repeat(40),
    author_family: 'grok', mr_iid: null, mr_url: null, start_fails: 0, review_fails: 0,
    hops: 1, pending_input_json: '[]', updated_at: now,
  });
  store.db.close();
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.HUFU_DB_PATH;
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_NAMESPACE']) delete env[key];
  const child = spawn(process.execPath, [path.join(process.cwd(), 'dist', 'hooks.mjs'), 'watch', '--cwd', dir, '--interval', '1000', '--timeout', '30', '--json'], {
    env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, shell: false,
  });
  let stdout = '';
  let stderr = '';
  child.stdout!.setEncoding('utf8');
  child.stderr!.setEncoding('utf8');
  child.stdout!.on('data', (chunk: string) => { stdout += chunk; });
  child.stderr!.on('data', (chunk: string) => { stderr += chunk; });
  try {
    const code = await new Promise<number | null>((resolve, reject) => {
      const timer = setTimeout(() => { child.kill(); reject(new Error(`watch hung\n${stdout}\n${stderr}`)); }, 15000);
      child.once('error', (err) => { clearTimeout(timer); reject(err); });
      child.once('close', (status) => { clearTimeout(timer); resolve(status); });
    });
    assert.equal(code, 0, stderr || stdout);
    assert.match(stdout, /"event":"existing"/);
    assert.match(stdout, /T-NONGIT/);
    assert.match(stdout, /ready_to_merge/);
  } finally {
    if (child.exitCode === null) child.kill();
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch {}
    try { fs.rmSync(dbPath ? path.dirname(dbPath) : '', { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch {}
  }
});

test('W3-mcp-orchestration R2 regressions: frozen kick_pending peer unblocks group, presentTicket redacts title passwords, and rework sibling SHA updates', async () => {
  const root = tmpDir('hufu-w3r2-');
  const repo = path.join(root, 'repo');
  const sibWt = path.join(root, 'wt-sib');
  const revWt = path.join(root, 'wt-rev');
  const frzWt = path.join(root, 'wt-frz');
  const startLog = path.join(root, 'starts.json');
  const promptLog = path.join(root, 'prompt.txt');
  fs.writeFileSync(startLog, '[]');
  fs.mkdirSync(repo, { recursive: true });
  git(repo, ['init', '-b', 'main']);
  git(repo, ['config', 'user.email', 'w3r2@example.com']);
  git(repo, ['config', 'user.name', 'w3r2']);
  fs.writeFileSync(path.join(repo, 'README.md'), 'init\n');
  git(repo, ['add', 'README.md']);
  git(repo, ['commit', '-m', 'init']);
  const baseSha = git(repo, ['rev-parse', 'HEAD']);

  git(repo, ['worktree', 'add', '-b', 'feat/sib', sibWt]);
  fs.writeFileSync(path.join(sibWt, 's.txt'), 'r1\n');
  git(sibWt, ['add', 's.txt']);
  git(sibWt, ['commit', '-m', 'sib-r1']);
  const sibR1 = git(sibWt, ['rev-parse', 'HEAD']);
  fs.writeFileSync(path.join(sibWt, 's.txt'), 'r2\n');
  git(sibWt, ['add', 's.txt']);
  git(sibWt, ['commit', '-m', 'sib-r2']);
  const sibR2 = git(sibWt, ['rev-parse', 'HEAD']);

  git(repo, ['worktree', 'add', '-b', 'feat/rev', revWt]);
  fs.writeFileSync(path.join(revWt, 'r.txt'), 'rev\n');
  git(revWt, ['add', 'r.txt']);
  git(revWt, ['commit', '-m', 'rev-1']);
  const revSha = git(revWt, ['rev-parse', 'HEAD']);

  git(repo, ['worktree', 'add', '-b', 'feat/frz', frzWt]);

  const runnerScript = path.join(root, 'runner.mjs');
  fs.writeFileSync(runnerScript, `
import fs from 'node:fs';
const op = process.argv[2];
const reqIdx = process.argv.indexOf('--request');
const req = reqIdx >= 0 ? JSON.parse(fs.readFileSync(process.argv[reqIdx + 1], 'utf8')) : {};
if (op === 'start') {
  const arr = JSON.parse(fs.readFileSync(${JSON.stringify(startLog)}, 'utf8'));
  arr.push({ dispatch_id: req.dispatch_id, ticket_id: req.ticket_id, role: req.role, head_sha: req.head_sha });
  fs.writeFileSync(${JSON.stringify(startLog)}, JSON.stringify(arr));
  if (req.role === 'review' && req.prompt_path && fs.existsSync(req.prompt_path)) {
    fs.writeFileSync(${JSON.stringify(promptLog)}, fs.readFileSync(req.prompt_path, 'utf8'));
  }
  fs.writeFileSync(req.receipt_path, JSON.stringify({ schema_version: 1, dispatch_id: req.dispatch_id, remote: 'alive', kind: 'started' }));
  process.stdout.write(JSON.stringify({ schema_version: 1, dispatch_id: req.dispatch_id, remote: 'alive', kind: 'started' }));
} else if (op === 'status') {
  process.stdout.write(JSON.stringify({ schema_version: 1, dispatch_id: req.dispatch_id, remote: 'alive', kind: 'started' }));
} else {
  process.stdout.write(JSON.stringify({ schema_version: 1, dispatch_id: req.dispatch_id, remote: 'dead' }));
}
`);

  fs.mkdirSync(path.join(repo, '.hufu'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.hufu', 'config.json'), JSON.stringify({
    schema_version: 1,
    tracker: { kind: 'local', target_branch: 'main' },
    runner: { target_host: 'local', coding_executors: ['codex'], review_executors: ['claude'] },
    workflow: { review_mode: 'single', auto_merge: false },
  }));
  const dbPath = path.join(root, 'hufu.sqlite');
  const userCfgPath = path.join(root, 'user-config.json');
  fs.writeFileSync(userCfgPath, JSON.stringify({
    schema_version: 1,
    runner: { command: process.execPath, args: [runnerScript], admission: { enabled: false } },
    workflow: { review_mode: 'single', auto_merge: false },
  }));

  const seed = new HufuStore(dbPath);
  const now = seed.now();
  // Freeze codex explicitly in store meta so pinned kick returns codex:frozen with kick_pending set.
  seed.setMetaJson('executor_freeze:codex', { until: new Date(Date.now() + 600_000).toISOString(), since: now, reason: 'QUOTA_FREEZE' });
  // Seed reworked sibling: stale ticket.head_sha = sibR1, newer done impl dispatch = sibR2.
  seed.putTicket({
    id: 'T-SIB-REWORK', title: 'sib', state: 'queued', revision: 1, host: 'local',
    worktree: sibWt, branch: 'feat/sib', target_branch: 'main', base_sha: baseSha,
    head_sha: sibR1, reviewed_sha: null, author_family: 'grok', mr_iid: null, mr_url: null,
    start_fails: 0, review_fails: 1, hops: 2, pending_input_json: '[]', review_group: 'grp-r2', updated_at: now,
  });
  seed.insertDispatch({
    dispatch_id: 'D-SIB-IMPL-2', ticket_id: 'T-SIB-REWORK', revision: 1, role: 'impl', executor: 'codex',
    family: 'openai', host: 'local', state: 'done', remote_handle: null, exit_code: 0, error_code: null,
    retry_after_at: null, receipt_path: path.join(root, 'sib-r2.json'), created_at: now, finished_at: now, head_sha: sibR2,
  });
  seed.putTicket({
    id: 'T-REV-R2', title: 'rev', state: 'queued', revision: 1, host: 'local',
    worktree: revWt, branch: 'feat/rev', target_branch: 'main', base_sha: baseSha,
    head_sha: null, reviewed_sha: null, author_family: 'grok', mr_iid: null, mr_url: null,
    start_fails: 0, review_fails: 0, hops: 1, pending_input_json: '[]', review_group: 'grp-r2', updated_at: now,
  });
  seed.audit('T-REV-R2', 'impl_done', '1', null, { head_sha: revSha });
  seed.db.close();

  const client = new McpClient(path.join(process.cwd(), 'dist', 'mcp-server.mjs'), {
    ...process.env,
    HUFU_CWD: repo,
    HUFU_DB_PATH: dbPath,
    HUFU_USER_CONFIG: userCfgPath,
    HUFU_APP_HTML: path.join(process.cwd(), 'dist', 'app.html'),
    HUFU_SKIP_BOOT_RECONCILE: '1',
  });
  try {
    await client.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'w3r2', version: '1.0' } });
    const html = (await client.request('resources/read', { uri: 'ui://hufu/panel' })).result.contents[0].text as string;
    const uiToken = html.match(/__HUFU_UI_TOKEN__="([0-9a-f]+)"/)![1]!;

    // 1 + 2. Submit pinned frozen peer with PASSWORD=... in title; response must redact password and NOT block group!
    const secretVal = 'SuperTitleSecret88';
    const sub = await client.request('tools/call', {
      name: 'hufu_submit_ticket',
      arguments: {
        id: 'T-FRZ-PEER', title: `Deploy PASSWORD=${secretVal}`, worktree: frzWt, branch: 'feat/frz',
        target_branch: 'main', base_sha: baseSha, review_group: 'grp-r2', kick: true, executor: 'codex',
      },
    });
    assert.equal(sub.result.isError ?? false, false, JSON.stringify(sub.result));
    assert.match(sub.result.structuredContent.kicked.reason ?? '', /frozen/);
    assert.equal(JSON.stringify(sub.result).includes(secretVal), false);
    assert.match(sub.result.structuredContent.ticket.title, /REDACTED_SECRET/);

    const stopRes = await client.request('tools/call', { name: 'hufu_stop_ticket', arguments: { ticket_id: 'T-FRZ-PEER' } });
    assert.equal(JSON.stringify(stopRes.result).includes(secretVal), false);
    assert.match(stopRes.result.structuredContent.ticket.title, /REDACTED_SECRET/);

    // Note: restore T-FRZ-PEER to queued with kick_pending by submitting another pinned frozen peer to verify guard directly:
    const frz2Wt = path.join(root, 'wt-frz2');
    git(repo, ['worktree', 'add', '-b', 'feat/frz2', frz2Wt]);
    const sub2 = await client.request('tools/call', {
      name: 'hufu_submit_ticket',
      arguments: {
        id: 'T-FRZ-LIVE', title: `Another PASSWORD=${secretVal}`, worktree: frz2Wt, branch: 'feat/frz2',
        target_branch: 'main', base_sha: baseSha, review_group: 'grp-r2', kick: true, executor: 'codex',
      },
    });
    assert.equal(JSON.stringify(sub2.result).includes(secretVal), false);

    // 3. Poll: T-REV-R2 must NOT get stuck on frozen T-FRZ-LIVE, and sibling hint must carry sibR2 (not stale sibR1)!
    for (let i = 0; i < 4; i += 1) {
      await client.request('tools/call', { name: 'hufu_ui_poll', arguments: { _ui_token: uiToken, force: true } });
      if (fs.existsSync(promptLog)) break;
    }
    const revDet = (await client.request('tools/call', { name: 'hufu_ui_ticket_detail', arguments: { _ui_token: uiToken, ticket_id: 'T-REV-R2' } })).result.structuredContent;
    assert.equal(revDet.ticket.state, 'reviewing');
    assert.equal(fs.existsSync(promptLog), true);
    const prompt = fs.readFileSync(promptLog, 'utf8');
    assert.equal(prompt.includes(sibR2), true, prompt);
    assert.equal(prompt.includes(sibR1), false, prompt);
  } finally {
    await client.close();
    await new Promise((r) => setTimeout(r, 150));
    try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch {}
  }
});

test('depends_on unlock auto-syncs untouched downstream worktree and base_sha when main advances', async () => {
  const root = tmpDir('hufu-dep-sync-');
  const repo = path.join(root, 'repo');
  const dbDir = path.join(root, 'db');
  const mockBin = path.join(root, 'mock-coder.mjs');
  const userCfgPath = path.join(root, 'user.json');
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(dbDir, { recursive: true });
  git(repo, ['init', '-b', 'main']);
  git(repo, ['config', 'user.email', 'runner@example.com']);
  git(repo, ['config', 'user.name', 'runner']);
  fs.writeFileSync(path.join(repo, 'init.txt'), 'v1\n');
  git(repo, ['add', 'init.txt']);
  git(repo, ['commit', '-m', 'init']);
  const base1 = git(repo, ['rev-parse', 'HEAD']);
  fs.writeFileSync(mockBin, 'process.exit(0);\n');
  fs.mkdirSync(path.join(repo, '.hufu'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.hufu', 'config.json'), JSON.stringify({
    schema_version: 1,
    tracker: { kind: 'local', cli: 'glab', project: '', target_branch: 'main' },
    workflow: { review_mode: 'none', review_executors: [], auto_merge: false },
    runner: {
      command: 'builtin',
      args: [],
      target_host: 'local',
      coding_executors: ['claude'],
      review_executors: [],
    },
  }));
  fs.writeFileSync(userCfgPath, JSON.stringify({
    schema_version: 1,
    runner: {
      admission: { enabled: false },
      executors: {
        claude: { command: process.execPath, args: [mockBin], family: 'claude', prompt_mode: 'stdin' },
      },
    },
  }));

  const dbPath = path.join(dbDir, 'hufu.sqlite');
  const client = new McpClient(path.join(process.cwd(), 'dist', 'mcp-server.mjs'), {
    ...process.env,
    HUFU_CWD: repo,
    HUFU_DB_PATH: dbPath,
    HUFU_USER_CONFIG: userCfgPath,
    HUFU_APP_HTML: path.join(process.cwd(), 'dist', 'app.html'),
    HUFU_SKIP_BOOT_RECONCILE: '1',
  });
  try {
    await client.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'dep-sync', version: '1.0' } });
    const html = (await client.request('resources/read', { uri: 'ui://hufu/panel' })).result.contents[0].text as string;
    const uiToken = html.match(/__HUFU_UI_TOKEN__="([0-9a-f]+)"/)![1]!;

    const wave = await client.request('tools/call', {
      name: 'hufu_submit_wave',
      arguments: {
        wave: 1,
        kick: true,
        tickets: [
          { id: 'T-DEP-UP', title: 'up' },
          { id: 'T-DEP-DOWN', title: 'down', depends_on: ['T-DEP-UP'] },
        ],
      },
    });
    assert.equal(wave.result.isError ?? false, false, JSON.stringify(wave.result));
    const downWt = (wave.result.structuredContent.tickets as Array<{ id: string; worktree: string }>).find((x) => x.id === 'T-DEP-DOWN')!.worktree;
    assert.equal(git(downWt, ['rev-parse', 'HEAD']), base1);

    // Wait for T-DEP-UP mock-coder to finish before closing, then advance main and mark T-DEP-UP merged
    for (let i = 0; i < 40; i += 1) {
      await client.request('tools/call', { name: 'hufu_ui_poll', arguments: { _ui_token: uiToken, force: true } });
      const upDet = (await client.request('tools/call', { name: 'hufu_ui_ticket_detail', arguments: { _ui_token: uiToken, ticket_id: 'T-DEP-UP' } })).result.structuredContent;
      if (upDet.ticket.state !== 'launching' && upDet.ticket.state !== 'running') break;
      await new Promise((r) => setTimeout(r, 80));
    }
    fs.writeFileSync(path.join(repo, 'up.txt'), 'from-up\n');
    git(repo, ['add', 'up.txt']);
    git(repo, ['commit', '-m', 'up merged']);
    const base2 = git(repo, ['rev-parse', 'HEAD']);
    const closedUp = await client.request('tools/call', { name: 'hufu_close_ticket', arguments: { ticket_id: 'T-DEP-UP', resolution: 'indirect_merged', reason: 'merged up' } });
    assert.equal(closedUp.result.isError ?? false, false, JSON.stringify(closedUp.result));

    let unlocked = false;
    for (let i = 0; i < 40; i += 1) {
      await client.request('tools/call', { name: 'hufu_ui_poll', arguments: { _ui_token: uiToken, force: true } });
      const why = await client.request('tools/call', { name: 'hufu_why', arguments: { ticket_id: 'T-DEP-DOWN' } });
      const events = why.result.structuredContent.events as Array<{ event_type: string }>;
      if (events.some((e) => e.event_type === 'base_synced') && events.some((e) => e.event_type === 'claim_worktree')) {
        unlocked = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 80));
    }
    assert.equal(unlocked, true);
    assert.equal(git(downWt, ['rev-parse', 'HEAD']), base2);
    const det = (await client.request('tools/call', { name: 'hufu_ui_ticket_detail', arguments: { _ui_token: uiToken, ticket_id: 'T-DEP-DOWN' } })).result.structuredContent;
    assert.equal(det.ticket.base_sha, base2);
  } finally {
    await client.close();
    await new Promise((r) => setTimeout(r, 150));
    try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch {}
  }
});

test('hufu_answer_card lands retry_impl with note / append_text atomically and submit tools expose timeout_seconds and slot', async () => {
  const root = tmpDir('hufu-note-');
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  git(repo, ['init', '-b', 'main']);
  git(repo, ['config', 'user.email', 'note@example.com']);
  git(repo, ['config', 'user.name', 'note']);
  fs.writeFileSync(path.join(repo, 'README.md'), 'note\n');
  git(repo, ['add', 'README.md']);
  git(repo, ['commit', '-m', 'init']);
  const head = git(repo, ['rev-parse', 'HEAD']);
  const dbPath = path.join(root, 'data', 'hufu.sqlite');
  const seed = new HufuStore(dbPath);
  // 依赖未合入：后台 syncInflight 不会在裁决后抢跑派发，断言看到的 revision 只来自这一次 answer_card。
  seed.putTicket({
    id: 'T-NOTE', title: 'note ticket', state: 'waiting_human', revision: 2, host: 'local', worktree: path.join(root, 'wt-note'),
    branch: 'feat/note', target_branch: 'main', base_sha: head, head_sha: head, reviewed_sha: null, author_family: 'coder',
    mr_iid: null, mr_url: null, start_fails: 0, review_fails: 1, hops: 1, pending_input_json: JSON.stringify(['keep this input']),
    depends_on_json: JSON.stringify(['T-DEP']), updated_at: seed.now(),
  });
  seed.audit('T-NOTE', 'review_verdict', 'openai-rev:fail', null, { full_summary: '补齐边界校验'.repeat(110) });
  seed.putCard({ id: 'card:T-NOTE:review_cap:2', ticket_id: 'T-NOTE', expected_revision: 2, kind: 'ask', title: '审查超限', body: 'cap', options_json: '["approve_override","retry_impl","retry_review","stop"]', decision: null, decided_at: null });
  // 审查超限卡选 retry_review：批注必须随入队一起落库，而不是只回一个 annotated: true。
  seed.putTicket({
    id: 'T-NOTE-RV', title: 'retry review ticket', state: 'waiting_human', revision: 3, host: 'local', worktree: path.join(root, 'wt-note-rv'),
    branch: 'feat/note-rv', target_branch: 'main', base_sha: head, head_sha: head, reviewed_sha: null, author_family: 'coder',
    mr_iid: null, mr_url: null, start_fails: 0, review_fails: 2, hops: 2, pending_input_json: JSON.stringify(['keep this input']),
    depends_on_json: '[]', updated_at: seed.now(),
  });
  seed.putCard({ id: 'card:T-NOTE-RV:review_cap:3', ticket_id: 'T-NOTE-RV', expected_revision: 3, kind: 'ask', title: '审查超限', body: 'cap', options_json: '["approve_override","retry_impl","retry_review","stop"]', decision: null, decided_at: null });
  seed.db.close();

  const serverScript = path.join(process.cwd(), 'dist', 'mcp-server.mjs');
  const client = new McpClient(serverScript, {
    ...process.env,
    HUFU_CWD: repo,
    HUFU_DB_PATH: dbPath,
    HUFU_USER_CONFIG: path.join(root, 'user-config.json'),
    HUFU_APP_HTML: path.join(process.cwd(), 'dist', 'app.html'),
  });
  fs.writeFileSync(path.join(root, 'user-config.json'), JSON.stringify({ version: 1, runner: { admission: { enabled: false } } }));
  try {
    await client.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'note', version: '1.0' } });
    const tools = (await client.request('tools/list')).result.tools as Array<{ name: string; inputSchema: { properties: Record<string, unknown> } }>;
    const schema = (name: string) => tools.find((x) => x.name === name)!.inputSchema.properties;
    assert.deepEqual(Object.keys(schema('hufu_answer_card')).sort(), ['append_text', 'card_id', 'cwd', 'decision', 'note']);
    assert.deepEqual(['slot', 'timeout_seconds'].filter((key) => !(key in schema('hufu_submit_ticket'))), []);
    assert.ok('slot' in schema('hufu_submit_wave'));
    assert.ok('timeout_seconds' in (schema('hufu_submit_wave').tickets as { items: { properties: Record<string, unknown> } }).items.properties);
    const bad = await client.request('tools/call', { name: 'hufu_answer_card', arguments: { card_id: 'card:T-NOTE:review_cap:2', decision: 'retry_impl', note: 5 } });
    assert.equal(bad.result.isError, true);
    assert.match(bad.result.content[0].text, /invalid_note/);
    const res = await client.request('tools/call', { name: 'hufu_answer_card', arguments: { card_id: 'card:T-NOTE:review_cap:2', decision: 'retry_impl', note: '先补边界用例', append_text: '顺便加一条日志' } });
    assert.equal(res.result.isError ?? false, false, JSON.stringify(res.result));
    assert.deepEqual(res.result.structuredContent, { decided: true, annotated: true });
    const replay = await client.request('tools/call', { name: 'hufu_answer_card', arguments: { card_id: 'card:T-NOTE:review_cap:2', decision: 'retry_impl', note: '先补边界用例' } });
    assert.equal(replay.result.isError, true, 'a replayed decision must be rejected instead of appending a second note');
    const rv = await client.request('tools/call', { name: 'hufu_answer_card', arguments: { card_id: 'card:T-NOTE-RV:review_cap:3', decision: 'retry_review', note: '只看并发用例' } });
    assert.equal(rv.result.isError ?? false, false, JSON.stringify(rv.result));
    assert.deepEqual(rv.result.structuredContent, { decided: true, annotated: true });
    const poll = await client.request('tools/call', { name: 'hufu_ui_poll', arguments: { _ui_token: '', force: true } });
    assert.equal(poll.result.isError, true, 'app-only tools still require the ui token');
    const read = new HufuStore(dbPath);
    try {
      const row = read.getTicket('T-NOTE')!;
      assert.equal(row.state, 'queued');
      assert.equal(row.revision, 3, 'exactly one revision bump');
      const pending = JSON.parse(row.pending_input_json!) as string[];
      assert.deepEqual(pending.filter((line) => !line.startsWith('review_fail:')), ['keep this input', 'advisor_note: 先补边界用例', '顺便加一条日志']);
      assert.equal(pending.filter((line) => line.startsWith('review_fail:')).length, 1);
      assert.equal(pending.find((line) => line.startsWith('review_fail:'))!.includes('补齐边界校验'.repeat(110)), true, 'the whole 770-char review reaches the next coding round');
      assert.deepEqual((JSON.parse(read.getTicket('T-NOTE-RV')!.pending_input_json!) as string[]).slice(1), ['advisor_note: 只看并发用例']);
      assert.equal(read.getTicket('T-NOTE-RV')!.state, 'queued');
    } finally { read.db.close(); }
  } finally { await client.close(); }
});

test('panel update capsule, multi-campaign sandbox and campaign plan doc stay read-only with zero external anchors', () => {
  const root = process.cwd();
  const read = (name: string) => fs.readFileSync(path.join(root, 'src', 'ui', name), 'utf8');
  const panel = read('panel.ts'), actions = read('panel-actions.ts'), views = read('views.ts');
  const panorama = read('panorama.ts'), wizard = read('wizard.ts'), tabs = read('views-tabs.ts'), board = read('views-board.ts');
  const uiSrc = [panel, actions, views, panorama, wizard, tabs, board].join('\n');
  assert.equal(/<a\s[^>]*href=/i.test(uiSrc), false, 'Release 跳转严禁锚点直链（app.html 禁外链 href）');
  assert.equal(/(?:src|href)=["']https?:/i.test(uiSrc), false);
  assert.match(views, /export const RELEASE_TAG_BASE = 'https:\/\/github\.com\/Blicae\/hufu-AGY\/releases\/tag\/'/);
  assert.match(views, /export const isReleaseUrl = /);
  assert.match(views, /export const releaseUrlOf = /);
  assert.match(actions, /const url = releaseUrlOf\(latest\)/, '胶囊只用本地模板拼 Release 链接，绝不采信远端 release_url');
  assert.match(actions, /data-act="link" data-url="\$\{esc\(url\)\}">Release ↗<\/button>/);
  assert.match(actions, /if \(btn\.closest\('\.upd-pill'\) && !isReleaseUrl\(url\)\) return;/);
  assert.match(panel, /updateCapsuleHTML\(last, updateOpen, connState === 'ok' && !last\.mcp_drift\?\.stale && !verMismatch\)/, '断线 > 漂移 > 版本不一致 > 远端更新');
  assert.match(panel, /class="doc-pre">\$\{esc\(docPreview\.text\)\}/);
  assert.match(actions, /hufu_ui_doc_preview', \{ doc: 'plan', \.\.\.\(target \? \{ campaign_id: target \}/);
  assert.match(panorama, /stage\.querySelectorAll<HTMLElement>\('\.camp-zone-box'\)/, '必须遍历全部战役外框');
  assert.equal(/querySelector<HTMLElement>\('\.camp-zone-box'\)/.test(panorama), false, '绝不再用单数 querySelector');
  assert.match(panorama, /const key = waveKeyOf\(b\.cid, wave\)/, '波次机箱键必须带战役前缀');
  assert.match(panorama, /tile\.offsetParent === ch \? tile\.offsetTop/, '坐标公式防偏移');
  assert.equal(uiSrc.includes('sendMessage'), false);
  for (const banned of ['hufu_ui_approve_merge', 'hufu_ui_gc_worktree', 'hufu_ui_decide_card', 'hufu_ui_set_config']) assert.equal(uiSrc.includes(banned), false, banned);
  for (const file of ['panel.ts', 'panel-actions.ts', 'views.ts', 'views-tabs.ts', 'panorama.ts', 'wizard.ts', 'views-board.ts']) {
    const lines = read(file).split(/\r?\n/).length;
    assert.ok(lines <= 650, `${file} lines ${lines}`);
  }
});
