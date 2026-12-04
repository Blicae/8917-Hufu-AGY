import path from 'node:path';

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
  post_commit_linger_ms?: number | null;
  usage?: { input_tokens?: number | null; output_tokens?: number | null; cache_read_tokens?: number | null; reasoning_tokens?: number | null };
}
export type TrackerKind = 'auto' | 'gitlab' | 'github' | 'local';
export type TrackerBindingMode = 'local_only' | 'bound_plan' | 'bound_mr';
export interface TrackerBinding {
  mode: TrackerBindingMode; kind?: Exclude<TrackerKind, 'auto'>; project?: string; milestone?: string;
  milestone_number?: number | null; milestone_url?: string | null; labels?: string[]; synced_at?: string;
}
export interface DetectedTracker { kind: Exclude<TrackerKind, 'auto'>; project: string; cli: string; cli_ready: boolean; }
export interface TodayWorkload { merged_tickets: number; dispatches: number; input_tokens: number; output_tokens: number; }
export type ReviewMode = 'standard' | 'matt' | 'single' | 'dual' | 'none';
export interface DisplayTerms { autopilot: string; report: string; capsules: string; sparks: string; counsel: string; runbook: string; }
export interface RunbookRule {
  id: string;
  trigger: 'review_error' | 'scope_violation' | 'verify_timeout' | 'review_cap_non_blocker' | 'test_scope_expand';
  action: 'retry_review' | 'retry_impl' | 'escalate' | 'approve_override' | 'expand_test_scope';
  note?: string;
  max_auto?: number; path_prefixes?: string[]; tags?: string[]; enabled?: boolean; created_at?: string;
}
export interface WorkflowConfig {
  review_mode: ReviewMode; review_executors: string[];
  review_group_mode?: 'serial' | 'context_only';
  auto_detect_skills: boolean; enabled_skills: string[]; extra_instructions: string[];
  auto_merge?: boolean; auto_publish_mr?: boolean; final_verify_commands?: string[][]; escalation_rounds?: 0 | 1 | 2;
}
export type AutopilotStatus = 'running' | 'verifying' | 'completed' | 'partial_parked' | 'verify_failed' | 'timeout' | 'stalled' | 'stale';
export interface AutopilotState {
  owner: string; pid: number; status: AutopilotStatus; started_at: string; heartbeat_at: string;
  expires_at: number; deadline_at: string; ticket_ids: string[]; merged_count: number;
  parked_count: number; chain_waiting: number; summary?: string; report_path?: string;
  parked_tickets?: Array<{ id: string; reason: string }>;
  runbook_candidates?: RunbookRule[]; runbook_auto_hits?: number;
}
export interface RunbookRuleView {
  id: string; trigger: string; action: string; max_auto?: number; enabled: boolean;
  note?: string; path_prefixes?: string[]; tags?: string[];
}
export interface RunbookHitView {
  seq: number; ticket_id: string; rule_id?: string | null; trigger?: string | null; action?: string | null;
  summary: string; created_at: string;
}
export interface RunbookCandidateView { id: string; trigger: string; action: string; max_auto?: number; note?: string; }
export interface RunbookStatsView {
  rules_count: number; auto_hits: number; pending_candidates: number;
  rules: RunbookRuleView[]; recent_hits: RunbookHitView[]; candidates: RunbookCandidateView[];
  /** 本轮自动推进痕迹。挂在既有 snapshot.runbook_stats 上，轮询原样带出，无需另改快照组装器。 */
  autopilot_trace: AutopilotTraceItem[];
}
/** 本轮自动推进的只读里程碑。label 已是给悬浮层用的动作标签。 */
export interface AutopilotTraceItem {
  seq: number; ticket_id: string; event_type: string; label: string; summary: string; created_at: string;
}
export interface AutopilotView extends Omit<AutopilotState, 'owner' | 'expires_at'> {
  active: boolean; parked_tickets?: Array<{ id: string; reason: string }>; trace?: AutopilotTraceItem[];
}
export type NotifyMode = 'quiet' | 'milestone' | 'verbose';
export type SnapshotMode = 'git' | 'folder';
export interface SnapshotDigest { mode: SnapshotMode; digest: Sha40; file_count: number; read_only?: boolean; }
export interface OrchestrationSlotSpec {
  id: string; label: string; summary: string; review_mode: ReviewMode;
  max_parallel?: number; port_base?: number; port_stride?: number;
  overflow_to_ssh?: boolean; rules?: string[];
}
export interface SlotSummary { id: string; label: string; summary: string; review_mode: ReviewMode; max_parallel?: number; }
export interface CapsuleSummary {
  capsule_id: string; stack_bucket: string; summary: string;
  tier?: string; confidence?: number; stale?: boolean; verified_saves?: number;
}
export interface VerifyPatchResult {
  ok: boolean; exit_code: number; summary: string;
  assertions_run?: number | null; assertions_skipped?: number | null;
  verifier_cleaned?: boolean;
}
export interface WaveSlotSpec { label?: string; summary?: string; rules?: string[]; slot_id?: string; }
export interface StreamSpec { id: string; label: string; summary?: string; }
export interface StreamSummary extends StreamSpec { total: number; merged: number; ready: number; active: number; attention: number; failed: number; stopped?: number; }
export interface CampaignPlan { campaign_id?: string; goal: string; doc?: string; milestone?: string; policy?: string; tips?: string; ticket_ids?: string[]; wave_slots?: Record<string, string | WaveSlotSpec>; streams?: StreamSpec[]; updated_at?: string; tracker_binding?: TrackerBinding | null; }
/** 战役生命周期。只有 active 参与「主活跃战役」判定与过渡期镜像回写。 */
export type CampaignStatus = 'active' | 'completed' | 'archived';
/** campaigns 表一行。goal 从 plan_json 派生，不另立冗余列。 */
export interface CampaignRecord {
  id: string; status: CampaignStatus; plan: CampaignPlan; doc_path: string | null;
  created_at: string; updated_at: string;
}
/** 只读看板用的战役视图：记录 + 按票状态聚合的计数。 */
export interface CampaignView {
  id: string; status: CampaignStatus; plan: CampaignPlan; doc_path: string | null;
  /** 票状态 → 张数。只统计 campaign_id 命中本战役的票。 */
  ticket_counts: Record<string, number>;
  /** 在飞态（launching/running/reviewing/merging/waiting_human/cancel_uncertain）张数。 */
  active: number; merged: number; total: number;
  created_at: string; updated_at: string;
}
/** 版本更新检查结果。latest/published/url 在没查到或被禁用时为 null。 */
export interface UpdateInfo {
  available: boolean; current_version: string;
  latest_version: string | null; published_at: string | null; release_url: string | null; checked_at: string | null;
}
export const isStreamId = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9._-]{1,64}$/.test(value);
export function streamIdFromTags(tags: unknown): string | null {
  if (!Array.isArray(tags)) return null;
  for (const tag of tags) {
    if (typeof tag !== 'string' || !tag.startsWith('stream:')) continue;
    const id = tag.slice('stream:'.length);
    if (isStreamId(id)) return id;
  }
  return null;
}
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
export interface TelemetrySnapshot {
  source: string; stale: boolean; checked_at: string; pools: Record<string, TelemetryPool>;
  source_label?: string; error_code?: string;
}
export interface ModelScoreItem {
  id: string; role: string; score: number; delta: number; rel: number; low_rev: number; quality: number; eff: number;
  runs: number; rework: number; avg_dur_s: number;
  host?: string;
  executor?: string; legacy?: boolean; intercepts?: number; passes?: number;
  model_version?: string | null; thinking?: string | null; first_pass_rate?: number; final_pass_rate?: number;
  bayes_score?: number; pass_k3?: number; net_intercept_rate?: number; avg_cost_usd?: number | null;
  infra_fails?: number; infra_rate?: number; infra_breakdown?: { timeout: number; slots: number; turns: number; quota: number; spawn?: number };
}
export interface ModelScoreDay { key: string; label: string; live: boolean; avg: number; runs: number; first_pass: number; models: ModelScoreItem[]; }
export interface ModelScoreSnapshot { bulletin_total?: number; bulletin_today?: number; scorecard?: ModelScoreDay[]; scorecard_by_host?: Record<string, ModelScoreDay[]> }
export interface TelemetryConfig { command: string; args: string[]; ttl_ms: number; mode?: 'off' | 'display' | 'gate'; }
export interface CapabilityItem { id: string; label: string; detected: boolean; enabled: boolean; source: string; }
export interface BulletinEntry {
  seq: number; ts: string; ticket_id: string; host: string; executor: string; level: 'info' | 'warn' | 'ok' | 'err'; text: string; title?: string; label?: string;
  stage?: 'code' | 'review' | 'rework' | 'approved' | 'ci_ok' | 'merged' | 'fuse' | 'info'; model_version?: string | null; thinking?: string | null; detail?: string; dispatch_id?: string | null;
  role?: string | null; duration_ms?: number | null; input_tokens?: number | null; output_tokens?: number | null; cache_read_tokens?: number | null; wave?: number | null; mr_iid?: number | null;
  stream_id?: string | null; actor_from?: string | null; actor_to?: string | null;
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
  stream_id?: string | null;
}
export interface TrackerSnapshot {
  schema_version: 1; kind?: 'gitlab' | 'github' | 'local'; project: string; iid: number; url: string; state: 'opened' | 'merged' | 'closed' | 'unknown';
  source_sha: Sha40 | null; result_sha: Sha40 | null; target_tip: Sha40 | null; target_branch?: string | null; source_branch?: string | null;
  ci_state: 'pending' | 'running' | 'success' | 'failed' | 'unknown'; ci_head_sha: Sha40 | null; merge_status?: string | null;
}
export interface WorktreeInspection { clean: boolean; head_sha: Sha40 | null; stash_count: number; extra_ignored: string[]; status_text: string; missing?: boolean; link_shell?: string[]; }
export interface RemoveWorktreeResult { removed: boolean; deferred?: boolean; error?: string; pending_drop?: { common: string; branch: string; head: Sha40 }; }
export interface MergeBaseResult { merge_base: Sha40 | null; is_ancestor: boolean; mr_head_contains?: boolean; error?: 'merge_base_fetch_failed' | 'merge_base_unavailable' }
export type PublishMrCode = 'hook_failed' | 'push_auth' | 'tracker_auth' | 'head_mismatch' | 'dirty' | 'unsupported' | 'auth_revoked' | 'failed';
export interface PublishMrResult { ok: boolean; iid?: number; url?: string; code?: PublishMrCode; exit_code?: number | null; error?: string; guidance?: string }
export interface RunnerAdapter {
  start(req: DispatchRequest): Promise<DispatchObservation>;
  status(dispatchId: string, host: string, receiptPath?: string): Promise<DispatchObservation>;
  cancel(dispatchId: string, host: string, receiptPath?: string): Promise<{ remote: 'dead' | 'unknown' }>;
  probeTracker(project: string, iid: number): Promise<TrackerSnapshot>;
  inspectWorktree(host: string, worktree: string, allowedIgnored?: string[]): Promise<WorktreeInspection>;
  clearLinkShell?(host: string, worktree: string, names: string[]): Promise<'cleared' | 'kept'>;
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
  checkMergeBase?(host: string, worktree: string, headSha: Sha40, targetTip: Sha40, mrIid?: number, targetBranch?: string): Promise<MergeBaseResult>;
  changedFilesOverlap?(host: string, worktree: string, baseSha: Sha40, headA: Sha40, headB: Sha40): Promise<boolean | null>;
  reviewDiffBytes?(host: string, worktree: string, base: Sha40, head: Sha40): Promise<number | null>;
  findMrByBranch?(project: string, sourceBranch: string, targetBranch: string): Promise<{ iid: number; url: string; state?: 'opened' | 'merged'; source_sha?: Sha40 | null; target_branch?: string | null } | null>;
  publishMr?(host: string, worktree: string, project: string, branch: string, targetBranch: string, expectedSha: Sha40, title: string, body: string, guard?: () => boolean): Promise<PublishMrResult>;
  fetchMrDetail?(project: string, iid: number): Promise<MrDetail | null>;
  verifyPatch?(host: string, worktree: string, baseSha: Sha40, headSha: Sha40, allowedFiles: string[], verifyCommands: string[][]): Promise<VerifyPatchResult | null>;
}
export type TicketState = 'queued' | 'launching' | 'running' | 'reviewing' | 'ready_to_merge' | 'merging' | 'merged' | 'waiting_human' | 'stopped' | 'cancel_uncertain' | 'failed';
/** 建票入参。规格字段均可省略，旧调用方不用带。 */
export interface TicketInput {
  id?: string; title?: string; prompt?: string; worktree?: string; branch?: string; target_branch?: string;
  base_sha?: string; host?: string; author_family?: string | null; wave?: number;
  depends_on?: string[]; skills?: string[]; tags?: string[]; tips?: string | null; stream_id?: string | null;
  allowed_files?: string[]; verify_commands?: string[][]; review_group?: string | null; timeout_seconds?: number | null;
  /** 所属战役 id。省略表示不划入任何战役。 */
  campaign_id?: string | null;
}
export interface TicketRecord {
  id: string; title: string; state: TicketState; revision: number; host: string; worktree: string;
  branch: string; target_branch: string; base_sha: Sha40; head_sha: Sha40 | null; reviewed_sha: Sha40 | null;
  author_family: string | null; mr_iid: number | null; mr_url: string | null;
  start_fails: number; review_fails: number; hops: number; pending_input_json: string; updated_at: string;
  wave?: number; depends_on_json?: string; skills_json?: string; tags_json?: string; tips?: string | null; stream_id?: string | null;
  /** 仓库相对路径或目录前缀。空则不限制改动范围。 */
  allowed_files?: string[];
  /** 显式 argv 数组。禁止 shell 字符串。空则审查前不跑校验命令。 */
  verify_commands?: string[][];
  /** 同一领域的分组标签，供接管卡与审查提示引用。 */
  review_group?: string | null;
  /** 单票超时秒数覆盖（优先于执行器/主机默认超时）。 */
  timeout_seconds?: number | null;
  /** 所属战役 id。NULL/省略表示未划入任何战役；saveTicket 缺字段时保留库内值，显式 null 才清空。 */
  campaign_id?: string | null;
}
export type ReviewSeverity = 'P0' | 'BLOCK' | 'P1' | 'P2' | 'SUGGEST' | 'none';
export interface ReviewSeverityInfo { max_severity: ReviewSeverity; has_blocker: boolean; }
export interface TicketSpec { allowed_files: string[]; verify_commands: string[][]; review_group: string | null; timeout_seconds?: number | null; }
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
  command: string; args?: string[]; review_args?: string[]; family?: string; prompt_mode?: 'stdin' | 'file';
  model?: string; thinking?: string; roles?: Array<'impl' | 'review'>; hosts?: string[]; host?: string; tags?: string[];
  telemetry_pool?: string; timeout_ms?: number; hard_timeout_ms?: number; silence_ms?: number; tail_grace_ms?: number;
  review_diff_mode?: 'inline' | 'worktree'; review_diff_max_bytes?: number; env_passthrough?: string[]; env?: Record<string, string>;
  /** 编码梯队。缺省为 Tier 1。`escalation` 为 Tier 3 压轴兜底。 */
  coding_tier?: 1 | 2 | 'escalation';
  /** 审查梯队。缺省为 Tier 1，优先于 Tier 2。 */
  review_tier?: 1 | 2;
  /** 该执行器在单台宿主机上的在飞并发上限。 */
  max_concurrency?: number;
}
export interface CodingTierMap { tier1?: string[]; tier2?: string[]; escalation?: string[] }
export interface ReviewTierMap { tier1?: string[]; tier2?: string[] }
export interface AdmissionConfig {
  enabled?: boolean; mem_reserve_gib?: number; est_mem_per_ticket_gib?: number; est_mem_per_review_gib?: number;
  burst_step?: number; pace_interval_ms?: number; max_concurrency?: number | null; max_review_concurrency?: number | null;
}
export interface HostHealthSnapshot {
  host: string; sampled_at: string; mem_total_gib: number; mem_avail_gib: number; mem_used_pct: number; cpu_cores: number;
  load1: number | null; load_ratio: number | null; disk_avail_gib: number; disk_used_pct: number;
  in_flight: number; recent_429_count_60s: number; zone: 'green' | 'yellow' | 'red'; reason?: string;
}
export interface AdmissionDecision { zone: 'green' | 'yellow' | 'red'; allowCount: number; headroom: number; paceMs: number; reason: string }
export interface SshHostSpec {
  ssh_host?: string; ssh_args?: string[]; repo_dir?: string; runs_dir?: string; executors?: Record<string, ExecutorSpec>;
  thinking?: string; timeout_ms?: number; env_passthrough?: string[]; env?: Record<string, string>;
  worktrees_root?: string; admission?: AdmissionConfig;
  orca_command?: string; quota_snapshot_path?: string;
  /** 仓库内共享依赖目录（相对路径）。与自动发现的 `node_modules` / `.venv` 合并。 */
  shared_dep_paths?: string[];
}
export interface RoutingConfig { strategy: 'static' | 'telemetry_aware'; soft_cap_pct: number; urgent_weight_exp: number; on_all_capped: 'freeze' | 'fallback_lowest'; stale_policy: 'ignore' | 'strict'; epsilon?: number }
export interface ConfigMeta {
  sources: string[]; active_profile?: string | null; repo_trusted?: boolean;
  handoff_context_threshold_explicit?: boolean; ignored_untrusted: string[]; warnings: string[];
}
export interface GcConfig { auto_delete: boolean; allowed_ignored_dirs: string[]; extra_allowed_ignored_dirs?: string[]; exclude_ignored_dirs?: string[] }
export interface WorkspaceSummary { id: string; name: string; target_branch?: string; active: number; attention: number; ready: number; current: boolean }
export interface HufuConfig {
  schema_version: 1; tracker: { kind: TrackerKind; cli: string; project: string; target_branch: string };
  runner: { command: string; args: string[]; target_host: string; hosts?: string[]; local_fallback?: boolean; worktrees_root?: string; coding_executors: string[]; review_executors: string[]; executors?: Record<string, ExecutorSpec>; ssh_hosts?: Record<string, SshHostSpec>; families?: Record<string, string>; admission?: AdmissionConfig; coding_tiers?: CodingTierMap; review_tiers?: ReviewTierMap; shared_dep_paths?: string[] };
  workflow?: WorkflowConfig; routing?: RoutingConfig; telemetry?: TelemetryConfig;
  display?: { counsel_active?: boolean; terms?: Partial<DisplayTerms> };
  budgets: { max_start_fails: number; max_review_fails: number; max_hops: number; max_open_cards?: number };
  hooks: { state_md_max_bytes: number; transcript_warn_bytes: number; compaction_warn_count?: number; notify_mode?: NotifyMode; handoff?: HandoffConfig };
  gc: GcConfig; config_meta?: ConfigMeta;
  /** 版本更新检查开关。本波只冻结 DTO，检查实现留后续波次。 */
  updates?: { check?: boolean };
}

export const DEFAULT_ALLOWED_IGNORED_DIRS = ['.venv', 'node_modules', '.direnv', '__pycache__', 'dist', 'build', '.pytest_cache', '.hypothesis', '.mypy_cache', '.ruff_cache', '.vitest', 'coverage', '.coverage', 'htmlcov', '.eslintcache', 'test-results', 'playwright-report', '.cache', '.parcel-cache', '.husky', '.next', '.nuxt', '.turbo', 'out'] as const;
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
  if (e.includes('minimax') || e === 'mcode' || e.startsWith('mcode-') || e.startsWith('mcode_') || e === 'mmx' || e.startsWith('mmx-') || e.startsWith('mmx_')) return 'minimax';
  if (e.startsWith('glm') || e.includes('-glm') || e.startsWith('zhipu') || e === 'zcode' || e.startsWith('zcode-') || e.startsWith('zcode_')) return 'zhipu';
  if (e === 'pi' || e.startsWith('pi-') || e.startsWith('pi_')) return 'pi';
  return '';
}

export const DEF_REV_POOL = ['codex', 'claude', 'gemini'] as const;

export function familyOf(executor: string | null | undefined, custom?: Record<string, string>): string {
  if (!executor) return '';
  const trimmed = executor.trim();
  if (!trimmed) return '';
  if (custom) {
    const exact = custom[trimmed] ?? custom[trimmed.toLowerCase()];
    if (typeof exact === 'string' && exact.trim()) return normalizeFamilyName(exact.trim()) || exact.trim().toLowerCase();
  }
  return normalizeFamilyName(trimmed);
}
/** 审查集合 pool - {author_family}，禁止自审与同家族互审。 */
export function reviewExecutors(author: string | null | undefined, pool: readonly string[] = DEF_REV_POOL, custom?: Record<string, string>): string[] {
  const fam = familyOf(author, custom);
  return pool.filter((e) => { const ef = familyOf(e, custom); return Boolean(ef) && ef !== fam; });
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
    if (hostSpec.command?.trim()) {
      const cmdBase = path.basename(hostSpec.command).replace(/\.(?:exe|cmd|bat|mjs|cjs|js)$/i, '');
      const fromHostCmd = normalizeFamilyName(cmdBase);
      if (fromHostCmd) return fromHostCmd;
    }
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

/** 同名浅合并：主机覆写盖过全局，空命令继承全局或内置同名命令。 */
export function effectiveExecutors(executors?: Record<string, ExecutorSpec>, sshHosts?: Record<string, SshHostSpec>, host?: string): Record<string, ExecutorSpec> {
  const base = { ...(executors ?? {}) };
  if (!host || host === 'local') return base;
  const over = sshHosts?.[host]?.executors;
  if (!over) return base;
  const out: Record<string, ExecutorSpec> = { ...base };
  for (const [name, spec] of Object.entries(over)) {
    const prev = base[name];
    const merged: ExecutorSpec = { ...(prev ?? {}), ...spec, command: spec.command?.trim() || prev?.command || name };
    if (spec.coding_tier === undefined && prev?.coding_tier !== undefined) merged.coding_tier = prev.coding_tier;
    if (spec.review_tier === undefined && prev?.review_tier !== undefined) merged.review_tier = prev.review_tier;
    out[name] = merged;
  }
  return out;
}

export function isValidTrackerProject(raw: unknown): raw is string {
  if (typeof raw !== 'string' || !raw || raw !== raw.trim()) return false;
  if (/\s/.test(raw) || raw.includes('..') || raw.includes('?') || raw.includes('#') || raw.includes('://')) return false;
  if (!PROJECT_RE.test(raw)) return false;
  return raw.split('/').every((seg) => seg !== '.' && seg !== '..' && !seg.startsWith('-'));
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
export function hasUnsupportedAllowedGlob(raw: string): boolean {
  const pattern = normalizeRepoPath(raw) ?? raw.trim();
  return /[?\[\]{}]/.test(pattern) || pattern.startsWith('!') || pattern.startsWith('*') ||
    pattern.split('/').some((seg) => seg.includes('**') && seg !== '**') ||
    (pattern.includes('*') && /[/\\]$/.test(raw.trim()));
}

const isAllowedGlob = (pattern: string): boolean => pattern.includes('*') && !hasUnsupportedAllowedGlob(pattern);

/** 两个模式的状态对各访问一次。通配符可跳过自身，也可消费对方的一个字符或路径段。 */
function globIntersects(
  left: string | readonly (string | null)[], right: string | readonly (string | null)[],
  leftStar: string | null, rightStar: string | null, compatible: (a: string, b: string) => boolean,
): boolean {
  let row = new Uint8Array(right.length + 1), next = new Uint8Array(right.length + 1);
  row[0] = 1;
  for (let i = 0; i <= left.length; i += 1) {
    const a = left[i], aStar = a === leftStar;
    next.fill(0);
    for (let j = 0; j <= right.length; j += 1) {
      if (!row[j]) continue;
      const b = right[j], bStar = b === rightStar;
      if (aStar) next[j] = 1;
      if (bStar) row[j + 1] = 1;
      if (a === undefined || b === undefined) continue;
      if (aStar) row[j + 1] = 1;
      else if (bStar) next[j] = 1;
      else if (a !== null && b !== null && compatible(a, b)) next[j + 1] = 1;
    }
    if (i === left.length) return row[right.length] === 1;
    [row, next] = [next, row];
  }
  return false;
}

function allowedPathSegments(pattern: string, glob: boolean): Array<string | null> {
  const segments = pattern.split('/');
  return glob ? segments.map((s) => s === '**' ? null : s) : [...segments, null];
}

function segmentIntersects(a: string, b: string, aGlob: boolean, bGlob: boolean): boolean {
  const aStar = aGlob && a.includes('*') ? '*' : null, bStar = bGlob && b.includes('*') ? '*' : null;
  return a === b || ((aStar !== null || bStar !== null) && globIntersects(a, b, aStar, bStar, (x, y) => x === y));
}

/** 普通路径保留目录前缀语义，Glob 必须匹配完整路径。 */
export function fileMatchesAllowed(file: string, allowed: readonly string[]): boolean {
  const f = normalizeRepoPath(file);
  if (!f) return false;
  return allowed.some((raw) => {
    const a = normalizeRepoPath(raw);
    if (!a) return false;
    if (!isAllowedGlob(a)) return f === a || f.startsWith(`${a}/`);
    return globIntersects(allowedPathSegments(a, true), f.split('/'), null, null, (x, y) => segmentIntersects(x, y, true, false));
  });
}

/** 写集按目标文件系统的大小写语义比较；缺省采用本平台的常见文件系统设置。 */
export function allowedPatternsOverlap(left: string, right: string, ignoreCase = process.platform === 'win32' || process.platform === 'darwin'): boolean {
  const fold = (raw: string) => { const p = normalizeRepoPath(raw) ?? raw; return ignoreCase ? p.toLowerCase() : p; };
  const a = fold(left), b = fold(right), aGlob = isAllowedGlob(a), bGlob = isAllowedGlob(b);
  if (!aGlob && !bGlob) return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
  return globIntersects(allowedPathSegments(a, aGlob), allowedPathSegments(b, bGlob), null, null, (x, y) => segmentIntersects(x, y, aGlob, bGlob));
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
export function normalizeTimeoutSeconds(v: unknown): number | null {
  if (v === null || v === undefined || v === '') return null;
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() ? Number(v) : Number.NaN;
  if (!Number.isFinite(n) || n < 30) return null;
  return Math.min(21600, Math.floor(n));
}
export function normalizeTicketSpec(input: { allowed_files?: unknown; verify_commands?: unknown; review_group?: unknown; timeout_seconds?: unknown } | null | undefined): TicketSpec {
  const timeout_seconds = normalizeTimeoutSeconds(input?.timeout_seconds);
  return {
    allowed_files: normalizeAllowedFiles(input?.allowed_files),
    verify_commands: normalizeVerifyCommands(input?.verify_commands),
    review_group: normalizeReviewGroup(input?.review_group),
    ...(timeout_seconds !== null ? { timeout_seconds } : {}),
  };
}

export * from './config.ts';
