import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { normalizeSharedDepList } from './shared-deps.ts';
import { DEFAULT_ALLOWED_IGNORED_DIRS, isValidTrackerProject, normalizeFamilyName, normalizeVerifyCommands, type AdmissionConfig, type CodingTierMap, type DisplayTerms, type ExecutorSpec, type HandoffConfig, type HufuConfig, type NotifyMode, type ReviewMode, type ReviewTierMap, type SshHostSpec, type TelemetryConfig, type TrackerKind } from './types.ts';
import { normFsPath, remoteHost, resolveWorkspace } from './workspace.ts';
import { PRESETS } from './runner-shared.ts';

export const DEFAULT_HANDOFF: HandoffConfig = {
  enabled: true, auto_init: false, allow_worktree: false, max_bytes: 4096,
  delta_bytes: 409600, min_turns: 4, context_token_threshold: 360000, stale_hours: 72,
};

function explicitContextThreshold(handoff: unknown): number | undefined {
  if (!isObj(handoff) || !Object.hasOwn(handoff, 'context_token_threshold')) return undefined;
  const raw: unknown = handoff.context_token_threshold;
  if (typeof raw !== 'number' && typeof raw !== 'string') return undefined;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.max(32000, n) : undefined;
}

const DEF_CODE = ['claude', 'codex'], DEF_REV = ['codex', 'claude', 'gemini'];
const TRACKERS = new Set<TrackerKind>(['auto', 'gitlab', 'github', 'local']);
const MODES = new Set<ReviewMode>(['standard', 'matt', 'single', 'dual', 'none']);
const TEL_MODES = new Set(['off', 'display', 'gate']);
const NOTIFY_MODES = new Set<NotifyMode>(['quiet', 'milestone', 'verbose']);
const isObj = (v: unknown): v is Record<string, any> => Boolean(v && typeof v === 'object' && !Array.isArray(v));
const strArr = (v: unknown): string[] | undefined => Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x.trim() !== '').map((x) => x.trim()) : undefined;
const strRec = (v: unknown): Record<string, string> | undefined => {
  if (!isObj(v)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, val] of Object.entries(v)) if (typeof val === 'string' && val.trim()) out[k] = val.trim();
  return Object.keys(out).length ? out : undefined;
};
const codingTier = (v: unknown): ExecutorSpec['coding_tier'] | undefined => v === 1 || v === 2 || v === 'escalation' ? v : undefined;
const reviewTier = (v: unknown): ExecutorSpec['review_tier'] | undefined => v === 1 || v === 2 ? v : undefined;
const maxConc = (v: unknown): number | undefined => typeof v === 'number' && Number.isInteger(v) && v >= 1 ? v : undefined;
const tierMap = (v: unknown, keys: readonly string[]): Record<string, string[]> | undefined => {
  if (!isObj(v)) return undefined;
  const out: Record<string, string[]> = {};
  for (const key of keys) {
    const arr = strArr(v[key]);
    if (arr?.length) out[key] = [...new Set(arr)];
  }
  return Object.keys(out).length ? out : undefined;
};
type ExecutorTiers = Pick<ExecutorSpec, 'coding_tier' | 'review_tier'>;
function tierOverrides(coding?: CodingTierMap, review?: ReviewTierMap): ReadonlyMap<string, ExecutorTiers> {
  const overrides = new Map<string, ExecutorTiers>();
  const fill = (names: string[] | undefined, tiers: ExecutorTiers) => {
    for (const name of names ?? []) overrides.set(name, { ...overrides.get(name), ...tiers });
  };
  fill(coding?.escalation, { coding_tier: 'escalation' });
  fill(coding?.tier2, { coding_tier: 2 });
  fill(coding?.tier1, { coding_tier: 1 });
  fill(review?.tier2, { review_tier: 2 });
  fill(review?.tier1, { review_tier: 1 });
  return overrides;
}
function applyHostTiers(hostExecs: Record<string, ExecutorSpec> | undefined, baseExecs: Record<string, ExecutorSpec> | undefined, overrides: ReadonlyMap<string, ExecutorTiers>): void {
  if (!hostExecs) return;
  for (const [name, spec] of Object.entries(hostExecs)) {
    const base = baseExecs?.[name] ?? overrides.get(name);
    if (spec.coding_tier == null && base?.coding_tier != null) spec.coding_tier = base.coding_tier;
    if (spec.review_tier == null && base?.review_tier != null) spec.review_tier = base.review_tier;
  }
}
function applyExecutorTiers(executors: Record<string, ExecutorSpec> | undefined, overrides: ReadonlyMap<string, ExecutorTiers>): Record<string, ExecutorSpec> | undefined {
  if (executors) for (const [name, spec] of Object.entries(executors)) Object.assign(spec, overrides.get(name));
  return executors;
}
const execMap = (v: unknown, allowPartial = false): Record<string, ExecutorSpec> | undefined => {
  if (!isObj(v)) return undefined;
  const out: Record<string, ExecutorSpec> = {};
  const modes = new Set(['stdin', 'file']), rolesSet = new Set(['impl', 'review']);
  for (const [k, val] of Object.entries(v)) {
    if (!isObj(val)) continue;
    const cmd = typeof val.command === 'string' ? val.command.trim() : '';
    if (!allowPartial && !cmd) continue;
    const roles = Array.isArray(val.roles) ? val.roles.filter((r: unknown): r is 'impl' | 'review' => rolesSet.has(String(r))) : undefined;
    const env = strRec(val.env);
    const ct = codingTier(val.coding_tier), rt = reviewTier(val.review_tier), mc = maxConc(val.max_concurrency);
    const spec: ExecutorSpec = {
      command: cmd,
      ...(Array.isArray(val.args) ? { args: val.args.filter((x: unknown): x is string => typeof x === 'string') } : {}),
      ...(Array.isArray(val.review_args) ? { review_args: val.review_args.filter((x: unknown): x is string => typeof x === 'string') } : {}),
      ...(typeof val.family === 'string' && val.family.trim() ? { family: val.family.trim() } : {}),
      ...(modes.has(val.prompt_mode) ? { prompt_mode: val.prompt_mode as ExecutorSpec['prompt_mode'] } : {}),
      ...(typeof val.model === 'string' && val.model.trim() ? { model: val.model.trim() } : {}),
      ...(typeof val.thinking === 'string' && val.thinking.trim() ? { thinking: val.thinking.trim() } : {}),
      ...(roles?.length ? { roles } : {}),
      ...(strArr(val.hosts)?.length ? { hosts: strArr(val.hosts) } : {}),
      ...(typeof val.host === 'string' && val.host.trim() ? { host: val.host.trim() } : {}),
      ...(strArr(val.tags)?.length ? { tags: strArr(val.tags) } : {}),
      ...(typeof val.telemetry_pool === 'string' && val.telemetry_pool.trim() ? { telemetry_pool: val.telemetry_pool.trim() } : {}),
      ...(typeof val.timeout_ms === 'number' && val.timeout_ms >= 1000 ? { timeout_ms: Math.floor(val.timeout_ms) } : {}),
      ...(typeof val.hard_timeout_ms === 'number' && Number.isFinite(val.hard_timeout_ms) && val.hard_timeout_ms >= 200 ? { hard_timeout_ms: Math.min(86_400_000, Math.floor(val.hard_timeout_ms)) } : {}),
      ...(typeof val.silence_ms === 'number' && Number.isFinite(val.silence_ms) && val.silence_ms >= 200 ? { silence_ms: Math.min(86_400_000, Math.floor(val.silence_ms)) } : {}),
      ...(typeof val.tail_grace_ms === 'number' && Number.isFinite(val.tail_grace_ms) && val.tail_grace_ms >= 200 ? { tail_grace_ms: Math.min(120_000, Math.floor(val.tail_grace_ms)) } : {}),
      ...(val.review_diff_mode === 'inline' || val.review_diff_mode === 'worktree' ? { review_diff_mode: val.review_diff_mode } : {}),
      ...(typeof val.review_diff_max_bytes === 'number' && val.review_diff_max_bytes >= 1024 ? { review_diff_max_bytes: Math.min(524288, Math.floor(val.review_diff_max_bytes)) } : {}),
      ...(strArr(val.env_passthrough)?.length ? { env_passthrough: strArr(val.env_passthrough) } : {}),
      ...(env ? { env } : {}),
      ...(ct !== undefined ? { coding_tier: ct } : {}),
      ...(rt !== undefined ? { review_tier: rt } : {}),
      ...(mc !== undefined ? { max_concurrency: mc } : {}),
    };
    if (cmd || Object.keys(spec).length > 1) out[k] = spec;
  }
  return Object.keys(out).length ? out : undefined;
};
const finiteNum = (v: unknown): number | undefined => typeof v === 'number' && Number.isFinite(v) ? v : undefined;
function parseDisplayTerms(v: unknown): Partial<DisplayTerms> | undefined {
  if (!isObj(v)) return undefined;
  const out: Partial<DisplayTerms> = {};
  for (const key of ['autopilot', 'report', 'capsules', 'sparks', 'counsel', 'runbook'] as const) {
    const raw = v[key];
    if (typeof raw !== 'string') continue;
    const label = raw.trim();
    if (label && [...label].length <= 32 && !/[\x00-\x1f\x7f<>]/.test(label)) out[key] = label;
  }
  return Object.keys(out).length ? out : undefined;
}
function escalationRounds(v: unknown): 0 | 1 | 2 {
  if (typeof v !== 'number' && typeof v !== 'string') return 1;
  const n = Number(v);
  return !Number.isFinite(n) ? 1 : n <= 0 ? 0 : n >= 2 ? 2 : 1;
}
/** Absolute on either platform. Relative paths and NUL bytes are rejected. */
function absDir(v: unknown): string | undefined {
  if (typeof v !== 'string' || v.includes('\0')) return undefined;
  const t = v.trim();
  if (!t || t.includes('\0')) return undefined;
  if (!(t.startsWith('/') || t.startsWith('\\') || /^[A-Za-z]:[\\/]/.test(t))) return undefined;
  return t;
}
function parseAdmission(v: unknown): AdmissionConfig | undefined {
  if (!isObj(v)) return undefined;
  const out: AdmissionConfig = {}, r = finiteNum(v.mem_reserve_gib), pt = finiteNum(v.est_mem_per_ticket_gib), pr = finiteNum(v.est_mem_per_review_gib), b = finiteNum(v.burst_step), p = finiteNum(v.pace_interval_ms), mc = finiteNum(v.max_concurrency);
  if (typeof v.enabled === 'boolean') out.enabled = v.enabled;
  if (r !== undefined && r >= 0) out.mem_reserve_gib = r;
  if (pt !== undefined && pt >= 0) out.est_mem_per_ticket_gib = pt;
  if (pr !== undefined && pr >= 0) out.est_mem_per_review_gib = pr;
  if (b !== undefined && b >= 1) out.burst_step = Math.floor(b);
  if (p !== undefined && p >= 0) out.pace_interval_ms = Math.floor(p);
  if (v.max_concurrency === null) out.max_concurrency = null;
  else if (mc !== undefined && mc >= 1) out.max_concurrency = Math.floor(mc);
  const reviewMax = v.max_review_concurrency;
  if (reviewMax === null || (typeof reviewMax === 'number' && Number.isInteger(reviewMax) && reviewMax >= 1)) out.max_review_concurrency = reviewMax;
  return Object.keys(out).length ? out : undefined;
}
const sshHostsMap = (v: unknown): Record<string, SshHostSpec> | undefined => {
  if (!isObj(v)) return undefined;
  const out: Record<string, SshHostSpec> = {};
  const safeStr = (x: unknown): string | undefined => typeof x === 'string' && x.trim() && !/[\0\r\n]/.test(x) ? x.trim() : undefined;
  for (const [k, val] of Object.entries(v)) {
    const key = k.trim();
    if (!key || !isObj(val)) continue;
    const ex = execMap(val.executors, true), args = strArr(val.ssh_args), pass = strArr(val.env_passthrough), env = strRec(val.env), wtRoot = absDir(val.worktrees_root), admission = parseAdmission(val.admission), sharedDeps = normalizeSharedDepList(val.shared_dep_paths);
    const orcaCmd = safeStr(val.orca_command), quotaSnap = safeStr(val.quota_snapshot_path);
    out[key] = {
      ...(typeof val.ssh_host === 'string' && val.ssh_host.trim() ? { ssh_host: val.ssh_host.trim() } : {}), ...(args?.length ? { ssh_args: args } : {}),
      ...(typeof val.repo_dir === 'string' && val.repo_dir.trim() ? { repo_dir: val.repo_dir.trim() } : {}), ...(typeof val.runs_dir === 'string' && val.runs_dir.trim() ? { runs_dir: val.runs_dir.trim() } : {}),
      ...(ex ? { executors: ex } : {}), ...(typeof val.thinking === 'string' && val.thinking.trim() ? { thinking: val.thinking.trim() } : {}),
      ...(typeof val.timeout_ms === 'number' && val.timeout_ms >= 1000 ? { timeout_ms: Math.floor(val.timeout_ms) } : {}),
      ...(typeof val.hard_timeout_ms === 'number' && Number.isFinite(val.hard_timeout_ms) && val.hard_timeout_ms >= 200 ? { hard_timeout_ms: Math.min(86_400_000, Math.floor(val.hard_timeout_ms)) } : {}),
      ...(typeof val.silence_ms === 'number' && Number.isFinite(val.silence_ms) && val.silence_ms >= 200 ? { silence_ms: Math.min(86_400_000, Math.floor(val.silence_ms)) } : {}),
      ...(typeof val.tail_grace_ms === 'number' && Number.isFinite(val.tail_grace_ms) && val.tail_grace_ms >= 200 ? { tail_grace_ms: Math.min(120_000, Math.floor(val.tail_grace_ms)) } : {}),
      ...(pass?.length ? { env_passthrough: pass } : {}), ...(env ? { env } : {}), ...(wtRoot ? { worktrees_root: wtRoot } : {}), ...(admission ? { admission } : {}), ...(sharedDeps ? { shared_dep_paths: sharedDeps } : {}),
      ...(orcaCmd ? { orca_command: orcaCmd } : {}), ...(quotaSnap ? { quota_snapshot_path: quotaSnap } : {}),
    };
  }
  return Object.keys(out).length ? out : undefined;
};
const PROTO_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const sanitizeJson = (v: unknown): any => {
  if (Array.isArray(v)) return v.map(sanitizeJson);
  if (!v || typeof v !== 'object') return v;
  const out: Record<string, any> = {};
  for (const k of Object.keys(v)) if (!PROTO_KEYS.has(k)) out[k] = sanitizeJson((v as Record<string, unknown>)[k]);
  return out;
};
function deepMerge(base: Record<string, any>, over: Record<string, any>): Record<string, any> {
  const out: Record<string, any> = {};
  for (const [k, v] of Object.entries(base)) if (!PROTO_KEYS.has(k) && v !== undefined) out[k] = v;
  for (const [k, v] of Object.entries(over)) {
    if (PROTO_KEYS.has(k) || !Object.hasOwn(over, k) || v === undefined) continue;
    out[k] = isObj(v) && isObj(out[k]) ? deepMerge(out[k], v) : Array.isArray(v) ? [...v] : v;
  }
  return out;
}
function readJsonLayer(file: string, warnings: string[]): Record<string, any> | null {
  try {
    if (!fs.existsSync(file) || !fs.lstatSync(file).isFile()) return null;
    const parsed = sanitizeJson(JSON.parse(fs.readFileSync(file, 'utf8')) as unknown);
    if (!isObj(parsed)) { warnings.push(`invalid_object:${path.basename(file)}`); return null; }
    if (parsed.schema_version !== undefined && parsed.schema_version !== 1) warnings.push(`schema_version:${String(parsed.schema_version)}`);
    return parsed;
  } catch (e) { warnings.push(`parse_error:${path.basename(file)}:${(e as Error).message}`); return null; }
}

function originRemoteUrl(gitCommonDir: string | null): string {
  if (!gitCommonDir) return '';
  try {
    const cfgPath = path.join(gitCommonDir, 'config');
    if (!fs.existsSync(cfgPath)) return '';
    const m = fs.readFileSync(cfgPath, 'utf8').match(/\[remote "origin"\][\s\S]*?(?=\r?\n\[|$)/);
    return m?.[0].match(/^\s*url\s*=\s*(.+)$/m)?.[1]?.trim() ?? '';
  } catch { return ''; }
}

const trackedCache = new Map<string, { mtimeMs: number; state: 'tracked' | 'untracked' | 'unknown' }>();

function gitIndexMtime(root: string): number {
  try {
    const git = path.join(root, '.git');
    const st = fs.lstatSync(git);
    let indexFile = '';
    if (st.isDirectory()) indexFile = path.join(git, 'index');
    else if (st.isFile()) {
      const m = fs.readFileSync(git, 'utf8').match(/gitdir:\s*(.+)/);
      if (!m?.[1]) return 0;
      indexFile = path.join(path.resolve(root, m[1].trim()), 'index');
    } else return 0;
    return fs.statSync(indexFile).mtimeMs;
  } catch { return 0; }
}

function isTrackedLocal(root: string, rel: string, isGit: boolean): 'tracked' | 'untracked' | 'unknown' {
  if (!isGit) return 'untracked';
  const mtimeMs = gitIndexMtime(root);
  const key = `${root}\0${rel}`;
  if (mtimeMs > 0) {
    const hit = trackedCache.get(key);
    if (hit && hit.mtimeMs === mtimeMs) return hit.state;
  }
  let state: 'tracked' | 'untracked' | 'unknown' = 'unknown';
  try {
    const res = spawnSync('git', ['-C', root, 'ls-files', '-z', '--', rel], { encoding: 'utf8', shell: false, windowsHide: true });
    if (!res.error && res.status === 0) state = res.stdout.trim().length > 0 ? 'tracked' : 'untracked';
  } catch { state = 'unknown'; }
  if (mtimeMs > 0) trackedCache.set(key, { mtimeMs, state });
  return state;
}

function matchPathPrefix(rootNorm: string, pat: string): boolean {
  const p = normFsPath(pat);
  return rootNorm === p || rootNorm.startsWith(`${p}${path.sep}`);
}

function projectMatchesOrigin(project: string, originUrl: string): boolean {
  const rh = remoteHost(originUrl);
  const slash = rh.indexOf('/');
  if (!rh || slash < 0) return false;
  const proj = project.toLowerCase();
  const repoPath = rh.slice(slash + 1);
  const first = proj.split('/')[0] ?? '';
  if (first.includes('.')) return proj === rh;
  return proj === repoPath;
}

function strictDirNames(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  const out: string[] = [], seen = new Set<string>();
  for (const x of v) {
    const t = typeof x === 'string' ? x.trim() : '';
    if (!t || t === '@defaults' || t === '.' || t === '..' || t.includes('/') || t.includes('\\') || t.includes('..') || seen.has(t)) continue;
    seen.add(t); out.push(t);
  }
  return out;
}
function parseAllowedList(v: unknown): { list: string[]; hasDefaults: boolean } | null {
  if (!Array.isArray(v)) return null;
  const list: string[] = [], seen = new Set<string>(), push = (d: string) => { if (!seen.has(d)) { seen.add(d); list.push(d); } };
  let hasDefaults = false;
  for (const x of v) {
    const t = typeof x === 'string' ? x.trim() : '';
    if (!t) continue;
    if (t === '@defaults') { hasDefaults = true; for (const d of DEFAULT_ALLOWED_IGNORED_DIRS) push(d); continue; }
    if (t === '.' || t === '..' || t.includes('/') || t.includes('\\') || t.includes('..')) continue;
    push(t);
  }
  return { list, hasDefaults };
}
function foldIgnoredDirs(layers: Array<Record<string, any> | null | undefined>): { allowed: string[]; extra: string[]; exclude: string[]; warning?: string } {
  let base: string[] | undefined, sawExplicit = false, lastHadDefaults = false;
  const extra: string[] = [], exclude: string[] = [], extraSeen = new Set<string>(), excludeSeen = new Set<string>();
  for (const layer of layers) {
    if (!layer || !isObj(layer.gc)) continue;
    const gc = layer.gc as Record<string, unknown>;
    if (Object.hasOwn(gc, 'allowed_ignored_dirs')) {
      const parsed = parseAllowedList(gc.allowed_ignored_dirs);
      if (parsed) { sawExplicit = true; lastHadDefaults = parsed.hasDefaults; base = parsed.list; }
    }
    if (Object.hasOwn(gc, 'extra_allowed_ignored_dirs')) for (const d of strictDirNames(gc.extra_allowed_ignored_dirs)) if (!extraSeen.has(d)) { extraSeen.add(d); extra.push(d); }
    if (Object.hasOwn(gc, 'exclude_ignored_dirs')) for (const d of strictDirNames(gc.exclude_ignored_dirs)) if (!excludeSeen.has(d)) { excludeSeen.add(d); exclude.push(d); }
  }
  const baseList = base ?? [...DEFAULT_ALLOWED_IGNORED_DIRS];
  let warning: string | undefined;
  if (sawExplicit && base && base.length > 0 && !lastHadDefaults) {
    const missing = DEFAULT_ALLOWED_IGNORED_DIRS.filter((d) => !base!.includes(d));
    if (missing.length) warning = `gc.allowed_ignored_dirs_shadows_defaults:missing=${missing.join(',')}`;
  }
  const excludeSet = new Set(exclude), allowed: string[] = [], seen = new Set<string>();
  for (const d of [...baseList, ...extra]) if (!excludeSet.has(d) && !seen.has(d)) { seen.add(d); allowed.push(d); }
  return { allowed, extra, exclude, warning };
}

function stripUntrusted(src: Record<string, any>, allowAuto: boolean, ignored: string[], originUrl = '', baseTrackerKind: TrackerKind = 'auto', trustedReviewers: ReadonlySet<string> = new Set()): Record<string, any> {
  const out: Record<string, any> = deepMerge({}, src);
  const drop = (obj: Record<string, any> | undefined, key: string, label: string) => {
    if (obj && Object.hasOwn(obj, key) && obj[key] !== undefined) { delete obj[key]; ignored.push(label); }
  };
  for (const sec of ['runner', 'telemetry', 'tracker', 'workflow', 'gc', 'hooks', 'budgets', 'routing', 'display', 'updates']) {
    if (Object.hasOwn(out, sec) && out[sec] !== undefined && !isObj(out[sec])) {
      delete out[sec];
      ignored.push(sec);
    }
  }
  if (isObj(out.runner)) {
    for (const k of ['command', 'args', 'executors', 'ssh_hosts', 'families', 'hosts', 'local_fallback', 'target_host', 'worktrees_root', 'admission', 'coding_tiers', 'review_tiers', 'coding_executors', 'review_executors', 'shared_dep_paths']) drop(out.runner, k, `runner.${k}`);
  }
  if (isObj(out.telemetry)) {
    for (const k of ['command', 'args']) drop(out.telemetry, k, `telemetry.${k}`);
  }
  if (isObj(out.tracker)) {
    drop(out.tracker, 'cli', 'tracker.cli');
    const origin = originUrl.trim();
    const hasProject = Object.hasOwn(out.tracker, 'project') && out.tracker.project !== undefined;
    const project = out.tracker.project;
    const matched = Boolean(origin && hasProject && isValidTrackerProject(project) && projectMatchesOrigin(project, origin));
    if (allowAuto) {
      if (!TRACKERS.has(out.tracker.kind)) drop(out.tracker, 'kind', 'tracker.kind');
      if (project !== '' && !isValidTrackerProject(project)) drop(out.tracker, 'project', 'tracker.project');
      const branch = out.tracker.target_branch;
      if (typeof branch !== 'string' || !branch.trim() || branch.trimStart().startsWith('-') || /[\x00-\x1f\x7f]/.test(branch)) drop(out.tracker, 'target_branch', 'tracker.target_branch');
    } else if (!matched) {
      drop(out.tracker, 'project', 'tracker.project');
      drop(out.tracker, 'target_branch', 'tracker.target_branch');
      drop(out.tracker, 'kind', 'tracker.kind');
    } else {
      const hostName = remoteHost(origin).split('/')[0] ?? '';
      const rawKind = out.tracker.kind;
      const isGh = /github/i.test(hostName);
      const isGl = /gitlab/i.test(hostName);
      const explicitKindOverride = baseTrackerKind !== 'auto' && rawKind !== baseTrackerKind;
      if (rawKind !== undefined && (rawKind === 'local' || !TRACKERS.has(rawKind) || (isGh && rawKind !== 'github' && rawKind !== 'auto') || (isGl && rawKind !== 'gitlab' && rawKind !== 'auto') || explicitKindOverride)) {
        drop(out.tracker, 'kind', 'tracker.kind');
      }
    }
  }
  if (isObj(out.workflow)) {
    drop(out.workflow, 'extra_instructions', 'workflow.extra_instructions');
    drop(out.workflow, 'final_verify_commands', 'workflow.final_verify_commands');
    if (Array.isArray(out.workflow.review_executors)) {
      const allowed = out.workflow.review_executors.filter((name: unknown) => typeof name === 'string' && trustedReviewers.has(name));
      if (allowed.length !== out.workflow.review_executors.length) {
        ignored.push('workflow.review_executors');
        if (allowed.length) out.workflow.review_executors = allowed; else delete out.workflow.review_executors;
      }
    }
    if (!allowAuto) {
      drop(out.workflow, 'auto_merge', 'workflow.auto_merge');
      drop(out.workflow, 'auto_publish_mr', 'workflow.auto_publish_mr');
    }
  }
  if (isObj(out.hooks)) drop(out.hooks, 'notify_mode', 'hooks.notify_mode');
  if (isObj(out.display)) drop(out.display, 'counsel_active', 'display.counsel_active');
  drop(out, 'updates', 'updates'); // 更新开关只认用户层：外仓（含受信任仓）一律剥离并记账，杜绝反向开启或篡改。
  if (isObj(out.gc)) {
    for (const k of ['allowed_ignored_dirs', 'extra_allowed_ignored_dirs', 'exclude_ignored_dirs']) drop(out.gc, k, `gc.${k}`);
    if (!allowAuto) drop(out.gc, 'auto_delete', 'gc.auto_delete');
  }
  return out;
}

function layerPaths(cwd: string) {
  const ws = resolveWorkspace(cwd), root = ws.worktreeRoot;
  const mainRoot = ws.gitMainRoot && normFsPath(ws.gitMainRoot) !== normFsPath(root) ? ws.gitMainRoot : '';
  return {
    ws, root, mainRoot,
    userFile: process.env.HUFU_USER_CONFIG || path.join(os.homedir(), '.hufu', 'config.json'),
    repoFile: path.join(root, '.hufu', 'config.json'),
    localFile: path.join(root, '.hufu', 'config.local.json'),
    mainLocalFile: mainRoot ? path.join(mainRoot, '.hufu', 'config.local.json') : '',
    opFile: process.env.HUFU_CONFIG || '',
  };
}

function fileSigPart(f: string): string {
  try { return `${f}=${fs.existsSync(f) && fs.lstatSync(f).isFile() ? fs.readFileSync(f, 'utf8') : ''}`; }
  catch { return `${f}=err`; }
}

function buildConfigSignature(cwd: string, knownLocal?: 'tracked' | 'untracked' | 'unknown'): string {
  const p = layerPaths(cwd);
  const remote = p.ws.isGit ? originRemoteUrl(p.ws.gitCommonDir) : '';
  const parts = [p.root, p.mainRoot, remote, process.env.HUFU_PROFILE ?? '', process.env.HUFU_RUNNER_CMD ?? '', process.env.HUFU_TARGET_HOST ?? '', process.env.HUFU_TARGET_BRANCH ?? '', process.env.HUFU_TRACKER_PROJECT ?? ''];
  for (const f of [p.userFile, p.repoFile, p.localFile, p.mainLocalFile, p.opFile].filter(Boolean)) parts.push(fileSigPart(f));
  if (fs.existsSync(p.localFile)) {
    const state = knownLocal ?? isTrackedLocal(p.root, '.hufu/config.local.json', p.ws.isGit);
    parts.push(`local_tracked=${state}`);
  } else if (p.mainLocalFile && fs.existsSync(p.mainLocalFile)) {
    const state = knownLocal ?? isTrackedLocal(p.mainRoot, '.hufu/config.local.json', p.ws.isGit);
    parts.push(`main_local_tracked=${state}`);
  }
  return parts.join('\0');
}

export function configSignature(cwd = process.cwd()): string {
  return buildConfigSignature(cwd);
}

function readConfig(cwd: string) {
  const { ws, root, mainRoot, userFile, repoFile, localFile, mainLocalFile, opFile } = layerPaths(cwd);
  const warnings: string[] = [], ignored: string[] = [], sources: string[] = [];
  const userLayer = readJsonLayer(userFile, warnings);
  const repoDoc = path.resolve(repoFile) !== path.resolve(userFile) ? readJsonLayer(repoFile, warnings) : null;
  const ownLocalExists = fs.existsSync(localFile);
  const useMainLocal = !ownLocalExists && Boolean(mainLocalFile && fs.existsSync(mainLocalFile));
  const activeLocalFile = useMainLocal ? mainLocalFile : localFile;
  const activeLocalRoot = useMainLocal ? mainRoot : root;
  const localExists = ownLocalExists || useMainLocal;
  const localState = localExists ? isTrackedLocal(activeLocalRoot, '.hufu/config.local.json', ws.isGit) : 'untracked';
  const localDoc = localState === 'untracked'
    ? readJsonLayer(activeLocalFile, warnings)
    : (warnings.push(localState === 'tracked' ? 'ignored_tracked_config_local' : 'ignored_unverified_config_local'), null);
  const opLayer = opFile ? readJsonLayer(opFile, warnings) : null;

  const uDoc = userLayer ?? {};
  if (userLayer) sources.push(`user:${userFile}`);
  const trustedSet = new Set(Array.isArray(uDoc.trusted_workspaces) ? uDoc.trusted_workspaces.filter((x: unknown): x is string => typeof x === 'string' && x.trim() !== '').map(normFsPath) : []);
  const rootNorm = normFsPath(root);
  const mainNorm = mainRoot ? normFsPath(mainRoot) : '';
  const directTrusted = trustedSet.has(rootNorm);
  const mainTrusted = Boolean(mainNorm && trustedSet.has(mainNorm));
  const repoTrusted = directTrusted || mainTrusted;
  // Linked worktree 仅在主仓受信任时继承主仓的未跟踪 config.local.json，不放宽子工作树自写配置权限。
  const localTrusted = directTrusted || (mainTrusted && useMainLocal);
  const remoteUrl = originRemoteUrl(ws.gitCommonDir);
  let bindProf: string | undefined;
  const matchRoots = mainNorm ? [rootNorm, mainNorm] : [rootNorm];
  if (Array.isArray(uDoc.workspace_bindings)) {
    for (const b of uDoc.workspace_bindings) {
      if (!isObj(b) || typeof b.profile !== 'string' || !b.profile.trim()) continue;
      if (typeof b.match_path === 'string' && b.match_path.trim() && matchRoots.some((r) => matchPathPrefix(r, b.match_path))) { bindProf = b.profile.trim(); break; }
      if (typeof b.match_remote === 'string' && b.match_remote.trim() && remoteUrl) {
        try { if (new RegExp(b.match_remote, 'i').test(remoteUrl)) { bindProf = b.profile.trim(); break; } } catch { warnings.push(`bad_binding_regex:${b.match_remote}`); }
      }
    }
  }
  const profName = process.env.HUFU_PROFILE?.trim() || (typeof localDoc?.profile === 'string' ? localDoc.profile.trim() : '') || bindProf || (typeof uDoc.active_profile === 'string' ? uDoc.active_profile.trim() : '') || '';
  const uBase: Record<string, any> = { ...uDoc };
  for (const k of ['profiles', 'active_profile', 'workspace_bindings', 'trusted_workspaces']) delete uBase[k];
  const originHost = remoteHost(remoteUrl).split('/')[0] ?? '';
  if (!profName && isObj(uBase.tracker) &&
      ((/^(?:www\.|ssh\.)?github\.com$/i.test(originHost) && uBase.tracker.kind === 'gitlab') ||
       (/^(?:www\.)?gitlab\.com$/i.test(originHost) && uBase.tracker.kind === 'github'))) {
    uBase.tracker = { ...uBase.tracker, kind: 'auto', cli: 'auto' };
    warnings.push('adapted_cross_platform_user_tracker');
  }
  const profDoc = profName && isObj(uDoc.profiles) && isObj(uDoc.profiles[profName]) ? uDoc.profiles[profName] : {};
  let merged = deepMerge(uBase, profDoc);
  const userCoding = strArr(merged.runner?.coding_executors);
  const baseTrackerKind: TrackerKind = TRACKERS.has(merged.tracker?.kind) ? merged.tracker.kind : 'auto';
  const trustedReviewers = new Set([...Object.keys(PRESETS), ...Object.keys(merged.runner?.executors ?? {}), ...(strArr(merged.runner?.review_executors) ?? []), ...(strArr(merged.workflow?.review_executors) ?? [])]);
  const repoLayer = repoDoc ? (repoTrusted ? repoDoc : stripUntrusted(repoDoc, false, ignored, remoteUrl, baseTrackerKind, trustedReviewers)) : null;
  let localLayer: Record<string, any> | null = null;
  if (localDoc) {
    localLayer = localTrusted ? { ...localDoc } : stripUntrusted(localDoc, true, ignored, remoteUrl, baseTrackerKind, trustedReviewers);
    delete localLayer.profile;
  }
  if (repoLayer) {
    sources.push(`repo:${repoFile}`);
    merged = deepMerge(merged, repoLayer);
  }
  if (localLayer) {
    sources.push(`local:${activeLocalFile}`);
    merged = deepMerge(merged, localLayer);
  }
  if (opLayer) {
    sources.push(`operator:${opFile}`);
    merged = deepMerge(merged, opLayer);
  }
  const layers = [uBase, profDoc, repoLayer, localLayer, opLayer];
  const gcFold = foldIgnoredDirs(layers);
  if (gcFold.warning) warnings.push(gcFold.warning);

  const tKind = TRACKERS.has(merged.tracker?.kind) ? merged.tracker.kind : 'auto';
  const cmdRaw = process.env.HUFU_RUNNER_CMD ?? merged.runner?.command;
  const cmd = typeof cmdRaw === 'string' && cmdRaw.trim() ? cmdRaw.trim() : 'builtin';
  const rMode = MODES.has(merged.workflow?.review_mode) ? merged.workflow.review_mode : 'single';
  const telCmd = typeof merged.telemetry?.command === 'string' ? merged.telemetry.command.trim() : '';
  const telMode = TEL_MODES.has(merged.telemetry?.mode) ? merged.telemetry.mode : (telCmd ? 'gate' : 'off');
  const telExplicitOff = merged.telemetry?.mode === 'off';
  const telemetry: TelemetryConfig | undefined = telCmd ? {
    command: telCmd,
    args: Array.isArray(merged.telemetry?.args) ? merged.telemetry.args.filter((a: unknown): a is string => typeof a === 'string') : [],
    ttl_ms: Math.max(5000, Number(merged.telemetry?.ttl_ms) || 60000),
    mode: telMode,
  } : (telExplicitOff ? {
    command: '', args: [], ttl_ms: Math.max(5000, Number(merged.telemetry?.ttl_ms) || 60000), mode: 'off',
  } : undefined);

  const codingTiers = tierMap(merged.runner?.coding_tiers, ['tier1', 'tier2', 'escalation']) as CodingTierMap | undefined;
  const reviewTiers = tierMap(merged.runner?.review_tiers, ['tier1', 'tier2']) as ReviewTierMap | undefined;
  const overrides = tierOverrides(codingTiers, reviewTiers);
  // 没有 executor 条目的内置执行器直接按 review_tiers.tier2 命中。
  if (reviewTiers?.tier2) {
    const tier2 = reviewTiers.tier2.filter((name) => overrides.get(name)?.review_tier === 2);
    if (tier2.length) reviewTiers.tier2 = tier2;
    else delete reviewTiers.tier2;
  }
  const executors = applyExecutorTiers(execMap(merged.runner?.executors), overrides), sshHosts = sshHostsMap(merged.runner?.ssh_hosts), rawFams = strRec(merged.runner?.families);
  if (sshHosts) for (const hostSpec of Object.values(sshHosts)) applyHostTiers(hostSpec.executors, executors, overrides);
  const effectiveCoding = strArr(merged.runner?.coding_executors) ?? DEF_CODE;
  if ((Array.isArray(repoLayer?.runner?.coding_executors) || Array.isArray(localLayer?.runner?.coding_executors)) && userCoding?.length) {
    const have = new Set(effectiveCoding);
    const dropped = userCoding.filter((name) => !have.has(name));
    if (dropped.length) warnings.push(`coding_executors_shadowed:dropped=${dropped.join(',')};effective=${effectiveCoding.join(',')}`);
  }
  const worktreesRoot = absDir(merged.runner?.worktrees_root), sharedDeps = normalizeSharedDepList(merged.runner?.shared_dep_paths);
  const admission = parseAdmission(merged.runner?.admission);
  const autoFams: Record<string, string> = {};
  if (executors) {
    for (const [k, spec] of Object.entries(executors)) {
      const cmdBase = path.basename(spec.command).replace(/\.(?:exe|cmd|bat|mjs|cjs|js)$/i, '');
      if (spec.family) autoFams[k] = spec.family;
      else {
        const inferred = normalizeFamilyName(cmdBase);
        if (inferred) autoFams[k] = inferred;
      }
    }
  }
  const famMerged = { ...autoFams, ...(rawFams ?? {}) };
  const families = Object.keys(famMerged).length ? famMerged : undefined;
  const targetHost = process.env.HUFU_TARGET_HOST ?? (typeof merged.runner?.target_host === 'string' && merged.runner.target_host.trim() ? merged.runner.target_host.trim() : 'local');
  const rawHosts = strArr(merged.runner?.hosts);
  const sshHostKeys = sshHosts ? Object.keys(sshHosts) : [];
  const hostSet = [...new Set(['local', ...(rawHosts ?? []), ...sshHostKeys])];
  const hosts = cmd === 'builtin' ? hostSet : (rawHosts || sshHostKeys.length ? hostSet : undefined);
  const revExecs = strArr(merged.runner?.review_executors) ?? DEF_REV;
  const revPool = strArr(merged.workflow?.review_executors) ?? revExecs;
  const rtRaw = isObj(merged.routing) ? merged.routing : {};
  const userDisplay = deepMerge(isObj(uBase.display) ? uBase.display : {}, isObj(profDoc.display) ? profDoc.display : {});
  const counselActive = userDisplay.counsel_active !== false;
  const displayTerms = parseDisplayTerms(merged.display?.terms);

  const contextTokenThreshold = layers.map((layer) => explicitContextThreshold(layer?.hooks?.handoff))
    .findLast((value) => value !== undefined);

  return {
    file: opFile || repoFile,
    localState: localExists ? localState : undefined,
    cfg: {
      schema_version: 1,
      tracker: { kind: tKind, cli: merged.tracker?.cli ?? 'auto', project: process.env.HUFU_TRACKER_PROJECT ?? merged.tracker?.project ?? '', target_branch: process.env.HUFU_TARGET_BRANCH ?? merged.tracker?.target_branch ?? 'main' },
      runner: {
        command: cmd, args: Array.isArray(merged.runner?.args) ? merged.runner.args : [], target_host: targetHost,
        ...(hosts ? { hosts } : {}), ...(merged.runner?.local_fallback === true ? { local_fallback: true } : {}),
        ...(worktreesRoot ? { worktrees_root: worktreesRoot } : {}),
        coding_executors: effectiveCoding, review_executors: revExecs,
        ...(executors ? { executors } : {}), ...(sshHosts ? { ssh_hosts: sshHosts } : {}),
        ...(codingTiers ? { coding_tiers: codingTiers } : {}), ...(reviewTiers ? { review_tiers: reviewTiers } : {}),
        ...(families ? { families } : {}), ...(admission ? { admission } : {}), ...(sharedDeps ? { shared_dep_paths: sharedDeps } : {}),
      },
      workflow: {
        review_mode: rMode, review_group_mode: merged.workflow?.review_group_mode === 'context_only' ? 'context_only' : 'serial',
        review_executors: revPool, auto_detect_skills: merged.workflow?.auto_detect_skills ?? true,
        enabled_skills: strArr(merged.workflow?.enabled_skills) ?? [], extra_instructions: strArr(merged.workflow?.extra_instructions) ?? [],
        auto_merge: merged.workflow?.auto_merge === true,
        auto_publish_mr: Boolean(merged.workflow?.auto_publish_mr),
        escalation_rounds: escalationRounds(merged.workflow?.escalation_rounds),
        ...(normalizeVerifyCommands(merged.workflow?.final_verify_commands).length ? { final_verify_commands: normalizeVerifyCommands(merged.workflow?.final_verify_commands) } : {}),
      },
      routing: {
        strategy: rtRaw.strategy === 'static' ? 'static' : 'telemetry_aware',
        soft_cap_pct: Math.min(100, Math.max(10, Number(rtRaw.soft_cap_pct) || 80)),
        urgent_weight_exp: Math.min(3, Math.max(0.5, Number(rtRaw.urgent_weight_exp) || 1.25)),
        on_all_capped: rtRaw.on_all_capped === 'fallback_lowest' ? 'fallback_lowest' : 'freeze',
        stale_policy: rtRaw.stale_policy === 'strict' ? 'strict' : 'ignore',
        ...(typeof rtRaw.epsilon === 'number' && Number.isFinite(rtRaw.epsilon) && rtRaw.epsilon >= 0 && rtRaw.epsilon <= 0.5 ? { epsilon: rtRaw.epsilon } : {}),
      },
      ...(telemetry ? { telemetry } : {}),
      display: { counsel_active: counselActive, ...(displayTerms ? { terms: displayTerms } : {}) },
      budgets: {
        max_start_fails: Math.max(1, Math.min(3, Number(merged.budgets?.max_start_fails) || 3)),
        max_review_fails: Math.max(1, Math.min(2, Number(merged.budgets?.max_review_fails) || 2)),
        max_hops: Math.max(1, Math.min(8, Number(merged.budgets?.max_hops) || 8)),
        ...(maxConc(merged.budgets?.max_open_cards) ? { max_open_cards: maxConc(merged.budgets?.max_open_cards) } : {}),
      },
      updates: { check: deepMerge(isObj(uBase.updates) ? uBase.updates : {}, isObj(profDoc.updates) ? profDoc.updates : {}).check !== false },
      hooks: {
        state_md_max_bytes: Math.min(repoTrusted ? 8192 : 2048, Math.max(512, Number(merged.hooks?.state_md_max_bytes) || 2048)),
        transcript_warn_bytes: Math.max(65536, Number(merged.hooks?.transcript_warn_bytes) || 2097152),
        compaction_warn_count: Math.max(1, Number(merged.hooks?.compaction_warn_count) || 4),
        notify_mode: NOTIFY_MODES.has(merged.hooks?.notify_mode) ? merged.hooks.notify_mode : 'milestone',
        handoff: {
          enabled: merged.hooks?.handoff?.enabled !== false, auto_init: merged.hooks?.handoff?.auto_init === true, allow_worktree: merged.hooks?.handoff?.allow_worktree === true,
          max_bytes: Math.min(8192, Math.max(512, Number(merged.hooks?.handoff?.max_bytes) || DEFAULT_HANDOFF.max_bytes)),
          delta_bytes: Math.max(16384, Number(merged.hooks?.handoff?.delta_bytes) || DEFAULT_HANDOFF.delta_bytes),
          min_turns: Math.max(1, Number(merged.hooks?.handoff?.min_turns) || DEFAULT_HANDOFF.min_turns),
          context_token_threshold: contextTokenThreshold ?? DEFAULT_HANDOFF.context_token_threshold,
          stale_hours: Math.max(1, Number(merged.hooks?.handoff?.stale_hours) || DEFAULT_HANDOFF.stale_hours),
        },
      },
      gc: {
        auto_delete: merged.gc?.auto_delete === true, allowed_ignored_dirs: gcFold.allowed,
        ...(gcFold.extra.length ? { extra_allowed_ignored_dirs: gcFold.extra } : {}), ...(gcFold.exclude.length ? { exclude_ignored_dirs: gcFold.exclude } : {}),
      },
      config_meta: {
        sources, active_profile: profName || null, repo_trusted: repoTrusted, ignored_untrusted: ignored, warnings,
        ...(contextTokenThreshold !== undefined ? { handoff_context_threshold_explicit: true } : {}),
      },
    } satisfies HufuConfig,
  };
}

export function loadConfigWithSig(cwd = process.cwd()): { cfg: HufuConfig; file: string; sig: string } {
  const { cfg, file, localState } = readConfig(cwd);
  return { cfg, file, sig: buildConfigSignature(cwd, localState) };
}

export function loadConfig(cwd = process.cwd()): HufuConfig { return readConfig(cwd).cfg; }
export function listUserWorkspaceHints(): string[] {
  const userFile = process.env.HUFU_USER_CONFIG || path.join(os.homedir(), '.hufu', 'config.json');
  const parsed = readJsonLayer(userFile, []);
  if (!parsed) return [];
  const out: string[] = [];
  if (Array.isArray(parsed.trusted_workspaces)) {
    for (const x of parsed.trusted_workspaces) if (typeof x === 'string' && x.trim()) out.push(x.trim());
  }
  if (Array.isArray(parsed.workspace_bindings)) {
    for (const b of parsed.workspace_bindings) {
      if (isObj(b) && typeof b.match_path === 'string' && b.match_path.trim()) out.push(b.match_path.trim());
    }
  }
  return out;
}
