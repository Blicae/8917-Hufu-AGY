import type { AutopilotView, BulletinEntry, CampaignPlan as Plan, CapabilityItem as Capability, CardRecord as Card, ConfigMeta, ExecutorLiveStatus as BusyExec, GcRecord as Gc, HandoffCompass, HostHealthSnapshot, MergeGateView, MrDetail, ModelScoreDay as Day, OrchestrationSlotSpec, ReleaseState as Release, ReviewMode, RoutingConfig, SessionGuardSnapshot, SessionPolicy as Policy, TelemetryPool as Pool, TelemetrySnapshot as Telemetry, TrackerKind, TrackSummary, WaveSummary, WorkflowConfig, WorkspaceSummary } from '../types.ts';

export type Stream = { id: string; label: string; summary?: string; total?: number; merged?: number; active?: number };
type Bulletin = BulletinEntry & { actor_from?: string | null; actor_to?: string | null };
type Brand = 'claude' | 'gemini' | 'grok' | 'codex' | 'kimi' | 'glm' | 'minimax';
type Level = 'info' | 'warn' | 'ok' | 'err';
type Guard = Partial<SessionGuardSnapshot> & { context_ceiling?: number | null };
type Ev = { event_type?: string; summary?: string };
export type Ticket = {
  id?: string; title?: string; state?: string; wave?: number; host?: string | null; executor?: string | null; model_version?: string | null; thinking?: string | null;
  live_activity?: string | null; elapsed_s?: number | null; progress_pct?: number | null; branch?: string; target_branch?: string; mr_url?: string | null; mr_iid?: number | null;
  stream_id?: string | null; depends_on?: string[]; blocked_by?: string[];
  events?: Ev[]; updated_at?: string; merge_gate?: MergeGateView | null; reviewed_sha?: string | null;
};
export type Snap = {
  unbound?: boolean;
  workspace_id?: string; workspaces?: WorkspaceSummary[]; synced_at?: string; server_version?: string;
  repo?: string; target_branch?: string; tracker_kind?: TrackerKind; workflow?: WorkflowConfig; routing?: RoutingConfig; config_meta?: ConfigMeta; capabilities?: Capability[]; bulletin?: Bulletin[];
  cards?: Card[]; ready?: Ticket[]; flying?: Ticket[]; gc_queue?: Gc[]; done?: Ticket[]; waves?: WaveSummary[]; tracks?: TrackSummary[]; autopilot?: AutopilotView | null; streams?: Stream[]; release?: Release | null;
  plan?: (Plan & { streams?: Stream[]; tracker_binding?: { mode?: string; kind?: string; project?: string; milestone?: string; milestone_url?: string | null } | null }) | null;
  today_workload?: { merged_tickets?: number; dispatches?: number; input_tokens?: number; output_tokens?: number };
  detected_tracker?: { kind?: string; project?: string };
  policy?: Policy | null; executors?: { coding?: string[]; review?: string[]; pools?: Record<string, string>; coding_tiers?: { tier1?: string[]; tier2?: string[]; escalation?: string[] } | null; review_tiers?: { tier1?: string[]; tier2?: string[] } | null }; busy_executors?: Record<string, BusyExec>; host_health?: HostHealthSnapshot | null; guard?: Guard | null; scorecard?: Day[]; telemetry?: Telemetry | null;
  auto_merge?: boolean; gc_auto_delete?: boolean;
  bulletin_total?: number; bulletin_today?: number; today_events_count?: number; events_total?: number; scorecard_by_host?: Record<string, Day[]>;
  telemetry_source_label?: string;
  slots?: Array<Pick<OrchestrationSlotSpec, 'id' | 'label' | 'summary' | 'review_mode' | 'max_parallel' | 'overflow_to_ssh'>>;
  capsules?: Array<{ capsule_id: string; title?: string; stack_bucket: string | null; summary: string; bytes?: number; updated_at?: string; status?: 'active' | 'draft' | 'stale' | 'tripped'; mode?: 'advisory' | 'enforce'; verified_saves?: number }>;
  history_done?: Ticket[];
  plan_scope?: { scoped?: boolean; basis?: string; member_ids?: string[]; history?: { done_total?: number; done_outside?: number; live_outside?: number } } | null;
  plan_progress?: { total?: number; merged?: number; pct?: number; by_stream?: Array<{ id: string; merged?: number; total?: number; pct?: number }> } | null;
  terms?: Partial<{ autopilot: string; report: string; capsules: string; sparks: string; counsel: string; runbook: string }>;
  state_doc?: { text: string; lines: string[]; bytes: number; truncated: boolean; version: number | null } | null;
};
export type Row = {
  id: string; title: string; state: string; wave: number; host: string; executor: string; mv: string | null; th: string | null; liveActivity: string;
  pct: number; branch: string; target: string; mr: string | null; iid: number | null; elapsed: number | null;
  streamId: string; dependsOn: string[]; blockedBy: string[];
  events: string; updatedAt: string | null; gate: MergeGateView | null;
};

export const LOGOS: Record<Brand, string> = {
  claude: '<svg viewBox="0 0 24 24"><path fill="#D97757" transform="scale(0.0967741935)" d="M52.4285 162.873L98.7844 136.879L99.5485 134.602L98.7844 133.334H96.4921L88.7237 132.862L62.2346 132.153L39.3113 131.207L17.0249 130.026L11.4214 128.844L6.2 121.873L6.7094 118.447L11.4214 115.257L18.171 115.847L33.0711 116.911L55.485 118.447L71.6586 119.392L95.728 121.873H99.5485L100.058 120.337L98.7844 119.392L97.7656 118.447L74.5877 102.732L49.4995 86.1905L36.3823 76.62L29.3779 71.7757L25.8121 67.2858L24.2839 57.3608L30.6515 50.2716L39.3113 50.8623L41.4763 51.4531L50.2636 58.1879L68.9842 72.7209L93.4357 90.6804L97.0015 93.6343L98.4374 92.6652L98.6571 91.9801L97.0015 89.2625L83.757 65.2772L69.621 40.8192L63.2534 30.6579L61.5978 24.632C60.9565 22.1032 60.579 20.0111 60.579 17.4246L67.8381 7.49965L71.9133 6.19995L81.7193 7.49965L85.7946 11.0443L91.9074 24.9865L101.714 46.8451L116.996 76.62L121.453 85.4816L123.873 93.6343L124.764 96.1155H126.292V94.6976L127.566 77.9197L129.858 57.3608L132.15 30.8942L132.915 23.4505L136.608 14.4708L143.994 9.62643L149.725 12.344L154.437 19.0788L153.8 23.4505L150.998 41.6463L145.522 70.1215L141.957 89.2625H143.994L146.414 86.7813L156.093 74.0206L172.266 53.698L179.398 45.6635L187.803 36.802L193.152 32.5484H203.34L210.726 43.6549L207.415 55.1159L196.972 68.3492L188.312 79.5739L175.896 96.2095L168.191 109.585L168.882 110.689L170.738 110.53L198.755 104.504L213.91 101.787L231.994 98.7149L240.144 102.496L241.036 106.395L237.852 114.311L218.495 119.037L195.826 123.645L162.07 131.592L161.696 131.893L162.137 132.547L177.36 133.925L183.855 134.279H199.774L229.447 136.524L237.215 141.605L241.8 147.867L241.036 152.711L229.065 158.737L213.019 154.956L175.45 145.977L162.587 142.787H160.805V143.85L171.502 154.366L191.242 172.089L215.82 195.011L217.094 200.682L213.91 205.172L210.599 204.699L188.949 188.394L180.544 181.069L161.696 165.118H160.422V166.772L164.752 173.152L187.803 207.771L188.949 218.405L187.294 221.832L181.308 223.959L174.813 222.777L161.187 203.754L147.305 182.486L136.098 163.345L134.745 164.2L128.075 235.42L125.019 239.082L117.887 241.8L111.902 237.31L108.718 229.984L111.902 215.452L115.722 196.547L118.779 181.541L121.58 162.873L123.291 156.636L123.14 156.219L121.773 156.449L107.699 175.752L86.304 204.699L69.3663 222.777L65.291 224.431L58.2867 220.768L58.9235 214.27L62.8713 208.48L86.304 178.705L100.44 160.155L109.551 149.507L109.462 147.967L108.959 147.924L46.6977 188.512L35.6182 189.93L30.7788 185.44L31.4156 178.115L33.7079 175.752L52.4285 162.873Z"/></svg>',
  gemini: '<svg viewBox="0 0 296 298"><defs><linearGradient id="hufu-gemini-gradient" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#4285F4"/><stop offset=".52" stop-color="#9B72CB"/><stop offset="1" stop-color="#D96570"/></linearGradient></defs><path fill="url(#hufu-gemini-gradient)" d="M141.201 4.886c2.282-6.17 11.042-6.071 13.184.148l5.985 17.37a184.004 184.004 0 0 0 111.257 113.049l19.304 6.997c6.143 2.227 6.156 10.91.02 13.155l-19.35 7.082a184.001 184.001 0 0 0-109.495 109.385l-7.573 20.629c-2.241 6.105-10.869 6.121-13.133.025l-7.908-21.296a184 184 0 0 0-109.02-108.658l-19.698-7.239c-6.102-2.243-6.118-10.867-.025-13.132l20.083-7.467A183.998 183.998 0 0 0 133.291 26.28l7.91-21.394Z"/></svg>',
  grok: '<svg fill="currentColor" fill-rule="evenodd" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg"><path d="M9.27 15.29l7.978-5.897c.391-.29.95-.177 1.137.272.98 2.369.542 5.215-1.41 7.169-1.951 1.954-4.667 2.382-7.149 1.406l-2.711 1.257c3.889 2.661 8.611 2.003 11.562-.953 2.341-2.344 3.066-5.539 2.388-8.42l.006.007c-.983-4.232.242-5.924 2.75-9.383.06-.082.12-.164.179-.248l-3.301 3.305v-.01L9.267 15.292M7.623 16.723c-2.792-2.67-2.31-6.801.071-9.184 1.761-1.763 4.647-2.483 7.166-1.425l2.705-1.25a7.808 7.808 0 00-1.829-1A8.975 8.975 0 005.984 5.83c-2.533 2.536-3.33 6.436-1.962 9.764 1.022 2.487-.653 4.246-2.34 6.022-.599.63-1.199 1.259-1.682 1.925l7.62-6.815"/></svg>',
  codex: '<svg fill="#10A37F" fill-rule="evenodd" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg"><path d="M9.205 8.658v-2.26c0-.19.072-.333.238-.428l4.543-2.616c.619-.357 1.356-.523 2.117-.523 2.854 0 4.662 2.212 4.662 4.566 0 .167 0 .357-.024.547l-4.71-2.759a.797.797 0 00-.856 0l-5.97 3.473zm10.609 8.8V12.06c0-.333-.143-.57-.429-.737l-5.97-3.473 1.95-1.118a.433.433 0 01.476 0l4.543 2.617c1.309.76 2.189 2.378 2.189 3.948 0 1.808-1.07 3.473-2.76 4.163zM7.802 12.703l-1.95-1.142c-.167-.095-.239-.238-.239-.428V5.899c0-2.545 1.95-4.472 4.591-4.472 1 0 1.927.333 2.712.928L8.23 5.067c-.285.166-.428.404-.428.737v6.898zM12 15.128l-2.795-1.57v-3.33L12 8.658l2.795 1.57v3.33L12 15.128zm1.796 7.23c-1 0-1.927-.332-2.712-.927l4.686-2.712c.285-.166.428-.404.428-.737v-6.898l1.974 1.142c.167.095.238.238.238.428v5.233c0 2.545-1.974 4.472-4.614 4.472zm-5.637-5.303l-4.544-2.617c-1.308-.761-2.188-2.378-2.188-3.948A4.482 4.482 0 014.21 6.327v5.423c0 .333.143.571.428.738l5.947 3.449-1.95 1.118a.432.432 0 01-.476 0zm-.262 3.9c-2.688 0-4.662-2.021-4.662-4.519 0-.19.024-.38.047-.57l4.686 2.71c.286.167.571.167.856 0l5.97-3.448v2.26c0 .19-.07.333-.237.428l-4.543 2.616c-.619.357-1.356.523-2.117.523zm5.899 2.83a5.947 5.947 0 005.827-4.756C22.287 18.339 24 15.84 24 13.296c0-1.665-.713-3.282-1.998-4.448.119-.5.19-.999.19-1.498 0-3.401-2.759-5.947-5.946-5.947-.642 0-1.26.095-1.88.31A5.962 5.962 0 0010.205 0a5.947 5.947 0 00-5.827 4.757C1.713 5.447 0 7.945 0 10.49c0 1.666.713 3.283 1.998 4.448-.119.5-.19 1-.19 1.499 0 3.401 2.759 5.946 5.946 5.946.642 0 1.26-.095 1.88-.309a5.96 5.96 0 004.162 1.713z"/></svg>',
  kimi: '<svg fill="currentColor" fill-rule="evenodd" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg"><path d="M21.846 0a1.923 1.923 0 110 3.846H20.15a.226.226 0 01-.227-.226V1.923C19.923.861 20.784 0 21.846 0z"/><path d="M11.065 11.199l7.257-7.2c.137-.136.06-.41-.116-.41H14.3a.164.164 0 00-.117.051l-7.82 7.756c-.122.12-.302.013-.302-.179V3.82c0-.127-.083-.23-.185-.23H3.186c-.103 0-.186.103-.186.23V19.77c0 .128.083.23.186.23h2.69c.103 0 .186-.102.186-.23v-3.25c0-.069.025-.135.069-.178l2.424-2.406a.158.158 0 01.205-.023l6.484 4.772a7.677 7.677 0 003.453 1.283c.108.012.2-.095.2-.23v-3.06c0-.117-.07-.212-.164-.227a5.028 5.028 0 01-2.027-.807l-5.613-4.064c-.117-.078-.132-.279-.028-.381z"/></svg>',
  glm: '<svg fill="currentColor" fill-rule="evenodd" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg"><path d="M12.105 2L9.927 4.953H.653L2.83 2h9.276zM23.254 19.048L21.078 22h-9.242l2.174-2.952h9.244zM24 2L9.264 22H0L14.736 2H24z"/></svg>',
  minimax: '<svg fill="#E73562" fill-rule="evenodd" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg"><path d="M16.278 2c1.156 0 2.093.927 2.093 2.07v12.501a.74.74 0 00.744.709.74.74 0 00.743-.709V9.099a2.06 2.06 0 012.071-2.049A2.06 2.06 0 0124 9.1v6.561a.649.649 0 01-.652.645.649.649 0 01-.653-.645V9.1a.762.762 0 00-.766-.758.762.762 0 00-.766.758v7.472a2.037 2.037 0 01-2.048 2.026 2.037 2.037 0 01-2.048-2.026v-12.5a.785.785 0 00-.788-.753.785.785 0 00-.789.752l-.001 15.904A2.037 2.037 0 0113.441 22a2.037 2.037 0 01-2.048-2.026V18.04c0-.356.292-.645.652-.645.36 0 .652.289.652.645v1.934c0 .263.142.506.372.638.23.131.514.131.744 0a.734.734 0 00.372-.638V4.07c0-1.143.937-2.07 2.093-2.07zm-5.674 0c1.156 0 2.093.927 2.093 2.07v11.523a.648.648 0 01-.652.645.648.648 0 01-.652-.645V4.07a.785.785 0 00-.789-.78.785.785 0 00-.789.78v14.013a2.06 2.06 0 01-2.07 2.048 2.06 2.06 0 01-2.071-2.048V9.1a.762.762 0 00-.766-.758.762.762 0 00-.766.758v3.8a2.06 2.06 0 01-2.071 2.049A2.06 2.06 0 010 12.9v-1.378c0-.357.292-.646.652-.646.36 0 .653.29.653.646V12.9c0 .418.343.757.766.757s.766-.339.766-.757V9.099a2.06 2.06 0 012.07-2.048 2.06 2.06 0 012.071 2.048v8.984c0 .419.343.758.767.758.423 0 .766-.339.766-.758V4.07c0-1.143.937-2.07 2.093-2.07z"/></svg>',
};

const ST: Record<string, string> = { queued: '排队中', launching: '启动中', running: '编码中', reviewing: '复核中', merging: '合入中', waiting_human: '待裁决', cancel_uncertain: '待确认', ready_to_merge: '待合入', merged: '已合入', stopped: '已取消', failed: '异常' };
const ST_EN: Record<string, string> = { queued: 'Queued', launching: 'Starting', running: 'Coding', reviewing: 'Review', merging: 'Merging', waiting_human: 'Needs you', cancel_uncertain: 'Unconfirmed', ready_to_merge: 'Ready', merged: 'Merged', stopped: 'Stopped', failed: 'Failed' };
export type Lang = 'zh' | 'en';
const DICT: Record<Lang, Record<string, string>> = {
  zh: {
    navOverview: '总览', navFeed: '战报', navScore: '评分', navPolicy: '策略', refresh: '立即对账刷新',
    parallel: '并行中', readyMerge: '待合入', compacts: '对话压缩', repoFallback: '当前仓库',
    emptyTickets: '当前尚无工单。', noActive: '当前无活跃或今日合入任务；已过本地自然日 0 点，已自动折叠', histTail: '项历史记录，勾选上方开关可查看。',
    feedFold: '已过本地自然日 0 点，已自动折叠', feedFoldTail: '条历史流水，勾选「显示历史」可查看。', feedEmpty: '暂无符合条件的流水记录。',
    digestEmpty: '当前筛选下暂无交付纪要。', waterfall: '任务瀑布流', digest: '交付纪要', stream: '时间轴',
    showHist: '显示历史已合入 / 已取消', activeToday: '活跃与今日任务', allTasks: '全部任务（含历史）',
    scoreEmpty: '这一天还没有模型样本。', scoreLeadEmpty: '暂无最近 7 日模型实绩样本，派发任务完成后自动聚合成绩。',
    hostAll: '全部', hostLocal: '本机', byVersion: '按版本', byExec: '按执行器汇总', fromConfig: '来自配置默认',
    close: '关闭', docLoading: '读取中…', docFail: '预览失败', docTrunc: '（已截断至 16KB）',
    ctx: '上下文', compactWord: '压缩', times: '次', guardTitle: '主会话防偏移护航',
    filterAll: '全部', filterWarn: '卡点与异常', filterActive: '进行中', filterDone: '已合入',
    policyEmpty: '尚未配置执行器。', whoCodes: '谁来写代码', whoReviews: '谁来独立把关', policyTitle: '自动运行与防偏移约定',
    feedSub: '条流水', cum: '累计',
  },
  en: {
    navOverview: 'Overview', navFeed: 'Feed', navScore: 'Scores', navPolicy: 'Policy', refresh: 'Refresh now',
    parallel: 'In flight', readyMerge: 'Ready', compacts: 'Compactions', repoFallback: 'This repo',
    emptyTickets: 'No tickets yet.', noActive: 'Nothing active today. Past local midnight, folded', histTail: 'older rows. Use the switch above to show them.',
    feedFold: 'Past local midnight, folded', feedFoldTail: 'older events. Turn on history to show them.', feedEmpty: 'No events match.',
    digestEmpty: 'No delivery notes for this filter.', waterfall: 'Delivery stream', digest: 'Digest', stream: 'Full stream',
    showHist: 'Show merged / stopped history', activeToday: 'Active and today', allTasks: 'All tasks (with history)',
    scoreEmpty: 'No model samples this day.', scoreLeadEmpty: 'No model samples in the last 7 days. Scores appear after dispatches finish.',
    hostAll: 'All', hostLocal: 'Local', byVersion: 'By version', byExec: 'By executor', fromConfig: 'Config default',
    close: 'Close', docLoading: 'Loading…', docFail: 'Preview failed', docTrunc: '(truncated at 16KB)',
    ctx: 'Context', compactWord: 'compactions', times: '', guardTitle: 'Session guard',
    filterAll: 'All', filterWarn: 'Blockers', filterActive: 'Active', filterDone: 'Merged',
    policyEmpty: 'No executors configured.', whoCodes: 'Who writes', whoReviews: 'Who reviews', policyTitle: 'Autopilot and guardrails',
    feedSub: 'events', cum: 'total',
  },
};

export type Translate = (key: string) => string;
export const translate = (lang: Lang, key: string): string => DICT[lang][key] ?? DICT.zh[key] ?? key;
const TERM_FALLBACK = { autopilot: '自动推进', report: '战报', capsules: '经验规则', sparks: '灵感匣', counsel: '虎符参谋', runbook: '值守手册' };
export function uiTerms(s: Snap): typeof TERM_FALLBACK {
  const out = { ...TERM_FALLBACK };
  for (const key of Object.keys(out) as Array<keyof typeof TERM_FALLBACK>) {
    const value = s.terms?.[key];
    if (typeof value === 'string' && value.trim()) out[key] = value.trim();
  }
  return out;
}
export const stLabel = (state: string | null | undefined, lang: Lang): string =>
  state ? ((lang === 'en' ? ST_EN[state] : ST[state]) ?? state) : '';
export const TRACK: Record<TrackerKind, string> = { auto: '自动自适应', gitlab: 'GitLab (glab)', github: 'GitHub (gh)', local: '纯本地 Git' };
export const MODE: Record<ReviewMode, string> = { standard: '标准双轴异族复核', matt: '标准双轴异族复核', single: '单路异族复核', dual: '双路并行复核', none: '跳过复核' };
const PCT: Record<string, number> = { queued: 10, launching: 22, running: 48, reviewing: 72, merging: 88, waiting_human: 60, cancel_uncertain: 60, ready_to_merge: 92, merged: 100, stopped: 100, failed: 100 };
export const ACTIVE = new Set(['queued', 'launching', 'running', 'reviewing', 'merging']);
const FLYING_EXEC = new Set(['launching', 'running', 'reviewing']);
export const HOLD = new Set(['waiting_human', 'cancel_uncertain']);
const STEPS = ['变更记录', '构建', '上线', '冒烟'] as const;
export const HOT = new Set(['launching', 'running', 'reviewing', 'merging']);
const SHA40 = /\b[0-9a-f]{40}\b/gi;
const TITLE_PFX = /^(?:[A-Z0-9]{1,6}(?:-[A-Z0-9]{1,10})+)(?:\s*·\s*|\s+)(?=\S)/;
const TRACK_RANK: Record<string, number> = { merged: 7, merging: 6, ready_to_merge: 5, reviewing: 4, running: 4, launching: 4, queued: 3, waiting_human: 2, cancel_uncertain: 1, failed: 0, stopped: 0 };
const ESC: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

export const esc = (v: unknown): string => String(v ?? '').replace(/[&<>"']/g, (c: string) => ESC[c] ?? c);
export const clean = (v: unknown): string => esc(String(v ?? '').replace(SHA40, '').replace(/[ \t]{2,}/g, ' ').trim());
export const rawTitle = (v: unknown): string => { const s = String(v ?? '').trim(); return s.replace(TITLE_PFX, '').replace(/^(?:·|-)\s*/, '').trim() || s; };
const hostKey = (h?: string | null): string => (!h || h === 'local' ? 'local' : h);
export const hostTxt = (h?: string | null): string => (hostKey(h) === 'local' ? '本机' : String(h));
export const clamp = (n: number): number => Math.max(0, Math.min(100, n));
export const num0 = (v: unknown, fallback = 0): number => (typeof v === 'number' && Number.isFinite(v) ? Math.max(0, Math.floor(v)) : fallback);
export const num = (n: number): string => { const r = Math.round(n * 10) / 10; return Number.isInteger(r) ? String(r) : r.toFixed(1); };
const fmtK = (n: number): string => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));
const fmtTok = (n: number): string => {
  if (!Number.isFinite(n) || n < 1000) return String(Math.max(0, Math.round(n || 0)));
  const k = Math.round((n / 1000) * 10) / 10;
  return Number.isInteger(k) ? `${k}k` : `${k.toFixed(1)}k`;
};
const fmtBytes = (b: number): string => (b >= 1048576 ? `${(b / 1048576).toFixed(1)} MB` : `${(b / 1024).toFixed(1)} KB`);

export function dur(sec?: number | null): string {
  if (sec == null || !Number.isFinite(sec) || sec < 0) return '—';
  const t = Math.floor(sec), h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), s = t % 60;
  return h ? `${h} 小时 ${m} 分` : m ? `${m} 分 ${s} 秒` : `${s} 秒`;
}
export const durMs = (ms?: number | null): string => (ms != null && Number.isFinite(ms) ? dur(ms / 1000) : '—');
export function clock(ts: string): string {
  const ms = Date.parse(ts);
  if (!Number.isFinite(ms)) return '--:--';
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}
const localTodayStartMs = (nowMs = Date.now()): number => { const d = new Date(nowMs); return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime(); };
export const isArchivedRow = (r: Row, nowMs = Date.now()): boolean => {
  if (r.state !== 'merged') return r.state === 'stopped';
  if (Date.parse(r.updatedAt ?? '') >= localTodayStartMs(nowMs)) return false;
  return true;
};
export const resetTxt = (hours?: number | null): string => (hours == null || !Number.isFinite(hours) || hours < 0 ? '' : hours < 24 ? `${Math.max(1, Math.round(hours))} 小时后重置` : `${Math.max(1, Math.round(hours / 24))} 天后重置`);
function brandOf(name: string): Brand | null {
  const s = name.toLowerCase();
  if (s.includes('claude') || s.includes('anthropic')) return 'claude';
  if (s.includes('gemini') || s.includes('google')) return 'gemini';
  if (s.includes('grok')) return 'grok';
  if (s.includes('codex') || s.includes('gpt') || s.includes('openai')) return 'codex';
  return s.includes('kimi') ? 'kimi' : (s.includes('glm') || s.includes('zhipu')) ? 'glm' : s.includes('minimax') ? 'minimax' : null;
}
export const mark = (name: string): string => {
  const trimmed = name.trim(), b = trimmed ? brandOf(trimmed) : null;
  return b ? `<span class="mark mark-${b}" aria-hidden="true">${LOGOS[b]}</span>` : (trimmed ? `<span class="mark mark-fb">${esc(trimmed.slice(0, 1).toUpperCase())}</span>` : '');
};
export function taskVisualClass(r: Row): string {
  if (r.state === 'merged') return 'anim-merged';
  if (r.state === 'reviewing') return 'anim-reviewing';
  if (HOLD.has(r.state) || r.state === 'failed' || r.state === 'ready_to_merge') return 'anim-gate';
  return HOT.has(r.state) ? `anim-coding-${r.host === 'local' ? 'local' : 'remote'}` : '';
}
export function taskEffectsHTML(r: Row): string {
  if (r.state === 'merged') return '<span class="seal-he" aria-hidden="true">合</span>';
  if (r.state === 'reviewing') return '<span class="review-scanner" aria-hidden="true"></span>';
  return HOT.has(r.state) ? `<span class="coding-beam ${r.host === 'local' ? 'is-local-beam' : ''}" aria-hidden="true"></span>` : '';
}
export const safeHttpUrl = (raw: string | null | undefined): string | null => {
  if (!raw || typeof raw !== 'string') return null;
  try { const u = new URL(raw); return u.protocol === 'https:' || u.protocol === 'http:' ? u.href : null; } catch { return null; }
};
const evsOf = (list?: Ev[]): string => (!Array.isArray(list) || !list.length ? '' : list.slice(-4).map((e) => `${e.event_type ?? ''} ${e.summary ?? ''}`.trim()).filter(Boolean).join(' · '));
function rowOf(t: Ticket, fallbackTarget: string): Row | null {
  if (typeof t.id !== 'string' || !t.id) return null;
  const state = t.state || 'queued';
  const pctRaw = typeof t.progress_pct === 'number' && Number.isFinite(t.progress_pct) ? t.progress_pct : (PCT[state] ?? 0);
  return {
    id: t.id, title: t.title || t.id, state, wave: num0(t.wave, 1) || 1, host: hostKey(t.host), executor: typeof t.executor === 'string' ? t.executor : '', mv: t.model_version ?? null, th: t.thinking ?? null,
    liveActivity: t.live_activity ?? '', pct: clamp(pctRaw), branch: t.branch ?? '', target: t.target_branch || fallbackTarget, mr: t.mr_url || null, iid: t.mr_iid ?? null,
    elapsed: typeof t.elapsed_s === 'number' && Number.isFinite(t.elapsed_s) ? t.elapsed_s : null,
    streamId: typeof t.stream_id === 'string' && t.stream_id.trim() ? t.stream_id : 'default',
    dependsOn: Array.isArray(t.depends_on) ? t.depends_on.filter((id) => typeof id === 'string') : [],
    blockedBy: Array.isArray(t.blocked_by) ? t.blocked_by.filter((id) => typeof id === 'string') : [],
    events: evsOf(t.events), updatedAt: t.updated_at ?? null, gate: t.merge_gate ?? null,
  };
}
export function rowsOf(s: Snap, includeHistory = false): Row[] {
  const target = s.target_branch ?? '';
  const out: Row[] = [];
  const seen = new Set<string>();
  for (const t of [...(s.flying ?? []), ...(s.ready ?? []), ...(s.done ?? []), ...(includeHistory ? (s.history_done ?? []) : [])]) {
    const r = rowOf(t, target);
    if (!r || seen.has(r.id)) continue;
    seen.add(r.id);
    out.push(r);
  }
  return out;
}
export function planMemberIds(s: Snap): Set<string> | null {
  const listed = (s.plan?.ticket_ids ?? []).map((id) => String(id).trim()).filter(Boolean);
  if (listed.length) return new Set(listed);
  if (s.plan_scope?.scoped && s.plan_scope.member_ids?.length) return new Set(s.plan_scope.member_ids);
  return null;
}
export function scopeRows(s: Snap, showHistory: boolean): Row[] {
  const rows = rowsOf(s, showHistory);
  const ids = planMemberIds(s);
  return !showHistory && ids ? rows.filter((row) => ids.has(row.id)) : rows;
}
export function canvasRows(s: Snap, showHistory: boolean): Row[] {
  return scopeRows(s, showHistory);
}
export function progressRows(s: Snap, showHistory: boolean): Row[] {
  const rows = rowsOf(s, showHistory), ids = planMemberIds(s);
  if (showHistory || !ids) return rows;
  return rows.filter((row) => ids.has(row.id) || (row.state !== 'merged' && row.state !== 'stopped'));
}
export function historyTicketCount(s: Snap): number {
  const reported = s.plan_scope?.history;
  if (s.plan_scope?.scoped && reported) return num0(reported.done_outside) + num0(reported.live_outside);
  const ids = planMemberIds(s);
  const all = rowsOf(s, true);
  if (!ids) return (s.history_done ?? []).length;
  return all.filter((row) => !ids.has(row.id)).length;
}
type TrackView = { rep: Row; attempts: number; history: Array<{ id: string; state: string; title: string }> };
const rowKeyOf = (r: Row): string => r.iid != null ? `s:${r.streamId}:mr:${r.iid}` : (r.branch.trim() ? `s:${r.streamId}:h:${r.host || 'local'}:w${r.wave}:br:${r.branch.trim()}` : `id:${r.id}`);
function tracksOf(s: Snap, rows: Row[]): TrackView[] {
  const byActive = new Map<string, TrackSummary>();
  for (const t of s.tracks ?? []) if (t?.active_id) byActive.set(t.active_id, t);
  const groups = new Map<string, Row[]>();
  for (const r of rows) { const k = rowKeyOf(r), list = groups.get(k) ?? []; list.push(r); groups.set(k, list); }
  const out: TrackView[] = [];
  for (const list of groups.values()) {
    const sorted = [...list].sort((a, b) => (TRACK_RANK[b.state] ?? 0) - (TRACK_RANK[a.state] ?? 0) || (b.pct - a.pct) || b.id.localeCompare(a.id));
    const rep = sorted[0]!, meta = byActive.get(rep.id);
    if (meta?.merge_gate && !rep.gate) rep.gate = meta.merge_gate;
    if (meta?.model_version && !rep.mv) rep.mv = meta.model_version;
    if (meta?.thinking && !rep.th) rep.th = meta.thinking;
    const history = meta?.history?.length ? meta.history : sorted.slice(1).map((x) => ({ id: x.id, state: x.state, title: x.title }));
    out.push({ rep, attempts: meta?.attempts ?? Math.max(list.length, history.length + 1), history });
  }
  return out;
}
export function poolFor(id: string, tel: Telemetry | null, poolMap?: Record<string, string>): Pool | null {
  if (!tel?.pools) return null;
  const target = poolMap?.[id] ?? id;
  if (tel.pools[target]) return tel.pools[target]!;
  const lo = target.toLowerCase();
  for (const [k, p] of Object.entries(tel.pools)) {
    if (k.toLowerCase() === lo || p.pool.toLowerCase() === lo) return p;
  }
  return null;
}
export const canonExecBadge = (exec: string): string => exec.trim();
export const execPill = (exec: string, mv?: string | null, th?: string | null): string => {
  const base = mv || exec || '未分配';
  return th ? `${base} · ${th}` : base;
};
export function visibleBulletinsOf(s: Snap, rows: Row[], showDone: boolean, nowMs = Date.now()): { allB: Bulletin[]; visibleB: Bulletin[]; hiddenFeedCount: number } {
  const allB = [...(s.bulletin ?? [])].sort((a, b) => b.seq - a.seq);
  const rowById = new Map(rows.map((r) => [r.id, r]));
  const todayMs = localTodayStartMs(nowMs);
  const archivedTicketIds = new Set(rows.filter((r) => isArchivedRow(r, nowMs)).map((r) => r.id));
  const isArchivedBulletin = (b: Bulletin, r?: Row): boolean => {
    if (r) return archivedTicketIds.has(r.id);
    const ts = Date.parse(b.ts);
    return !Number.isFinite(ts) || ts < todayMs;
  };
  const hiddenFeedCount = allB.filter((b) => isArchivedBulletin(b, rowById.get(b.ticket_id))).length;
  const visibleB = showDone ? allB : allB.filter((b) => !isArchivedBulletin(b, rowById.get(b.ticket_id)));
  return { allB, visibleB, hiddenFeedCount };
}
function bulletinTotalOf(s: Snap): number {
  return typeof s.bulletin_total === 'number' && Number.isFinite(s.bulletin_total) ? Math.max(0, Math.floor(s.bulletin_total)) : (s.bulletin ?? []).length;
}
export function bulletinTodayOf(s: Snap): number {
  if (typeof s.today_events_count === 'number' && Number.isFinite(s.today_events_count)) return Math.max(0, Math.floor(s.today_events_count));
  if (typeof s.bulletin_today === 'number' && Number.isFinite(s.bulletin_today)) return Math.max(0, Math.floor(s.bulletin_today));
  const start = localTodayStartMs();
  return (s.bulletin ?? []).filter((b) => { const ms = Date.parse(b.ts); return Number.isFinite(ms) && ms >= start; }).length;
}
export function todayWorkloadHTML(s: Snap, rows: Row[], lang: Lang): string {
  const workload = s.today_workload, nowMs = Date.now(), start = localTodayStartMs(nowMs);
  const liveDay = (s.scorecard_by_host?.all ?? s.scorecard)?.find((day) => day.live);
  const modelEvents = (s.bulletin ?? []).filter((b) => (b.role === 'impl' || b.role === 'review') && Date.parse(b.ts) >= start);
  const knownDispatches = new Set(modelEvents.flatMap((b) => b.dispatch_id ? [b.dispatch_id] : [])).size;
  const usage = sumBulletinUsage(modelEvents);
  const merged = num0(workload?.merged_tickets, rows.filter((r) => r.state === 'merged' && !isArchivedRow(r, nowMs)).length);
  const dispatches = num0(workload?.dispatches, Math.max(num0(liveDay?.runs), knownDispatches));
  const inT = num0(workload?.input_tokens, usage.inT ?? 0), outT = num0(workload?.output_tokens, usage.outT ?? 0);
  const [title, mergedLabel, dispatchLabel, inLabel, outLabel] = lang === 'zh'
    ? ['今日工作量', '已合', '模型调用', 'Token 入', '出']
    : ['Today’s workload', 'Merged', 'Model calls', 'Tokens in', 'out'];
  return `<div class="workload"><strong>${esc(title)}</strong><span>${esc(`${mergedLabel} ${merged}`)}</span><span>${esc(`${dispatchLabel} ${dispatches}`)}</span><span>${esc(`${inLabel} ${inT.toLocaleString(lang)} / ${outLabel} ${outT.toLocaleString(lang)}`)}</span></div>`;
}
function trackerBindingHTML(s: Snap, lang: Lang, canLink?: boolean): string {
  const binding = s.plan?.tracker_binding;
  if (!binding) return '';
  if (binding.mode === 'local_only' || binding.kind === 'local') return `<span class="ov-branch">${lang === 'zh' ? '仅本地' : 'Local only'}</span>`;
  const kind = binding.kind || s.detected_tracker?.kind;
  const tracker = kind === 'github' ? 'GitHub' : kind === 'gitlab' ? 'GitLab' : kind;
  const label = [tracker, binding.project || s.detected_tracker?.project, binding.milestone && `Milestone ${binding.milestone}`].filter(Boolean).join(' · ');
  const url = canLink ? safeHttpUrl(binding.milestone_url) : null;
  if (!label) return '';
  return url
    ? `<button type="button" class="ov-chip" data-act="link" data-url="${esc(url)}">${esc(label)}</button>`
    : `<span class="ov-branch">${esc(label)}</span>`;
}
export function contextBand(guard: Guard, comp: number, ctxTok: number | null): { level: 'ok' | 'warn' | 'critical'; ceiling: number; pct: number } {
  const ceiling = num0(guard.context_ceiling, 0) || num0(guard.observed_compact_tokens, 0) || 512000;
  const ratio = ctxTok && ceiling > 0 ? ctxTok / ceiling : 0;
  const limit = num0(guard.compaction_warn_count, 6);
  const fallback: 'ok' | 'warn' | 'critical' = ratio >= 0.90 || comp >= limit ? 'critical' : ratio >= 0.70 ? 'warn' : 'ok';
  const level = guard.context_level === 'ok' || guard.context_level === 'warn' || guard.context_level === 'critical' ? guard.context_level : fallback;
  return { level, ceiling, pct: ctxTok && ceiling > 0 ? Math.min(100, Math.round(ratio * 100)) : 0 };
}
function waterLine(ctxTok: number | null, ceiling: number, pct: number, comp: number, lang: Lang, t: Translate): string {
  const ctx = ctxTok ? `${fmtTok(ctxTok)} / ~${fmtTok(ceiling)} (${pct}%)` : `— / ~${fmtTok(ceiling)}`;
  return lang === 'en' ? `${t('ctx')} ${ctx} · ${comp} ${t('compactWord')}` : `${t('ctx')} ${ctx} · ${t('compactWord')} ${comp} ${t('times')}`;
}

export function elapsedHtml(sec: number | null | undefined, ticking: boolean): string {
  const text = esc(dur(sec));
  if (!ticking || sec == null || !Number.isFinite(sec)) return text;
  const n = Math.max(0, Math.floor(sec));
  return `<span class="tick-elapsed" data-elapsed="${n}">${text}</span>`;
}

function parseCardOptions(c: Card): string[] {
  if (c.options_json) {
    try { const arr = JSON.parse(c.options_json) as unknown; if (Array.isArray(arr)) return arr.map(String).filter(Boolean); } catch {}
  }
  return [];
}

const REL_BADGE: Record<string, { text: string; cls: 'ok' | 'warn' | 'err' | 'accent' | 'muted' }> = {
  idle: { text: '未开始', cls: 'muted' },
  preparing: { text: '准备中', cls: 'warn' },
  ready: { text: '已就绪', cls: 'ok' },
  releasing: { text: '发布中', cls: 'accent' },
  released: { text: '已发布', cls: 'ok' },
  blocked: { text: '已阻塞', cls: 'err' },
};

function releaseHTML(rel: Release | null | undefined, showRel: boolean): string {
  if (!rel) return '';
  const st = typeof rel.stage === 'number' ? Math.max(0, Math.min(3, rel.stage)) : 0;
  const curV = rel.current_version || rel.prod_version || '';
  const nxtV = rel.next_version || rel.target_version || '';
  const ver = [curV, nxtV].filter(Boolean).join(' → ');
  const badge = rel.readiness && REL_BADGE[rel.readiness] ? REL_BADGE[rel.readiness]! : null;
  const stTxt = clean(rel.status_text || badge?.text || STEPS[st]);
  const pillHtml = badge ? `<span class="st-pill ${badge.cls}">${esc(badge.text)}</span>` : '';
  const sumHtml = rel.summary ? `<div class="rel-sum">${clean(rel.summary)}</div>` : '';
  const customChecks = Array.isArray(rel.checklist) && rel.checklist.length
    ? rel.checklist.map((item) => `<span class="rel-step ${item.status === 'pending' ? '' : esc(item.status)}">${clean(item.label)}</span>`).join('')
    : (() => {
        const flags = [rel.changelog_ready, rel.build_pass, rel.prod_live, rel.smoke_pass];
        return STEPS.map((lb, i) => {
          const f = flags[i];
          const cls = f === true ? 'done' : f === false && i < st ? 'bad' : i === st ? 'now' : '';
          return `<span class="rel-step ${cls}">${lb}</span>`;
        }).join('');
      })();
  return `<div class="rel-strip"><button type="button" class="rel-btn" data-act="rel"><span class="rel-l"><b>发版态势</b>${ver ? ` · <code>${esc(ver)}</code>` : ''}${pillHtml}</span><span style="color:var(--muted)">${badge ? '' : `${stTxt} `}${showRel ? '▴' : '▸'}</span></button>${sumHtml}<div class="acc ${showRel ? 'open' : ''}"><div class="acc-in"><div class="rel-steps">${customChecks}</div></div></div></div>`;
}

export function mrPreviewHTML(r: Row, mr: MrDetail | null | undefined, filesOpen: boolean): string {
  if (!mr) return '';
  const mrBadgeCls = mr.state === 'merged' ? 'ok' : mr.state === 'closed' ? 'err' : 'accent';
  const mrStateTxt = mr.state === 'merged' ? '已合并' : mr.state === 'closed' ? '已关闭' : '开放中';
  const ciCls = mr.ci_state === 'success' ? 'ok' : mr.ci_state === 'failed' ? 'err' : (mr.ci_state === 'running' || mr.ci_state === 'pending') ? 'warn' : 'muted';
  const jobsHtml = (mr.jobs ?? []).slice(0, 6).map((j) => {
    const jc = j.status === 'success' || j.status === 'passed' ? 'ok' : j.status === 'failed' ? 'err' : j.status === 'running' ? 'warn' : 'muted';
    return `<span class="mr-job ${jc}">${esc(j.name)} · ${esc(j.status)}</span>`;
  }).join('');
  const files = mr.files ?? [];
  const filesHtml = files.slice(0, 12).map((f) => `<div class="mr-file"><span class="mr-fpath">${esc(f.path)}</span><span class="mr-fstat">${f.added ? `<em>+${esc(f.added)}</em>` : ''}${f.removed ? `<del>-${esc(f.removed)}</del>` : ''}</span></div>`).join('');
  const desc = (mr.description ?? '').trim().slice(0, 240);
  return `<div class="mr-preview">
    <div class="mr-pv-hd"><span><span class="st-pill ${mrBadgeCls}">${esc(mrStateTxt)}</span> <b>!${esc(mr.iid)}</b> ${clean(mr.title)}</span><span class="st-pill ${ciCls}">CI: ${esc(mr.ci_state || '未知')}</span></div>
    <div class="mr-pv-meta"><code>${esc(mr.source_branch)} → ${esc(mr.target_branch)}</code><span>+${num0(mr.additions)} / -${num0(mr.deletions)} · ${files.length} 个文件</span></div>
    ${desc ? `<div class="mr-pv-desc">${clean(desc)}${(mr.description ?? '').length > 240 ? '…' : ''}</div>` : ''}
    ${jobsHtml ? `<div class="mr-jobs">${jobsHtml}</div>` : ''}
    ${files.length ? `<div><button type="button" class="text-link" data-act="mr-files" data-id="${esc(r.id)}">${filesOpen ? '收起改动文件 ▴' : `展开改动文件 (${files.length}) ▸`}</button><div class="acc ${filesOpen ? 'open' : ''}"><div class="acc-in"><div class="mr-files">${filesHtml}${files.length > 12 ? `<div class="mr-more">其余 ${files.length - 12} 个文件请外跳查看</div>` : ''}</div></div></div></div>` : ''}
  </div>`;
}

export function tokenPair(inT?: number | null, outT?: number | null): string | null {
  if (inT == null && outT == null) return null;
  return `入 ${inT != null ? fmtK(inT) : '—'} / 出 ${outT != null ? fmtK(outT) : '—'}`;
}

function ledgerBoxHTML(opts: { role?: string | null; isEngine?: boolean; actionType?: string; durMs?: number | null; inT?: number | null; outT?: number | null; cacheT?: number | null; trace?: string; receipt?: string }): string {
  const tok = tokenPair(opts.inT, opts.outT);
  const isModelWithTok = !opts.isEngine && (opts.role === 'impl' || opts.role === 'review') && tok !== null;
  const cachePct = opts.inT && opts.cacheT != null && opts.inT > 0 ? `${Math.min(100, Math.round((100 * opts.cacheT) / opts.inT))}%` : '—';
  const grid = isModelWithTok
    ? `<div class="lg-cell"><span>耗时</span><b>${esc(durMs(opts.durMs))}</b></div><div class="lg-cell"><span>模型 Token</span><b>${esc(tok)}</b></div><div class="lg-cell"><span>缓存命中</span><b>${esc(cachePct)}</b></div>`
    : `<div class="lg-cell"><span>耗时</span><b>${esc(durMs(opts.durMs))}</b></div><div class="lg-cell"><span>动作</span><b class="ok">${esc(opts.actionType || '引擎动作')}</b></div>`;
  return `<div class="ledger-panel"><div class="ledger-grid ${isModelWithTok ? '' : 'two'}">${grid}</div><div class="lg-trace">${opts.trace ? `<div>溯源：<code>${esc(opts.trace)}</code></div>` : ''}${opts.receipt ? `<div class="lg-receipt">回执：${clean(opts.receipt)}</div>` : ''}</div></div>`;
}

export function fmtAgo(sec?: number | null): string {
  if (sec == null || !Number.isFinite(sec) || sec < 0) return '—';
  const s = Math.floor(sec), m = Math.floor(s / 60), h = Math.floor(m / 60);
  return s < 60 ? '刚刚' : m < 60 ? `${m} 分钟前` : h < 24 ? `${h} 小时前` : `${Math.floor(h / 24)} 天前`;
}

function handoffMeta(ho?: HandoffCompass | null): { label: string; cls: 'ok' | 'warn' | 'err' | 'muted' } {
  const hasOtherSlots = Boolean(ho?.slots?.length);
  const d = ho?.diagnostic ?? ho?.freshness;
  if (d === 'bad_header') return { label: '首行格式异常', cls: 'warn' };
  if (d === 'worktree_skipped') return { label: 'Worktree 已跳过', cls: 'muted' };
  if (d === 'unsafe') return { label: '路径受阻', cls: 'err' };
  if (d === 'other_window') return { label: '本窗待建档', cls: 'warn' };
  if (d === 'over_budget') return { label: '超限需瘦身', cls: 'warn' };
  if (d === 'stale') return { label: '已陈旧', cls: 'warn' };
  if (d === 'due') return { label: ho?.pending_refresh ? '等待写入' : '本窗待刷新', cls: 'warn' };
  if (ho?.freshness === 'fresh' || ho?.freshness === 'warming') return { label: '本窗已建档', cls: 'ok' };
  return hasOtherSlots ? { label: '本窗待建档', cls: 'warn' } : { label: '无交接快照', cls: 'err' };
}

const MATRIX_STATES = [
  { cls: 'mx-ok', text: '已合', states: ['merged'] }, { cls: 'mx-ready', text: '待合', states: ['ready_to_merge', 'merging'] },
  { cls: 'mx-run', text: '进行', states: [...FLYING_EXEC] }, { cls: 'mx-warn', text: '待裁', states: [...HOLD] },
  { cls: 'mx-idle', text: '排队', states: ['queued'] }, { cls: 'mx-err', text: '异常', states: ['failed'] }, { cls: 'mx-cancel', text: '已取消', states: ['stopped'] },
];
const matrixIndex = new Map(MATRIX_STATES.flatMap((b, i) => b.states.map((state) => [state, i] as const)));

function matrixProgressHTML(scopeRows: Row[], label: string, archivedN: number, showDone: boolean, lang: Lang): string {
  const total = scopeRows.length;
  if (!total && archivedN <= 0) return '';
  const buckets = MATRIX_STATES.map(({ cls, text }) => ({ cls, text, n: 0 }));
  for (const r of scopeRows) buckets[matrixIndex.get(r.state) ?? 5]!.n += 1;
  const doneN = buckets[0]!.n, cancelN = buckets[6]!.n;
  const effTotal = total - cancelN;
  const pct = effTotal <= 0 ? (archivedN > 0 ? 100 : 0) : (doneN === effTotal ? 100 : Math.min(99, Math.round((100 * doneN) / effTotal)));
  let cellsHtml = '';
  if (total > 0 && total <= 200) {
    const sorted = [...scopeRows].sort((a, b) => ((matrixIndex.get(a.state) ?? 6) - (matrixIndex.get(b.state) ?? 6)) || ((Date.parse(b.updatedAt || '') || 0) - (Date.parse(a.updatedAt || '') || 0)) || a.id.localeCompare(b.id));
    cellsHtml = sorted.map((r) => {
      const cls = buckets[matrixIndex.get(r.state) ?? 4]!.cls;
      return `<button type="button" class="mx-cell ${cls}" data-act="focus-task" data-id="${esc(r.id)}" title="${esc(`${r.id} · ${rawTitle(r.title)} · ${r.executor || '未分配'} · ${stLabel(r.state, lang)}`)}"></button>`;
    }).join('');
  } else if (total > 200) {
    const alloc = buckets.map((b, i) => {
      const raw = (b.n * 100) / total;
      const base = Math.floor(raw);
      return { ...b, i, count: base, rem: raw - base };
    });
    let rem = 100 - alloc.reduce((s, a) => s + a.count, 0);
    for (const a of [...alloc].sort((x, y) => (y.rem - x.rem) || ((y.n > 0 ? 1 : 0) - (x.n > 0 ? 1 : 0)) || (x.i - y.i))) {
      if (rem <= 0) break;
      alloc[a.i]!.count += 1;
      rem -= 1;
    }
    cellsHtml = alloc.flatMap((a) => Array.from({ length: a.count }, () => `<span class="mx-cell ${a.cls}" title="${esc(`${a.text} ${a.n}/${total}`)}"></span>`)).join('');
  }
  const legendHtml = buckets.filter((b) => b.n > 0).map((b) => `<span class="mx-lg"><span class="mx-dot ${b.cls}"></span>${esc(b.text)} ${b.n}</span>`).join('');
  const doneToggle = archivedN > 0
    ? `<div class="mx-foot"><button type="button" class="done-toggle ${showDone ? 'on' : ''}" data-act="toggle-done" aria-pressed="${showDone ? 'true' : 'false'}"><span class="chk-box">${showDone ? '✓' : ''}</span><span>显示历史已合入 / 已取消 (${archivedN})</span></button></div>`
    : '';
  const subTxt = total > 0
    ? `${label} · 已合 ${doneN} / ${effTotal}${cancelN > 0 ? `（另含 ${cancelN} 项已取消）` : ''}${total > 200 ? '（百格归一）' : ''}`
    : `${label} · 当前无活跃或今日任务`;
  return `<div class="mx-box"><div class="mx-hd"><div class="mx-pct-wrap"><span class="mx-pct ${pct === 100 ? 'done' : ''}">${pct}%</span><span class="mx-sub">${esc(subTxt)}</span></div><div class="mx-legend">${legendHtml}</div></div>${cellsHtml ? `<div class="mx-grid" role="group" aria-label="${esc(`${label}状态点阵`)}">${cellsHtml}</div>` : ''}${doneToggle}</div>`;
}

type OverviewOptions = {
  lang: Lang; t: Translate; showDone: boolean; guardPinned: boolean | null; debtOpen: boolean;
  briefOpen: boolean; showRel: boolean; openTasks: ReadonlySet<string>; connLost?: boolean; canLink?: boolean;
  docButtons: string; todayLabel: string; controls: string; panorama: string | null; runtime?: string; routes?: string; selectedDetail?: string;
  workloadOpen?: boolean; parkedOpen?: boolean;
  streamId: string | null; taskDetailHTML: (r: Row) => string;
};
export function overviewHTML(s: Snap, rows: Row[], opts: OverviewOptions): string {
  const { lang, t, showDone, guardPinned, debtOpen, briefOpen, showRel, openTasks, docButtons, taskDetailHTML } = opts;
  const tracks = tracksOf(s, rows);
  const allRepRows = tracks.map((tr) => tr.rep);
  const guard = s.guard ?? {}, ho = guard.handoff ?? null;
  const comp = num0(guard.compactions), reanch = num0(guard.reanchors), priorDebt = num0(guard.prior_debt);
  const debtItems = Array.isArray(guard.prior_debt_items) ? guard.prior_debt_items : [];
  const debtIds = Array.isArray(guard.prior_debt_ids) ? guard.prior_debt_ids.map(String) : [];
  const stateBytes = num0(guard.state_md_bytes);
  const ctxTok = typeof guard.context_tokens === 'number' && guard.context_tokens > 0 ? guard.context_tokens : null;
  const band = contextBand(guard, comp, ctxTok);
  const highRisk = priorDebt > 0 || band.level === 'critical';
  const guardOpen = guardPinned ?? highRisk;

  const activeTracks = tracks.filter((x) => ACTIVE.has(x.rep.state)).length;
  const readyTracks = tracks.filter((x) => x.rep.state === 'ready_to_merge').length;
  const mergedTracks = tracks.filter((x) => x.rep.state === 'merged').length;
  const cards = s.cards ?? [];

  const note = cards.length > 0
    ? `共 ${tracks.length} 条推进线（进行 ${activeTracks} · 已合 ${mergedTracks}）；目前有 ${cards.length} 项需要你在主对话拍板，其余后台照常推进。`
    : activeTracks > 0 || readyTracks > 0
      ? `后台正并行推进 ${activeTracks} 项、待合入 ${readyTracks} 项（累计已合 ${mergedTracks}/${tracks.length}），主会话可随时无缝换窗接棒。`
      : '';

  const debtDetailBody = debtItems.length
    ? debtItems.map((it) => `<button type="button" class="debt-item-btn" data-act="focus-task" data-id="${esc(it.id)}"><span>${esc(it.id)} · ${clean(rawTitle(it.title || it.id))}</span><span class="debt-st">${esc(it.substate || stLabel(it.state, lang))} ↗</span></button>`).join('')
    : `未收口票号：<b>${esc(debtIds.join('、'))}</b>`;
  const debtHtml = priorDebt > 0
    ? `<div><button type="button" class="debt-btn" data-act="debt" aria-expanded="${debtOpen ? 'true' : 'false'}"><span class="guard-k">前轮欠账校验</span><span class="guard-v warn">前轮尚余 ${priorDebt} 项 · ${debtOpen ? '收起' : '展开查看'}</span></button><div class="acc ${debtOpen ? 'open' : ''}"><div class="acc-in"><div class="debt-detail">${debtDetailBody}</div></div></div></div>`
    : `<div class="guard-row"><span class="guard-k">前轮欠账校验</span><span class="guard-v ok">${allRepRows.length > 0 ? '前轮已清零 ✓' : '无前轮欠账 ✓'}</span></div>`;

  const hm = handoffMeta(ho);
  const hoMax = num0(ho?.max_bytes, 4096), hoBytes = num0(ho?.bytes), hoDelta = num0(ho?.delta_bytes, 409600), hoSinceB = num0(ho?.bytes_since);
  const hoTurnsTxt = typeof ho?.turns_since === 'number' && Number.isFinite(ho.turns_since) ? `已推进 ${num0(ho.turns_since)} 轮` : '轮次未知';
  const hoFill = ho?.exists ? Math.min(100, Math.round((100 * hoSinceB) / Math.max(1, hoDelta))) : 0;
  const slotsNote = (ho?.slots?.length ?? 0) > 1 ? ` · ${ho!.slots!.length} 窗并行槽位 (${ho!.slots!.slice(0, 3).map((sl) => esc(sl.owner)).join('、')})` : '';
  const adoptSlot = ho?.slots?.[0];
  const adoptOwner = ho?.diagnostic === 'other_window' ? (ho?.owner || adoptSlot?.owner || '') : (adoptSlot?.owner || ho?.owner || '');
  const adoptAge = ho?.diagnostic === 'other_window' ? (ho?.age_sec ?? adoptSlot?.age_sec) : (adoptSlot?.age_sec ?? ho?.age_sec);
  const hoSub = ho?.diagnostic === 'other_window' || (ho?.diagnostic === 'missing' && Boolean(adoptOwner))
    ? `可接棒 ${esc(adoptOwner)} · ${esc(fmtAgo(adoptAge))}更新${slotsNote}`
    : ho?.diagnostic === 'missing'
      ? '仓库无任何交接快照，建议运行 hufu-handoff 建档'
      : ho?.diagnostic_text
        ? `${esc(ho.diagnostic_text)}${ho.exists ? ` · 骨架 ${num0(ho.sections_ok)}/5 段${slotsNote}` : ''}`
        : ho?.exists
          ? `${hoTurnsTxt} · 增量 ${esc(fmtBytes(hoSinceB))} / ${esc(fmtBytes(hoDelta))} · 骨架 ${num0(ho.sections_ok)}/5 段${ho.redacted ? ' · 含已脱敏凭据' : ''}${slotsNote}`
          : '仓库无任何交接快照，建议运行 hufu-handoff 建档';
  const hoRight = ho?.exists ? `${fmtAgo(ho.age_sec)} · ${esc(fmtBytes(hoBytes))}/${esc(fmtBytes(hoMax))}` : hm.label;
  const waterTxt = waterLine(ctxTok, band.ceiling, band.pct, comp, lang, t);
  const tagShort = adoptOwner || (ho?.active_conv ? String(ho.active_conv).slice(0, 8) : '');
  const resumeCmd = tagShort ? `接棒 ${tagShort}` : '接棒';
  const reassureBody = ho?.exists
    ? `<span>双锚已落盘（<code>STATE.md</code> + <code>${esc(ho.file_path || '.hufu/HANDOFF.md')}</code>），新开窗口可随时无缝接棒。${highRisk ? '<br>建议换窗口令：' : ' '}<code>${esc(resumeCmd)}</code></span>`
    : adoptOwner
      ? `<span>状态已落盘 <code>.hufu/STATE.md</code>（${esc(fmtBytes(stateBytes))}），可用其他窗口交接槽位：<code>${esc(resumeCmd)}</code></span>`
      : `<span>状态已落盘 <code>.hufu/STATE.md</code>（${esc(fmtBytes(stateBytes))}）<br>随时新开窗口无缝接棒，后台任务不断线。</span>`;

  const guardCard = `<article class="paper-card"><div class="guard-hd"><h2>${esc(t('guardTitle'))}</h2><div class="guard-tags">${docButtons}</div></div><div class="guard-list"><div class="guard-row"><span class="guard-k">状态罗盘 · 水位</span><span class="guard-v ${band.level === 'critical' ? 'err' : band.level === 'warn' ? 'warn' : ''}">${esc(waterTxt)}${band.level === 'critical' ? (lang === 'en' ? ' · new window' : ' · 建议换新窗') : ''}</span></div><div class="guard-row"><div><div class="guard-k">防偏移自动锚定</div><div class="guard-sub">压缩或版本变化时自动钉回目标与未清事项</div></div><span class="guard-v ok">已重锚 ${reanch} 次</span></div>${debtHtml}<div class="guard-row"><div><div class="guard-k">语义罗盘 · 交接快照 <span class="compass-pill ${hm.cls}">${esc(hm.label)}</span></div><div class="guard-sub">${hoSub}</div></div><span class="guard-v ${hm.cls === 'err' ? 'err' : hm.cls === 'warn' ? 'warn' : ''}">${hoRight}</span></div>${ho?.exists ? `<div class="ho-prog"><span style="width:${hoFill}%"></span></div>` : ''}<div class="guard-sub">STATE · ${esc(fmtBytes(stateBytes))}</div></div><div class="state-reassure"><span class="dot ${highRisk || hm.cls === 'warn' ? 'warn' : hm.cls === 'err' ? 'err' : 'accent'}"></span>${reassureBody}</div></article>`;
  const guardShell = `<div class="health-bar lvl-${band.level}"><button type="button" class="health-main" data-act="guard-toggle" aria-expanded="${guardOpen ? 'true' : 'false'}"><span class="dot ${band.level === 'critical' ? 'err' : band.level === 'warn' ? 'warn' : 'ok'}"></span><span class="health-txt">${esc(waterTxt)}</span><span class="health-caret">${guardOpen ? '▴' : '▸'}</span></button>${docButtons}</div><div class="acc ${guardOpen ? 'open' : ''}"><div class="acc-in">${guardOpen ? guardCard : ''}</div></div>`;

  const decisionCard = cards.length ? (() => {
    const first = cards[0]!, opts = parseCardOptions(first);
    return `<div class="decision-card"><button type="button" class="decision-btn" data-act="brief" aria-expanded="${briefOpen ? 'true' : 'false'}"><span class="decision-l"><span class="dot warn"></span><span>待你拍板（${cards.length} 项）：${clean(rawTitle(first.title || first.ticket_id))}</span></span><span class="decision-r">${briefOpen ? '收起' : '展开查看'}</span></button><div class="acc ${briefOpen ? 'open' : ''}"><div class="acc-in"><div class="brief-body"><div>${clean(first.body || first.title)}</div>${opts.length ? `<div class="brief-opts">${opts.map((o, i) => `<div class="brief-opt"><b>方案 ${i + 1}</b><span>${esc(o)}</span></div>`).join('')}</div>` : ''}<div class="brief-foot"><span>请在主对话回复裁定，其余并行任务不受影响</span><button type="button" class="text-link" data-act="jump-ticket" data-id="${esc(first.ticket_id)}">查看流水 ↗</button></div></div></div></div></div>`;
  })() : '';

  const taskOrder = (st: string): number => (st === 'launching' || st === 'running' || st === 'reviewing' ? 0 : HOLD.has(st) ? 1 : (st === 'ready_to_merge' || st === 'merging') ? 2 : st === 'queued' ? 3 : st === 'failed' ? 4 : st === 'merged' ? 5 : 6);
  const dotClsFor = (st: string): string => (st === 'merged' ? 'ok' : st === 'ready_to_merge' ? 'ready' : (st === 'launching' || st === 'running' || st === 'reviewing' || st === 'merging') ? 'accent' : HOLD.has(st) ? 'warn' : st === 'failed' ? 'err' : '');

  const projectList = () => {
    const scopedRows = opts.streamId === null ? allRepRows : allRepRows.filter((r) => r.streamId === opts.streamId);
    const nowMs = Date.now();
    const currentRows = scopedRows.filter((r) => !isArchivedRow(r, nowMs));
    const archivedN = scopedRows.length - currentRows.length;
    const finishedStream = opts.streamId !== null && archivedN > 0 && currentRows.length === 0;
    const showingArchive = showDone || finishedStream;
    const visibleRows = (showingArchive ? scopedRows : currentRows)
      .sort((a, b) => (taskOrder(a.state) - taskOrder(b.state)) || ((Date.parse(b.updatedAt || '') || 0) - (Date.parse(a.updatedAt || '') || 0)) || a.id.localeCompare(b.id));
    const matrixHtml = opts.runtime ? '' : matrixProgressHTML(visibleRows, showingArchive ? '全盘进度（含历史）' : '活跃与今日进度', finishedStream ? 0 : archivedN, showingArchive, lang);

    const cliCounts = new Map<string, number>();
    for (const r of scopedRows.filter((x) => ACTIVE.has(x.state))) {
      const badge = canonExecBadge(r.executor);
      if (!badge) continue;
      cliCounts.set(badge, (cliCounts.get(badge) ?? 0) + 1);
    }
    const cliChips = [...cliCounts.entries()].map(([badge, n]) => `<span class="grp-cli">${mark(badge)}${esc(badge)}${n > 1 ? ` ×${n}` : ''}</span>`).join('');
    const vActive = visibleRows.filter((r) => ACTIVE.has(r.state)).length;
    const vReady = visibleRows.filter((r) => r.state === 'ready_to_merge').length;
    const vHold = visibleRows.filter((r) => HOLD.has(r.state)).length;
    const vFail = visibleRows.filter((r) => r.state === 'failed').length;
    const vMerged = visibleRows.filter((r) => r.state === 'merged').length;
    const listDot = cliCounts.size > 0 ? 'accent' : vHold > 0 ? 'warn' : vFail > 0 ? 'err' : vReady > 0 ? 'ready' : vMerged > 0 ? 'ok' : '';
    const statParts: string[] = [];
    if (vActive > 0) statParts.push(`进行 ${vActive}`);
    if (vReady > 0) statParts.push(`待合 ${vReady}`);
    if (vHold > 0) statParts.push(`待裁 ${vHold}`);
    if (vFail > 0) statParts.push(`异常 ${vFail}`);
    if (vMerged > 0) statParts.push(`${showingArchive ? '已合' : '今日已合'} ${vMerged}`);
    const statText = statParts.length ? `${statParts.join(' · ')}（共 ${visibleRows.length}）` : `共 ${visibleRows.length}`;

    const rowsHtml = visibleRows.map((r) => {
      const open = openTasks.has(r.id);
      const badge = canonExecBadge(r.executor);
      const cliTag = badge ? `<span class="cli-chip">${mark(badge)}<span>${esc(badge)}</span></span>` : '';
      const ageSec = r.updatedAt ? Math.max(0, Math.floor((nowMs - Date.parse(r.updatedAt)) / 1000)) : null;
      const validTs = Boolean(r.updatedAt && Number.isFinite(Date.parse(r.updatedAt)));
      const lagHint = ageSec != null && (r.state === 'failed' || ((r.state === 'ready_to_merge' || HOLD.has(r.state)) && ageSec >= 7200)) ? ` (${fmtAgo(ageSec)})` : '';
      const timeHint = validTs ? ` · ${clock(r.updatedAt!)}${lagHint}` : (lagHint ? ` · ${lagHint.slice(2, -1)}` : '');
      const chainWait = r.state === 'queued' && /review_group_(?:chain_)?wait/.test(r.events) ? ' · 串审排队' : '';
      const stTxt = `${r.state === 'ready_to_merge' && r.gate ? r.gate.substate : stLabel(r.state, lang)}${chainWait}${timeHint}`;
      return `<div class="task-row ${taskVisualClass(r)}" data-task-id="${esc(r.id)}"><button type="button" class="task-btn" data-act="detail" data-id="${esc(r.id)}" aria-expanded="${open ? 'true' : 'false'}">${taskEffectsHTML(r)}<span class="task-main"><code class="tk-id">${esc(r.id)}</code><span class="task-name">${clean(rawTitle(r.title))}</span></span><span class="task-status">${cliTag}<span>${esc(stTxt)}</span><span class="dot ${dotClsFor(r.state)}"></span></span></button><div class="acc ${open ? 'open' : ''}"><div class="acc-in">${open ? taskDetailHTML(r) : ''}</div></div></div>`;
    }).join('') || `<p class="empty">${archivedN > 0 ? `${esc(t('noActive'))} ${archivedN} ${esc(t('histTail'))}` : esc(t('emptyTickets'))}</p>`;

    const hiddenHint = !showingArchive && archivedN > 0 && visibleRows.length > 0 ? ` · 已折叠完结 ${archivedN}` : '';
    const toggleDoneBtn = !finishedStream && archivedN > 0 ? `<button type="button" class="text-link" data-act="toggle-done">${showDone ? '仅看在推进' : `查看已完结 (${archivedN})`}</button>` : '';
    const subBar = `<div class="grp-subbar"><span>${esc(TRACK[s.tracker_kind ?? 'auto'] ?? '自动')} · ${esc(MODE[s.workflow?.review_mode ?? 'single'] ?? '单审')}${esc(hiddenHint)}</span><span>${toggleDoneBtn ? `${toggleDoneBtn} · ` : ''}<button type="button" class="text-link" data-act="jump-feed">看实时流水 ↗</button></span></div>`;
    const queueCard = `<article class="grp-card"><div class="grp-hd"><span class="grp-hd-l"><span class="dot ${listDot}"></span><span class="grp-title">${esc(showingArchive ? t('allTasks') : t('activeToday'))}</span>${cliChips ? `<span class="grp-clis">${cliChips}</span>` : ''}</span><span class="grp-hd-r"><span class="grp-stat">${esc(statText)}</span></span></div><div class="grp-body">${subBar}${rowsHtml}</div></article>`;
    return scopedRows.length ? `${matrixHtml}${queueCard}` : `<p class="empty">${esc(t('emptyTickets'))}</p>`;
  };
  const bodyWaves = opts.panorama ?? projectList();
  const todayN = bulletinTodayOf(s), totalN = bulletinTotalOf(s);

  const ap = s.autopilot;
  const apLive = Boolean(ap?.active) && !opts.connLost;
  const apFresh = ap && (ap.active || (Date.now() - Date.parse(ap.heartbeat_at || '') < 86_400_000));
  const apBar = apFresh ? (() => {
    const total = Array.isArray(ap.ticket_ids) ? ap.ticket_ids.length : 0;
    const tone = apLive ? 'accent' : ap.active && opts.connLost ? 'warn' : ap.status === 'completed' ? 'ok' : ap.status === 'verify_failed' ? 'err' : 'warn';
    const term = uiTerms(s).autopilot;
    const parked = Array.isArray(ap.parked_tickets) ? ap.parked_tickets : [];
    const label = apLive ? (ap.status === 'verifying' ? `${term} · 全盘终验中` : `${term} · 推进中`)
      : ap.active && opts.connLost ? `${term} · 重连核验中`
      : ap.status === 'completed' ? `${term} · 全绿通关`
      : ap.status === 'partial_parked' ? `${term} · 部分暂停待确认`
      : ap.status === 'verify_failed' ? `${term} · 终验未过`
      : ap.status === 'stale' ? `${term} · 进程已失联` : `${term} · ${ap.status}`;
    const hbSec = ap.heartbeat_at ? Math.max(0, Math.floor((Date.now() - Date.parse(ap.heartbeat_at)) / 1000)) : null;
    const paused = num0(ap.parked_count) || parked.length;
    const right = `已合 ${num0(ap.merged_count)}/${total}${ap.chain_waiting ? ` · 同域串审 ${num0(ap.chain_waiting)}` : ''}${paused ? ` · 已暂停 ${paused}` : ''}${apLive && hbSec != null ? ` · 心跳 ${fmtAgo(hbSec)}` : ''}`;
    const parkedHtml = opts.parkedOpen ? `<ul class="parked-list">${parked.map((item) => `<li><code>${esc(item.id)}</code><span>${esc(item.reason || '待确认')}</span></li>`).join('') || '<li>暂无暂停明细</li>'}</ul>` : '';
    const main = `<span class="ap-l"><span class="dot ${tone}"></span><b>${esc(label)}</b></span><span class="ap-r">${esc(right)}</span>`;
    return parked.length || ap.status === 'partial_parked'
      ? `<div class="ap-strip tone-${tone}"><button type="button" class="ap-toggle" data-act="parked" aria-expanded="${opts.parkedOpen ? 'true' : 'false'}">${main}<i>${opts.parkedOpen ? '收起' : '展开明细'}</i></button>${parkedHtml}</div>`
      : `<div class="ap-strip tone-${tone}">${main}</div>`;
  })() : '';

  const goalText = s.plan?.goal ? clean(s.plan.goal) : '尚未登记当前战役目标';
  const workloadOpen = opts.workloadOpen === true;
  const head = `${opts.selectedDetail ?? ''}<header class="campaign-goal"><small>当前战役目标</small><h2>${goalText}</h2>${trackerBindingHTML(s, lang, opts.canLink)}</header>
<div class="workload-fold"><button type="button" class="workload-sum" data-act="workload" aria-expanded="${workloadOpen ? 'true' : 'false'}">今日工作量摘要 ${workloadOpen ? '▴' : '▾'}</button><div class="acc ${workloadOpen ? 'open' : ''}"><div class="acc-in">${todayWorkloadHTML(s, rows, lang)}</div></div></div>${apBar}${note ? `<p class="editorial-lead">${note}</p>` : ''}`;
  if (opts.runtime) return `${head}${opts.runtime}${decisionCard}${releaseHTML(s.release, showRel)}${opts.controls ? `<section class="waves-sec">${opts.controls}</section>` : ''}${opts.routes ?? ''}`;
  return `${head}<div class="nums-row"><div class="num-item"><span class="num-val accent">${activeTracks}</span><span class="num-lbl">${esc(t('parallel'))}</span></div><div class="num-item"><span class="num-val">${readyTracks}</span><span class="num-lbl">${esc(t('readyMerge'))}</span></div><div class="num-item" title="${esc(`${t('cum')} ${totalN}`)}"><span class="num-val">${todayN}</span><span class="num-lbl">${esc(opts.todayLabel)}</span></div><div class="num-item"><span class="num-val ${band.level === 'critical' ? 'err' : band.level === 'warn' ? 'warn' : ''}">${comp} ${esc(t('times'))}</span><span class="num-lbl">${esc(t('compacts'))}</span></div></div>
${guardShell}${decisionCard}${releaseHTML(s.release, showRel)}
<section class="waves-sec">${opts.controls}${bodyWaves}</section>`;
}

function sumBulletinUsage(list: Bulletin[]): { inT: number | null; outT: number | null; cacheT: number | null; totalKnown: number } {
  const usage = new Map<string, { inT: number | null; outT: number | null; cacheT: number | null }>();
  const reported = (n: unknown) => typeof n === 'number' && Number.isFinite(n) ? num0(n) : null;
  for (const b of list) {
    const key = b.dispatch_id ? `d:${b.dispatch_id}` : `s:${b.seq}`;
    const totals = usage.get(key) ?? { inT: null, outT: null, cacheT: null };
    totals.inT ??= reported(b.input_tokens);
    totals.outT ??= reported(b.output_tokens);
    totals.cacheT ??= reported(b.cache_read_tokens);
    usage.set(key, totals);
  }
  let inT: number | null = null, outT: number | null = null, cacheT: number | null = null;
  for (const totals of usage.values()) {
    if (totals.inT !== null) inT = (inT ?? 0) + totals.inT;
    if (totals.outT !== null) outT = (outT ?? 0) + totals.outT;
    if (totals.cacheT !== null) cacheT = (cacheT ?? 0) + totals.cacheT;
  }
  return { inT, outT, cacheT, totalKnown: (inT ?? 0) + (outT ?? 0) };
}

function statePillMeta(lang: Lang, state?: string | null, label?: string | null, level?: Level): { text: string; cls: 'ok' | 'warn' | 'err' | 'accent' | 'muted' } {
  if (state === 'merged') return { text: stLabel('merged', lang), cls: 'ok' };
  if (state === 'ready_to_merge' || state === 'merging') return { text: stLabel(state, lang), cls: 'accent' };
  if (state === 'stopped') return { text: stLabel('stopped', lang), cls: 'muted' };
  if (state === 'failed') return { text: stLabel('failed', lang), cls: 'err' };
  if (state && HOLD.has(state)) return { text: stLabel(state, lang), cls: 'warn' };
  if (state && ACTIVE.has(state)) return { text: stLabel(state, lang), cls: 'accent' };
  if (level === 'err') return { text: label || stLabel('failed', lang), cls: 'err' };
  if (level === 'warn') return { text: label || (lang === 'en' ? 'Blocked' : '卡点'), cls: 'warn' };
  if (level === 'ok') return { text: label || (lang === 'en' ? 'Update' : '进展'), cls: 'accent' };
  return { text: label || (lang === 'en' ? 'Update' : '进展'), cls: 'muted' };
}

type BoardOptions = {
  lang: Lang; t: Translate; boardTicket: string | null; boardView: 'stream' | 'digest';
  boardFilter: 'all' | 'active' | 'warn' | 'done'; boardLimit: number; showDone: boolean;
  openMs: ReadonlySet<string>; openStream: ReadonlySet<number>;
  emptyDigestMsg: string; feed: ReturnType<typeof visibleBulletinsOf>;
};
function actorCls(name: string, host?: string | null): string {
  if (/主会话|工作流/.test(name)) return 'ac-host';
  if (/虎符/.test(name)) return 'ac-hufu';
  return host && host !== 'local' ? 'ac-remote' : 'ac-local';
}
function flowHTML(b: Bulletin): string {
  const from = b.actor_from || (b.role === 'impl' || b.role === 'review' ? b.executor || hostTxt(b.host) : '虎符引擎');
  const to = b.actor_to || (b.role === 'impl' || b.role === 'review' ? '主会话' : hostTxt(b.host));
  return `<span class="route-chain"><span class="actor-chip ${actorCls(from, b.host)}">${esc(from)}</span><span class="route-arr">──▶</span><span class="actor-chip ${actorCls(to, b.host)}">${esc(to)}</span></span>`;
}
export function boardHTML(s: Snap, rows: Row[], opts: BoardOptions): string {
  const { lang, t, boardTicket, boardView, boardFilter, boardLimit, showDone, openMs, openStream, emptyDigestMsg } = opts;
  const rowById = new Map(rows.map((r) => [r.id, r]));
  const { allB, visibleB, hiddenFeedCount } = opts.feed;

  const totalUsage = sumBulletinUsage(allB);
  const today = bulletinTodayOf(s), total = bulletinTotalOf(s);
  const windowLabel = lang === 'zh' ? `今日 ${today} 条 · 当前窗口加载 ${allB.length} 条（累计 ${total} 条）`
    : `Today ${today} · ${allB.length} loaded in this window (${total} total)`;
  const subParts = [windowLabel, totalUsage.inT !== null || totalUsage.outT !== null ? `已上报外模 ${fmtK(totalUsage.totalKnown)} tok` : ''].filter(Boolean).join(' · ');

  const doneToggleBtn = !boardTicket && (hiddenFeedCount > 0 || showDone)
    ? `<button type="button" class="done-toggle ${showDone ? 'on' : ''}" data-act="toggle-done" aria-pressed="${showDone ? 'true' : 'false'}"><span class="chk-box">${showDone ? '✓' : ''}</span><span>${esc(t('showHist'))} (${hiddenFeedCount})</span></button>`
    : '';
  const switchBar = `<div class="filter-bar"><div class="seg-tabs" role="group" aria-label="战报视图"><button type="button" class="seg-tab ${boardView === 'stream' ? 'on' : ''}" data-act="bview" data-mode="stream">${esc(t('stream'))} (${visibleB.length})</button><button type="button" class="seg-tab ${boardView === 'digest' ? 'on' : ''}" data-act="bview" data-mode="digest">${esc(t('digest'))}</button></div>${boardTicket ? `<button type="button" class="wv-txt on" data-act="clear-tk">仅看 ${esc(boardTicket)} ×</button>` : doneToggleBtn}</div>`;
  const stateFilterBar = `<div class="filter-bar"><div class="seg-tabs"><button type="button" class="seg-tab ${boardFilter === 'all' ? 'on' : ''}" data-act="bfilter" data-mode="all">${esc(t('filterAll'))}</button><button type="button" class="seg-tab ${boardFilter === 'warn' ? 'on' : ''}" data-act="bfilter" data-mode="warn">${esc(t('filterWarn'))}</button><button type="button" class="seg-tab ${boardFilter === 'active' ? 'on' : ''}" data-act="bfilter" data-mode="active">${esc(t('filterActive'))}</button><button type="button" class="seg-tab ${boardFilter === 'done' ? 'on' : ''}" data-act="bfilter" data-mode="done">${esc(t('filterDone'))}</button></div></div>`;

  const matchFilter = (b: Bulletin, r?: Row): boolean => {
    if (boardTicket && b.ticket_id !== boardTicket) return false;
    const st = r?.state;
    if (boardFilter === 'warn') return b.level === 'warn' || b.level === 'err' || st === 'stopped' || st === 'failed' || (st ? HOLD.has(st) : false);
    if (boardFilter === 'active') return st ? ACTIVE.has(st) : b.level === 'info';
    if (boardFilter === 'done') return st === 'merged';
    return true;
  };

  if (boardView === 'digest') {
    const byTk = new Map<string, Bulletin[]>();
    for (const b of visibleB) {
      const r = rowById.get(b.ticket_id);
      if (!matchFilter(b, r)) continue;
      const list = byTk.get(b.ticket_id) ?? []; list.push(b); byTk.set(b.ticket_id, list);
    }
    const renderMsCard = ([tid, list]: [string, Bulletin[]]): string => {
      const latest = list[0]!, r = rowById.get(tid);
      const isOpen = openMs.has(tid);
      const sp = statePillMeta(lang, r?.state, latest.label, latest.level);
      const u = sumBulletinUsage(list);
      const msDur = list.find((x) => x.duration_ms != null)?.duration_ms ?? (r?.elapsed != null ? r.elapsed * 1000 : null);
      const hasTok = u.inT !== null || u.outT !== null;
      const hasModel = list.some((x) => x.role === 'impl' || x.role === 'review');
      const metaBits = [clock(r?.updatedAt || latest.ts), hostTxt(latest.host || r?.host), msDur != null ? `耗时 ${durMs(msDur)}` : '', hasTok ? `${fmtK(u.totalKnown)} tok` : ''].filter(Boolean).join(' · ');
      const trace = [tid, r?.iid != null ? `#${num0(r.iid)}` : '', execPill(latest.executor, latest.model_version, latest.thinking)].filter(Boolean).join(' · ');
      const ledger = ledgerBoxHTML({ role: hasModel ? 'impl' : null, isEngine: !hasModel, actionType: latest.label || '进展', durMs: msDur, inT: u.inT, outT: u.outT, cacheT: u.cacheT, trace, receipt: latest.detail || latest.text });
      return `<article class="ms-card"><button type="button" class="ms-btn" data-act="ms" data-id="${esc(tid)}" aria-expanded="${isOpen ? 'true' : 'false'}"><div class="ms-top"><span class="st-pill ${sp.cls}">${esc(sp.text)}</span>${flowHTML(latest)}<span>${esc(hostTxt(latest.host || r?.host))} · <code>${esc(tid)}</code></span></div><div class="ms-title">${clean(rawTitle(latest.title || r?.title || tid))}</div><div class="ms-meta">${esc(metaBits)}</div></button><div class="acc ${isOpen ? 'open' : ''}"><div class="acc-in"><div class="ms-body"><div class="ms-steps">${list.slice(0, 6).reverse().map((x) => `<div>${esc(clock(x.ts))} · <b>${esc(x.label || '')}</b> ${flowHTML(x)} ${clean(x.text)}</div>`).join('')}</div>${ledger}</div></div></div></article>`;
    };
    const entries = [...byTk.entries()];
    const shown = entries.slice(0, boardLimit);
    const contentHtml = `<div class="milestone-list">${shown.map(renderMsCard).join('') || `<p class="empty">${emptyDigestMsg}</p>`}</div>` + (entries.length > boardLimit ? `<button type="button" class="more-btn" data-act="bmore">加载更多 (${entries.length - boardLimit})</button>` : '');
    return `<div><h2 class="sec-title">${esc(t('waterfall'))}</h2><div class="board-sub" style="margin-top:4px">${esc(subParts || '暂无交付记录')}</div></div>${switchBar}${stateFilterBar}${contentHtml}`;
  }

  const filtered = visibleB.filter((b) => matchFilter(b, rowById.get(b.ticket_id)));
  const shownStream = filtered.slice(0, boardLimit);
  const nowDay = new Date();
  const yestDay = new Date(nowDay.getFullYear(), nowDay.getMonth(), nowDay.getDate() - 1);
  const dayKeyOf = (iso: string): string => {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '未知日期';
    const md = `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    if (d.getFullYear() === nowDay.getFullYear() && d.getMonth() === nowDay.getMonth() && d.getDate() === nowDay.getDate()) return `今天 · ${md}`;
    if (d.getFullYear() === yestDay.getFullYear() && d.getMonth() === yestDay.getMonth() && d.getDate() === yestDay.getDate()) return `昨天 · ${md}`;
    return `${d.getFullYear()}-${md}`;
  };
  let lastDay = '';
  const listHtml = shownStream.map((b) => {
    const seq = num0(b.seq), open = openStream.has(seq), isModel = b.role === 'impl' || b.role === 'review';
    const r = rowById.get(b.ticket_id);
    const sp = statePillMeta(lang, r?.state, b.label, b.level);
    const tok = tokenPair(b.input_tokens, b.output_tokens);
    const brief = [b.duration_ms != null ? `耗时 ${durMs(b.duration_ms)}` : '', tok || (b.label || '引擎动作')].filter(Boolean).join(' · ');
    const ledger = ledgerBoxHTML({ role: b.role, isEngine: !isModel, actionType: b.label, durMs: b.duration_ms, inT: b.input_tokens, outT: b.output_tokens, cacheT: b.cache_read_tokens, trace: `${b.ticket_id} · ${execPill(b.executor, b.model_version, b.thinking)}`, receipt: b.detail || b.text });
    const day = dayKeyOf(b.ts);
    const sep = day !== lastDay ? `<div class="tl-day-sep"><span>${esc(day)}</span></div>` : '';
    lastDay = day;
    const railTime = `<div class="tl-rail-time"><b>${esc(clock(b.ts))}</b>${b.duration_ms != null ? `<small>${esc(durMs(b.duration_ms))}</small>` : ''}</div>`;
    return `${sep}<article class="diary-item bulletin-card${open ? ' is-open' : ''}" data-tone="${sp.cls}">${railTime}<div class="diary-eyebrow">${flowHTML(b)}<span class="bc-meta">#${seq}</span></div><div class="diary-headline"><span class="st-pill ${sp.cls}">${esc(b.label || sp.text)}</span> ${clean(rawTitle(b.title || b.ticket_id))}</div><div class="diary-summary">${clean(b.text)}</div><div class="diary-foot"><button type="button" data-act="tl" data-seq="${seq}">${open ? '收起完整回执 ▴' : `${esc(brief)} · 展开完整回执 ▾`}</button><span class="bc-foot-acts">${r ? `<button type="button" class="plan-md-chip" data-act="pan-ticket" data-id="${esc(b.ticket_id)}" data-hover-ticket="${esc(b.ticket_id)}">⌖ 定位卡片</button>` : ''}<button type="button" data-act="ftk" data-id="${esc(b.ticket_id)}">${boardTicket === b.ticket_id ? '显示全部' : `仅看 ${esc(b.ticket_id)}`}</button></span></div><div class="acc ${open ? 'open' : ''}"><div class="acc-in">${open ? ledger : ''}</div></div></article>`;
  }).join('');
  const moreHtml = filtered.length > boardLimit ? `<button type="button" class="more-btn" data-act="bmore">加载更多 (${filtered.length - boardLimit})</button>` : '';
  return `<div><h2 class="sec-title">${esc(t('waterfall'))} · ${visibleB.length}</h2><div class="board-sub" style="margin-top:4px">${esc(subParts || '暂无流水')}</div></div>${switchBar}${stateFilterBar}<div class="diary-list timeline">${listHtml || `<p class="empty">${!showDone && hiddenFeedCount > 0 ? `${esc(t('feedFold'))} ${hiddenFeedCount} ${esc(t('feedFoldTail'))}` : esc(t('feedEmpty'))}</p>`}</div>${moreHtml}`;
}


export function gateBannerHTML(r: Row, g: MergeGateView, open: boolean, dotTone: string): string {
  const blocked = g.checks.find((k) => !k.ok);
  const msg = blocked ? `卡在「${blocked.label}」：${blocked.detail ?? g.substate}` : (g.substate || '门禁已全绿，排队自动合入');
  const rawHtml = `<div class="gate-mini">${g.checks.map((c) => `<div class="gate-item"><span>${c.ok ? '✓' : '✕'} ${esc(c.label)}</span><span class="${c.ok ? 'ok' : 'bad'}">${esc(c.detail ?? '')}</span></div>`).join('')}</div>`;
  return `<div class="gate-box"><div class="gate-banner ${esc(g.tone)}"><span class="dot ${dotTone}"></span><span>${clean(msg)}</span><button type="button" class="text-link" data-act="gate-raw" data-id="${esc(r.id)}">${open ? '收起技术门禁 ▴' : `查看 ${g.checks.length} 项门禁 ▸`}</button></div><div class="acc ${open ? 'open' : ''}"><div class="acc-in">${open ? rawHtml : ''}</div></div></div>`;
}
