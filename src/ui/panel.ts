/// <reference lib="dom" />
import { App, applyDocumentTheme, applyHostStyleVariables } from '@modelcontextprotocol/ext-apps';
import type { BulletinEntry as Bulletin, CampaignPlan as Plan, CapabilityItem as Capability, CardRecord as Card, ConfigMeta, ExecutorLiveStatus as BusyExec, GcRecord as Gc, HandoffCompass, HostHealthSnapshot, MergeGateView, ModelScoreDay as Day, ModelScoreItem as Model, MrDetail, ReleaseState as Release, ReviewMode, RoutingConfig, SessionGuardSnapshot, SessionPolicy as Policy, TelemetryPool as Pool, TelemetrySnapshot as Telemetry, TrackerKind, TrackSummary, WaveSummary, WorkflowConfig, WorkspaceSummary } from '../types.ts';

declare const __HUFU_LOGO_URI__: string | undefined;
declare const __HUFU_VERSION__: string | undefined;
const PANEL_VERSION = typeof __HUFU_VERSION__ === 'string' && __HUFU_VERSION__ ? __HUFU_VERSION__ : '0.2.7';

type Brand = 'claude' | 'gemini' | 'grok' | 'codex' | 'kimi' | 'glm' | 'minimax';
type Level = 'info' | 'warn' | 'ok' | 'err';
type Guard = Partial<SessionGuardSnapshot> & { context_ceiling?: number | null };
type Ev = { event_type?: string; summary?: string };
type Ticket = {
  id?: string; title?: string; state?: string; wave?: number; host?: string | null; executor?: string | null; model_version?: string | null; thinking?: string | null;
  live_activity?: string | null; elapsed_s?: number | null; progress_pct?: number | null; branch?: string; target_branch?: string; mr_url?: string | null; mr_iid?: number | null;
  events?: Ev[]; updated_at?: string; merge_gate?: MergeGateView | null; reviewed_sha?: string | null;
};
type DetailDispatch = { role: string; executor: string; model_version?: string | null; thinking?: string | null; state: string; error_code?: string | null; created_at: string; finished_at?: string | null; duration_ms?: number | null; input_tokens?: number | null; output_tokens?: number | null; cache_read_tokens?: number | null; live_activity?: string | null };
type DetailBody = { ticket?: Ticket; merge_gate?: MergeGateView | null; dispatches?: DetailDispatch[]; events?: Array<{ event_type: string; summary: string; created_at: string }>; mr_detail?: MrDetail | null };
type Snap = {
  unbound?: boolean;
  workspace_id?: string; workspaces?: WorkspaceSummary[]; synced_at?: string; server_version?: string;
  repo?: string; target_branch?: string; tracker_kind?: TrackerKind; workflow?: WorkflowConfig; routing?: RoutingConfig; config_meta?: ConfigMeta; capabilities?: Capability[]; bulletin?: Bulletin[];
  cards?: Card[]; ready?: Ticket[]; flying?: Ticket[]; gc_queue?: Gc[]; done?: Ticket[]; waves?: WaveSummary[]; tracks?: TrackSummary[]; plan?: Plan | null; release?: Release | null;
  policy?: Policy | null; executors?: { coding?: string[]; review?: string[]; pools?: Record<string, string> }; busy_executors?: Record<string, BusyExec>; host_health?: HostHealthSnapshot | null; guard?: Guard | null; scorecard?: Day[]; telemetry?: Telemetry | null;
  auto_merge?: boolean; gc_auto_delete?: boolean;
  bulletin_total?: number; bulletin_today?: number; scorecard_by_host?: Record<string, Day[]>;
};
type ToolBody = { isError?: boolean; structuredContent?: unknown; content?: Array<{ type: string; text?: string }> };
type Row = {
  id: string; title: string; state: string; wave: number; host: string; executor: string; mv: string | null; th: string | null; liveActivity: string;
  pct: number; branch: string; target: string; mr: string | null; iid: number | null; elapsed: number | null;
  events: string; updatedAt: string | null; gate: MergeGateView | null;
};

const LOGOS: Record<Brand, string> = {
  claude: '<svg fill="currentColor" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg"><path d="M12 2l2.1 6.7L20.8 6.5l-4.5 5.4L22 15l-6.8 1.5L17.5 22 12 17.6 6.5 22l2.3-5.5L2 15l5.7-3.1L3.2 6.5l6.7 2.2z"/></svg>',
  gemini: '<svg fill="currentColor" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg"><path d="M12 1.5c.9 5.3 5.2 9.6 10.5 10.5-5.3.9-9.6 5.2-10.5 10.5C11.1 17.2 6.8 12.9 1.5 12 6.8 11.1 11.1 6.8 12 1.5z"/></svg>',
  grok: '<svg fill="currentColor" fill-rule="evenodd" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg"><path d="M9.27 15.29l7.978-5.897c.391-.29.95-.177 1.137.272.98 2.369.542 5.215-1.41 7.169-1.951 1.954-4.667 2.382-7.149 1.406l-2.711 1.257c3.889 2.661 8.611 2.003 11.562-.953 2.341-2.344 3.066-5.539 2.388-8.42l.006.007c-.983-4.232.242-5.924 2.75-9.383.06-.082.12-.164.179-.248l-3.301 3.305v-.01L9.267 15.292M7.623 16.723c-2.792-2.67-2.31-6.801.071-9.184 1.761-1.763 4.647-2.483 7.166-1.425l2.705-1.25a7.808 7.808 0 00-1.829-1A8.975 8.975 0 005.984 5.83c-2.533 2.536-3.33 6.436-1.962 9.764 1.022 2.487-.653 4.246-2.34 6.022-.599.63-1.199 1.259-1.682 1.925l7.62-6.815"/></svg>',
  codex: '<svg fill="currentColor" fill-rule="evenodd" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg"><path d="M9.205 8.658v-2.26c0-.19.072-.333.238-.428l4.543-2.616c.619-.357 1.356-.523 2.117-.523 2.854 0 4.662 2.212 4.662 4.566 0 .167 0 .357-.024.547l-4.71-2.759a.797.797 0 00-.856 0l-5.97 3.473zm10.609 8.8V12.06c0-.333-.143-.57-.429-.737l-5.97-3.473 1.95-1.118a.433.433 0 01.476 0l4.543 2.617c1.309.76 2.189 2.378 2.189 3.948 0 1.808-1.07 3.473-2.76 4.163zM7.802 12.703l-1.95-1.142c-.167-.095-.239-.238-.239-.428V5.899c0-2.545 1.95-4.472 4.591-4.472 1 0 1.927.333 2.712.928L8.23 5.067c-.285.166-.428.404-.428.737v6.898zM12 15.128l-2.795-1.57v-3.33L12 8.658l2.795 1.57v3.33L12 15.128zm1.796 7.23c-1 0-1.927-.332-2.712-.927l4.686-2.712c.285-.166.428-.404.428-.737v-6.898l1.974 1.142c.167.095.238.238.238.428v5.233c0 2.545-1.974 4.472-4.614 4.472zm-5.637-5.303l-4.544-2.617c-1.308-.761-2.188-2.378-2.188-3.948A4.482 4.482 0 014.21 6.327v5.423c0 .333.143.571.428.738l5.947 3.449-1.95 1.118a.432.432 0 01-.476 0zm-.262 3.9c-2.688 0-4.662-2.021-4.662-4.519 0-.19.024-.38.047-.57l4.686 2.71c.286.167.571.167.856 0l5.97-3.448v2.26c0 .19-.07.333-.237.428l-4.543 2.616c-.619.357-1.356.523-2.117.523zm5.899 2.83a5.947 5.947 0 005.827-4.756C22.287 18.339 24 15.84 24 13.296c0-1.665-.713-3.282-1.998-4.448.119-.5.19-.999.19-1.498 0-3.401-2.759-5.947-5.946-5.947-.642 0-1.26.095-1.88.31A5.962 5.962 0 0010.205 0a5.947 5.947 0 00-5.827 4.757C1.713 5.447 0 7.945 0 10.49c0 1.666.713 3.283 1.998 4.448-.119.5-.19 1-.19 1.499 0 3.401 2.759 5.946 5.946 5.946.642 0 1.26-.095 1.88-.309a5.96 5.96 0 004.162 1.713z"/></svg>',
  kimi: '<svg fill="currentColor" fill-rule="evenodd" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg"><path d="M21.846 0a1.923 1.923 0 110 3.846H20.15a.226.226 0 01-.227-.226V1.923C19.923.861 20.784 0 21.846 0z"/><path d="M11.065 11.199l7.257-7.2c.137-.136.06-.41-.116-.41H14.3a.164.164 0 00-.117.051l-7.82 7.756c-.122.12-.302.013-.302-.179V3.82c0-.127-.083-.23-.185-.23H3.186c-.103 0-.186.103-.186.23V19.77c0 .128.083.23.186.23h2.69c.103 0 .186-.102.186-.23v-3.25c0-.069.025-.135.069-.178l2.424-2.406a.158.158 0 01.205-.023l6.484 4.772a7.677 7.677 0 003.453 1.283c.108.012.2-.095.2-.23v-3.06c0-.117-.07-.212-.164-.227a5.028 5.028 0 01-2.027-.807l-5.613-4.064c-.117-.078-.132-.279-.028-.381z"/></svg>',
  glm: '<svg fill="currentColor" fill-rule="evenodd" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg"><path d="M12.105 2L9.927 4.953H.653L2.83 2h9.276zM23.254 19.048L21.078 22h-9.242l2.174-2.952h9.244zM24 2L9.264 22H0L14.736 2H24z"/></svg>',
  minimax: '<svg fill="currentColor" fill-rule="evenodd" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg"><path d="M16.278 2c1.156 0 2.093.927 2.093 2.07v12.501a.74.74 0 00.744.709.74.74 0 00.743-.709V9.099a2.06 2.06 0 012.071-2.049A2.06 2.06 0 0124 9.1v6.561a.649.649 0 01-.652.645.649.649 0 01-.653-.645V9.1a.762.762 0 00-.766-.758.762.762 0 00-.766.758v7.472a2.037 2.037 0 01-2.048 2.026 2.037 2.037 0 01-2.048-2.026v-12.5a.785.785 0 00-.788-.753.785.785 0 00-.789.752l-.001 15.904A2.037 2.037 0 0113.441 22a2.037 2.037 0 01-2.048-2.026V18.04c0-.356.292-.645.652-.645.36 0 .652.289.652.645v1.934c0 .263.142.506.372.638.23.131.514.131.744 0a.734.734 0 00.372-.638V4.07c0-1.143.937-2.07 2.093-2.07zm-5.674 0c1.156 0 2.093.927 2.093 2.07v11.523a.648.648 0 01-.652.645.648.648 0 01-.652-.645V4.07a.785.785 0 00-.789-.78.785.785 0 00-.789.78v14.013a2.06 2.06 0 01-2.07 2.048 2.06 2.06 0 01-2.071-2.048V9.1a.762.762 0 00-.766-.758.762.762 0 00-.766.758v3.8a2.06 2.06 0 01-2.071 2.049A2.06 2.06 0 010 12.9v-1.378c0-.357.292-.646.652-.646.36 0 .653.29.653.646V12.9c0 .418.343.757.766.757s.766-.339.766-.757V9.099a2.06 2.06 0 012.07-2.048 2.06 2.06 0 012.071 2.048v8.984c0 .419.343.758.767.758.423 0 .766-.339.766-.758V4.07c0-1.143.937-2.07 2.093-2.07z"/></svg>',
};

const ST: Record<string, string> = { queued: '排队中', launching: '启动中', running: '编码中', reviewing: '复核中', merging: '合入中', waiting_human: '待裁决', cancel_uncertain: '待确认', ready_to_merge: '待合入', merged: '已合入', stopped: '已取消', failed: '异常' };
const ST_EN: Record<string, string> = { queued: 'Queued', launching: 'Starting', running: 'Coding', reviewing: 'Review', merging: 'Merging', waiting_human: 'Needs you', cancel_uncertain: 'Unconfirmed', ready_to_merge: 'Ready', merged: 'Merged', stopped: 'Stopped', failed: 'Failed' };
type Lang = 'zh' | 'en';
const DICT: Record<Lang, Record<string, string>> = {
  zh: {
    navOverview: '总览', navFeed: '战报', navScore: '评分', navPolicy: '策略', refresh: '立即对账刷新',
    todayPush: '今日推进', parallel: '并行中', readyMerge: '待合入', compacts: '对话压缩', repoFallback: '当前仓库',
    emptyTickets: '当前尚无工单。', noActive: '当前无活跃或今日合入任务；已过本地自然日 0 点，已自动折叠', histTail: '项历史记录，勾选上方开关可查看。',
    feedFold: '已过本地自然日 0 点，已自动折叠', feedFoldTail: '条历史流水，勾选「显示历史」可查看。', feedEmpty: '暂无符合条件的流水记录。',
    digestEmpty: '当前筛选下暂无交付纪要。', waterfall: '任务瀑布流', digest: '交付纪要', stream: '全量流水',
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
    todayPush: 'Moved today', parallel: 'In flight', readyMerge: 'Ready', compacts: 'Compactions', repoFallback: 'This repo',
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
let lang: Lang = (() => {
  try {
    const saved = window.localStorage.getItem('hufu.lang');
    if (saved === 'zh' || saved === 'en') return saved;
  } catch { /* private mode */ }
  return (navigator.language || 'zh').toLowerCase().startsWith('zh') ? 'zh' : 'en';
})();
const t = (k: string): string => DICT[lang][k] ?? DICT.zh[k] ?? k;
const stLabel = (state?: string | null): string => (state ? ((lang === 'en' ? ST_EN[state] : ST[state]) ?? state) : '');
const TRACK: Record<TrackerKind, string> = { auto: '自动自适应', gitlab: 'GitLab (glab)', github: 'GitHub (gh)', local: '纯本地 Git' };
const MODE: Record<ReviewMode, string> = { standard: '标准双轴异族复核', matt: '标准双轴异族复核', single: '单路异族复核', dual: '双路并行复核', none: '跳过复核' };
const PCT: Record<string, number> = { queued: 10, launching: 22, running: 48, reviewing: 72, merging: 88, waiting_human: 60, cancel_uncertain: 60, ready_to_merge: 92, merged: 100, stopped: 100, failed: 100 };
const ACTIVE = new Set(['queued', 'launching', 'running', 'reviewing', 'merging']);
const FLYING_EXEC = new Set(['launching', 'running', 'reviewing']);
const HOLD = new Set(['waiting_human', 'cancel_uncertain']);
const END = new Set(['merged', 'stopped', 'failed']);
const STEPS = ['变更记录', '构建', '上线', '冒烟'] as const;
const DIMS: Array<[string, 'rel' | 'low_rev' | 'quality' | 'eff', number, string]> = [
  ['可靠度', 'rel', 35, 'dim-rel'],
  ['少返工', 'low_rev', 25, 'dim-rev'],
  ['质量分', 'quality', 25, 'dim-qual'],
  ['效率分', 'eff', 15, 'dim-eff'],
];
const HOT = new Set(['launching', 'running', 'reviewing', 'merging']);
const SHA40 = /\b[0-9a-f]{40}\b/gi;
const TITLE_PFX = /^(?:[A-Z0-9]{1,6}(?:-[A-Z0-9]{1,10})+)(?:\s*·\s*|\s+)(?=\S)/;
const TRACK_RANK: Record<string, number> = { merged: 7, merging: 6, ready_to_merge: 5, reviewing: 4, running: 4, launching: 4, queued: 3, waiting_human: 2, cancel_uncertain: 1, failed: 0, stopped: 0 };
const ESC: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

const mount = document.getElementById('app');
if (!mount) throw new Error('missing #app');
const board: HTMLElement = mount;
const esc = (v: unknown): string => String(v ?? '').replace(/[&<>"']/g, (c: string) => ESC[c] ?? c);
const clean = (v: unknown): string => esc(String(v ?? '').replace(SHA40, '').replace(/[ \t]{2,}/g, ' ').trim());
const rawTitle = (v: unknown): string => { const s = String(v ?? '').trim(); return s.replace(TITLE_PFX, '').replace(/^(?:·|-)\s*/, '').trim() || s; };
const hostKey = (h?: string | null): string => (!h || h === 'local' ? 'local' : h);
const hostTxt = (h?: string | null): string => (hostKey(h) === 'local' ? '本机' : String(h));
const clamp = (n: number): number => Math.max(0, Math.min(100, n));
const num0 = (v: unknown, fallback = 0): number => (typeof v === 'number' && Number.isFinite(v) ? Math.max(0, Math.floor(v)) : fallback);
const num = (n: number): string => { const r = Math.round(n * 10) / 10; return Number.isInteger(r) ? String(r) : r.toFixed(1); };
const fmtK = (n: number): string => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));
const fmtTok = (n: number): string => {
  if (!Number.isFinite(n) || n < 1000) return String(Math.max(0, Math.round(n || 0)));
  const k = Math.round((n / 1000) * 10) / 10;
  return Number.isInteger(k) ? `${k}k` : `${k.toFixed(1)}k`;
};
const fmtBytes = (b: number): string => (b >= 1048576 ? `${(b / 1048576).toFixed(1)} MB` : `${(b / 1024).toFixed(1)} KB`);

function dur(sec?: number | null): string {
  if (sec == null || !Number.isFinite(sec) || sec < 0) return '—';
  const t = Math.floor(sec), h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), s = t % 60;
  if (h) return `${h} 小时 ${m} 分`;
  if (m) return `${m} 分 ${s} 秒`;
  return `${s} 秒`;
}
function durMs(ms?: number | null): string {
  return ms != null && Number.isFinite(ms) ? dur(ms / 1000) : '—';
}
function clock(ts: string): string {
  const ms = Date.parse(ts);
  if (!Number.isFinite(ms)) return '--:--';
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}
function clockSec(ts?: string | null): string {
  const ms = ts ? Date.parse(ts) : Date.now();
  if (!Number.isFinite(ms)) return '--:--:--';
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`;
}
function localTodayStartMs(nowMs = Date.now()): number {
  const d = new Date(nowMs);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}
function isArchivedRow(r: Row, _nowMs = Date.now()): boolean {
  return r.state === 'merged' || r.state === 'stopped';
}
function resetTxt(hours?: number | null): string {
  if (hours == null || !Number.isFinite(hours) || hours < 0) return '';
  if (hours < 24) return `${Math.max(1, Math.round(hours))} 小时后重置`;
  return `${Math.max(1, Math.round(hours / 24))} 天后重置`;
}
function brandOf(name: string): Brand | null {
  const s = name.toLowerCase();
  if (s.includes('claude') || s.includes('anthropic')) return 'claude';
  if (s.includes('gemini') || s.includes('google')) return 'gemini';
  if (s.includes('grok')) return 'grok';
  if (s.includes('codex') || s.includes('gpt') || s.includes('openai')) return 'codex';
  if (s.includes('kimi')) return 'kimi';
  if (s.includes('glm') || s.includes('zhipu')) return 'glm';
  if (s.includes('minimax')) return 'minimax';
  return null;
}
const mark = (name: string): string => {
  const trimmed = name.trim();
  const b = trimmed ? brandOf(trimmed) : null;
  if (b) return `<span class="mark">${LOGOS[b]}</span>`;
  return trimmed ? `<span class="mark mark-fb">${esc(trimmed.slice(0, 1).toUpperCase())}</span>` : '';
};
const isPlain = (x: unknown): boolean => Boolean(x && typeof x === 'object' && !Array.isArray(x));
const asSnap = (v: unknown): Snap | null => {
  if (!isPlain(v)) return null;
  const s = v as Record<string, unknown>;
  const arrOk = (k: string) => s[k] === undefined || (Array.isArray(s[k]) && (s[k] as unknown[]).every(isPlain));
  const objOk = (k: string) => s[k] === undefined || s[k] === null || isPlain(s[k]);
  if (!['cards', 'ready', 'flying', 'gc_queue', 'done', 'bulletin', 'scorecard', 'capabilities', 'waves', 'tracks', 'workspaces'].every(arrOk)) return null;
  if (!['plan', 'release', 'policy', 'workflow', 'config_meta', 'routing', 'executors', 'telemetry', 'guard', 'busy_executors', 'host_health'].every(objOk)) return null;
  return s.unbound === true || Array.isArray(s.cards) || Array.isArray(s.flying) || Array.isArray(s.bulletin) || Array.isArray(s.scorecard) || Array.isArray(s.tracks) ? (s as Snap) : null;
};
const safeHttpUrl = (raw: string | null | undefined): string | null => {
  if (!raw || typeof raw !== 'string') return null;
  try { const u = new URL(raw); return u.protocol === 'https:' || u.protocol === 'http:' ? u.href : null; } catch { return null; }
};
function unpack(res: ToolBody): Snap | null {
  const direct = asSnap(res.structuredContent);
  if (direct) return direct;
  for (const b of res.content ?? []) {
    if (b.type === 'text' && b.text) { try { const s = asSnap(JSON.parse(b.text)); if (s) return s; } catch { /* next */ } }
  }
  return null;
}
function evsOf(list?: Ev[]): string {
  if (!Array.isArray(list) || !list.length) return '';
  return list.slice(-4).map((e) => `${e.event_type ?? ''} ${e.summary ?? ''}`.trim()).filter(Boolean).join(' · ');
}
function rowOf(t: Ticket, fallbackTarget: string): Row | null {
  if (!t.id) return null;
  const state = t.state || 'queued';
  const pctRaw = typeof t.progress_pct === 'number' && Number.isFinite(t.progress_pct) ? t.progress_pct : (PCT[state] ?? 0);
  return {
    id: t.id, title: t.title || t.id, state, wave: t.wave || 1, host: hostKey(t.host), executor: t.executor ?? '', mv: t.model_version ?? null, th: t.thinking ?? null,
    liveActivity: t.live_activity ?? '', pct: clamp(pctRaw), branch: t.branch ?? '', target: t.target_branch || fallbackTarget, mr: t.mr_url || null, iid: t.mr_iid ?? null,
    elapsed: typeof t.elapsed_s === 'number' && Number.isFinite(t.elapsed_s) ? t.elapsed_s : null,
    events: evsOf(t.events), updatedAt: t.updated_at ?? null, gate: t.merge_gate ?? null,
  };
}
function rowsOf(s: Snap): Row[] {
  const target = s.target_branch ?? '';
  const out: Row[] = [];
  for (const t of [...(s.flying ?? []), ...(s.ready ?? []), ...(s.done ?? [])]) { const r = rowOf(t, target); if (r) out.push(r); }
  return out;
}
type TrackView = { rep: Row; attempts: number; history: Array<{ id: string; state: string; title: string }> };
const rowKeyOf = (r: Row): string => r.iid != null ? `mr:${r.iid}` : (r.branch.trim() ? `h:${r.host || 'local'}:w${r.wave}:br:${r.branch.trim()}` : `id:${r.id}`);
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
const daysOf = (s: Snap): Day[] => {
  const bag = s.scorecard_by_host;
  if (bag && scoreHost !== 'all' && Array.isArray(bag[scoreHost])) return bag[scoreHost]!;
  if (bag && Array.isArray(bag.all)) return bag.all;
  return Array.isArray(s.scorecard) ? s.scorecard : [];
};
function liveDay(s: Snap): Day | undefined { const ds = daysOf(s); return ds.find((d) => d.live) ?? ds[ds.length - 1]; }
function selectedDay(s: Snap): Day | undefined { const ds = daysOf(s); return scoreKey ? (ds.find((d) => d.key === scoreKey) ?? liveDay(s)) : liveDay(s); }
function dayDelta(s: Snap, day: Day): number | null {
  if (!day.runs) return null;
  const ds = daysOf(s), i = ds.findIndex((d) => d.key === day.key);
  for (let j = i - 1; j >= 0; j -= 1) { const prev = ds[j]; if (prev && prev.runs > 0) return Math.round((day.avg - prev.avg) * 10) / 10; }
  return null;
}
function poolFor(id: string, tel: Telemetry | null, poolMap?: Record<string, string>): Pool | null {
  if (!tel?.pools) return null;
  const target = poolMap?.[id] ?? id;
  if (tel.pools[target]) return tel.pools[target]!;
  const lo = target.toLowerCase();
  for (const [k, p] of Object.entries(tel.pools)) {
    if (k.toLowerCase() === lo || p.pool.toLowerCase() === lo) return p;
  }
  return null;
}
const execPill = (exec: string, mv?: string | null, th?: string | null): string => {
  const base = mv || exec || '未分配';
  return th ? `${base} · ${th}` : base;
};
function visibleBulletinsOf(s: Snap, rows: Row[], nowMs = Date.now()): { allB: Bulletin[]; visibleB: Bulletin[]; hiddenFeedCount: number } {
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
function bulletinMax(s: Snap): number { return (s.bulletin ?? []).reduce((m, b) => Math.max(m, b.seq), 0); }
function bulletinTotalOf(s: Snap): number {
  return typeof s.bulletin_total === 'number' && Number.isFinite(s.bulletin_total) ? Math.max(0, Math.floor(s.bulletin_total)) : (s.bulletin ?? []).length;
}
function bulletinTodayOf(s: Snap): number {
  if (typeof s.bulletin_today === 'number' && Number.isFinite(s.bulletin_today)) return Math.max(0, Math.floor(s.bulletin_today));
  const start = localTodayStartMs();
  return (s.bulletin ?? []).filter((b) => { const ms = Date.parse(b.ts); return Number.isFinite(ms) && ms >= start; }).length;
}
function contextBand(guard: Guard, comp: number, ctxTok: number | null): { level: 'ok' | 'warn' | 'critical'; ceiling: number; pct: number } {
  const ceiling = num0(guard.context_ceiling, 0) || num0(guard.observed_compact_tokens, 0) || 512000;
  const ratio = ctxTok && ceiling > 0 ? ctxTok / ceiling : 0;
  const limit = num0(guard.compaction_warn_count, 6);
  const fallback: 'ok' | 'warn' | 'critical' = ratio >= 0.90 || comp >= limit ? 'critical' : ratio >= 0.70 ? 'warn' : 'ok';
  const level = guard.context_level === 'ok' || guard.context_level === 'warn' || guard.context_level === 'critical' ? guard.context_level : fallback;
  return { level, ceiling, pct: ctxTok && ceiling > 0 ? Math.min(100, Math.round(ratio * 100)) : 0 };
}
function waterLine(ctxTok: number | null, ceiling: number, pct: number, comp: number): string {
  const ctx = ctxTok ? `${fmtTok(ctxTok)} / ~${fmtTok(ceiling)} (${pct}%)` : `— / ~${fmtTok(ceiling)}`;
  return lang === 'en' ? `${t('ctx')} ${ctx} · ${comp} ${t('compactWord')}` : `${t('ctx')} ${ctx} · ${t('compactWord')} ${comp} ${t('times')}`;
}

let canLink = false, connected = false, pending = false, again = false, refreshing = false, tab = 0;
let debtOpen = false, briefOpen = false, showRel = false, showDone = false, hostPopOpen = false, wsPopOpen = false;
let isGlobalSurface = false, lockedByConversation = false, selectedWorkspace: string | null = null;
let boardView: 'stream' | 'digest' = 'digest', boardFilter: 'all' | 'active' | 'warn' | 'done' = 'all', boardTicket: string | null = null, boardLimit = 40;
let scoreMode: 'version' | 'executor' = 'version', showLegacy = false, scoreKey: string | null = null, scoreHost = 'all', rawCfgOpen = false;
let guardPinned: boolean | null = null;
let docSeq = 0;
let docPreview: { title: string; text: string; err?: string } | null = null;
const openTasks = new Set<string>(), openGates = new Set<string>(), openMrFiles = new Set<string>(), openMs = new Set<string>(), openStream = new Set<number>(), openDims = new Set<string>();
const detailCache = new Map<string, { data?: DetailBody | null; loading?: boolean; err?: string }>();
let seenSeq = 0, booted = false, lastViewHtml = '', lastSyncIso = '', timer: ReturnType<typeof setTimeout> | undefined, last: Snap = {};
function elapsedHtml(sec: number | null | undefined, ticking: boolean): string {
  const text = esc(dur(sec));
  if (!ticking || sec == null || !Number.isFinite(sec)) return text;
  const n = Math.max(0, Math.floor(sec));
  return `<span class="tick-elapsed" data-elapsed="${n}">${text}</span>`;
}
let connState: 'ok' | 'stale' | 'lost' = 'ok', pollFails = 0;

const app = new App({ name: 'Hufu', version: PANEL_VERSION }, {});
type ThemePref = 'auto' | 'light' | 'dark';
let themePref: ThemePref = (() => {
  try {
    const v = window.localStorage.getItem('hufu.theme');
    return v === 'light' || v === 'dark' || v === 'auto' ? v : 'auto';
  } catch { return 'auto'; }
})();
let hostTheme: 'light' | 'dark' | null = null;
const mediaDark = typeof window.matchMedia === 'function' ? window.matchMedia('(prefers-color-scheme: dark)') : null;
const resolvedTheme = (): 'light' | 'dark' => themePref === 'auto' ? (hostTheme ?? (mediaDark?.matches ? 'dark' : 'light')) : themePref;
const uiToken = (): string => ((window as Window & { __HUFU_UI_TOKEN__?: string }).__HUFU_UI_TOKEN__ ?? '');
const readCaps = (): void => {
  const c = app.getHostCapabilities();
  canLink = Boolean(c?.openLinks);
  isGlobalSurface = connected && !c?.message && !c?.updateModelContext;
};
type HostPaint = { theme?: 'light' | 'dark'; styles?: { variables?: Parameters<typeof applyHostStyleVariables>[0] } };

const brandLogoHtml = typeof __HUFU_LOGO_URI__ === 'string' && __HUFU_LOGO_URI__
  ? `<img class="brand-logo" src="${__HUFU_LOGO_URI__}" alt="虎符" width="26" height="26">`
  : '';
board.innerHTML = `<div class="hufu"><header class="hdr"><div class="brand">${brandLogoHtml}<h1>虎符</h1><span class="ver-pill" id="ver-pill">v${esc(PANEL_VERSION)}</span><span class="repo" id="repo"></span></div><div class="hdr-right"><button type="button" class="host-pill" id="host-pill" data-act="host-health" hidden></button><span class="hdr-meta" id="hdr-meta">连接中</span><span class="sync-live" id="sync-live" hidden></span><span class="sync-ts" id="sync-ts"></span><button type="button" class="refresh-btn" id="refresh-btn" data-act="refresh" title="立即对账刷新" aria-label="刷新">↻</button><button type="button" class="lang-btn" id="lang-btn" data-act="lang" title="中文 / English">中</button><button type="button" class="theme-btn" id="theme-btn" data-act="theme" title="切换主题：跟随宿主/系统 / 暖白 / 暖暗"></button></div></header>
<div class="host-pop" id="ws-pop" hidden></div>
<div class="host-pop" id="host-pop" hidden></div>
<div class="conn-banner hidden" id="conn-banner"></div>
<p class="link-note" id="link-note"></p>
<nav class="tabs-bar" id="tabs" role="tablist"><button type="button" class="tab on" data-tab="0" role="tab" aria-selected="true"><span class="tab-label">总览</span></button><button type="button" class="tab" data-tab="1" role="tab" aria-selected="false"><span class="tab-label">战报</span> <span id="tl-badge" class="tab-badge"></span><span id="tl-dot" class="tab-dot hidden"></span></button><button type="button" class="tab" data-tab="2" role="tab" aria-selected="false"><span class="tab-label">评分</span> <span id="sc-num" class="tab-badge"></span></button><button type="button" class="tab" data-tab="3" role="tab" aria-selected="false"><span class="tab-label">策略</span></button></nav>
<main class="body" id="view" role="tabpanel"></main></div>`;

const need = (id: string): HTMLElement => { const n = document.getElementById(id); if (!n) throw new Error(`missing #${id}`); return n; };
const repoEl = need('repo'), verEl = need('ver-pill'), hostPillEl = need('host-pill'), hostPopEl = need('host-pop'), wsPopEl = need('ws-pop'), metaEl = need('hdr-meta'), liveEl = need('sync-live'), syncEl = need('sync-ts'), connEl = need('conn-banner'), refreshEl = need('refresh-btn'), langBtn = need('lang-btn'), themeEl = need('theme-btn'), linkEl = need('link-note'), tabsEl = need('tabs'), viewEl = need('view'), tlBadgeEl = need('tl-badge'), dotEl = need('tl-dot'), scEl = need('sc-num');
const applyTheme = (): void => {
  const eff = resolvedTheme();
  document.documentElement.setAttribute('data-theme', eff);
  document.documentElement.setAttribute('data-theme-pref', themePref);
  try { applyDocumentTheme(eff); } catch {}
  themeEl.textContent = themePref === 'auto' ? '◐ 跟随' : themePref === 'light' ? '☀ 暖白' : '☾ 暖暗';
  themeEl.title = `当前：${themePref === 'auto' ? `跟随宿主/系统 (${eff === 'dark' ? '暗色' : '浅色'})` : themePref === 'light' ? '锁定暖白' : '锁定暖暗'} · 点击切换`;
  themeEl.setAttribute('aria-pressed', themePref !== 'auto' ? 'true' : 'false');
};
const applyCtx = (ctx?: HostPaint | null): void => {
  if (ctx?.theme === 'dark' || ctx?.theme === 'light') hostTheme = ctx.theme;
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
  applyTheme();
};
mediaDark?.addEventListener?.('change', () => { if (themePref === 'auto' && !hostTheme) applyTheme(); });
applyTheme();
const tabBtns = (): HTMLButtonElement[] => [...tabsEl.querySelectorAll<HTMLButtonElement>(':scope > .tab')];
const applyLang = (): void => {
  const labels = [t('navOverview'), t('navFeed'), t('navScore'), t('navPolicy')];
  tabBtns().forEach((b, i) => {
    const label = b.querySelector('.tab-label');
    if (label) label.textContent = labels[i] ?? '';
  });
  langBtn.textContent = lang === 'zh' ? '中' : 'EN';
  langBtn.setAttribute('aria-pressed', lang === 'en' ? 'true' : 'false');
  refreshEl.title = t('refresh');
  refreshEl.setAttribute('aria-label', t('refresh'));
};
applyLang();

function syncChrome(rows: Row[]): void {
  const repo = [last.repo || '当前仓库', last.target_branch].filter(Boolean).join(' · ');
  const wsList = last.workspaces ?? [];
  const showWsSwitcher = (wsList.length > 1 || (Boolean(last.unbound) && wsList.length > 0)) && (isGlobalSurface || !lockedByConversation);
  if (showWsSwitcher) {
    repoEl.innerHTML = `<button type="button" class="repo-btn" data-act="ws-toggle" aria-expanded="${wsPopOpen ? 'true' : 'false'}" title="切换观测项目（各项目库物理隔离）">${esc(repo)} ▾</button>`;
    if (wsPopOpen) {
      wsPopEl.hidden = false;
      wsPopEl.innerHTML = wsList.map((w) => {
        const badges = [
          w.attention ? `<span class="ws-b warn">待裁 ${num0(w.attention)}</span>` : '',
          w.ready ? `<span class="ws-b ready">待合 ${num0(w.ready)}</span>` : '',
          w.active ? `<span class="ws-b accent">在飞 ${num0(w.active)}</span>` : '',
        ].filter(Boolean).join('');
        const label = [w.name, w.target_branch].filter(Boolean).join(' · ');
        return `<button type="button" class="ws-item ${w.current ? 'on' : ''}" data-act="ws-pick" data-ws="${esc(w.id)}"><span>${w.current ? '✓ ' : ''}${esc(label)}</span>${badges}</button>`;
      }).join('');
    } else {
      wsPopEl.hidden = true;
    }
  } else {
    wsPopOpen = false;
    wsPopEl.hidden = true;
    if (repoEl.textContent !== repo || repoEl.children.length > 0) repoEl.textContent = repo;
  }
  const hostCounts = new Map<string, number>();
  for (const r of rows) {
    if (!ACTIVE.has(r.state)) continue;
    const h = hostTxt(r.host);
    hostCounts.set(h, (hostCounts.get(h) ?? 0) + 1);
  }
  const hasHold = (last.cards ?? []).length > 0 || rows.some((r) => HOLD.has(r.state));
  const hasRun = rows.some((r) => ACTIVE.has(r.state));
  const hasReady = rows.some((r) => r.state === 'ready_to_merge');
  const hostLine = [...hostCounts.entries()].map(([k, v]) => `${k} ${v}`).join(' · ');
  const tone = hasHold ? 'human' : hasRun ? 'run' : hasReady ? 'live' : '';
  const statusText = hasHold ? `待拍板 ${(last.cards ?? []).length || rows.filter((r) => HOLD.has(r.state)).length}` : hostLine || (hasReady ? '待合入' : '待命中');
  if (tone) metaEl.setAttribute('data-tone', tone); else metaEl.removeAttribute('data-tone');
  const dotCls = hasHold ? 'warn' : hasRun ? 'accent' : hasReady ? 'ready' : '';
  const dotHtml = dotCls ? `<span class="dot ${dotCls}"></span>` : '';
  metaEl.innerHTML = `${dotHtml}<span>${esc(statusText)}</span>`;
  const hh = last.host_health;
  if (hh && typeof hh.mem_avail_gib === 'number' && typeof hh.mem_total_gib === 'number') {
    const zDot = hh.zone === 'red' ? 'err' : hh.zone === 'yellow' ? 'warn' : 'accent';
    const inF = typeof hh.in_flight === 'number' ? hh.in_flight : 0;
    hostPillEl.hidden = false;
    hostPillEl.className = `host-pill zone-${esc(hh.zone || 'green')}`;
    hostPillEl.setAttribute('aria-expanded', hostPopOpen ? 'true' : 'false');
    hostPillEl.innerHTML = `<span class="dot ${zDot}"></span><span>内存余 ${esc(num(hh.mem_avail_gib))}/${esc(num(hh.mem_total_gib))}G · 在飞 ${esc(String(inF))}</span>`;
    if (hostPopOpen) {
      const loadStr = hh.load1 != null && hh.load_ratio != null ? `${num(hh.load1)} (${num(hh.load_ratio)}x/核)` : 'N/A';
      hostPopEl.hidden = false;
      hostPopEl.innerHTML = `<span><b>${esc(hostTxt(hh.host))}</b> · 状态 ${esc(hh.zone)}${hh.reason ? ` (${esc(hh.reason)})` : ''}</span><span>磁盘余 ${esc(num(hh.disk_avail_gib ?? 0))}G (${esc(num(hh.disk_used_pct ?? 0))}% 已用)</span><span>负载 ${esc(loadStr)} · ${esc(String(hh.cpu_cores ?? 0))} 核</span><span>60s 429: ${esc(String(hh.recent_429_count_60s ?? 0))}</span>`;
    } else {
      hostPopEl.hidden = true;
    }
  } else {
    hostPillEl.hidden = true;
    hostPopEl.hidden = true;
  }
  const syncLabel = connState === 'ok'
    ? (last.synced_at || lastSyncIso ? `上次同步 ${clockSec(last.synced_at || lastSyncIso)}` : '')
    : '已断开';
  syncEl.classList.toggle('disconnected', connState !== 'ok');
  if (syncEl.textContent !== syncLabel) syncEl.textContent = syncLabel;
  const verMismatch = Boolean(last.server_version && last.server_version !== PANEL_VERSION);
  const verText = verMismatch ? `v${PANEL_VERSION} ≠ v${last.server_version}` : `v${PANEL_VERSION}`;
  if (verEl.textContent !== verText) verEl.textContent = verText;
  verEl.classList.toggle('warn', verMismatch);
  const hotNow = rows.some((r) => HOT.has(r.state));
  liveEl.hidden = connState !== 'ok';
  liveEl.classList.toggle('fly', connState === 'ok' && hotNow);
  liveEl.classList.toggle('idle', connState === 'ok' && !hotNow);
  if (connState === 'stale') {
    connEl.className = 'conn-banner stale';
    connEl.textContent = 'MCP 服务已重启，当前看板已断开，请关闭并重新打开虎符面板';
  } else if (connState === 'lost') {
    connEl.className = 'conn-banner';
    connEl.innerHTML = '<span>看板轮询连续失败，正在自动重试…</span><button type="button" class="conn-retry" data-act="reconnect">立即重试</button>';
  } else if (verMismatch) {
    connEl.className = 'conn-banner';
    connEl.textContent = '面板与 MCP 后端版本不一致，请重启 MCP 或重新打开虎符面板';
  } else {
    connEl.className = 'conn-banner hidden';
    connEl.textContent = '';
  }
  refreshEl.classList.toggle('spin', refreshing);
  tabBtns().forEach((b, i) => { const on = i === tab; b.classList.toggle('on', on); b.setAttribute('aria-selected', on ? 'true' : 'false'); });
  const { visibleB } = visibleBulletinsOf(last, rows);
  const bLen = visibleB.length;
  const bStr = bLen > 0 ? String(bLen) : '';
  if (tlBadgeEl.textContent !== bStr) tlBadgeEl.textContent = bStr;
  dotEl.classList.toggle('hidden', !(booted && tab !== 1 && visibleB.some((b) => b.seq > seenSeq)));
  const live = liveDay(last);
  const scStr = live && live.runs > 0 ? num(live.avg) : '';
  if (scEl.textContent !== scStr) scEl.textContent = scStr;
}

function accept(snap: Snap): void {
  const first = !booted;
  const prevWs = last.workspace_id;
  const sameWs = Boolean(prevWs && snap.workspace_id && prevWs === snap.workspace_id);
  const isPartial = snap.bulletin === undefined && snap.scorecard === undefined && !snap.unbound;
  last = sameWs && isPartial ? { ...last, ...snap } : snap;
  lastSyncIso = snap.synced_at || new Date().toISOString();
  if (prevWs && snap.workspace_id && prevWs !== snap.workspace_id) {
    detailCache.clear(); openTasks.clear(); openGates.clear(); openMrFiles.clear(); openMs.clear(); openStream.clear(); openDims.clear();
    boardTicket = null; scoreKey = null; hostPopOpen = false; seenSeq = bulletinMax(snap);
    docPreview = null;
    docSeq += 1;
  }
  if (first && !isPartial) { seenSeq = bulletinMax(snap); booted = true; }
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

function releaseHTML(rel: Release | null | undefined): string {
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

function gateBannerHTML(r: Row, g?: MergeGateView | null): string {
  if (!g) return '';
  const open = openGates.has(r.id);
  const blocked = g.checks.find((k) => !k.ok);
  const msg = blocked ? `卡在「${blocked.label}」：${blocked.detail ?? g.substate}` : (g.substate || '门禁已全绿，排队自动合入');
  const rawHtml = `<div class="gate-mini">${g.checks.map((c) => `<div class="gate-item"><span>${c.ok ? '✓' : '✕'} ${esc(c.label)}</span><span class="${c.ok ? 'ok' : 'bad'}">${esc(c.detail ?? '')}</span></div>`).join('')}</div>`;
  const dotTone = g.tone === 'err' ? 'err' : g.tone === 'warn' ? 'warn' : r.state === 'merged' ? 'ok' : r.state === 'ready_to_merge' ? 'ready' : 'accent';
  return `<div class="gate-box"><div class="gate-banner ${g.tone}"><span class="dot ${dotTone}"></span><span>${clean(msg)}</span><button type="button" class="text-link" data-act="gate-raw" data-id="${esc(r.id)}">${open ? '收起技术门禁 ▴' : `查看 ${g.checks.length} 项门禁 ▸`}</button></div><div class="acc ${open ? 'open' : ''}"><div class="acc-in">${open ? rawHtml : ''}</div></div></div>`;
}

function mrPreviewHTML(r: Row, mr?: MrDetail | null): string {
  if (!mr) return '';
  const filesOpen = openMrFiles.has(r.id);
  const mrBadgeCls = mr.state === 'merged' ? 'ok' : mr.state === 'closed' ? 'err' : 'accent';
  const mrStateTxt = mr.state === 'merged' ? '已合并' : mr.state === 'closed' ? '已关闭' : '开放中';
  const ciCls = mr.ci_state === 'success' ? 'ok' : mr.ci_state === 'failed' ? 'err' : (mr.ci_state === 'running' || mr.ci_state === 'pending') ? 'warn' : 'muted';
  const jobsHtml = (mr.jobs ?? []).slice(0, 6).map((j) => {
    const jc = j.status === 'success' || j.status === 'passed' ? 'ok' : j.status === 'failed' ? 'err' : j.status === 'running' ? 'warn' : 'muted';
    return `<span class="mr-job ${jc}">${esc(j.name)} · ${esc(j.status)}</span>`;
  }).join('');
  const files = mr.files ?? [];
  const filesHtml = files.slice(0, 12).map((f) => `<div class="mr-file"><span class="mr-fpath">${esc(f.path)}</span><span class="mr-fstat">${f.added ? `<em>+${f.added}</em>` : ''}${f.removed ? `<del>-${f.removed}</del>` : ''}</span></div>`).join('');
  const desc = (mr.description ?? '').trim().slice(0, 240);
  return `<div class="mr-preview">
    <div class="mr-pv-hd"><span><span class="st-pill ${mrBadgeCls}">${esc(mrStateTxt)}</span> <b>!${mr.iid}</b> ${clean(mr.title)}</span><span class="st-pill ${ciCls}">CI: ${esc(mr.ci_state || '未知')}</span></div>
    <div class="mr-pv-meta"><code>${esc(mr.source_branch)} → ${esc(mr.target_branch)}</code><span>+${num0(mr.additions)} / -${num0(mr.deletions)} · ${files.length} 个文件</span></div>
    ${desc ? `<div class="mr-pv-desc">${clean(desc)}${(mr.description ?? '').length > 240 ? '…' : ''}</div>` : ''}
    ${jobsHtml ? `<div class="mr-jobs">${jobsHtml}</div>` : ''}
    ${files.length ? `<div><button type="button" class="text-link" data-act="mr-files" data-id="${esc(r.id)}">${filesOpen ? '收起改动文件 ▴' : `展开改动文件 (${files.length}) ▸`}</button><div class="acc ${filesOpen ? 'open' : ''}"><div class="acc-in"><div class="mr-files">${filesHtml}${files.length > 12 ? `<div class="mr-more">其余 ${files.length - 12} 个文件请外跳查看</div>` : ''}</div></div></div></div>` : ''}
  </div>`;
}

function tokenPair(inT?: number | null, outT?: number | null): string | null {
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
  return `<div class="ledger-panel"><div class="ledger-grid ${isModelWithTok ? '' : 'two'}">${grid}</div><div class="lg-trace">${opts.trace ? `<div>溯源：<code>${esc(opts.trace)}</code></div>` : ''}${opts.receipt ? `<div>回执：${clean(opts.receipt)}</div>` : ''}</div></div>`;
}

function taskDetailHTML(r: Row): string {
  const cache = detailCache.get(r.id);
  const det = cache?.data;
  const disps = det?.dispatches ?? [];
  const latest = disps[0];
  const liveAct = r.liveActivity || det?.ticket?.live_activity || latest?.live_activity;
  const actionLine = liveAct ? `当前动作：${clean(liveAct)}` : r.events ? `最近状态：${clean(r.events)}` : stLabel(r.state);
  const gate = r.state === 'ready_to_merge' ? (det?.merge_gate ?? r.gate ?? null) : null;
  const url = safeHttpUrl(det?.mr_detail?.web_url ?? det?.ticket?.mr_url ?? r.mr);
  const extBtn = canLink && url ? `<button type="button" class="text-link" data-act="link" data-url="${esc(url)}">${url.includes('/pull/') ? 'GitHub ↗' : '外部打开 ↗'}</button>` : '';
  const dispNote = disps.length ? disps.slice(0, 2).map((d) => {
    const t = tokenPair(d.input_tokens, d.output_tokens);
    return `${d.role === 'review' ? '复核' : '编码'} ${execPill(d.executor, d.model_version, d.thinking)} · ${d.duration_ms != null ? durMs(d.duration_ms) : d.state}${t ? ` · ${t}` : ''}`;
  }).join('；') : '';
  const ageTag = r.updatedAt ? fmtAgo(Math.max(0, Math.floor((Date.now() - Date.parse(r.updatedAt)) / 1000))) : '';
  const diagHint = r.state === 'failed' || r.state === 'ready_to_merge' || HOLD.has(r.state)
    ? `<div style="font-size:11.5px;color:var(--warn)">诊断建议：目标分支 ${esc(r.target || 'main')} 如有整合合入/变基，可在主对话执行 <code>hufu_reconcile</code> 对账</div>`
    : '';
  return `<div class="task-detail"><div>${actionLine}${cache?.loading && !det ? '（拉取详情…）' : ''}</div>${diagHint}<div class="tech-line"><span>票号 <b>${esc(r.id)}</b></span><span>宿主机 <b>${esc(hostTxt(r.host))}</b></span><span>执行器 <b>${esc(execPill(r.executor, r.mv, r.th))}</b></span><span>耗时 <b>${elapsedHtml(r.elapsed, HOT.has(r.state))}</b></span>${ageTag && ageTag !== '—' ? `<span>更新 <b>${esc(ageTag)}</b></span>` : ''}${r.iid != null ? `<span>关联 <b>#${r.iid}</b></span>` : ''}</div>${dispNote ? `<div style="font-size:12px;color:var(--muted)">轮次账本：${esc(dispNote)}</div>` : ''}${det?.mr_detail ? mrPreviewHTML(r, det.mr_detail) : ''}${gate ? gateBannerHTML(r, gate) : ''}<div class="detail-foot"><span style="font-size:11.5px;color:var(--subtle)">分支 ${esc(r.branch || '—')}</span><span style="display:inline-flex;gap:10px">${extBtn}<button type="button" class="text-link" data-act="jump-ticket" data-id="${esc(r.id)}">查看流水 ↗</button></span></div></div>`;
}

function fmtAgo(sec?: number | null): string {
  if (sec == null || !Number.isFinite(sec) || sec < 0) return '—';
  const s = Math.floor(sec);
  if (s < 60) return '刚刚';
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} 分钟前`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h} 小时前`;
  return `${Math.floor(h / 24)} 天前`;
}

function handoffMeta(ho?: HandoffCompass | null): { label: string; cls: 'ok' | 'warn' | 'err' | 'muted' } {
  const hasOtherSlots = Boolean(ho?.slots?.length);
  switch (ho?.diagnostic) {
    case 'bad_header': return { label: '首行格式异常', cls: 'warn' };
    case 'worktree_skipped': return { label: 'Worktree 已跳过', cls: 'muted' };
    case 'unsafe': return { label: '路径受阻', cls: 'err' };
    case 'other_window': return { label: '本窗待建档', cls: 'warn' };
    case 'over_budget': return { label: '超限需瘦身', cls: 'warn' };
    case 'stale': return { label: '已陈旧', cls: 'warn' };
    case 'due': return { label: ho?.pending_refresh ? '等待写入' : '本窗待刷新', cls: 'warn' };
    case 'missing': return hasOtherSlots ? { label: '本窗待建档', cls: 'warn' } : { label: '无交接快照', cls: 'err' };
  }
  switch (ho?.freshness) {
    case 'fresh':
    case 'warming': return { label: '本窗已建档', cls: 'ok' };
    case 'due': return { label: ho?.pending_refresh ? '等待写入' : '本窗待刷新', cls: 'warn' };
    case 'over_budget': return { label: '超限需瘦身', cls: 'warn' };
    case 'stale': return { label: '已陈旧', cls: 'warn' };
    case 'other_window': return { label: '本窗待建档', cls: 'warn' };
    default: return hasOtherSlots ? { label: '本窗待建档', cls: 'warn' } : { label: '无交接快照', cls: 'err' };
  }
}

function tileClass(state: string): string {
  if (state === 'merged') return 'mx-ok';
  if (state === 'ready_to_merge' || state === 'merging') return 'mx-ready';
  if (state === 'launching' || state === 'running' || state === 'reviewing') return 'mx-run';
  if (HOLD.has(state)) return 'mx-warn';
  if (state === 'failed') return 'mx-err';
  if (state === 'stopped') return 'mx-cancel';
  return 'mx-idle';
}

function tileOrder(state: string): number {
  if (state === 'merged') return 0;
  if (state === 'ready_to_merge' || state === 'merging') return 1;
  if (state === 'reviewing' || state === 'running' || state === 'launching') return 2;
  if (HOLD.has(state)) return 3;
  if (state === 'queued') return 4;
  if (state === 'failed') return 5;
  return 6;
}

function matrixProgressHTML(scopeRows: Row[], label: string, archivedN = 0): string {
  const total = scopeRows.length;
  if (!total && archivedN <= 0) return '';
  let doneN = 0, readyN = 0, activeN = 0, holdN = 0, queuedN = 0, failN = 0, cancelN = 0;
  for (const r of scopeRows) {
    if (r.state === 'merged') doneN += 1;
    else if (r.state === 'ready_to_merge' || r.state === 'merging') readyN += 1;
    else if (r.state === 'launching' || r.state === 'running' || r.state === 'reviewing') activeN += 1;
    else if (HOLD.has(r.state)) holdN += 1;
    else if (r.state === 'queued') queuedN += 1;
    else if (r.state === 'stopped') cancelN += 1;
    else failN += 1;
  }
  const effTotal = total - cancelN;
  const pct = effTotal <= 0 ? (archivedN > 0 ? 100 : 0) : (doneN === effTotal ? 100 : Math.min(99, Math.round((100 * doneN) / effTotal)));
  const buckets = [
    { cls: 'mx-ok', text: '已合', n: doneN },
    { cls: 'mx-ready', text: '待合', n: readyN },
    { cls: 'mx-run', text: '进行', n: activeN },
    { cls: 'mx-warn', text: '待裁', n: holdN },
    { cls: 'mx-idle', text: '排队', n: queuedN },
    { cls: 'mx-err', text: '异常', n: failN },
    { cls: 'mx-cancel', text: '已取消', n: cancelN },
  ];
  let cellsHtml = '';
  if (total > 0 && total <= 200) {
    const sorted = [...scopeRows].sort((a, b) => (tileOrder(a.state) - tileOrder(b.state)) || ((Date.parse(b.updatedAt || '') || 0) - (Date.parse(a.updatedAt || '') || 0)) || a.id.localeCompare(b.id));
    cellsHtml = sorted.map((r) => `<button type="button" class="mx-cell ${tileClass(r.state)}" data-act="focus-task" data-id="${esc(r.id)}" title="${esc(`${r.id} · ${rawTitle(r.title)} · ${r.executor || '未分配'} · ${stLabel(r.state)}`)}"></button>`).join('');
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

function overviewHTML(s: Snap, rows: Row[]): string {
  if (s.unbound) {
    const wsCount = (s.workspaces ?? []).length;
    return `<div class="ov-id"><b>未绑定项目工作区</b></div><p class="editorial-lead">当前面板尚未锚定具体项目库（各项目按 <code>.hufu</code> 物理隔离，绝不跨仓混显）。${wsCount > 0 ? '请点击顶部工作区下拉切换观测项目，或在当前会话调用一次虎符工具自动绑定。' : '请在当前项目会话调用一次虎符工具以绑定工作区。'}</p>`;
  }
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
  const guardOpen = guardPinned === null ? band.level === 'critical' : guardPinned;

  const activeTracks = tracks.filter((x) => ACTIVE.has(x.rep.state)).length;
  const readyTracks = tracks.filter((x) => x.rep.state === 'ready_to_merge').length;
  const mergedTracks = tracks.filter((x) => x.rep.state === 'merged').length;
  const cards = s.cards ?? [];

  let lead = s.plan?.goal ? clean(s.plan.goal) : '当前尚无进行中的多路任务，提交工单即可自动调度并托管状态。';
  if (highRisk) {
    lead = `主会话已压缩 ${comp} 次${priorDebt ? `，且检测到前轮尚余 ${priorDebt} 项未收口欠账` : ''}，已自动重锚防偏移；建议适时新开窗口接棒。`;
  } else if (cards.length > 0) {
    lead = `共 ${tracks.length} 条推进线（进行 ${activeTracks} · 已合 ${mergedTracks}）；目前有 ${cards.length} 项需要你在主对话拍板，其余后台照常推进。`;
  } else if (activeTracks > 0 || readyTracks > 0) {
    lead = `后台正并行推进 ${activeTracks} 项、待合入 ${readyTracks} 项（累计已合 ${mergedTracks}/${tracks.length}），主会话可随时无缝换窗接棒。`;
  }

  const debtDetailBody = debtItems.length
    ? debtItems.map((it) => `<button type="button" class="debt-item-btn" data-act="focus-task" data-id="${esc(it.id)}"><span>${esc(it.id)} · ${clean(rawTitle(it.title || it.id))}</span><span class="debt-st">${esc(it.substate || stLabel(it.state))} ↗</span></button>`).join('')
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
  const waterTxt = waterLine(ctxTok, band.ceiling, band.pct, comp);
  const hoFile = String(ho?.file_path ?? '').replace(/\\/g, '/');
  const hoOwner = ho?.owner && /^[0-9a-f]{6,24}$/i.test(ho.owner) && hoFile.startsWith('.hufu/handoffs/') ? ho.owner.toLowerCase() : '';
  const tagShort = adoptOwner || (ho?.active_conv ? String(ho.active_conv).slice(0, 8) : '');
  const resumeCmd = tagShort ? `接棒 ${tagShort}` : '接棒';
  const reassureBody = ho?.exists
    ? `<span>双锚已落盘（<code>STATE.md</code> + <code>${esc(ho.file_path || '.hufu/HANDOFF.md')}</code>），新开窗口可随时无缝接棒。${highRisk ? '<br>建议换窗口令：' : ' '}<code>${esc(resumeCmd)}</code></span>`
    : adoptOwner
      ? `<span>状态已落盘 <code>.hufu/STATE.md</code>（${esc(fmtBytes(stateBytes))}），可用其他窗口交接槽位：<code>${esc(resumeCmd)}</code></span>`
      : `<span>状态已落盘 <code>.hufu/STATE.md</code>（${esc(fmtBytes(stateBytes))}）<br>随时新开窗口无缝接棒，后台任务不断线。</span>`;

  const guardCard = `<article class="paper-card"><div class="guard-hd"><h2>${esc(t('guardTitle'))}</h2><div class="guard-tags"><button type="button" class="doc-pill" data-act="doc" data-doc="state">STATE.md</button><button type="button" class="doc-pill" data-act="doc" data-doc="handoff"${hoOwner ? ` data-owner="${esc(hoOwner)}"` : ''}>HANDOFF.md</button></div></div><div class="guard-list"><div class="guard-row"><span class="guard-k">状态罗盘 · 水位</span><span class="guard-v ${band.level === 'critical' ? 'err' : band.level === 'warn' ? 'warn' : ''}">${esc(waterTxt)}${band.level === 'critical' ? (lang === 'en' ? ' · new window' : ' · 建议换新窗') : ''}</span></div><div class="guard-row"><div><div class="guard-k">防偏移自动锚定</div><div class="guard-sub">压缩或版本变化时自动钉回目标与未清事项</div></div><span class="guard-v ok">已重锚 ${reanch} 次</span></div>${debtHtml}<div class="guard-row"><div><div class="guard-k">语义罗盘 · 交接快照 <span class="compass-pill ${hm.cls}">${esc(hm.label)}</span></div><div class="guard-sub">${hoSub}</div></div><span class="guard-v ${hm.cls === 'err' ? 'err' : hm.cls === 'warn' ? 'warn' : ''}">${hoRight}</span></div>${ho?.exists ? `<div class="ho-prog"><span style="width:${hoFill}%"></span></div>` : ''}<div class="guard-sub">STATE · ${esc(fmtBytes(stateBytes))}</div></div><div class="state-reassure"><span class="dot ${highRisk || hm.cls === 'warn' ? 'warn' : hm.cls === 'err' ? 'err' : 'accent'}"></span>${reassureBody}</div></article>`;
  const guardShell = `<div class="health-bar lvl-${band.level}"><button type="button" class="health-main" data-act="guard-toggle" aria-expanded="${guardOpen ? 'true' : 'false'}"><span class="dot ${band.level === 'critical' ? 'err' : band.level === 'warn' ? 'warn' : 'ok'}"></span><span class="health-txt">${esc(waterTxt)}</span><span class="health-caret">${guardOpen ? '▴' : '▸'}</span></button><button type="button" class="doc-pill" data-act="doc" data-doc="state">STATE.md</button><button type="button" class="doc-pill" data-act="doc" data-doc="handoff"${hoOwner ? ` data-owner="${esc(hoOwner)}"` : ''}>HANDOFF.md</button></div><div class="acc ${guardOpen ? 'open' : ''}"><div class="acc-in">${guardOpen ? guardCard : ''}</div></div>`;

  const decisionCard = cards.length ? (() => {
    const first = cards[0]!, opts = parseCardOptions(first);
    return `<div class="decision-card"><button type="button" class="decision-btn" data-act="brief" aria-expanded="${briefOpen ? 'true' : 'false'}"><span class="decision-l"><span class="dot warn"></span><span>待你拍板（${cards.length} 项）：${clean(rawTitle(first.title || first.ticket_id))}</span></span><span class="decision-r">${briefOpen ? '收起' : '展开查看'}</span></button><div class="acc ${briefOpen ? 'open' : ''}"><div class="acc-in"><div class="brief-body"><div>${clean(first.body || first.title)}</div>${opts.length ? `<div class="brief-opts">${opts.map((o, i) => `<div class="brief-opt"><b>方案 ${i + 1}</b><span>${esc(o)}</span></div>`).join('')}</div>` : ''}<div class="brief-foot"><span>请在主对话回复裁定，其余并行任务不受影响</span><button type="button" class="text-link" data-act="jump-ticket" data-id="${esc(first.ticket_id)}">查看流水 ↗</button></div></div></div></div></div>`;
  })() : '';

  const taskOrder = (st: string): number => {
    if (st === 'launching' || st === 'running' || st === 'reviewing') return 0;
    if (HOLD.has(st)) return 1;
    if (st === 'ready_to_merge' || st === 'merging') return 2;
    if (st === 'queued') return 3;
    if (st === 'failed') return 4;
    if (st === 'merged') return 5;
    return 6;
  };
  const dotClsFor = (st: string): string => {
    if (st === 'merged') return 'ok';
    if (st === 'ready_to_merge') return 'ready';
    if (st === 'launching' || st === 'running' || st === 'reviewing' || st === 'merging') return 'accent';
    if (HOLD.has(st)) return 'warn';
    if (st === 'failed') return 'err';
    return '';
  };

  const nowMs = Date.now();
  const archivedN = allRepRows.filter((r) => isArchivedRow(r, nowMs)).length;
  const visibleRows = (showDone ? allRepRows : allRepRows.filter((r) => !isArchivedRow(r, nowMs)))
    .sort((a, b) => (taskOrder(a.state) - taskOrder(b.state)) || ((Date.parse(b.updatedAt || '') || 0) - (Date.parse(a.updatedAt || '') || 0)) || a.id.localeCompare(b.id));
  const matrixHtml = matrixProgressHTML(visibleRows, showDone ? '全盘进度（含历史）' : '活跃与今日进度', archivedN);

  const cliCounts = new Map<string, number>();
  for (const r of allRepRows.filter((x) => FLYING_EXEC.has(x.state))) {
    if (!r.executor) continue;
    cliCounts.set(r.executor, (cliCounts.get(r.executor) ?? 0) + 1);
  }
  const cliChips = [...cliCounts.entries()].slice(0, 3).map(([ex, n]) => `<span class="grp-cli">${mark(ex)}${esc(ex)}${n > 1 ? ` ×${n}` : ''}</span>`).join('');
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
  if (vMerged > 0) statParts.push(`${showDone ? '已合' : '今日已合'} ${vMerged}`);
  const statText = statParts.length ? `${statParts.join(' · ')}（共 ${visibleRows.length}）` : `共 ${visibleRows.length}`;

  const rowsHtml = visibleRows.map((r) => {
    const open = openTasks.has(r.id);
    const cliTag = r.executor ? `<span class="cli-chip">${mark(r.executor)}<span>${esc(execPill(r.executor, r.mv, r.th))}</span></span>` : '';
    const ageSec = r.updatedAt ? Math.max(0, Math.floor((nowMs - Date.parse(r.updatedAt)) / 1000)) : null;
    const validTs = Boolean(r.updatedAt && Number.isFinite(Date.parse(r.updatedAt)));
    const lagHint = ageSec != null && (r.state === 'failed' || ((r.state === 'ready_to_merge' || HOLD.has(r.state)) && ageSec >= 7200)) ? ` (${fmtAgo(ageSec)})` : '';
    const timeHint = validTs ? ` · ${clock(r.updatedAt!)}${lagHint}` : (lagHint ? ` · ${lagHint.slice(2, -1)}` : '');
    const stTxt = `${r.state === 'ready_to_merge' && r.gate ? r.gate.substate : stLabel(r.state)}${timeHint}`;
    return `<div class="task-row" data-task-id="${esc(r.id)}"><button type="button" class="task-btn" data-act="detail" data-id="${esc(r.id)}" aria-expanded="${open ? 'true' : 'false'}"><span class="task-main"><code class="tk-id">${esc(r.id)}</code><span class="task-name">${clean(rawTitle(r.title))}</span></span><span class="task-status">${cliTag}<span>${esc(stTxt)}</span><span class="dot ${dotClsFor(r.state)}"></span></span></button><div class="acc ${open ? 'open' : ''}"><div class="acc-in">${open ? taskDetailHTML(r) : ''}</div></div></div>`;
  }).join('') || `<p class="empty">${archivedN > 0 ? `${esc(t('noActive'))} ${archivedN} ${esc(t('histTail'))}` : esc(t('emptyTickets'))}</p>`;

  const hiddenHint = !showDone && archivedN > 0 && visibleRows.length > 0 ? ` · 已折叠完结 ${archivedN}` : '';
  const toggleDoneBtn = archivedN > 0 ? `<button type="button" class="text-link" data-act="toggle-done">${showDone ? '仅看在推进' : `查看已完结 (${archivedN})`}</button>` : '';
  const subBar = `<div class="grp-subbar"><span>${esc(TRACK[s.tracker_kind ?? 'auto'] ?? '自动')} · ${esc(MODE[s.workflow?.review_mode ?? 'single'] ?? '单审')}${esc(hiddenHint)}</span><span>${toggleDoneBtn ? `${toggleDoneBtn} · ` : ''}<button type="button" class="text-link" data-act="jump-feed">看实时流水 ↗</button></span></div>`;
  const queueCard = `<article class="grp-card"><div class="grp-hd"><span class="grp-hd-l"><span class="dot ${listDot}"></span><span class="grp-title">${esc(showDone ? t('allTasks') : t('activeToday'))}</span>${cliChips ? `<span class="grp-clis">${cliChips}</span>` : ''}</span><span class="grp-hd-r"><span class="grp-stat">${esc(statText)}</span></span></div><div class="grp-body">${subBar}${rowsHtml}</div></article>`;
  const bodyWaves = allRepRows.length ? `${matrixHtml}${queueCard}` : `<p class="empty">${esc(t('emptyTickets'))}</p>`;
  const todayN = bulletinTodayOf(s), totalN = bulletinTotalOf(s);
  const convShort = guard.active_conv ? String(guard.active_conv).slice(0, 8) : '';

  return `<div class="ov-id"><b>${esc(s.repo || t('repoFallback'))}</b>${s.target_branch ? `<span class="ov-branch">${esc(s.target_branch)}</span>` : ''}${convShort ? `<span class="ov-branch" title="当前绑定的主会话短 ID">会话 ${esc(convShort)}</span>` : ''}</div>
<p class="editorial-lead">${lead}</p>
<div class="nums-row"><div class="num-item"><span class="num-val accent">${activeTracks}</span><span class="num-lbl">${esc(t('parallel'))}</span></div><div class="num-item"><span class="num-val">${readyTracks}</span><span class="num-lbl">${esc(t('readyMerge'))}</span></div><div class="num-item" title="${esc(`${t('cum')} ${totalN}`)}"><span class="num-val">${todayN}</span><span class="num-lbl">${esc(t('todayPush'))}</span></div><div class="num-item"><span class="num-val ${band.level === 'critical' ? 'err' : band.level === 'warn' ? 'warn' : ''}">${comp} ${esc(t('times'))}</span><span class="num-lbl">${esc(t('compacts'))}</span></div></div>
${guardShell}${decisionCard}${releaseHTML(s.release)}
<section class="waves-sec">${bodyWaves}</section>`;
}

function sumBulletinUsage(list: Bulletin[]): { inT: number | null; outT: number | null; cacheT: number | null; totalKnown: number } {
  const seen = new Set<string>();
  let inSum = 0, outSum = 0, cacheSum = 0;
  let hasIn = false, hasOut = false, hasCache = false;
  for (const b of list) {
    const key = (b as { dispatch_id?: string | null }).dispatch_id ? `d:${(b as { dispatch_id?: string | null }).dispatch_id}` : `s:${b.seq}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (typeof b.input_tokens === 'number' && Number.isFinite(b.input_tokens)) { hasIn = true; inSum += Math.max(0, Math.floor(b.input_tokens)); }
    if (typeof b.output_tokens === 'number' && Number.isFinite(b.output_tokens)) { hasOut = true; outSum += Math.max(0, Math.floor(b.output_tokens)); }
    if (typeof b.cache_read_tokens === 'number' && Number.isFinite(b.cache_read_tokens)) { hasCache = true; cacheSum += Math.max(0, Math.floor(b.cache_read_tokens)); }
  }
  return { inT: hasIn ? inSum : null, outT: hasOut ? outSum : null, cacheT: hasCache ? cacheSum : null, totalKnown: (hasIn ? inSum : 0) + (hasOut ? outSum : 0) };
}

function statePillMeta(state?: string | null, label?: string | null, level?: Level): { text: string; cls: 'ok' | 'warn' | 'err' | 'accent' | 'muted' } {
  if (state === 'merged') return { text: stLabel('merged'), cls: 'ok' };
  if (state === 'ready_to_merge' || state === 'merging') return { text: stLabel(state), cls: 'accent' };
  if (state === 'stopped') return { text: stLabel('stopped'), cls: 'muted' };
  if (state === 'failed') return { text: stLabel('failed'), cls: 'err' };
  if (state && HOLD.has(state)) return { text: stLabel(state), cls: 'warn' };
  if (state && ACTIVE.has(state)) return { text: stLabel(state), cls: 'accent' };
  if (level === 'err') return { text: label || stLabel('failed'), cls: 'err' };
  if (level === 'warn') return { text: label || (lang === 'en' ? 'Blocked' : '卡点'), cls: 'warn' };
  if (level === 'ok') return { text: label || (lang === 'en' ? 'Update' : '进展'), cls: 'accent' };
  return { text: label || (lang === 'en' ? 'Update' : '进展'), cls: 'muted' };
}

function boardHTML(s: Snap, rows: Row[]): string {
  const rowById = new Map(rows.map((r) => [r.id, r]));
  const { allB, visibleB, hiddenFeedCount } = visibleBulletinsOf(s, rows);

  const totalUsage = sumBulletinUsage(allB);
  const subParts = [`${visibleB.length} / ${t('cum')} ${bulletinTotalOf(s)} ${t('feedSub')}`, totalUsage.inT !== null || totalUsage.outT !== null ? `已上报外模 ${fmtK(totalUsage.totalKnown)} tok` : ''].filter(Boolean).join(' · ');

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
      const sp = statePillMeta(r?.state, latest.label, latest.level);
      const u = sumBulletinUsage(list);
      const msDur = list.find((x) => x.duration_ms != null)?.duration_ms ?? (r?.elapsed != null ? r.elapsed * 1000 : null);
      const hasTok = u.inT !== null || u.outT !== null;
      const hasModel = list.some((x) => x.role === 'impl' || x.role === 'review');
      const metaBits = [clock(r?.updatedAt || latest.ts), hostTxt(latest.host || r?.host), msDur != null ? `耗时 ${durMs(msDur)}` : '', hasTok ? `${fmtK(u.totalKnown)} tok` : ''].filter(Boolean).join(' · ');
      const trace = [tid, r?.iid != null ? `#${num0(r.iid)}` : '', execPill(latest.executor, latest.model_version, latest.thinking)].filter(Boolean).join(' · ');
      const ledger = ledgerBoxHTML({ role: hasModel ? 'impl' : null, isEngine: !hasModel, actionType: latest.label || '进展', durMs: msDur, inT: u.inT, outT: u.outT, cacheT: u.cacheT, trace, receipt: latest.detail || latest.text });
      return `<article class="ms-card"><button type="button" class="ms-btn" data-act="ms" data-id="${esc(tid)}" aria-expanded="${isOpen ? 'true' : 'false'}"><div class="ms-top"><span class="st-pill ${sp.cls}">${esc(sp.text)}</span><span>${esc(hostTxt(latest.host || r?.host))} · <code>${esc(tid)}</code></span></div><div class="ms-title">${clean(rawTitle(latest.title || r?.title || tid))}</div><div class="ms-meta">${esc(metaBits)}</div></button><div class="acc ${isOpen ? 'open' : ''}"><div class="acc-in"><div class="ms-body"><div class="ms-steps">${list.slice(0, 6).reverse().map((x) => `<div>${esc(clock(x.ts))} · <b>${esc(x.label || '')}</b> ${clean(x.text)}</div>`).join('')}</div>${ledger}</div></div></div></article>`;
    };
    const entries = [...byTk.entries()];
    const shown = entries.slice(0, boardLimit);
    const emptyDigestMsg = !showDone && hiddenFeedCount > 0
      ? `${esc(t('feedFold'))} ${hiddenFeedCount} ${esc(t('feedFoldTail'))}`
      : esc(t('digestEmpty'));
    const contentHtml = `<div class="milestone-list">${shown.map(renderMsCard).join('') || `<p class="empty">${emptyDigestMsg}</p>`}</div>` + (entries.length > boardLimit ? `<button type="button" class="more-btn" data-act="bmore">加载更多 (${entries.length - boardLimit})</button>` : '');
    return `<div><h2 class="sec-title">${esc(t('waterfall'))}</h2><div class="board-sub" style="margin-top:4px">${esc(subParts || '暂无交付记录')}</div></div>${switchBar}${stateFilterBar}${contentHtml}`;
  }

  const filtered = visibleB.filter((b) => matchFilter(b, rowById.get(b.ticket_id)));
  const shownStream = filtered.slice(0, boardLimit);
  const listHtml = shownStream.map((b) => {
    const seq = num0(b.seq), open = openStream.has(seq), isModel = b.role === 'impl' || b.role === 'review';
    const r = rowById.get(b.ticket_id);
    const sp = statePillMeta(r?.state, b.label, b.level);
    const tok = tokenPair(b.input_tokens, b.output_tokens);
    const brief = [b.duration_ms != null ? `耗时 ${durMs(b.duration_ms)}` : '', tok || (b.label || '引擎动作')].filter(Boolean).join(' · ');
    const ledger = ledgerBoxHTML({ role: b.role, isEngine: !isModel, actionType: b.label, durMs: b.duration_ms, inT: b.input_tokens, outT: b.output_tokens, cacheT: b.cache_read_tokens, trace: `${b.ticket_id} · ${execPill(b.executor, b.model_version, b.thinking)}`, receipt: b.detail || b.text });
    return `<article class="diary-item"><div class="diary-eyebrow"><span class="st-pill ${sp.cls}">${esc(b.label || sp.text)}</span><span>#${seq} · ${esc(clock(b.ts))} · <code class="tk-id">${esc(b.ticket_id)}</code> · ${esc(hostTxt(b.host))}</span></div><div class="diary-headline">${clean(rawTitle(b.title || b.ticket_id))}</div><div class="diary-summary">${clean(b.text)}</div><div class="diary-foot"><button type="button" data-act="tl" data-seq="${seq}">${open ? '收起账本' : `${esc(brief)} · 展开账本`}</button><button type="button" data-act="ftk" data-id="${esc(b.ticket_id)}">${boardTicket === b.ticket_id ? '显示全部' : `仅看 ${esc(b.ticket_id)}`}</button></div><div class="acc ${open ? 'open' : ''}"><div class="acc-in">${open ? ledger : ''}</div></div></article>`;
  }).join('');
  const moreHtml = filtered.length > boardLimit ? `<button type="button" class="more-btn" data-act="bmore">加载更多 (${filtered.length - boardLimit})</button>` : '';
  return `<div><h2 class="sec-title">${esc(t('waterfall'))} · ${visibleB.length}</h2><div class="board-sub" style="margin-top:4px">${esc(subParts || '暂无流水')}</div></div>${switchBar}${stateFilterBar}<div class="diary-list">${listHtml || `<p class="empty">${!showDone && hiddenFeedCount > 0 ? `${esc(t('feedFold'))} ${hiddenFeedCount} ${esc(t('feedFoldTail'))}` : esc(t('feedEmpty'))}</p>`}</div>${moreHtml}`;
}

function mergeExecModels(models: Model[], prevScoreByExec?: Map<string, number>): Model[] {
  const byExec = new Map<string, Model[]>();
  for (const m of models) { const k = m.executor || m.id; const list = byExec.get(k) ?? []; list.push(m); byExec.set(k, list); }
  const out: Model[] = [], r1 = (v: number) => Math.round(v * 10) / 10;
  for (const [id, list] of byExec) {
    const runs = list.reduce((s, x) => s + x.runs, 0), wt = Math.max(1, runs);
    const wAvg = (fn: (x: Model) => number) => runs ? r1(list.reduce((s, x) => s + fn(x) * x.runs, 0) / wt) : 0;
    const roles = new Set(list.map((x) => x.role));
    const role = roles.size > 1 || roles.has('编码 · 复核') ? '编码 · 复核' : list[0]!.role;
    const rework = list.reduce((s, x) => s + x.rework, 0), intercepts = list.reduce((s, x) => s + (x.intercepts ?? 0), 0), passes = list.reduce((s, x) => s + (x.passes ?? 0), 0), infra_fails = list.reduce((s, x) => s + (x.infra_fails ?? 0), 0);
    const inf = { timeout: 0, slots: 0, turns: 0, quota: 0 };
    for (const x of list) if (x.infra_breakdown) { inf.timeout += x.infra_breakdown.timeout; inf.slots += x.infra_breakdown.slots; inf.turns += x.infra_breakdown.turns; inf.quota += x.infra_breakdown.quota; }
    const vers = [...new Set(list.filter((x) => !x.legacy).map((x) => x.id))];
    const score = wAvg((x) => x.score);
    const prev = prevScoreByExec?.get(id);
    const moved = list.filter((x) => x.runs > 0 && x.delta !== 0);
    const movedRuns = moved.reduce((s, x) => s + x.runs, 0);
    const delta = prev != null && runs > 0
      ? r1(score - prev)
      : movedRuns > 0 ? r1(moved.reduce((s, x) => s + x.delta * x.runs, 0) / movedRuns) : 0;
    out.push({ id: vers.length === 1 ? `${id} (${vers[0]})` : id, executor: id, legacy: false, role, score, delta, rel: wAvg((x) => x.rel), low_rev: wAvg((x) => x.low_rev), quality: wAvg((x) => x.quality), eff: wAvg((x) => x.eff), runs, rework, intercepts, passes, avg_dur_s: wAvg((x) => x.avg_dur_s), first_pass_rate: runs ? r1(100 * (runs - rework) / runs) : 0, final_pass_rate: wAvg((x) => x.final_pass_rate ?? 0), infra_fails, infra_rate: r1(100 * infra_fails / Math.max(1, runs + infra_fails)), infra_breakdown: inf });
  }
  return out.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
}
function prevExecScoreMap(s: Snap, day: Day | undefined): Map<string, number> | undefined {
  if (!day) return undefined;
  const ds = daysOf(s);
  const i = ds.findIndex((d) => d.key === day.key);
  const map = new Map<string, number>();
  for (let j = i - 1; j >= 0; j -= 1) {
    const prev = ds[j];
    if (!prev || prev.runs <= 0) continue;
    for (const m of mergeExecModels(prev.models ?? [])) {
      const id = m.executor || m.id;
      if (m.runs > 0 && !map.has(id)) map.set(id, m.score);
    }
  }
  return map.size ? map : undefined;
}
function topOf(rows: Model[]): number {
  return rows.reduce((m, x) => (num0(x.runs) > 0 && typeof x.score === 'number' && Number.isFinite(x.score) ? Math.max(m, x.score) : m), 0);
}

function modelRowHTML(m: Model, topScore: number, badge = ''): string {
  const open = openDims.has(m.id), runs = num0(m.runs), intercepts = num0(m.intercepts), passes = num0(m.passes);
  const fp = m.first_pass_rate ?? (runs ? Math.round((1000 * (runs - num0(m.rework))) / runs) / 10 : 0);
  const human = runs <= 0
    ? '当日仅记录基建异常，未计入模型分'
    : m.role === '独立复核'
      ? `复核 ${runs} 次，有效拦截 ${intercepts} 次、放行 ${passes} 次，均耗 ${dur(m.avg_dur_s)}`
      : `完成 ${runs} 次，一次通过率 ${num(fp)}%，均耗 ${dur(m.avg_dur_s)}`;
  const deltaNum = typeof m.delta === 'number' && Number.isFinite(m.delta) ? m.delta : 0;
  const dStr = deltaNum > 0 ? `+${num(deltaNum)}` : deltaNum < 0 ? num(deltaNum) : '';
  const inf = num0(m.infra_fails), br = m.infra_breakdown;
  const infBits = br ? [num0(br.turns) ? `轮次 ${num0(br.turns)}` : '', num0(br.timeout) ? `超时 ${num0(br.timeout)}` : '', num0(br.slots) ? `满槽 ${num0(br.slots)}` : '', num0(br.quota) ? `限流 ${num0(br.quota)}` : ''].filter(Boolean).join(' · ') : '';
  const infNote = inf > 0 ? `<div class="infra-note">基建异常 ${inf} 次 (${num(m.infra_rate ?? 0)}% · 不扣模型分)${infBits ? `：${esc(infBits)}` : ''}</div>` : '';
  const dimsHtml = DIMS.map(([lb, k, max, cls]) => {
    const val = typeof m[k] === 'number' && Number.isFinite(m[k]) ? m[k] : 0;
    return `<div class="dim-item"><div class="dim-hd"><span>${lb} (${max})</span><b>${num(val)}</b></div><div class="dim-track"><div class="dim-fill ${cls} ${val >= max && m.score === topScore ? 'top' : ''}" style="width:${Math.min(100, (val / max) * 100)}%"></div></div></div>`;
  }).join('');
  return `<article class="score-row"><div class="sc-r1"><div class="sc-left">${mark(m.executor || m.id)}<span class="sc-name">${esc(m.id)}</span><span class="sc-role">${esc(m.role)}${badge ? ` · ${esc(badge)}` : ''}</span></div><div class="sc-right"><span class="sc-num">${runs > 0 ? num(m.score) : '—'}</span>${dStr ? `<span class="sc-delta ${deltaNum >= 0 ? 'up' : 'dn'}">${esc(dStr)}</span>` : ''}</div></div><div class="sc-human">${esc(human)}</div><button type="button" class="dim-toggle" data-act="sdim" data-id="${esc(m.id)}">${open ? '收起 4 维分项 ▴' : '查看 4 维分项 ▸'}</button><div class="acc ${open ? 'open' : ''}"><div class="acc-in"><div class="dim-grid">${dimsHtml}</div>${infNote}</div></div></article>`;
}

function scoreHTML(s: Snap): string {
  const ds = daysOf(s), day = selectedDay(s);
  const rawModels = day?.models ?? [];
  const dRuns = day ? num0(day.runs) : 0;
  const lead = day && rawModels.length
    ? `${day.live ? '今日' : String(day.label ?? '')}综合评分 ${dRuns > 0 ? num(day.avg) : '—'}，样本 ${dRuns} 次，一次通过率 ${num(day.first_pass)}%。`
    : t('scoreLeadEmpty');
  const bars = ds.map((d) => {
    const on = day?.key === d.key, rCnt = num0(d.runs), h = rCnt > 0 ? Math.max(14, Math.round(clamp(d.avg))) : 8;
    const tierCls = rCnt <= 0 ? 'empty' : d.avg >= 90 ? 'tier-ok' : d.avg >= 75 ? 'tier-warn' : 'tier-err';
    return `<button type="button" class="day-btn ${on ? 'on' : ''} ${d.live ? 'live' : ''}" data-act="day" data-key="${d.live ? 'live' : esc(d.key)}"><span class="day-val ${tierCls}">${rCnt > 0 ? num(d.avg) : '—'}</span><span class="day-col"><span class="day-fill ${tierCls}" style="height:${h}%"></span></span><span class="day-lbl">${d.live ? '今日' : esc(d.label)}</span></button>`;
  }).join('');
  const delta = day ? dayDelta(s, day) : null;
  const hosts = s.scorecard_by_host
    ? [{ key: 'all', label: t('hostAll') }, { key: 'local', label: t('hostLocal') }, ...Object.keys(s.scorecard_by_host).filter((k) => k !== 'all' && k !== 'local').map((k) => ({ key: k, label: k }))]
    : [];
  const activeHost = hosts.some((h) => h.key === scoreHost) ? scoreHost : 'all';
  const hostBar = hosts.length
    ? `<div class="filter-bar"><div class="seg-tabs" role="group" aria-label="主机">${hosts.map((h) => `<button type="button" class="seg-tab ${activeHost === h.key ? 'on' : ''}" data-act="shost" data-host="${esc(h.key)}">${esc(h.label)}</button>`).join('')}</div></div>`
    : '';
  let listHtml = `<p class="empty">${esc(t('scoreEmpty'))}</p>`;
  if (day && rawModels.length) {
    if (scoreMode === 'executor') {
      const merged = mergeExecModels(rawModels, prevExecScoreMap(s, day));
      const topScore = topOf(merged);
      listHtml = merged.map((m) => modelRowHTML(m, topScore)).join('');
    } else {
      const ver = rawModels.filter((m) => !m.legacy), leg = rawModels.filter((m) => m.legacy);
      const shown = ver.length ? (showLegacy ? [...ver, ...leg] : ver) : rawModels;
      const topScore = topOf(shown);
      if (ver.length && leg.length) {
        listHtml = ver.map((m) => modelRowHTML(m, topScore)).join('')
          + `<button type="button" class="merged-toggle" data-act="legacy"><span>历史未标版本 (${leg.length} 条)</span><span>${showLegacy ? '收起' : '展开'}</span></button>`
          + (showLegacy ? leg.map((m) => modelRowHTML(m, topScore, '历史未标版本')).join('') : '');
      } else {
        listHtml = rawModels.map((m) => modelRowHTML(m, topScore, m.legacy ? '历史未标版本' : '')).join('');
      }
    }
  }
  return `<p class="editorial-lead">${esc(lead)}</p>
<div><div class="bench-top"><div style="font-size:12.5px;color:var(--muted)">${day ? `${day.live ? '今日实时' : esc(day.label)} · 样本 ${dRuns} 次 · 一次通过 ${num(day.first_pass)}%` : '7 日趋势'}</div><span class="bench-avg">${day && dRuns > 0 ? num(day.avg) : '—'}${delta != null && delta !== 0 ? `<small style="font:12px var(--sans);margin-left:6px;color:${delta > 0 ? 'var(--ok)' : 'var(--err)'}">${delta > 0 ? `+${num(delta)}` : num(delta)}</small>` : ''}</span></div><div class="day-strip">${bars}</div></div>
${hostBar}<div class="filter-bar"><div class="seg-tabs" role="group" aria-label="评分分组"><button type="button" class="seg-tab ${scoreMode === 'version' ? 'on' : ''}" data-act="smode" data-mode="version">${esc(t('byVersion'))}</button><button type="button" class="seg-tab ${scoreMode === 'executor' ? 'on' : ''}" data-act="smode" data-mode="executor">${esc(t('byExec'))}</button></div><span style="font-size:12px;color:var(--subtle)">复核拦截计正绩</span></div>
<div class="score-list">${listHtml}</div>`;
}

function policyHTML(s: Snap): string {
  const p = s.policy ?? {}, tel = s.telemetry ?? null, busyMap = s.busy_executors ?? {}, poolMap = s.executors?.pools;
  const capPct = num0(s.routing?.soft_cap_pct, 80);
  const codingList = s.executors?.coding ?? [], reviewList = s.executors?.review ?? [];
  const sortPool = (base: string[], pin?: string | null) => {
    const uniq = [...new Set([...(pin ? [pin] : []), ...base])];
    return uniq.map((id, idx) => {
      const pool = poolFor(id, tel, poolMap), used = pool?.used_pct ?? null;
      const capped = Boolean(pool?.soft_warn) || (used != null && used >= capPct);
      return { id, pin: id === pin, defaultFirst: !pin && idx === 0, pool, used, capped };
    });
  };
  const renderRows = (list: ReturnType<typeof sortPool>, fallbackTag: string) => {
    if (!list.length) return `<p class="empty">${esc(t('policyEmpty'))}</p>`;
    return list.map((r, i) => {
      const live = busyMap[r.id];
      const tag = r.pin ? '本会话置顶' : (r.defaultFirst ? '来自配置默认' : fallbackTag);
      const stateEl = live?.busy
        ? `<span class="rc-state busy"><span class="dot accent"></span>忙 · ${esc(live.ticket_id)} · ${elapsedHtml(live.elapsed_s, true)}</span>`
        : '<span class="rc-state idle">空闲</span>';
      const qHtml = r.pool && r.used != null
        ? `<div class="quota-row"><span>${num(r.used)}%</span><div class="q-track"><div class="q-fill ${r.capped ? 'hot' : r.used >= 60 ? 'warn' : ''}" style="width:${clamp(r.used)}%"></div><span class="q-cap-line"></span></div><span class="q-reset">${esc(resetTxt(r.pool.hours_to_reset) || (r.capped ? '超红线避让' : ''))}</span></div>`
        : '';
      return `<div class="rc-row ${r.capped ? 'capped' : ''}"><div class="rc-top"><span class="rc-rank ${i === 0 ? 'first' : ''}">${i + 1}</span><div class="rc-mid">${mark(r.id)}<span class="rc-name">${esc(r.id)}</span><span class="rc-tag">${esc(live ? `${hostTxt(live.host)} · ${tag}` : tag)}</span></div>${stateEl}</div>${qHtml}</div>`;
    }).join('');
  };

  const telHint = tel ? `额度来源 ${tel.source}${tel.stale ? ' (缓存)' : ''} · 红线 ${capPct}% 避让` : '按配置与置顶顺序派发';
  const trackerTxt = TRACK[s.tracker_kind ?? 'auto'] ?? '自动';
  const capsLine = (s.capabilities ?? []).filter((c) => c.enabled).map((c) => c.label || c.id).join(' · ');
  const tips = (s.plan?.tips ?? '').split(/\n+/).map((x) => x.trim()).filter(Boolean).join('；');
  const cm = s.config_meta;
  const profLine = cm?.active_profile ? `Profile=${cm.active_profile}` : '';
  const srcLine = cm?.sources?.length ? `来源：${cm.sources.join(' → ')}` : '';
  const ignLine = cm?.ignored_untrusted?.length ? `已屏蔽不可信仓库字段：${cm.ignored_untrusted.join(', ')}` : '';

  return `<article class="paper-card"><div class="pol-hd"><h3>${esc(t('whoCodes'))}</h3><span class="pol-hint">${esc(telHint)}</span></div><div class="pol-rule">优先使用本会话置顶或配置首选；接有额度遥测且超过 ${capPct}% 时自动切给下一位。</div><div class="route-list">${renderRows(sortPool(codingList, p.coding_pin), '顺位候补')}</div></article>
<article class="paper-card"><div class="pol-hd"><h3>${esc(t('whoReviews'))}</h3><span class="pol-hint">严禁同族自审</span></div><div class="pol-rule">写代码与做复核必须来自不同模型家族，任意一路打回即触发重修。</div><div class="route-list">${renderRows(sortPool(reviewList, p.review_pin), '异族复核')}</div></article>
<article class="paper-card"><div class="pol-hd"><h3>${esc(t('policyTitle'))}</h3></div><div class="spec-list"><div class="spec-row"><span class="spec-k">代码仓</span><span class="spec-v">${esc(trackerTxt)}</span></div><div class="spec-row"><span class="spec-k">复核策略</span><span class="spec-v">${esc(MODE[s.workflow?.review_mode ?? 'single'] ?? '单审')}</span></div><div class="spec-row"><span class="spec-k">自动合入</span><span class="spec-v">${s.auto_merge ? '已开启 · 异族复核与检查全绿后自动合入主干' : '关闭 · 等待人工确认合入'}</span></div><div class="spec-row"><span class="spec-k">自动清理</span><span class="spec-v">${s.gc_auto_delete ? '已开启 · 合入后安全回收隔离工作树' : '关闭 · 手动确认清理工作树'}</span></div><div class="spec-row"><span class="spec-k">防偏移护航</span><span class="spec-v">每次上下文压缩自动重锚总目标与前轮未收口欠账，状态持久化于 .hufu/STATE.md</span></div><div class="spec-row"><span class="spec-k">换窗接棒</span><span class="spec-v">转录达到阈值或多次压缩时提醒新开对话窗口，新窗口秒级无缝续接</span></div></div><button type="button" class="dim-toggle" data-act="rawcfg">${rawCfgOpen ? '收起原始配置与能力详情 ▴' : '查看原始配置与能力详情 ▸'}</button><div class="acc ${rawCfgOpen ? 'open' : ''}"><div class="acc-in"><div class="raw-cfg"><div>auto_merge=${String(Boolean(s.auto_merge))} · gc.auto_delete=${String(Boolean(s.gc_auto_delete))} · review_mode=${esc(s.workflow?.review_mode ?? 'single')} · tracker=${esc(s.tracker_kind ?? 'auto')}${profLine ? ` · ${esc(profLine)}` : ''}</div>${srcLine ? `<div>${esc(srcLine)}</div>` : ''}${ignLine ? `<div>${esc(ignLine)}</div>` : ''}${capsLine ? `<div>已启用能力：${esc(capsLine)}</div>` : ''}${tips ? `<div>战役锦囊：${clean(tips)}</div>` : ''}${p.note ? `<div>策略备注：${clean(p.note)}</div>` : ''}</div></div></div></article>`;
}

function docPreviewHTML(): string {
  if (!docPreview) return '';
  const note = docPreview.err ? `<p class="doc-err">${esc(docPreview.err)}</p>` : '';
  return `<div class="doc-pop" role="dialog" aria-label="${esc(docPreview.title)}"><div class="doc-pop-hd"><b>${esc(docPreview.title)}</b><button type="button" data-act="doc-close">${esc(t('close'))}</button></div>${note}<pre class="doc-pre">${esc(docPreview.text)}</pre></div>`;
}
function viewHTML(): string {
  const rows = rowsOf(last);
  const body = tab === 1 ? boardHTML(last, rows) : tab === 2 ? scoreHTML(last) : tab === 3 ? policyHTML(last) : overviewHTML(last, rows);
  return body + docPreviewHTML();
}

function captureFocus(): (() => void) | null {
  const ae = document.activeElement;
  if (!(ae instanceof HTMLElement) || !viewEl.contains(ae)) return null;
  if (ae.id) {
    const id = ae.id;
    return () => { const n = document.getElementById(id); if (n instanceof HTMLElement && viewEl.contains(n)) n.focus({ preventScroll: true }); };
  }
  const attrs = (['data-act', 'data-id', 'data-wave', 'data-key', 'data-ticket', 'data-tab'] as const)
    .map((k) => [k, ae.getAttribute(k)] as const)
    .filter((pair): pair is readonly [typeof pair[0], string] => pair[1] !== null);
  if (!attrs.length) return null;
  const sel = ae.tagName.toLowerCase() + attrs.map(([k, v]) => `[${k}="${CSS.escape(v)}"]`).join('');
  return () => { const n = viewEl.querySelector<HTMLElement>(sel); n?.focus({ preventScroll: true }); };
}

const stripElapsed = (html: string): string => html.replace(/<span class="tick-elapsed" data-elapsed="\d+">[^<]*<\/span>/g, '<span class="tick-elapsed"></span>');

function render(): void {
  if (connected) readCaps();
  if (booted && tab === 1) seenSeq = Math.max(seenSeq, bulletinMax(last));
  syncChrome(rowsOf(last));
  const nextHtml = viewHTML();
  if (stripElapsed(nextHtml) !== stripElapsed(lastViewHtml)) {
    const restoreFocus = captureFocus();
    lastViewHtml = nextHtml;
    viewEl.innerHTML = nextHtml;
    restoreFocus?.();
  }
  ensureTick();
}

async function loadDetail(id: string): Promise<void> {
  if (!id) return;
  const viewWs = last?.workspace_id || selectedWorkspace || '';
  detailCache.set(id, { ...detailCache.get(id), loading: true, err: '' });
  render();
  try {
    const res = await app.callServerTool({ name: 'hufu_ui_ticket_detail', arguments: { _ui_token: uiToken(), ticket_id: id, ...(viewWs ? { workspace: viewWs } : {}) } }) as ToolBody;
    if (last?.workspace_id && viewWs && last.workspace_id !== viewWs) return;
    if (res.isError) detailCache.set(id, { loading: false, err: res.content?.[0]?.text || '加载失败' });
    else detailCache.set(id, { loading: false, data: (res.structuredContent ?? null) as DetailBody | null });
  } catch {
    if (last?.workspace_id && viewWs && last.workspace_id !== viewWs) return;
    detailCache.set(id, { loading: false, err: '加载失败' });
  }
  render();
}

async function openDoc(doc: string, owner?: string): Promise<void> {
  if (doc !== 'state' && doc !== 'handoff') return;
  const seq = ++docSeq;
  const wsAt = selectedWorkspace;
  const viewWs = last?.workspace_id || selectedWorkspace;
  const title = doc === 'state' ? 'STATE.md' : 'HANDOFF.md';
  docPreview = { title, text: t('docLoading') };
  render();
  try {
    const args: Record<string, string> = { _ui_token: uiToken(), doc };
    if (doc === 'handoff' && owner && /^[0-9a-f]{6,24}$/i.test(owner)) args.owner = owner.toLowerCase();
    if (viewWs) args.workspace = viewWs;
    const res = await app.callServerTool({ name: 'hufu_ui_doc_preview', arguments: args }) as ToolBody;
    if (seq !== docSeq || wsAt !== selectedWorkspace || (last?.workspace_id && viewWs && last.workspace_id !== viewWs)) return;
    if (res.isError) docPreview = { title, text: '', err: res.content?.[0]?.text || t('docFail') };
    else {
      const sc = res.structuredContent && typeof res.structuredContent === 'object' ? res.structuredContent as { text?: string; truncated?: boolean } : {};
      const text = typeof sc.text === 'string' ? sc.text : (res.content?.[0]?.text ?? '');
      docPreview = { title, text: sc.truncated ? `${text}\n${t('docTrunc')}` : text };
    }
  } catch {
    if (seq !== docSeq || wsAt !== selectedWorkspace) return;
    docPreview = { title, text: '', err: t('docFail') };
  }
  render();
}

function nextPollMs(): number {
  const rows = rowsOf(last);
  const hot = rows.some((r) => HOT.has(r.state));
  const warm = (last.cards ?? []).length > 0 || rows.some((r) => r.state === 'ready_to_merge' || r.state === 'queued' || HOLD.has(r.state));
  const base = hot ? 1500 : warm ? 3000 : 8000;
  return connState === 'lost' || pollFails > 0 ? Math.min(24000, base * 2) : base;
}
const arm = (): void => {
  if (connState === 'stale' || pending || document.hidden || timer) return;
  timer = setTimeout((): void => { timer = undefined; void poll(); }, nextPollMs());
};
let againForce = false;
let tickTimer: ReturnType<typeof setInterval> | undefined;
function stopTick(): void {
  if (!tickTimer) return;
  clearInterval(tickTimer);
  tickTimer = undefined;
}
function tickElapsed(): void {
  if (document.hidden || connState !== 'ok') return;
  for (const node of document.querySelectorAll<HTMLElement>('.tick-elapsed')) {
    if (node.offsetParent === null) continue;
    const base = Number(node.dataset.elapsed);
    if (!Number.isFinite(base)) continue;
    const sync = Date.parse(node.dataset.sync || last.synced_at || lastSyncIso || '');
    const extra = Number.isFinite(sync) ? Math.max(0, Math.floor((Date.now() - sync) / 1000)) : 0;
    const next = dur(base + extra);
    if (node.textContent !== next) node.textContent = next;
  }
}
function ensureTick(): void {
  const flying = rowsOf(last).some((r) => HOT.has(r.state)) || Object.values(last.busy_executors ?? {}).some((b) => b.busy);
  if (!flying || document.hidden || connState !== 'ok') { stopTick(); return; }
  if (!tickTimer) tickTimer = setInterval(tickElapsed, 1000);
}
async function poll(force = false): Promise<void> {
  if (connState === 'stale' && !force) return;
  if (document.hidden && !force) return;
  if (pending) { again = true; againForce = againForce || force; return; }
  pending = true;
  if (force) { refreshing = true; syncChrome(rowsOf(last)); }
  try {
    const res = await app.callServerTool({ name: 'hufu_ui_poll', arguments: { _ui_token: uiToken(), ...(force ? { force: true } : {}), ...(selectedWorkspace ? { workspace: selectedWorkspace } : {}) } }) as ToolBody;
    if (!res.isError) {
      const snap = unpack(res);
      if (snap) { pollFails = 0; connState = 'ok'; accept(snap); render(); }
      else { pollFails += 1; if (connState !== 'stale' && pollFails >= 2) connState = 'lost'; }
    } else {
      const scErr = (res.structuredContent as { error?: unknown } | undefined)?.error;
      const errTxt = (res.content ?? []).map((c) => c.text ?? '').join(' ');
      if (scErr === 'token_stale' || /token_stale/i.test(errTxt)) {
        connState = 'stale';
      } else {
        pollFails += 1;
        if (connState !== 'stale' && pollFails >= 2) connState = 'lost';
      }
    }
  } catch {
    pollFails += 1;
    if (connState !== 'stale' && pollFails >= 2) connState = 'lost';
  }
  pending = false;
  refreshing = false;
  syncChrome(rowsOf(last));
  ensureTick();
  if (again && connState !== 'stale' && !document.hidden) {
    const nextForce = againForce;
    again = false;
    againForce = false;
    void poll(nextForce);
    return;
  }
  again = false;
  againForce = false;
  arm();
}

async function openMr(url: string): Promise<void> {
  const safe = safeHttpUrl(url);
  if (!safe) { linkEl.textContent = '无效票据链接'; return; }
  try { const r = await app.openLink({ url: safe }); linkEl.textContent = r.isError ? '无法打开链接' : ''; }
  catch { linkEl.textContent = '无法打开链接'; }
}

document.addEventListener('visibilitychange', (): void => {
  if (document.hidden) { if (timer) { clearTimeout(timer); timer = undefined; } stopTick(); return; }
  ensureTick();
  if (connState === 'stale') return;
  void poll();
});
let focusTimer: ReturnType<typeof setTimeout> | undefined;
window.addEventListener('focus', (): void => {
  if (focusTimer) clearTimeout(focusTimer);
  focusTimer = setTimeout((): void => {
    focusTimer = undefined;
    if (connState === 'stale' || document.hidden) return;
    if (timer) { clearTimeout(timer); timer = undefined; }
    void poll(true);
  }, 500);
});
board.addEventListener('click', (ev: MouseEvent): void => {
  const t = ev.target;
  if (!(t instanceof Element)) return;
  const btn = t.closest('[data-act], .tab');
  if (!(btn instanceof HTMLElement) || !board.contains(btn)) return;
  if (btn.classList.contains('tab')) {
    const idx = Number(btn.dataset.tab);
    if (Number.isInteger(idx) && idx >= 0 && idx <= 3 && idx !== tab) { tab = idx; render(); }
    return;
  }
  const act = btn.dataset.act ?? '';
  if (act === 'theme') {
    themePref = themePref === 'auto' ? 'light' : themePref === 'light' ? 'dark' : 'auto';
    try { window.localStorage.setItem('hufu.theme', themePref); } catch {}
    applyTheme();
    return;
  }
  if (act === 'lang') {
    lang = lang === 'zh' ? 'en' : 'zh';
    try { window.localStorage.setItem('hufu.lang', lang); } catch {}
    applyLang();
    render();
    return;
  }
  if (act === 'guard-toggle') {
    const guard = last.guard ?? {};
    const ctxTok = typeof guard.context_tokens === 'number' && guard.context_tokens > 0 ? guard.context_tokens : null;
    const openNow = guardPinned === null ? contextBand(guard, num0(guard.compactions), ctxTok).level === 'critical' : guardPinned;
    guardPinned = !openNow;
    render();
    return;
  }
  if (act === 'doc') { void openDoc(btn.dataset.doc ?? '', btn.dataset.owner); return; }
  if (act === 'doc-close') { docPreview = null; docSeq += 1; render(); return; }
  if (act === 'refresh' || act === 'reconnect') { void poll(true); return; }
  if (act === 'host-health') { hostPopOpen = !hostPopOpen; wsPopOpen = false; syncChrome(rowsOf(last)); return; }
  if (act === 'ws-toggle') { wsPopOpen = !wsPopOpen; hostPopOpen = false; syncChrome(rowsOf(last)); return; }
  if (act === 'ws-pick') {
    const id = btn.dataset.ws ?? '';
    wsPopOpen = false;
    if (id) {
      if (id !== selectedWorkspace) { docPreview = null; docSeq += 1; }
      selectedWorkspace = id;
      void poll(true);
    } else syncChrome(rowsOf(last));
    return;
  }
  if (act === 'link') { const url = btn.dataset.url; if (canLink && url) void openMr(url); return; }
  if (act === 'debt') { debtOpen = !debtOpen; render(); return; }
  if (act === 'brief') { briefOpen = !briefOpen; render(); return; }
  if (act === 'rel') { showRel = !showRel; render(); return; }
  if (act === 'rawcfg') { rawCfgOpen = !rawCfgOpen; render(); return; }
  if (act === 'legacy') { showLegacy = !showLegacy; render(); return; }
  if (act === 'toggle-done') { showDone = !showDone; render(); return; }
  if (act === 'gate-raw') { const id = btn.dataset.id ?? ''; if (id) { if (openGates.has(id)) openGates.delete(id); else openGates.add(id); render(); } return; }
  if (act === 'mr-files') { const id = btn.dataset.id ?? ''; if (id) { if (openMrFiles.has(id)) openMrFiles.delete(id); else openMrFiles.add(id); render(); } return; }
  if (act === 'bmore') { boardLimit += 40; render(); return; }
  if (act === 'focus-task') {
    const id = btn.dataset.id ?? '';
    if (!id) return;
    const targetRow = rowsOf(last).find((r) => r.id === id);
    if (targetRow && isArchivedRow(targetRow)) showDone = true;
    openTasks.add(id);
    void loadDetail(id);
    render();
    const escSel = typeof CSS !== 'undefined' && typeof CSS.escape === 'function' ? CSS.escape(id) : id.replace(/["\\]/g, '\\$&');
    const target = viewEl.querySelector(`[data-task-id="${escSel}"]`);
    if (target instanceof HTMLElement) target.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    return;
  }
  if (act === 'detail') {
    const id = btn.dataset.id ?? '';
    if (!id) return;
    if (openTasks.has(id)) { openTasks.delete(id); render(); }
    else { openTasks.add(id); void loadDetail(id); }
    return;
  }
  if (act === 'jump-feed') { tab = 1; boardView = 'stream'; boardFilter = 'all'; boardTicket = null; boardLimit = 40; render(); return; }
  if (act === 'jump-ticket') {
    const id = btn.dataset.id ?? '';
    const targetRow = id ? rowsOf(last).find((r) => r.id === id) : undefined;
    if (targetRow && isArchivedRow(targetRow)) showDone = true;
    tab = 1; boardView = 'stream'; boardFilter = 'all'; boardTicket = id || null; boardLimit = 40;
    if (id) openMs.add(id);
    render();
    return;
  }
  if (act === 'bview') { boardView = btn.dataset.mode === 'digest' ? 'digest' : 'stream'; boardLimit = 40; render(); return; }
  if (act === 'bfilter') { boardFilter = btn.dataset.mode === 'warn' || btn.dataset.mode === 'active' || btn.dataset.mode === 'done' ? btn.dataset.mode : 'all'; boardLimit = 40; render(); return; }
  if (act === 'clear-tk') { boardTicket = null; render(); return; }
  if (act === 'ftk') { const id = btn.dataset.id ?? ''; boardTicket = boardTicket === id ? null : id; render(); return; }
  if (act === 'ms') { const id = btn.dataset.id ?? ''; if (openMs.has(id)) openMs.delete(id); else openMs.add(id); render(); return; }
  if (act === 'tl') { const seq = Number(btn.dataset.seq); if (openStream.has(seq)) openStream.delete(seq); else openStream.add(seq); render(); return; }
  if (act === 'day') { scoreKey = !btn.dataset.key || btn.dataset.key === 'live' ? null : btn.dataset.key; render(); return; }
  if (act === 'smode') { scoreMode = btn.dataset.mode === 'executor' ? 'executor' : 'version'; render(); return; }
  if (act === 'shost') { scoreHost = btn.dataset.host || 'all'; scoreKey = null; render(); return; }
  if (act === 'sdim') { const id = btn.dataset.id ?? ''; if (openDims.has(id)) openDims.delete(id); else openDims.add(id); render(); return; }
});

void (async (): Promise<void> => {
  let inputHadCwd = false;
  app.ontoolinput = (p): undefined => {
    const arg = (p as { arguments?: Record<string, unknown> } | undefined)?.arguments;
    inputHadCwd = Boolean(arg && typeof arg.cwd === 'string' && arg.cwd.trim());
    if (inputHadCwd) lockedByConversation = true;
    return undefined;
  };
  app.ontoolresult = (p: Parameters<NonNullable<App['ontoolresult']>>[0]): void => {
    const s = asSnap(p.structuredContent);
    if (!s) return;
    if (!isGlobalSurface && inputHadCwd && !s.unbound) {
      lockedByConversation = true;
      if (s.workspace_id) selectedWorkspace = s.workspace_id;
    }
    accept(s);
    render();
    if (timer) { clearTimeout(timer); timer = undefined; }
    if (s.bulletin === undefined && !s.unbound) void poll();
    else arm();
  };
  app.onhostcontextchanged = (ctx: Parameters<NonNullable<App['onhostcontextchanged']>>[0]): void => { applyCtx(ctx); if (connected) { readCaps(); render(); } };
  await app.connect();
  connected = true;
  readCaps();
  applyCtx(app.getHostContext());
  render();
  void poll();
})();
