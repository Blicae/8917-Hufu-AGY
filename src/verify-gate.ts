import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { HufuEngine } from './engine.ts';
import type { RunResult } from './adapter.ts';
import { buildWorkerEnv, redactCommandArgv, redactInlineDiff, redactSecrets } from './env.ts';
import { fileMatchesAllowed, isSha40, normalizeRepoPath, type GcRecord, type RemoveWorktreeResult, type Sha40, type TicketRecord, type TrackerSnapshot, type VerifyPatchResult, type WorktreeInspection } from './types.ts';
import { normWtKey } from './workspace.ts';

export type EngineAudit = (ticketId: string, event: string, summary: string, dispatchId?: string | null, payload?: unknown) => void;
export const BOOT_ID = crypto.randomBytes(8).toString('hex');

/** 先整段脱敏再截断，避免令牌被 160 字边界切碎后绕过识别，并覆盖 API_KEY 一类键值。 */
export const redactAuditText = (s: string): string => redactInlineDiff(redactSecrets(s).text);
export const clipNote = (s?: string): string | undefined => {
  if (!s) return undefined;
  const t = redactAuditText(s).replace(/\s+/g, ' ').trim();
  return t ? [...t].slice(0, 160).join('') : undefined;
};
export const pay = (base: Record<string, unknown>, note?: string): Record<string, unknown> => {
  const summary = clipNote(note);
  return summary ? { ...base, summary } : base;
};
export function pendingLines(raw: string | null | undefined): string[] {
  try {
    const v = JSON.parse(raw || '[]') as unknown;
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
  } catch { return []; }
}

function gitReadEnv(): NodeJS.ProcessEnv {
  const env = buildWorkerEnv();
  env.GIT_TERMINAL_PROMPT = '0';
  return env;
}

function verifyRunEnv(): NodeJS.ProcessEnv {
  const env = gitReadEnv();
  delete env.HUFU_WORKER;
  delete env.HUFU_DISABLE_HOOKS;
  return env;
}

export type VerifyResult = { ok: true; output: string } | { ok: false; argv: string[]; output: string; code: number | null };

export async function runVerifyCommand(cwd: string, argv: string[], timeoutMs = 60_000): Promise<VerifyResult> {
  const bin = argv[0];
  if (!bin) return { ok: false, argv, output: 'empty argv', code: null };
  try {
    return await new Promise<VerifyResult>((resolve) => {
      const child = spawn(bin, argv.slice(1), {
        cwd, shell: false, windowsHide: true, env: verifyRunEnv(), stdio: ['ignore', 'pipe', 'pipe'],
      });
      const maxBuffer = 1024 * 1024;
      let failure = '';
      const kill = (reason: string) => {
        if (failure) return;
        failure = reason;
        child.kill('SIGKILL');
        child.stdout.destroy();
        child.stderr.destroy();
      };
      const collect = (stream: typeof child.stdout, name: string) => {
        const chunks: Buffer[] = [];
        let size = 0;
        stream.on('data', (chunk: Buffer) => {
          chunks.push(chunk.subarray(0, maxBuffer - size));
          size += chunk.length;
          if (size > maxBuffer) kill(`${name} maxBuffer exceeded`);
        });
        return chunks;
      };
      const stdout = collect(child.stdout, 'stdout'), stderr = collect(child.stderr, 'stderr');
      const ms = Math.max(1, Math.floor(timeoutMs));
      const timer = setTimeout(() => kill(`verify command timed out after ${ms}ms`), ms);
      child.on('error', (err) => { failure ||= err.message; });
      child.once('close', (status) => {
        clearTimeout(timer);
        const output = [Buffer.concat(stdout).toString('utf8'), Buffer.concat(stderr).toString('utf8')].filter(Boolean).join('\n');
        if (!failure && status === 0) { resolve({ ok: true, output }); return; }
        resolve({ ok: false, argv, output: [`exit ${status ?? 'null'}`, output, failure].filter(Boolean).join('\n'), code: status });
      });
    });
  } catch (e) {
    return { ok: false, argv, output: (e as Error).message, code: null };
  }
}

const ERR_LINE_RE = /^\s*(?:✖|FAIL\b|FAILED\b|ERROR\b|AssertionError\b|Error:|SyntaxError:|TypeError:|ReferenceError:|.*\berror TS\d+:)/i;

/** 提取关键报错行与输出尾部，避免前排大量 `✔` 通过用例淹没真正的失败原因。 */
export function summarizeVerifyFailure(output: string): string {
  const safe = redactAuditText(output.slice(-64_000));
  const lines = safe.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const hits = lines.filter((l) => ERR_LINE_RE.test(l)).slice(-8).join(' | ');
  const tail = [...safe.replace(/\s+/g, ' ').trim()].slice(-500).join('');
  const merged = hits && !tail.includes(hits) ? `${hits} || ${tail}` : tail;
  return [...merged].slice(0, 850).join('');
}

const runOneVerify = (t: TicketRecord, argv: string[]) => runVerifyCommand(t.worktree, argv, 120_000);

const VERIFY_CMD_TIMEOUT_MS = 120_000, SHARED_DEPS = ['node_modules', '.venv'] as const;
export const VERIFY_GIT_TIMEOUT_MS = 60_000;
/** verify-patch op 的传输上限：8 条命令 × 120s 加 git 准备/清理余量，须大于远端 worker 自身的总预算。 */
export const VERIFY_PATCH_OP_TIMEOUT_MS = 1_100_000;

/** verifyPatch 的完整回执：`code` / `outside` / `command` 供门禁分流到越界或校验失败反馈。 */
export type VerifyPatchDetail = VerifyPatchResult & { code?: 'scope_violation'; outside?: string[]; allowed_files?: string[]; command?: string[] };
const verifyPatchFail = (summary: string, extra: Record<string, unknown> = {}): VerifyPatchDetail => ({ ok: false, exit_code: 1, summary, ...extra });
const parseJsonObject = (text: string): Record<string, unknown> | null => { try { const v = JSON.parse(text.trim()) as unknown; return v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : null; } catch { return null; } };
const stringList = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : []);
const intOrNull = (v: unknown): number | null => (Number.isInteger(v) ? (v as number) : null);

/** 把 runner op 回执（本地/远端同构 JSON）收敛为校验结果；传输失败一律按未通过处理（fail-closed）。 */
export function verifyPatchResponse(run: RunResult): VerifyPatchDetail {
  const doc = parseJsonObject(run.stdout);
  if (run.timedOut || run.code === null || run.code !== 0 || !doc) return verifyPatchFail(`verify_patch: ${run.timedOut ? 'runner timeout' : (run.stderr || run.stdout || 'runner failed').trim().slice(0, 300)}`);
  return {
    ok: doc.ok === true, exit_code: typeof doc.exit_code === 'number' ? doc.exit_code : doc.ok === true ? 0 : 1,
    summary: typeof doc.summary === 'string' ? doc.summary.slice(0, 850) : '',
    ...(intOrNull(doc.assertions_run) !== null ? { assertions_run: intOrNull(doc.assertions_run) } : {}), ...(intOrNull(doc.assertions_skipped) !== null ? { assertions_skipped: intOrNull(doc.assertions_skipped) } : {}),
    ...(typeof doc.verifier_cleaned === 'boolean' ? { verifier_cleaned: doc.verifier_cleaned } : {}),
    ...(doc.code === 'scope_violation' ? { code: 'scope_violation' as const, outside: stringList(doc.outside), allowed_files: stringList(doc.allowed_files) } : {}),
    ...(Array.isArray(doc.command) ? { command: stringList(doc.command) } : {}),
  };
}

export interface VerifyGitPort {
  git(cwd: string, args: string[]): Promise<{ code: number | null; stdout: string; stderr: string }>;
  linkDeps(worktree: string): Promise<void>;
}

/** 顺序执行校验命令：任一命令非零退出或触发断言计数不变量即判失败，并带回失败命令与用例计数留痕。 */
async function runInvariantCommands(cwd: string, commands: readonly string[][]): Promise<VerifyPatchDetail> {
  let run = 0, skipped = 0, counted = false;
  for (const argv of commands) {
    const hit = await runVerifyCommand(cwd, argv, VERIFY_CMD_TIMEOUT_MS);
    if (!hit.ok) return verifyPatchFail(summarizeVerifyFailure(hit.output), { exit_code: hit.code ?? 1, command: [...argv] });
    const inv = parseTestAssertionInvariant(argv, hit.output);
    if (inv?.fail) return { ok: false, exit_code: 0, summary: inv.fail, assertions_run: inv.run, assertions_skipped: inv.skipped, command: [...argv] };
    if (inv) { run += inv.run; skipped += inv.skipped; counted = true; }
  }
  return { ok: true, exit_code: 0, summary: 'verify_patch: ok', ...(counted ? { assertions_run: run, assertions_skipped: skipped } : {}) };
}

type VerifyGitFn = VerifyGitPort['git'];
const clipGit = (run: { stdout: string; stderr: string }) => (run.stderr || run.stdout).trim().slice(0, 300);

/** 裁判主体：越界 → 建 detached 工作树 → 仅重放白名单补丁 → 执行校验命令；工作树建成时回调登记。 */
async function judgeInCleanRoom(git: VerifyGitFn, port: VerifyGitPort, worktree: string, verifier: string, patch: string, baseSha: Sha40, headSha: Sha40, allowedFiles: readonly string[], commands: readonly string[][], onCreated: () => void): Promise<VerifyPatchDetail> {
  const names = await git(worktree, ['diff', '--no-renames', '--name-only', '-z', `${baseSha}..${headSha}`, '--']);
  if (names.code !== 0) return verifyPatchFail(`verify_patch: diff_read_failed: ${clipGit(names)}`);
  const outside = allowedFiles.length ? names.stdout.split('\0').filter((f) => f && !fileMatchesAllowed(f, allowedFiles)).sort() : [];
  if (outside.length) return verifyPatchFail(`scope_violation: ${outside.slice(0, 20).join(', ')}`, { code: 'scope_violation', outside: outside.slice(0, 100), allowed_files: [...allowedFiles] });
  const common = (await git(worktree, ['rev-parse', '--path-format=absolute', '--git-common-dir'])).stdout.trim();
  if (!path.isAbsolute(common)) return verifyPatchFail('verify_patch: git_common_dir_failed');
  const add = await git(worktree, ['worktree', 'add', '--detach', verifier, baseSha]);
  if (add.code !== 0) return verifyPatchFail(`verify_patch: worktree_add_failed: ${clipGit(add)}`);
  onCreated();
  const diff = await git(worktree, ['diff', '--binary', '--no-renames', '--full-index', `--output=${patch}`, baseSha, headSha, '--', ...allowedFiles]);
  const apply = diff.code !== 0 ? null : fs.statSync(patch).size > 0 ? await git(verifier, ['apply', '--index', '--whitespace=nowarn', patch]) : { code: 0, stdout: '', stderr: '' };
  if (!apply || apply.code !== 0) return verifyPatchFail(`verify_patch: patch_replay_failed: ${clipGit(apply ?? diff)}`);
  await port.linkDeps(verifier);
  return runInvariantCommands(verifier, commands);
}

/** 净室裁判（本地宿主）：先判 `base..head` 全量变更未越界，再基于 baseSha 新建 detached 临时工作树、仅重放白名单补丁并执行校验命令；所有出口都经 finally 物理清理并标记 verifier_cleaned。 */
export async function replayVerifyPatch(port: VerifyGitPort, worktree: string, baseSha: Sha40, headSha: Sha40, allowedFiles: readonly string[], commands: readonly string[][]): Promise<VerifyPatchDetail> {
  const holder = fs.mkdtempSync(path.join(os.tmpdir(), 'hufu-verify-')), verifier = path.join(holder, 'wt'), patch = path.join(holder, 'patch.diff');
  let result: VerifyPatchDetail = verifyPatchFail('verify_patch: diff_read_failed'), created = false;
  try { result = await judgeInCleanRoom((cwd, args) => port.git(cwd, args), port, worktree, verifier, patch, baseSha, headSha, allowedFiles, commands, () => { created = true; }); }
  catch (e) { result = verifyPatchFail(`verify_patch: ${(e as Error).message.slice(0, 300)}`); }
  finally {
    // Windows 上 git worktree remove 不跟随 junction 却会留下链接骨架：先摘共享依赖软链，再移除登记，最后兜底清目录。
    for (const name of SHARED_DEPS) { try { fs.unlinkSync(path.join(verifier, name)); } catch { try { fs.rmdirSync(path.join(verifier, name)); } catch { /* absent */ } } }
    if (created) await port.git(worktree, ['worktree', 'remove', '--force', verifier]).catch(() => null);
    try { fs.rmSync(holder, { recursive: true, force: true }); } catch { /* locked file */ }
    result = { ...result, verifier_cleaned: !fs.existsSync(verifier) };
  }
  return result;
}

const NODE_SUMMARY_RE = /(?:^|\n)\s*(?:ℹ|#)\s*(tests|pass|fail|cancelled|skipped|todo)\s+(\d+)/g;
const PYTEST_SUMMARY_RE = /^=+ (.*?) in [\d.]+s(?: \([^)]*\))? =+\s*$/m;
const VITEST_SUMMARY_RE = /^\s*Tests\s+([^\n]+)$/m, JEST_SUMMARY_RE = /^\s*Tests:\s+([^\n]+)$/m;
const COUNT_RE = /(\d+)\s+(passed|failed|skipped|todo|xfailed|xpassed|errors?|deselected)/g;
const countPairs = (text: string): Record<string, number> => Object.fromEntries([...text.matchAll(COUNT_RE)].map((m) => [m[2]!.replace(/s$/, ''), Number(m[1])]));
const counted = (pairs: Record<string, number>, kinds: readonly string[]) => kinds.reduce((sum, kind) => sum + (pairs[kind] ?? 0), 0);

/** 常见测试运行器（Node --test / pytest / vitest / jest）的用例执行与跳过计数；无法识别返回 null。 */
export function parseTestRunnerCounts(output: string): { run: number; skipped: number } | null {
  const node = Object.fromEntries([...output.matchAll(NODE_SUMMARY_RE)].map((m) => [m[1]!, Number(m[2])]));
  if (node.tests !== undefined) return { run: Math.max(0, node.tests - (node.skipped ?? 0)), skipped: node.skipped ?? 0 };
  const pytest = PYTEST_SUMMARY_RE.exec(output)?.[1];
  if (pytest !== undefined) { const pairs = countPairs(pytest); return { run: counted(pairs, ['passed', 'failed', 'xfailed', 'xpassed', 'error']), skipped: pairs.skipped ?? 0 }; }
  const summary = VITEST_SUMMARY_RE.exec(output)?.[1] ?? JEST_SUMMARY_RE.exec(output)?.[1];
  if (summary !== undefined) { const pairs = countPairs(summary); return { run: counted(pairs, ['passed', 'failed', 'todo']), skipped: pairs.skipped ?? 0 }; }
  return null;
}

const TEST_EXACT_RE = /^--test$/, SCRIPT_LIKE_RE = /[\\/]|\.[cm]?js$|\.ts$/i;
/** node 自身选项里的 `--test` 才算数：脚本路径之后的参数属于脚本（`node scripts/smoke.js --test` 不是测试命令）；选项值（`--require tsx`）不是脚本。 */
const nodeRunsTests = (args: readonly string[]): boolean => {
  for (const a of args) {
    if (TEST_EXACT_RE.test(a)) return true;
    if (!a.startsWith('-') && SCRIPT_LIKE_RE.test(a)) return false;
  }
  return false;
};
/** “明显是测试命令”的判定：node --test、pytest、vitest、jest；tsc / build / loc 等构建命令不在其列。 */
export const isTestCommand = (argv: readonly string[]): boolean => {
  const head = (argv[0] ?? '').replace(/\\/g, '/').split('/').pop()!.toLowerCase();
  return /^(?:pytest|py\.test)\d*(?:\.\d+)*(?:\.exe)?$/.test(head) || /^(?:vitest|jest)(?:\.mjs|\.cjs|\.js|\.ts)?$/.test(head)
    || (/^node(?:\.exe)?$/.test(head) && nodeRunsTests(argv.slice(1)))
    || (/^python\d*(?:\.\d+)?(?:\.exe)?$/.test(head) && argv[1] === '-m' && /^(?:pytest|py\.test)$/.test(argv[2] ?? ''));
};

export interface TestAssertionInvariant { run: number; skipped: number; fail: string | null }
/** P-01 断言执行计数不变量：明显的测试命令必须留下可识别的运行器汇总且确有用例执行，skip 视作未执行证据；返回 null 表示无从判定（非测试命令）。 */
export function parseTestAssertionInvariant(argv: readonly string[], output: string): TestAssertionInvariant | null {
  const counts = parseTestRunnerCounts(output);
  if (!counts) return isTestCommand(argv) ? { run: 0, skipped: 0, fail: 'assertion_invariant: test command exited 0 without any test summary (0 tests ran)' } : null;
  if (counts.run === 0) return { ...counts, fail: 'assertion_invariant: test command executed 0 tests (exit 0 fake green)' };
  if (counts.skipped > 0) return { ...counts, fail: `assertion_invariant: ${counts.skipped} test(s) skipped; every test must execute` };
  return { ...counts, fail: null };
}

type GateHost = Pick<HufuEngine, 'store' | 'adapter' | 'project' | 'trackerKind' | 'allowedIgnored' | 'deadlineMs'>;

export class EngineGates {
  private readonly activeGc = new Set<string>();
  private readonly engine: GateHost;
  private readonly audit: EngineAudit;
  constructor(engine: GateHost, audit: EngineAudit) { this.engine = engine; this.audit = audit; }
  private get store() { return this.engine.store; }
  private get adapter() { return this.engine.adapter; }
  private gitRead(worktree: string, args: string[]): string | null {
    try {
      const res = spawnSync('git', ['-C', worktree, '-c', 'safe.directory=*', ...args], { encoding: 'utf8', shell: false, windowsHide: true, timeout: 10_000, env: gitReadEnv() });
      return res.error || res.status !== 0 ? null : (typeof res.stdout === 'string' ? res.stdout : '');
    } catch { return null; }
  }
  private readHeadSha(worktree: string): string {
    const sha = (this.gitRead(worktree, ['rev-parse', 'HEAD']) ?? '').trim().toLowerCase();
    return isSha40(sha) ? sha : '';
  }
  private diffNames(worktree: string, base: string, head: string): string[] | null {
    const out = this.gitRead(worktree, ['diff', '--no-renames', '--name-only', '-z', `${base}..${head}`]);
    return out == null ? null : out.split('\0').filter((s) => s.length > 0);
  }
  private scopeHit(t: TicketRecord, headHint?: string | null): { outside: string[]; allowed: string[]; base: string; head: string } | { unread: true; base: string; head: string } | null {
    const allowed = t.allowed_files ?? [];
    // 同步 diff 只认本机工作树；远端越界由 blockOnVerify 的 verifyPatch 判定。
    if (!allowed.length || t.host !== 'local' || !t.worktree || !fs.existsSync(t.worktree) || !fs.existsSync(path.join(t.worktree, '.git'))) return null;
    const base = typeof t.base_sha === 'string' ? t.base_sha.trim().toLowerCase() : '';
    if (!isSha40(base)) return null;
    const hinted = typeof headHint === 'string' ? headHint.trim().toLowerCase() : '', stored = isSha40(t.head_sha) ? t.head_sha : '';
    const head = isSha40(hinted) ? hinted : (stored || this.readHeadSha(t.worktree));
    if (!head) return { unread: true, base, head: '' };
    if (head === base) return null;
    const files = this.diffNames(t.worktree, base, head);
    if (!files) return { unread: true, base, head };
    const outside = files.filter((f) => !fileMatchesAllowed(f, allowed)).map((f) => normalizeRepoPath(f) ?? f).sort();
    return outside.length ? { outside, allowed, base, head } : null;
  }
  private gateFailedHopSet(id: string, rev: number): Set<number> {
    const hops = new Set<number>();
    const rows = this.store.db.prepare(`SELECT payload_json FROM audit_log WHERE ticket_id=? AND event_type IN ('scope_violation','verify_failed')`).all(id) as Array<{ payload_json: string }>;
    for (const r of rows) {
      try {
        const p = JSON.parse(r.payload_json) as { revision?: unknown; hop?: unknown };
        if (p.revision === rev && typeof p.hop === 'number' && p.hop >= 1) hops.add(p.hop);
      } catch {}
    }
    return hops;
  }
  private parkOnGateCap(cur: TicketRecord, rev: number, title: string, detail: string): boolean {
    const set = this.gateFailedHopSet(cur.id, rev);
    if (cur.hops >= 1) set.add(cur.hops);
    if (set.size < 3) return false;
    cur.state = 'waiting_human';
    this.store.saveTicket(cur);
    const body = `${detail}\n\n本轮编码已连续 ${set.size} 次未通过进审门禁（最多允许 2 轮自动返修），已暂停自动重跑以防空转。\n可用动作：retry_impl 继续返修；stop 终止。`;
    this.store.db.prepare(`INSERT OR IGNORE INTO cards(id,ticket_id,expected_revision,kind,title,body,options_json,decision,decided_at) VALUES(?,?,?,?,?,?,?,?,?)`)
      .run(`card:${cur.id}:gate_cap:${rev}`, cur.id, rev, 'ask', title, body, JSON.stringify(['retry_impl', 'stop']), null, null);
    return true;
  }
  private noteScopeViolation(id: string, rev: number, hit: { outside: string[]; allowed: string[]; base: string; head: string }): void {
    const shown = hit.outside.slice(0, 20), more = hit.outside.length > shown.length ? ` 等 ${hit.outside.length} 个文件` : '';
    const line = redactAuditText(`scope_violation: 改动超出 allowed_files。越界: ${shown.join(', ')}${more}。允许: ${hit.allowed.join(', ')}。请把改动收回允许路径并重新提交后再进入审查。`);
    this.store.tx(() => {
      const cur = this.store.getTicket(id);
      if (!cur || cur.revision !== rev || (cur.state !== 'queued' && cur.state !== 'launching' && cur.state !== 'running')) return;
      cur.pending_input_json = JSON.stringify([...pendingLines(cur.pending_input_json).filter((x) => !x.startsWith('scope_violation:')), line]);
      this.audit(id, 'scope_violation', String(hit.outside.length), null, { outside: hit.outside.slice(0, 100), allowed_files: hit.allowed, base_sha: hit.base, head_sha: hit.head, revision: rev, hop: cur.hops });
      if (!this.parkOnGateCap(cur, rev, '门禁越界已达返修上限', line)) { cur.state = 'queued'; this.store.saveTicket(cur); }
    });
  }
  private noteScopeUnread(id: string, rev: number, base: string, head: string): void {
    this.store.tx(() => {
      const cur = this.store.getTicket(id);
      if (!cur || cur.revision !== rev || (cur.state !== 'queued' && cur.state !== 'launching' && cur.state !== 'running')) return;
      const prev = this.store.db.prepare(`SELECT payload_json FROM audit_log WHERE ticket_id=? AND event_type='scope_unread' ORDER BY seq DESC LIMIT 1`).get(id) as { payload_json: string } | undefined;
      if (prev) { try { const p = JSON.parse(prev.payload_json) as { base_sha?: string; head_sha?: string }; if (p.base_sha === base && p.head_sha === head) return; } catch {} }
      this.audit(id, 'scope_unread', 'diff_read_failed', null, { base_sha: base, head_sha: head });
    });
  }
  guardScopeAfterImpl(id: string, headHint?: string | null): void {
    const t = this.store.getTicket(id);
    if (!t || (t.state !== 'queued' && t.state !== 'launching' && t.state !== 'running')) return;
    const hit = this.scopeHit(t, headHint);
    if (hit) { if ('unread' in hit) this.noteScopeUnread(id, t.revision, hit.base, hit.head); else this.noteScopeViolation(id, t.revision, hit); }
  }
  private verifyLockKey(id: string): string { return `verify_lock:${id}`; }
  verifyLockActive(id: string): boolean { return this.store.isProcessLockLive(this.store.getMetaJson(this.verifyLockKey(id))); }
  lockVerifyCancelUncertain(cur: TicketRecord): void {
    const rev = cur.revision;
    cur.state = 'cancel_uncertain'; this.store.saveTicket(cur);
    this.store.db.prepare(`INSERT OR IGNORE INTO cards(id,ticket_id,expected_revision,kind,title,body,options_json,decision,decided_at) VALUES(?,?,?,?,?,?,?,?,?)`)
      .run(`card:${cur.id}:verify_cu:${rev}`, cur.id, rev, 'cancel_uncertain', '校验停票待确认', '', JSON.stringify(['confirmed_dead', 'confirmed_dead_stop']), null, null);
    this.audit(cur.id, 'cancel_uncertain', 'verify_lock_active');
  }
  /** 事务内确认票据可进审并登记跨进程校验占位；提交后方可在事务外运行校验命令。 */
  private currentVerifyTicket(t: TicketRecord, rev: number): TicketRecord | null {
    const cur = this.store.getTicket(t.id);
    if (!cur || cur.revision !== rev || cur.state !== 'queued' || cur.hops !== t.hops
      || cur.worktree !== t.worktree || cur.host !== t.host || cur.base_sha !== t.base_sha
      || cur.branch !== t.branch || cur.target_branch !== t.target_branch || cur.mr_iid !== t.mr_iid || cur.mr_url !== t.mr_url
      || this.store.isStopIntentLive(t.id) || this.store.isWorktreeProtected(cur.worktree, cur.host)) return null;
    return cur;
  }

  reviewCandidate(t: TicketRecord, rev: number): TicketRecord | null {
    return this.verifyLockActive(t.id) ? null : this.currentVerifyTicket(t, rev);
  }

  /** 事务内校验票据并续约占位，提交后才启动校验进程。 */
  private claimVerifySlot(t: TicketRecord, rev: number, owner: string): TicketRecord | null {
    return this.store.tx(() => {
      const cur = this.currentVerifyTicket(t, rev);
      if (!cur) return null;
      const key = this.verifyLockKey(t.id);
      const existing = this.store.getMetaJson<{ owner?: unknown }>(key);
      if (this.store.isProcessLockLive(existing) && existing?.owner !== owner) return null;
      this.store.setMetaJson(key, { owner, pid: process.pid, rev, expires_at: Date.now() + 150_000 });
      return cur;
    });
  }
  /** 事务内确认票据仍可进审。通过后调用方才能在事务外启动 git 或校验进程。 */
  claimQueued(id: string, rev: number): TicketRecord | null {
    return this.store.tx(() => {
      const cur = this.store.getTicket(id);
      if (!cur || cur.revision !== rev || cur.state !== 'queued' || this.store.isStopIntentLive(id) || this.store.isWorktreeProtected(cur.worktree, cur.host) || this.verifyLockActive(id)) return null;
      if (pendingLines(cur.pending_input_json).some((x) => x.startsWith('clean_commit_nudge:'))) return null;
      return cur;
    });
  }
  blockOnScope(t: TicketRecord, rev: number, headHint?: string | null): 'scope_violation' | 'scope_unread' | 'stale_or_busy' | null {
    const live = this.claimQueued(t.id, rev);
    if (!live) return 'stale_or_busy';
    const hit = this.scopeHit(live, headHint);
    if (!hit) return null;
    if ('unread' in hit) { this.noteScopeUnread(t.id, rev, hit.base, hit.head); return 'scope_unread'; }
    this.noteScopeViolation(t.id, rev, hit);
    return 'scope_violation';
  }
  private noteVerifyFailed(t: TicketRecord, rev: number, argv: string[], output: string, trace: Record<string, unknown> = {}): boolean {
    const safeCmd = redactCommandArgv(argv);
    const clipped = summarizeVerifyFailure(output);
    const line = redactAuditText(`verify_failed: ${JSON.stringify(safeCmd)} :: ${clipped}`);
    return this.store.tx(() => {
      const cur = this.currentVerifyTicket(t, rev);
      if (!cur) return false;
      const arr = pendingLines(cur.pending_input_json).filter((x) => !x.startsWith('verify_failed:'));
      arr.push(line);
      cur.pending_input_json = JSON.stringify(arr);
      this.audit(t.id, 'verify_failed', safeCmd[0] ?? 'verify', null, pay({ command: safeCmd, revision: rev, hop: cur.hops, ...trace }, clipped));
      if (!this.parkOnGateCap(cur, rev, '校验命令已达返修上限', line)) { cur.state = 'queued'; this.store.saveTicket(cur); }
      return true;
    });
  }
  /** 命令全部通过后复核：占位仍归本次、工作树干净且 HEAD 未动、票据仍可进审。 */
  private async verifySettled(t: TicketRecord, rev: number, headSha: string, owner: string): Promise<null | 'stale_or_busy'> {
    if (!this.currentVerifyTicket(t, rev)) return 'stale_or_busy';
    const inspected = await this.adapter.inspectWorktree(t.host, t.worktree).catch(() => null);
    const lock = this.store.getMetaJson<{ owner?: string }>(this.verifyLockKey(t.id));
    return lock?.owner === owner && inspected?.clean && inspected.head_sha === headSha && this.currentVerifyTicket(t, rev) ? null : 'stale_or_busy';
  }
  /** 净室/远端补丁重放：越界走 scope_violation 返修，断言计数不变量与命令失败走 verify_failed 并留下计数审计。 */
  private async verifyPatchGate(t: TicketRecord, rev: number, headSha: string, cmds: string[][], owner: string): Promise<'scope_violation' | 'verify_failed' | 'stale_or_busy' | 'no_result' | null> {
    const live = this.claimVerifySlot(t, rev, owner);
    if (!live) return 'stale_or_busy';
    // 重放与远端 op 是一次长调用：校验锁周期续约，停票期间仍能看见校验在进行。
    const renew = setInterval(() => { this.claimVerifySlot(t, rev, owner); }, 60_000);
    let patch: VerifyPatchResult | null;
    try { patch = await this.adapter.verifyPatch!(live.host, live.worktree, live.base_sha, headSha, live.allowed_files ?? [], live.verify_commands ?? cmds).catch((e): VerifyPatchDetail => verifyPatchFail(`verify_patch: ${(e as Error).message}`)); }
    finally { clearInterval(renew); }
    if (this.store.getMetaJson<{ owner?: string }>(this.verifyLockKey(t.id))?.owner !== owner) return 'stale_or_busy';
    if (!patch) return 'no_result';
    const detail = patch as VerifyPatchDetail;
    if (detail.code === 'scope_violation') {
      this.noteScopeViolation(t.id, rev, { outside: detail.outside ?? [], allowed: detail.allowed_files ?? live.allowed_files ?? [], base: live.base_sha, head: headSha });
      return 'scope_violation';
    }
    if (!detail.ok) {
      if (this.engine.deadlineMs && Date.now() >= this.engine.deadlineMs) return 'stale_or_busy';
      const trace = detail.assertions_run !== undefined || detail.assertions_skipped !== undefined ? { assertions_run: detail.assertions_run ?? null, assertions_skipped: detail.assertions_skipped ?? null } : {};
      return this.noteVerifyFailed(t, rev, detail.command ?? cmds[0] ?? [], detail.summary, trace) ? 'verify_failed' : 'stale_or_busy';
    }
    return this.verifySettled(t, rev, headSha, owner);
  }
  /** 每条命令续约校验锁，停票看见校验锁时转入 cancel_uncertain。adapter 提供 verifyPatch 时走净室/远端重放；远端旧 stub 未提供时平滑退化。 */
  async blockOnVerify(t: TicketRecord, rev: number, headSha: string): Promise<'verify_failed' | 'scope_violation' | 'stale_or_busy' | null> {
    const cmds = t.verify_commands ?? [];
    if (!cmds.length || !t.worktree || (t.host !== 'local' && !this.adapter.verifyPatch) || (!this.adapter.verifyPatch && !fs.existsSync(t.worktree))) return null;
    const owner = `${process.pid}:${BOOT_ID}:${crypto.randomBytes(4).toString('hex')}`;
    try {
      if (this.adapter.verifyPatch) {
        const judged = await this.verifyPatchGate(t, rev, headSha, cmds, owner);
        if (judged !== 'no_result') return judged;
        if (t.host !== 'local') return this.noteVerifyFailed(t, rev, cmds[0] ?? [], 'verify_patch: remote runner returned no result') ? 'verify_failed' : 'stale_or_busy';
      }
      for (let i = 0; i < cmds.length; i++) {
        const rem = this.engine.deadlineMs ? this.engine.deadlineMs - Date.now() : 120_000;
        if (rem <= 0) return 'stale_or_busy';
        const live = this.claimVerifySlot(t, rev, owner);
        if (!live || !fs.existsSync(live.worktree)) return 'stale_or_busy';
        const argv = live.verify_commands?.[i] ?? cmds[i];
        if (!argv) continue;
        const hit = await runVerifyCommand(live.worktree, argv, Math.min(120_000, rem));
        if (this.store.getMetaJson<{ owner?: string }>(this.verifyLockKey(t.id))?.owner !== owner) return 'stale_or_busy';
        if (hit.ok) continue;
        if (this.engine.deadlineMs && Date.now() >= this.engine.deadlineMs) return 'stale_or_busy';
        return this.noteVerifyFailed(t, rev, hit.argv, hit.output) ? 'verify_failed' : 'stale_or_busy';
      }
      // 必须 await：否则 finally 会先于尾检落定释放校验锁，尾检读不到占位而误判 stale_or_busy。
      return await this.verifySettled(t, rev, headSha, owner);
    } finally {
      this.store.releaseMetaLock(this.verifyLockKey(t.id), owner);
    }
  }

  private gcOwner(): string { return `${process.pid}:${BOOT_ID}:${new Date().toISOString()}`; }
  private gcLockStale(owner: unknown, now = Date.now(), ticketId?: string): boolean {
    if (typeof owner !== 'string') return true;
    const m = owner.match(/^(\d+):([0-9a-fA-F]+):(.+)$/);
    if (!m?.[1] || !m[2] || !m[3]) return true;
    const pid = Number(m[1]);
    const ts = Date.parse(m[3]);
    if (!Number.isInteger(pid) || pid <= 0 || !Number.isFinite(ts)) return true;
    if (ticketId && pid === process.pid && m[2] === BOOT_ID && this.activeGc.has(ticketId)) return false;
    if (now - ts > 10 * 60 * 1000) return true;
    try { process.kill(pid, 0); return false; } catch (e) { return (e as NodeJS.ErrnoException).code === 'ESRCH'; }
  }
  releaseStaleGcLocks(scope?: ReadonlySet<string>): void {
    const rows = this.store.db.prepare(`SELECT ticket_id FROM gc_queue WHERE state='running'`).all() as Array<{ ticket_id: string }>;
    for (const row of rows) {
      if (scope && !scope.has(row.ticket_id)) continue;
      const owner = this.store.getMetaJson<string>(`gc_lock:${row.ticket_id}`);
      if (!this.gcLockStale(owner, Date.now(), row.ticket_id)) continue;
      this.store.tx(() => {
        const curOwner = this.store.getMetaJson<string>(`gc_lock:${row.ticket_id}`);
        if (curOwner !== owner) return;
        this.store.db.prepare(`UPDATE gc_queue SET state='deferred', reason='boot_reconcile', updated_at=? WHERE ticket_id=? AND state='running'`).run(this.store.now(), row.ticket_id);
        this.store.db.prepare(`DELETE FROM meta WHERE key=?`).run(`gc_lock:${row.ticket_id}`);
      });
    }
  }
  async approveMerge(id: string, exp?: { revision?: number; sha?: string }, guard?: () => boolean): Promise<{ ok: boolean; reason?: string }> {
    if (this.store.isStopIntentLive(id)) return { ok: false, reason: 'stopping' };
    const t = this.store.getTicket(id);
    if (!t || t.state !== 'ready_to_merge' || !isSha40(t.reviewed_sha)) return { ok: false, reason: 'not_ready' };
    if (await this.isLocalMode(t)) {
      if ((exp?.revision !== undefined && t.revision !== exp.revision) || (exp?.sha && t.reviewed_sha !== exp.sha)) return { ok: false, reason: 'stale_view' };
      return this.approveMergeLocal(id, t.revision, t.reviewed_sha, guard);
    }
    if (t.mr_iid == null) return { ok: false, reason: 'not_ready' };
    if ((exp?.revision !== undefined && t.revision !== exp.revision) || (exp?.sha && t.reviewed_sha !== exp.sha)) return { ok: false, reason: 'stale_view' };
    const expectedRev = t.revision, expectedSha = t.reviewed_sha;
    const iid = t.mr_iid;
    const inspectMr = () => this.adapter.probeTracker(this.engine.project, iid);
    const blockedBy = (tr: TrackerSnapshot): string | null => {
      if (tr.state !== 'opened') return 'mr_state';
      if (tr.ci_state !== 'success' || tr.ci_head_sha !== expectedSha) return 'ci';
      if (tr.target_branch && tr.target_branch !== t.target_branch) return 'target_branch';
      if (!isSha40(tr.target_tip)) return 'merge_base';
      return tr.source_sha !== expectedSha ? 'source_sha' : null;
    };
    const insp = await this.adapter.inspectWorktree(t.host, t.worktree), tr = await inspectMr();
    if (insp.head_sha !== expectedSha) return { ok: false, reason: 'head' };
    const reason = blockedBy(tr);
    if (reason) return { ok: false, reason };
    const bound = this.store.lastPayload(id, 'review_bound');
    if (typeof bound?.target_branch === 'string' && bound.target_branch && (bound.target_branch !== t.target_branch || (tr.target_branch && bound.target_branch !== tr.target_branch))) return { ok: false, reason: 'target_branch' };
    if (!bound || !isSha40(bound.merge_base)) return { ok: false, reason: 'merge_base' };
    if (guard && !guard()) return { ok: false, reason: 'auth_revoked' };
    return this.runClaimedMerge(id, expectedRev, expectedSha, async () => {
      const latest = await inspectMr();
      const reason = blockedBy(latest);
      if (reason) return { merged: false, error: reason };
      if (!isSha40(latest.target_tip) || !(await this.mergeBaseAllows(t, bound.merge_base, expectedSha, latest.target_tip))) return { merged: false, error: 'merge_base' };
      return this.adapter.mergeMr ? await this.adapter.mergeMr(this.engine.project, iid, expectedSha, guard) : { merged: false, error: 'mergeMr_unsupported' };
    });
  }
  /** 8 条铁谓词按序编排并占住工作树锁；1–5 不过则不调用 removeWorktreeSafe。 */
  async gcWorktree(id: string, exp?: { worktree?: string; healMissingOnly?: boolean }, guard?: () => boolean | string[]): Promise<GcRecord> {
    const t = this.store.getTicket(id)!;
    if (exp?.worktree && normWtKey(t.worktree) !== normWtKey(exp.worktree)) return { ticket_id: id, host: t.host, worktree: t.worktree, branch: t.branch, state: 'blocked', reason: 'stale_view', attempts: 0, updated_at: this.store.now() };
    const healMissingOnly = exp?.healMissingOnly === true;
    const g0 = healMissingOnly ? true : (guard ? guard() : true);
    if (g0 === false) return { ticket_id: id, host: t.host, worktree: t.worktree, branch: t.branch, state: 'ready', reason: 'auth_revoked', attempts: 0, updated_at: this.store.now() };
    const allow0 = Array.isArray(g0) ? g0 : [...this.engine.allowedIgnored];
    let prevGc: { state: GcRecord['state']; reason: string | null } = { state: 'ready', reason: null };
    const lockOwner = this.gcOwner();
    const locked = this.store.tx(() => {
      const cur = this.store.getTicket(id)!;
      if (cur.state !== 'merged') return 'not_merged';
      const curGc = this.store.db.prepare(`SELECT state, reason FROM gc_queue WHERE ticket_id=?`).get(id) as { state?: string; reason?: string | null } | undefined;
      if (curGc?.state === 'done') return 'already_done';
      prevGc = { state: (curGc?.state && curGc.state !== 'running' ? curGc.state : 'ready') as GcRecord['state'], reason: curGc?.reason ?? null };
      if (curGc?.state === 'running' || this.store.isWorktreeProtected(cur.worktree, cur.host)) return 'worktree_busy';
      this.store.patchGc(id, 'running', null);
      this.store.setMetaJson(`gc_lock:${id}`, lockOwner);
      return null;
    });
    if (locked === 'already_done') return this.store.db.prepare(`SELECT * FROM gc_queue WHERE ticket_id=?`).get(id) as unknown as GcRecord;
    if (locked === 'worktree_busy') return { ticket_id: id, host: t.host, worktree: t.worktree, branch: t.branch, state: 'blocked', reason: 'worktree_busy', attempts: 0, updated_at: this.store.now() };
    if (locked) {
      if (healMissingOnly) return (this.store.db.prepare(`SELECT * FROM gc_queue WHERE ticket_id=?`).get(id) as unknown as GcRecord | undefined) ?? { ticket_id: id, host: t.host, worktree: t.worktree, branch: t.branch, state: prevGc.state, reason: locked, attempts: 0, updated_at: this.store.now() };
      return this.store.patchGc(id, 'blocked', locked);
    }
    this.activeGc.add(id);
    const releaseLockPatch = (state: GcRecord['state'], reason: string | null, extra?: () => void): GcRecord => {
      return this.store.tx(() => {
        if (this.store.getMetaJson<string>(`gc_lock:${id}`) !== lockOwner) {
          return (this.store.db.prepare(`SELECT * FROM gc_queue WHERE ticket_id=?`).get(id) as unknown as GcRecord | undefined)
            ?? { ticket_id: id, host: t.host, worktree: t.worktree, branch: t.branch, state: 'blocked', reason: 'stale_lock', attempts: 0, updated_at: this.store.now() };
        }
        extra?.();
        this.store.db.prepare(`DELETE FROM meta WHERE key=?`).run(`gc_lock:${id}`);
        return this.store.patchGc(id, state, reason);
      });
    };
    const persistDrop = (pd: { common: string; branch: string; head: Sha40 }) => {
      this.store.tx(() => { if (this.store.getMetaJson<string>(`gc_lock:${id}`) === lockOwner) this.store.setMetaJson(`gc_drop:${id}`, pd); });
    };
    const finishRm = (rm: RemoveWorktreeResult): GcRecord => {
      return releaseLockPatch(
        rm.deferred ? 'deferred' : rm.error === 'auth_revoked' ? 'ready' : rm.removed ? 'done' : 'blocked',
        rm.deferred ? (rm.error ?? 'deferred') : rm.error === 'auth_revoked' ? 'auth_revoked' : rm.removed ? null : (rm.error ?? 'remove_failed'),
        () => {
          if (!rm.removed && rm.pending_drop) persistDrop(rm.pending_drop);
          else this.store.db.prepare('DELETE FROM meta WHERE key=?').run(`gc_drop:${id}`);
          if (rm.removed) this.store.db.prepare(`UPDATE cards SET decision='self_healed', decided_at=? WHERE ticket_id=? AND kind='gc_blocked' AND decision IS NULL`).run(this.store.now(), id);
        },
      );
    };
    const healMissing = (): GcRecord => {
      return releaseLockPatch('done', 'self_healed_missing_worktree', () => {
        this.store.db.prepare('DELETE FROM meta WHERE key=?').run(`gc_drop:${id}`);
        this.store.db.prepare(`UPDATE cards SET decision='self_healed', decided_at=? WHERE ticket_id=? AND kind='gc_blocked' AND decision IS NULL`).run(this.store.now(), id);
        this.audit(id, 'gc_self_healed', t.worktree);
      });
    };
    try {
      const local = await this.isLocalMode(t);
      if (!healMissingOnly && t.host === 'local' && isSha40(t.reviewed_sha) && (this.adapter.hasPendingDrop?.(t.worktree, t.branch, t.reviewed_sha) || this.restoreGcDrop(t))) {
        const dropCommon = this.store.getMetaJson<{ common?: string }>(`gc_drop:${id}`)?.common;
        if (!dropCommon) return releaseLockPatch('blocked', 'not_ancestor');
        const checkDir = path.dirname(dropCommon);
        if (local) {
          if (!this.adapter.isAncestor || !(await this.adapter.isAncestor(t.host, checkDir, t.reviewed_sha, t.target_branch))) return releaseLockPatch('blocked', 'not_ancestor');
        } else {
          const tr = t.mr_iid == null ? null : await this.adapter.probeTracker(this.engine.project, t.mr_iid);
          if (!tr || tr.state !== 'merged') return releaseLockPatch('blocked', 'mr_state');
          const anc = tr.target_tip ? await this.adapter.checkMergeBase?.(t.host, checkDir, t.reviewed_sha, tr.target_tip, t.mr_iid ?? undefined) : undefined;
          if (!(tr.source_sha === t.reviewed_sha || anc?.mr_head_contains === true)) return releaseLockPatch('blocked', 'not_ancestor');
        }
        const g1 = guard ? guard() : true;
        if (g1 === false) return releaseLockPatch('deferred', 'auth_revoked');
        return finishRm(await this.adapter.removeWorktreeSafe(t.host, t.worktree, t.branch, t.reviewed_sha, Array.isArray(g1) ? g1 : allow0, guard, persistDrop));
      }
      const insp = await this.adapter.inspectWorktree(t.host, t.worktree, allow0);
      if (insp.missing === true) {
        const mergeEv = this.store.db.prepare(`SELECT seq, event_type, summary, payload_json FROM audit_log WHERE ticket_id=? AND event_type IN ('merged','reconcile_merge','reconcile_indirect_merge','reconcile_manual','manual_close') ORDER BY seq DESC LIMIT 1`).get(id) as { seq: number; event_type: string; summary: string; payload_json: string } | undefined;
        const maxWorkSeq = (this.store.db.prepare(`SELECT COALESCE(MAX(seq), 0) AS s FROM audit_log WHERE ticket_id=? AND event_type IN ('upsert','append','impl_done','review_bound')`).get(id) as { s: number }).s;
        let manualMerged = false;
        if (mergeEv && mergeEv.seq > maxWorkSeq && mergeEv.summary !== 'manual_close') {
          try {
            const p = JSON.parse(mergeEv.payload_json || '{}') as { revision?: number; sha?: string | null; merged?: boolean };
            const revOk = p.revision === undefined || p.revision === t.revision;
            const shaOk = !p.sha || !(t.reviewed_sha || t.head_sha) || p.sha === (t.reviewed_sha || t.head_sha);
            const evOk = mergeEv.event_type === 'reconcile_indirect_merge' || mergeEv.event_type === 'reconcile_merge' || mergeEv.event_type === 'merged' || p.merged === true || (mergeEv.event_type === 'reconcile_manual' && mergeEv.summary !== 'manual_close');
            manualMerged = revOk && shaOk && p.merged !== false && evOk;
          } catch { manualMerged = false; }
        }
        if (manualMerged) return healMissing();
        if (local) {
          const brSha = await this.adapter.resolveRef?.(t.host, t.worktree, `refs/heads/${t.branch}`).catch(() => null);
          const ancSha = brSha ?? t.reviewed_sha ?? t.head_sha;
          if (!brSha || (isSha40(ancSha) && await this.adapter.isAncestor?.(t.host, t.worktree, ancSha, t.target_branch))) {
            return healMissing();
          }
        } else {
          const tr = t.mr_iid == null ? null : await this.adapter.probeTracker(this.engine.project, t.mr_iid).catch(() => null);
          const chkSha = t.reviewed_sha ?? t.head_sha;
          const isMerged = tr?.state === 'merged' || (isSha40(chkSha) && await this.adapter.isAncestor?.(t.host, t.worktree, chkSha, t.target_branch).catch(() => false));
          if (isMerged) return healMissing();
        }
        return releaseLockPatch('blocked', 'missing_worktree');
      }
      if (healMissingOnly) return releaseLockPatch(prevGc.state, prevGc.reason);
      const plan = await this.gcRemovalPlan(t, insp, allow0, local, guard);
      if (plan.reason) return releaseLockPatch(plan.reason === 'auth_revoked' ? 'ready' : 'blocked', plan.reason);
      return finishRm(await this.adapter.removeWorktreeSafe(t.host, t.worktree, t.branch, t.reviewed_sha!, plan.allow1, guard, persistDrop));
    } catch (e) { return releaseLockPatch('blocked', (e as Error).message); }
    finally { this.activeGc.delete(id); }
  }
  restoreGcDrop(t: TicketRecord): boolean {
    const saved = this.store.getMetaJson<{ common?: string; branch?: string; head?: string }>(`gc_drop:${t.id}`);
    if (!saved?.common || saved.branch !== t.branch || !isSha40(saved.head) || (t.reviewed_sha && saved.head !== t.reviewed_sha)) return false;
    this.adapter.restorePendingDrop?.(t.worktree, { common: saved.common, branch: saved.branch, head: saved.head });
    return Boolean(this.adapter.hasPendingDrop?.(t.worktree, t.branch, t.reviewed_sha ?? undefined));
  }
  async isLocalMode(t: TicketRecord): Promise<boolean> {
    if (this.engine.trackerKind === 'local') return t.mr_iid == null;
    if (this.engine.trackerKind === 'auto' && t.mr_iid == null && !this.engine.project) {
      return (await this.adapter.detectTracker?.(t.worktree).catch(() => null)) === 'local';
    }
    return false;
  }
  // Read the target under the merge claim so a sibling merge cannot stale the comparison.
  private async mergeBaseAllows(t: TicketRecord, base: unknown, head: Sha40, tip: Sha40): Promise<boolean> {
    const mb = await this.adapter.checkMergeBase?.(t.host, t.worktree, head, tip, t.mr_iid ?? undefined).catch(() => null);
    if (!mb || !isSha40(mb.merge_base)) return false;
    if (base == null || mb.merge_base === base) return true;
    if (!isSha40(base) || !isSha40(tip) || !this.adapter.isAncestor || !this.adapter.changedFilesOverlap) return false;
    if (!(await this.adapter.isAncestor(t.host, t.worktree, base, tip).catch(() => false))) return false;
    return (await this.adapter.changedFilesOverlap(t.host, t.worktree, base, head, tip).catch(() => null)) === false;
  }
  private async approveMergeLocal(id: string, expectedRev: number, expectedSha: string, guard?: () => boolean): Promise<{ ok: boolean; reason?: string }> {
    const t = this.store.getTicket(id);
    if (!t || t.state !== 'ready_to_merge' || t.revision !== expectedRev || t.reviewed_sha !== expectedSha) return { ok: false, reason: 'stale_view' };
    const insp = await this.adapter.inspectWorktree(t.host, t.worktree);
    if (!insp.clean) return { ok: false, reason: 'dirty' };
    if (insp.head_sha !== expectedSha) return { ok: false, reason: 'head' };
    if (guard && !guard()) return { ok: false, reason: 'auth_revoked' };
    return this.runClaimedMerge(id, expectedRev, expectedSha, async () => {
      const cur = this.store.getTicket(id);
      if (!cur) return { merged: false, error: 'missing' };
      const bound = this.store.lastPayload(id, 'review_bound');
      const resolved = isSha40(t.target_branch) ? t.target_branch : await this.adapter.resolveRef?.(t.host, t.worktree, t.target_branch).catch(() => null);
      if (!isSha40(resolved) && bound?.merge_base != null) return { merged: false, error: 'merge_base' };
      const tip = resolved ?? (isSha40(bound?.target_tip) ? bound.target_tip : t.base_sha);
      if (!(await this.mergeBaseAllows(t, bound?.merge_base, expectedSha, tip))) return { merged: false, error: 'merge_base' };
      return this.adapter.mergeLocal ? await this.adapter.mergeLocal(cur.host, cur.worktree, cur.branch, cur.target_branch, expectedSha, guard) : { merged: false, error: 'mergeLocal_unsupported' };
    });
  }
  private async runClaimedMerge(id: string, expectedRev: number, expectedSha: string, merge: () => Promise<{ merged: boolean; error?: string }>): Promise<{ ok: boolean; reason?: string }> {
    if (this.store.isStopIntentLive(id)) return { ok: false, reason: 'stopping' };
    if (!this.store.claimBranchMerge(id, expectedRev, expectedSha)) return { ok: false, reason: this.store.isStopIntentLive(id) ? 'stopping' : 'branch_busy' };
    let merged: { merged: boolean; error?: string };
    try { merged = await merge(); }
    catch (e) { merged = { merged: false, error: (e as Error).message }; }
    if (!merged.merged) {
      const errTxt = merged.error ?? 'merge_failed';
      const isConflict = /conflict/i.test(errTxt);
      this.store.tx(() => {
        const cur = this.store.getTicket(id);
        if (!cur || cur.state !== 'merging') return;
        cur.state = isConflict ? 'waiting_human' : 'ready_to_merge';
        this.store.saveTicket(cur);
        if (isConflict) {
          const safe = redactAuditText(errTxt).replace(/\s+/g, ' ').trim().slice(0, 240);
          this.audit(id, 'merge_conflict', safe);
          this.store.db.prepare(`INSERT OR IGNORE INTO cards(id,ticket_id,expected_revision,kind,title,body,options_json,decision,decided_at) VALUES(?,?,?,?,?,?,?,?,?)`)
            .run(`card:${id}:merge_conflict:${expectedRev}`, id, expectedRev, 'ask', '合入目标分支发生冲突', `自动合入 ${cur.target_branch} 时检测到冲突（已中止合并保护主树干净）：${safe}\n可用动作：retry_impl 变基解冲突；stop 终止。`, JSON.stringify(['retry_impl', 'stop']), null, null);
        }
      });
      return { ok: false, reason: errTxt };
    }
    this.store.tx(() => {
      const cur = this.store.getTicket(id)!; cur.state = 'merged'; this.store.saveTicket(cur);
      this.store.putGc({ ticket_id: id, host: cur.host, worktree: cur.worktree, branch: cur.branch, state: 'ready', reason: null, attempts: 0, updated_at: this.store.now() });
      this.audit(id, 'merged', expectedSha);
    });
    return { ok: true };
  }
  private async gcRemovalPlan(t: TicketRecord, insp: WorktreeInspection, allow0: string[], local: boolean, guard?: () => boolean | string[]): Promise<{ reason: string | null; allow1: string[] }> {
    let reason: string | null = null;
    if (!insp.clean || insp.stash_count !== 0) reason = 'dirty_or_stash';
    else if (insp.extra_ignored.some((d) => !new Set(allow0).has(d))) reason = 'ignored';
    else if (!isSha40(t.reviewed_sha) || !isSha40(insp.head_sha) || insp.head_sha !== t.reviewed_sha) reason = 'head';
    else if (local) {
      if (!this.adapter.isAncestor || !(await this.adapter.isAncestor(t.host, t.worktree, t.reviewed_sha, t.target_branch))) reason = 'not_ancestor';
    } else {
      const tr = t.mr_iid == null ? null : await this.adapter.probeTracker(this.engine.project, t.mr_iid);
      const ancestry = insp.head_sha && tr?.target_tip ? await this.adapter.checkMergeBase?.(t.host, t.worktree, insp.head_sha, tr.target_tip, t.mr_iid ?? undefined) : undefined;
      if (!tr || tr.state !== 'merged') reason = 'mr_state';
      else if (!(tr.source_sha === t.reviewed_sha || ancestry?.mr_head_contains === true)) reason = 'not_ancestor';
    }
    const g1 = !reason && guard ? guard() : true;
    if (!reason && g1 === false) reason = 'auth_revoked';
    const allow1 = Array.isArray(g1) ? g1 : allow0;
    if (!reason && Array.isArray(g1) && insp.extra_ignored.some((d) => !new Set(allow1).has(d))) reason = 'ignored';
    return { reason, allow1 };
  }
}
