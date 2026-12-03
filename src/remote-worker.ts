import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Readable } from 'node:stream';
import { extraIgnored } from './adapter.ts';
import { BAD_BRANCH, HUFU_DIRTY_OK, parseWtEntry } from './adapter-tracker.ts';
import { buildWorkerEnv, redactSecrets } from './env.ts';
import { fileMatchesAllowed, isSha40 } from './types.ts';
import { parseTestAssertionInvariant } from './verify-counts.ts';
import { finalizeRawResult, type RemoteRawResult } from './ssh-runner.ts';
/** 远端无状态哑执行器（Node >= 20，不依赖任何数据库模块）：只管子进程托管与流式采样，裁决与脱敏一律由控制面的同一份 `finalizeRawResult` 收口。 */
type Json = Record<string, any>;
type Run = { code: number; stdout: string; stderr: string; timedOut: boolean };
type Proc = Run & { overflow: boolean; spawnError: string | null };
type GitFn = (args: string[], opts?: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number }) => Run;
const WIN = process.platform === 'win32';
const ANSI_RE = /\x1b\[[0-9;]*[A-Za-z]/g;
const SIGNATURE_VALUE_RE = /("(?:signature|thinkingSignature)"\s*:\s*)"[A-Za-z0-9+/_=-]{256,}"/g;
const DISPATCH_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/;
const LEGACY_DIR_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const SHARED_DEP_LINKS = ['node_modules', '.venv'];
const STDOUT_PARSE_MAX = 4 * 1024 * 1024, DIFF_CMD_TIMEOUT_MS = 15_000;
const VERIFY_GIT_TIMEOUT_MS = 60_000, VERIFY_CMD_TIMEOUT_MS = 120_000;
// 有引擎预算时，预算尾部留给掐断命令与清理裁判工作树的时间；远端须在 ssh 侧同一预算的硬超时之前收敛。
const VERIFY_CLEANUP_RESERVE_MS = 15_000, VERIFY_OUTPUT_MAX = 1024 * 1024;
const VERIFY_ERR_RE = /✖|\bFAIL\b|\bFAILED\b|\bERROR\b|\bAssertionError\b|Error:|\berror TS\d+:/i;
const BUDGET = new Error('budget spent'), TIMEOUT = new Error('git timeout');
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const sleepSync = (ms: number) => { try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch {} };
const exists = (p: string): boolean => fs.existsSync(p);
const isDir = (p: string): boolean => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };
const isLink = (p: string): boolean => { try { return fs.lstatSync(p).isSymbolicLink(); } catch { return false; } };
const realPath = (p: string): string => { try { return fs.realpathSync.native(p); } catch { return path.resolve(p); } };
const normKey = (p: string): string => WIN ? path.resolve(p).toLowerCase() : path.resolve(p);
const strictlyInside = (child: string, parent: string): boolean => { const c = normKey(realPath(child)), p = normKey(realPath(parent)), rel = path.relative(p, c); return c !== p && rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel); };
const expandUser = (raw: string): string => raw === '~' ? os.homedir() : raw.startsWith('~/') ? path.join(os.homedir(), raw.slice(2)) : raw;
const utcNow = () => new Date().toISOString().slice(0, 19) + 'Z';
const str = (v: unknown): string => typeof v === 'string' ? v : '';
const strList = (v: unknown): string[] | null => Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === 'string') ? v : null;
const strEnv = (v: unknown): Record<string, string> => Object.fromEntries(Object.entries(v && typeof v === 'object' ? v : {}).filter(([, x]) => typeof x === 'string'));
/** 脱敏后才截断：失败摘要可能带回命令输出里的凭据。 */
const red = (text: string): string => redactSecrets(text).text.trim();
const clip = (text: string, max: number): string => red(text).slice(0, max);
const slotEnv = (port: unknown): NodeJS.ProcessEnv => Number.isInteger(port) && Number(port) > 0 && Number(port) <= 65535 ? { HUFU_SLOT_PORT: String(port) } : {};
/** 只摘链接本体（软链 / junction），绝不递归进真实目录。 */
const removeLink = (p: string): void => { if (!isLink(p)) return; try { fs.unlinkSync(p); } catch { try { fs.rmdirSync(p); } catch {} } };
function run(bin: string, args: string[], opts: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number } = {}): Run {
  try {
    const r = spawnSync(bin, args, { cwd: opts.cwd, env: { ...opts.env, GIT_TERMINAL_PROMPT: '0' }, encoding: 'utf8', shell: false, windowsHide: true, timeout: opts.timeoutMs, maxBuffer: 256 * 1024 * 1024 });
    return { code: r.status ?? 1, stdout: r.stdout ?? '', stderr: r.stderr ?? '', timedOut: (r.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT' };
  } catch (e) { return { code: 1, stdout: '', stderr: (e as Error).message, timedOut: false }; }
}
const git: GitFn = (args, opts) => run('git', args, opts);
const gitHead = (wt: string): string | null => { const r = git(['-C', wt, 'rev-parse', 'HEAD']), h = r.code === 0 ? r.stdout.trim() : ''; return isSha40(h) ? h : null; };
const parseWorktrees = (repoDir: string): Array<{ dir: string; main: boolean; branch: string | null }> => {
  const r = git(['-C', repoDir, 'worktree', 'list', '--porcelain']);
  return r.code !== 0 ? [] : r.stdout.trim().split(/\r?\n\r?\n/).map((blk, i) => {
    const lines = blk.split(/\r?\n/), dir = lines.find((l) => l.startsWith('worktree '))?.slice(9).trim() ?? '', branch = lines.find((l) => l.startsWith('branch '))?.slice(7).trim().replace(/^refs\/heads\//, '') ?? null;
    return { dir: dir ? realPath(dir) : '', main: i === 0, branch };
  }).filter((e) => e.dir);
};
/** 异步子进程：超窗或输出溢出（`cap` 为各流保留上限）即按进程组掐断，并等继承管道的孙进程一并收束后才返回。 */
function popen(argv: string[], opts: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs: number; cap?: number }): Promise<Proc> {
  return new Promise((resolve) => {
    const parts = { stdout: '', stderr: '' }, sizes = { stdout: 0, stderr: 0 }, ended = { stdout: false, stderr: false };
    let code: number | null = null, exited = false, done = false, timedOut = false, overflow = false, killing = false, spawnError: string | null = null;
    const finish = () => { if (!done) { done = true; clearTimeout(timer); resolve({ code: code ?? 1, stdout: parts.stdout, stderr: parts.stderr, timedOut, overflow, spawnError }); } };
    const child = spawn(argv[0]!, argv.slice(1), { cwd: opts.cwd, env: { ...opts.env, GIT_TERMINAL_PROMPT: '0' }, shell: false, windowsHide: true, detached: !WIN, stdio: ['ignore', 'pipe', 'pipe'] });
    const kill = (why: 'timedOut' | 'overflow') => { if (killing) return; killing = true; timedOut = why === 'timedOut'; overflow = why === 'overflow'; void killTree(child.pid).then(finish); };
    const timer = setTimeout(() => kill('timedOut'), Math.ceil(opts.timeoutMs));
    for (const [name, stream] of [['stdout', child.stdout], ['stderr', child.stderr]] as const) {
      stream!.setEncoding('utf8');
      stream!.on('data', (text: string) => { sizes[name] += text.length; if (opts.cap && sizes[name] > opts.cap) { kill('overflow'); return; } parts[name] += text; });
      stream!.on('error', () => {}).on('close', () => { ended[name] = true; if (exited) finish(); });
    }
    child.once('error', (e) => { spawnError = e.message; parts.stderr += e.message; code = 1; exited = true; finish(); });
    child.once('exit', (c) => { code = c; exited = true; if (ended.stdout && ended.stderr) finish(); });
  });
}
function writePrivate(file: string, data: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp.${process.pid}.${Date.now()}`;
  try { fs.writeFileSync(tmp, data, { encoding: 'utf8', mode: 0o600 }); fs.renameSync(tmp, file); fs.chmodSync(file, 0o600); } catch (e) { try { fs.unlinkSync(tmp); } catch { /* nothing to clean */ } throw e; }
}
const atomicJson = (file: string, obj: unknown): void => writePrivate(file, JSON.stringify(obj));
const readText = (file: string): string => { try { return fs.readFileSync(file, 'utf8'); } catch { return ''; } };
const readJson = (file: string): Json | null => { try { const v = JSON.parse(readText(file)); return v && typeof v === 'object' && !Array.isArray(v) ? v : null; } catch { return null; } };
const readPid = (file: string): number | null => { const v = Number(readText(file).trim()); return Number.isInteger(v) && v > 0 ? v : null; };
/** `/proc/<pid>/stat` 的调度状态位；comm 可含空格与括号，故取最后一个 `)` 之后的字符。 */
export const procState = (stat: string): string => { const i = stat.lastIndexOf(')'); return i < 0 ? '' : stat.slice(i + 1).trimStart().charAt(0); };
const linuxState = (pid: number): string => { try { return procState(fs.readFileSync(`/proc/${pid}/stat`, 'utf8')); } catch { return ''; } };
export function isAlive(pid: unknown): boolean {
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return false;
  // Linux 僵尸（Z）与已死（X）进程对 kill(pid, 0) 仍可见，按 /proc 状态位排除。
  if (process.platform === 'linux' && /^(?:Z|X)$/.test(linuxState(pid))) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; }
}
const isPgAlive = (pid: number): boolean => { if (WIN) return false; try { process.kill(-pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; } };
/** 进程组信号（`-pid`）先于单进程信号：子进程以 `detached: true` 自成一组，后台孙进程一并收束。 */
async function killTree(pid: number | null | undefined): Promise<void> {
  if (!pid || (!isAlive(pid) && !isPgAlive(pid))) return;
  const signal = (sig: NodeJS.Signals) => { if (!WIN) { try { process.kill(-pid, sig); } catch {} } try { process.kill(pid, sig); } catch {} };
  signal('SIGTERM');
  for (let i = 0; i < 10 && (isAlive(pid) || isPgAlive(pid)); i++) await sleep(100);
  if (isAlive(pid) || isPgAlive(pid)) signal('SIGKILL');
}
const END_FRAME_TYPES = new Set(['result', 'turn.completed', 'end', 'exec.result']);
const jsonFrame = (line: string): Json | null => { const s = line.trim(); if (!s.startsWith('{') || !s.endsWith('}')) return null; try { const v = JSON.parse(s); return v && typeof v === 'object' && !Array.isArray(v) ? v : null; } catch { return null; } };
/** 通用结束帧：审查结语或 result / turn.completed / end / exec.result。哑执行器只用它收尾，不解析裁决。 */
export const seesEndMarker = (line: string, role?: string): boolean => { const s = line.trim(); return s ? (role === 'review' && /^VERDICT\x3a\s*(?:PASS|FAIL|ASK)\b/i.test(s)) || END_FRAME_TYPES.has(str(jsonFrame(s)?.type)) : false; };
export const seesProtocolError = (line: string): boolean => { const o = jsonFrame(line); return !!o && (o.is_error === true || o.type === 'error' || (o.type === 'result' && o.subtype === 'error')); };
const pickLive = (text: string): string => text.replace(ANSI_RE, '').split(/\r?\n/).reverse().map((ln) => ln.trim().split(/\s+/).join(' ')).find((s) => s && !(s.startsWith('{') && s.endsWith('}')))?.slice(0, 120) ?? '';
function runsRoot(hostCfg: Json): string {
  const expanded = expandUser(str(hostCfg.runs_dir) || '~/.hufu/runs');
  if (isLink(expanded)) throw new Error('unsafe runs_root symlink');
  fs.mkdirSync(expanded, { recursive: true, mode: 0o700 });
  const root = realPath(expanded);
  try { fs.chmodSync(root, 0o700); } catch { /* mode is posix only */ }
  return root;
}
function runDirFor(hostCfg: Json, did: string, legacy = false): string {
  if (typeof did !== 'string' || !DISPATCH_RE.test(did)) throw new Error(`invalid dispatch_id: ${JSON.stringify(did)}`);
  const root = runsRoot(hostCfg), prefix = (did.replace(/[^A-Za-z0-9._-]/g, '_').replace(/^[._]+|[._]+$/g, '') || 'dispatch').slice(0, 64);
  const cand = path.join(root, `${prefix}_${crypto.createHash('sha256').update(did).digest('hex').slice(0, 16)}`), target = realPath(cand);
  if (isLink(cand) || path.dirname(target) !== root) throw new Error(`unsafe run_dir for dispatch_id: ${JSON.stringify(did)}`);
  if (legacy && !exists(path.join(target, 'state.json')) && LEGACY_DIR_RE.test(did)) {
    const leg = path.join(root, did);
    if (!isLink(leg) && path.dirname(realPath(leg)) === root && readJson(path.join(leg, 'state.json'))?.req?.dispatch_id === did) return realPath(leg);
  }
  return target;
}
const runFile = (rdir: string, name: string): string => path.join(rdir, name);
const allowedRoot = (hostCfg: Json): string => { const explicit = str(hostCfg.worktrees_root).trim(); return expandUser(explicit || path.join(expandUser(str(hostCfg.runs_dir) || '~/.hufu/runs'), 'worktrees')); };
/** 常驻 worker：托管一个 CLI 子进程直到退出 / 超时 / 结束帧 / 取消，只落原始产物 `result.json`。 */
async function runWorker(stateFile: string): Promise<number> {
  const st = readJson(stateFile);
  if (!st) return 1;
  const req: Json = st.req ?? {}, spec: Json = { ...st.spec }, launch: Json = { ...st.launch }, hostCfg: Json = st.host_cfg ?? {};
  const rdir = path.dirname(stateFile), did = req.dispatch_id, liveFile = runFile(rdir, 'live.json');
  const dead = (extra: Json) => atomicJson(runFile(rdir, 'receipt.json'), { schema_version: 1, dispatch_id: did, remote: 'dead', kind: 'error', ...extra });
  // 规格环境变量只经进程环境注入、不落盘：读出即抹掉，免得再传给 CLI 子进程。
  let injected: unknown = null;
  try { injected = JSON.parse(process.env.HUFU_SPEC_ENV_JSON ?? 'null'); } catch { /* not injected */ }
  delete process.env.HUFU_SPEC_ENV_JSON;
  if (injected && typeof injected === 'object' && !Array.isArray(injected)) spec.env = { ...spec.env, ...strEnv(injected) };
  if (exists(runFile(rdir, 'cancel.flag'))) { dead({ summary: 'cancelled before spawn' }); return 0; }
  const argv = strList(launch.argv);
  if (!argv) { dead({ error_code: 'SPAWN_FAIL', summary: 'CLI spawn failed: missing argv' }); return 0; }
  const mode = launch.prompt_mode === 'file' || launch.prompt_mode === 'stdin' ? launch.prompt_mode : spec.prompt_mode === 'file' ? 'file' : 'stdin';
  const slot = slotEnv(req.slot_port), env: NodeJS.ProcessEnv = { ...buildWorkerEnv(buildWorkerEnv(process.env, undefined, strEnv(hostCfg.env)), undefined, strEnv(spec.env)), ...slot };
  if (!slot.HUFU_SLOT_PORT) delete env.HUFU_SLOT_PORT;
  const firstMs = [launch.timeout_ms, req.timeout_ms, spec.timeout_ms, hostCfg.timeout_ms].map(Number).find((ms) => Number.isFinite(ms) && ms > 0) ?? 1_200_000;
  const timeout = Math.max(0.5, firstMs / 1000), grace = Math.min(120, Math.max(0.5, timeout / 2)), hardMax = Math.min(timeout * 2, timeout + 900), pollMs = Math.min(1000, Math.max(50, timeout * 250));
  const tailGraceMs = [req.tail_grace_ms, spec.tail_grace_ms, process.env.HUFU_TAIL_GRACE_MS].map(Number).find((ms) => ms >= 200 && ms <= 120_000) ?? 30_000;
  const startedMs = Date.now(), meta = { model_version: str(launch.model_version), thinking: str(launch.thinking), family: str(launch.family), role: str(req.role), want_head: str(req.head_sha), executor: str(req.executor), run_dir: rdir, command: argv[0] };
  // 原始产物与收口回执一并落盘：收口直接复用控制面的 finalizeRawResult（同一份源码），远端回执随之成为已脱敏的 observation。
  const raw = (o: Json): Json => { const result: Json = { hufu_raw_result: true, schema_version: 1, dispatch_id: did, stdout: '', stderr: '', combined: '', head_sha: null, cancelled: false, timed_out: false, still_alive: false, spawn_error: null, exit_code: null, worker_duration_ms: 0, timeout_s: timeout, ...meta, ...o }; atomicJson(runFile(rdir, 'result.json'), result); try { atomicJson(runFile(rdir, 'receipt.json'), finalizeRawResult(result as RemoteRawResult)); } catch { /* the controller finalizes on status */ } return result; };
  const child = spawn(argv[0]!, argv.slice(1), { cwd: req.worktree, env, shell: false, windowsHide: true, detached: !WIN, stdio: [mode === 'stdin' ? 'pipe' : 'ignore', 'pipe', 'pipe'] });
  const spawnError = await new Promise<string | null>((resolve) => { child.once('spawn', () => resolve(null)); child.once('error', (e) => resolve(e.message)); });
  child.on('error', () => {});
  if (spawnError !== null || !child.pid) { raw({ spawn_error: spawnError ?? 'spawn failed', worker_duration_ms: Math.max(0, Date.now() - startedMs) }); return 0; }
  const pid = child.pid;
  if (mode === 'stdin') { child.stdin?.on('error', () => {}); child.stdin?.end(readText(runFile(rdir, 'prompt.txt'))); }
  writePrivate(runFile(rdir, 'child.pid'), String(pid));
  const startT = performance.now();
  let lastOut = startT, lastAct = '', lastLiveAt = 0, settleAt = 0, protoErr = false;
  const note = (line: string) => { if (!settleAt && seesEndMarker(line, req.role)) settleAt = performance.now() + tailGraceMs; if (seesProtocolError(line)) protoErr = true; };
  // 按整行识别结束帧与协议错误帧，流结束时的残行同样判定；stdout 另留一份剥掉签名帧的完整副本供控制面解析用量。
  const drain = (stream: Readable | null, keepFull: boolean): Promise<{ tail: string; full: string }> => new Promise((resolve) => {
    let tail = '', pending = '', full: string | null = keepFull ? '' : null, ended = false;
    const line = (l: string) => { note(l); if (full !== null) { full += `${l.replace(SIGNATURE_VALUE_RE, '$1""')}\n`; if (full.length > STDOUT_PARSE_MAX) full = null; } };
    const chunk = (text: string) => {
      const now = performance.now();
      lastOut = now;
      tail = tail.length + text.length > 524_288 ? (tail + text).slice(-262_144) : tail + text;
      const act = pickLive(text);
      if (act && act !== lastAct && (!lastLiveAt || now - lastLiveAt >= 2000)) { lastLiveAt = now; lastAct = act; try { atomicJson(liveFile, { activity: act, updated_at: utcNow() }); } catch { /* best effort */ } }
    };
    const finish = () => { if (ended) return; ended = true; if (pending) line(pending); resolve({ tail, full: full ?? '' }); };
    stream?.setEncoding('utf8');
    stream?.on('data', (text: string) => { chunk(text); pending += text; for (let i = pending.indexOf('\n'); i >= 0; i = pending.indexOf('\n')) { line(pending.slice(0, i)); pending = pending.slice(i + 1); } if (pending.length > STDOUT_PARSE_MAX) { line(pending); pending = ''; } });
    for (const ev of ['end', 'close', 'error'] as const) stream?.on(ev, finish);
  });
  const outDone = drain(child.stdout, true), errDone = drain(child.stderr, false);
  let exitCode: number | null = null, exited = false;
  const exitPromise = new Promise<void>((resolve) => { child.once('exit', (code) => { exited = true; exitCode = code; resolve(); }); });
  let lastHead = gitHead(req.worktree), lastCommit = startT, graceNotified = false, timedOut = false, cancelled = false, settled = false;
  while (!exited) {
    if (exists(runFile(rdir, 'cancel.flag'))) { cancelled = true; await killTree(pid); break; }
    const now = performance.now(), elapsed = (now - startT) / 1000;
    // 结束帧后的尾部宽限到期仍未退出：收尾并按正常完成处理（协议错误帧除外）。
    if (settleAt && now >= settleAt) { settled = true; await killTree(pid); break; }
    // 总上限对尾部宽限同样生效：结束帧后挂死太久仍按超时处理，不能无限等。
    if (elapsed >= hardMax) { timedOut = true; await killTree(pid); break; }
    // 结束帧已到：尾部宽限内停用普通超时判断（静默时心跳宽限可能先于尾部宽限到期，误判 INFRA_TIMEOUT），只等 settleAt 或总上限。
    if (!settleAt) {
      // 临门新提交也算心跳：临近超时起轮询 HEAD 指向，刚产出 commit 的 worker 续上滑动宽限（仍受 hard_max 封顶）。
      if (elapsed + grace >= timeout) { const head = gitHead(req.worktree); if (head && head !== lastHead) { lastHead = head; lastCommit = now; } }
      if (elapsed >= timeout) {
        const quiet = Math.min(now - lastOut, now - lastCommit) / 1000;
        if (quiet < grace) { if (!graceNotified) { graceNotified = true; try { atomicJson(liveFile, { activity: `${(lastAct || '运行中').slice(0, 96)} (执行活跃，自动续命中)`, updated_at: utcNow() }); } catch { /* best effort */ } } }
        else { timedOut = true; await killTree(pid); break; }
      }
    }
    await Promise.race([exitPromise, sleep(pollMs)]);
  }
  if (!exited) await Promise.race([exitPromise, sleep(2000)]);
  const finishedMs = Date.now(), out = await Promise.race([outDone, sleep(2000)]), err = await Promise.race([errDone, sleep(2000)]);
  for (const stale of [liveFile, runFile(rdir, 'child.pid')]) { try { fs.unlinkSync(stale); } catch { /* already gone */ } }
  const stdout = out?.tail ?? '', stderr = err?.tail ?? '', full = out?.full ?? '', combined = [stdout, stderr].filter(Boolean).join('\n').slice(-2_097_152);
  try { writePrivate(runFile(rdir, 'output.log'), combined); } catch { /* disk full */ }
  // 结束帧后收尾按正常完成处理，除非期间出现协议错误帧。
  raw({ stdout, ...(full && full !== stdout ? { stdout_full: full } : {}), stderr, combined, head_sha: gitHead(req.worktree), cancelled, timed_out: timedOut, still_alive: timedOut ? isAlive(pid) || isPgAlive(pid) : false,
    exit_code: settled ? (protoErr ? exitCode || 1 : 0) : exitCode, worker_duration_ms: Math.max(0, finishedMs - startedMs) });
  return 0;
}
async function handleDiff(payload: Json): Promise<Json> {
  const req: Json = payload.req ?? {}, wt = str(req.worktree), head = str(req.head_sha), base = str(req.base_sha), range = `${base}..${head}`;
  if (!isSha40(head) || !isSha40(base)) return { ok: false, error_code: 'SPAWN_FAIL', summary: 'inline review requires valid 40-char base_sha and head_sha' };
  if (!wt || !isDir(wt)) return { ok: false, error_code: 'SPAWN_FAIL', summary: 'inline review git diff failed: missing worktree' };
  // 只读查询：禁止刷新 index，避免预取被掐断时留下 index.lock 损坏审查工作树；stat 与 diff 并发。
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' }, prefix = ['git', '-c', 'diff.autoRefreshIndex=false', '-C', wt];
  const got = await Promise.all([['diff', '--stat', range], ['diff', range]].map((extra) => popen([...prefix, ...extra], { env, timeoutMs: DIFF_CMD_TIMEOUT_MS })));
  const bad = got.find((g) => g.code !== 0);
  return bad ? { ok: false, error_code: 'SPAWN_FAIL', summary: `inline review git diff failed: ${clip(bad.stderr || bad.stdout || 'git diff failed', 200)}` } : { ok: true, stat: got[0]!.stdout, diff: got[1]!.stdout, range };
}
function handleStart(payload: Json): Json {
  const req: Json = payload.req, hostCfg: Json = payload.host_cfg ?? {}, did = req.dispatch_id, ex = req.executor;
  const spec: Json = hostCfg.executors?.[ex] ?? payload.executors?.[ex];
  const dead = (error_code: string, summary: string): Json => ({ schema_version: 1, dispatch_id: did, remote: 'dead', kind: 'error', error_code, summary });
  if (!spec?.command) return dead('UNSUPPORTED', `unknown remote executor: ${ex}`);
  if (!isDir(req.worktree)) return dead('SPAWN_FAIL', `missing remote worktree: ${req.worktree}`);
  // 预取未把补丁附上时不得写 prompt / 回执，也不得拉起审查进程。
  if (req.role === 'review' && spec.review_diff_mode === 'inline' && !payload.inline_ready) return dead('SPAWN_FAIL', 'inline review diff was not attached before start');
  const rdir = runDirFor(hostCfg, did);
  fs.mkdirSync(rdir, { recursive: true, mode: 0o700 });
  const nextReq = { ...req }, ctxText = payload.context_text, oldCtx = str(req.context_path), ctxPath = runFile(rdir, 'context.json');
  let promptText = str(payload.prompt_text);
  if (typeof ctxText === 'string' && oldCtx) { writePrivate(ctxPath, ctxText); nextReq.context_path = ctxPath; promptText = promptText.split(oldCtx).join(ctxPath).split(oldCtx.replace(/\\/g, '/')).join(ctxPath); }
  const promptPath = runFile(rdir, 'prompt.txt');
  writePrivate(promptPath, promptText);
  const launch: Json = { ...payload.launch };
  const rawArgs = strList(req.role === 'review' && Array.isArray(spec.review_args) ? spec.review_args : spec.args) ?? [];
  const argv = strList(launch.argv) ?? [str(spec.command), ...rawArgs];
  const mode = launch.prompt_mode === 'file' || launch.prompt_mode === 'stdin' ? launch.prompt_mode : spec.prompt_mode === 'file' ? 'file' : 'stdin';
  const hint = str(launch.prompt_file), bound = argv.map((item) => (hint && hint !== promptPath ? item.split(hint).join(promptPath) : item).split('{prompt_file}').join(promptPath));
  if (mode === 'file' && !bound.some((item) => item.includes(promptPath))) bound.push(promptPath);
  // 环境变量不落盘：state.json 只留脱敏后的规格，真实环境经 HUFU_SPEC_ENV_JSON 传给 worker 进程。
  const diskHost = { ...hostCfg }, diskSpec = { ...spec }, merged = { ...strEnv(hostCfg.env), ...strEnv(spec.env) };
  delete diskHost.env; delete diskSpec.env; delete launch.env;
  launch.argv = bound; launch.prompt_mode = mode;
  const stateFile = runFile(rdir, 'state.json'), started: Json = { schema_version: 1, dispatch_id: did, remote: 'alive', kind: 'started' };
  atomicJson(stateFile, { req: nextReq, spec: diskSpec, host_cfg: diskHost, families: payload.families ?? {}, launch, started_at: utcNow() });
  atomicJson(runFile(rdir, 'receipt.json'), started);
  const workerFile = runFile(rdir, 'worker.mjs');
  writePrivate(workerFile, str(payload.script));
  // worker 必须真 detached：Windows 上 libuv 会把非 detached 子进程放进随父进程终止的 Job Object，ssh 引导进程一退出它就被连带杀掉。
  const worker = spawn(process.execPath, [workerFile, '--worker', stateFile], { detached: true, stdio: 'ignore', shell: false, windowsHide: true, env: { ...process.env, ...(Object.keys(merged).length ? { HUFU_SPEC_ENV_JSON: JSON.stringify(merged) } : {}) } });
  worker.on('error', () => {});
  fs.writeFileSync(runFile(rdir, 'worker.pid'), String(worker.pid));
  worker.unref();
  return started;
}
function handleStatus(payload: Json): Json {
  const req: Json = payload.req, did = req.dispatch_id, rdir = runDirFor(payload.host_cfg ?? {}, did, true), receipt = runFile(rdir, 'receipt.json');
  const rec = readJson(receipt), gone = (o: Json | null): o is Json => !!o && (o.remote === 'dead' || o.remote === 'unknown');
  if (gone(rec)) return rec;
  const act = str(readJson(runFile(rdir, 'live.json'))?.activity);
  if (isAlive(readPid(runFile(rdir, 'worker.pid'))) || isAlive(readPid(runFile(rdir, 'child.pid')))) return { schema_version: 1, dispatch_id: did, remote: 'alive', kind: 'started', ...(act ? { activity: act.slice(0, 120) } : {}) };
  const latest = readJson(receipt);
  if (gone(latest)) return latest;
  const raw = readJson(runFile(rdir, 'result.json'));
  if (raw?.hufu_raw_result === true) return raw;
  if (!exists(runFile(rdir, 'state.json'))) return { schema_version: 1, dispatch_id: did, remote: 'unknown', summary: 'dispatch state not found on ssh host' };
  const lost: Json = { schema_version: 1, dispatch_id: did, remote: 'dead', kind: 'error', summary: 'remote worker exited without receipt' };
  atomicJson(receipt, lost);
  return lost;
}
async function handleCancel(payload: Json): Promise<Json> {
  const req: Json = payload.req, did = req.dispatch_id, rdir = runDirFor(payload.host_cfg ?? {}, did, true), receipt = runFile(rdir, 'receipt.json');
  const base = { schema_version: 1, dispatch_id: did }, rec = readJson(receipt);
  if (rec?.remote === 'dead') return { ...base, remote: 'dead' };
  if (!exists(runFile(rdir, 'state.json'))) return { ...base, remote: 'unknown' };
  atomicJson(runFile(rdir, 'cancel.flag'), { cancelled_at: utcNow() });
  const childPid = runFile(rdir, 'child.pid'), cpid = readPid(childPid), wpid = readPid(runFile(rdir, 'worker.pid'));
  await killTree(cpid);
  await killTree(wpid);
  const cpid2 = readPid(childPid);
  if (cpid2 && cpid2 !== cpid) await killTree(cpid2);
  const remote = !isAlive(cpid) && !isAlive(cpid2) && !isAlive(wpid) ? 'dead' : 'unknown';
  if (remote === 'dead' && rec?.remote !== 'dead' && rec?.remote !== 'unknown') atomicJson(receipt, { ...base, remote: 'dead', kind: 'error', summary: 'cancelled' });
  return { ...base, remote };
}
function handleCommit(payload: Json): Json {
  const req: Json = payload.req ?? {}, obs = payload.obs, did = req.dispatch_id;
  if (typeof did !== 'string' || !obs || typeof obs !== 'object' || Array.isArray(obs)) return { error: 'bad obs' };
  let rdir: string;
  try { rdir = runDirFor(payload.host_cfg ?? {}, did, true); } catch (e) { return { error: (e as Error).message }; }
  const summary = runFile(rdir, 'review-summary.md');
  if (typeof payload.review_text === 'string' && obs.review && exists(runFile(rdir, 'result.json')) && !isLink(summary)) { try { writePrivate(summary, payload.review_text); obs.review.summary_path = summary; } catch { /* read-only host */ } }
  atomicJson(runFile(rdir, 'receipt.json'), obs);
  return obs;
}
function inspectWt(wt: string, allow: readonly string[]): Json {
  if (!isDir(wt)) return { clean: false, missing: true, head_sha: null, stash_count: -1, extra_ignored: [], status_text: 'missing worktree' };
  const g = (...a: string[]) => git(['-C', wt, ...a]);
  const st = g('status', '--porcelain', '--untracked-files=all'), hd = g('rev-parse', 'HEAD'), br = g('rev-parse', '--abbrev-ref', 'HEAD'), sh = g('stash', 'list', '--format=%gs'), ig = g('status', '--porcelain', '--ignored=matching', '-z');
  const h = hd.code === 0 ? hd.stdout.trim() : '', curBr = br.code === 0 ? br.stdout.trim() : '', lines = sh.stdout.split(/\r?\n/).filter((l) => l.trim());
  const ok = st.code === 0 && hd.code === 0 && sh.code === 0 && ig.code === 0;
  const stashCount = sh.code !== 0 ? -1 : curBr && curBr !== 'HEAD' ? lines.filter((l) => l.startsWith(`On ${curBr}:`) || l.startsWith(`WIP on ${curBr}:`)).length : lines.length;
  return { clean: ok && st.stdout.trim() === '', head_sha: isSha40(h) ? h : null, stash_count: stashCount, extra_ignored: ig.code === 0 ? extraIgnored(ig.stdout, allow, wt) : [], status_text: st.stdout };
}
function handleDiffOverlap(payload: Json): Json {
  const req: Json = payload.req, base = req.base_sha, a = req.head_a, b = req.head_b;
  if (![base, a, b].every(isSha40)) return { overlap: null };
  const paths = (head: string): string[] | null => { const r = git(['-C', req.worktree, 'diff', '--no-renames', '--name-only', '-z', `${base}..${head}`, '--']); return r.code === 0 ? r.stdout.split('\0').filter(Boolean) : null; };
  const pa = paths(a), pb = paths(b);
  return { overlap: pa && pb ? pa.some((f) => pb.includes(f)) : null };
}
function handleIsAncestor(payload: Json): Json {
  const req: Json = payload.req, hostCfg: Json = payload.host_cfg ?? {}, tref = str(req.target_ref), gitDir = isDir(req.worktree) ? req.worktree : str(hostCfg.repo_dir).trim();
  if (!gitDir || !isDir(gitDir)) return { is_ancestor: false };
  const cands = tref.startsWith('refs/') || isSha40(tref) || /^(?:HEAD|FETCH_HEAD|ORIG_HEAD|MERGE_HEAD)/.test(tref) ? [tref] : [`refs/heads/${tref}`, `refs/remotes/origin/${tref}`];
  return { is_ancestor: cands.some((ref) => git(['-C', gitDir, 'merge-base', '--is-ancestor', req.sha, ref]).code === 0) };
}
function handleMergeBase(payload: Json): Json {
  const req: Json = payload.req, wt = req.worktree, hsha = req.head_sha, ttip = req.target_tip;
  const mb = git(['-C', wt, 'merge-base', hsha, ttip]), anc = git(['-C', wt, 'merge-base', '--is-ancestor', ttip, hsha]), msha = mb.code === 0 ? mb.stdout.trim() : '';
  const out: Json = { merge_base: isSha40(msha) ? msha : null, is_ancestor: anc.code === 0 };
  if (req.mr_iid != null && git(['-C', wt, 'fetch', 'origin', `refs/merge-requests/${Number(req.mr_iid)}/head`], { timeoutMs: 15_000 }).code === 0) out.mr_head_contains = git(['-C', wt, 'merge-base', '--is-ancestor', hsha, 'FETCH_HEAD']).code === 0;
  return out;
}
function handleMergeLocal(payload: Json): Json {
  const req: Json = payload.req, wt = req.worktree, br = req.branch, tb = req.target_branch, esha = req.expected_sha;
  const no = (error: string): Json => ({ merged: false, error });
  if (gitHead(wt) !== esha) return no('worktree head mismatch');
  const cr = git(['-C', wt, 'rev-parse', '--path-format=absolute', '--git-common-dir']);
  if (cr.code !== 0) return no(cr.stderr.trim() || 'git-common-dir failed');
  const common = cr.stdout.trim(), at = (args: string[]) => git(['--git-dir', common, ...args], { cwd: path.dirname(common) });
  const lr = at(['worktree', 'list', '--porcelain']);
  if (lr.code !== 0) return no(lr.stderr.trim() || 'worktree list failed');
  const mainDir = parseWorktrees(common).find((e) => e.main)?.dir ?? '', entry = parseWtEntry(lr.stdout, wt);
  if (!mainDir || !entry.registered || entry.isMain) return no(entry.isMain ? 'refuses main worktree' : 'worktree not registered');
  if (entry.branch !== br) return no('worktree branch mismatch');
  const bs = at(['rev-parse', '--verify', `refs/heads/${br}`]);
  if (bs.code !== 0 || bs.stdout.trim() !== esha) return no('branch head mismatch');
  const st = git(['-C', mainDir, 'status', '--porcelain', '-uall', '--', '.']);
  if (st.code !== 0) return no('status failed');
  if (st.stdout.split(/\r?\n/).some((ln) => ln.trim() && !HUFU_DIRTY_OK.test(ln))) return no('main worktree is dirty');
  const mbr = git(['-C', mainDir, 'rev-parse', '--abbrev-ref', 'HEAD']);
  if (mbr.code !== 0 || mbr.stdout.trim() !== tb) return no('target branch mismatch');
  const mg = git(['-C', mainDir, 'merge', '--no-ff', '-m', `Merge branch '${br}'`, '--', esha]);
  if (mg.code === 0) return { merged: true };
  if (exists(path.join(common, 'MERGE_HEAD'))) git(['-C', mainDir, 'merge', '--abort']);
  return no(red(mg.stderr || mg.stdout) || 'merge failed');
}
/** 脱链：删除工作树里未被跟踪的软链 / junction，让 `git worktree remove` 不被共享依赖链接绊住。 */
function detachLinks(root: string, tracked: Set<string>): void {
  const walk = (dir: string): void => { for (const ent of fs.readdirSync(dir, { withFileTypes: true })) { const full = path.join(dir, ent.name); try { if (ent.isSymbolicLink()) { if (!tracked.has(path.relative(root, full).replace(/\\/g, '/'))) removeLink(full); } else if (ent.isDirectory()) walk(full); } catch { /* skip unreadable entry */ } } };
  try { walk(root); } catch { /* nothing to detach */ }
}
/** 分支被其他工作树占用则拒绝；删除失败按 deferred 上报，留给已授权的清理流程凭合入证据重试。 */
function dropBranch(branch: string, list: () => Run, del: () => Run, deferListFail: boolean): Json | null {
  const lr = list();
  if (lr.code !== 0) return { removed: false, ...(deferListFail ? { deferred: true } : {}), error: 'worktree list failed' };
  if (lr.stdout.split(/\r?\n/).some((ln) => ln.trim() === `branch refs/heads/${branch}`)) return { removed: false, error: 'branch checked out in another worktree' };
  const dr = del();
  return dr.code === 0 ? null : { removed: false, deferred: true, error: dr.stderr.trim() || 'branch drop failed' };
}
function handleGc(payload: Json): Json {
  const req: Json = payload.req, hostCfg: Json = payload.host_cfg ?? {}, wt = req.worktree, br = req.branch, esha = req.expected_sha, ref = `refs/heads/${br}`;
  const keep = Boolean(req.keep_branch), allow: string[] = Array.isArray(req.allowed_ignored_dirs) ? req.allowed_ignored_dirs : [];
  if (!isDir(wt)) {
    const repoDir = str(hostCfg.repo_dir).trim();
    if (keep) return { removed: true, already_gone: true };
    if (!repoDir || !isDir(repoDir)) return { removed: false, missing: true, error: 'worktree directory not found' };
    const at = (args: string[]) => git(['-C', repoDir, ...args]), gok = at(['rev-parse', '--git-dir']);
    if (gok.code !== 0) return { removed: false, missing: true, error: gok.stderr.trim() || 'invalid repo_dir' };
    // 目录已不在而 git 登记可能还在：`worktree add` 写完登记后被预算掐断会留下僵尸条目，它会让分支清理误判「分支被其他工作树占用」。先 prune，再查分支。
    at(['worktree', 'prune']);
    const sr = at(['show-ref', '--verify', '--quiet', ref]);
    if (sr.code === 1) return { removed: true, already_gone: true };
    if (sr.code !== 0) return { removed: false, missing: true, error: sr.stderr.trim() || 'show-ref failed' };
    const chk = at(['rev-parse', '--verify', ref]), bsha = chk.stdout.trim();
    if (chk.code !== 0) return { removed: false, missing: true, error: chk.stderr.trim() || 'rev-parse failed' };
    if (esha && bsha !== esha) return { removed: false, error: 'branch head mismatch' };
    if (at(['merge-base', '--is-ancestor', bsha, `refs/heads/${req.target_branch || 'main'}`]).code !== 0) return { removed: false, missing: true, error: 'worktree directory not found' };
    return dropBranch(br, () => at(['worktree', 'list', '--porcelain']), () => at(['update-ref', '-d', ref, bsha]), false) ?? { removed: true, already_gone: true };
  }
  const force = Boolean(req.force_dirty), view = inspectWt(wt, allow);
  if (!view.head_sha || (esha && view.head_sha !== esha) || (!force && (!view.clean || view.stash_count !== 0 || view.extra_ignored.length))) return { removed: false, error: 'blocked by worktree inspection' };
  const cr = git(['-C', wt, 'rev-parse', '--path-format=absolute', '--git-common-dir']);
  if (cr.code !== 0) return { removed: false, error: cr.stderr.trim() || 'git-common-dir failed' };
  const common = cr.stdout.trim(), at = (args: string[]) => git(['--git-dir', common, ...args], { cwd: path.dirname(common) }), entry = parseWtEntry(at(['worktree', 'list', '--porcelain']).stdout, wt);
  if (!entry.registered || entry.isMain || entry.branch !== br) return { removed: false, error: 'worktree or branch mismatch' };
  const trk = git(['-C', wt, 'ls-files', '-z']);
  if (trk.code !== 0) return { removed: false };
  detachLinks(wt, new Set(trk.stdout.split('\0').filter(Boolean)));
  const rem = at(['worktree', 'remove', ...(force ? ['--force'] : []), '--', wt]);
  if (rem.code !== 0) return { removed: false, deferred: !exists(wt), error: red(rem.stderr || rem.stdout) || 'worktree remove failed' };
  if (keep) return { removed: true };
  return dropBranch(br, () => at(['worktree', 'list', '--porcelain']), () => at(['update-ref', '-d', ref, view.head_sha]), true) ?? { removed: true };
}
function handlePublishBranch(payload: Json): Json {
  const req: Json = payload.req, wt = req.worktree, branch = req.branch, expected = req.expected_sha, ref = `refs/heads/${branch}`;
  const fail = (error: string, code?: string): Json => ({ ok: false, ...(code ? { code } : {}), error });
  if (typeof wt !== 'string' || !wt || typeof branch !== 'string' || !branch || branch.startsWith('-') || !isSha40(expected)) return fail('invalid worktree, branch or expected_sha', 'failed');
  if (git(['check-ref-format', ref]).code !== 0) return fail('invalid branch', 'failed');
  const view = inspectWt(wt, []);
  if (!view.clean) return fail('worktree is not clean', 'dirty');
  const source = git(['-C', wt, 'rev-parse', '--verify', ref]);
  if (view.head_sha !== expected || gitHead(wt) !== expected || source.code !== 0 || source.stdout.trim() !== expected) return fail('worktree HEAD or branch differs from reviewed SHA', 'head_mismatch');
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_TRACE2_EVENT: '2' };
  delete env.HUFU_WORKER; delete env.HUFU_DISABLE_HOOKS;
  const r = run('git', ['-C', wt, 'push', '-u', 'origin', `${ref}:${ref}`], { env, timeoutMs: 120_000 });
  if (r.timedOut) return fail('git push timed out');
  if (r.code === 0) return { ok: true };
  // pre-push 钩子拒绝要能点名：按 trace2 的 (sid, child_id) 配对，区分钩子失败与远端拒绝。
  const hooks = new Set<string>(), diagnostics: string[] = [];
  let refused = false;
  for (const line of r.stderr.split(/\r?\n/)) {
    let event: Json | null = null;
    if (line.startsWith('{"event":')) { try { event = JSON.parse(line); } catch { /* not trace2 */ } }
    if (!event || typeof event.sid !== 'string') { diagnostics.push(line); continue; }
    const child = `${event.sid} ${event.child_id}`;
    if (event.event === 'child_start' && event.hook_name === 'pre-push') hooks.add(child);
    if (event.event === 'child_exit' && typeof event.child_id === 'number' && hooks.has(child) && event.code !== 0) refused = true;
  }
  const message = red(diagnostics.join('\n')) || red(r.stdout);
  return fail(refused ? `pre-push hook declined\n${message}`.trim() : message || 'git push failed');
}
function handleHostProbe(payload: Json): Json {
  const req: Json = payload.req ?? {}, hostCfg: Json = payload.host_cfg ?? {}, host = str(req.host), gib = (n: number): number => Math.round((n / 1024 ** 3) * 10) / 10;
  let memTotal = os.totalmem(), memAvail = os.freemem();
  const info: Record<string, number> = {};
  for (const line of readText('/proc/meminfo').split('\n')) { const parts = line.trim().split(/\s+/); if (parts.length >= 2 && parts[0]!.endsWith(':') && Number.isFinite(Number(parts[1]))) info[parts[0]!.slice(0, -1)] = Number(parts[1]) * 1024; }
  if (info.MemTotal) { memTotal = info.MemTotal; memAvail = info.MemAvailable ?? info.MemFree ?? 0; }
  const cores = os.cpus().length || 1, loadTok = readText('/proc/loadavg').split(/\s+/)[0], load = loadTok && Number.isFinite(Number(loadTok)) ? Number(loadTok) : null;
  let diskPath = os.homedir(), diskAvailGib = 0, diskUsedPct = 100;
  if (str(hostCfg.runs_dir).trim()) for (let cur = expandUser(str(hostCfg.runs_dir).trim()), i = 0; i < 8; cur = path.dirname(cur), i++) { if (exists(cur)) { diskPath = cur; break; } if (path.dirname(cur) === cur) break; }
  try { const u = fs.statfsSync(diskPath), total = u.blocks * u.bsize; diskAvailGib = gib(u.bavail * u.bsize); diskUsedPct = total ? Math.round(((total - u.bfree * u.bsize) / total) * 1000) / 10 : 0; } catch { /* statfs unavailable */ }
  return {
    host, sampled_at: utcNow(), mem_total_gib: gib(memTotal), mem_avail_gib: gib(memAvail), mem_used_pct: memTotal ? Math.round(((memTotal - memAvail) / memTotal) * 1000) / 10 : 0,
    cpu_cores: cores, load1: load, load_ratio: load === null ? null : Math.round((load / cores) * 100) / 100, disk_avail_gib: diskAvailGib, disk_used_pct: diskUsedPct,
  };
}
function handleResolveRef(payload: Json): Json {
  const req: Json = payload.req ?? {}, repoDir = expandUser(str((payload.host_cfg ?? {}).repo_dir).trim()), ref = str(req.ref).trim();
  if (!repoDir || !isDir(repoDir)) return { sha: null, error: 'missing repo_dir' };
  if (BAD_BRANCH.test(ref)) return { sha: null, error: 'invalid ref' };
  const cands = ref.startsWith('refs/') || ref === 'HEAD' || isSha40(ref) ? [`${ref}^{commit}`] : [`refs/heads/${ref}^{commit}`, `${ref}^{commit}`];
  let lastErr = 'rev-parse failed';
  for (const target of cands) {
    const r = git(['-C', repoDir, 'rev-parse', '--verify', target]);
    if (r.code === 0 && isSha40(r.stdout.trim())) return { sha: r.stdout.trim() };
    lastErr = clip(r.stderr || r.stdout || lastErr, 300) || lastErr;
  }
  return { sha: null, error: lastErr };
}
function ensureRootExclude(wtDir: string, name: string): void {
  // POSIX 上 `.gitignore` 的目录模式 `name/` 不匹配软链：幂等追加根级 `/<name>` 到 info/exclude，绝不改受跟踪的 .gitignore。
  const r = git(['-C', wtDir, 'rev-parse', '--path-format=absolute', '--git-common-dir']);
  if (r.code !== 0) return;
  const exclude = path.join(r.stdout.trim(), 'info', 'exclude'), text = readText(exclude);
  if (text.split(/\r?\n/).includes(`/${name}`)) return;
  try { fs.mkdirSync(path.dirname(exclude), { recursive: true }); fs.appendFileSync(exclude, `${text && !text.endsWith('\n') ? '\n' : ''}/${name}\n`); } catch { /* read-only common dir */ }
}
function linkSharedDeps(mainDir: string, wtDir: string): void {
  const ignored = (spec: string) => git(['-C', wtDir, 'check-ignore', '-q', '--', spec]).code === 0;
  for (const name of SHARED_DEP_LINKS) {
    const src = path.join(mainDir, name), dst = path.join(wtDir, name);
    try { if (!isDir(src) || fs.lstatSync(dst, { throwIfNoEntry: false })) continue; } catch { continue; }
    if (!ignored(name) && ignored(`${name}/`)) ensureRootExclude(wtDir, name);
    if (ignored(name)) { try { fs.symlinkSync(src, dst, WIN ? 'junction' : 'dir'); } catch { /* ignore fs restriction */ } }
  }
}
function handleEnsureWorktree(payload: Json): Json {
  const req: Json = payload.req ?? {}, hostCfg: Json = payload.host_cfg ?? {}, repoDir = expandUser(str(hostCfg.repo_dir).trim());
  const rawWt = str(req.worktree).trim(), branch = str(req.branch), base = str(req.base_sha).trim(), sync = req.sync_from_sha == null ? undefined : String(req.sync_from_sha).trim();
  const no = (worktree: string, error: string): Json => ({ ok: false, worktree, error });
  if (sync !== undefined && !isSha40(sync)) return no(rawWt, 'invalid sync_from_sha');
  if (!rawWt) return no(rawWt, 'missing worktree');
  const wtPath = expandUser(rawWt);
  if (!path.isAbsolute(wtPath) || !strictlyInside(wtPath, allowedRoot(hostCfg))) return no(rawWt, 'worktree escapes allowed root');
  if (BAD_BRANCH.test(branch)) return no(rawWt, 'invalid branch');
  if (!isSha40(base)) return no(rawWt, 'invalid base_sha');
  if (!repoDir || !isDir(repoDir)) return no(rawWt, 'missing repo_dir');
  const wtRes = realPath(wtPath), entries = parseWorktrees(repoDir), mainRes = entries.find((e) => e.main)?.dir ?? realPath(repoDir);
  if (normKey(wtRes) === normKey(mainRes)) return no(wtRes, 'refuses main repo root');
  if (!exists(wtPath)) {
    try { fs.mkdirSync(path.dirname(wtPath), { recursive: true }); } catch (e) { return no(wtRes, (e as Error).message); }
    const chk = git(['-C', repoDir, 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]), branchExists = chk.code === 0;
    if (branchExists && chk.stdout.trim() !== base) return no(wtRes, `branch ${branch} already exists at different commit`);
    const r = git(['-C', repoDir, 'worktree', 'add', ...(branchExists ? [wtRes, branch] : ['-b', branch, wtRes, base])]);
    if (r.code !== 0) return no(wtRes, clip(r.stderr || r.stdout, 400) || 'worktree add failed');
    linkSharedDeps(mainRes, wtRes);
    return { ok: true, worktree: wtRes, created: true, branch_created: !branchExists };
  }
  const hit = entries.find((e) => normKey(e.dir) === normKey(wtRes)), resync = Boolean(sync && sync !== base);
  if (!hit || hit.main || hit.branch !== branch) return no(wtRes, 'existing path conflict');
  if (resync) {
    // 基线前移：仅当工作树停在旧基线、干净、且新基线是旧基线的后代时才快进；本地被忽略文件挡道则拒绝。
    const at = (args: string[]) => git(['-C', wtRes, ...args]), head = at(['rev-parse', '--verify', 'HEAD']), st = at(['status', '--porcelain']);
    if (head.code !== 0 || head.stdout.trim() !== sync) return no(wtRes, 'worktree_head_moved');
    if (st.code !== 0 || st.stdout.trim() !== '') return no(wtRes, 'worktree_dirty');
    if (at(['merge-base', '--is-ancestor', sync, base]).code !== 0) return no(wtRes, 'base_not_ancestor');
    const added = at(['diff', '--no-renames', '--name-only', '-z', '--diff-filter=A', `${sync}..${base}`]);
    if (added.code !== 0) return no(wtRes, 'diff_check_failed');
    for (const rel of added.stdout.split('\0').filter(Boolean)) {
      if (!strictlyInside(path.join(wtRes, rel), wtRes)) return no(wtRes, 'worktree_ignored_conflict');
      const segs = rel.split('/').filter(Boolean);
      let cur = wtRes;
      for (let i = 0; i < segs.length; i++) { cur = path.join(cur, segs[i]!); if (exists(cur) && (i === segs.length - 1 || !isDir(cur))) return no(wtRes, 'worktree_ignored_conflict'); }
    }
    const ff = at(['merge', '--ff-only', base]), after = at(['rev-parse', '--verify', 'HEAD']);
    if (ff.code !== 0 || after.code !== 0 || after.stdout.trim() !== base) return no(wtRes, 'ff_merge_failed');
  }
  linkSharedDeps(mainRes, wtRes);
  return { ok: true, worktree: wtRes, created: false, branch_created: false, ...(resync ? { synced: true } : {}) };
}
const budgetExhausted = (): Json => ({ ok: false, exit_code: 1, summary: 'verify_patch: verify budget exhausted', budget_exhausted: true });
const clipFailure = (output: string): string => {
  const lines = output.slice(-64_000).split(/\r?\n/).filter((l) => l.trim()).map((l) => l.trim().split(/\s+/).join(' '));
  const hit = lines.filter((l) => VERIFY_ERR_RE.test(l)).slice(-8).join(' | '), tail = output.slice(-4000).split(/\s+/).join(' ').trim().slice(-500);
  return (hit && !tail.includes(hit) ? `${hit} || ${tail}` : tail).slice(0, 850);
};
/** 顺序执行校验命令：任一命令非零退出或触发断言计数不变量即判失败；每条命令的时限取 120s 与剩余预算的较小者，预算耗尽即止。 */
export async function runVerifyCommands(verifier: string, commands: string[][], deadline: number | null, hostCfg: Json = {}, cmdTimeoutMs = VERIFY_CMD_TIMEOUT_MS): Promise<Json> {
  const env: NodeJS.ProcessEnv = { ...buildWorkerEnv(process.env, undefined, strEnv(hostCfg.env)), NO_COLOR: '1' };
  for (const k of ['HUFU_WORKER', 'HUFU_DISABLE_HOOKS', 'FORCE_COLOR', 'CLICOLOR_FORCE']) delete env[k];
  let run = 0, skipped = 0, counted = false;
  for (const argv of commands) {
    const window = deadline === null ? cmdTimeoutMs : Math.min(cmdTimeoutMs, deadline - Date.now());
    if (window <= 0) return budgetExhausted();
    const hit = await popen(argv, { cwd: verifier, env, timeoutMs: window, cap: VERIFY_OUTPUT_MAX });
    if (hit.overflow) return { ok: false, exit_code: hit.code ?? 1, summary: `verify_patch: verify command output exceeded ${VERIFY_OUTPUT_MAX} bytes`, command: argv };
    // 时限被预算压短后掐断：耗尽的是引擎截止时间，不是票据问题。
    if (hit.timedOut) return window < cmdTimeoutMs ? budgetExhausted() : { ok: false, exit_code: 1, summary: 'verify_patch: verify command timed out', command: argv };
    if (hit.spawnError !== null) throw new Error(hit.spawnError);
    const output = [hit.stdout, hit.stderr].filter(Boolean).join('\n');
    if (hit.code !== 0) return { ok: false, exit_code: hit.code, summary: red(clipFailure(output)), command: argv };
    const inv = parseTestAssertionInvariant(argv, output);
    if (inv?.fail) return { ok: false, exit_code: 0, summary: inv.fail, assertions_run: inv.run, assertions_skipped: inv.skipped, command: argv };
    if (inv) { run += inv.run; skipped += inv.skipped; counted = true; }
  }
  return { ok: true, exit_code: 0, summary: 'verify_patch: ok', ...(counted ? { assertions_run: run, assertions_skipped: skipped } : {}) };
}
/** 收尾裁判工作树：先摘共享依赖链接，再移除登记，最后兜底清目录；目录与登记双双消失才算清理干净。 */
export function dropVerifier(verifier: string, holder: string, wt: string, created: boolean, addSent = false, gitFn: GitFn = git): boolean {
  // Windows 上 git worktree remove 不跟随 junction 却会留下链接骨架。
  for (const name of SHARED_DEP_LINKS) removeLink(path.join(verifier, name));
  if (created) {
    // 目录被刚掐断的命令进程占着时 remove 会短暂失败：稍候重试，成功后登记与目录一并移除（兜底删目录只会留下登记）。
    for (let attempt = 0; attempt < 4; attempt++) {
      const r = gitFn(['-C', wt, 'worktree', 'remove', '--force', verifier], { timeoutMs: VERIFY_GIT_TIMEOUT_MS });
      if (r.code === 0 || r.timedOut) break;
      if (attempt < 3) sleepSync(200 * (attempt + 1));
    }
  }
  try { fs.rmSync(holder, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* locked dir */ }
  if (!created) {
    // add 没发出（如 holder 建不出来）：没有登记可清。
    if (!addSent) return !exists(verifier);
    // `worktree add` 写完登记、检出途中被预算掐断：目录已删，补跑 prune 清掉指向不存在目录的僵尸登记。
    if (gitFn(['-C', wt, 'worktree', 'prune'], { timeoutMs: VERIFY_GIT_TIMEOUT_MS }).timedOut) return false;
  }
  // remove 失败后兜底删目录会留下登记；登记列表读不到同样按未清理处理，交给门禁阻断进审。
  const lr = gitFn(['-C', wt, 'worktree', 'list', '--porcelain'], { timeoutMs: VERIFY_GIT_TIMEOUT_MS });
  return !exists(verifier) && lr.code === 0 && !parseWtEntry(lr.stdout, verifier).registered;
}
/** 净室裁判：先判 base..head 全量变更未越界，再基于 base 新建 detached 临时工作树、仅重放白名单补丁并执行校验命令。 */
async function handleVerifyPatch(payload: Json): Promise<Json> {
  const req: Json = payload.req ?? {}, hostCfg: Json = payload.host_cfg ?? {}, wt = str(req.worktree), base = str(req.base_sha), head = str(req.head_sha);
  const allowed: string[] = (Array.isArray(req.allowed_files) ? req.allowed_files : []).filter((x: unknown) => typeof x === 'string');
  const commands: string[][] = (Array.isArray(req.verify_commands) ? req.verify_commands : []).filter((c: unknown) => Array.isArray(c) && c.length > 0 && c.every((a: unknown) => typeof a === 'string')).slice(0, 8);
  // 引擎剩余预算随 req.timeout_ms 送到远端，ssh 侧按同一预算硬超时：预算尾部必须留给掐断命令与清理裁判工作树，
  // 否则客户端会先一步掐死 worker，净室登记与命令进程一并泄漏。没有预算时取各步自身的上限。
  const deadline = (Number(req.timeout_ms) || 0) > 0 ? Date.now() + Math.max(0, Number(req.timeout_ms) - VERIFY_CLEANUP_RESERVE_MS) : null;
  // 尚未创建裁判工作树即失败：无残留；进入 try 后 finally 会用实际清理结果覆盖。
  const fail = (summary: string, extra: Json = {}): Json => ({ ok: false, exit_code: 1, summary, verifier_cleaned: true, ...extra });
  if (!isDir(wt) || !isSha40(base) || !isSha40(head)) return fail('verify_patch: invalid worktree, base_sha or head_sha');
  const vgit = (args: string[], cwd = wt): Run => {
    const window = deadline === null ? VERIFY_GIT_TIMEOUT_MS : Math.min(VERIFY_GIT_TIMEOUT_MS, deadline - Date.now());
    if (window <= 0) throw BUDGET;
    const r = git(['-C', cwd, ...args], { timeoutMs: Math.ceil(window) });
    // 时限被预算压短后掐断算预算耗尽；否则是 git 步骤自身的 60s 超时，原样上抛。
    if (r.timedOut) throw window < VERIFY_GIT_TIMEOUT_MS ? BUDGET : TIMEOUT;
    return r;
  };
  let names: Run, common: Run;
  try {
    names = vgit(['diff', '--no-renames', '--name-only', '-z', `${base}..${head}`, '--']);
    if (names.code !== 0) return fail(`verify_patch: diff_read_failed: ${clip(names.stderr || names.stdout, 300)}`);
    const outside = names.stdout.split('\0').filter((f) => f && allowed.length > 0 && !fileMatchesAllowed(f, allowed)).sort();
    if (outside.length) return fail(`scope_violation: ${outside.slice(0, 20).join(', ')}`, { code: 'scope_violation', outside: outside.slice(0, 100), allowed_files: allowed });
    // 未配置校验命令 = 只判范围：不建裁判工作树，自然无残留。
    if (!commands.length) return { ok: true, exit_code: 0, summary: 'verify_patch: ok', verifier_cleaned: true };
    common = vgit(['rev-parse', '--path-format=absolute', '--git-common-dir']);
  } catch (e) { return e === TIMEOUT ? fail('verify_patch: verify command timed out') : budgetExhausted(); }
  const commonDir = common.stdout.trim(), mainRes = parseWorktrees(commonDir).find((e) => e.main)?.dir ?? path.dirname(commonDir);
  if (common.code !== 0 || !path.isAbsolute(commonDir)) return fail('verify_patch: git_common_dir_failed');
  const holder = path.join(allowedRoot(hostCfg), `hufu-verify-${process.pid}-${Date.now()}`), verifier = path.join(holder, 'wt'), patch = path.join(holder, 'patch.diff');
  let result = fail('verify_patch: worktree_add_failed'), created = false, addSent = false;
  try {
    // 登记由 git 在检出完成前写入：add 一经发出，即使被预算掐断（created 仍为 false）也可能残留登记。
    fs.mkdirSync(holder, { recursive: true });
    addSent = true;
    const add = vgit(['worktree', 'add', '--detach', verifier, base]);
    if (add.code !== 0) result = fail(`verify_patch: worktree_add_failed: ${clip(add.stderr || add.stdout, 300)}`);
    else {
      created = true;
      const diff = vgit(['diff', '--binary', '--no-renames', '--full-index', `--output=${patch}`, base, head, '--', ...allowed]);
      const applied = diff.code === 0 && exists(patch) && fs.statSync(patch).size > 0 ? vgit(['apply', '--index', '--whitespace=nowarn', patch], verifier) : null;
      const err = applied ? applied.stderr || applied.stdout : diff.stderr || diff.stdout;
      if (diff.code !== 0 || (applied !== null && applied.code !== 0)) result = fail(`verify_patch: patch_replay_failed: ${clip(err, 300)}`);
      else { linkSharedDeps(mainRes, verifier); result = await runVerifyCommands(verifier, commands, deadline, hostCfg); }
    }
  } catch (e) {
    result = e === BUDGET ? budgetExhausted() : e === TIMEOUT ? fail('verify_patch: verify command timed out') : fail(`verify_patch: ${clip((e as Error).message, 300)}`);
  } finally {
    result.verifier_cleaned = dropVerifier(verifier, holder, wt, created, addSent);
  }
  return result;
}
const HANDLERS: Record<string, (payload: Json) => Json | Promise<Json>> = {
  start: (p) => (p.phase === 'diff' ? handleDiff(p) : handleStart(p)), status: handleStatus, cancel: handleCancel, 'commit-receipt': handleCommit,
  inspect: (p) => { const req: Json = p.req; return inspectWt(req.worktree, Array.isArray(req.allowed_ignored_dirs) ? req.allowed_ignored_dirs : []); },
  'merge-base': handleMergeBase, 'is-ancestor': handleIsAncestor, 'merge-local': handleMergeLocal, gc: handleGc, 'host-probe': handleHostProbe, 'resolve-ref': handleResolveRef,
  'ensure-worktree': handleEnsureWorktree, 'diff-overlap': handleDiffOverlap, 'publish-branch': handlePublishBranch, 'verify-patch': handleVerifyPatch,
};
/** 入口：ssh 引导器经 `globalThis.__HUFU_PAYLOAD__` 送来 payload；独立运行时 `--worker <state.json>` 托管子进程，或从 stdin 读 payload。 */
async function main(boot: Json | undefined): Promise<{ out: unknown; code: number }> {
  const wi = process.argv.indexOf('--worker');
  if (boot === undefined && wi >= 0 && process.argv[wi + 1]) return { out: '', code: await runWorker(process.argv[wi + 1]!) };
  let text = '';
  for await (const chunk of boot === undefined ? process.stdin : []) text += chunk;
  let payload: unknown;
  try { payload = boot ?? JSON.parse(text); } catch { return { out: { error: 'invalid payload' }, code: 1 }; }
  const op = payload && typeof payload === 'object' ? (payload as Json).op : undefined, fn = op !== undefined ? HANDLERS[op] : undefined;
  return fn ? { out: await fn(payload as Json), code: 0 } : { out: { error: `unknown op: ${op}` }, code: 1 };
}
const boot = (globalThis as { __HUFU_PAYLOAD__?: Json }).__HUFU_PAYLOAD__;
if (boot !== undefined || process.argv.includes('--worker') || /remote-worker\.mjs$/.test(process.argv[1] ?? '')) {
  main(boot).then(({ out, code }) => process.stdout.write(JSON.stringify(out), () => process.exit(code)), (e) => process.stdout.write(JSON.stringify({ error: clip(String((e as Error)?.message ?? e), 300) }), () => process.exit(1)));
}
