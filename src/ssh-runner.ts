import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath } from 'node:url';
import { redactInlineDiff } from './env.ts';
import { addModelFlag, compactRunnerSignatures, diffCap, envJson, executorPreset, formatInlinePrompt, launchedModel, parseVerdict, quotaFromStderrTail, readJson, redactRunnerText, resolvedThinking, runnerResultSummary, textField, thinkingFromArgs, writeJsonAtomic } from './runner-shared.ts';
import { extractCliUsage } from './token-ledger.ts';
import { resolveExecutorFamily, type DispatchObservation, type ExecutorSpec, type SshHostSpec } from './types.ts';
export { quotaFromStderrTail } from './runner-shared.ts';

export type SshExecFn = (bin: string, args: string[], opts: { stdinText?: string; timeoutMs?: number }) => Promise<{ code: number | null; stdout: string; stderr: string; timedOut?: boolean; errCode?: string }>;
export interface SshRunnerEnv { executors?: Record<string, ExecutorSpec>; families?: Record<string, string>; sshHosts?: Record<string, SshHostSpec> }
export interface RemoteRawResult {
  hufu_raw_result?: boolean; dispatch_id?: string; stdout?: string; stdout_full?: string; stderr?: string; combined?: string; head_sha?: string | null;
  cancelled?: boolean; timed_out?: boolean; still_alive?: boolean; spawn_error?: string | null; exit_code?: number | null;
  worker_duration_ms?: number; timeout_s?: number; model_version?: string; thinking?: string; family?: string; role?: string;
  want_head?: string; executor?: string; run_dir?: string; command?: string;
}

const VALID_OPS = new Set(['start', 'status', 'cancel', 'inspect', 'merge-base', 'is-ancestor', 'merge-local', 'gc', 'host-probe', 'resolve-ref', 'ensure-worktree', 'diff-overlap', 'publish-branch', 'verify-patch']);
const INLINE_DIFF_SSH_TIMEOUT_MS = 26_000;
// 净室校验：8 条命令 × 120s 加 git 准备/清理余量；须小于 adapter 侧的 op 上限，让远端先收敛。
const VERIFY_PATCH_SSH_TIMEOUT_MS = 1_080_000;
const REMOTE_BOOT = `python3 -u -c "import json,sys;getattr(sys.stdout,'reconfigure',lambda **k:None)(encoding='utf-8');p=json.loads(sys.stdin.buffer.read().decode('utf-8'));exec(p['script'],{'__name__':'__main__','_P':p})"`;
let workerSource: string | undefined, finalizeSource: string | undefined;
const readFirst = (paths: string[]): string | undefined => { for (const f of paths) if (fs.existsSync(f)) return fs.readFileSync(f, 'utf8'); return undefined; };

export function loadRemoteWorkerSource(): string {
  if (workerSource !== undefined) return workerSource;
  const here = path.dirname(fileURLToPath(import.meta.url));
  const text = readFirst([path.join(here, 'remote-worker.py'), path.join(here, '..', 'dist', 'remote-worker.py'), path.join(here, '..', 'src', 'remote-worker.py')]);
  if (text === undefined) throw new Error('missing remote-worker.py');
  return (workerSource = text);
}

function loadFinalizeJs(): string {
  if (finalizeSource !== undefined) return finalizeSource;
  const here = path.dirname(fileURLToPath(import.meta.url));
  const text = readFirst([path.join(here, 'ssh-runner.mjs'), path.join(here, '..', 'dist', 'ssh-runner.mjs')]);
  if (text === undefined) throw new Error('missing dist/ssh-runner.mjs (run npm run build)');
  return (finalizeSource = text);
}

const resolveSpec = (executor: string, hostCfg: SshHostSpec, runnerEnv: SshRunnerEnv): ExecutorSpec | null =>
  (hostCfg.executors?.[executor]?.command ? hostCfg.executors[executor]! : null) ?? (runnerEnv.executors?.[executor]?.command ? runnerEnv.executors[executor]! : null) ?? executorPreset(executor);

function expandArgs(raw: readonly string[], req: Record<string, unknown>, spec: ExecutorSpec, hostThinking?: string): string[] {
  const model = textField(spec.model), thinking = resolvedThinking(req.thinking, spec.thinking, hostThinking);
  const map: Record<string, string> = {
    '{prompt_file}': '{prompt_file}', '{worktree}': String(req.worktree ?? ''), '{branch}': String(req.branch ?? ''),
    '{role}': String(req.role ?? 'impl'), '{ticket_id}': String(req.ticket_id ?? ''), '{dispatch_id}': String(req.dispatch_id ?? ''),
    '{model}': model, '{thinking}': thinking,
  };
  const out = raw.map((a) => Object.entries(map).reduce((s, [k, v]) => s.split(k).join(v), a));
  addModelFlag(out, raw, model);
  return out;
}

export function buildLaunch(req: Record<string, unknown>, spec: ExecutorSpec, hostThinking: string | undefined, family: string): Record<string, unknown> {
  const raw = req.role === 'review' && Array.isArray(spec.review_args) ? spec.review_args : (spec.args ?? []);
  const mode = spec.prompt_mode === 'file' ? 'file' : 'stdin', args = expandArgs(raw, req, spec, hostThinking);
  if (mode === 'file' && !raw.some((x) => x.includes('{prompt_file}'))) args.push('{prompt_file}');
  const modelVersion = launchedModel(args, raw, textField(spec.model));
  const thinkingTier = thinkingFromArgs(args) || resolvedThinking(req.thinking, spec.thinking, raw.some((x) => x.includes('{thinking}')) ? hostThinking : undefined);
  const timeoutMs = [req.timeout_ms, spec.timeout_ms].find((v) => typeof v === 'number' && Number.isFinite(v));
  return {
    argv: [spec.command, ...args], prompt_mode: mode, family,
    ...(typeof timeoutMs === 'number' ? { timeout_ms: timeoutMs } : {}),
    ...(modelVersion ? { model_version: modelVersion } : {}),
    ...(thinkingTier ? { thinking: thinkingTier } : {}),
  };
}

export const buildInlinePrompt = (prompt: string, stat: string, diff: string, range: string, capBytes: number): string =>
  formatInlinePrompt(prompt, stat, diff, range, capBytes, (text) => redactInlineDiff(text).replaceAll('[REDACTED_SECRET]', '[REDACTED]'));

export function finalizeRawResult(raw: RemoteRawResult, writeReviewSummary = (file: string, text: string) => {
  fs.writeFileSync(file, text, { encoding: 'utf8', mode: 0o600 });
}): DispatchObservation {
  const did = String(raw.dispatch_id ?? '');
  const combined = raw.combined || '', stderr = raw.stderr || '';
  const output = combined || stderr || raw.stdout || '';
  const hint = { cli: textField(raw.executor), family: textField(raw.family) };
  // The worker appends stderr to combined. Keep diagnostics out of review verdicts.
  const combinedStdout = !stderr ? combined : combined.endsWith(stderr) ? combined.slice(0, -stderr.length) : '';
  const stdout = raw.stdout_full || raw.stdout?.trim() || combinedStdout;
  const extracted = extractCliUsage(stdout, hint);
  const recovered = !extracted.assistant_text?.trim() && combinedStdout && combinedStdout !== stdout ? extractCliUsage(combinedStdout, hint) : null;
  const assistantText = extracted.assistant_text?.trim() || recovered?.assistant_text?.trim();
  const cleanText = assistantText ? redactRunnerText(assistantText) : '';
  const summary = runnerResultSummary(cleanText, output, stderr, raw.exit_code);
  const usage = extracted.usage ?? recovered?.usage ?? extractCliUsage(stderr, hint).usage ?? undefined;
  const base: DispatchObservation = { schema_version: 1, dispatch_id: did, remote: 'dead' };
  let obs: DispatchObservation;
  if (raw.spawn_error) obs = { ...base, kind: 'error', error_code: 'SPAWN_FAIL', summary: `CLI spawn failed: ${raw.command || 'cli'} (${raw.spawn_error})` };
  else if (raw.cancelled) obs = { ...base, kind: 'error', summary: 'cancelled' };
  else if (raw.timed_out) obs = { ...base, remote: raw.still_alive ? 'unknown' : 'dead', kind: 'error', error_code: 'INFRA_TIMEOUT', summary: `worker timeout after ${Math.trunc(Number(raw.timeout_s) || 0)}s` };
  else if (raw.exit_code !== 0) {
    const quota = quotaFromStderrTail(raw.stderr || '');
    obs = { ...base, kind: 'error', exit_code: raw.exit_code, ...(quota ? { error_code: 'QUOTA_FREEZE' as const, retry_after_sec: 120 } : {}), ...(usage ? { usage } : {}), summary };
  } else if (raw.role === 'review') {
    const summaryPath = raw.run_dir ? path.join(raw.run_dir, 'review-summary.md') : '';
    if (summaryPath) {
      try { writeReviewSummary(summaryPath, cleanText || redactRunnerText(compactRunnerSignatures(raw.stdout || output)) || 'empty review output'); } catch { /* receipt can still be finalized */ }
    }
    const real = typeof raw.head_sha === 'string' && /^[0-9a-f]{40}$/i.test(raw.head_sha) ? raw.head_sha.toLowerCase() : '';
    const want = typeof raw.want_head === 'string' ? raw.want_head : '';
    if (want && real && want !== real) obs = { ...base, kind: 'error', exit_code: 0, summary: 'worktree HEAD changed during review' };
    else {
      const parsed = parseVerdict(assistantText || raw.stdout || '');
      const passOk = parsed.verdict !== 'pass' || Boolean(real && real === (want || real));
      obs = real && passOk
        ? { ...base, kind: 'done', exit_code: 0, ...(usage ? { usage } : {}), summary, review: { family: textField(raw.family), head_sha: real, verdict: parsed.verdict, verdict_invalid: parsed.verdict_invalid, summary_path: summaryPath } }
        : { ...base, kind: 'error', exit_code: 0, summary: 'missing 40-char head_sha for review' };
    }
  } else {
    const head = typeof raw.head_sha === 'string' && /^[0-9a-f]{40}$/i.test(raw.head_sha) ? raw.head_sha : '';
    obs = { ...base, kind: 'done', exit_code: 0, ...(head ? { head_sha: head } : {}), ...(usage ? { usage } : {}), summary };
  }
  if (textField(raw.model_version)) obs.model_version = textField(raw.model_version);
  if (textField(raw.thinking)) obs.thinking = textField(raw.thinking);
  if (typeof raw.worker_duration_ms === 'number' && Number.isFinite(raw.worker_duration_ms)) obs.worker_duration_ms = Math.max(0, Math.trunc(raw.worker_duration_ms));
  return obs;
}

export function defaultSshExec(bin: string, args: string[], opts: { stdinText?: string; timeoutMs?: number }): Promise<{ code: number | null; stdout: string; stderr: string; timedOut?: boolean; errCode?: string }> {
  return new Promise((resolve) => {
    let stdout = '', stderr = '', done = false;
    const outDec = new StringDecoder('utf8'), errDec = new StringDecoder('utf8');
    const finish = (r: { code: number | null; stdout: string; stderr: string; timedOut?: boolean; errCode?: string }) => {
      if (!done) { done = true; resolve({ ...r, stdout: r.stdout + outDec.end(), stderr: r.stderr + errDec.end() }); }
    };
    const child = spawn(bin, args, { shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    const timer = opts.timeoutMs ? setTimeout(() => { try { child.kill(); } catch {} finish({ code: null, stdout, stderr, timedOut: true }); }, opts.timeoutMs) : undefined;
    child.stdout?.on('data', (c) => { stdout += typeof c === 'string' ? c : outDec.write(c); });
    child.stderr?.on('data', (c) => { stderr += typeof c === 'string' ? c : errDec.write(c); });
    child.on('error', (err) => { if (timer) clearTimeout(timer); finish({ code: null, stdout, stderr: stderr + (err as Error).message, errCode: (err as NodeJS.ErrnoException).code }); });
    child.on('close', (code) => { if (timer) clearTimeout(timer); finish({ code, stdout, stderr }); });
    child.stdin?.on('error', () => {});
    if (opts.stdinText !== undefined) child.stdin?.write(opts.stdinText);
    child.stdin?.end();
  });
}

function parseOut<T>(text: string): T | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  try { return JSON.parse(trimmed) as T; } catch {
    for (const ln of trimmed.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).reverse()) { try { return JSON.parse(ln) as T; } catch {} }
    return null;
  }
}

const sshArgsFor = (hostCfg: SshHostSpec, sshTarget: string): string[] => ['-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'ConnectTimeout=10', ...(hostCfg.ssh_args ?? []), '--', sshTarget, REMOTE_BOOT];
const deadObs = (dispatchId: string, errorCode: 'SPAWN_FAIL' | 'UNSUPPORTED', summary: string): DispatchObservation => ({ schema_version: 1, dispatch_id: dispatchId, remote: 'dead', kind: 'error', error_code: errorCode, summary });

export async function runSshOp(op: string, req: Record<string, any>, runnerEnv: SshRunnerEnv = {}, execFn: SshExecFn = defaultSshExec): Promise<{ code: number; out: unknown }> {
  if (!VALID_OPS.has(op)) return { code: 1, out: { error: `unsupported op: ${op}` } };
  const hostKey = String(req.host ?? '').trim(), dispatchId = String(req.dispatch_id ?? '');
  const unavailable = (summary: string, errorCode: 'SPAWN_FAIL' | 'UNSUPPORTED' = 'SPAWN_FAIL') => {
    if (op === 'status' || op === 'cancel') return { code: 0, out: { schema_version: 1, dispatch_id: dispatchId, remote: 'unknown', summary } };
    return { code: 1, out: op === 'start' ? deadObs(dispatchId, errorCode, summary) : { error: summary } };
  };
  if (!hostKey || hostKey === 'local') return unavailable(`ssh-runner requires remote host (got ${hostKey || 'empty'})`, 'UNSUPPORTED');
  const hosts = runnerEnv.sshHosts;
  if (!hosts || !Object.hasOwn(hosts, hostKey)) return unavailable(`unregistered ssh host: ${hostKey}`);
  const hostCfg = hosts[hostKey] ?? {}, sshTarget = hostCfg.ssh_host || hostKey;
  if (typeof sshTarget !== 'string' || /^-|[\s\x00-\x1f\x7f]/.test(sshTarget)) return unavailable('invalid ssh target');
  let script = '';
  try { script = loadRemoteWorkerSource(); } catch (e) { return unavailable((e as Error).message); }
  let promptText = '', contextText = '';
  const failBeforeStart = (summary: string) => { const err = deadObs(dispatchId, 'SPAWN_FAIL', summary); if (req.receipt_path) writeJsonAtomic(String(req.receipt_path), err); return { code: 0, out: err }; };
  if (op === 'start') {
    const pPath = String(req.prompt_path ?? '');
    try { promptText = pPath ? fs.readFileSync(pPath, 'utf8') : ''; } catch (e) { return failBeforeStart(`failed to read prompt: ${(e as Error).message}`); }
    const cPath = String(req.context_path ?? '');
    if (cPath) { try { contextText = fs.readFileSync(cPath, 'utf8'); } catch (e) { return failBeforeStart(`failed to read context: ${(e as Error).message}`); } }
  }
  const minHostCfg: Record<string, unknown> = {
    ...(hostCfg.runs_dir ? { runs_dir: hostCfg.runs_dir } : {}),
    ...(hostCfg.repo_dir ? { repo_dir: hostCfg.repo_dir } : {}),
    ...(typeof hostCfg.timeout_ms === 'number' ? { timeout_ms: hostCfg.timeout_ms } : {}),
    ...((op === 'ensure-worktree' || op === 'verify-patch') && hostCfg.worktrees_root ? { worktrees_root: hostCfg.worktrees_root } : {}),
    ...(op === 'verify-patch' && hostCfg.env && Object.keys(hostCfg.env).length ? { env: hostCfg.env } : {}),
  };
  const call = (payload: Record<string, unknown>, timeoutMs: number) => execFn('ssh', sshArgsFor(hostCfg, sshTarget), { stdinText: JSON.stringify(payload), timeoutMs });
  let startExecutors: Record<string, ExecutorSpec> | undefined, startFamilies: Record<string, string> | undefined, launch: Record<string, unknown> | undefined, inlineReady = false;
  if (op === 'start') {
    if (hostCfg.thinking) minHostCfg.thinking = hostCfg.thinking;
    if (hostCfg.env_passthrough) minHostCfg.env_passthrough = hostCfg.env_passthrough;
    if (hostCfg.env && Object.keys(hostCfg.env).length) minHostCfg.env = hostCfg.env;
    const exName = String(req.executor ?? ''), spec = exName ? resolveSpec(exName, hostCfg, runnerEnv) : null;
    if (exName && spec) startExecutors = { [exName]: spec };
    const family = exName ? resolveExecutorFamily(exName, { host: hostKey, executors: { ...(runnerEnv.executors ?? {}), ...(spec ? { [exName]: spec } : {}) }, families: runnerEnv.families, sshHosts: runnerEnv.sshHosts }) : '';
    if (exName && family) startFamilies = { [exName]: family };
    if (spec && req.role === 'review' && spec.review_diff_mode === 'inline') {
      const diffRes = await call({ script, op: 'start', phase: 'diff', req, host_cfg: minHostCfg }, INLINE_DIFF_SSH_TIMEOUT_MS);
      if (diffRes.timedOut || diffRes.code === null || diffRes.code !== 0) {
        return failBeforeStart(diffRes.timedOut ? 'inline review diff prefetch timed out before start' : `inline review diff prefetch failed before start (${diffRes.errCode ?? diffRes.code ?? 'disconnect'})`);
      }
      const diff = parseOut<Record<string, unknown>>(diffRes.stdout);
      const stat = typeof diff?.stat === 'string' ? diff.stat : null, patch = typeof diff?.diff === 'string' ? diff.diff : null, range = typeof diff?.range === 'string' ? diff.range : '';
      if (diff?.ok === true && stat !== null && patch !== null) { promptText = buildInlinePrompt(promptText, stat, patch, range, diffCap(spec)); inlineReady = true; }
      else if (!diff || Object.hasOwn(diff, 'ok') || diff.error_code) return failBeforeStart(String(diff?.summary ?? 'inline review git diff failed'));
    }
    if (spec) launch = buildLaunch(req, spec, textField(hostCfg.thinking), family);
  }
  let finalizeJs = '';
  if (op === 'start') { try { finalizeJs = loadFinalizeJs(); } catch (e) { return failBeforeStart((e as Error).message); } }
  const payload = {
    script, op, req, host_cfg: minHostCfg,
    ...(op === 'start' ? { executors: startExecutors ?? {}, families: startFamilies ?? {}, prompt_text: promptText, finalize_js: finalizeJs, ...(launch ? { launch } : {}), ...(inlineReady ? { inline_ready: true } : {}), ...(String(req.context_path ?? '') ? { context_text: contextText } : {}) } : {}),
  };
  // verify-patch 的 ssh 时限同样受引擎剩余预算（req.timeout_ms，随 payload 一并送到远端）收紧，只收紧不放宽；远端在预算尾部前自行收敛并清理。
  const reqBudgetMs = typeof req.timeout_ms === 'number' && req.timeout_ms > 0 ? req.timeout_ms : Infinity;
  const res = await call(payload, op === 'verify-patch' ? Math.min(VERIFY_PATCH_SSH_TIMEOUT_MS, reqBudgetMs) : op === 'publish-branch' ? 130_000 : op === 'start' ? 40_000 : 20_000);
  if (res.timedOut || res.code === null || res.code !== 0) {
    const msg = (res.stderr || res.stdout || (res.timedOut ? `ssh ${op} timeout` : `ssh ${op} failed (${res.errCode ?? res.code})`)).trim().slice(0, 500);
    if (op === 'start' || op === 'status') {
      const obs: DispatchObservation = { schema_version: 1, dispatch_id: dispatchId, remote: 'unknown', kind: 'error', ...(res.errCode === 'ENOENT' ? { error_code: 'SPAWN_FAIL' as const } : {}), summary: msg };
      if (op === 'start' && req.receipt_path) writeJsonAtomic(String(req.receipt_path), obs);
      return { code: 0, out: obs };
    }
    if (op === 'cancel') return { code: 0, out: { schema_version: 1, dispatch_id: dispatchId, remote: 'unknown' } };
    return { code: 1, out: { error: msg } };
  }
  const parsed = parseOut<Record<string, unknown>>(res.stdout);
  if (!parsed) return op === 'start' || op === 'status' ? { code: 0, out: { schema_version: 1, dispatch_id: dispatchId, remote: 'unknown', kind: 'error', summary: 'invalid json from ssh runner' } } : { code: 1, out: { error: 'invalid json from ssh runner' } };
  let out: Record<string, unknown> | DispatchObservation = parsed;
  if (parsed.hufu_raw_result === true) {
    let reviewText = '';
    const obs = finalizeRawResult(parsed as RemoteRawResult, (_file, text) => { reviewText = text; });
    if (op === 'status' && obs.dispatch_id === dispatchId && obs.review && reviewText) {
      obs.review.summary_path = '';
      // The SSH host resolves the artifact path from the dispatch ID.
      try {
        const saved = await call({ script, op: 'commit-receipt', req, host_cfg: minHostCfg, obs, review_text: reviewText }, 5000);
        const receipt = saved.code === 0 ? parseOut<DispatchObservation>(saved.stdout) : null;
        if (receipt?.dispatch_id === dispatchId && typeof receipt.review?.summary_path === 'string') obs.review.summary_path = receipt.review.summary_path;
      } catch { /* the recovered observation is still usable */ }
    }
    out = obs;
  }
  if ((op === 'start' || op === 'status') && req.receipt_path) {
    const obs = out as DispatchObservation;
    if (obs.remote === 'dead' || obs.remote === 'unknown' || op === 'start') writeJsonAtomic(String(req.receipt_path), obs);
  } else if (op === 'cancel' && req.receipt_path && parsed.remote === 'dead') {
    const cur = readJson<DispatchObservation>(String(req.receipt_path));
    if (!cur || (cur.remote !== 'dead' && cur.remote !== 'unknown')) writeJsonAtomic(String(req.receipt_path), { schema_version: 1, dispatch_id: dispatchId, remote: 'dead', kind: 'error', summary: 'cancelled' } satisfies DispatchObservation);
  }
  return { code: 0, out };
}

function runFinalizeCli(): boolean {
  const idx = process.argv.indexOf('--finalize-raw');
  if (idx < 0) return false;
  const resultPath = process.argv[idx + 1] ?? '';
  try { writeJsonAtomic(path.join(path.dirname(resultPath), 'receipt.json'), finalizeRawResult(JSON.parse(fs.readFileSync(resultPath, 'utf8')) as RemoteRawResult)); process.exit(0); }
  catch (err) { process.stderr.write((err as Error).message || 'finalize failed'); process.exit(1); }
}
if (runFinalizeCli()) { /* exit */ }

const isMain = Boolean(process.argv[1] && path.resolve(process.argv[1]).toLowerCase() === path.resolve(fileURLToPath(import.meta.url)).toLowerCase());
if (isMain || process.argv[1]?.endsWith('ssh-runner.mjs') || process.argv[1]?.endsWith('ssh-runner.ts')) {
  const argv = process.argv.slice(2), op = argv[0] ?? '', idx = argv.indexOf('--request');
  const req = idx >= 0 && argv[idx + 1] ? readJson<Record<string, any>>(argv[idx + 1]!) : null;
  if (!op || !req) { process.stderr.write('usage: ssh-runner <op> --request <file>\n'); process.exitCode = 1; }
  else {
    const envCfg: SshRunnerEnv = { executors: envJson('HUFU_RUNNER_EXECUTORS_JSON'), families: envJson('HUFU_RUNNER_FAMILIES_JSON'), sshHosts: envJson('HUFU_SSH_HOSTS_JSON') };
    void runSshOp(op, req, envCfg).then(({ code, out }) => { process.stdout.write(JSON.stringify(out)); process.exitCode = code; });
  }
}
