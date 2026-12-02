import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { readSessionHealth, runHook } from '../src/hooks.ts';
import { HufuStore, resolveDbPath } from '../src/store.ts';
import * as workspace from '../src/workspace.ts';

test('workspace: parses HTTPS and SSH origins for GitHub and GitLab', () => {
  const cases = [
    ['https://github.com/Blicae/hufu-AGY.git', { kind: 'github', host: 'github.com', project: 'Blicae/hufu-AGY' }],
    ['https://gitlab.example.com/group/sub/repo.git/', { kind: 'gitlab', host: 'gitlab.example.com', project: 'group/sub/repo' }],
    ['git@github.com:owner/repo.git', { kind: 'github', host: 'github.com', project: 'owner/repo' }],
    ['ssh://git@gitlab.example.org/a/b.git', { kind: 'gitlab', host: 'gitlab.example.org', project: 'a/b' }],
    ['https://example.com/owner/repo.git', { kind: 'local', host: 'example.com', project: '' }],
    ['/gitlab/local/repo.git', { kind: 'local', host: '', project: '' }],
  ] as const;
  for (const [url, expected] of cases) assert.deepEqual(workspace.parseOriginTracker(url), expected, url);
});

function useRecentFile(t: TestContext, file: string): void {
  const previous = process.env.HUFU_RECENT_WORKSPACES;
  process.env.HUFU_RECENT_WORKSPACES = file;
  t.after(() => {
    if (previous === undefined) delete process.env.HUFU_RECENT_WORKSPACES;
    else process.env.HUFU_RECENT_WORKSPACES = previous;
  });
}

function git(cwd: string, args: string[]): string {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', shell: false, windowsHide: true });
  assert.equal(r.status, 0, `${args.join(' ')}\n${r.stderr}`);
  return r.stdout.trim();
}

function initRepo(dir: string, name: string): void {
  fs.mkdirSync(path.join(dir, '.hufu'), { recursive: true });
  git(dir, ['init', '-b', 'main']);
  git(dir, ['config', 'user.email', 'iso@example.com']);
  git(dir, ['config', 'user.name', 'iso']);
  fs.writeFileSync(path.join(dir, 'README.md'), `${name}\n`);
  git(dir, ['add', 'README.md']);
  git(dir, ['commit', '-m', `init ${name}`]);
  fs.writeFileSync(path.join(dir, '.hufu', 'config.json'), JSON.stringify({
    schema_version: 1,
    tracker: { kind: 'local', target_branch: 'main' },
    workflow: { review_mode: 'single' },
  }));
}

class SrcMcpClient {
  private seq = 0;
  private buf = Buffer.alloc(0);
  private waiters = new Map<number, (msg: any) => void>();
  private proc: ReturnType<typeof spawn>;

  constructor(env: NodeJS.ProcessEnv, opts: { cwd: string; onRequest?: (msg: any) => unknown }) {
    const entry = path.join(process.cwd(), 'src', 'mcp-server.ts');
    this.proc = spawn(process.execPath, [entry], { cwd: opts.cwd, env, stdio: ['pipe', 'pipe', 'pipe'], shell: false, windowsHide: true });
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

  request(method: string, params: unknown = {}): Promise<any> {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`RPC timeout: ${method}`)), 6000);
      this.waiters.set(id, (msg) => { clearTimeout(timer); resolve(msg); });
      this.proc.stdin!.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  }

  async close(): Promise<void> {
    await new Promise<void>((resolve) => {
      let done = false;
      const fin = () => { if (!done) { done = true; resolve(); } };
      this.proc.once('close', fin);
      try { this.proc.stdin!.end(); } catch {}
      setTimeout(() => { if (!done) { try { this.proc.kill(); } catch {} fin(); } }, 1500);
    });
  }
}

test('hooks: brand-new conversation without STATE.md immediately binds active_conv=0 compactions and resists late Stop from old window', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hufu-iso-hook-'));
  useRecentFile(t, path.join(root, 'recent.json'));
  try {
    initRepo(root, 'hook-iso');
    const oldTx = path.join(root, '.old-tx.jsonl');
    fs.writeFileSync(oldTx, `${JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT' })}\n`);
    runHook('SessionStart', root, oldTx, '721049d8-old-window');
    const lines: string[] = [];
    for (let i = 0; i < 13; i++) lines.push(JSON.stringify({ type: 'CHECKPOINT', source: 'SYSTEM' }));
    lines.push(JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT' }));
    fs.appendFileSync(oldTx, `${lines.join('\n')}\n`);

    runHook('PreInvocation', root, oldTx, '721049d8-old-window', { lastUserInput: 'keep going' });
    const hOld = readSessionHealth(root);
    assert.equal(hOld.active_conv, '721049d8-old-window');
    assert.equal(hOld.compactions, 13);

    // Switch to brand-new conversation (no transcript written yet, no STATE.md in repo)
    const missingTx = path.join(root, '.new-empty-tx.jsonl');
    runHook('SessionStart', root, missingTx, 'dfccf1a2-new-window');
    const hNew = readSessionHealth(root);
    assert.equal(hNew.active_conv, 'dfccf1a2-new-window');
    assert.equal(hNew.compactions, 0);

    // Late Stop event from old conversation must NOT overwrite active_conv or top-level compactions
    fs.appendFileSync(oldTx, `${JSON.stringify({ type: 'PLANNER_RESPONSE', input_tokens: 42000, cache_read_tokens: 1000 })}\n`);
    runHook('Stop', root, oldTx, '721049d8-old-window');
    const hAfterLateStop = readSessionHealth(root);
    assert.equal(hAfterLateStop.active_conv, 'dfccf1a2-new-window');
    assert.equal(hAfterLateStop.compactions, 0);
    assert.equal(hAfterLateStop.sessions?.['721049d8-old-window']?.compactions, 13);
    assert.equal(hAfterLateStop.recent_convs?.some((x) => x.conv === 'dfccf1a2-new-window'), true);

    // Cold-dir Stop with a named conv before any SessionStart must NOT self-promote as active_conv
    const coldRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hufu-iso-cold-'));
    try {
      initRepo(coldRoot, 'cold-stop');
      runHook('Stop', coldRoot, oldTx, '721049d8-old-window');
      assert.equal(readSessionHealth(coldRoot).active_conv ?? null, null);
    } finally {
      try { fs.rmSync(coldRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {}
    }
  } finally {
    try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {}
  }
});

test('mcp: plugin-dir launch never hijacks to workspace_bindings[0], promotes explicit cwd when hostRoots is empty, and blocks ambiguous cross-repo writes', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hufu-iso-mcp-'));
  useRecentFile(t, path.join(root, 'hook-recent.json'));
  const pluginDir = path.join(root, 'plugin');
  const repoOther = path.join(root, 'other-bound-proj');
  const repoCur = path.join(root, 'current-clean-proj');
  const userCfgPath = path.join(root, 'user-config.json');
  fs.mkdirSync(pluginDir, { recursive: true });
  fs.writeFileSync(path.join(pluginDir, 'plugin.json'), '{"name":"hufu-agy"}');
  initRepo(repoOther, 'other');
  initRepo(repoCur, 'current');

  // Seed repoOther with an active-looking ticket and 13 compactions, and put repoOther in workspace_bindings[0]
  const otherStore = new HufuStore(resolveDbPath(undefined, repoOther));
  const headOther = git(repoOther, ['rev-parse', 'HEAD']);
  otherStore.putTicket({
    id: 'T-SAME', title: 'other leftover task', state: 'running', revision: 1, host: 'local',
    worktree: repoOther, branch: 'feat/other', target_branch: 'main', base_sha: headOther,
    head_sha: null, reviewed_sha: null, author_family: 'grok', mr_iid: null, mr_url: null,
    start_fails: 0, review_fails: 0, hops: 0, pending_input_json: '[]', updated_at: new Date().toISOString(),
  });
  otherStore.db.close();

  const oldTx = path.join(root, 'other.jsonl');
  fs.writeFileSync(oldTx, `${JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT' })}\n`);
  runHook('SessionStart', repoOther, oldTx, '721049d8-other-conv');
  fs.appendFileSync(oldTx, `${Array.from({ length: 13 }, () => JSON.stringify({ type: 'CHECKPOINT', source: 'SYSTEM' })).join('\n')}\n`);
  runHook('PreInvocation', repoOther, oldTx, '721049d8-other-conv', { lastUserInput: 'hello' });
  runHook('SessionStart', repoCur, path.join(root, 'cur-missing.jsonl'), 'dfccf1a2-cur-conv');

  fs.writeFileSync(userCfgPath, JSON.stringify({
    schema_version: 1,
    trusted_workspaces: [repoOther, repoCur],
    workspace_bindings: [{ match_path: repoOther, profile: 'other-prof' }],
    profiles: { 'other-prof': { runner: { command: 'builtin', target_host: 'local', coding_executors: ['codex'], review_executors: ['claude'] } } },
    runner: { command: 'builtin', target_host: 'local', coding_executors: ['codex'], review_executors: ['claude'] },
  }));

  const localHtml = path.join(process.cwd(), 'dist', 'app.html');
  const commonRaw = git(process.cwd(), ['rev-parse', '--git-common-dir']);
  const mainRepoHtml = path.join(path.dirname(path.resolve(process.cwd(), commonRaw)), 'dist', 'app.html');
  const appHtml = fs.existsSync(localHtml) ? localHtml : mainRepoHtml;
  const env: NodeJS.ProcessEnv = { ...process.env, HUFU_USER_CONFIG: userCfgPath, HUFU_RECENT_WORKSPACES: path.join(root, 'mcp-recent.json'), HUFU_APP_HTML: appHtml, HUFU_SKIP_BOOT_RECONCILE: '1' };
  delete env.HUFU_CWD;
  delete env.HUFU_DB_PATH;
  delete env.HUFU_CONFIG;

  const client = new SrcMcpClient(env, {
    cwd: pluginDir,
    onRequest: (msg) => (msg.method === 'roots/list' ? { roots: [] } : {}),
  });
  try {
    await client.request('initialize', { protocolVersion: '2025-06-18', capabilities: { roots: { listChanged: true } }, clientInfo: { name: 'iso-test', version: '1.0' } });
    client.notify('notifications/initialized');
    const html = (await client.request('resources/read', { uri: 'ui://hufu/panel' })).result.contents[0].text as string;
    const uiToken = html.match(/__HUFU_UI_TOKEN__="([0-9a-f]+)"/)![1]!;

    // 1. Unbound poll must NOT hijack to workspace_bindings[0] (repoOther)
    const poll0 = (await client.request('tools/call', { name: 'hufu_ui_poll', arguments: { _ui_token: uiToken } })).result.structuredContent;
    assert.equal(poll0.unbound, true);
    assert.notEqual(poll0.repo, 'other-bound-proj');
    assert.equal(poll0.tracks.length, 0);
    assert.equal(fs.existsSync(path.join(pluginDir, '.hufu')), false);

    // 1b. Read-only panel browsing repoOther by workspace_id must NOT promote repoOther to default write workspace
    const wsOther = (poll0.workspaces as Array<{ id: string; name: string }>).find((w) => w.name === 'other-bound-proj');
    assert.ok(wsOther);
    const browseOther = (await client.request('tools/call', { name: 'hufu_ui_poll', arguments: { _ui_token: uiToken, workspace: wsOther.id } })).result.structuredContent;
    assert.equal(browseOther.repo, 'other-bound-proj');
    const stillUnboundWrite = await client.request('tools/call', { name: 'hufu_set_campaign', arguments: { plan: { goal: 'should not leak' } } });
    assert.equal(stillUnboundWrite.result.isError, true);
    assert.match(stillUnboundWrite.result.content[0].text as string, /unbound_workspace/);

    // 2. Even if repoOther is queried first with cwd, calling a tool on repoCur with cwd promotes repoCur as default when hostRoots is empty
    await client.request('tools/call', { name: 'hufu_board_summary', arguments: { cwd: repoOther } });
    const curSum = await client.request('tools/call', { name: 'hufu_board_summary', arguments: { cwd: repoCur } });
    assert.match(curSum.result.content[0].text as string, /^【虎符 · 态势】/);
    const pollCur = (await client.request('tools/call', { name: 'hufu_ui_poll', arguments: { _ui_token: uiToken } })).result.structuredContent;
    assert.equal(pollCur.repo, 'current-clean-proj');
    assert.equal(pollCur.tracks.length, 0);
    assert.equal(pollCur.guard.compactions, 0);
    assert.equal(pollCur.guard.active_conv, 'dfccf1a2-cur-conv');

    // 2b. Opening both main worktree and linked worktree of repoCur shares one SQLite DB and must NOT falsely trigger ambiguous_workspace
    const linkedWt = path.join(root, 'cur-wt-1');
    git(repoCur, ['worktree', 'add', '-b', 'feat/wt1', linkedWt]);
    const subOnlyCur = await client.request('tools/call', { name: 'hufu_submit_ticket', arguments: { cwd: repoCur, id: 'T-CUR-ONLY', title: 'cur unique task', kick: false } });
    assert.equal(subOnlyCur.result.isError ?? false, false);
    await client.request('tools/call', { name: 'hufu_board_summary', arguments: { cwd: linkedWt } });
    const stopSameRepo = await client.request('tools/call', { name: 'hufu_stop_ticket', arguments: { ticket_id: 'T-CUR-ONLY' } });
    assert.equal(stopSameRepo.result.isError ?? false, false);

    // 3. Same ticket ID in both repos: omitting cwd on hufu_stop_ticket must refuse ambiguous cross-repo write, while workspace-scoped detail succeeds
    const subCur = await client.request('tools/call', { name: 'hufu_submit_ticket', arguments: { cwd: repoCur, id: 'T-SAME', title: 'cur task', kick: false } });
    assert.equal(subCur.result.isError ?? false, false);
    const detScoped = await client.request('tools/call', { name: 'hufu_ui_ticket_detail', arguments: { _ui_token: uiToken, workspace: pollCur.workspace_id, ticket_id: 'T-SAME' } });
    assert.equal(detScoped.result.isError ?? false, false);
    assert.equal(detScoped.result.structuredContent.ticket.title, 'cur task');
    const ambStop = await client.request('tools/call', { name: 'hufu_stop_ticket', arguments: { ticket_id: 'T-SAME' } });
    assert.equal(ambStop.result.isError, true);
    assert.match(ambStop.result.content[0].text as string, /ambiguous_workspace/);
  } finally {
    await client.close();
    await new Promise((r) => setTimeout(r, 120));
    try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 80 }); } catch {}
  }
});

test('mcp: recent hooks let an unbound panel preview one repo while two active repos require a choice', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hufu-iso-recent-'));
  const pluginDir = path.join(root, 'plugin');
  const repoOne = path.join(root, 'recent-first');
  const repoTwo = path.join(root, 'recent-second');
  const recentFile = path.join(root, 'recent.json');
  useRecentFile(t, recentFile);
  let client: SrcMcpClient | undefined;
  try {
    fs.mkdirSync(pluginDir);
    fs.writeFileSync(path.join(pluginDir, 'plugin.json'), '{"name":"hufu-agy"}');
    initRepo(repoOne, 'first');
    initRepo(repoTwo, 'second');
    runHook('SessionStart', repoOne, undefined, 'recent-one');

    const env: NodeJS.ProcessEnv = {
      ...process.env, HUFU_USER_CONFIG: path.join(root, 'user.json'),
      HUFU_APP_HTML: path.join(process.cwd(), 'dist', 'app.html'), HUFU_SKIP_BOOT_RECONCILE: '1',
    };
    delete env.HUFU_CWD;
    delete env.HUFU_DB_PATH;
    delete env.HUFU_CONFIG;
    client = new SrcMcpClient(env, { cwd: pluginDir });
    await client.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'iso-test', version: '1.0' } });
    const html = (await client.request('resources/read', { uri: 'ui://hufu/panel' })).result.contents[0].text as string;
    const uiToken = html.match(/__HUFU_UI_TOKEN__="([0-9a-f]+)"/)![1]!;
    const poll = { name: 'hufu_ui_poll', arguments: {}, _meta: { ui_token: uiToken } };

    const single = (await client.request('tools/call', poll)).result.structuredContent;
    assert.notEqual(single.unbound, true);
    assert.equal(single.repo, 'recent-first');
    assert.equal(single.workspaces[0].name, 'recent-first');
    const write = (await client.request('tools/call', { name: 'hufu_set_campaign', arguments: { plan: { goal: 'should not leak' } } })).result;
    assert.equal(write.isError, true);
    assert.match(write.content[0].text as string, /unbound_workspace/);

    runHook('PreInvocation', repoTwo, undefined, 'recent-two');
    const multiple = (await client.request('tools/call', poll)).result.structuredContent;
    assert.equal(multiple.unbound, true);
    assert.deepEqual(multiple.workspaces.map((w: { name: string }) => w.name), ['recent-second', 'recent-first']);
  } finally {
    await client?.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 80 });
  }
});

test('panel: only explicit cwd locks conversation workspace, and merged/stopped rows + midnight bulletins align badge with content', () => {
  const panelSrc = fs.readFileSync(path.join(process.cwd(), 'src', 'ui', 'panel.ts'), 'utf8');
  assert.equal(panelSrc.includes('if (!isGlobalSurface) lockedByConversation = true;'), false);
  assert.match(panelSrc, /inputHadCwd/);
  assert.match(panelSrc, /s\.unbound/);
  assert.match(panelSrc, /visibleBulletinsOf\(last, rows\)/);
  assert.match(panelSrc, /emptyDigestMsg/);
});
