import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { normFsPath, remoteHost, resolveWorkspace } from './workspace.ts';

export type Sha40 = string;
export const SHA40_RE = /^[0-9a-f]{40}$/;
export const isSha40 = (v: unknown): v is Sha40 => typeof v === 'string' && SHA40_RE.test(v);
export const assertSha40 = (v: string, label = 'sha'): Sha40 => {
  if (!isSha40(v)) throw new Error(`Invalid ${label}: expected 40-char lowercase hex`);
  return v;
};
export interface DispatchRequest {
  schema_version: 1; ticket_id: string; dispatch_id: string; revision: number;
  host: string; worktree: string; branch: string; prompt_path: string; receipt_path: string;
  context_path?: string; executor: string; role: 'impl' | 'review'; author_family?: string; base_sha?: Sha40; head_sha?: Sha40;
  thinking?: string; timeout_ms?: number;
}
export interface DispatchObservation {
  schema_version: 1; dispatch_id: string; remote: 'alive' | 'dead' | 'unknown';
  kind?: 'started' | 'ask' | 'done' | 'error'; exit_code?: number | null;
  error_code?: 'QUOTA_FREEZE' | 'SPAWN_FAIL' | 'UNSUPPORTED' | 'CANCEL_UNKNOWN' | 'INFRA_TIMEOUT' | 'INFRA_SLOTS_FULL' | 'INFRA_MAX_TURNS'; retry_after_sec?: number;
  ask?: { title: string; text: string; options?: string[]; about: string };
  review?: { family: string; head_sha: Sha40; verdict: 'pass' | 'fail' | 'ask'; summary_path: string; verdict_invalid?: boolean }; summary?: string;
  model_version?: string; thinking?: string; head_sha?: Sha40;
  activity?: string;
  worker_duration_ms?: number;
  duration_ms?: number;
  usage?: { input_tokens?: number | null; output_tokens?: number | null; cache_read_tokens?: number | null };
}
export type TrackerKind = 'auto' | 'gitlab' | 'github' | 'local';
export type ReviewMode = 'standard' | 'matt' | 'single' | 'dual' | 'none';
export interface WorkflowConfig {
  review_mode: ReviewMode; review_executors: string[];
  auto_detect_skills: boolean; enabled_skills: string[]; extra_instructions: string[];
  auto_merge?: boolean;
}
export interface WaveSlotSpec { label?: string; summary?: string; rules?: string[]; }
export interface CampaignPlan { campaign_id?: string; goal: string; doc?: string; milestone?: string; policy?: string; tips?: string; wave_slots?: Record<string, string | WaveSlotSpec>; updated_at?: string; }
export interface HandoffConfig {
  enabled: boolean; auto_init: boolean; allow_worktree?: boolean; max_bytes: number; delta_bytes: number;
  min_turns: number; context_token_threshold: number; stale_hours: number;
}
export interface HandoffSlotSummary {
  owner: string; file: string; age_sec: number; bytes: number; sections_ok: number; freshness: string;
}
export type HandoffDiagnostic = 'ok' | 'missing' | 'bad_header' | 'other_window' | 'over_budget' | 'stale' | 'due' | 'worktree_skipped' | 'unsafe';
export interface HandoffCompass {
  exists: boolean; enabled: boolean; bytes: number; max_bytes: number; over_budget: boolean;
  updated_at: string | null; age_sec: number | null; turns_since: number | null; min_turns: number;
  bytes_since: number; delta_bytes: number; sections_ok: number; owner: string | null;
  owner_matches: boolean; active_conv: string | null; pending_refresh: boolean; redacted: boolean;
  freshness: 'fresh' | 'warming' | 'due' | 'stale' | 'over_budget' | 'other_window' | 'missing';
  diagnostic?: HandoffDiagnostic; diagnostic_text?: string; file_path?: string; slots?: HandoffSlotSummary[];
}
export interface PriorDebtItem { id: string; title: string; wave: number; state: string; substate?: string; }
export interface SessionGuardSnapshot {
  active_conv?: string | null;
  compactions: number; reanchors: number; transcript_bytes: number; warn_bytes: number;
  tx_bytes_since_compaction?: number;
  state_md_bytes: number; prior_debt: number; prior_debt_ids: string[]; prior_debt_items?: PriorDebtItem[]; last_reanchor_at: string | null;
  context_tokens?: number | null; compaction_warn_count?: number; handoff?: HandoffCompass | null;
  observed_compact_tokens?: number | null;
  compact_threshold_source?: 'observed' | 'config' | 'default';
  context_level?: 'ok' | 'warn' | 'critical';
}
export interface ExecutorLiveStatus {
  busy: boolean; ticket_id: string; role: string; host: string; elapsed_s: number; activity: string | null;
}
export interface ReleaseCheckItem { label: string; status: 'done' | 'now' | 'pending' | 'bad'; }
export interface ReleaseState {
  prod_version?: string; target_version?: string; stage?: 0 | 1 | 2 | 3; status_text?: string;
  current_version?: string; next_version?: string;
  readiness?: 'idle' | 'preparing' | 'ready' | 'releasing' | 'released' | 'blocked';
  summary?: string; checklist?: ReleaseCheckItem[];
  changelog_ready?: boolean; build_pass?: boolean; prod_live?: boolean; smoke_pass?: boolean; deployed_at?: string; updated_at?: string;
}
export interface SessionPolicy { coding_pin?: string | null; review_pin?: string | null; coding_boost?: string; review_boost?: string; note?: string; session_id?: string; updated_at?: string; }
export interface TelemetryPool {
  pool: string; decision: string; used_pct: number | null; cap_pct: number | null; hours_to_reset: number | null;
  soft_warn?: boolean; burn_pressure?: number | null; reason?: string;
}
export interface TelemetrySnapshot { source: string; stale: boolean; checked_at: string; pools: Record<string, TelemetryPool>; }
export interface ModelScoreItem {
  id: string; role: string; score: number; delta: number; rel: number; low_rev: number; quality: number; eff: number;
  runs: number; rework: number; avg_dur_s: number;
  host?: string;
  executor?: string; legacy?: boolean; intercepts?: number; passes?: number;
  model_version?: string | null; thinking?: string | null; first_pass_rate?: number; final_pass_rate?: number;
  infra_fails?: number; infra_rate?: number; infra_breakdown?: { timeout: number; slots: number; turns: number; quota: number; spawn?: number };
}
export interface ModelScoreDay { key: string; label: string; live: boolean; avg: number; runs: number; first_pass: number; models: ModelScoreItem[]; }
/** 看板快照可携带的战报计数与按主机拆分的评分。计分仍由 scorecardHistory 按日产出。 */
export interface ModelScoreSnapshot {
  bulletin_total?: number;
  bulletin_today?: number;
  scorecard?: ModelScoreDay[];
  scorecard_by_host?: Record<string, ModelScoreDay[]>;
}
export interface TelemetryConfig { command: string; args: string[]; ttl_ms: number; mode?: 'off' | 'display' | 'gate'; }
export interface CapabilityItem { id: string; label: string; detected: boolean; enabled: boolean; source: string; }
export interface BulletinEntry {
  seq: number; ts: string; ticket_id: string; host: string; executor: string; level: 'info' | 'warn' | 'ok' | 'err'; text: string; title?: string; label?: string;
  stage?: 'code' | 'review' | 'rework' | 'approved' | 'ci_ok' | 'merged' | 'fuse' | 'info'; model_version?: string | null; thinking?: string | null; detail?: string; dispatch_id?: string | null;
  role?: string | null; duration_ms?: number | null; input_tokens?: number | null; output_tokens?: number | null; cache_read_tokens?: number | null; wave?: number | null; mr_iid?: number | null;
}
export interface MergeGateCheck { id: string; label: string; ok: boolean; detail?: string; }
export interface MergeGateView { substate: string; tone: 'ok' | 'warn' | 'err'; blocked_step?: string; checks: MergeGateCheck[]; }
export interface MrDetail {
  iid: number; title: string; state: string; description: string; web_url: string; source_branch: string; target_branch: string; head_sha: string | null;
  ci_state: string; jobs: Array<{ name: string; status: string; stage?: string }>;
  files: Array<{ path: string; added?: number; removed?: number; status?: string }>; additions?: number; deletions?: number;
}
export interface WaveSummary { wave: number; total: number; merged: number; ready: number; active: number; attention: number; failed: number; stopped?: number; }
export interface TrackSummary {
  key: string; wave: number; title: string; state: TicketState; active_id: string;
  attempts: number; open_cards: number; mr_iid: number | null; mr_url: string | null;
  branch: string; target_branch?: string; executor: string | null; model_version?: string | null; thinking?: string | null;
  progress_pct: number; merge_gate?: MergeGateView | null;
  history: Array<{ id: string; state: TicketState; title: string }>;
}
export interface TrackerSnapshot {
  schema_version: 1; kind?: 'gitlab' | 'github' | 'local'; project: string; iid: number; url: string; state: 'opened' | 'merged' | 'closed' | 'unknown';
  source_sha: Sha40 | null; result_sha: Sha40 | null; target_tip: Sha40 | null; target_branch?: string | null; source_branch?: string | null;
  ci_state: 'pending' | 'running' | 'success' | 'failed' | 'unknown'; ci_head_sha: Sha40 | null;
}
export interface WorktreeInspection { clean: boolean; head_sha: Sha40 | null; stash_count: number; extra_ignored: string[]; status_text: string; missing?: boolean; }
export interface RemoveWorktreeResult { removed: boolean; deferred?: boolean; error?: string; pending_drop?: { common: string; branch: string; head: Sha40 }; }
export interface RunnerAdapter {
  start(req: DispatchRequest): Promise<DispatchObservation>;
  status(dispatchId: string, host: string, receiptPath?: string): Promise<DispatchObservation>;
  cancel(dispatchId: string, host: string, receiptPath?: string): Promise<{ remote: 'dead' | 'unknown' }>;
  probeTracker(project: string, iid: number): Promise<TrackerSnapshot>;
  inspectWorktree(host: string, worktree: string, allowedIgnored?: string[]): Promise<WorktreeInspection>;
  removeWorktreeSafe(host: string, worktree: string, branch: string, expectedSha?: Sha40, allowedIgnored?: string[], guard?: () => boolean | string[], onPendingDrop?: (drop: { common: string; branch: string; head: Sha40 }) => void, forceDirty?: boolean, keepBranch?: boolean): Promise<RemoveWorktreeResult>;
  hasPendingDrop?(worktree: string, branch: string, expectedSha?: Sha40): boolean;
  restorePendingDrop?(worktree: string, drop: { common: string; branch: string; head: Sha40 }): void;
  detectTracker?(cwd: string): Promise<'gitlab' | 'github' | 'local'>;
  resolveRef?(host: string, worktree: string, ref: string): Promise<Sha40 | null>;
  hostProbe?(host: string): Promise<HostHealthSnapshot | null>;
  ensureWorktree?(host: string, worktree: string, branch: string, baseSha: string, syncFromSha?: string): Promise<{ ok: boolean; worktree: string; created?: boolean; branch_created?: boolean; synced?: boolean; error?: string }>;
  mergeMr?(project: string, iid: number, expectedSha: Sha40, guard?: () => boolean): Promise<{ merged: boolean; error?: string }>;
  mergeLocal?(host: string, worktree: string, branch: string, targetBranch: string, expectedSha: Sha40, guard?: () => boolean): Promise<{ merged: boolean; error?: string }>;
  isAncestor?(host: string, worktree: string, sha: Sha40, targetRef: string): Promise<boolean>;
  checkMergeBase?(host: string, worktree: string, headSha: Sha40, targetTip: Sha40, mrIid?: number): Promise<{ merge_base: Sha40 | null; is_ancestor: boolean; mr_head_contains?: boolean }>;
  findMrByBranch?(project: string, sourceBranch: string, targetBranch: string): Promise<{ iid: number; url: string; source_sha?: Sha40 | null; target_branch?: string | null } | null>;
  fetchMrDetail?(project: string, iid: number): Promise<MrDetail | null>;
}
export type TicketState = 'queued' | 'launching' | 'running' | 'reviewing' | 'ready_to_merge' | 'merging' | 'merged' | 'waiting_human' | 'stopped' | 'cancel_uncertain' | 'failed';
/** 建票入参。规格字段均可省略，旧调用方不用带。 */
export interface TicketInput {
  id?: string; title?: string; prompt?: string; worktree?: string; branch?: string; target_branch?: string;
  base_sha?: string; host?: string; author_family?: string | null; wave?: number;
  depends_on?: string[]; skills?: string[]; tags?: string[]; tips?: string | null;
  allowed_files?: string[]; verify_commands?: string[][]; review_group?: string | null;
}
export interface TicketRecord {
  id: string; title: string; state: TicketState; revision: number; host: string; worktree: string;
  branch: string; target_branch: string; base_sha: Sha40; head_sha: Sha40 | null; reviewed_sha: Sha40 | null;
  author_family: string | null; mr_iid: number | null; mr_url: string | null;
  start_fails: number; review_fails: number; hops: number; pending_input_json: string; updated_at: string;
  wave?: number; depends_on_json?: string; skills_json?: string; tags_json?: string; tips?: string | null;
  /** 仓库相对路径或目录前缀。空则不限制改动范围。 */
  allowed_files?: string[];
  /** 显式 argv 数组。禁止 shell 字符串。空则审查前不跑校验命令。 */
  verify_commands?: string[][];
  /** 同一领域的分组标签，供接管卡与审查提示引用。 */
  review_group?: string | null;
}
export type ReviewSeverity = 'P0' | 'BLOCK' | 'P1' | 'P2' | 'SUGGEST' | 'none';
export interface ReviewSeverityInfo { max_severity: ReviewSeverity; has_blocker: boolean; }
export interface TicketSpec { allowed_files: string[]; verify_commands: string[][]; review_group: string | null; }
export interface DispatchRecord {
  dispatch_id: string; ticket_id: string; revision: number; role: 'impl' | 'review'; executor: string;
  family: string; host: string; state: string; remote_handle: string | null; exit_code: number | null;
  error_code: string | null; retry_after_at: string | null; receipt_path: string; created_at: string; finished_at: string | null;
  model_version?: string | null; thinking?: string | null; head_sha?: Sha40 | null;
  input_tokens?: number | null; output_tokens?: number | null; cache_read_tokens?: number | null; duration_ms?: number | null; live_activity?: string | null;
  run_id?: string | null; parent_dispatch_id?: string | null; target_dispatch_id?: string | null;
}
export type CardKind = 'ask' | 'error' | 'cancel_uncertain' | 'gc_blocked';
export interface CardRecord {
  id: string; ticket_id: string; expected_revision: number; kind: CardKind; title: string; body: string;
  options_json: string | null; decision: string | null; decided_at: string | null;
}
export type GcState = 'ready' | 'blocked' | 'deferred' | 'done';
export interface GcRecord { ticket_id: string; host: string; worktree: string; branch: string; state: GcState; reason: string | null; attempts: number; updated_at: string; }
export interface AuditRecord { seq: number; ticket_id: string; dispatch_id: string | null; event_type: string; summary: string; payload_json: string; created_at: string; }
export interface ExecutorSpec {
  command: string;
  args?: string[];
  review_args?: string[];
  family?: string;
  prompt_mode?: 'stdin' | 'file';
  model?: string;
  thinking?: string;
  roles?: Array<'impl' | 'review'>;
  hosts?: string[];
  host?: string;
  tags?: string[];
  telemetry_pool?: string;
  timeout_ms?: number;
  hard_timeout_ms?: number;
  silence_ms?: number;
  tail_grace_ms?: number;
  review_diff_mode?: 'inline' | 'worktree';
  review_diff_max_bytes?: number;
  env_passthrough?: string[];
  env?: Record<string, string>;
}
export interface AdmissionConfig {
  enabled?: boolean;
  mem_reserve_gib?: number;
  est_mem_per_ticket_gib?: number;
  est_mem_per_review_gib?: number;
  burst_step?: number;
  pace_interval_ms?: number;
  max_concurrency?: number | null;
}
export interface HostHealthSnapshot {
  host: string;
  sampled_at: string;
  mem_total_gib: number;
  mem_avail_gib: number;
  mem_used_pct: number;
  cpu_cores: number;
  load1: number | null;
  load_ratio: number | null;
  disk_avail_gib: number;
  disk_used_pct: number;
  in_flight: number;
  recent_429_count_60s: number;
  zone: 'green' | 'yellow' | 'red';
  reason?: string;
}
export interface AdmissionDecision {
  zone: 'green' | 'yellow' | 'red';
  allowCount: number;
  headroom: number;
  paceMs: number;
  reason: string;
}
export interface SshHostSpec {
  ssh_host?: string;
  ssh_args?: string[];
  repo_dir?: string;
  runs_dir?: string;
  executors?: Record<string, ExecutorSpec>;
  thinking?: string;
  timeout_ms?: number;
  env_passthrough?: string[];
  env?: Record<string, string>;
  worktrees_root?: string;
  admission?: AdmissionConfig;
}
export interface RoutingConfig {
  strategy: 'static' | 'telemetry_aware';
  soft_cap_pct: number;
  urgent_weight_exp: number;
  on_all_capped: 'freeze' | 'fallback_lowest';
  stale_policy: 'ignore' | 'strict';
}
export interface ConfigMeta {
  sources: string[];
  active_profile?: string | null;
  ignored_untrusted: string[];
  warnings: string[];
}
export interface GcConfig {
  auto_delete: boolean;
  allowed_ignored_dirs: string[];
  extra_allowed_ignored_dirs?: string[];
  exclude_ignored_dirs?: string[];
}
export interface WorkspaceSummary {
  id: string;
  name: string;
  target_branch?: string;
  active: number;
  attention: number;
  ready: number;
  current: boolean;
}
export interface HufuConfig {
  schema_version: 1; tracker: { kind: TrackerKind; cli: string; project: string; target_branch: string };
  runner: { command: string; args: string[]; target_host: string; hosts?: string[]; local_fallback?: boolean; worktrees_root?: string; coding_executors: string[]; review_executors: string[]; executors?: Record<string, ExecutorSpec>; ssh_hosts?: Record<string, SshHostSpec>; families?: Record<string, string>; admission?: AdmissionConfig };
  workflow?: WorkflowConfig;
  routing?: RoutingConfig;
  telemetry?: TelemetryConfig;
  budgets: { max_start_fails: number; max_review_fails: number; max_hops: number };
  hooks: { state_md_max_bytes: number; transcript_warn_bytes: number; compaction_warn_count?: number; handoff?: HandoffConfig };
  gc: GcConfig;
  config_meta?: ConfigMeta;
}

export const DEFAULT_ALLOWED_IGNORED_DIRS = ['.venv', 'node_modules', '.direnv', '__pycache__', 'dist', '.pytest_cache', '.mypy_cache', '.ruff_cache', '.vitest', 'coverage', 'htmlcov'] as const;
export const DEF_DIRS: readonly string[] = DEFAULT_ALLOWED_IGNORED_DIRS;

const PROJECT_RE = /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)+$/;

/** 把执行器/家族别名收成规范家族；无法识别时返回空串，由调用方决定是否保留原文。 */
export function normalizeFamilyName(raw?: string | null): string {
  if (!raw) return '';
  const e = raw.trim().toLowerCase();
  if (!e) return '';
  if (e.startsWith('claude') || e.startsWith('anthropic')) return 'claude';
  if (e.startsWith('gemini') || e.startsWith('google')) return 'gemini';
  if (e.startsWith('deepseek')) return 'deepseek';
  if (e.startsWith('qwen')) return 'qwen';
  if (e.startsWith('opencode')) return 'opencode';
  if (e.startsWith('aider')) return 'aider';
  if (e.startsWith('cursor-grok') || e.startsWith('grok') || e.startsWith('xai')) return 'grok';
  if (e.startsWith('codex') || e.startsWith('gpt') || e.startsWith('openai')) return 'openai';
  if (e.startsWith('kimi')) return 'kimi';
  if (e.includes('minimax')) return 'minimax';
  if (e.startsWith('glm') || e.includes('-glm') || e.startsWith('zhipu')) return 'zhipu';
  if (e === 'pi' || e.startsWith('pi-') || e.startsWith('pi_')) return 'pi';
  return '';
}

/** 按主机覆写 > 全局家族表 > 全局执行器定义 > 执行器别名顺序解析有效模型家族。 */
export function resolveExecutorFamily(
  executor: string | null | undefined,
  opts: { host?: string; executors?: Record<string, ExecutorSpec>; families?: Record<string, string>; sshHosts?: Record<string, SshHostSpec> } = {},
): string {
  if (!executor) return '';
  const trimmed = executor.trim();
  if (!trimmed) return '';
  const normVal = (v: string) => normalizeFamilyName(v) || v.trim().toLowerCase();
  const hostSpec = opts.host && opts.host !== 'local' ? opts.sshHosts?.[opts.host]?.executors?.[trimmed] : undefined;
  if (hostSpec) {
    if (hostSpec.family?.trim()) return normVal(hostSpec.family);
    const cmdBase = path.basename(hostSpec.command).replace(/\.(?:exe|cmd|bat|mjs|cjs|js)$/i, '');
    return normalizeFamilyName(cmdBase);
  }
  const famHit = opts.families?.[trimmed] ?? opts.families?.[trimmed.toLowerCase()];
  if (typeof famHit === 'string' && famHit.trim()) return normVal(famHit);
  const spec = opts.executors?.[trimmed];
  if (spec?.family?.trim()) return normVal(spec.family);
  if (spec?.command) {
    const cmdBase = path.basename(spec.command).replace(/\.(?:exe|cmd|bat|mjs|cjs|js)$/i, '');
    const fromCmd = normalizeFamilyName(cmdBase);
    if (fromCmd) return fromCmd;
  }
  return normalizeFamilyName(trimmed);
}

export function isValidTrackerProject(raw: unknown): raw is string {
  if (typeof raw !== 'string' || !raw || raw !== raw.trim()) return false;
  if (/\s/.test(raw) || raw.includes('..') || raw.includes('?') || raw.includes('#') || raw.includes('://')) return false;
  if (!PROJECT_RE.test(raw)) return false;
  return raw.split('/').every((seg) => seg !== '.' && seg !== '..' && !seg.startsWith('-'));
}
const DEF_CODE = ['claude', 'codex'], DEF_REV = ['codex', 'claude', 'gemini'];
const TRACKERS = new Set<TrackerKind>(['auto', 'gitlab', 'github', 'local']);
const MODES = new Set<ReviewMode>(['standard', 'matt', 'single', 'dual', 'none']);
const TEL_MODES = new Set(['off', 'display', 'gate']);
const isObj = (v: unknown): v is Record<string, any> => Boolean(v && typeof v === 'object' && !Array.isArray(v));
const strArr = (v: unknown): string[] | undefined => Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x.trim() !== '').map((x) => x.trim()) : undefined;
const strRec = (v: unknown): Record<string, string> | undefined => {
  if (!isObj(v)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, val] of Object.entries(v)) if (typeof val === 'string' && val.trim()) out[k] = val.trim();
  return Object.keys(out).length ? out : undefined;
};
const execMap = (v: unknown): Record<string, ExecutorSpec> | undefined => {
  if (!isObj(v)) return undefined;
  const out: Record<string, ExecutorSpec> = {};
  const modes = new Set(['stdin', 'file']), rolesSet = new Set(['impl', 'review']);
  for (const [k, val] of Object.entries(v)) {
    if (!isObj(val) || typeof val.command !== 'string' || !val.command.trim()) continue;
    const roles = Array.isArray(val.roles) ? val.roles.filter((r: unknown): r is 'impl' | 'review' => rolesSet.has(String(r))) : undefined;
    const env = strRec(val.env);
    out[k] = {
      command: val.command.trim(),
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
    };
  }
  return Object.keys(out).length ? out : undefined;
};
const finiteNum = (v: unknown): number | undefined => typeof v === 'number' && Number.isFinite(v) ? v : undefined;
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
  const out: AdmissionConfig = {};
  if (typeof v.enabled === 'boolean') out.enabled = v.enabled;
  const reserve = finiteNum(v.mem_reserve_gib);
  if (reserve !== undefined && reserve >= 0) out.mem_reserve_gib = reserve;
  const perTicket = finiteNum(v.est_mem_per_ticket_gib);
  if (perTicket !== undefined && perTicket >= 0) out.est_mem_per_ticket_gib = perTicket;
  const perReview = finiteNum(v.est_mem_per_review_gib);
  if (perReview !== undefined && perReview >= 0) out.est_mem_per_review_gib = perReview;
  const burst = finiteNum(v.burst_step);
  if (burst !== undefined && burst >= 1) out.burst_step = Math.floor(burst);
  const pace = finiteNum(v.pace_interval_ms);
  if (pace !== undefined && pace >= 0) out.pace_interval_ms = Math.floor(pace);
  if (v.max_concurrency === null) out.max_concurrency = null;
  else {
    const maxConc = finiteNum(v.max_concurrency);
    if (maxConc !== undefined && maxConc >= 1) out.max_concurrency = Math.floor(maxConc);
  }
  return Object.keys(out).length ? out : undefined;
}
const sshHostsMap = (v: unknown): Record<string, SshHostSpec> | undefined => {
  if (!isObj(v)) return undefined;
  const out: Record<string, SshHostSpec> = {};
  for (const [k, val] of Object.entries(v)) {
    const key = k.trim();
    if (!key || !isObj(val)) continue;
    const ex = execMap(val.executors);
    const args = strArr(val.ssh_args), pass = strArr(val.env_passthrough);
    const env = strRec(val.env), wtRoot = absDir(val.worktrees_root), admission = parseAdmission(val.admission);
    out[key] = {
      ...(typeof val.ssh_host === 'string' && val.ssh_host.trim() ? { ssh_host: val.ssh_host.trim() } : {}),
      ...(args?.length ? { ssh_args: args } : {}),
      ...(typeof val.repo_dir === 'string' && val.repo_dir.trim() ? { repo_dir: val.repo_dir.trim() } : {}),
      ...(typeof val.runs_dir === 'string' && val.runs_dir.trim() ? { runs_dir: val.runs_dir.trim() } : {}),
      ...(ex ? { executors: ex } : {}),
      ...(typeof val.thinking === 'string' && val.thinking.trim() ? { thinking: val.thinking.trim() } : {}),
      ...(typeof val.timeout_ms === 'number' && val.timeout_ms >= 1000 ? { timeout_ms: Math.floor(val.timeout_ms) } : {}),
      ...(typeof val.hard_timeout_ms === 'number' && Number.isFinite(val.hard_timeout_ms) && val.hard_timeout_ms >= 200 ? { hard_timeout_ms: Math.min(86_400_000, Math.floor(val.hard_timeout_ms)) } : {}),
      ...(typeof val.silence_ms === 'number' && Number.isFinite(val.silence_ms) && val.silence_ms >= 200 ? { silence_ms: Math.min(86_400_000, Math.floor(val.silence_ms)) } : {}),
      ...(typeof val.tail_grace_ms === 'number' && Number.isFinite(val.tail_grace_ms) && val.tail_grace_ms >= 200 ? { tail_grace_ms: Math.min(120_000, Math.floor(val.tail_grace_ms)) } : {}),
      ...(pass?.length ? { env_passthrough: pass } : {}),
      ...(env ? { env } : {}),
      ...(wtRoot ? { worktrees_root: wtRoot } : {}),
      ...(admission ? { admission } : {}),
    };
  }
  return Object.keys(out).length ? out : undefined;
};

const PROTO_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const sanitizeJson = (v: unknown): any => {
  if (Array.isArray(v)) return v.map(sanitizeJson);
  if (!v || typeof v !== 'object') return v;
  const out: Record<string, any> = {};
  for (const k of Object.keys(v)) {
    if (PROTO_KEYS.has(k)) continue;
    out[k] = sanitizeJson((v as Record<string, unknown>)[k]);
  }
  return out;
};

function deepMerge(base: Record<string, any>, over: Record<string, any>): Record<string, any> {
  const out: Record<string, any> = {};
  for (const [k, v] of Object.entries(base)) {
    if (!PROTO_KEYS.has(k) && v !== undefined) out[k] = v;
  }
  for (const [k, v] of Object.entries(over)) {
    if (PROTO_KEYS.has(k) || !Object.hasOwn(over, k) || v === undefined) continue;
    out[k] = isObj(v) && isObj(out[k]) ? deepMerge(out[k], v) : Array.isArray(v) ? [...v] : v;
  }
  return out;
}

function readJsonLayer(file: string, warnings: string[]): { raw: Record<string, any> | null; text: string } {
  try {
    if (!fs.existsSync(file) || !fs.lstatSync(file).isFile()) return { raw: null, text: '' };
    const text = fs.readFileSync(file, 'utf8');
    const parsed = sanitizeJson(JSON.parse(text) as unknown);
    if (!isObj(parsed)) { warnings.push(`invalid_object:${path.basename(file)}`); return { raw: null, text }; }
    if (parsed.schema_version !== undefined && parsed.schema_version !== 1) warnings.push(`schema_version:${String(parsed.schema_version)}`);
    return { raw: parsed, text };
  } catch (e) {
    warnings.push(`parse_error:${path.basename(file)}:${(e as Error).message}`);
    return { raw: null, text: '' };
  }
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
  const out: string[] = [];
  const seen = new Set<string>();
  for (const x of v) {
    if (typeof x !== 'string') continue;
    const t = x.trim();
    if (!t || t === '@defaults' || t === '.' || t === '..') continue;
    if (t.includes('/') || t.includes('\\') || t.includes('..')) continue;
    if (seen.has(t)) continue;
    seen.add(t);
    out.push(t);
  }
  return out;
}

function parseAllowedList(v: unknown): { list: string[]; hasDefaults: boolean } | null {
  if (!Array.isArray(v)) return null;
  const list: string[] = [];
  const seen = new Set<string>();
  let hasDefaults = false;
  const push = (d: string) => { if (!seen.has(d)) { seen.add(d); list.push(d); } };
  for (const x of v) {
    if (typeof x !== 'string') continue;
    const t = x.trim();
    if (!t) continue;
    if (t === '@defaults') {
      hasDefaults = true;
      for (const d of DEFAULT_ALLOWED_IGNORED_DIRS) push(d);
      continue;
    }
    if (t === '.' || t === '..' || t.includes('/') || t.includes('\\') || t.includes('..')) continue;
    push(t);
  }
  return { list, hasDefaults };
}

function foldIgnoredDirs(layers: Array<Record<string, any> | null | undefined>): { allowed: string[]; extra: string[]; exclude: string[]; warning?: string } {
  let base: string[] | undefined;
  let sawExplicit = false;
  let lastHadDefaults = false;
  const extra: string[] = [];
  const exclude: string[] = [];
  const extraSeen = new Set<string>();
  const excludeSeen = new Set<string>();
  for (const layer of layers) {
    if (!layer || !isObj(layer.gc)) continue;
    const gc = layer.gc as Record<string, unknown>;
    if (Object.hasOwn(gc, 'allowed_ignored_dirs')) {
      const parsed = parseAllowedList(gc.allowed_ignored_dirs);
      if (parsed) {
        sawExplicit = true;
        lastHadDefaults = parsed.hasDefaults;
        base = parsed.list;
      }
    }
    if (Object.hasOwn(gc, 'extra_allowed_ignored_dirs')) {
      for (const d of strictDirNames(gc.extra_allowed_ignored_dirs)) if (!extraSeen.has(d)) { extraSeen.add(d); extra.push(d); }
    }
    if (Object.hasOwn(gc, 'exclude_ignored_dirs')) {
      for (const d of strictDirNames(gc.exclude_ignored_dirs)) if (!excludeSeen.has(d)) { excludeSeen.add(d); exclude.push(d); }
    }
  }
  const baseList = base ?? [...DEFAULT_ALLOWED_IGNORED_DIRS];
  let warning: string | undefined;
  if (sawExplicit && base && base.length > 0 && !lastHadDefaults) {
    const missing = DEFAULT_ALLOWED_IGNORED_DIRS.filter((d) => !base!.includes(d));
    if (missing.length) warning = `gc.allowed_ignored_dirs_shadows_defaults:missing=${missing.join(',')}`;
  }
  const excludeSet = new Set(exclude);
  const allowed: string[] = [];
  const seen = new Set<string>();
  for (const d of [...baseList, ...extra]) {
    if (excludeSet.has(d) || seen.has(d)) continue;
    seen.add(d);
    allowed.push(d);
  }
  return { allowed, extra, exclude, warning };
}

function stripUntrusted(src: Record<string, any>, allowAuto: boolean, ignored: string[], originUrl = '', baseTrackerKind: TrackerKind = 'auto'): Record<string, any> {
  const out: Record<string, any> = deepMerge({}, src);
  const drop = (obj: Record<string, any> | undefined, key: string, label: string) => {
    if (obj && Object.hasOwn(obj, key) && obj[key] !== undefined) { delete obj[key]; ignored.push(label); }
  };
  for (const sec of ['runner', 'telemetry', 'tracker', 'workflow', 'gc', 'hooks', 'budgets', 'routing']) {
    if (Object.hasOwn(out, sec) && out[sec] !== undefined && !isObj(out[sec])) {
      delete out[sec];
      ignored.push(sec);
    }
  }
  if (isObj(out.runner)) {
    for (const k of ['command', 'args', 'executors', 'ssh_hosts', 'families', 'hosts', 'local_fallback', 'target_host', 'worktrees_root', 'admission']) drop(out.runner, k, `runner.${k}`);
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
    if (!matched) {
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
    if (!allowAuto) drop(out.workflow, 'auto_merge', 'workflow.auto_merge');
  }
  if (isObj(out.gc)) {
    for (const k of ['allowed_ignored_dirs', 'extra_allowed_ignored_dirs', 'exclude_ignored_dirs']) drop(out.gc, k, `gc.${k}`);
    if (!allowAuto) drop(out.gc, 'auto_delete', 'gc.auto_delete');
  }
  return out;
}

function layerPaths(cwd: string) {
  const ws = resolveWorkspace(cwd), root = ws.worktreeRoot;
  return {
    ws, root,
    userFile: process.env.HUFU_USER_CONFIG || path.join(os.homedir(), '.hufu', 'config.json'),
    repoFile: path.join(root, '.hufu', 'config.json'),
    localFile: path.join(root, '.hufu', 'config.local.json'),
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
  const parts = [p.root, remote, process.env.HUFU_PROFILE ?? '', process.env.HUFU_RUNNER_CMD ?? '', process.env.HUFU_TARGET_HOST ?? '', process.env.HUFU_TARGET_BRANCH ?? '', process.env.HUFU_TRACKER_PROJECT ?? ''];
  for (const f of [p.userFile, p.repoFile, p.localFile, p.opFile].filter(Boolean)) parts.push(fileSigPart(f));
  if (fs.existsSync(p.localFile)) {
    const state = knownLocal ?? isTrackedLocal(p.root, '.hufu/config.local.json', p.ws.isGit);
    parts.push(`local_tracked=${state}`);
  }
  return parts.join('\0');
}

export function configSignature(cwd = process.cwd()): string {
  return buildConfigSignature(cwd);
}

export function loadConfigWithSig(cwd = process.cwd()): { cfg: HufuConfig; file: string; sig: string } {
  const { ws, root, userFile, repoFile, localFile, opFile } = layerPaths(cwd);
  const warnings: string[] = [], ignored: string[] = [], sources: string[] = [];
  const uRes = readJsonLayer(userFile, warnings), rRes = path.resolve(repoFile) !== path.resolve(userFile) ? readJsonLayer(repoFile, warnings) : { raw: null, text: '' };
  const localExists = fs.existsSync(localFile);
  const localState = localExists ? isTrackedLocal(root, '.hufu/config.local.json', ws.isGit) : 'untracked';
  const lRes = localState === 'untracked'
    ? readJsonLayer(localFile, warnings)
    : (warnings.push(localState === 'tracked' ? 'ignored_tracked_config_local' : 'ignored_unverified_config_local'), { raw: null, text: '' });
  const oRes = opFile ? readJsonLayer(opFile, warnings) : { raw: null, text: '' };

  const uDoc = uRes.raw ?? {};
  if (uRes.raw) sources.push(`user:${userFile}`);
  const trustedSet = new Set(Array.isArray(uDoc.trusted_workspaces) ? uDoc.trusted_workspaces.filter((x: unknown): x is string => typeof x === 'string' && x.trim() !== '').map(normFsPath) : []);
  const repoTrusted = trustedSet.has(normFsPath(root));
  const remoteUrl = originRemoteUrl(ws.gitCommonDir);
  let bindProf: string | undefined;
  if (Array.isArray(uDoc.workspace_bindings)) {
    for (const b of uDoc.workspace_bindings) {
      if (!isObj(b) || typeof b.profile !== 'string' || !b.profile.trim()) continue;
      if (typeof b.match_path === 'string' && b.match_path.trim() && matchPathPrefix(normFsPath(root), b.match_path)) { bindProf = b.profile.trim(); break; }
      if (typeof b.match_remote === 'string' && b.match_remote.trim() && remoteUrl) {
        try { if (new RegExp(b.match_remote, 'i').test(remoteUrl)) { bindProf = b.profile.trim(); break; } } catch { warnings.push(`bad_binding_regex:${b.match_remote}`); }
      }
    }
  }
  const profName = process.env.HUFU_PROFILE?.trim() || (typeof lRes.raw?.profile === 'string' ? lRes.raw.profile.trim() : '') || bindProf || (typeof uDoc.active_profile === 'string' ? uDoc.active_profile.trim() : '') || '';
  const uBase: Record<string, any> = { ...uDoc };
  for (const k of ['profiles', 'active_profile', 'workspace_bindings', 'trusted_workspaces']) delete uBase[k];
  const profDoc = profName && isObj(uDoc.profiles) && isObj(uDoc.profiles[profName]) ? uDoc.profiles[profName] : {};
  let merged = deepMerge(uBase, profDoc);
  const baseTrackerKind: TrackerKind = TRACKERS.has(merged.tracker?.kind) ? merged.tracker.kind : 'auto';
  const repoLayer = rRes.raw ? (repoTrusted ? rRes.raw : stripUntrusted(rRes.raw, false, ignored, remoteUrl, baseTrackerKind)) : null;
  let localLayer: Record<string, any> | null = null;
  if (lRes.raw) {
    localLayer = repoTrusted ? { ...lRes.raw } : stripUntrusted(lRes.raw, true, ignored, remoteUrl, baseTrackerKind);
    delete localLayer.profile;
  }
  const opLayer = oRes.raw;
  if (repoLayer) {
    sources.push(`repo:${repoFile}`);
    merged = deepMerge(merged, repoLayer);
  }
  if (localLayer) {
    sources.push(`local:${localFile}`);
    merged = deepMerge(merged, localLayer);
  }
  if (opLayer) {
    sources.push(`operator:${opFile}`);
    merged = deepMerge(merged, opLayer);
  }
  const gcFold = foldIgnoredDirs([uBase, profDoc, repoLayer, localLayer, opLayer]);
  if (gcFold.warning) warnings.push(gcFold.warning);

  const tKind = TRACKERS.has(merged.tracker?.kind) ? merged.tracker.kind : 'auto';
  const cmdRaw = process.env.HUFU_RUNNER_CMD ?? merged.runner?.command;
  const cmd = typeof cmdRaw === 'string' && cmdRaw.trim() ? cmdRaw.trim() : 'builtin';
  const rMode = MODES.has(merged.workflow?.review_mode) ? merged.workflow.review_mode : 'single';
  const telCmd = typeof merged.telemetry?.command === 'string' ? merged.telemetry.command.trim() : '';
  const telMode = TEL_MODES.has(merged.telemetry?.mode) ? merged.telemetry.mode : (telCmd ? 'gate' : 'off');
  const telemetry: TelemetryConfig | undefined = telCmd ? {
    command: telCmd,
    args: Array.isArray(merged.telemetry?.args) ? merged.telemetry.args.filter((a: unknown): a is string => typeof a === 'string') : [],
    ttl_ms: Math.max(5000, Number(merged.telemetry?.ttl_ms) || 60000),
    mode: telMode,
  } : undefined;

  const executors = execMap(merged.runner?.executors), sshHosts = sshHostsMap(merged.runner?.ssh_hosts), rawFams = strRec(merged.runner?.families);
  const worktreesRoot = absDir(merged.runner?.worktrees_root);
  const admission = parseAdmission(merged.runner?.admission);
  const autoFams: Record<string, string> = {};
  if (executors) {
    for (const [k, spec] of Object.entries(executors)) {
      const cmdBase = path.basename(spec.command).replace(/\.(?:exe|cmd|bat|mjs|cjs|js)$/i, '');
      if (spec.family) autoFams[k] = spec.family;
      else if (['claude', 'codex', 'gemini', 'grok', 'pi'].includes(cmdBase.toLowerCase())) autoFams[k] = cmdBase.toLowerCase();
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

  return {
    file: opFile || repoFile,
    sig: buildConfigSignature(cwd, localExists ? localState : undefined),
    cfg: {
      schema_version: 1,
      tracker: { kind: tKind, cli: merged.tracker?.cli ?? 'auto', project: process.env.HUFU_TRACKER_PROJECT ?? merged.tracker?.project ?? '', target_branch: process.env.HUFU_TARGET_BRANCH ?? merged.tracker?.target_branch ?? 'main' },
      runner: {
        command: cmd,
        args: Array.isArray(merged.runner?.args) ? merged.runner.args : [],
        target_host: targetHost,
        ...(hosts ? { hosts } : {}),
        ...(merged.runner?.local_fallback === true ? { local_fallback: true } : {}),
        ...(worktreesRoot ? { worktrees_root: worktreesRoot } : {}),
        coding_executors: strArr(merged.runner?.coding_executors) ?? DEF_CODE,
        review_executors: revExecs,
        ...(executors ? { executors } : {}),
        ...(sshHosts ? { ssh_hosts: sshHosts } : {}),
        ...(families ? { families } : {}),
        ...(admission ? { admission } : {}),
      },
      workflow: {
        review_mode: rMode,
        review_executors: revPool,
        auto_detect_skills: merged.workflow?.auto_detect_skills ?? true,
        enabled_skills: strArr(merged.workflow?.enabled_skills) ?? [],
        extra_instructions: strArr(merged.workflow?.extra_instructions) ?? [],
        auto_merge: merged.workflow?.auto_merge === true,
      },
      routing: {
        strategy: rtRaw.strategy === 'static' ? 'static' : 'telemetry_aware',
        soft_cap_pct: Math.min(100, Math.max(10, Number(rtRaw.soft_cap_pct) || 80)),
        urgent_weight_exp: Math.min(3, Math.max(0.5, Number(rtRaw.urgent_weight_exp) || 1.25)),
        on_all_capped: rtRaw.on_all_capped === 'fallback_lowest' ? 'fallback_lowest' : 'freeze',
        stale_policy: rtRaw.stale_policy === 'strict' ? 'strict' : 'ignore',
      },
      ...(telemetry ? { telemetry } : {}),
      budgets: {
        max_start_fails: Math.max(1, Math.min(3, Number(merged.budgets?.max_start_fails) || 3)),
        max_review_fails: Math.max(1, Math.min(2, Number(merged.budgets?.max_review_fails) || 2)),
        max_hops: Math.max(1, Math.min(8, Number(merged.budgets?.max_hops) || 8)),
      },
      hooks: {
        state_md_max_bytes: Math.max(512, Number(merged.hooks?.state_md_max_bytes) || 2048),
        transcript_warn_bytes: Math.max(65536, Number(merged.hooks?.transcript_warn_bytes) || 2097152),
        compaction_warn_count: Math.max(1, Number(merged.hooks?.compaction_warn_count) || 4),
        handoff: {
          enabled: merged.hooks?.handoff?.enabled !== false,
          auto_init: merged.hooks?.handoff?.auto_init === true,
          allow_worktree: merged.hooks?.handoff?.allow_worktree === true,
          max_bytes: Math.min(8192, Math.max(512, Number(merged.hooks?.handoff?.max_bytes) || 4096)),
          delta_bytes: Math.max(16384, Number(merged.hooks?.handoff?.delta_bytes) || 409600),
          min_turns: Math.max(1, Number(merged.hooks?.handoff?.min_turns) || 4),
          context_token_threshold: Math.max(32000, Number(merged.hooks?.handoff?.context_token_threshold) || 360000),
          stale_hours: Math.max(1, Number(merged.hooks?.handoff?.stale_hours) || 72),
        },
      },
      gc: {
        auto_delete: merged.gc?.auto_delete === true,
        allowed_ignored_dirs: gcFold.allowed,
        ...(gcFold.extra.length ? { extra_allowed_ignored_dirs: gcFold.extra } : {}),
        ...(gcFold.exclude.length ? { exclude_ignored_dirs: gcFold.exclude } : {}),
      },
      config_meta: { sources, active_profile: profName || null, ignored_untrusted: ignored, warnings },
    },
  };
}
/** 仓库相对路径。拒绝绝对路径、`..` 与空段，反斜杠收成 `/`，去掉末尾斜杠。 */
export function normalizeRepoPath(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.includes('\0') || /[\r\n]/.test(raw)) return null;
  const s = raw.replace(/\\/g, '/').trim();
  if (!s || s.startsWith('/') || s.startsWith('~') || /^[A-Za-z]:/.test(s)) return null;
  const parts: string[] = [];
  for (const seg of s.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') return null;
    parts.push(seg);
  }
  const out = parts.join('/');
  return out && out.length <= 512 ? out : null;
}
/** 精确路径，或作为目录前缀（`src` 与 `src/` 都覆盖 `src/...`，不覆盖 `src2`）。 */
export function fileMatchesAllowed(file: string, allowed: readonly string[]): boolean {
  const f = normalizeRepoPath(file);
  if (!f) return false;
  return allowed.some((raw) => {
    const a = normalizeRepoPath(raw);
    return Boolean(a) && (f === a || f.startsWith(`${a}/`));
  });
}
function specList(v: unknown): unknown[] {
  if (Array.isArray(v)) return v;
  if (typeof v !== 'string') return [];
  const t = v.trim();
  if (!t) return [];
  try { const parsed = JSON.parse(t) as unknown; if (Array.isArray(parsed)) return parsed; } catch { /* 单路径 */ }
  return t.split(/[,\n]/);
}
export function normalizeAllowedFiles(v: unknown): string[] {
  const out: string[] = [], seen = new Set<string>();
  for (const item of specList(v)) {
    const n = normalizeRepoPath(item);
    if (!n || seen.has(n)) continue;
    seen.add(n); out.push(n);
    if (out.length >= 200) break;
  }
  return out;
}
/** 只保留 argv 数组。单个 shell 字符串（非数组）直接丢弃，调用方不得拼进 shell。 */
export function normalizeVerifyCommands(v: unknown): string[][] {
  let src: unknown = v;
  if (typeof v === 'string') {
    const t = v.trim();
    if (!t) return [];
    try { src = JSON.parse(t) as unknown; } catch { return []; }
  }
  if (!Array.isArray(src)) return [];
  const out: string[][] = [];
  for (const item of src) {
    if (!Array.isArray(item) || item.length < 1 || item.length > 32) continue;
    const argv: string[] = [];
    let bad = false;
    for (const a of item) {
      if (typeof a !== 'string' || a.length === 0 || a.length > 4000 || /[\0\r\n]/.test(a) || !a.trim()) { bad = true; break; }
      argv.push(a);
    }
    if (bad || !argv.length) continue;
    out.push(argv);
    if (out.length >= 8) break;
  }
  return out;
}
export function normalizeReviewGroup(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const t = v.trim();
  if (!t || t.length > 80 || /[\0\r\n]/.test(t)) return null;
  return t;
}
export function normalizeTicketSpec(input: { allowed_files?: unknown; verify_commands?: unknown; review_group?: unknown } | null | undefined): TicketSpec {
  return {
    allowed_files: normalizeAllowedFiles(input?.allowed_files),
    verify_commands: normalizeVerifyCommands(input?.verify_commands),
    review_group: normalizeReviewGroup(input?.review_group),
  };
}
export function loadConfig(cwd = process.cwd()): HufuConfig { return loadConfigWithSig(cwd).cfg; }
export function listUserWorkspaceHints(): string[] {
  const userFile = process.env.HUFU_USER_CONFIG || path.join(os.homedir(), '.hufu', 'config.json');
  const parsed = readJsonLayer(userFile, []).raw;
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
