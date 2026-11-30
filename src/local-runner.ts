import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath } from 'node:url';
import { buildWorkerEnv, redactInlineDiff, redactSecrets } from './env.ts';
import { envJson, parseVerdict, readJson, writeJsonAtomic } from './runner-io.ts';
import { extractCliUsage } from './token-ledger.ts';
import { isSha40, normalizeFamilyName, type DispatchObservation, type DispatchRequest, type ExecutorSpec } from './types.ts';

type StateFile = { req: DispatchRequest; spec: ExecutorSpec; started_at: string };

const PRESETS: Record<string, ExecutorSpec> = {
  claude: { command: 'claude', args: ['-p', '--output-format', 'text', '--dangerously-skip-permissions'], review_args: ['-p', '--output-format', 'text', '--permission-mode', 'plan'], family: 'claude', prompt_mode: 'stdin' },
  codex: { command: 'codex', args: ['exec', '--dangerously-bypass-approvals-and-sandbox', '--ephemeral', '-'], review_args: process.platform === 'win32' ? ['exec', '--ephemeral', '-'] : ['exec', '--sandbox', 'read-only', '--ephemeral', '-'], review_diff_mode: 'inline', family: 'openai', prompt_mode: 'stdin' },
  gemini: { command: 'gemini', args: ['--yolo'], review_args: [], review_diff_mode: 'inline', family: 'gemini', prompt_mode: 'stdin' },
  grok: { command: 'grok', args: ['--prompt-file', '{prompt_file}', '--cwd', '{worktree}', '--no-memory', '--no-subagents', '--disable-web-search', '--always-approve'], review_args: ['--prompt-file', '{prompt_file}', '--cwd', '{worktree}', '--no-memory', '--no-subagents', '--disable-web-search', '--tools', 'Read,Grep,Glob', '--disallowed-tools', 'Write', '--always-approve'], family: 'grok', prompt_mode: 'file' },
  pi: { command: 'pi', args: ['-p', '--no-session', '--no-mcp', '--no-skills', '--no-approve', '@{prompt_file}'], review_args: ['-p', '--no-session', '--no-mcp', '--no-skills', '--no-approve', '--tools', 'read,grep,find,ls', '@{prompt_file}'], family: 'pi', prompt_mode: 'file' },
};
const QUOTA_RE = /\b429\b|rate[-_ ]?limit|quota exceeded|too many requests|usage limit/i;
const QUOTA_TAIL_CHARS = 2048;
const DIFF_LINE_RE = /^(?:diff --git\b|index [0-9a-f]{7,}|@@ |\\ No newline at end of file|--- |\+\+\+ |[+-]{3}\s|[+-])/;
const ASSERT_LINE_RE = /^(?:not ok\b|ok \d+\b|#|AssertionError\b|assert(?:ion)?(?:[.:\s]|$)|Expected\b|Received\b|actual:|expected:|operator:|Traceback\b|FAILED\b|pytest\b|vitest\b|jest\b)/i;
const CLI_HEAD_RE = /^(?:fatal|error|exception|api error|http error)\b|^(?:HTTP\/\d+(?:\.\d+)?\s+429\b|HTTP\s+429\b|429\b)|^(?:quota exceeded|too many requests|usage limit(?: reached)?|rate[-_ ]?limit(?: exceeded)?)[.!]?$/i;
const MAX_MEM = 262144, MAX_LOG = 2 * 1024 * 1024;
const capTail = (cur: string, add: string, limit = MAX_MEM) => {
  const next = cur + add;
  return next.length > limit ? next.slice(-limit) : next;
};

function readPidFile(file: string): number | null {
  try { const n = Number(fs.readFileSync(file, 'utf8').trim()); return Number.isInteger(n) && n > 0 ? n : null; } catch { return null; }
}

function dispatchMark(id: string): string {
  return `hufu-dispatch:${id.replace(/[^A-Za-z0-9._-]/g, '_')}`;
}

function readProcessCommand(pid: number): string | null {
  try {
    if (process.platform === 'win32') {
      const run = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `(Get-CimInstance Win32_Process -Filter "ProcessId=${Number(pid)}").CommandLine`], { shell: false, windowsHide: true, encoding: 'utf8', timeout: 4000 });
      if (run.error || run.status !== 0) return null;
      return (run.stdout || '').replace(/\r/g, '').trim() || null;
    }
    if (fs.existsSync(`/proc/${pid}/cmdline`)) return fs.readFileSync(`/proc/${pid}/cmdline`).toString('utf8').replace(/\0/g, ' ').trim() || null;
    const run = spawnSync('ps', ['-p', String(pid), '-o', 'command='], { shell: false, windowsHide: true, encoding: 'utf8', timeout: 4000 });
    if (run.error || run.status !== 0) return null;
    return (run.stdout || '').trim() || null;
  } catch { return null; }
}

function hasDispatchMark(command: string, marks: readonly string[]): boolean {
  const norm = (s: string) => s.replace(/\\/g, '/').toLowerCase();
  const hay = norm(command);
  return marks.map((m) => norm(m)).filter(Boolean).some((m) => hay.includes(m));
}

function isAlive(pid: number | null | undefined, group = false): boolean {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return false;
  if (group && process.platform !== 'win32') {
    try { process.kill(-pid, 0); return true; } catch (e) { if ((e as NodeJS.ErrnoException).code === 'EPERM') return true; }
  }
  try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; }
}

const sleepSync = (ms: number) => {
  try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch {}
};

function killPosix(pid: number, sig: NodeJS.Signals): void {
  try { process.kill(-pid, sig); } catch { /* group absent or permission */ }
  try { process.kill(pid, sig); } catch { /* pid vanished */ }
}

function killPid(pid: number | null | undefined, group = false): void {
  if (!isAlive(pid, group) || !pid) return;
  try {
    if (process.platform === 'win32') {
      try { execFileSync('taskkill', ['/T', '/PID', String(pid)], { shell: false, windowsHide: true, stdio: 'ignore' }); } catch { /* already exiting */ }
      const softUntil = Date.now() + 800;
      while (isAlive(pid) && Date.now() < softUntil) sleepSync(50);
      if (isAlive(pid)) {
        try { execFileSync('taskkill', ['/F', '/T', '/PID', String(pid)], { shell: false, windowsHide: true, stdio: 'ignore' }); } catch { /* force kill best-effort */ }
        const hardUntil = Date.now() + 400;
        while (isAlive(pid) && Date.now() < hardUntil) sleepSync(50);
      }
      return;
    }
    if (group) killPosix(pid, 'SIGTERM'); else try { process.kill(pid, 'SIGTERM'); } catch { /* pid vanished */ }
    const softUntil = Date.now() + 800;
    while (isAlive(pid, group) && Date.now() < softUntil) sleepSync(50);
    if (isAlive(pid, group)) {
      if (group) killPosix(pid, 'SIGKILL'); else try { process.kill(pid, 'SIGKILL'); } catch { /* pid vanished */ }
      const hardUntil = Date.now() + 400;
      while (isAlive(pid, group) && Date.now() < hardUntil) sleepSync(50);
    }
  } catch { /* liveness is rechecked by the caller */ }
}

function resolveSpec(executor: string): ExecutorSpec | null {
  const custom = envJson<Record<string, ExecutorSpec>>('HUFU_RUNNER_EXECUTORS_JSON');
  if (custom?.[executor]?.command) return custom[executor]!;
  const lo = executor.toLowerCase();
  return PRESETS[lo] ?? null;
}

function familyOfSpec(executor: string, spec: ExecutorSpec): string {
  const fams = envJson<Record<string, string>>('HUFU_RUNNER_FAMILIES_JSON');
  const apply = (s: string) => normalizeFamilyName(s) || s.trim().toLowerCase();
  if (fams) {
    const exact = fams[executor] ?? fams[executor.toLowerCase()];
    if (exact) return apply(exact);
  }
  if (spec.family) return apply(spec.family);
  const cmdBase = path.basename(spec.command).replace(/\.(?:exe|cmd|bat|mjs|cjs|js)$/i, '');
  return normalizeFamilyName(executor) || normalizeFamilyName(cmdBase) || '';
}

function expandArgs(rawArgs: string[], req: DispatchRequest, model: string, thinking: string): string[] {
  const map: Record<string, string> = {
    '{prompt_file}': req.prompt_path, '{worktree}': req.worktree, '{branch}': req.branch,
    '{role}': req.role, '{ticket_id}': req.ticket_id, '{dispatch_id}': req.dispatch_id,
    ...(model ? { '{model}': model } : {}),
    ...(thinking ? { '{thinking}': thinking } : {}),
  };
  return rawArgs.map((a) => Object.entries(map).reduce((s, [k, v]) => s.split(k).join(v), a));
}

function resolveBin(cmd: string, args: string[]): { bin: string; args: string[] } {
  if (/\.(?:mjs|cjs|js)$/i.test(cmd)) return { bin: process.execPath, args: [cmd, ...args] };
  if (process.platform !== 'win32' || /\.(?:exe|com)$/i.test(cmd)) return { bin: cmd, args };
  const dirs = (process.env.PATH ?? '').split(path.delimiter).filter(Boolean);
  const direct = (p: string) => { try { return fs.statSync(p).isFile(); } catch { return false; } };
  if (path.isAbsolute(cmd)) {
    if (direct(cmd) && !/\.(?:cmd|bat)$/i.test(cmd)) return { bin: cmd, args };
  } else {
    for (const d of dirs) { const exe = path.join(d, `${cmd}.exe`); if (direct(exe)) return { bin: exe, args }; }
    if (cmd.toLowerCase() === 'claude') {
      const localExe = path.join(os.homedir(), '.local', 'bin', 'claude.exe');
      if (direct(localExe)) return { bin: localExe, args };
    }
  }
  const cmdFile = path.isAbsolute(cmd) ? (/\.(?:cmd|bat)$/i.test(cmd) && direct(cmd) ? cmd : '') : dirs.flatMap((d) => [path.join(d, `${cmd}.cmd`), path.join(d, `${cmd}.bat`)]).find(direct);
  if (cmdFile) {
    try {
      const txt = fs.readFileSync(cmdFile, 'utf8');
      const m = txt.match(/"%dp0%\\([^"\r\n]+\.(?:cjs|mjs|js))"/i) ?? txt.match(/"%~dp0([^"\r\n]+\.(?:cjs|mjs|js))"/i);
      if (m?.[1]) {
        const entry = path.resolve(path.dirname(cmdFile), m[1].replace(/\\/g, path.sep));
        if (direct(entry)) return { bin: process.execPath, args: [entry, ...args] };
      }
    } catch {}
  }
  return { bin: cmd, args };
}

function gitHead(worktree: string): string | null {
  try {
    const sha = execFileSync('git', ['-C', worktree, 'rev-parse', 'HEAD'], { encoding: 'utf8', shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    return isSha40(sha) ? sha : null;
  } catch { return null; }
}

function textField(v: unknown): string {
  return typeof v === 'string' ? v.trim() : '';
}

/** 与 `{thinking}` 替换使用同一档位：请求优先，其次执行器配置。 */
function resolvedThinking(req: DispatchRequest, spec: ExecutorSpec): string {
  return textField(req.thinking) || textField(spec.thinking);
}

function modelFromArgs(args: readonly string[]): string {
  for (let i = 0; i < args.length; i++) {
    const a = args[i] ?? '';
    if (a === '--') break;
    if ((a === '--model' || a === '-m') && args[i + 1]) {
      const next = args[i + 1]!.trim();
      if (next && !next.startsWith('-') && !next.includes('{')) return next;
    }
    const eq = /^--model=(.*)$/.exec(a);
    const inline = eq?.[1]?.trim() ?? '';
    if (inline && !inline.includes('{')) return inline;
  }
  return '';
}

function hasModelFlag(args: readonly string[]): boolean {
  for (const a of args) {
    if (a === '--') break;
    if (a === '--model' || a === '-m' || a.startsWith('--model=')) return true;
  }
  return false;
}

/** 回执模型取最终 argv，不采用请求里未进入启动参数的 model。 */
function launchedModel(args: readonly string[], raw: readonly string[], specModel: string): string {
  const flagged = modelFromArgs(args);
  if (flagged) return flagged;
  if (specModel && raw.some((x) => x.includes('{model}'))) return specModel;
  return '';
}

function thinkingFromArgs(args: readonly string[]): string {
  for (let i = 0; i < args.length; i++) {
    const a = args[i] ?? '';
    if (a === '--') break;
    if ((a === '--effort' || a === '--reasoning-effort' || a === '--thinking') && args[i + 1]) {
      const next = args[i + 1]!.trim();
      if (next && !next.startsWith('-') && !next.includes('{')) return next;
    }
    const eq = /^--(?:effort|reasoning-effort|thinking)=(.*)$/.exec(a);
    const inline = eq?.[1]?.trim() ?? '';
    if (inline && !inline.includes('{')) return inline;
    if ((a === '-c' || a === '--config') && args[i + 1]) {
      const m = /^model_reasoning_effort\s*=\s*["']?([^"'\s]+)["']?$/i.exec(args[i + 1]!.trim());
      if (m?.[1] && !m[1].includes('{')) return m[1];
    }
  }
  return '';
}

function launchedThinking(args: readonly string[], raw: readonly string[], req: DispatchRequest, spec: ExecutorSpec): string {
  const flagged = thinkingFromArgs(args);
  if (flagged) return flagged;
  return resolvedThinking(req, spec);
}

function isQuotaNoiseLine(raw: string): boolean {
  if (!raw || raw[0] === ' ' || raw[0] === '\t') return true;
  const s = raw.trim();
  return !s || DIFF_LINE_RE.test(s) || ASSERT_LINE_RE.test(s);
}

function protocolQuota(line: string): boolean {
  if (!line.startsWith('{') || !line.endsWith('}')) return false;
  try {
    const obj = JSON.parse(line) as unknown;
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false;
    const rec = obj as Record<string, unknown>;
    const err = rec.error;
    const errObj = err && typeof err === 'object' && !Array.isArray(err) ? err as Record<string, unknown> : null;
    const status = rec.status ?? rec.status_code ?? rec.code ?? errObj?.status ?? errObj?.code ?? errObj?.status_code;
    const isErr = rec.type === 'error' || rec.is_error === true || err != null || status === 429 || status === '429';
    return Boolean(isErr) && QUOTA_RE.test(line);
  } catch {
    return false;
  }
}

/** 非 0 退出只看 stderr 末段 2KB：CLI 错误头或协议 JSON 尾，跳过断言与 diff 上下文。 */
function quotaFromStderrTail(stderr: string): boolean {
  if (!stderr) return false;
  let tail = stderr.length > QUOTA_TAIL_CHARS ? stderr.slice(-QUOTA_TAIL_CHARS) : stderr;
  if (stderr.length > QUOTA_TAIL_CHARS) {
    const nl = tail.indexOf('\n');
    if (nl >= 0) tail = tail.slice(nl + 1);
  }
  const kept: string[] = [];
  for (const raw of tail.split(/\r?\n/)) {
    if (!raw.trim() || isQuotaNoiseLine(raw)) continue;
    kept.push(raw.trim());
  }
  for (let i = kept.length - 1; i >= 0; i--) {
    const ln = kept[i]!;
    if (ln.startsWith('{') && ln.endsWith('}')) {
      if (protocolQuota(ln)) return true;
      break;
    }
  }
  return kept.some((ln) => CLI_HEAD_RE.test(ln) && QUOTA_RE.test(ln));
}

function cmdSpawn(spec: ExecutorSpec, req: DispatchRequest, promptText: string): { bin: string; args: string[]; stdinText: string | null; modelVersion: string; thinkingTier: string } {
  const raw = req.role === 'review' && Array.isArray(spec.review_args) ? spec.review_args : (spec.args ?? []);
  const specModel = textField(spec.model);
  const templateThinking = resolvedThinking(req, spec);
  const args = expandArgs(raw, req, specModel, templateThinking);
  if (specModel && !raw.some((x) => x.includes('{model}')) && !hasModelFlag(args)) {
    const pos = args.findIndex((a, i) => a === '--' || (a === '-' && i === args.length - 1));
    args.splice(pos >= 0 ? pos : args.length, 0, '--model', specModel);
  }
  const modelVersion = launchedModel(args, raw, specModel);
  const thinkingTier = launchedThinking(args, raw, req, spec);
  const mode = spec.prompt_mode === 'file' ? 'file' : 'stdin';
  let stdinText: string | null = null;
  if (mode === 'file') { if (!raw.some((x) => x.includes('{prompt_file}'))) args.push(req.prompt_path); }
  else stdinText = promptText;
  return { ...resolveBin(spec.command, args), stdinText, modelVersion, thinkingTier };
}

/** 仅在有界尾窗上执行脱敏，再取 1200 字尾部，既防切掉前缀漏密又防百万字节拖慢耗时。 */
function tailSummary(text: string): string {
  let slice = text.length > 8192 ? text.slice(-8192) : text;
  if (text.length > 8192) {
    const nl = slice.indexOf('\n');
    slice = nl >= 0 && nl < 4096 ? slice.slice(nl + 1) : text.slice(-4096);
  }
  const clean = redactInlineDiff(redactSecrets(slice).text).trim();
  return clean.length > 1200 ? clean.slice(-1200) : clean;
}

const ANSI_RE = /\x1b\[[0-9;]*[A-Za-z]/g;
const SILENCE_DEFAULT_MS = 15 * 60 * 1000;
const TAIL_GRACE_DEFAULT_MS = 30_000;
const SAFETY_CAP_MS = 6 * 60 * 60 * 1000;
const MAX_DISK_LOG = 8 * 1024 * 1024;
const MAX_JSON_LOG = 4 * 1024 * 1024;
const STEP_KEEP = 8;
const STEP_MAX = 160;
const ACTIVITY_MAX = 120;

type LimitFields = { hard_timeout_ms?: number; silence_ms?: number; tail_grace_ms?: number };

/** 显式毫秒配置。缺省、非数字或越界返回 null，调用方再决定默认值。 */
function configuredMs(value: unknown, min: number, max: number): number | null {
  const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : Number.NaN;
  if (!Number.isFinite(n)) return null;
  const ms = Math.floor(n);
  if (ms < min || ms > max) return null;
  return ms;
}

function firstMs(min: number, max: number, ...values: unknown[]): number | null {
  for (const value of values) {
    const ms = configuredMs(value, min, max);
    if (ms !== null) return ms;
  }
  return null;
}

/** 长串 base64 或超长无空格 token 不进入 activity / recent_steps。 */
function isBase64Chunk(line: string): boolean {
  const s = line.trim();
  if (!s || /\s/.test(s)) return false;
  return /^[A-Za-z0-9+/_-]{64,}={0,2}$/.test(s);
}

function isBase64Tail(line: string): boolean {
  const s = line.trim();
  return Boolean(s) && !/\s/.test(s) && /^[A-Za-z0-9+/]{8,}={0,2}$/.test(s);
}

function isGarbageLine(line: string, prevWasBase64 = false): boolean {
  const s = line.trim();
  if (!s) return true;
  if (!/\s/.test(s) && s.length >= 180) return true;
  if (isBase64Chunk(s)) return true;
  if (prevWasBase64 && isBase64Tail(s)) return true;
  if (/[A-Za-z0-9+/]{100,}={0,2}/.test(s)) return true;
  return false;
}

const LIVE_CONTEXT_LINES = 8;
const DANGLING_KV_RE = /(?:^|[^A-Za-z0-9_])["']?[A-Za-z0-9_]*(?:token|secret|password|api_key|private_key|credential)["']?[ \t]*[:=][ \t]*["']?$/i;
const DANGLING_BEARER_RE = /(?:^|[^A-Za-z0-9_])bearer[ \t]*$/i;

/** 单行再脱敏。键值要整段处理后再截断，避免 120 字边界把 API_KEY 切开后漏进实时状态。 */
function redactLiveLine(text: string): string {
  return redactInlineDiff(redactSecrets(text).text).replace(/\s+/g, ' ').trim();
}

/**
 * 下一行才出现的 API_KEY / Bearer 值，必须和上一行键一起交给 redactInlineDiff。
 * 返回的 step 已脱敏；keep 是原始行，仅留在内存窗口里供下一行配对。
 */
function liveStep(line: string, prior: readonly string[], prevWasBase64 = false): { step: string; keep: string; base64: boolean } {
  const physical = line.replace(ANSI_RE, '').replace(/[ \t]+$/g, '');
  const raw = physical.replace(/\s+/g, ' ').trim();
  if (!raw) return { step: '', keep: '', base64: false };
  if (isGarbageLine(raw, prevWasBase64)) return { step: '', keep: '', base64: isBase64Chunk(raw) || (prevWasBase64 && isBase64Tail(raw)) };
  if ((raw.startsWith('{') && raw.endsWith('}')) || (raw.startsWith('[') && raw.endsWith(']'))) return { step: '', keep: '', base64: false };
  const window = [...prior, physical].slice(-LIVE_CONTEXT_LINES);
  const redactedLines = redactInlineDiff(redactSecrets(window.join('\n')).text).split(/\r?\n/).map((s) => s.replace(/\s+/g, ' ').trim()).filter(Boolean);
  let last = redactedLines[redactedLines.length - 1] ?? '';
  if (!last) return { step: '', keep: physical, base64: false };
  const again = redactLiveLine(last);
  if (again) last = again;
  if (isGarbageLine(last, prevWasBase64)) return { step: '', keep: physical, base64: false };
  const prev = prior[prior.length - 1] ?? '';
  const dangling = DANGLING_KV_RE.test(prev) || DANGLING_BEARER_RE.test(prev);
  if (dangling && !/\s/.test(raw) && raw.length >= 8 && (last.includes(raw) || raw === last)) return { step: '', keep: physical, base64: false };
  return { step: last.length > STEP_MAX ? last.slice(0, STEP_MAX) : last, keep: physical, base64: false };
}

function seesEndMarker(line: string, role: DispatchRequest['role']): boolean {
  const s = line.trim();
  if (!s) return false;
  if (role === 'review' && /^VERDICT:\s*(?:PASS|FAIL|ASK)\b/i.test(s)) return true;
  if (!s.startsWith('{') || !s.endsWith('}')) return false;
  try {
    const obj = JSON.parse(s) as { type?: unknown };
    return obj?.type === 'result' || obj?.type === 'turn.completed' || obj?.type === 'end';
  } catch {
    return false;
  }
}

function seesProtocolError(line: string): boolean {
  const s = line.trim();
  if (!s.startsWith('{') || !s.endsWith('}')) return false;
  try {
    const obj = JSON.parse(s) as { type?: unknown; is_error?: unknown; subtype?: unknown };
    if (!obj || typeof obj !== 'object') return false;
    if (obj.is_error === true || obj.type === 'error') return true;
    return obj.type === 'result' && obj.subtype === 'error';
  } catch {
    return false;
  }
}

/** 工作树浅层最新 mtime。跳过 .git / node_modules，用于识别仍在改文件的活跃子进程。 */
function treeStamp(dir: string): number {
  let max = 0;
  let seen = 0;
  const walk = (current: string, depth: number) => {
    if (seen > 2000 || depth < 0) return;
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(current, { withFileTypes: true }); } catch { return; }
    for (const ent of entries) {
      if (seen++ > 2000) return;
      if (ent.name === '.git' || ent.name === 'node_modules') continue;
      const full = path.join(current, ent.name);
      try {
        const st = fs.statSync(full);
        if (st.mtimeMs > max) max = st.mtimeMs;
      } catch { continue; }
      if (ent.isDirectory()) walk(full, depth - 1);
    }
  };
  walk(dir, 1);
  return max;
}

function handleStart(reqFile: string): number {
  const req = readJson<DispatchRequest>(reqFile);
  if (!req?.dispatch_id || !req.receipt_path || !req.worktree || !req.prompt_path || !req.executor) {
    process.stdout.write(JSON.stringify({ schema_version: 1, dispatch_id: req?.dispatch_id ?? '', remote: 'dead', kind: 'error', error_code: 'SPAWN_FAIL', summary: 'invalid dispatch request' }));
    return 1;
  }
  if (req.host && req.host !== 'local') {
    const err: DispatchObservation = { schema_version: 1, dispatch_id: req.dispatch_id, remote: 'dead', kind: 'error', error_code: 'UNSUPPORTED', summary: `builtin local-runner supports host=local only (got ${req.host})` };
    writeJsonAtomic(req.receipt_path, err);
    process.stdout.write(JSON.stringify(err));
    return 0;
  }
  const spec = resolveSpec(req.executor);
  if (!spec) {
    const err: DispatchObservation = { schema_version: 1, dispatch_id: req.dispatch_id, remote: 'dead', kind: 'error', error_code: 'UNSUPPORTED', summary: `unknown executor: ${req.executor} (configure runner.executors)` };
    writeJsonAtomic(req.receipt_path, err);
    process.stdout.write(JSON.stringify(err));
    return 0;
  }
  const runDir = path.dirname(req.receipt_path);
  const statePath = path.join(runDir, 'state.json');
  const diskSpec: ExecutorSpec = { ...spec };
  delete diskSpec.env;
  const state: StateFile = { req, spec: diskSpec, started_at: new Date().toISOString() };
  const started: DispatchObservation = { schema_version: 1, dispatch_id: req.dispatch_id, remote: 'alive', kind: 'started' };
  writeJsonAtomic(statePath, state);
  writeJsonAtomic(req.receipt_path, started);
  const workerEnv: NodeJS.ProcessEnv = { ...process.env };
  if (spec.env && Object.keys(spec.env).length) workerEnv.HUFU_SPEC_ENV_JSON = JSON.stringify(spec.env);
  const worker = spawn(process.execPath, [fileURLToPath(import.meta.url), 'worker', '--state', statePath, '--mark', dispatchMark(req.dispatch_id)], { detached: true, stdio: 'ignore', windowsHide: true, shell: false, env: workerEnv });
  if (worker.pid) fs.writeFileSync(path.join(runDir, 'worker.pid'), String(worker.pid), 'utf8');
  worker.unref();
  process.stdout.write(JSON.stringify(started));
  return 0;
}

function handleStatus(reqFile: string): number {
  const req = readJson<{ dispatch_id?: string; receipt_path?: string }>(reqFile);
  const id = req?.dispatch_id ?? '', rPath = req?.receipt_path ?? '';
  const receipt = rPath ? readJson<DispatchObservation>(rPath) : null;
  if (receipt && (receipt.remote === 'dead' || receipt.remote === 'unknown')) { process.stdout.write(JSON.stringify(receipt)); return 0; }
  const runDir = rPath ? path.dirname(rPath) : '';
  const state = runDir ? readJson<StateFile>(path.join(runDir, 'state.json')) : null;
  const workerPid = runDir ? readPidFile(path.join(runDir, 'worker.pid')) : null;
  const childPid = runDir ? readPidFile(path.join(runDir, 'child.pid')) : null;
  if (state && state.req?.dispatch_id === id && (isAlive(workerPid) || isAlive(childPid))) {
    const live = runDir ? readJson<{ activity?: unknown }>(path.join(runDir, 'live.json')) : null;
    const activityRaw = typeof live?.activity === 'string' ? redactLiveLine(live.activity).slice(0, ACTIVITY_MAX) : '';
    const activity = activityRaw || undefined;
    process.stdout.write(JSON.stringify({ schema_version: 1, dispatch_id: id, remote: 'alive', kind: 'started', ...(activity ? { activity } : {}) } satisfies DispatchObservation));
    return 0;
  }
  const latest = rPath ? readJson<DispatchObservation>(rPath) : null;
  if (latest && (latest.remote === 'dead' || latest.remote === 'unknown')) { process.stdout.write(JSON.stringify(latest)); return 0; }
  const dead: DispatchObservation = { schema_version: 1, dispatch_id: id, remote: 'dead', kind: 'error', summary: 'worker exited without receipt' };
  if (rPath) writeJsonAtomic(rPath, dead);
  process.stdout.write(JSON.stringify(dead));
  return 0;
}

function handleCancel(reqFile: string): number {
  const req = readJson<{ dispatch_id?: string; receipt_path?: string }>(reqFile);
  const id = req?.dispatch_id ?? '', rPath = req?.receipt_path ?? '';
  const receipt = rPath ? readJson<DispatchObservation>(rPath) : null;
  if (receipt?.remote === 'dead') { process.stdout.write(JSON.stringify({ schema_version: 1, dispatch_id: id, remote: 'dead' })); return 0; }
  const runDir = rPath ? path.dirname(rPath) : '';
  const state = runDir ? readJson<StateFile>(path.join(runDir, 'state.json')) : null;
  if (!state || state.req?.dispatch_id !== id) {
    process.stdout.write(JSON.stringify({ schema_version: 1, dispatch_id: id, remote: 'unknown' }));
    return 0;
  }
  const workerPid = runDir ? readPidFile(path.join(runDir, 'worker.pid')) : null;
  const childPid = runDir ? readPidFile(path.join(runDir, 'child.pid')) : null;
  if (runDir) writeJsonAtomic(path.join(runDir, 'cancel.flag'), { cancelled_at: new Date().toISOString() });
  const marks = [dispatchMark(id), path.join(runDir, 'state.json')];
  let remote: 'dead' | 'unknown' = 'dead';
  if (isAlive(workerPid)) {
    const cmd = readProcessCommand(workerPid!);
    if (cmd === null) {
      remote = 'unknown';
    } else if (!hasDispatchMark(cmd, marks)) {
      remote = isAlive(childPid, true) ? 'unknown' : 'dead';
    } else {
      killPid(childPid, true);
      killPid(workerPid, true);
      const childPidAfter = runDir ? readPidFile(path.join(runDir, 'child.pid')) : null;
      if (childPidAfter && childPidAfter !== childPid) killPid(childPidAfter, true);
      remote = (!isAlive(childPid, true) && !isAlive(childPidAfter, true) && !isAlive(workerPid, true)) ? 'dead' : 'unknown';
    }
  } else {
    killPid(childPid, true);
    const childPidAfter = runDir ? readPidFile(path.join(runDir, 'child.pid')) : null;
    if (childPidAfter && childPidAfter !== childPid) killPid(childPidAfter, true);
    remote = (!isAlive(childPid, true) && !isAlive(childPidAfter, true)) ? 'dead' : 'unknown';
  }
  if (remote === 'dead' && rPath && !receipt?.remote?.match(/^(?:dead|unknown)$/)) {
    writeJsonAtomic(rPath, { schema_version: 1, dispatch_id: id, remote: 'dead', kind: 'error', summary: 'cancelled' } satisfies DispatchObservation);
  }
  process.stdout.write(JSON.stringify({ schema_version: 1, dispatch_id: id, remote }));
  return 0;
}

async function handleWorker(statePath: string): Promise<number> {
  const state = readJson<StateFile>(statePath);
  if (!state) return 1;
  const injected = envJson<Record<string, string>>('HUFU_SPEC_ENV_JSON');
  delete process.env.HUFU_SPEC_ENV_JSON;
  const spec: ExecutorSpec = injected ? { ...state.spec, env: injected } : state.spec;
  const { req } = state, runDir = path.dirname(req.receipt_path), childPidFile = path.join(runDir, 'child.pid'), livePath = path.join(runDir, 'live.json');
  if (fs.existsSync(path.join(runDir, 'cancel.flag'))) {
    writeJsonAtomic(req.receipt_path, { schema_version: 1, dispatch_id: req.dispatch_id, remote: 'dead', kind: 'error', summary: 'cancelled before spawn' } satisfies DispatchObservation);
    return 0;
  }
  let promptText = '';
  try { promptText = fs.readFileSync(req.prompt_path, 'utf8'); } catch (e) {
    writeJsonAtomic(req.receipt_path, { schema_version: 1, dispatch_id: req.dispatch_id, remote: 'dead', kind: 'error', error_code: 'SPAWN_FAIL', summary: `failed to read prompt: ${(e as Error).message}` } satisfies DispatchObservation);
    return 0;
  }
  let spawnReq = req;
  if (req.role === 'review' && spec.review_diff_mode === 'inline') {
    if (!isSha40(req.base_sha) || !isSha40(req.head_sha)) {
      writeJsonAtomic(req.receipt_path, { schema_version: 1, dispatch_id: req.dispatch_id, remote: 'dead', kind: 'error', error_code: 'SPAWN_FAIL', summary: 'inline review requires valid 40-char base_sha and head_sha' } satisfies DispatchObservation);
      return 0;
    }
    const diffRange = `${req.base_sha}..${req.head_sha}`;
    const rawCap = Number(spec.review_diff_max_bytes);
    const capBytes = Number.isFinite(rawCap) ? Math.min(524_288, Math.max(1024, Math.floor(rawCap))) : 122_880;
    const gitDiffSync = (gArgs: string[]) => execFileSync('git', ['-C', req.worktree, ...gArgs], { encoding: 'utf8', shell: false, windowsHide: true, maxBuffer: 4 * 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }, stdio: ['ignore', 'pipe', 'pipe'] });
    let statOut = '', diffOut = '';
    try {
      statOut = gitDiffSync(['diff', '--stat', diffRange]);
      diffOut = gitDiffSync(['diff', diffRange]);
    } catch (e) {
      const err = e as { stderr?: unknown; message?: string };
      const msg = (typeof err.stderr === 'string' ? err.stderr : err.message || 'git diff failed').trim().slice(0, 200);
      writeJsonAtomic(req.receipt_path, { schema_version: 1, dispatch_id: req.dispatch_id, remote: 'dead', kind: 'error', error_code: 'SPAWN_FAIL', summary: `inline review git diff failed: ${msg}` } satisfies DispatchObservation);
      return 0;
    }
    const fence = '```';
    const blocks: string[] = [];
    const safeStat = redactInlineDiff(statOut.trim());
    if (safeStat) blocks.push(`### diff --stat\n${fence}text\n${safeStat.slice(0, 4000)}\n${fence}`);
    const safeDiff = redactInlineDiff(diffOut);
    const rawBuf = Buffer.from(safeDiff, 'utf8');
    let clipped = safeDiff;
    if (rawBuf.length > capBytes) {
      let end = capBytes;
      while (end > 0 && (rawBuf[end]! & 0xc0) === 0x80) end -= 1;
      clipped = `${rawBuf.subarray(0, end).toString('utf8')}\n... [diff truncated at ${capBytes} bytes]`;
    }
    blocks.push(clipped.trim() ? `### diff\n${fence}diff\n${clipped.trim()}\n${fence}` : `(empty diff for ${diffRange})`);
    promptText = `${redactInlineDiff(promptText).trimEnd()}\n\n## Inline Diff (read-only reference)\n\n${blocks.join('\n\n')}\n`;
    if (spec.prompt_mode === 'file') {
      const inlinePath = path.join(runDir, 'prompt-inline.md');
      fs.writeFileSync(inlinePath, promptText, 'utf8');
      spawnReq = { ...req, prompt_path: inlinePath };
    }
  }
  const { bin, args, stdinText, modelVersion, thinkingTier } = cmdSpawn(spec, spawnReq, promptText);
  const limits = req as DispatchRequest & LimitFields;
  const specLimits = spec as ExecutorSpec & LimitFields;
  const explicitTimeoutMs = firstMs(200, SAFETY_CAP_MS, req.timeout_ms, spec.timeout_ms, process.env.HUFU_WORKER_TIMEOUT_MS);
  const hardTimeoutMs = firstMs(200, SAFETY_CAP_MS, limits.hard_timeout_ms, specLimits.hard_timeout_ms, process.env.HUFU_HARD_TIMEOUT_MS);
  const silenceMs = firstMs(200, SAFETY_CAP_MS, limits.silence_ms, specLimits.silence_ms, process.env.HUFU_SILENCE_MS) ?? SILENCE_DEFAULT_MS;
  const tailGraceMs = firstMs(200, 120_000, limits.tail_grace_ms, specLimits.tail_grace_ms, process.env.HUFU_TAIL_GRACE_MS) ?? TAIL_GRACE_DEFAULT_MS;
  const safetyCapMs = configuredMs(process.env.HUFU_SAFETY_CAP_MS, 60_000, 24 * 60 * 60 * 1000) ?? SAFETY_CAP_MS;
  const graceMs = explicitTimeoutMs !== null ? Math.min(120_000, Math.max(200, Math.floor(explicitTimeoutMs / 2))) : 0;
  const minLimit = Math.min(explicitTimeoutMs ?? SAFETY_CAP_MS, hardTimeoutMs ?? SAFETY_CAP_MS, silenceMs, tailGraceMs);
  const checkMs = Math.min(1000, Math.max(50, Math.floor(minLimit / 4)));
  let spawnedPid: number | undefined;
  let childStartedMs: number | null = null;
  let childFinishedMs: number | null = null;
  let firedLimit = hardTimeoutMs ?? explicitTimeoutMs ?? safetyCapMs;
  let watcher: fs.FSWatcher | null = null;
  const startedAt = performance.now();
  const logPath = path.join(runDir, 'output.log');
  const asyncTaskkill = (pid: number, force: boolean) => {
    try { const k = spawn('taskkill', [...(force ? ['/F'] : []), '/T', '/PID', String(pid)], { shell: false, windowsHide: true, stdio: 'ignore' }); k.on('error', () => {}); } catch {}
  };
  const res = await new Promise<{ code: number | null; stdout: string; stderr: string; stdoutJsonLog: string; stderrJsonLog: string; logWrittenBytes: number; errCode?: string; timedOut?: boolean; cancelled?: boolean; settled?: boolean; reaped?: boolean; sawProtocolError?: boolean; stdinErr?: string }>((resolve) => {
    let stdout = '', stderr = '', stdoutJsonLog = '', stderrJsonLog = '', done = false, stdinErr = '', killReason: 'timeout' | 'cancel' | 'settle' | null = null;
    let lastAct = '', lastOutputAt = 0, lastFsAt = 0, lastLiveWriteAt = 0, sawOutput = false, liveWritten = false, stalled = false, markerArmed = false, sawProtocolError = false, logBytes = 0, liveQueued = false;
    let prevStamp = 0;
    const recentSteps: string[] = [];
    let lastOutputIso = new Date().toISOString();
    let timer: ReturnType<typeof setInterval> | undefined;
    let hardTimer: ReturnType<typeof setTimeout> | undefined;
    let giveUpTimer: ReturnType<typeof setTimeout> | undefined;
    let settleTimer: ReturnType<typeof setTimeout> | undefined;
    const env = buildWorkerEnv(process.env, spec.env_passthrough, spec.env);
    const closeWatcher = () => { try { watcher?.close(); } catch { /* already closed */ } watcher = null; };
    const clearAllTimers = () => {
      if (timer) clearInterval(timer);
      if (hardTimer) clearTimeout(hardTimer);
      if (giveUpTimer) clearTimeout(giveUpTimer);
      if (settleTimer) clearTimeout(settleTimer);
      closeWatcher();
    };
    const flushLive = () => {
      const steps = recentSteps.slice(-STEP_KEEP).map((step) => {
        const clean = redactLiveLine(step);
        return clean.length > STEP_MAX ? clean.slice(0, STEP_MAX) : clean;
      }).filter(Boolean);
      const activity = lastAct ? redactLiveLine(lastAct).slice(0, ACTIVITY_MAX) : '';
      const body: Record<string, unknown> = {
        recent_steps: steps,
        last_output_at: lastOutputIso,
        stalled,
        updated_at: new Date().toISOString(),
      };
      if (activity) body.activity = activity;
      try {
        writeJsonAtomic(livePath, body);
        liveWritten = true;
        lastLiveWriteAt = performance.now();
      } catch { /* live feed is best-effort */ }
    };
    const scheduleLive = () => {
      if (liveQueued) return;
      liveQueued = true;
      queueMicrotask(() => { liveQueued = false; if (!done) flushLive(); });
    };
    const markOutput = () => {
      const monoNow = performance.now();
      lastOutputAt = monoNow;
      lastOutputIso = new Date().toISOString();
      sawOutput = true;
      if (stalled) {
        stalled = false;
        flushLive();
      } else if (!liveWritten || monoNow - lastLiveWriteAt >= 500) {
        scheduleLive();
      }
    };
    const appendLog = (text: string) => {
      if (!text || logBytes >= MAX_DISK_LOG) return;
      const room = MAX_DISK_LOG - logBytes;
      const piece = text.length > room ? text.slice(0, room) : text;
      try { fs.appendFileSync(logPath, piece, 'utf8'); logBytes += Buffer.byteLength(piece, 'utf8'); } catch { /* tail file is best-effort until the final write */ }
    };
    const settle = (extra: { code: number | null; errCode?: string; reaped: boolean }) => {
      if (done) return;
      done = true;
      childFinishedMs = Date.now();
      flushLive();
      clearAllTimers();
      resolve({
        code: killReason === 'cancel' || killReason === 'timeout' ? null : extra.code,
        stdout,
        stderr,
        stdoutJsonLog,
        stderrJsonLog,
        logWrittenBytes: logBytes,
        ...(extra.errCode ? { errCode: extra.errCode } : {}),
        ...(killReason === 'timeout' ? { timedOut: true } : {}),
        ...(killReason === 'cancel' ? { cancelled: true } : {}),
        ...(killReason === 'settle' ? { settled: true } : {}),
        ...(sawProtocolError ? { sawProtocolError: true } : {}),
        reaped: extra.reaped,
        stdinErr,
      });
    };
    const finishKill = (why: 'timeout' | 'cancel' | 'settle') => {
      if (done || killReason) return;
      killReason = why;
      if (timer) clearInterval(timer);
      if (settleTimer) { clearTimeout(settleTimer); settleTimer = undefined; }
      const pid = child.pid;
      if (!pid) { settle({ code: null, reaped: true }); return; }
      if (process.platform === 'win32') asyncTaskkill(pid, false); else killPosix(pid, 'SIGTERM');
      hardTimer = setTimeout(() => {
        if (done) return;
        if (process.platform === 'win32') asyncTaskkill(pid, true); else killPosix(pid, 'SIGKILL');
        try { child.kill('SIGKILL'); } catch { /* pid vanished */ }
      }, 800);
      giveUpTimer = setTimeout(() => { settle({ code: null, reaped: false }); }, 2800);
    };
    const armSettle = () => {
      if (markerArmed || done || killReason) return;
      markerArmed = true;
      settleTimer = setTimeout(() => finishKill('settle'), tailGraceMs);
    };
    const bindStream = (stream: NodeJS.ReadableStream | null, sink: (text: string) => void, onJsonLine: (jsonLine: string) => void) => {
      const dec = new StringDecoder('utf8');
      let pending = '';
      let ended = false;
      let prevBase64 = false;
      const rawWindow: string[] = [];
      const onLine = (line: string) => {
        const trimmed = line.trim();
        if (seesEndMarker(trimmed, req.role)) armSettle();
        if (seesProtocolError(trimmed)) sawProtocolError = true;
        if (trimmed.startsWith('{') && trimmed.endsWith('}')) onJsonLine(trimmed);
        const { step, keep, base64 } = liveStep(line, rawWindow, prevBase64);
        prevBase64 = base64;
        if (keep) {
          rawWindow.push(keep);
          if (rawWindow.length > LIVE_CONTEXT_LINES) rawWindow.splice(0, rawWindow.length - LIVE_CONTEXT_LINES);
        }
        if (!step || recentSteps[recentSteps.length - 1] === step) return;
        recentSteps.push(step);
        if (recentSteps.length > STEP_KEEP) recentSteps.splice(0, recentSteps.length - STEP_KEEP);
        lastAct = step;
        scheduleLive();
      };
      const take = (text: string, final: boolean) => {
        if (text) sink(text);
        pending += text;
        for (;;) {
          const nl = pending.indexOf('\n');
          if (nl < 0) break;
          let line = pending.slice(0, nl);
          pending = pending.slice(nl + 1);
          if (line.endsWith('\r')) line = line.slice(0, -1);
          onLine(line);
        }
        if (pending.length > MAX_MEM) { onLine(pending); pending = ''; }
        if (final && pending) {
          const line = pending.endsWith('\r') ? pending.slice(0, -1) : pending;
          pending = '';
          if (line) onLine(line);
        }
      };
      stream?.on('data', (chunk: Buffer | string) => {
        if (ended) return;
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        if (buf.length) markOutput();
        take(dec.write(buf), false);
      });
      stream?.on('end', () => {
        if (ended) return;
        ended = true;
        take(dec.end(), true);
      });
    };
    const noteFs = () => {
      const stamp = treeStamp(req.worktree);
      if (stamp > prevStamp) lastFsAt = performance.now();
      prevStamp = stamp;
    };
    childStartedMs = Date.now();
    prevStamp = treeStamp(req.worktree);
    const child = spawn(bin, args, { cwd: req.worktree, shell: false, windowsHide: true, env, stdio: ['pipe', 'pipe', 'pipe'], ...(process.platform !== 'win32' ? { detached: true } : {}) });
    spawnedPid = child.pid;
    if (child.pid) try { fs.writeFileSync(childPidFile, String(child.pid), 'utf8'); } catch { /* status falls back to the worker pid */ }
    try {
      watcher = fs.watch(req.worktree, { recursive: true }, (_event, filename) => {
        const name = filename == null ? '' : String(filename);
        if (!name || name === '.git' || name.startsWith('.git/') || name.startsWith('.git\\')) return;
        lastFsAt = performance.now();
      });
      watcher.on('error', () => {});
    } catch { watcher = null; }
    bindStream(
      child.stdout,
      (text) => { stdout = capTail(stdout, text); appendLog(text); },
      (jl) => { if (stdoutJsonLog.length + jl.length + 1 <= MAX_JSON_LOG) stdoutJsonLog += `${jl}\n`; },
    );
    bindStream(
      child.stderr,
      (text) => { stderr = capTail(stderr, text); appendLog(text); },
      (jl) => { if (stderrJsonLog.length + jl.length + 1 <= MAX_JSON_LOG) stderrJsonLog += `${jl}\n`; },
    );
    child.stdin?.on('error', (e) => { stdinErr = (e as NodeJS.ErrnoException).message || 'stdin error'; });
    child.on('error', (e) => { stderr = capTail(stderr, e.message); settle({ code: null, errCode: (e as NodeJS.ErrnoException).code, reaped: true }); });
    child.on('close', (code) => { settle({ code, reaped: true }); });
    if (fs.existsSync(path.join(runDir, 'cancel.flag'))) { finishKill('cancel'); return; }
    timer = setInterval(() => {
      if (done || killReason) return;
      if (fs.existsSync(path.join(runDir, 'cancel.flag'))) { finishKill('cancel'); return; }
      noteFs();
      const monoNow = performance.now();
      const elapsed = monoNow - startedAt;
      const silentFor = monoNow - (sawOutput ? lastOutputAt : startedAt);
      const nowStalled = silentFor >= silenceMs;
      if (nowStalled !== stalled) { stalled = nowStalled; flushLive(); }
      if (hardTimeoutMs !== null && elapsed >= hardTimeoutMs) { firedLimit = hardTimeoutMs; finishKill('timeout'); return; }
      if (elapsed >= safetyCapMs) { firedLimit = safetyCapMs; finishKill('timeout'); return; }
      if (explicitTimeoutMs === null || markerArmed || elapsed < explicitTimeoutMs) return;
      const active = (lastOutputAt > 0 && monoNow - lastOutputAt < graceMs) || (lastFsAt > 0 && monoNow - lastFsAt < graceMs);
      if (active) return;
      firedLimit = explicitTimeoutMs;
      finishKill('timeout');
    }, checkMs);
    if (stdinText !== null) child.stdin?.write(stdinText);
    child.stdin?.end();
  });
  try { fs.unlinkSync(livePath); } catch {}

  const combined = capTail([res.stdout, res.stderr].filter(Boolean).join('\n'), '', MAX_DISK_LOG);
  if (res.logWrittenBytes === 0 && !fs.existsSync(logPath) && combined) {
    try { fs.writeFileSync(logPath, combined, 'utf8'); } catch {}
  }
  const afterHead = gitHead(req.worktree);
  const settleOk = Boolean(res.settled && res.reaped && !res.sawProtocolError);
  const exitCode = res.settled ? (settleOk ? 0 : (typeof res.code === 'number' && res.code !== 0 ? res.code : 1)) : res.code;
  const summary = tailSummary(combined) || (exitCode === 0 ? 'completed' : `exit ${exitCode ?? 'error'}`);
  const fam = familyOfSpec(req.executor, spec);
  const stdoutUsageExt = extractCliUsage(res.stdoutJsonLog || res.stdout, { cli: req.executor, family: fam });
  const stdoutTextExt = res.stdout ? extractCliUsage(res.stdout, { cli: req.executor, family: fam }) : stdoutUsageExt;
  const stderrUsage = stdoutUsageExt.usage ? null : extractCliUsage(res.stderrJsonLog || res.stderr, { cli: req.executor, family: fam }).usage;
  const usage = stdoutUsageExt.usage ?? stderrUsage ?? undefined;
  let obs: DispatchObservation;
  if (res.cancelled) {
    const stillAlive = !res.reaped && isAlive(spawnedPid, true);
    if (!stillAlive) try { fs.unlinkSync(childPidFile); } catch {}
    obs = { schema_version: 1, dispatch_id: req.dispatch_id, remote: stillAlive ? 'unknown' : 'dead', kind: 'error', summary: 'cancelled' };
  } else if (res.timedOut) {
    const stillAlive = !res.reaped && isAlive(spawnedPid, true);
    if (!stillAlive) try { fs.unlinkSync(childPidFile); } catch {}
    obs = { schema_version: 1, dispatch_id: req.dispatch_id, remote: stillAlive ? 'unknown' : 'dead', kind: 'error', error_code: 'INFRA_TIMEOUT', summary: `worker timeout after ${firedLimit}ms` };
  } else {
    try { fs.unlinkSync(childPidFile); } catch {}
    if (res.stdinErr && stdinText) {
      obs = { schema_version: 1, dispatch_id: req.dispatch_id, remote: 'dead', kind: 'error', error_code: 'SPAWN_FAIL', summary: `failed to deliver prompt via stdin: ${res.stdinErr}` };
    } else if (exitCode !== 0 || res.sawProtocolError) {
      const spawnErr = res.errCode === 'ENOENT' || res.errCode === 'EINVAL' || res.errCode === 'EACCES';
      const error_code = spawnErr ? 'SPAWN_FAIL' : quotaFromStderrTail(res.stderr) ? 'QUOTA_FREEZE' : undefined;
      const msg = spawnErr ? `CLI spawn failed (${res.errCode}): ${spec.command}` : summary;
      obs = { schema_version: 1, dispatch_id: req.dispatch_id, remote: 'dead', kind: 'error', ...(exitCode !== null ? { exit_code: exitCode } : {}), ...(error_code ? { error_code } : {}), ...(error_code === 'QUOTA_FREEZE' ? { retry_after_sec: 120 } : {}), ...(usage ? { usage } : {}), summary: msg };
    } else if (req.role === 'review') {
      const sumPath = path.join(runDir, 'review-summary.md');
      fs.writeFileSync(sumPath, res.stdout || combined || 'empty review output', 'utf8');
      const realHead = afterHead && /^[0-9a-f]{40}$/i.test(afterHead) ? afterHead.toLowerCase() : '';
      if (req.head_sha && realHead && req.head_sha !== realHead) {
        obs = { schema_version: 1, dispatch_id: req.dispatch_id, remote: 'dead', kind: 'error', exit_code: 0, summary: 'worktree HEAD changed during review' };
      } else {
        const verdictText = stdoutTextExt.assistant_text?.trim()
          ? stdoutTextExt.assistant_text
          : (stdoutUsageExt.assistant_text?.trim() ? stdoutUsageExt.assistant_text : (res.stdout || ''));
        const parsed = parseVerdict(verdictText);
        const verdict = parsed.verdict;
        const passOk = verdict !== 'pass' || Boolean(realHead && realHead === (req.head_sha || realHead));
        if (!(realHead && passOk)) {
          obs = { schema_version: 1, dispatch_id: req.dispatch_id, remote: 'dead', kind: 'error', exit_code: 0, summary: 'missing 40-char head_sha for review' };
        } else {
          const review = { family: familyOfSpec(req.executor, spec), head_sha: realHead, verdict, summary_path: sumPath };
          Object.assign(review, { verdict_invalid: parsed.verdict_invalid });
          obs = { schema_version: 1, dispatch_id: req.dispatch_id, remote: 'dead', kind: 'done', exit_code: 0, review, ...(usage ? { usage } : {}), summary };
        }
      }
    } else {
      obs = { schema_version: 1, dispatch_id: req.dispatch_id, remote: 'dead', kind: 'done', exit_code: 0, ...(afterHead ? { head_sha: afterHead } : {}), ...(usage ? { usage } : {}), summary };
    }
  }
  if (modelVersion) obs.model_version = modelVersion;
  if (thinkingTier) obs.thinking = thinkingTier;
  if (childStartedMs !== null) Object.assign(obs, { worker_duration_ms: Math.max(0, (childFinishedMs ?? Date.now()) - childStartedMs) });
  writeJsonAtomic(req.receipt_path, obs);
  return 0;
}

const argv = process.argv.slice(2), cmd = argv[0];
const argAfter = (flag: string): string => { const i = argv.indexOf(flag); return i >= 0 ? (argv[i + 1] ?? '') : ''; };
if (cmd === 'start') process.exitCode = handleStart(argAfter('--request'));
else if (cmd === 'status') process.exitCode = handleStatus(argAfter('--request'));
else if (cmd === 'cancel') process.exitCode = handleCancel(argAfter('--request'));
else if (cmd === 'worker') void handleWorker(argAfter('--state')).then((c) => { process.exitCode = c; });
else { process.stderr.write('usage: local-runner <start|status|cancel|worker>\n'); process.exitCode = 1; }
