import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { RunResult } from './adapter.ts';
import { parseWtEntry } from './adapter-tracker.ts';
import { unlinkSharedDepPaths } from './shared-deps.ts';
import { fileMatchesAllowed, type Sha40, type TicketRecord, type VerifyPatchResult } from './types.ts';
import { parseTestAssertionInvariant } from './verify-counts.ts';
import { runVerifyCommand, summarizeVerifyFailure } from './verify-gate.ts';
import { normWtKey } from './workspace.ts';

const runOneVerify = (t: TicketRecord, argv: string[]) => runVerifyCommand(t.worktree, argv, 120_000);

const VERIFY_CMD_TIMEOUT_MS = 120_000;
const VERIFY_CMD_TIMEOUT_MAX_MS = 600_000;
/** 单条校验命令超时：默认 120s；票面显式配置更高 timeout_seconds 时同步放宽（封顶 600s），避免重型单测误判环境故障。 */
export const verifyCmdTimeoutMs = (ticketTimeoutSeconds?: number | null): number =>
  typeof ticketTimeoutSeconds === 'number' && Number.isFinite(ticketTimeoutSeconds) && ticketTimeoutSeconds > 120
    ? Math.min(VERIFY_CMD_TIMEOUT_MAX_MS, Math.floor(ticketTimeoutSeconds * 1000))
    : VERIFY_CMD_TIMEOUT_MS;
export const VERIFY_GIT_TIMEOUT_MS = 60_000;
/** 收尾时等待被掐断的 `worktree add` 结算的宽限：超过即挂迟到清理并按未清理上报，不无限等待。 */
const VERIFY_ADD_GRACE_MS = 1_500;
/** verify-patch op 的传输上限：8 条命令 × 120s 加 git 准备/清理余量，须大于远端 worker 自身的总预算。 */
export const VERIFY_PATCH_OP_TIMEOUT_MS = 1_100_000;
/** verify-patch 只判范围（无校验命令）：一次 git diff 加 ssh 连接余量。 */
export const VERIFY_SCOPE_TIMEOUT_MS = 90_000;
/** 净室命令输出只留在内存里给护栏比对，不写进回执、也不进 SQLite。 */
const CLEAN_ROOM_OUTPUT_MAX = 262_144;
const cleanRoomOutputs = new Map<string, string>();
const noteCleanRoomOutput = (worktree: string, headSha: string, output: string): void => {
  cleanRoomOutputs.set(`${normWtKey(worktree)}|${headSha}`, output.slice(0, CLEAN_ROOM_OUTPUT_MAX));
  while (cleanRoomOutputs.size > 32) { const oldest = cleanRoomOutputs.keys().next().value; if (oldest === undefined) break; cleanRoomOutputs.delete(oldest); }
};
export const cleanRoomOutput = (worktree: string, headSha: string): string | undefined => cleanRoomOutputs.get(`${normWtKey(worktree)}|${headSha}`);
/** 引擎交给净室/远端校验的剩余预算：无截止时间取 op 上限，有 deadlineMs 时绝不超过剩余部分（与逐条命令旧路径同一口径）。 */
export const verifyPatchBudgetMs = (deadlineMs: number | undefined, now = Date.now()): number => Math.min(VERIFY_PATCH_OP_TIMEOUT_MS, deadlineMs ? deadlineMs - now : Infinity);
/** W0 共享接口固定 6 参；门禁经此扩展类型把剩余预算作为第 7 参传给 adapter（旧桩适配器忽略即可）。 */
export type VerifyPatchCall = (host: string, worktree: string, baseSha: Sha40, headSha: Sha40, allowedFiles: string[], verifyCommands: string[][], opts?: VerifyBudget) => Promise<VerifyPatchResult | null>;
/** 只配 allowed_files 的远端票靠它换一次范围校验：调用方仅凭 verify_commands 非空才进入校验门，门禁内按空命令处理（只判越界）。 */
export const SCOPE_ONLY_TRIGGER: string[][] = [[]];

/** verifyPatch 的完整回执：`code` / `outside` / `command` 供门禁分流到越界或校验失败反馈；`budget_exhausted` 表示耗尽的是引擎截止预算而非票据问题。 */
export type VerifyPatchDetail = VerifyPatchResult & { code?: 'scope_violation'; outside?: string[]; allowed_files?: string[]; command?: string[]; budget_exhausted?: boolean; verify_output?: string; files?: string[]; diff?: string };
export const verifyPatchFail = (summary: string, extra: Record<string, unknown> = {}): VerifyPatchDetail => ({ ok: false, exit_code: 1, summary, ...extra });
const budgetExhausted = (): VerifyPatchDetail => verifyPatchFail('verify_patch: verify budget exhausted', { budget_exhausted: true });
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
    ...(doc.budget_exhausted === true ? { budget_exhausted: true } : {}),
    ...(doc.code === 'scope_violation' ? { code: 'scope_violation' as const, outside: stringList(doc.outside), allowed_files: stringList(doc.allowed_files) } : {}),
    ...(Array.isArray(doc.command) ? { command: stringList(doc.command) } : {}),
    ...(typeof doc.verify_output === 'string' ? { verify_output: doc.verify_output.slice(0, CLEAN_ROOM_OUTPUT_MAX) } : {}),
    ...(Array.isArray(doc.files) ? { files: stringList(doc.files) } : {}),
    ...(typeof doc.diff === 'string' ? { diff: doc.diff.slice(0, CLEAN_ROOM_OUTPUT_MAX) } : {}),
  };
}

export interface VerifyGitPort {
  git(cwd: string, args: string[]): Promise<{ code: number | null; stdout: string; stderr: string }>;
  linkDeps(worktree: string): Promise<void | readonly string[]>;
}
/** 引擎交给净室/远端校验的剩余预算与单条命令超时；缺省取 op / 120s 上限。 */
export interface VerifyBudget { timeoutMs?: number; cmdTimeoutMs?: number }

/** 顺序执行校验命令：任一命令非零退出或触发断言计数不变量即判失败，并带回失败命令与用例计数留痕；每条命令的时限取 cmdTimeoutMs 与剩余预算的较小者，预算耗尽即止。 */
async function runInvariantCommands(cwd: string, commands: readonly string[][], deadline: number, cmdTimeoutMs = VERIFY_CMD_TIMEOUT_MS): Promise<VerifyPatchDetail> {
  let run = 0, skipped = 0, counted = false;
  const outputs: string[] = [];
  for (const argv of commands) {
    const left = Math.floor(deadline - Date.now());
    if (left <= 0) return budgetExhausted();
    const hit = await runVerifyCommand(cwd, argv, Math.min(cmdTimeoutMs, left));
    // 时限被预算压短后掐断：耗尽的是引擎截止时间，不是票据问题。
    if (!hit.ok && hit.timedOut && left < cmdTimeoutMs) return budgetExhausted();
    if (!hit.ok) return verifyPatchFail(summarizeVerifyFailure(hit.output), { exit_code: hit.code ?? 1, command: [...argv] });
    outputs.push(hit.output);
    const inv = parseTestAssertionInvariant(argv, hit.output);
    if (inv?.fail) return { ok: false, exit_code: 0, summary: inv.fail, assertions_run: inv.run, assertions_skipped: inv.skipped, command: [...argv] };
    if (inv) { run += inv.run; skipped += inv.skipped; counted = true; }
  }
  return { ok: true, exit_code: 0, summary: 'verify_patch: ok', ...(counted ? { assertions_run: run, assertions_skipped: skipped } : {}), verify_output: outputs.join('\n').slice(0, CLEAN_ROOM_OUTPUT_MAX) };
}

type VerifyGitFn = VerifyGitPort['git'];
const clipGit = (run: { stdout: string; stderr: string }) => (run.stderr || run.stdout).trim().slice(0, 300);

/** Glob 由门禁解释；Git 只接收已通过范围校验的字面文件名。 */
export function verifyPatchDiffArgs(base: string, head: string, patch: string, allowed: readonly string[], matchedFiles: readonly string[]): string[] {
  const glob = allowed.some((p) => p.includes('*'));
  return [...(allowed.length ? ['--literal-pathspecs'] : []), 'diff', '--binary', '--no-renames', '--full-index', `--output=${patch}`, base, head, '--', ...(glob ? matchedFiles : allowed)];
}

/** 裁判主体：越界 → 建 detached 工作树 → 仅重放白名单补丁 → 执行校验命令；工作树建成时回调登记。 */
async function judgeInCleanRoom(git: VerifyGitFn, port: VerifyGitPort, worktree: string, verifier: string, patch: string, baseSha: Sha40, headSha: Sha40, allowedFiles: readonly string[], commands: readonly string[][], deadline: number, onCreated: () => void, cmdTimeoutMs = VERIFY_CMD_TIMEOUT_MS): Promise<VerifyPatchDetail> {
  const names = await git(worktree, ['diff', '--no-renames', '--name-only', '-z', `${baseSha}..${headSha}`, '--']);
  if (names.code !== 0) return verifyPatchFail(`verify_patch: diff_read_failed: ${clipGit(names)}`);
  const matchedFiles = names.stdout.split('\0').filter(Boolean);
  const outside = allowedFiles.length ? matchedFiles.filter((f) => !fileMatchesAllowed(f, allowedFiles)).sort() : [];
  if (outside.length) return verifyPatchFail(`scope_violation: ${outside.slice(0, 20).join(', ')}`, { code: 'scope_violation', outside: outside.slice(0, 100), allowed_files: [...allowedFiles] });
  // 未配置校验命令 = 只判范围：不建裁判工作树，自然无残留。
  if (!commands.length) return { ok: true, exit_code: 0, summary: 'verify_patch: ok', verifier_cleaned: true };
  if (deadline - Date.now() <= 0) return budgetExhausted();
  const common = (await git(worktree, ['rev-parse', '--path-format=absolute', '--git-common-dir'])).stdout.trim();
  if (!path.isAbsolute(common)) return verifyPatchFail('verify_patch: git_common_dir_failed');
  const add = await git(worktree, ['worktree', 'add', '--detach', verifier, baseSha]);
  if (add.code !== 0) return verifyPatchFail(`verify_patch: worktree_add_failed: ${clipGit(add)}`);
  onCreated();
  const diff = await git(worktree, verifyPatchDiffArgs(baseSha, headSha, patch, allowedFiles, matchedFiles));
  const apply = diff.code !== 0 ? null : fs.statSync(patch).size > 0 ? await git(verifier, ['apply', '--index', '--whitespace=nowarn', patch]) : { code: 0, stdout: '', stderr: '' };
  if (!apply || apply.code !== 0) return verifyPatchFail(`verify_patch: patch_replay_failed: ${clipGit(apply ?? diff)}`);
  await port.linkDeps(verifier);
  return runInvariantCommands(verifier, commands, deadline, cmdTimeoutMs);
}

/** 净室裁判（本地宿主）：先判 `base..head` 全量变更未越界，再基于 baseSha 新建 detached 临时工作树、仅重放白名单补丁并执行校验命令；所有出口都经 finally 物理清理并标记 verifier_cleaned。 */
export async function replayVerifyPatch(port: VerifyGitPort, worktree: string, baseSha: Sha40, headSha: Sha40, allowedFiles: readonly string[], commands: readonly string[][], opts: VerifyBudget = {}): Promise<VerifyPatchDetail> {
  const holder = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'hufu-verify-'))), verifier = path.join(holder, 'wt'), patch = path.join(holder, 'patch.diff');
  const deadline = Date.now() + (opts.timeoutMs && opts.timeoutMs > 0 ? Math.floor(opts.timeoutMs) : VERIFY_PATCH_OP_TIMEOUT_MS);
  const cmdTimeoutMs = opts.cmdTimeoutMs && opts.cmdTimeoutMs > 0 ? Math.min(VERIFY_CMD_TIMEOUT_MAX_MS, Math.floor(opts.cmdTimeoutMs)) : VERIFY_CMD_TIMEOUT_MS;
  // 净室准备阶段（建裁判树前的 common-dir / worktree add / 重放补丁）的 git 一律受 min(60s, 剩余预算) 约束，不越过引擎 deadline；范围判定的首次 diff 不在此列。
  const timers = new Set<NodeJS.Timeout>();
  let scoped = false;
  // 被时限掐断的 `git worktree add` 并不会停：留住它的底层 Promise，收尾时据此决定是否还要摘登记。
  const add: { run: ReturnType<VerifyGitFn> | null } = { run: null };
  const boundedGit: VerifyGitFn = async (cwd, args) => {
    if (!scoped) { scoped = true; return port.git(cwd, args); }
    const run = port.git(cwd, args); if (args[0] === 'worktree' && args[1] === 'add') add.run = run;
    const timeout = new Promise<{ code: null; stdout: string; stderr: string }>((r) => { const ms = Math.max(1, Math.min(VERIFY_GIT_TIMEOUT_MS, deadline - Date.now())); timers.add(setTimeout(() => r({ code: null, stdout: '', stderr: `git ${args[0]} timed out after ${ms}ms` }), ms)); });
    return Promise.race([run, timeout]);
  };
  let result: VerifyPatchDetail = verifyPatchFail('verify_patch: diff_read_failed'), created = false;
  const linked: string[] = [];
  const room: VerifyGitPort = { git: port.git, linkDeps: async (wt) => { const rels = await port.linkDeps(wt); if (Array.isArray(rels)) linked.push(...rels); } };
  const safeGit = async (args: string[]) => { try { return await port.git(worktree, args); } catch { return null; } };
  try { result = await judgeInCleanRoom(boundedGit, room, worktree, verifier, patch, baseSha, headSha, allowedFiles, commands, deadline, () => { created = true; }, cmdTimeoutMs); }
  catch (e) { result = verifyPatchFail(`verify_patch: ${(e as Error).message.slice(0, 300)}`); }
  finally {
    for (const timer of timers) clearTimeout(timer);
    // add 被掐断时先限时等它结算：成功即按「已建成」走常规清理；逾期仍在跑则挂迟到清理，并如实报未清理（拿不到清理证明绝不报成功）。
    const grace = new Promise<'pending'>((r) => { timers.add(setTimeout(() => r('pending'), VERIFY_ADD_GRACE_MS)); });
    const settled = add.run ? await Promise.race([add.run.then((run) => run, () => null), grace]) : null;
    for (const timer of timers) clearTimeout(timer);
    if (settled && settled !== 'pending' && settled.code === 0) created = true;
    // Windows 上 git worktree remove 不跟随 junction 却会留下链接骨架：先按建链记录摘掉嵌套软链，再移除登记。
    unlinkSharedDepPaths(verifier, linked);
    // 目录被刚掐断的命令进程占着时 remove 会短暂失败：稍候重试，成功后登记与目录一并移除（兜底删目录只会留下登记）。
    for (let attempt = 0; created && attempt < 4; attempt++) {
      if ((await safeGit(['worktree', 'remove', '--force', verifier]))?.code === 0) break;
      if (attempt < 3) await new Promise((resolve) => setTimeout(resolve, 200 * (attempt + 1)));
    }
    try { fs.rmSync(holder, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* locked file */ }
    if (settled === 'pending') void add.run!.then(async (run) => { if (run.code === 0) { await safeGit(['worktree', 'remove', '--force', verifier]); try { fs.rmSync(holder, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* locked file */ } } }, () => undefined);
    // 目录与 Git 工作树登记须双双移除才算清理干净：remove 失败后兜底删目录会留下登记；登记列表读不到、或 add 仍在跑，同样按未清理处理，交给门禁阻断进审。
    const list = created ? await safeGit(['worktree', 'list', '--porcelain']) : null;
    result = { ...result, verifier_cleaned: settled !== 'pending' && !fs.existsSync(verifier) && (!created || (list?.code === 0 && !parseWtEntry(list.stdout, verifier).registered)) };
  }
  // 公开回执不带长输出（既有断言按字段全等）；成功时的净室输出只进内存，供护栏读取。
  if (result.ok && typeof result.verify_output === 'string') noteCleanRoomOutput(worktree, headSha, result.verify_output);
  delete result.verify_output;
  return result;
}
