import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath } from 'node:url';
import { stripVTControlCharacters } from 'node:util';
import { buildWorkerEnv, redactCommandText, redactInlineDiff, redactSecrets } from './env.ts';
import { resolveWinShim } from './win-shim.ts';
import { addModelFlag, compactRunnerSignatures, diffCap, dispatchCommandMark, envJson, executorPreset, formatInlinePrompt, hasDispatchMark, isSubstantiveProgressLine, launchedModel, parseVerdict, quotaFromStderrTail, readJson, readPidFile, readProcessCommand, redactRunnerText, resolvedThinking, runnerResultSummary, textField, thinkingFromArgs, writeJsonAtomic } from './runner-shared.ts';
import { extractCliUsage } from './token-ledger.ts';
import { isSha40, normalizeFamilyName, type DispatchObservation, type DispatchRequest, type ExecutorSpec } from './types.ts';

type SlotRequest = DispatchRequest & { slot_port?: unknown };
type StateFile = { req: SlotRequest; spec: ExecutorSpec; started_at: string };
type LimitFields = { hard_timeout_ms?: number; silence_ms?: number; tail_grace_ms?: number };
const slotPortEnv = (port: unknown): NodeJS.ProcessEnv => Number.isInteger(port) && Number(port) > 0 && Number(port) <= 65535 ? { HUFU_SLOT_PORT: String(port) } : {};
const MAX_MEM = 262144, SILENCE_DEFAULT_MS = 15 * 60 * 1000, TAIL_GRACE_DEFAULT_MS = 30_000, SAFETY_CAP_MS = 6 * 60 * 60 * 1000;
const MAX_DISK_LOG = 8 * 1024 * 1024, MAX_JSON_LOG = 4 * 1024 * 1024, STEP_KEEP = 8, STEP_MAX = 160, ACTIVITY_MAX = 120, LIVE_CONTEXT_LINES = 8;
const DANGLING_KV_RE = /(?:^|[^A-Za-z0-9_])["']?[A-Za-z0-9_]*(?:token|secret|password|api_key|private_key|credential)["']?[ \t]*[:=][ \t]*["']?$/i;
const DANGLING_BEARER_RE = /(?:^|[^A-Za-z0-9_])bearer[ \t]*$/i;

const capTail = (cur: string, add: string, limit = MAX_MEM) => { const next = cur + add; return next.length > limit ? next.slice(-limit) : next; };
const sleepSync = (ms: number) => { try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch {} };
const killPosix = (pid: number, sig: NodeJS.Signals) => { try { process.kill(-pid, sig); } catch {} try { process.kill(pid, sig); } catch {} };

function isAlive(pid: number | null | undefined, group = false): boolean {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return false;
  if (group && process.platform !== 'win32') { try { process.kill(-pid, 0); return true; } catch (e) { if ((e as NodeJS.ErrnoException).code === 'EPERM') return true; } }
  try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; }
}

function killPid(pid: number | null | undefined, group = false): void {
  if (!isAlive(pid, group) || !pid) return;
  try {
    if (process.platform === 'win32') {
      try { execFileSync('taskkill', ['/T', '/PID', String(pid)], { shell: false, windowsHide: true, stdio: 'ignore' }); } catch {}
      const softUntil = Date.now() + 800; while (isAlive(pid) && Date.now() < softUntil) sleepSync(50);
      if (isAlive(pid)) {
        try { execFileSync('taskkill', ['/F', '/T', '/PID', String(pid)], { shell: false, windowsHide: true, stdio: 'ignore' }); } catch {}
        const hardUntil = Date.now() + 400; while (isAlive(pid) && Date.now() < hardUntil) sleepSync(50);
      }
      return;
    }
    if (group) killPosix(pid, 'SIGTERM'); else try { process.kill(pid, 'SIGTERM'); } catch {}
    const softUntil = Date.now() + 800; while (isAlive(pid, group) && Date.now() < softUntil) sleepSync(50);
    if (isAlive(pid, group)) {
      if (group) killPosix(pid, 'SIGKILL'); else try { process.kill(pid, 'SIGKILL'); } catch {}
      const hardUntil = Date.now() + 400; while (isAlive(pid, group) && Date.now() < hardUntil) sleepSync(50);
    }
  } catch {}
}

const resolveSpec = (executor: string): ExecutorSpec | null => {
  const custom = envJson<Record<string, ExecutorSpec>>('HUFU_RUNNER_EXECUTORS_JSON');
  return (custom?.[executor]?.command ? custom[executor]! : null) ?? executorPreset(executor, process.platform);
};

function familyOfSpec(executor: string, spec: ExecutorSpec): string {
  const fams = envJson<Record<string, string>>('HUFU_RUNNER_FAMILIES_JSON'), apply = (s: string) => normalizeFamilyName(s) || s.trim().toLowerCase();
  const exact = fams?.[executor] ?? fams?.[executor.toLowerCase()];
  if (exact) return apply(exact);
  if (spec.family) return apply(spec.family);
  const cmdBase = path.basename(spec.command).replace(/\.(?:exe|cmd|bat|mjs|cjs|js)$/i, '');
  return normalizeFamilyName(executor) || normalizeFamilyName(cmdBase) || '';
}

function expandArgs(rawArgs: string[], req: DispatchRequest, model: string, thinking: string): string[] {
  const map: Record<string, string> = {
    '{prompt_file}': req.prompt_path, '{worktree}': req.worktree, '{branch}': req.branch, '{role}': req.role,
    '{ticket_id}': req.ticket_id, '{dispatch_id}': req.dispatch_id, ...(model ? { '{model}': model } : {}), ...(thinking ? { '{thinking}': thinking } : {}),
  };
  return rawArgs.map((a) => Object.entries(map).reduce((s, [k, v]) => s.split(k).join(v), a));
}

function resolveBin(cmd: string, args: string[]): { bin: string; args: string[] } {
  if (/\.(?:mjs|cjs|js)$/i.test(cmd)) return { bin: process.execPath, args: [cmd, ...args] };
  if (process.platform !== 'win32' || /\.(?:exe|com)$/i.test(cmd)) return { bin: cmd, args };
  const dirs = (process.env.PATH ?? '').split(path.delimiter).filter(Boolean);
  const direct = (p: string) => { try { return fs.statSync(p).isFile(); } catch { return false; } };
  if (path.isAbsolute(cmd)) { if (direct(cmd) && !/\.(?:cmd|bat)$/i.test(cmd)) return { bin: cmd, args }; }
  else {
    for (const d of dirs) { const exe = path.join(d, `${cmd}.exe`); if (direct(exe)) return { bin: exe, args }; }
    if (cmd.toLowerCase() === 'claude') { const localExe = path.join(os.homedir(), '.local', 'bin', 'claude.exe'); if (direct(localExe)) return { bin: localExe, args }; }
  }
  const cmdFile = path.isAbsolute(cmd) ? (/\.(?:cmd|bat)$/i.test(cmd) && direct(cmd) ? cmd : '') : dirs.flatMap((d) => [path.join(d, `${cmd}.cmd`), path.join(d, `${cmd}.bat`)]).find(direct);
  const shim = cmdFile ? resolveWinShim(cmdFile, args) : null;
  if (shim) return shim;
  return { bin: cmd, args };
}

const gitHead = (worktree: string): string | null => {
  try { const sha = execFileSync('git', ['-C', worktree, 'rev-parse', 'HEAD'], { encoding: 'utf8', shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }).trim(); return isSha40(sha) ? sha : null; } catch { return null; }
};

function cmdSpawn(spec: ExecutorSpec, req: DispatchRequest, promptText: string) {
  const raw = req.role === 'review' && Array.isArray(spec.review_args) ? spec.review_args : (spec.args ?? []);
  const specModel = textField(spec.model), templateThinking = resolvedThinking(req.thinking, spec.thinking);
  const args = expandArgs(raw, req, specModel, templateThinking);
  addModelFlag(args, raw, specModel);
  const modelVersion = launchedModel(args, raw, specModel), thinkingTier = thinkingFromArgs(args) || templateThinking;
  const mode = spec.prompt_mode === 'file' ? 'file' : 'stdin';
  if (mode === 'file' && !raw.some((x) => x.includes('{prompt_file}'))) args.push(req.prompt_path);
  return { ...resolveBin(spec.command, args), stdinText: mode === 'file' ? null : promptText, modelVersion, thinkingTier };
}

const configuredMs = (v: unknown, min: number, max: number): number | null => {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() ? Number(v) : Number.NaN;
  return Number.isFinite(n) && Math.floor(n) >= min && Math.floor(n) <= max ? Math.floor(n) : null;
};
const firstMs = (min: number, max: number, ...vals: unknown[]): number | null => { for (const v of vals) { const ms = configuredMs(v, min, max); if (ms !== null) return ms; } return null; };
const isBase64Chunk = (line: string): boolean => { const s = line.trim(); return Boolean(s) && !/\s/.test(s) && /^[A-Za-z0-9+/_-]{64,}={0,2}$/.test(s); };
const isBase64Tail = (line: string): boolean => { const s = line.trim(); return Boolean(s) && !/\s/.test(s) && /^[A-Za-z0-9+/]{8,}={0,2}$/.test(s); };
const isGarbageLine = (line: string, prevWasBase64 = false): boolean => {
  const s = line.trim();
  return !s || (!/\s/.test(s) && s.length >= 180) || isBase64Chunk(s) || (prevWasBase64 && isBase64Tail(s)) || /[A-Za-z0-9+/]{100,}={0,2}/.test(s);
};
const redactLive = (text: string): string => redactInlineDiff(redactSecrets(redactCommandText(text)).text);
const redactLiveLine = (text: string): string => redactLive(text).replace(/\s+/g, ' ').trim();

const record = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

function jsonLiveText(value: unknown): string {
  const text = redactCommandText(stripVTControlCharacters(textField(value)));
  return !isGarbageLine(text) && isSubstantiveProgressLine(text) ? redactLiveLine(text) : '';
}

function jsonLiveTool(frame: Record<string, unknown>): string {
  const input = record(frame.input) ?? record(frame.arguments) ?? record(frame.parameters);
  const rawCommand = frame.command ?? frame.cmd ?? input?.command ?? input?.cmd;
  const command = typeof rawCommand === 'string' ? jsonLiveText(rawCommand) : '';
  if (command) return `[cmd] ${command}`;
  const name = jsonLiveText(frame.toolName ?? frame.tool_name ?? frame.name ?? frame.tool);
  const target = jsonLiveText(input?.file_path ?? input?.path ?? frame.file_path ?? frame.path);
  return name ? `[tool] ${name}${target ? ` ${target}` : ''}` : '';
}

function jsonLiveStep(line: string): string {
  let frame: Record<string, unknown> | undefined;
  try { frame = record(JSON.parse(line)); } catch { return ''; }
  if (!frame) return '';
  if (frame.type === 'item.started' || frame.type === 'item.completed') frame = record(frame.item);
  if (!frame) return '';
  if (frame.type === 'tool_call' || frame.type === 'tool_use' || frame.type === 'command_execution' || frame.type === 'mcp_tool_call') return jsonLiveTool(frame);
  if (!/^(?:assistant|message|agent_message|text|output_text|thinking|reasoning)$/.test(textField(frame.type))) return '';
  const message = record(frame.message) ?? frame;
  if (message.role && message.role !== 'assistant' && message.role !== 'model') return '';
  const text = jsonLiveText(message.text ?? message.data ?? message.thinking ?? message.content ?? frame.message);
  if (text || !Array.isArray(message.content)) return text;
  for (const part of message.content) {
    const block = record(part);
    if (!block) continue;
    const step = block.type === 'tool_use' || block.type === 'tool_call' ? jsonLiveTool(block)
      : block.type === 'text' || block.type === 'output_text' || block.type === 'thinking' ? jsonLiveText(block.text ?? block.thinking) : '';
    if (step) return step;
  }
  return '';
}

function liveStep(line: string, prior: readonly string[], prevWasBase64 = false): { step: string; keep: string; base64: boolean } {
  const physical = stripVTControlCharacters(line).trimEnd(), raw = physical.trim();
  if (!raw) return { step: '', keep: '', base64: false };
  if (raw.startsWith('{') && raw.endsWith('}')) return { step: jsonLiveStep(raw).slice(0, STEP_MAX), keep: '', base64: false };
  if (raw.startsWith('[') && raw.endsWith(']')) return { step: '', keep: '', base64: false };
  if (isGarbageLine(raw, prevWasBase64)) return { step: '', keep: '', base64: isBase64Chunk(raw) || (prevWasBase64 && isBase64Tail(raw)) };
  const redactedLines = redactLive([...prior, physical].slice(-LIVE_CONTEXT_LINES).join('\n')).split(/\r?\n/).map((s) => s.replace(/\s+/g, ' ').trim()).filter(Boolean);
  const last = redactedLines.at(-1) ?? '';
  if (!last) return { step: '', keep: physical, base64: false };
  if (isGarbageLine(last, prevWasBase64)) return { step: '', keep: physical, base64: false };
  const prev = prior.at(-1) ?? '';
  if ((DANGLING_KV_RE.test(prev) || DANGLING_BEARER_RE.test(prev)) && !/\s/.test(raw) && raw.length >= 8 && (last.includes(raw) || raw === last)) return { step: '', keep: physical, base64: false };
  return { step: last.length > STEP_MAX ? last.slice(0, STEP_MAX) : last, keep: physical, base64: false };
}

function seesEndMarker(line: string, role: DispatchRequest['role']): boolean {
  const s = line.trim();
  if (!s) return false;
  if (role === 'review' && /^VERDICT:\s*(?:PASS|FAIL|ASK)\b/i.test(s)) return true;
  if (!s.startsWith('{') || !s.endsWith('}')) return false;
  try { const obj = JSON.parse(s) as { type?: unknown }; return obj?.type === 'result' || obj?.type === 'turn.completed' || obj?.type === 'end' || obj?.type === 'exec.result'; } catch { return false; }
}

function seesProtocolError(line: string): boolean {
  const s = line.trim();
  if (!s.startsWith('{') || !s.endsWith('}')) return false;
  try {
    const obj = JSON.parse(s) as { type?: unknown; is_error?: unknown; subtype?: unknown; message?: unknown; error?: { message?: unknown } };
    const message = typeof obj.message === 'string' ? obj.message : typeof obj.error?.message === 'string' ? obj.error.message : '';
    if (/\b(?:reconnecting|retrying)\b/i.test(message)) return false;
    return Boolean(obj && typeof obj === 'object' && (obj.is_error === true || obj.type === 'error' || (obj.type === 'result' && obj.subtype === 'error')));
  } catch { return false; }
}

function treeStamp(dir: string): number {
  let max = 0, seen = 0;
  const walk = (current: string, depth: number) => {
    if (seen > 2000 || depth < 0) return;
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(current, { withFileTypes: true }); } catch { return; }
    for (const ent of entries) {
      if (seen++ > 2000) return;
      if (ent.name === '.git' || ent.name === 'node_modules') continue;
      const full = path.join(current, ent.name);
      try { const st = fs.statSync(full); if (st.mtimeMs > max) max = st.mtimeMs; } catch { continue; }
      if (ent.isDirectory()) walk(full, depth - 1);
    }
  };
  walk(dir, 1);
  return max;
}

function handleStart(reqFile: string): number {
  const req = readJson<SlotRequest>(reqFile);
  if (!req?.dispatch_id || !req.receipt_path || !req.worktree || !req.prompt_path || !req.executor) {
    process.stdout.write(JSON.stringify({ schema_version: 1, dispatch_id: req?.dispatch_id ?? '', remote: 'dead', kind: 'error', error_code: 'SPAWN_FAIL', summary: 'invalid dispatch request' }));
    return 1;
  }
  if (req.host && req.host !== 'local') {
    const err: DispatchObservation = { schema_version: 1, dispatch_id: req.dispatch_id, remote: 'dead', kind: 'error', error_code: 'UNSUPPORTED', summary: `builtin local-runner supports host=local only (got ${req.host})` };
    writeJsonAtomic(req.receipt_path, err); process.stdout.write(JSON.stringify(err)); return 0;
  }
  const spec = resolveSpec(req.executor);
  if (!spec) {
    const err: DispatchObservation = { schema_version: 1, dispatch_id: req.dispatch_id, remote: 'dead', kind: 'error', error_code: 'UNSUPPORTED', summary: `unknown executor: ${req.executor} (configure runner.executors)` };
    writeJsonAtomic(req.receipt_path, err); process.stdout.write(JSON.stringify(err)); return 0;
  }
  const runDir = path.dirname(req.receipt_path), statePath = path.join(runDir, 'state.json'), diskSpec: ExecutorSpec = { ...spec };
  delete diskSpec.env;
  const started: DispatchObservation = { schema_version: 1, dispatch_id: req.dispatch_id, remote: 'alive', kind: 'started' };
  writeJsonAtomic(statePath, { req, spec: diskSpec, started_at: new Date().toISOString() } satisfies StateFile);
  writeJsonAtomic(req.receipt_path, started);
  const workerEnv: NodeJS.ProcessEnv = { ...process.env };
  if (spec.env && Object.keys(spec.env).length) workerEnv.HUFU_SPEC_ENV_JSON = JSON.stringify(spec.env);
  Object.assign(workerEnv, slotPortEnv(req.slot_port));
  const worker = spawn(process.execPath, [fileURLToPath(import.meta.url), 'worker', '--state', statePath, '--mark', dispatchCommandMark(req.dispatch_id)], { detached: true, stdio: 'ignore', windowsHide: true, shell: false, env: workerEnv });
  if (worker.pid) fs.writeFileSync(path.join(runDir, 'worker.pid'), String(worker.pid), 'utf8');
  worker.unref();
  process.stdout.write(JSON.stringify(started));
  return 0;
}

function handleStatus(reqFile: string): number {
  const req = readJson<{ dispatch_id?: string; receipt_path?: string }>(reqFile), id = req?.dispatch_id ?? '', rPath = req?.receipt_path ?? '';
  const runDir = rPath ? path.dirname(rPath) : '';
  const state = runDir ? readJson<StateFile>(path.join(runDir, 'state.json')) : null;
  if (state?.req?.host && state.req.host !== 'local') { process.stdout.write(JSON.stringify({ schema_version: 1, dispatch_id: id, remote: 'unknown' } satisfies DispatchObservation)); return 0; }
  const receipt = rPath ? readJson<DispatchObservation>(rPath) : null;
  if (receipt && (receipt.remote === 'dead' || receipt.remote === 'unknown')) { process.stdout.write(JSON.stringify(receipt)); return 0; }
  const workerPidPath = runDir ? path.join(runDir, 'worker.pid') : '';
  if (state && state.req?.dispatch_id === id && (isAlive(workerPidPath ? readPidFile(workerPidPath) : null) || isAlive(runDir ? readPidFile(path.join(runDir, 'child.pid')) : null) || (workerPidPath && !fs.existsSync(workerPidPath) && Date.now() - Date.parse(state.started_at || '') < 15_000))) {
    const live = runDir ? readJson<{ activity?: unknown }>(path.join(runDir, 'live.json')) : null;
    const activity = (typeof live?.activity === 'string' ? redactLiveLine(live.activity).slice(0, ACTIVITY_MAX) : '') || undefined;
    process.stdout.write(JSON.stringify({ schema_version: 1, dispatch_id: id, remote: 'alive', kind: 'started', ...(activity ? { activity } : {}) } satisfies DispatchObservation));
    return 0;
  }
  const latest = rPath ? readJson<DispatchObservation>(rPath) : null;
  if (latest && (latest.remote === 'dead' || latest.remote === 'unknown')) { process.stdout.write(JSON.stringify(latest)); return 0; }
  if (!state) { process.stdout.write(JSON.stringify({ schema_version: 1, dispatch_id: id, remote: 'unknown' } satisfies DispatchObservation)); return 0; }
  const dead: DispatchObservation = { schema_version: 1, dispatch_id: id, remote: 'dead', kind: 'error', summary: 'worker exited without receipt' };
  if (rPath) writeJsonAtomic(rPath, dead);
  process.stdout.write(JSON.stringify(dead));
  return 0;
}

function handleCancel(reqFile: string): number {
  const req = readJson<{ dispatch_id?: string; receipt_path?: string }>(reqFile), id = req?.dispatch_id ?? '', rPath = req?.receipt_path ?? '';
  const runDir = rPath ? path.dirname(rPath) : '', state = runDir ? readJson<StateFile>(path.join(runDir, 'state.json')) : null;
  if (state?.req?.host && state.req.host !== 'local') { process.stdout.write(JSON.stringify({ schema_version: 1, dispatch_id: id, remote: 'unknown' } satisfies DispatchObservation)); return 0; }
  const receipt = rPath ? readJson<DispatchObservation>(rPath) : null;
  if (receipt?.remote === 'dead') { process.stdout.write(JSON.stringify({ schema_version: 1, dispatch_id: id, remote: 'dead' })); return 0; }
  if (!state || state.req?.dispatch_id !== id) { process.stdout.write(JSON.stringify({ schema_version: 1, dispatch_id: id, remote: 'unknown' })); return 0; }
  const workerPid = runDir ? readPidFile(path.join(runDir, 'worker.pid')) : null, childPid = runDir ? readPidFile(path.join(runDir, 'child.pid')) : null;
  if (runDir) writeJsonAtomic(path.join(runDir, 'cancel.flag'), { cancelled_at: new Date().toISOString() });
  const marks = [dispatchCommandMark(id), path.join(runDir, 'state.json')];
  let remote: 'dead' | 'unknown' = 'dead';
  if (isAlive(workerPid)) {
    const cmd = readProcessCommand(workerPid!);
    if (cmd === null) remote = 'unknown';
    else if (!hasDispatchMark(cmd, marks)) remote = isAlive(childPid, true) ? 'unknown' : 'dead';
    else {
      killPid(childPid, true); killPid(workerPid, true);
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
  const { req } = state, runDir = path.dirname(req.receipt_path), childPidFile = path.join(runDir, 'child.pid'), workerPidFile = path.join(runDir, 'worker.pid'), livePath = path.join(runDir, 'live.json');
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
    const gitDiffSync = (gArgs: string[]) => execFileSync('git', ['-C', req.worktree, ...gArgs], { encoding: 'utf8', shell: false, windowsHide: true, maxBuffer: 4 * 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }, stdio: ['ignore', 'pipe', 'pipe'] });
    try { promptText = formatInlinePrompt(promptText, gitDiffSync(['diff', '--stat', diffRange]), gitDiffSync(['diff', diffRange]), diffRange, diffCap(spec)); }
    catch (e) {
      const err = e as { stderr?: unknown; message?: string };
      const msg = (typeof err.stderr === 'string' ? err.stderr : err.message || 'git diff failed').trim().slice(0, 200);
      writeJsonAtomic(req.receipt_path, { schema_version: 1, dispatch_id: req.dispatch_id, remote: 'dead', kind: 'error', error_code: 'SPAWN_FAIL', summary: `inline review git diff failed: ${msg}` } satisfies DispatchObservation);
      return 0;
    }
    if (spec.prompt_mode === 'file') {
      const inlinePath = path.join(runDir, 'prompt-inline.md');
      fs.writeFileSync(inlinePath, promptText, 'utf8');
      spawnReq = { ...req, prompt_path: inlinePath };
    }
  }
  const { bin, args, stdinText, modelVersion, thinkingTier } = cmdSpawn(spec, spawnReq, promptText);
  const limits = req as DispatchRequest & LimitFields, specLimits = spec as ExecutorSpec & LimitFields;
  const explicitTimeoutMs = firstMs(200, SAFETY_CAP_MS, req.timeout_ms, spec.timeout_ms, process.env.HUFU_WORKER_TIMEOUT_MS);
  const hardTimeoutMs = firstMs(200, SAFETY_CAP_MS, limits.hard_timeout_ms, specLimits.hard_timeout_ms, process.env.HUFU_HARD_TIMEOUT_MS)
    ?? (explicitTimeoutMs === null ? null : Math.min(explicitTimeoutMs * 2, explicitTimeoutMs + 900_000));
  const silenceMs = firstMs(200, SAFETY_CAP_MS, limits.silence_ms, specLimits.silence_ms, process.env.HUFU_SILENCE_MS) ?? SILENCE_DEFAULT_MS;
  const tailGraceMs = firstMs(200, 120_000, limits.tail_grace_ms, specLimits.tail_grace_ms, process.env.HUFU_TAIL_GRACE_MS) ?? TAIL_GRACE_DEFAULT_MS;
  const safetyCapMs = configuredMs(process.env.HUFU_SAFETY_CAP_MS, 60_000, 24 * 60 * 60 * 1000) ?? SAFETY_CAP_MS;
  const graceMs = explicitTimeoutMs !== null ? Math.min(120_000, Math.max(200, Math.floor(explicitTimeoutMs / 2))) : 0;
  const checkMs = Math.min(1000, Math.max(50, Math.floor(Math.min(explicitTimeoutMs ?? SAFETY_CAP_MS, hardTimeoutMs ?? SAFETY_CAP_MS, silenceMs, tailGraceMs) / 4)));
  const initialHead = req.role === 'impl' || explicitTimeoutMs !== null ? gitHead(req.worktree) : null, commitBase = req.base_sha ?? initialHead;
  let spawnedPid: number | undefined, childStartedMs: number | null = null, childFinishedMs: number | null = null, firedLimit = hardTimeoutMs ?? explicitTimeoutMs ?? safetyCapMs, watcher: fs.FSWatcher | null = null, prevHead: string | null = initialHead, firstCommitMs: number | null = null;
  const startedAt = performance.now(), logPath = path.join(runDir, 'output.log');
  let stdoutJsonLogTruncated = false;
  const asyncTaskkill = (pid: number, force: boolean) => { try { spawn('taskkill', [...(force ? ['/F'] : []), '/T', '/PID', String(pid)], { shell: false, windowsHide: true, stdio: 'ignore' }).on('error', () => {}); } catch {} };

  const res = await new Promise<{ code: number | null; stdout: string; stderr: string; stdoutJsonLog: string; stderrJsonLog: string; logWrittenBytes: number; errCode?: string; timedOut?: boolean; cancelled?: boolean; settled?: boolean; reaped?: boolean; sawProtocolError?: boolean; stdinErr?: string }>((resolve) => {
    let stdout = '', stderr = '', stdoutJsonLog = '', stderrJsonLog = '', done = false, stdinErr = '', killReason: 'timeout' | 'cancel' | 'settle' | null = null;
    let lastAct = '', lastProgressAt = startedAt, lastFsAt = 0, lastLiveWriteAt = 0, liveWritten = false, stalled = false, markerArmed = false, sawProtocolError = false, logBytes = 0, liveQueued = false, prevStamp = 0;
    const slotEnv = slotPortEnv(req.slot_port);
    const recentSteps: string[] = [], env = { ...buildWorkerEnv(process.env, spec.env_passthrough, spec.env), ...slotEnv };
    if (!slotEnv.HUFU_SLOT_PORT) delete env.HUFU_SLOT_PORT;
    let lastOutputIso = new Date().toISOString();
    let timer: ReturnType<typeof setInterval> | undefined, hardTimer: ReturnType<typeof setTimeout> | undefined, giveUpTimer: ReturnType<typeof setTimeout> | undefined, settleTimer: ReturnType<typeof setTimeout> | undefined;
    const clearAllTimers = () => { if (timer) clearInterval(timer); if (hardTimer) clearTimeout(hardTimer); if (giveUpTimer) clearTimeout(giveUpTimer); if (settleTimer) clearTimeout(settleTimer); try { watcher?.close(); } catch {} watcher = null; };
    const flushLive = () => {
      const steps = recentSteps.slice(-STEP_KEEP).map((step) => redactLiveLine(step).slice(0, STEP_MAX)).filter(Boolean);
      const activity = lastAct ? redactLiveLine(lastAct).slice(0, ACTIVITY_MAX) : '';
      try { writeJsonAtomic(livePath, { recent_steps: steps, last_output_at: lastOutputIso, stalled, updated_at: new Date().toISOString(), ...(activity ? { activity } : {}) }); liveWritten = true; lastLiveWriteAt = performance.now(); } catch {}
    };
    const scheduleLive = () => { if (!liveQueued) { liveQueued = true; queueMicrotask(() => { liveQueued = false; if (!done) flushLive(); }); } };
    const markOutput = () => {
      lastOutputIso = new Date().toISOString();
      if (!liveWritten || performance.now() - lastLiveWriteAt >= 500) scheduleLive();
    };
    const appendLog = (text: string) => {
      if (!text || logBytes >= MAX_DISK_LOG) return;
      const piece = text.slice(0, MAX_DISK_LOG - logBytes);
      try { fs.appendFileSync(logPath, piece, 'utf8'); logBytes += Buffer.byteLength(piece, 'utf8'); } catch {}
    };
    const settle = (extra: { code: number | null; errCode?: string; reaped: boolean }) => {
      if (done) return;
      done = true; childFinishedMs = Date.now(); flushLive(); clearAllTimers();
      resolve({
        code: killReason === 'cancel' || killReason === 'timeout' ? null : extra.code, stdout, stderr, stdoutJsonLog, stderrJsonLog, logWrittenBytes: logBytes,
        ...(extra.errCode ? { errCode: extra.errCode } : {}), ...(killReason === 'timeout' ? { timedOut: true } : {}),
        ...(killReason === 'cancel' ? { cancelled: true } : {}), ...(killReason === 'settle' ? { settled: true } : {}),
        ...(sawProtocolError ? { sawProtocolError: true } : {}), reaped: extra.reaped, stdinErr,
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
      hardTimer = setTimeout(() => { if (!done) { if (process.platform === 'win32') asyncTaskkill(pid, true); else killPosix(pid, 'SIGKILL'); try { child.kill('SIGKILL'); } catch {} } }, 800);
      giveUpTimer = setTimeout(() => { settle({ code: null, reaped: false }); }, 2800);
    };
    const bindStream = (stream: NodeJS.ReadableStream | null, sink: (text: string) => void, onJsonLine: (jsonLine: string) => void) => {
      const dec = new StringDecoder('utf8'), rawWindow: string[] = [];
      let pending = '', ended = false, prevBase64 = false;
      const onLine = (line: string) => {
        if (isSubstantiveProgressLine(line)) {
          lastProgressAt = performance.now();
          if (stalled) { stalled = false; scheduleLive(); }
        }
        const trimmed = line.trim();
        const endMarker = seesEndMarker(trimmed, req.role), protocolError = seesProtocolError(trimmed);
        if (endMarker && !protocolError) sawProtocolError = false;
        if (endMarker && !markerArmed && !done && !killReason) { markerArmed = true; settleTimer = setTimeout(() => finishKill('settle'), tailGraceMs); }
        if (protocolError) sawProtocolError = true;
        if (trimmed.startsWith('{') && trimmed.endsWith('}')) onJsonLine(compactRunnerSignatures(trimmed));
        const { step, keep, base64 } = liveStep(line, rawWindow, prevBase64);
        prevBase64 = base64;
        if (keep) { rawWindow.push(keep); if (rawWindow.length > LIVE_CONTEXT_LINES) rawWindow.splice(0, rawWindow.length - LIVE_CONTEXT_LINES); }
        if (!step || recentSteps.at(-1) === step) return;
        recentSteps.push(step); if (recentSteps.length > STEP_KEEP) recentSteps.splice(0, recentSteps.length - STEP_KEEP);
        lastAct = step; scheduleLive();
      };
      const take = (text: string, final: boolean) => {
        if (text) sink(text);
        pending += text;
        for (;;) { const nl = pending.indexOf('\n'); if (nl < 0) break; let line = pending.slice(0, nl); pending = pending.slice(nl + 1); if (line.endsWith('\r')) line = line.slice(0, -1); onLine(line); }
        if (pending.length > MAX_MEM) { onLine(pending); pending = ''; }
        if (final && pending) { const line = pending.endsWith('\r') ? pending.slice(0, -1) : pending; pending = ''; if (line) onLine(line); }
      };
      stream?.on('data', (chunk: Buffer | string) => { if (!ended) { const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk); if (buf.length) markOutput(); take(dec.write(buf), false); } });
      stream?.on('end', () => { if (!ended) { ended = true; take(dec.end(), true); } });
    };
    childStartedMs = Date.now(); prevStamp = treeStamp(req.worktree);
    const child = spawn(bin, args, { cwd: req.worktree, shell: false, windowsHide: true, env, stdio: ['pipe', 'pipe', 'pipe'], ...(process.platform !== 'win32' ? { detached: true } : {}) });
    spawnedPid = child.pid;
    if (child.pid) try { fs.writeFileSync(childPidFile, String(child.pid), 'utf8'); } catch {}
    try {
      watcher = fs.watch(req.worktree, { recursive: true }, (_ev, filename) => {
        const name = filename == null ? '' : String(filename);
        if (name && name !== '.git' && !name.startsWith('.git/') && !name.startsWith('.git\\')) lastFsAt = performance.now();
      });
      watcher.on('error', () => {});
    } catch { watcher = null; }
    bindStream(child.stdout, (text) => { stdout = capTail(stdout, text); appendLog(text); }, (jl) => {
      if (stdoutJsonLog.length + jl.length + 1 <= MAX_JSON_LOG) stdoutJsonLog += `${jl}\n`;
      else stdoutJsonLogTruncated = true;
    });
    bindStream(child.stderr, (text) => { stderr = capTail(stderr, text); appendLog(text); }, (jl) => { if (stderrJsonLog.length + jl.length + 1 <= MAX_JSON_LOG) stderrJsonLog += `${jl}\n`; });
    child.stdin?.on('error', (e) => { stdinErr = (e as NodeJS.ErrnoException).message || 'stdin error'; });
    child.on('error', (e) => { stderr = capTail(stderr, e.message); settle({ code: null, errCode: (e as NodeJS.ErrnoException).code, reaped: true }); });
    child.on('close', (code) => { settle({ code, reaped: true }); });
    if (fs.existsSync(path.join(runDir, 'cancel.flag'))) { finishKill('cancel'); return; }
    timer = setInterval(() => {
      if (done || killReason) return;
      if (fs.existsSync(path.join(runDir, 'cancel.flag'))) { finishKill('cancel'); return; }
      const stamp = treeStamp(req.worktree); if (stamp > prevStamp) lastFsAt = performance.now(); prevStamp = stamp;
      const monoNow = performance.now(), elapsed = monoNow - startedAt;
      // 编码全程记录首次新提交；临门推进同时续上滑动宽限（仍受 hardTimeoutMs / safetyCapMs 封顶）。
      const nearTimeout = explicitTimeoutMs !== null && prevHead !== null && elapsed + graceMs >= explicitTimeoutMs;
      const head = req.role === 'impl' || nearTimeout ? gitHead(req.worktree) : prevHead;
      if (req.role === 'impl' && firstCommitMs === null && head && commitBase && head !== commitBase) firstCommitMs = Date.now();
      if (head && head !== prevHead) { prevHead = head; lastProgressAt = monoNow; }
      lastProgressAt = Math.max(lastProgressAt, lastFsAt);
      const nowStalled = monoNow - lastProgressAt >= silenceMs;
      if (nowStalled !== stalled) { stalled = nowStalled; flushLive(); }
      if (hardTimeoutMs !== null && elapsed >= hardTimeoutMs) { firedLimit = hardTimeoutMs; finishKill('timeout'); return; }
      if (elapsed >= safetyCapMs) { firedLimit = safetyCapMs; finishKill('timeout'); return; }
      if (explicitTimeoutMs === null || markerArmed || elapsed < explicitTimeoutMs) return;
      if (monoNow - lastProgressAt < graceMs) return;
      firedLimit = explicitTimeoutMs; finishKill('timeout');
    }, checkMs);
    if (stdinText !== null) child.stdin?.write(stdinText);
    child.stdin?.end();
  });
  try { fs.unlinkSync(livePath); } catch {}

  const combined = capTail([res.stdout, res.stderr].filter(Boolean).join('\n'), '', MAX_DISK_LOG);
  if (res.logWrittenBytes === 0 && !fs.existsSync(logPath) && combined) { try { fs.writeFileSync(logPath, combined, 'utf8'); } catch {} }
  const afterHead = gitHead(req.worktree), settleOk = Boolean(res.settled && res.reaped && !res.sawProtocolError);
  const exitCode = res.settled ? (settleOk ? 0 : (typeof res.code === 'number' && res.code !== 0 ? res.code : 1)) : res.code;
  const fam = familyOfSpec(req.executor, spec);
  const hint = { cli: req.executor, family: fam };
  const stdoutUsageExt = extractCliUsage(res.stdoutJsonLog || res.stdout, hint);
  const bufferedText = stdoutUsageExt.assistant_text?.trim();
  const assistantText = res.stdout.length >= MAX_MEM && !stdoutJsonLogTruncated && bufferedText
    ? bufferedText : extractCliUsage(res.stdout, hint).assistant_text?.trim() || bufferedText;
  const cleanText = assistantText ? redactRunnerText(assistantText) : '';
  const summary = runnerResultSummary(cleanText, combined, res.stderr, exitCode);
  const usage = stdoutUsageExt.usage ?? extractCliUsage(res.stderrJsonLog || res.stderr, { cli: req.executor, family: fam }).usage ?? undefined;
  let obs: DispatchObservation;
  if (res.cancelled || res.timedOut) {
    const stillAlive = !res.reaped && isAlive(spawnedPid, true);
    if (!stillAlive) try { fs.unlinkSync(childPidFile); } catch {}
    obs = res.cancelled
      ? { schema_version: 1, dispatch_id: req.dispatch_id, remote: stillAlive ? 'unknown' : 'dead', kind: 'error', summary: 'cancelled' }
      : { schema_version: 1, dispatch_id: req.dispatch_id, remote: stillAlive ? 'unknown' : 'dead', kind: 'error', error_code: 'INFRA_TIMEOUT', summary: `worker timeout after ${firedLimit}ms` };
  } else {
    try { fs.unlinkSync(childPidFile); } catch {}
    if (res.stdinErr && stdinText) obs = { schema_version: 1, dispatch_id: req.dispatch_id, remote: 'dead', kind: 'error', error_code: 'SPAWN_FAIL', summary: `failed to deliver prompt via stdin: ${res.stdinErr}` };
    else if (exitCode !== 0 || res.sawProtocolError) {
      const spawnErr = res.errCode === 'ENOENT' || res.errCode === 'EINVAL' || res.errCode === 'EACCES';
      const error_code = spawnErr ? 'SPAWN_FAIL' : quotaFromStderrTail(res.stderr) ? 'QUOTA_FREEZE' : undefined;
      obs = { schema_version: 1, dispatch_id: req.dispatch_id, remote: 'dead', kind: 'error', ...(exitCode !== null ? { exit_code: exitCode } : {}), ...(error_code ? { error_code } : {}), ...(error_code === 'QUOTA_FREEZE' ? { retry_after_sec: 120 } : {}), ...(usage ? { usage } : {}), summary: spawnErr ? `CLI spawn failed (${res.errCode}): ${spec.command}` : summary };
    } else if (req.role === 'review') {
      const sumPath = path.join(runDir, 'review-summary.md');
      fs.writeFileSync(sumPath, cleanText || redactRunnerText(compactRunnerSignatures(res.stdout || combined)) || 'empty review output', { encoding: 'utf8', mode: 0o600 });
      const realHead = afterHead && /^[0-9a-f]{40}$/i.test(afterHead) ? afterHead.toLowerCase() : '';
      if (req.head_sha && realHead && req.head_sha !== realHead) obs = { schema_version: 1, dispatch_id: req.dispatch_id, remote: 'dead', kind: 'error', exit_code: 0, summary: 'worktree HEAD changed during review' };
      else {
        const parsed = parseVerdict(assistantText || res.stdout), passOk = parsed.verdict !== 'pass' || Boolean(realHead && realHead === (req.head_sha || realHead));
        obs = !(realHead && passOk)
          ? { schema_version: 1, dispatch_id: req.dispatch_id, remote: 'dead', kind: 'error', exit_code: 0, summary: 'missing 40-char head_sha for review' }
          : { schema_version: 1, dispatch_id: req.dispatch_id, remote: 'dead', kind: 'done', exit_code: 0, review: { family: fam, head_sha: realHead, verdict: parsed.verdict, verdict_invalid: parsed.verdict_invalid, summary_path: sumPath }, ...(usage ? { usage } : {}), summary };
      }
    } else obs = { schema_version: 1, dispatch_id: req.dispatch_id, remote: 'dead', kind: 'done', exit_code: 0, ...(afterHead ? { head_sha: afterHead } : {}), ...(usage ? { usage } : {}), summary };
  }
  if (modelVersion) obs.model_version = modelVersion;
  if (thinkingTier) obs.thinking = thinkingTier;
  if (childStartedMs !== null) obs.worker_duration_ms = Math.max(0, (childFinishedMs ?? Date.now()) - childStartedMs);
  if (req.role === 'impl') {
    if (firstCommitMs === null && afterHead && commitBase && afterHead !== commitBase) firstCommitMs = childFinishedMs ?? Date.now();
    obs.post_commit_linger_ms = firstCommitMs === null ? null : Math.max(0, (childFinishedMs ?? Date.now()) - firstCommitMs);
  }
  writeJsonAtomic(req.receipt_path, obs);
  try { fs.unlinkSync(workerPidFile); } catch {}
  return 0;
}

const argv = process.argv.slice(2), cmd = argv[0];
const argAfter = (flag: string): string => { const i = argv.indexOf(flag); return i >= 0 ? (argv[i + 1] ?? '') : ''; };
if (cmd === 'start') process.exitCode = handleStart(argAfter('--request'));
else if (cmd === 'status') process.exitCode = handleStatus(argAfter('--request'));
else if (cmd === 'cancel') process.exitCode = handleCancel(argAfter('--request'));
else if (cmd === 'worker') void handleWorker(argAfter('--state')).then((c) => { process.exitCode = c; });
else { process.stderr.write('usage: local-runner <start|status|cancel|worker>\n'); process.exitCode = 1; }
