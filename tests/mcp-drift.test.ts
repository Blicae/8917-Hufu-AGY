import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { detectMcpDrift, MCP_WRITE_TOOLS, mcpDriftGate, mcpDriftReloadText } from '../src/mcp-drift.ts';
import { SERVER_VERSION } from '../src/mcp-snapshot.ts';
import { HufuStore } from '../src/store.ts';
import { assertSha40 } from '../src/types.ts';

const repoRoot = process.cwd();

/** 所有夹具都落在 os.tmpdir() 隔离目录，绝不触碰仓库或真实插件目录。 */
function tmpDir(prefix: string): string {
  return fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function writeManifest(dir: string, version: string): string {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'plugin.json');
  fs.writeFileSync(file, JSON.stringify({ name: 'hufu-agy', version }, null, 2));
  return file;
}

function writeEntry(dir: string, name = 'mcp-server.mjs'): string {
  const file = path.join(dir, name);
  fs.writeFileSync(file, '// hufu entry script\n');
  return file;
}

test('mcp drift: disk manifest, entry script mtime and in-memory version agree means no drift', () => {
  const dir = tmpDir('hufu-drift-consistent-');
  const script = writeEntry(dir);
  const manifest = writeManifest(dir, '0.2.14');
  const info = detectMcpDrift({
    script_path: script,
    manifest_path: manifest,
    baseline_mtime_ms: fs.statSync(script).mtimeMs,
    running_version: '0.2.14',
  });
  assert.equal(info.stale, false);
  assert.equal(info.disk_version, '0.2.14');
  assert.equal(info.running_version, '0.2.14');
  assert.equal(info.mtime_changed, false);
  assert.equal(info.hint, undefined);
});

test('mcp drift: upgraded plugin.json on disk marks the resident process stale', () => {
  const dir = tmpDir('hufu-drift-upgrade-');
  const script = writeEntry(dir);
  const manifest = writeManifest(dir, '0.2.15');
  const info = detectMcpDrift({
    script_path: script,
    manifest_path: manifest,
    baseline_mtime_ms: fs.statSync(script).mtimeMs,
    running_version: '0.2.14',
  });
  assert.equal(info.stale, true);
  assert.equal(info.disk_version, '0.2.15');
  assert.equal(info.running_version, '0.2.14');
  assert.equal(info.mtime_changed, false);
  assert.equal(info.hint, '请在 Customizations 中关闭并重新开启 hufu-agy 重载后再操作');
  assert.equal(
    mcpDriftReloadText(info),
    'reload_required: 插件磁盘已更新至 0.2.15，当前 MCP 进程仍为 0.2.14，请在 Customizations 中关闭并重新开启 hufu-agy 重载后再操作',
  );
});

test('mcp drift: changed entry script mtime alone is enough to mark the resident process stale', () => {
  const dir = tmpDir('hufu-drift-mtime-');
  const script = writeEntry(dir);
  const manifest = writeManifest(dir, '0.2.14');
  const baseline = fs.statSync(script).mtimeMs;
  const bumped = new Date(baseline + 10_000);
  fs.utimesSync(script, bumped, bumped);
  const info = detectMcpDrift({
    script_path: script,
    manifest_path: manifest,
    baseline_mtime_ms: baseline,
    running_version: '0.2.14',
  });
  assert.equal(info.stale, true);
  assert.equal(info.mtime_changed, true);
  assert.equal(info.disk_version, '0.2.14');
  assert.equal(info.running_version, '0.2.14');
});

test('mcp drift: missing or broken manifest degrades safely instead of crashing', () => {
  const dir = tmpDir('hufu-drift-degraded-');
  const script = writeEntry(dir);
  const baseline = fs.statSync(script).mtimeMs;

  const missing = detectMcpDrift({
    script_path: script,
    manifest_path: path.join(dir, 'plugin.json'),
    baseline_mtime_ms: baseline,
    running_version: '0.2.14',
  });
  assert.equal(missing.stale, false);
  assert.equal(missing.disk_version, null);
  assert.equal(missing.mtime_changed, false);

  const brokenFile = path.join(dir, 'broken-plugin.json');
  fs.writeFileSync(brokenFile, '{ "version": ');
  const broken = detectMcpDrift({
    script_path: script,
    manifest_path: brokenFile,
    baseline_mtime_ms: baseline,
    running_version: '0.2.14',
  });
  assert.equal(broken.stale, false);
  assert.equal(broken.disk_version, null);

  const versionlessFile = path.join(dir, 'versionless-plugin.json');
  fs.writeFileSync(versionlessFile, JSON.stringify({ name: 'hufu-agy' }));
  const versionless = detectMcpDrift({
    script_path: script,
    manifest_path: versionlessFile,
    baseline_mtime_ms: baseline,
    running_version: '0.2.14',
  });
  assert.equal(versionless.stale, false);
  assert.equal(versionless.disk_version, null);

  const missingScript = detectMcpDrift({
    script_path: path.join(dir, 'absent-entry.mjs'),
    manifest_path: writeManifest(path.join(dir, 'nested'), '0.2.14'),
    baseline_mtime_ms: baseline,
    running_version: '0.2.14',
  });
  assert.equal(missingScript.stale, false);
  assert.equal(missingScript.mtime_changed, false);
});

test('mcp drift: read-only check is cached for 5 seconds and re-reads afterwards', () => {
  const dir = tmpDir('hufu-drift-cache-');
  const script = writeEntry(dir);
  const manifest = writeManifest(dir, '0.2.14');
  const base = { script_path: script, manifest_path: manifest, baseline_mtime_ms: fs.statSync(script).mtimeMs, running_version: '0.2.14' };

  const first = detectMcpDrift({ ...base, now: 1_000 });
  assert.equal(first.stale, false);

  writeManifest(dir, '0.2.99');
  const cached = detectMcpDrift({ ...base, now: 2_000 });
  assert.equal(cached.stale, false, '5s 缓存窗口内不应重复读盘');

  const refreshed = detectMcpDrift({ ...base, now: 7_000 });
  assert.equal(refreshed.stale, true);
  assert.equal(refreshed.disk_version, '0.2.99');
});

test('mcp drift: write tools are braked while read-only tools keep flowing', () => {
  const dir = tmpDir('hufu-drift-gate-');
  const script = writeEntry(dir);
  const manifest = writeManifest(dir, '0.2.15');
  const info = detectMcpDrift({
    script_path: script,
    manifest_path: manifest,
    baseline_mtime_ms: fs.statSync(script).mtimeMs,
    running_version: '0.2.14',
  });
  assert.equal(info.stale, true);

  for (const tool of ['hufu_submit_ticket', 'hufu_submit_wave', 'hufu_answer_card', 'hufu_stop_ticket', 'hufu_stop_all', 'hufu_reconcile', 'hufu_close_ticket', 'hufu_gc_prune', 'hufu_set_campaign', 'hufu_append_input', 'hufu_bind_mr']) {
    assert.ok(MCP_WRITE_TOOLS.has(tool), `${tool} 必须登记为变更类工具`);
    assert.equal(mcpDriftGate(tool, info), mcpDriftReloadText(info), `${tool} 漂移时必须被拦截`);
  }
  for (const tool of ['hufu_board_summary', 'hufu_why', 'hufu_ui_poll', 'hufu_ui_ticket_detail', 'hufu_ui_doc_preview']) {
    assert.equal(MCP_WRITE_TOOLS.has(tool), false, `${tool} 不属于变更类工具`);
    assert.equal(mcpDriftGate(tool, info), null, `${tool} 漂移时必须继续放行`);
  }

  const cleanDir = tmpDir('hufu-drift-clean-');
  const cleanScript = writeEntry(cleanDir);
  const fresh = detectMcpDrift({
    script_path: cleanScript,
    manifest_path: writeManifest(cleanDir, '0.2.14'),
    baseline_mtime_ms: fs.statSync(cleanScript).mtimeMs,
    running_version: '0.2.14',
  });
  assert.equal(fresh.stale, false);
  assert.equal(mcpDriftGate('hufu_submit_ticket', fresh), null, '无漂移时写入必须放行');

  const prev = process.env.HUFU_ALLOW_STALE_MCP;
  process.env.HUFU_ALLOW_STALE_MCP = '1';
  try {
    assert.equal(mcpDriftGate('hufu_submit_ticket', info), null, 'HUFU_ALLOW_STALE_MCP=1 时显式放行');
  } finally {
    if (prev === undefined) delete process.env.HUFU_ALLOW_STALE_MCP;
    else process.env.HUFU_ALLOW_STALE_MCP = prev;
  }
});

test('mcp drift: the repository itself is self-consistent at startup', () => {
  const info = detectMcpDrift();
  assert.equal(info.running_version, SERVER_VERSION);
  assert.equal(info.mtime_changed, false, '入口脚本在进程运行期间不应变化');
  assert.equal(info.stale, false, '仓库内 package.json 与 plugin.json 版本必须一致');
});

test('mcp drift: panel shows the reload notice and workspace fallback preserves drift', () => {
  const panelSrc = fs.readFileSync(path.join(repoRoot, 'src', 'ui', 'panel.ts'), 'utf8');
  assert.match(panelSrc, /last\.mcp_drift\?\.stale/, '面板必须直接消费 mcp_drift.stale');
  assert.match(panelSrc, /⚠️ MCP 版本漂移：插件磁盘已更新至/, '面板必须展示版本漂移原因');
  assert.match(panelSrc, /请在 Customizations 中关闭并重新开启 hufu-agy 重载后再操作/, '面板必须展示重载指引');
  assert.match(panelSrc, /connEl\.textContent = driftNotice/, '面板必须把漂移提示实际写入横幅');
  const fallback = panelSrc.match(/accept\(matched \? snap : \{[^]*?\n\s*\}\);/)?.[0] ?? '';
  assert.match(fallback, /mcp_drift: snap\.mcp_drift/, '工作区不匹配回退快照必须保留漂移字段');
});

test('mcp drift: unbound fallback snapshot and board summary still carry mcp_drift', async () => {
  // 进程 cwd 落在插件自身目录（有 plugin.json、无 .git）且未设 HUFU_CWD：走 isSelfPluginDir 回退分支。
  const { client } = await startResidentServer((dir) => writeManifest(dir, '9.9.10'));
  try {
    const html = (await client.request('resources/read', { uri: 'ui://hufu/panel' })).result.contents[0].text as string;
    const uiToken = html.match(/__HUFU_UI_TOKEN__="([0-9a-f]+)"/)![1]!;
    const poll = await client.callTool('hufu_ui_poll', { _ui_token: uiToken });
    assert.notEqual(poll.result.isError, true);
    assert.equal(poll.result.structuredContent.unbound, true, '未绑定工作区必须回退为 unbound 快照');
    assert.equal(poll.result.structuredContent.mcp_drift.stale, true, '回退快照必须透传漂移字段');
    assert.equal(poll.result.structuredContent.mcp_drift.disk_version, '9.9.10');
    assert.equal(poll.result.structuredContent.mcp_drift.running_version, '9.9.9');

    const board = await client.callTool('hufu_board_summary', { compact: true });
    assert.notEqual(board.result.isError, true);
    assert.equal(board.result.structuredContent.unbound, true);
    assert.equal(board.result.structuredContent.mcp_drift.stale, true, '回退看板必须透传漂移字段');
    assert.match(board.result.content[0].text, /^⚠️ MCP 版本漂移：插件磁盘已更新至 9\.9\.10，当前 MCP 进程仍为 9\.9\.9/);
  } finally {
    await client.close();
  }
});

class McpTestClient {
  private seq = 0;
  private buf = Buffer.alloc(0);
  private waiters = new Map<number, (msg: any) => void>();
  private stderr = '';
  readonly proc: ChildProcessWithoutNullStreams;

  constructor(script: string, cwd: string, env: NodeJS.ProcessEnv) {
    this.proc = spawn(process.execPath, [script], { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], shell: false, windowsHide: true });
    this.proc.stderr.on('data', (chunk: Buffer) => { this.stderr += chunk.toString('utf8'); });
    this.proc.stdout.on('data', (chunk: Buffer) => {
      this.buf = Buffer.concat([this.buf, chunk]);
      for (;;) {
        const nl = this.buf.indexOf('\n');
        if (nl === -1) break;
        const line = this.buf.subarray(0, nl).toString('utf8').trim();
        this.buf = this.buf.subarray(nl + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        const cb = this.waiters.get(msg.id);
        if (cb) { this.waiters.delete(msg.id); cb(msg); }
      }
    });
  }

  request(method: string, params: unknown = {}): Promise<any> {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`RPC timeout: ${method}\n${this.stderr}`)), 20000);
      this.waiters.set(id, (msg) => { clearTimeout(timer); resolve(msg); });
      this.proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  }

  callTool(name: string, args: Record<string, unknown> = {}): Promise<any> {
    return this.request('tools/call', { name, arguments: args });
  }

  /** 超时强杀只用于兜底：一旦走到这里，说明进程自己没能退出（挂起）。 */
  killedByTimeout = false;
  async close(): Promise<void> {
    this.proc.stdin.end();
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => { this.killedByTimeout = true; this.proc.kill(); resolve(); }, 5000);
      this.proc.on('close', () => { clearTimeout(timer); resolve(); });
    });
  }
}

/** 在隔离目录里复制一份插件源码并拉起常驻 MCP 进程，再模拟磁盘侧升级。 */
async function startResidentServer(mutate: (dir: string) => void, cwdOverride?: string): Promise<{ client: McpTestClient; dir: string; dbPath: string }> {
  const dir = tmpDir('hufu-drift-e2e-');
  fs.cpSync(path.join(repoRoot, 'src'), path.join(dir, 'src'), { recursive: true, preserveTimestamps: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'hufu-agy', version: '9.9.9' }, null, 2));
  writeManifest(dir, '9.9.9');
  fs.writeFileSync(path.join(dir, 'app.html'), '<!doctype html><html><head></head><body>stub</body></html>');
  const dbDir = tmpDir('hufu-drift-db-');
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HUFU_USER_CONFIG: path.join(dir, 'user-config.json'),
    HUFU_DB_PATH: path.join(dbDir, 'hufu.sqlite'),
    // 面板资源只用于换取 ui token：用最小 HTML 桩，不依赖构建产物。
    HUFU_APP_HTML: path.join(dir, 'app.html'),
  };
  delete env.HUFU_ALLOW_STALE_MCP;
  delete env.HUFU_CWD;
  const client = new McpTestClient(path.join(dir, 'src', 'mcp-server.ts'), cwdOverride ?? dir, env);
  await client.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'hufu-drift-test', version: '1.0.0' } });
  mutate(dir);
  return { client, dir, dbPath: path.join(dbDir, 'hufu.sqlite') };
}

test('mcp drift: resident MCP server brakes write tools after an on-disk upgrade but still serves the read-only board', async () => {
  const { client } = await startResidentServer((dir) => writeManifest(dir, '9.9.10'));
  try {
    const write = await client.callTool('hufu_submit_ticket', { title: '漂移期写入' });
    assert.equal(write.result.isError, true);
    assert.match(write.result.content[0].text, /^reload_required: 插件磁盘已更新至 9\.9\.10，当前 MCP 进程仍为 9\.9\.9，请在 Customizations 中关闭并重新开启 hufu-agy 重载后再操作$/);
    assert.equal(write.result.structuredContent.error, 'reload_required');
    assert.equal(write.result.structuredContent.mcp_drift.stale, true);
    assert.equal(write.result.structuredContent.mcp_drift.disk_version, '9.9.10');
    assert.equal(write.result.structuredContent.mcp_drift.running_version, '9.9.9');

    const board = await client.callTool('hufu_board_summary', {});
    assert.notEqual(board.result.isError, true);
    assert.match(board.result.content[0].text, /^⚠️ MCP 版本漂移：插件磁盘已更新至 9\.9\.10，当前 MCP 进程仍为 9\.9\.9/);
    assert.equal(board.result.structuredContent.mcp_drift.stale, true);
    assert.equal(board.result.structuredContent.mcp_drift.disk_version, '9.9.10');

    const why = await client.callTool('hufu_why', { ticket_id: 'T1' });
    assert.doesNotMatch(String(why.result?.content?.[0]?.text ?? ''), /reload_required/, '只读工具不得被漂移刹车拦截');
  } finally {
    await client.close();
  }
});

test('mcp drift: the plugin manifest is resolved from the script location, never from the business cwd', async () => {
  const workspace = tmpDir('hufu-drift-workspace-');
  // 业务工作区里放一份同名 manifest，版本刻意不同：漂移自检绝不能采信它。
  fs.writeFileSync(path.join(workspace, 'plugin.json'), JSON.stringify({ name: 'other-plugin', version: '0.0.1-bogus' }, null, 2));
  const { client } = await startResidentServer((dir) => writeManifest(dir, '9.9.10'), workspace);
  try {
    const board = await client.callTool('hufu_board_summary', {});
    assert.notEqual(board.result.isError, true);
    assert.equal(board.result.structuredContent.mcp_drift.disk_version, '9.9.10', '必须读插件自身根目录的 manifest');
    assert.notEqual(board.result.structuredContent.mcp_drift.disk_version, '0.0.1-bogus', '绝不能读业务 cwd 下的 manifest');
    const write = await client.callTool('hufu_submit_ticket', { title: '漂移期写入' });
    assert.equal(write.result.isError, true);
    assert.match(String(write.result.content[0].text), /^reload_required: /);
  } finally {
    await client.close();
  }
});

test('mcp drift: a rebuilt entry script on disk also trips the write brake', async () => {
  const { client, dir } = await startResidentServer((root) => {
    const entry = path.join(root, 'src', 'mcp-drift.ts');
    const st = fs.statSync(entry);
    const bumped = new Date(st.mtimeMs + 20_000);
    fs.utimesSync(entry, bumped, bumped);
  });
  try {
    const write = await client.callTool('hufu_set_campaign', { plan: { goal: '漂移期写入' } });
    assert.equal(write.result.isError, true);
    assert.match(write.result.content[0].text, /^reload_required: /);
    assert.equal(write.result.structuredContent.mcp_drift.mtime_changed, true);
    assert.equal(write.result.structuredContent.mcp_drift.stale, true);
  } finally {
    await client.close();
  }
  assert.ok(fs.existsSync(path.join(dir, 'src', 'mcp-drift.ts')));
});

const MARKER_KEY = 'ticket_summary_ledger:T-MERGED';
function readMetaValue(dbPath: string, key: string): string | null {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try { return (db.prepare('SELECT value FROM meta WHERE key=?').get(key) as { value: string } | undefined)?.value ?? null; }
  finally { db.close(); }
}

/** 绑定真实工作区并预置一张已合入票：syncInflight 一旦跑起来就会补写账本标记（可观测副作用）。 */
async function startBoundServer(mutate: (dir: string) => void, opts: { preSpawn?: (dir: string) => void; bootReconcile?: boolean } = {}): Promise<{ client: McpTestClient; dbPath: string; repo: string }> {
  const dir = tmpDir('hufu-drift-bound-');
  const repo = path.join(dir, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  const git = (...args: string[]) => {
    const run = spawnSync('git', ['-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=', ...args], { cwd: repo, encoding: 'utf8', shell: false, windowsHide: true });
    assert.equal(run.status, 0, `${args.join(' ')}: ${run.stderr}`);
    return run.stdout.trim();
  };
  git('init', '-b', 'main');
  git('config', 'user.name', 'Drift Fixture');
  git('config', 'user.email', 'drift-fixture@example.com');
  fs.writeFileSync(path.join(repo, 'README.md'), 'base\n');
  git('add', '-A');
  git('commit', '-m', 'base');
  const baseSha = assertSha40(git('rev-parse', 'HEAD'), 'fixture commit');
  fs.mkdirSync(path.join(repo, '.hufu'));
  fs.writeFileSync(path.join(repo, '.hufu', 'config.json'), JSON.stringify({ tracker: { kind: 'local' } }));
  const dbPath = path.join(tmpDir('hufu-drift-bound-db-'), 'hufu.sqlite');
  const seed = new HufuStore(dbPath);
  seed.putTicket({
    id: 'T-MERGED', title: 'merged', state: 'merged', revision: 1, host: 'local', worktree: path.join(repo, 'wt-merged'),
    branch: 'feat/merged', target_branch: 'main', base_sha: baseSha, head_sha: null, reviewed_sha: null,
    author_family: null, mr_iid: null, mr_url: null, start_fails: 0, review_fails: 0, hops: 0,
    pending_input_json: '[]', updated_at: seed.now(),
  });
  seed.db.close();
  fs.cpSync(path.join(repoRoot, 'src'), path.join(dir, 'src'), { recursive: true, preserveTimestamps: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'hufu-agy', version: '9.9.9' }, null, 2));
  writeManifest(dir, '9.9.9');
  fs.writeFileSync(path.join(dir, 'app.html'), '<!doctype html><html><head></head><body>stub</body></html>');
  opts.preSpawn?.(dir);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HUFU_USER_CONFIG: path.join(dir, 'user-config.json'),
    HUFU_DB_PATH: dbPath,
    HUFU_APP_HTML: path.join(dir, 'app.html'),
    HUFU_CWD: repo,
    ...(opts.bootReconcile ? {} : { HUFU_SKIP_BOOT_RECONCILE: '1' }),
  };
  delete env.HUFU_ALLOW_STALE_MCP;
  const client = new McpTestClient(path.join(dir, 'src', 'mcp-server.ts'), dir, env);
  await client.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'hufu-drift-bound', version: '1.0.0' } });
  mutate(dir);
  return { client, dbPath, repo };
}

test('mcp drift: a stale resident server runs zero background sync side effects yet keeps serving the read-only board and update_info', async () => {
  const { client, dbPath } = await startBoundServer((dir) => writeManifest(dir, '9.9.10'));
  try {
    const html = (await client.request('resources/read', { uri: 'ui://hufu/panel' })).result.contents[0].text as string;
    const uiToken = html.match(/__HUFU_UI_TOKEN__="([0-9a-f]+)"/)![1]!;
    const poll = await client.callTool('hufu_ui_poll', { _ui_token: uiToken, force: true });
    assert.notEqual(poll.result.isError, true);
    assert.equal(poll.result.structuredContent.mcp_drift.stale, true);
    assert.equal(poll.result.structuredContent.update_info.current_version, '9.9.9');
    assert.equal(typeof poll.result.structuredContent.update_info.update_available, 'boolean');
    await new Promise((r) => setTimeout(r, 4200));
    const forced = await client.callTool('hufu_ui_poll', { _ui_token: uiToken, force: true });
    assert.notEqual(forced.result.isError, true);
    assert.equal(readMetaValue(dbPath, MARKER_KEY), null, '漂移期 3s 定时与 force poll 必须零 syncInflight 副作用');
    const board = await client.callTool('hufu_board_summary', { compact: true });
    assert.notEqual(board.result.isError, true);
    assert.equal(board.result.structuredContent.mcp_drift.stale, true);
    assert.equal(board.result.structuredContent.update_info.current_version, '9.9.9', '看板摘要同样只读透传本地更新缓存');
  } finally {
    await client.close();
  }
});

test('mcp drift: an unstale resident server still runs background sync, and stdin end never hangs the process', async () => {
  const { client, dbPath } = await startBoundServer(() => {});
  try {
    const html = (await client.request('resources/read', { uri: 'ui://hufu/panel' })).result.contents[0].text as string;
    const uiToken = html.match(/__HUFU_UI_TOKEN__="([0-9a-f]+)"/)![1]!;
    const poll = await client.callTool('hufu_ui_poll', { _ui_token: uiToken, force: true });
    assert.notEqual(poll.result.isError, true);
    assert.equal(poll.result.structuredContent.mcp_drift.stale, false);
    assert.notEqual(readMetaValue(dbPath, MARKER_KEY), null, '未漂移时后台同步必须照常补写账本');
    await new Promise((r) => setTimeout(r, 3600));
  } finally {
    await client.close();
  }
  assert.equal(client.killedByTimeout, false, 'stdin 结束后进程必须自行退出，更新检查绝不挂起退出');
});

/** 尚未被常驻进程缓存的真实 git 工作区：boot reconcile 与 writeStateMd 都会在它里面落 .hufu/STATE.md。 */
function uncachedRepo(prefix: string): { repo: string; baseSha: string } {
  const repo = path.join(tmpDir(prefix), 'repo');
  fs.mkdirSync(repo, { recursive: true });
  const git = (...args: string[]) => {
    const run = spawnSync('git', ['-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=', ...args], { cwd: repo, encoding: 'utf8', shell: false, windowsHide: true });
    assert.equal(run.status, 0, `${args.join(' ')}: ${run.stderr}`);
    return run.stdout.trim();
  };
  git('init', '-b', 'main');
  git('config', 'user.name', 'Drift Fixture');
  git('config', 'user.email', 'drift-fixture@example.com');
  fs.writeFileSync(path.join(repo, 'README.md'), 'base\n');
  git('add', '-A');
  git('commit', '-m', 'base');
  const baseSha = assertSha40(git('rev-parse', 'HEAD'), 'fixture commit');
  fs.mkdirSync(path.join(repo, '.hufu'));
  fs.writeFileSync(path.join(repo, '.hufu', 'config.json'), JSON.stringify({ tracker: { kind: 'local' } }));
  return { repo, baseSha };
}

/** 空工作区不会落 STATE.md：预置一张在飞票，让 boot reconcile 的写入副作用可观测。 */
function seedOpenTicket(dbPath: string, repo: string, baseSha: string): void {
  const seed = new HufuStore(dbPath);
  try {
    seed.putTicket({
      id: 'T-OPEN', title: 'open', state: 'queued', revision: 1, host: 'local', worktree: path.join(repo, 'wt-open'), branch: 'feat/open',
      target_branch: 'main', base_sha: baseSha, head_sha: null, reviewed_sha: null, author_family: null, mr_iid: null, mr_url: null,
      start_fails: 0, review_fails: 0, hops: 0, pending_input_json: '[]', updated_at: seed.now(),
    });
  } finally { seed.db.close(); }
}

test('mcp drift: binding an uncached workspace boots reconcile normally but writes nothing while stale', async () => {
  const staleRepo = uncachedRepo('hufu-drift-open-stale-'), freshRepo = uncachedRepo('hufu-drift-open-fresh-');
  const stale = await startResidentServer((dir) => writeManifest(dir, '9.9.10'));
  seedOpenTicket(stale.dbPath, staleRepo.repo, staleRepo.baseSha);
  try {
    const board = await stale.client.callTool('hufu_board_summary', { cwd: staleRepo.repo, compact: true });
    assert.notEqual(board.result.isError, true);
    assert.equal(board.result.structuredContent.mcp_drift.stale, true);
    assert.equal(fs.existsSync(path.join(staleRepo.repo, '.hufu', 'STATE.md')), false, '漂移期首开工作区必须零 boot reconcile 与零 STATE.md 写入');
  } finally { await stale.client.close(); }
  const fresh = await startResidentServer(() => {});
  seedOpenTicket(fresh.dbPath, freshRepo.repo, freshRepo.baseSha);
  try {
    const board = await fresh.client.callTool('hufu_board_summary', { cwd: freshRepo.repo, compact: true });
    assert.notEqual(board.result.isError, true);
    assert.equal(fs.existsSync(path.join(freshRepo.repo, '.hufu', 'STATE.md')), true, '未漂移时首开工作区照常 boot reconcile 并落 STATE.md');
  } finally { await fresh.client.close(); }
});

test('mcp drift: a resident server that boots already stale performs zero boot reconcile writes yet serves the board', async () => {
  const { client, repo } = await startBoundServer(() => {}, { preSpawn: (dir) => writeManifest(dir, '9.9.10'), bootReconcile: true });
  try {
    const board = await client.callTool('hufu_board_summary', { compact: true });
    assert.notEqual(board.result.isError, true);
    assert.equal(board.result.structuredContent.mcp_drift.stale, true);
    assert.equal(fs.existsSync(path.join(repo, '.hufu', 'STATE.md')), false, '启动即漂移时 boot reconcile 与 STATE.md 必须零写入');
  } finally { await client.close(); }
});

test('mcp drift: an in-flight update refresh is cancelled by stdin EOF and the process still exits', async () => {
  const dir = tmpDir('hufu-drift-update-');
  const marker = path.join(dir, 'fetch-abort.txt'), stub = path.join(dir, 'fetch-stub.mjs');
  fs.writeFileSync(stub, `import fs from 'node:fs';
const real = globalThis.fetch;
globalThis.fetch = (url, init) => {
  if (!String(url).includes('latest.json')) return real(url, init);
  return new Promise((_, reject) => {
    init.signal.addEventListener('abort', () => { fs.writeFileSync(process.env.HUFU_FETCH_ABORT_MARKER, String(init.signal.reason?.name ?? 'aborted')); reject(new Error('aborted')); });
  });
};
`);
  fs.cpSync(path.join(repoRoot, 'src'), path.join(dir, 'src'), { recursive: true, preserveTimestamps: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'hufu-agy', version: '9.9.9' }, null, 2));
  writeManifest(dir, '9.9.9');
  fs.writeFileSync(path.join(dir, 'app.html'), '<!doctype html><html><head></head><body>stub</body></html>');
  // 刻意不设 HUFU_USER_CONFIG：更新刷新必须真的发起请求（设了就走零外联分支，测不到在飞取消）。
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HUFU_UI_TOKEN: 'a'.repeat(32),
    HUFU_DB_PATH: path.join(tmpDir('hufu-drift-update-db-'), 'hufu.sqlite'),
    HUFU_APP_HTML: path.join(dir, 'app.html'),
    HUFU_UPDATE_CACHE_PATH: path.join(dir, 'update-check.json'),
    HUFU_FETCH_ABORT_MARKER: marker,
    NODE_OPTIONS: `--import=${pathToFileURL(stub).href}`,
  };
  delete env.HUFU_USER_CONFIG;
  delete env.HUFU_NO_UPDATE_CHECK;
  delete env.HUFU_ALLOW_STALE_MCP;
  delete env.HUFU_CWD;
  const client = new McpTestClient(path.join(dir, 'src', 'mcp-server.ts'), dir, env);
  try {
    await client.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'hufu-drift-update', version: '1.0.0' } });
    await new Promise((r) => setTimeout(r, 4000));
    assert.equal(fs.existsSync(marker), false, '更新请求必须已经在飞（启动 3s 后触发）');
  } finally { await client.close(); }
  assert.equal(client.killedByTimeout, false, 'stdin EOF 后进程必须自行退出');
  assert.equal(fs.existsSync(marker) ? fs.readFileSync(marker, 'utf8') : '', 'AbortError', 'stdin EOF 必须取消在飞的更新请求，而不是等 2.5s 超时');
});
