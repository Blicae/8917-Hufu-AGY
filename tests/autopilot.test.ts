import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { classifyPlanScope, finalVerifyGroups, renewAutopilotLeaseHeartbeat, resolveAutopilotScope, runAutopilot, upstreamBlockers } from '../src/autopilot.ts';
import { CampaignStore } from '../src/campaign-store.ts';
import type { TicketRecord } from '../src/types.ts';
import { loadConfig } from '../src/config.ts';
import { isExternalAutopilotLive, syncInflight } from '../src/mcp-reconcile.ts';
import { openCtx, probeIdentityOf, setCampaign, setKickPending, snapshot } from '../src/mcp-snapshot.ts';
import { HufuStore } from '../src/store.ts';

// 端到端用例跑的是打包产物 dist/hooks.mjs 与 dist/mcp-server.mjs；净室裁判工作树（基于 base 的 detached 检出）里没有 dist（被 gitignore），
// 缺失时先按项目构建脚本自建一次（产物同样落在被忽略的 dist/），否则 spawn 直接 MODULE_NOT_FOUND。
if (!fs.existsSync(path.join(process.cwd(), 'dist', 'hooks.mjs')) || !fs.existsSync(path.join(process.cwd(), 'dist', 'mcp-server.mjs'))) {
  execFileSync(process.execPath, [path.join(process.cwd(), 'scripts', 'build.ts')], { stdio: 'ignore', shell: false, windowsHide: true });
}

const git = (cwd: string, args: string[]): string =>
  execFileSync('git', args, { cwd, encoding: 'utf8', shell: false, windowsHide: true }).trim();

function runCli(entry: string, args: string[], env: NodeJS.ProcessEnv): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [entry, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'], shell: false, windowsHide: true });
    let stdout = '', stderr = '';
    child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
    child.stdout.on('data', (c) => { stdout += c; });
    child.stderr.on('data', (c) => { stderr += c; });
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error(`autopilot timeout\n${stdout}\n${stderr}`)); }, 60_000);
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
  });
}

test('autopilot heartbeat tolerates transient SQLITE_BUSY and loses the lease only after consecutive failures', () => {
  const failures = { count: 0 };
  let attempts = 0;
  const busy = () => { attempts += 1; throw new Error('SQLITE_BUSY'); };
  assert.equal(renewAutopilotLeaseHeartbeat(busy, failures), true);
  assert.equal(renewAutopilotLeaseHeartbeat(busy, failures), true);
  assert.equal(renewAutopilotLeaseHeartbeat(busy, failures), false);
  assert.equal(failures.count, 3);
  assert.equal(renewAutopilotLeaseHeartbeat(() => true, failures), true);
  assert.equal(failures.count, 0);
  assert.equal(renewAutopilotLeaseHeartbeat(() => false, failures), false, 'ownership loss is immediately terminal');
});

function publishFixture(t: TestContext, auto_publish_mr = false) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hufu-ap-publish-')));
  const previousUser = process.env.HUFU_USER_CONFIG;
  let c: ReturnType<typeof openCtx> | undefined;
  t.after(() => {
    if (c) { c.stale = true; c.store.db.close(); }
    if (previousUser === undefined) delete process.env.HUFU_USER_CONFIG; else process.env.HUFU_USER_CONFIG = previousUser;
    fs.rmSync(root, { recursive: true, force: true });
  });
  git(root, ['init', '-b', 'main']);
  git(root, ['config', 'user.email', 'ap@example.com']); git(root, ['config', 'user.name', 'ap']);
  fs.writeFileSync(path.join(root, 'README.md'), 'base\n'); git(root, ['add', 'README.md']); git(root, ['commit', '-m', 'base']);
  git(root, ['remote', 'add', 'origin', 'https://github.com/fixture/repo.git']);
  const base = git(root, ['rev-parse', 'HEAD']), head = 'a'.repeat(40), project = 'fixture/repo', url = 'https://github.com/fixture/repo/pull/7';
  const userConfig = path.join(root, 'user.json');
  fs.writeFileSync(userConfig, JSON.stringify({
    schema_version: 1, trusted_workspaces: [root],
    tracker: { kind: 'github', project, target_branch: 'main' },
    runner: { families: { reviewer: 'claude' } }, workflow: { review_mode: 'single', auto_merge: true, auto_publish_mr },
  }));
  process.env.HUFU_USER_CONFIG = userConfig;
  c = openCtx(root, '');
  c.store.putTicket({
    id: 'T-publish', title: 'publish', state: 'ready_to_merge', revision: 1, host: 'local', worktree: path.join(root, 'wt'),
    branch: 'feat/publish', target_branch: 'main', base_sha: base, head_sha: head, reviewed_sha: head, author_family: 'openai',
    mr_iid: 7, mr_url: url, start_fails: 0, review_fails: 0, hops: 1, pending_input_json: '[]', updated_at: c.store.now(),
  });
  c.store.insertDispatch({
    dispatch_id: 'D-publish-review', ticket_id: 'T-publish', revision: 1, role: 'review', executor: 'reviewer', family: 'claude', host: 'local',
    state: 'pass', remote_handle: 'round', exit_code: 0, error_code: null, retry_after_at: null,
    receipt_path: path.join(root, '.git', 'review.json'), created_at: c.store.now(), finished_at: c.store.now(), head_sha: head,
  });
  c.store.audit('T-publish', 'review_bound', 'single', 'D-publish-review', {
    head_sha: head, merge_base: base, target_branch: 'main', review_mode: 'single', executors: ['reviewer'], round_handle: 'round', tracker_kind: 'github', project,
  });
  return { c, base, head, project, url };
}

test('auto_publish_skip is revision-scoped and successful publishing or source catch-up heals parking', (t) => {
  const { c, base, head, project, url } = publishFixture(t);
  c.store.audit('T-publish', 'bind_mr', '#7');
  c.store.audit('T-publish', 'auto_publish_skip', 'older revision', null, { rev: 0 });
  assert.equal(classifyPlanScope(c, ['T-publish']).dead.has('T-publish'), false);
  c.store.audit('T-publish', 'auto_publish_skip', 'current failure', null, { revision: 1 });
  assert.equal(classifyPlanScope(c, ['T-publish']).dead.get('T-publish'), 'current failure');
  c.store.audit('T-publish', 'auto_publish_mr', '#7');
  assert.equal(classifyPlanScope(c, ['T-publish']).dead.has('T-publish'), false);
  c.store.audit('T-publish', 'auto_publish_skip', 'waiting for source update', null, { rev: 1 });
  c.probeCache = new Map([[`${probeIdentityOf(c)}:7`, { at: Date.now(), snap: {
    schema_version: 1, project, iid: 7, url, state: 'opened', source_sha: head,
    result_sha: null, target_tip: base, target_branch: 'main', ci_state: 'success', ci_head_sha: head,
  } }]]);
  assert.equal(classifyPlanScope(c, ['T-publish']).dead.has('T-publish'), false, 'a live MR at reviewed_sha heals the skip');
  c.store.audit('T-publish', 'auto_merge_skip', 'source_sha', null, { rev: 1 });
  assert.equal(classifyPlanScope(c, ['T-publish']).dead.has('T-publish'), false, 'caught-up publishing also heals a stale merge gate skip');
});

test('a merge skipped before authorized MR publishing runs stays runnable', (t) => {
  const { c } = publishFixture(t, true), id = 'T-publish';
  c.store.saveTicket({ ...c.store.getTicket(id)!, mr_iid: null, mr_url: null });
  c.store.audit(id, 'auto_merge_skip', 'not_ready', null, { rev: 1 });
  assert.equal(classifyPlanScope(c, [id]).runnable, 1);
  c.store.audit(id, 'auto_publish_skip', 'tracker_auth', null, { rev: 1, parked: true });
  assert.equal(classifyPlanScope(c, [id]).dead.get(id), 'tracker_auth');
});

test('one transient merge skip remains one attempt across repeated classifications', (t) => {
  const { c } = publishFixture(t), id = 'T-publish';
  const opts = { mergeTries: new Map<string, number>() };
  c.store.audit(id, 'auto_merge_skip', 'tracker timeout', null, { rev: 1 });
  assert.equal(classifyPlanScope(c, [id], opts).runnable, 1);
  assert.equal(classifyPlanScope(c, [id], opts).runnable, 1);
  c.store.audit(id, 'auto_merge_skip', 'tracker timeout', null, { rev: 1 });
  assert.equal(classifyPlanScope(c, [id], opts).dead.get(id), 'tracker timeout');
});

test('MCP reconciliation rechecks an external autopilot lease after every await boundary', async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hufu-ap-mid-')));
  try {
    git(root, ['init', '-b', 'main']);
    git(root, ['config', 'user.email', 'ap@example.com']); git(root, ['config', 'user.name', 'ap']);
    fs.writeFileSync(path.join(root, 'README.md'), 'base\n'); git(root, ['add', 'README.md']); git(root, ['commit', '-m', 'base']);
    const base = git(root, ['rev-parse', 'HEAD']), c = openCtx(root, '');
    try {
      for (const [i, id] of ['D-mid-1', 'D-mid-2'].entries()) {
        c.store.putTicket({ id: `T-mid-${i}`, title: 'mid', state: 'launching', revision: 1, host: 'local', worktree: path.join(root, `wt-${i}`), branch: `feat/${i}`, target_branch: 'main', base_sha: base, head_sha: null, reviewed_sha: null, author_family: 'openai', mr_iid: null, mr_url: null, start_fails: 0, review_fails: 0, hops: 0, pending_input_json: '[]', updated_at: c.store.now() });
        const d = c.engine.blank(c.store.getTicket(`T-mid-${i}`)!, 'impl', 'codex', 'openai'); d.dispatch_id = id; c.store.insertDispatch(d);
      }
      const seen: string[] = [];
      c.adapter.status = async (id) => {
        seen.push(id);
        if (id === 'D-mid-1') c.store.setMetaJson('autopilot_state', { owner: 'ap:external', pid: process.ppid, status: 'running', started_at: c.store.now(), heartbeat_at: c.store.now(), expires_at: Date.now() + 30_000, deadline_at: c.store.now(), ticket_ids: [], merged_count: 0, parked_count: 0, chain_waiting: 0 });
        return { schema_version: 1 as const, dispatch_id: id, remote: 'alive' as const };
      };
      await syncInflight(c);
      assert.deepEqual(seen, ['D-mid-1']);
    } finally { c.stale = true; c.store.db.close(); }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('D-09 security gates, single active driver lease, and stale PID liveness projection', async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hufu-ap-sec-')));
  const repo = path.join(root, 'repo'), userCfg = path.join(root, 'user.json');
  fs.mkdirSync(path.join(repo, '.hufu'), { recursive: true });
  git(repo, ['init', '-b', 'main']);
  git(repo, ['config', 'user.email', 'ap@example.com']);
  git(repo, ['config', 'user.name', 'ap']);
  fs.writeFileSync(path.join(repo, '.gitignore'), '.hufu/\n');
  fs.writeFileSync(path.join(repo, 'README.md'), 'sec\n');
  git(repo, ['add', '.']); git(repo, ['commit', '-m', 'init']);

  // Untrusted repo: even untracked config.local.json cannot inject final_verify_commands
  fs.writeFileSync(userCfg, JSON.stringify({ schema_version: 1, trusted_workspaces: [] }));
  fs.writeFileSync(path.join(repo, '.hufu', 'config.local.json'), JSON.stringify({
    schema_version: 1,
    workflow: { auto_merge: true, final_verify_commands: [[process.execPath, '-e', 'process.exit(1)']] },
  }));
  const prevUser = process.env.HUFU_USER_CONFIG;
  process.env.HUFU_USER_CONFIG = userCfg;
  try {
    const cfg = loadConfig(repo);
    assert.equal(cfg.config_meta?.repo_trusted, false);
    assert.equal(cfg.workflow?.auto_merge, true);
    assert.equal(cfg.workflow?.final_verify_commands, undefined);
    assert.ok(cfg.config_meta?.ignored_untrusted.includes('workflow.final_verify_commands'));

    const c = openCtx(repo, '0'.repeat(32));
    try {
      // hufu_set_campaign rejects command/permission injection inside plan
      const bad1 = setCampaign(c, { plan: { goal: 'x', final_verify_commands: [['echo', 'pwn']] } }, { mutated: false }) as { isError?: boolean; content: Array<{ text: string }> };
      assert.equal(bad1.isError, true);
      assert.match(bad1.content[0]!.text, /forbidden/);
      const bad2 = setCampaign(c, { plan: { goal: 'x', autopilot: { auto_merge: true } } }, { mutated: false }) as { isError?: boolean };
      assert.equal(bad2.isError, true);

      // Paced Burst not_before_ms and short quota_freeze wait instead of early unarmed_draft exit
      const baseSha = git(repo, ['rev-parse', 'HEAD']);
      c.store.putTicket({
        id: 'T-PACE', title: 'paced', state: 'queued', revision: 1, host: 'local',
        worktree: repo, branch: 'feat/pace', target_branch: 'main', base_sha: baseSha,
        head_sha: null, reviewed_sha: null, author_family: null, mr_iid: null, mr_url: null,
        start_fails: 0, review_fails: 0, hops: 0, pending_input_json: '[]', updated_at: c.store.now(),
      });
      setKickPending(c, 'T-PACE', 'codex', Date.now() + 5_000);
      const cls = classifyPlanScope(c, ['T-PACE']);
      assert.equal(cls.runnable, 1);
      assert.ok(cls.maxNotBefore > Date.now());

      // Quota freeze within 15m stays runnable (never misclassified as unarmed_draft), >15m parks as quota_frozen
      const freezeShort = new Date(Date.now() + 180_000).toISOString();
      c.store.putTicket({
        id: 'T-QF-WAIT', title: 'quota wait', state: 'queued', revision: 1, host: 'local',
        worktree: repo, branch: 'feat/qfw', target_branch: 'main', base_sha: baseSha,
        head_sha: null, reviewed_sha: null, author_family: null, mr_iid: null, mr_url: null,
        start_fails: 0, review_fails: 0, hops: 1, pending_input_json: '[]', updated_at: c.store.now(),
      });
      c.store.audit('T-QF-WAIT', 'quota_freeze', 'codex', null, { executor: 'codex', until: freezeShort, role: 'impl' });
      const clsQf = classifyPlanScope(c, ['T-QF-WAIT'], { deadlineMs: Date.now() + 600_000 });
      assert.equal(clsQf.dead.size, 0, 'short quota freeze must not park as unarmed_draft');
      assert.equal(clsQf.runnable, 1);
      assert.ok(clsQf.maxNotBefore >= Date.parse(freezeShort) - 50);

      const freezeLong = new Date(Date.now() + 25 * 60_000).toISOString();
      c.store.audit('T-QF-WAIT', 'quota_freeze', 'codex', null, { executor: 'codex', until: freezeLong, role: 'impl' });
      const clsQfLong = classifyPlanScope(c, ['T-QF-WAIT'], { deadlineMs: Date.now() + 60 * 60_000 });
      assert.equal(clsQfLong.dead.get('T-QF-WAIT'), 'quota_frozen');

      // Out-of-scope failed dependency propagates blocked_by into scoped downstream ticket, and out-of-scope GC stays untouched
      c.store.putTicket({
        id: 'T-OUT-FAIL', title: 'out fail', state: 'failed', revision: 1, host: 'local',
        worktree: repo, branch: 'feat/outf', target_branch: 'main', base_sha: baseSha,
        head_sha: null, reviewed_sha: null, author_family: null, mr_iid: null, mr_url: null,
        start_fails: 3, review_fails: 0, hops: 0, pending_input_json: '[]', updated_at: c.store.now(),
      });
      c.store.putTicket({
        id: 'T-IN-CHILD', title: 'in child', state: 'queued', revision: 1, host: 'local',
        worktree: repo, branch: 'feat/inc', target_branch: 'main', base_sha: baseSha,
        head_sha: null, reviewed_sha: null, author_family: null, mr_iid: null, mr_url: null,
        start_fails: 0, review_fails: 0, hops: 0, pending_input_json: '[]', depends_on_json: JSON.stringify(['T-OUT-FAIL']), updated_at: c.store.now(),
      });
      assert.equal(classifyPlanScope(c, ['T-IN-CHILD']).dead.get('T-IN-CHILD'), 'blocked_by:T-OUT-FAIL');

      c.store.putTicket({
        id: 'T-IN-GRAND', title: 'in grand', state: 'queued', revision: 1, host: 'local',
        worktree: repo, branch: 'feat/ing', target_branch: 'main', base_sha: baseSha,
        head_sha: null, reviewed_sha: null, author_family: null, mr_iid: null, mr_url: null,
        start_fails: 0, review_fails: 0, hops: 0, pending_input_json: '[]', depends_on_json: JSON.stringify(['T-IN-CHILD']), updated_at: c.store.now(),
      });
      assert.equal(classifyPlanScope(c, ['T-IN-GRAND']).dead.get('T-IN-GRAND'), 'blocked_by:T-IN-CHILD');

      const gcOut = path.join(root, 'wt-gc-out');
      fs.mkdirSync(gcOut, { recursive: true });
      c.store.putGc({ ticket_id: 'T-OUT-GC', host: 'local', worktree: gcOut, branch: 'feat/gcout', state: 'ready', reason: null, attempts: 0, updated_at: c.store.now() });
      c.autopilotScope = new Set(['T-PACE']);
      c.cfg.gc.auto_delete = true;
      await syncInflight(c, 'autopilot');
      assert.equal(c.store.listGc().find((g) => g.ticket_id === 'T-OUT-GC')?.state, 'ready', 'autopilot syncInflight must not GC out-of-scope worktree');
      c.autopilotScope = null;

      // Trusted workflow.final_verify_commands is omitted from public snapshot()
      c.cfg.workflow = { ...(c.cfg.workflow ?? { review_mode: 'single', review_executors: [], auto_detect_skills: true, enabled_skills: [], extra_instructions: [], auto_merge: false }), final_verify_commands: [['npm', 'run', 'smoke', '--password', 's3cr3t-pass', 'postgres://u:p@db.local/app']] };
      const snapWf = snapshot(c, []).workflow as unknown as Record<string, unknown>;
      assert.equal('final_verify_commands' in snapWf, false);

      // Dead PID in autopilot_state flips active=false, status='stale'
      c.store.setMetaJson('autopilot_state', {
        owner: 'ap:dead', pid: 99999999, status: 'running',
        started_at: c.store.now(), heartbeat_at: c.store.now(), expires_at: Date.now() + 30_000,
        deadline_at: c.store.now(), ticket_ids: ['T-PACE'], merged_count: 0, parked_count: 0, chain_waiting: 0,
      });
      assert.equal(isExternalAutopilotLive(c.store), false);
      const snapDead = snapshot(c, []);
      assert.equal(snapDead.autopilot?.active, false);
      assert.equal(snapDead.autopilot?.status, 'stale');

      // Live external PID (parent process.ppid if alive) yields syncInflight
      if (process.ppid > 0 && process.ppid !== process.pid) {
        c.store.setMetaJson('autopilot_state', {
          owner: 'ap:ext', pid: process.ppid, status: 'running',
          started_at: c.store.now(), heartbeat_at: c.store.now(), expires_at: Date.now() + 30_000,
          deadline_at: c.store.now(), ticket_ids: ['T-PACE'], merged_count: 1, parked_count: 0, chain_waiting: 2,
        });
        assert.equal(isExternalAutopilotLive(c.store), true);
        const snapLive = snapshot(c, []);
        assert.equal(snapLive.autopilot?.active, true);
        assert.equal(snapLive.autopilot?.chain_waiting, 2);
        await syncInflight(c); // yields without kicking T-PACE
        assert.equal(c.store.getTicket('T-PACE')?.state, 'queued');
      }
    } finally { c.stale = true; c.store.db.close(); }
  } finally {
    if (prevUser === undefined) delete process.env.HUFU_USER_CONFIG; else process.env.HUFU_USER_CONFIG = prevUser;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('autopilot CLI drives domain chained review, scopes ticket_ids, runs trusted final verify, and parks conflicts cleanly', async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hufu-ap-e2e-')));
  const repo = path.join(root, 'repo'), userCfg = path.join(root, 'user.json'), logFile = path.join(root, 'events.json'), verifyMarker = path.join(root, 'final-verified.txt');
  fs.writeFileSync(logFile, '[]');
  fs.mkdirSync(path.join(repo, '.hufu'), { recursive: true });
  git(repo, ['init', '-b', 'main']);
  git(repo, ['config', 'user.email', 'ap@example.com']);
  git(repo, ['config', 'user.name', 'ap']);
  fs.writeFileSync(path.join(repo, '.gitignore'), '.hufu/\n');
  fs.writeFileSync(path.join(repo, 'README.md'), 'line1\n');
  git(repo, ['add', '.']); git(repo, ['commit', '-m', 'init']);
  const baseSha = git(repo, ['rev-parse', 'HEAD']);

  // Create worktrees: old out-of-scope ticket, 2 domain-chained API tickets, 1 independent UI ticket
  const wtOld = path.join(root, 'wt-old'), wtA1 = path.join(root, 'wt-a1'), wtA2 = path.join(root, 'wt-a2'), wtUi = path.join(root, 'wt-ui');
  git(repo, ['worktree', 'add', '-b', 'feat/old', wtOld]);
  fs.writeFileSync(path.join(wtOld, 'old.txt'), 'old\n'); git(wtOld, ['add', 'old.txt']); git(wtOld, ['commit', '-m', 'old']);
  const oldSha = git(wtOld, ['rev-parse', 'HEAD']);
  for (const [wt, br] of [[wtA1, 'feat/a1'], [wtA2, 'feat/a2'], [wtUi, 'feat/ui']] as const) git(repo, ['worktree', 'add', '-b', br, wt]);

  const runnerScript = path.join(root, 'mock-runner.mjs');
  fs.writeFileSync(runnerScript, `
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
const op = process.argv[2];
const req = JSON.parse(fs.readFileSync(process.argv[process.argv.indexOf('--request') + 1], 'utf8'));
if (op === 'start') {
  const prompt = req.prompt_path && fs.existsSync(req.prompt_path) ? fs.readFileSync(req.prompt_path, 'utf8') : '';
  const evs = JSON.parse(fs.readFileSync(${JSON.stringify(logFile)}, 'utf8'));
  evs.push({ ticket_id: req.ticket_id, role: req.role, executor: req.executor, at: Date.now(), prompt });
  fs.writeFileSync(${JSON.stringify(logFile)}, JSON.stringify(evs));
  let obs;
  if (req.role === 'impl') {
    const f = req.ticket_id.toLowerCase() + '.txt';
    fs.writeFileSync(path.join(req.worktree, f), req.ticket_id + '\\n');
    execFileSync('git', ['add', f], { cwd: req.worktree, windowsHide: true });
    execFileSync('git', ['commit', '-m', 'impl ' + req.ticket_id], { cwd: req.worktree, windowsHide: true });
    const sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: req.worktree, encoding: 'utf8', windowsHide: true }).trim();
    obs = { schema_version: 1, dispatch_id: req.dispatch_id, remote: 'dead', kind: 'done', exit_code: 0, head_sha: sha, summary: 'implemented ' + req.ticket_id, usage: { input_tokens: 100, output_tokens: 40 } };
  } else {
    const sumPath = req.receipt_path + '.rev.md';
    fs.writeFileSync(sumPath, 'All interface checks green for ' + req.ticket_id + '\\nVERDICT: PASS\\n');
    obs = { schema_version: 1, dispatch_id: req.dispatch_id, remote: 'dead', kind: 'done', exit_code: 0, summary: 'approved ' + req.ticket_id + '\\nVERDICT: PASS', review: { family: 'xai', head_sha: req.head_sha, verdict: 'pass', summary_path: sumPath }, usage: { input_tokens: 80, output_tokens: 20 } };
  }
  fs.writeFileSync(req.receipt_path, JSON.stringify(obs));
  process.stdout.write(JSON.stringify({ schema_version: 1, dispatch_id: req.dispatch_id, remote: 'alive', kind: 'started' }));
} else {
  const raw = fs.existsSync(req.receipt_path) ? fs.readFileSync(req.receipt_path, 'utf8') : JSON.stringify({ schema_version: 1, dispatch_id: req.dispatch_id, remote: 'dead', kind: 'error' });
  process.stdout.write(raw);
}
`);

  fs.writeFileSync(userCfg, JSON.stringify({
    schema_version: 1,
    trusted_workspaces: [repo],
    runner: {
      command: process.execPath, args: [runnerScript], target_host: 'local',
      coding_executors: ['codex'], review_executors: ['grok-rev'],
      families: { codex: 'openai', 'grok-rev': 'xai' },
      admission: { enabled: false },
    },
    workflow: {
      review_mode: 'single', review_executors: ['grok-rev'], auto_merge: true,
      final_verify_commands: [[process.execPath, '-e', `require('node:fs').writeFileSync(${JSON.stringify(verifyMarker)}, 'ok')`]],
    },
    gc: { auto_delete: true },
  }));

  const prevUser = process.env.HUFU_USER_CONFIG;
  process.env.HUFU_USER_CONFIG = userCfg;
  try {
    const c = openCtx(repo, '');
    try {
      // Out-of-scope ready_to_merge ticket must NOT be merged
      c.store.putTicket({
        id: 'T-OLD', title: 'old campaign', state: 'ready_to_merge', revision: 1, host: 'local',
        worktree: wtOld, branch: 'feat/old', target_branch: 'main', base_sha: baseSha,
        head_sha: oldSha, reviewed_sha: oldSha, author_family: 'openai', mr_iid: null, mr_url: null,
        start_fails: 0, review_fails: 0, hops: 1, pending_input_json: '[]', updated_at: c.store.now(),
      });
      for (const [id, wt, br, grp, files] of [
        ['T-API-1', wtA1, 'feat/a1', 'domain-api', ['t-api-1.txt']],
        ['T-API-2', wtA2, 'feat/a2', 'domain-api', ['t-api-2.txt']],
        ['T-UI-1', wtUi, 'feat/ui', 'domain-ui', ['t-ui-1.txt']],
      ] as const) {
        c.store.putTicket({
          id, title: id, state: 'queued', revision: 1, host: 'local',
          worktree: wt, branch: br, target_branch: 'main', base_sha: baseSha,
          head_sha: null, reviewed_sha: null, author_family: null, mr_iid: null, mr_url: null,
          start_fails: 0, review_fails: 0, hops: 0, pending_input_json: '[]',
          review_group: grp, allowed_files: [...files], updated_at: c.store.now(),
        });
        setKickPending(c, id, undefined, Date.now() + 300);
      }
      c.store.setMetaJson('campaign_plan', { goal: '0.2.12 autopilot e2e', ticket_ids: ['T-API-1', 'T-API-2', 'T-UI-1'] });
    } finally { c.stale = true; c.store.db.close(); }

    const env: NodeJS.ProcessEnv = { ...process.env, HUFU_USER_CONFIG: userCfg };
    delete env.HUFU_DB_PATH;
    const res = await runCli(path.join(process.cwd(), 'dist', 'hooks.mjs'), ['autopilot', '--cwd', repo, '--interval', '250', '--max-minutes', '2'], env);
    assert.equal(res.code, 0, `stdout=${res.stdout}\nstderr=${res.stderr}`);
    assert.match(res.stdout, /【虎符 · 自动推进战报】COMPLETED · 已合 3\/3/);
    // Default notify_mode "milestone": one summary line plus one compact machine line (no parked map).
    const [summaryLine, payloadLine, ...extraLines] = res.stdout.trimEnd().split(/\r?\n/);
    assert.equal(extraLines.length, 0, `milestone prints exactly two lines:\n${res.stdout}`);
    const payload = JSON.parse(payloadLine!) as Record<string, unknown>;
    assert.equal(payload.event, 'autopilot_done');
    assert.deepEqual([payload.outcome, payload.merged, payload.merged_in_run, payload.total, payload.parked_count], ['completed', 3, 3, 3, 0]);
    assert.equal('parked' in payload, false);
    assert.deepEqual(payload.runbook_candidates, []);
    assert.equal(payload.runbook_auto_hits, 0);
    assert.match(res.stderr, /\[hufu-autopilot\] merged=3\/3 active=0 ready=0 parked=0/);
    assert.equal(payload.summary, summaryLine!.replace('【虎符 · 自动推进战报】', ''));
    assert.equal(fs.existsSync(verifyMarker), true, 'trusted final_verify_commands must execute');
    const report = fs.readFileSync(path.join(repo, '.git', 'hufu', 'autopilot-report.md'), 'utf8');
    assert.match(report, /^# 虎符自动推进战报 \(repo\)/);
    assert.doesNotMatch(report, /无人值守晨报/);
    assert.equal(git(repo, ['status', '--porcelain']), '', 'main worktree must remain clean after report');
    assert.equal(fs.existsSync(path.join(repo, 't-api-1.txt')), true);
    assert.equal(fs.existsSync(path.join(repo, 't-api-2.txt')), true);
    assert.equal(fs.existsSync(path.join(repo, 't-ui-1.txt')), true);
    assert.equal(fs.existsSync(path.join(repo, 'old.txt')), false, 'out-of-scope T-OLD must not be merged');

    // Verify T-API-1 reviewed before T-API-2 and T-API-2 received T-API-1's prior_verdict
    const evs = JSON.parse(fs.readFileSync(logFile, 'utf8')) as Array<{ ticket_id: string; role: string; at: number; prompt: string }>;
    const rev1 = evs.findIndex((e) => e.role === 'review' && e.ticket_id === 'T-API-1');
    const rev2 = evs.findIndex((e) => e.role === 'review' && e.ticket_id === 'T-API-2');
    assert.ok(rev1 >= 0 && rev2 > rev1, 'domain-api tickets must review in (wave, id) order');
    assert.match(evs[rev2]!.prompt, /ticket_id: T-API-1/);
    assert.match(evs[rev2]!.prompt, /prior_verdict: grok-rev:pass/);
    assert.match(evs[rev2]!.prompt, /allowed_files: t-api-1\.txt/);

    // Phase 2: Merge conflict + transitive downstream + unarmed draft settle cleanly as PARTIAL_PARKED
    const wtConf = path.join(root, 'wt-conf'), wtDown = path.join(root, 'wt-down'), wtDraft = path.join(root, 'wt-draft');
    const head2 = git(repo, ['rev-parse', 'HEAD']);
    git(repo, ['worktree', 'add', '-b', 'feat/conf', wtConf]);
    fs.writeFileSync(path.join(wtConf, 'README.md'), 'branch-conflict\n');
    git(wtConf, ['add', 'README.md']); git(wtConf, ['commit', '-m', 'conf']);
    const confSha = git(wtConf, ['rev-parse', 'HEAD']);
    const confMb = git(wtConf, ['merge-base', confSha, 'main']);
    // Advance main on README.md so mergeLocal hits a real Git conflict while merge_base check still allows attempting or let's seed bound merge_base to new tip?
    // Wait: approveMergeLocal checks mb.merge_base === bound.merge_base! Let's create a non-overlapping commit on main? No, if main modifies README.md, merge_base stays confMb, AND git merge conflicts!
    fs.writeFileSync(path.join(repo, 'README.md'), 'main-diverged\n');
    git(repo, ['add', 'README.md']); git(repo, ['commit', '-m', 'main diverge']);
    git(repo, ['worktree', 'add', '-b', 'feat/down', wtDown]);
    git(repo, ['worktree', 'add', '-b', 'feat/draft', wtDraft]);

    const store2 = new HufuStore(path.join(repo, '.git', 'hufu', 'hufu.sqlite'));
    try {
      const now = store2.now();
      store2.putTicket({
        id: 'T-CONF', title: 'conflict branch', state: 'ready_to_merge', revision: 1, host: 'local',
        worktree: wtConf, branch: 'feat/conf', target_branch: 'main', base_sha: head2,
        head_sha: confSha, reviewed_sha: confSha, author_family: 'openai', mr_iid: null, mr_url: null,
        start_fails: 0, review_fails: 0, hops: 1, pending_input_json: '[]', updated_at: now,
      });
      store2.insertDispatch({
        dispatch_id: 'D-CONF-REV', ticket_id: 'T-CONF', revision: 1, role: 'review', executor: 'grok-rev',
        family: 'xai', host: 'local', state: 'pass', remote_handle: 'rh-conf', exit_code: 0, error_code: null,
        retry_after_at: null, receipt_path: path.join(root, 'conf.json'), created_at: now, finished_at: now, head_sha: confSha,
      });
      store2.audit('T-CONF', 'review_bound', 'single', 'D-CONF-REV', {
        head_sha: confSha, merge_base: confMb, review_mode: 'single', executors: ['grok-rev'], round_handle: 'rh-conf', target_branch: 'main', tracker_kind: 'local', project: '',
      });
      store2.putTicket({
        id: 'T-DOWN', title: 'downstream of conflict', state: 'queued', revision: 1, host: 'local',
        worktree: wtDown, branch: 'feat/down', target_branch: 'main', base_sha: head2,
        head_sha: null, reviewed_sha: null, author_family: null, mr_iid: null, mr_url: null,
        start_fails: 0, review_fails: 0, hops: 0, pending_input_json: '[]', depends_on_json: JSON.stringify(['T-CONF']), updated_at: now,
      });
      store2.audit('T-DOWN', 'dep_wait', 'T-CONF');
      store2.putTicket({
        id: 'T-DRAFT', title: 'unarmed draft', state: 'queued', revision: 1, host: 'local',
        worktree: wtDraft, branch: 'feat/draft', target_branch: 'main', base_sha: head2,
        head_sha: null, reviewed_sha: null, author_family: null, mr_iid: null, mr_url: null,
        start_fails: 0, review_fails: 0, hops: 0, pending_input_json: '[]', updated_at: now,
      });
    } finally { store2.db.close(); }

    // "verbose" keeps the legacy payload: the human line plus the full parked map.
    const res2 = await runCli(path.join(process.cwd(), 'dist', 'mcp-server.mjs'), ['autopilot', '--cwd', repo, '--tickets', 'T-CONF,T-DOWN,T-DRAFT', '--interval', '250', '--max-minutes', '1', '--notify-mode', 'verbose'], env);
    assert.equal(res2.code, 1, `stdout=${res2.stdout}\nstderr=${res2.stderr}`);
    assert.match(res2.stdout, /PARTIAL_PARKED/);
    assert.match(res2.stdout, /【虎符 · 自动推进战报】/);
    const verbosePayload = JSON.parse(res2.stdout.trimEnd().split(/\r?\n/).at(-1)!) as { outcome: string; parked: Record<string, string> };
    assert.equal(verbosePayload.outcome, 'partial_parked');
    assert.ok(verbosePayload.parked['T-CONF'], 'verbose keeps the parked map in the machine line');
    assert.ok(verbosePayload.parked['T-DRAFT'] && verbosePayload.parked['T-DOWN']);
    assert.equal(git(repo, ['status', '--porcelain']), '', 'merge conflict must abort cleanly leaving main clean');
    const checkStore = new HufuStore(path.join(repo, '.git', 'hufu', 'hufu.sqlite'));
    try {
      assert.equal(checkStore.getTicket('T-CONF')?.state, 'waiting_human');
      assert.ok(checkStore.listOpenCards().some((c) => c.id === 'card:T-CONF:merge_conflict:1'));
    } finally { checkStore.db.close(); }

    // "quiet" prints the compact machine line only: the result of an explicit command, without human prose.
    const res3 = await runCli(path.join(process.cwd(), 'dist', 'mcp-server.mjs'), ['autopilot', '--cwd', repo, '--tickets', 'T-CONF,T-DOWN,T-DRAFT', '--interval', '250', '--max-minutes', '1', '--notify-mode', 'quiet'], env);
    assert.equal(res3.code, 1, `stdout=${res3.stdout}\nstderr=${res3.stderr}`);
    assert.equal(res3.stdout.trimEnd().split(/\r?\n/).length, 1, `quiet prints exactly one line:\n${res3.stdout}`);
    assert.doesNotMatch(res3.stdout, /【虎符/);
    const quietPayload = JSON.parse(res3.stdout.trim()) as { outcome: string; parked_count: number };
    assert.equal(quietPayload.outcome, 'partial_parked');
    assert.equal(quietPayload.parked_count, Object.keys(verbosePayload.parked).length);
  } finally {
    if (prevUser === undefined) delete process.env.HUFU_USER_CONFIG; else process.env.HUFU_USER_CONFIG = prevUser;
    try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch {}
  }
});

test('panel auto-reconnects on token_stale without permanent freeze and renders autopilot overview indicators', async () => {
  const { overviewHTML, rowsOf, translate } = await import('../src/ui/views.ts');
  const panelSrc = fs.readFileSync(path.join(process.cwd(), 'src', 'ui', 'panel.ts'), 'utf8');
  assert.doesNotMatch(panelSrc, /connState\s*===\s*'stale'/, 'panel must never permanently freeze on stale state');
  assert.match(panelSrc, /readServerResource\(\{\s*uri:\s*'ui:\/\/hufu\/panel'\s*\}\)/, 'panel must re-read ui://hufu/panel to refresh _ui_token');

  const snap = {
    repo: 'hufu-agy', target_branch: 'main',
    autopilot: {
      active: true, status: 'running' as const, pid: 4242, started_at: new Date().toISOString(),
      heartbeat_at: new Date().toISOString(), deadline_at: new Date().toISOString(),
      ticket_ids: ['T-1', 'T-2'], merged_count: 1, parked_count: 0, chain_waiting: 1,
    },
    flying: [{ id: 'T-2', title: 'Chained API', state: 'queued', branch: 'feat/2', events: [{ event_type: 'review_group_chain_wait', summary: 'waiting T-1' }] }],
    done: [{ id: 'T-1', title: 'First API', state: 'merged', branch: 'feat/1' }],
  };
  const html = overviewHTML(snap, rowsOf(snap), {
    lang: 'zh', t: (k) => translate('zh', k), showDone: false, guardPinned: false, debtOpen: false,
    briefOpen: false, showRel: false, openTasks: new Set(), docButtons: '', todayLabel: '今日推进',
    controls: '', panorama: null, streamId: null, taskDetailHTML: () => '',
  });
  assert.match(html, /自动推进 · 推进中/);
  assert.match(html, /已合 1\/2 · 同域串审 1/);
  assert.match(html, /串审排队/);

  const htmlLost = overviewHTML(snap, rowsOf(snap), {
    lang: 'zh', t: (k) => translate('zh', k), showDone: false, guardPinned: false, debtOpen: false,
    briefOpen: false, showRel: false, openTasks: new Set(), connLost: true, docButtons: '', todayLabel: '今日推进',
    controls: '', panorama: null, streamId: null, taskDetailHTML: () => '',
  });
  assert.doesNotMatch(htmlLost, /护航推进中/);
  assert.match(htmlLost, /重连核验中/);

  const autopilotSrc = fs.readFileSync(path.join(process.cwd(), 'src', 'autopilot.ts'), 'utf8');
  assert.match(autopilotSrc, /if \(!leaseLost\)\s*\{\s*const tmp = `\$\{reportPath\}\.tmp\.\$\{process\.pid\}`;/);
});

test('autopilot scopes by campaign, refuses the lease on unfinished upstream, and verifies per campaign and branch', async (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hufu-ap-scope-')));
  const dbPath = path.join(dir, 'hufu.sqlite'), userCfg = path.join(dir, 'user.json');
  fs.writeFileSync(userCfg, JSON.stringify({ schema_version: 1, trusted_workspaces: [dir] }));
  const prev = { db: process.env.HUFU_DB_PATH, user: process.env.HUFU_USER_CONFIG };
  process.env.HUFU_DB_PATH = dbPath; process.env.HUFU_USER_CONFIG = userCfg;
  t.after(() => {
    if (prev.db === undefined) delete process.env.HUFU_DB_PATH; else process.env.HUFU_DB_PATH = prev.db;
    if (prev.user === undefined) delete process.env.HUFU_USER_CONFIG; else process.env.HUFU_USER_CONFIG = prev.user;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const c = openCtx(dir, ''), cs = new CampaignStore(c.store, { mainRoot: dir });
  const row = (id: string, extra: Partial<TicketRecord> = {}): TicketRecord => ({
    id, title: id, state: 'queued', revision: 1, host: 'local', worktree: path.join(dir, `wt-${id}`), branch: `feat/${id}`,
    target_branch: 'main', base_sha: 'a'.repeat(40), head_sha: null, reviewed_sha: null, author_family: null,
    mr_iid: null, mr_url: null, start_fails: 0, review_fails: 0, hops: 0, pending_input_json: '[]', updated_at: c.store.now(), ...extra,
  });
  try {
    c.store.putTicket(row('T-A'));
    c.store.putTicket(row('T-B'));
    c.store.putTicket(row('T-C', { depends_on_json: JSON.stringify(['T-A']) }));
    cs.upsertCampaign({ id: 'camp-a', plan: { goal: 'A', ticket_ids: ['T-A'] } });
    cs.upsertCampaign({ id: 'camp-b', plan: { goal: 'B', ticket_ids: ['T-B'] } });
    cs.upsertCampaign({ id: 'camp-c', plan: { goal: 'C', ticket_ids: ['T-C'] } });
    const scopeOf = (campaign: string, allCampaigns = false) => resolveAutopilotScope(c, { tickets: '', campaign, allCampaigns });
    assert.deepEqual(scopeOf(''), { ok: true, ticketIds: ['T-C'] }, '默认只推进主活跃战役');
    assert.deepEqual(scopeOf('camp-a'), { ok: true, ticketIds: ['T-A'] });
    assert.deepEqual(scopeOf('', true), { ok: true, ticketIds: ['T-C', 'T-B', 'T-A'] }, '只有显式 --all-campaigns 才扩大到全部活跃战役');
    assert.deepEqual(scopeOf('nope'), { ok: false, reason: 'unknown_campaign', detail: 'nope' });
    assert.deepEqual(upstreamBlockers(c, ['T-C']), ['T-A'], '范围外仍在推进的上游必须点名');
    assert.deepEqual(upstreamBlockers(c, ['T-A', 'T-B', 'T-C']), [], '范围内上游不算阻塞');
    // 拿租约之前就退出：点名阻塞票，绝不写 autopilot_state 占住唯一租约。
    assert.equal(await runAutopilot(['--cwd', dir, '--campaign', 'camp-c']), 1);
    const after = new HufuStore(dbPath);
    try { assert.equal(after.getMetaJson('autopilot_state'), null, '上游未合入时不得占租约'); } finally { after.db.close(); }
    c.store.putTicket(row('T-A', { state: 'merged' }));
    assert.deepEqual(upstreamBlockers(c, ['T-C']), [], '上游合入后不再阻塞');
    // 终验按 (战役, 目标分支) 分组：A 已全合入不必等 B 泊车，跨分支也不漏验。
    assert.deepEqual(
      finalVerifyGroups([row('X', { campaign_id: 'camp-a' }), row('Y', { campaign_id: 'camp-b' }), row('Z', { campaign_id: 'camp-a', target_branch: 'release/1.0' })]).map((g) => [g.label, g.tickets.map((x) => x.id)]),
      [['camp-a@main', ['X']], ['camp-b@main', ['Y']], ['camp-a@release/1.0', ['Z']]],
    );
    // B 的计划引用了已归属 A 的票：--campaign B 绝不推进它，新表路径只认票的实际战役归属。
    cs.upsertCampaign({ id: 'camp-b', plan: { goal: 'B', ticket_ids: ['T-B', 'T-A'] } });
    assert.deepEqual(scopeOf('camp-b'), { ok: true, ticketIds: ['T-B'] }, '别的战役的票不因被写进本场名单而进入推进范围');
  } finally { c.stale = true; c.store.db.close(); }
});

