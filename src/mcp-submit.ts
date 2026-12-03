import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { allowedPatternsOverlap, applySlot, saveSlotPort } from './slots.ts';
import type { HufuStore } from './store.ts';
import { isTrackerBinding, syncBoundTrackerIssuesBestEffort, syncPlanTracker } from './tracker-sync.ts';
import { assertSha40, fileMatchesAllowed, hasUnsupportedAllowedGlob, isSha40, isStreamId, normalizeRepoPath, normalizeReviewGroup, normalizeTicketSpec, normalizeTimeoutSeconds, streamIdFromTags, type CampaignPlan, type SessionPolicy, type TicketRecord, type TicketSpec, type TrackerSnapshot } from './types.ts';
import { isInsideReal, isSelfPluginDir, normFsPath, readRecentWorkspaces, resolveWorkspace } from './workspace.ts';
import { type Ctx, DONE, admissionCfgFor, admissionFor, asObj, clearKickPending, isAutoMergeActive, depsOf, ensureFreshHostHealth, errRes, getKickPending, isExternalAutopilotLive, maybeReloadConfig, okRes, presentTicket, redactWorkflowForView, setKickPending, setKickPendingDirect, strArr } from './mcp-snapshot.ts';

const submitRes = (data: unknown) => okRes(data, `【虎符 · 派单】\n${JSON.stringify(data)}`);

type CardStore = { db: Pick<DatabaseSync, 'prepare'>; dbDir: string };
type OpenCardCounts = { repo: string; open_cards: number };
const countOpenCards = (db: Pick<DatabaseSync, 'prepare'>): number => Number((db.prepare(`SELECT COUNT(*) AS n FROM cards WHERE decision IS NULL`).get() as { n: number }).n);
const positiveInt = (v: unknown): number | null => typeof v === 'number' && Number.isInteger(v) && v > 0 ? v : null;

/** 配置加载器不认识的新增预算键由派单侧窄读取；显式非法值等同未配置，不阻断旧配置。 */
function openCardLimit(c: Ctx): number | null {
  try {
    const raw = JSON.parse(fs.readFileSync(c.cfgPath, 'utf8')) as { budgets?: { max_open_cards?: unknown } };
    return positiveInt(raw.budgets?.max_open_cards);
  } catch { return null; }
}

/** 跨仓仅只读打开近期工作区数据库；任何条目失败都只跳过，不影响本仓派发。 */
function foreignOpenCards(selfFile: string): OpenCardCounts[] {
  const out: OpenCardCounts[] = [], seen = new Set<string>([normFsPath(selfFile)]);
  for (const entry of readRecentWorkspaces()) {
    try {
      const common = resolveWorkspace(entry.root).gitCommonDir;
      if (!common) continue;
      const file = path.join(common, 'hufu', 'hufu.sqlite'), key = normFsPath(file);
      if (seen.has(key)) continue;
      seen.add(key);
      const target = !fs.existsSync(`${file}-shm`) ? `${pathToFileURL(file).href}?immutable=1&mode=ro` : file;
      const db = new DatabaseSync(target, { readOnly: true });
      try { out.push({ repo: entry.root, open_cards: countOpenCards(db) }); } finally { db.close(); }
    } catch { /* 跨仓检查不得阻断派单 */ }
  }
  return out;
}

function exceptionBudgetReached(c: Ctx): string | null {
  const max = openCardLimit(c);
  if (max === null) return null;
  const self = countOpenCards(c.store.db);
  let others: OpenCardCounts[] = [];
  try { others = foreignOpenCards(path.join(c.store.dbDir, 'hufu.sqlite')); } catch { /* 仅忽略跨仓失败 */ }
  const total = self + others.reduce((n, o) => n + o.open_cards, 0);
  if (total < max) return null;
  const foreign = others.filter((o) => o.open_cards > 0).map((o) => `${o.repo}: ${o.open_cards}`).join(', ');
  return `exception_budget_reached: 未决裁决卡 ${total} 张已达上限 ${max}（本仓 ${self}${foreign ? `；其他工作区 ${foreign}` : ''}）。先裁决或停止现有卡片后再派新单；stop / 裁决与查询通道不受影响。`;
}

function withSubmitLock<T>(c: Ctx, fn: (owner: string, lockAtMs: number) => Promise<T>): Promise<T> {
  const prev = c.submitTail ?? Promise.resolve();
  const run = prev.then(async () => {
    const owner = `${process.pid}:${crypto.randomUUID()}`;
    const deadline = Date.now() + 15_000;
    let acquired = false;
    while (Date.now() <= deadline) {
      if (c.store.acquireMetaLock('submit_lock', owner, 120_000)) { acquired = true; break; }
      await new Promise((r) => setTimeout(r, 25));
    }
    if (!acquired) return errRes('submit_busy: concurrent submit in progress') as unknown as T;
    const lockAtMs = Date.now();
    const hb = setInterval(() => { try { c.store.renewMetaLock('submit_lock', owner, 120_000); } catch {} }, 30_000);
    hb.unref?.();
    try { return await fn(owner, lockAtMs); }
    finally { clearInterval(hb); c.store.releaseMetaLock('submit_lock', owner); }
  });
  c.submitTail = run.then(() => undefined, () => undefined);
  return run;
}

type CreatedWorktree = Pick<TicketRecord, 'host' | 'worktree' | 'branch' | 'base_sha'> & { branch_created: boolean };

async function rollbackPreSubmit(c: Ctx, wts: CreatedWorktree[], lockOwner: string) {
  for (const w of wts) {
    const canDrop = () => c.store.tx(() => c.store.renewMetaLock('submit_lock', lockOwner, 180_000) && !c.store.listTickets().some((x) => !DONE.has(x.state) && sameWorktreeOrBranch(x, w)));
    if (!canDrop()) continue;
    try {
      const rm = await c.adapter.removeWorktreeSafe(w.host, w.worktree, w.branch, w.base_sha, c.cfg.gc.allowed_ignored_dirs, canDrop, undefined, false, !w.branch_created);
      if (w.host !== 'local' && rm.deferred) c.store.setWorktreeQuarantine(w.host, w.worktree, w.branch, 90_000);
    } catch {
      if (w.host !== 'local') c.store.setWorktreeQuarantine(w.host, w.worktree, w.branch, 90_000);
    }
  }
}
function uniqueSlug(id: string): string {
  const collapsed = id.replace(/\.{2,}/g, '-').replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[._-]+|[._-]+$/g, '');
  const base = collapsed.slice(0, 36).replace(/[._-]+$/, '') || 'ticket';
  if (id === base && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id) && !id.includes('..') && !/-[0-9a-f]{12}$/i.test(id)) return id;
  return `${base}-${crypto.createHash('sha256').update(id, 'utf8').digest('hex').slice(0, 12)}`;
}
const BAD_BRANCH_RE = /(?:^\.|\/\.|\.\.|[\x00-\x20\x7f~^:?*\\\[@]|\/$|\/\/|\.lock(?:\/|$)|^@\{)/;
export const resolveRefDirFor = (c: Ctx, host: string): string => host === 'local' ? c.cwd : (c.cfg.runner.ssh_hosts?.[host]?.repo_dir || '');
export function sameWorktree(host: string, a: string, b: string): boolean {
  if (host !== 'local') {
    const norm = (p: string) => p.replace(/\\/g, '/').replace(/\/+$/, '');
    return norm(a) === norm(b);
  }
  return normFsPath(a) === normFsPath(b);
}
function sameWorktreeOrBranch(a: Pick<TicketRecord, 'host' | 'worktree' | 'branch'>, b: typeof a): boolean {
  return a.host === b.host && (a.branch === b.branch || sameWorktree(a.host, a.worktree, b.worktree));
}

async function resolveSubmitBase(c: Ctx, host: string, target: string, explicitTarget: boolean): Promise<{ sha: string; fromHead: boolean } | null> {
  const dir = resolveRefDirFor(c, host);
  const sha = await c.adapter.resolveRef?.(host, dir, target).catch(() => null);
  if (isSha40(sha)) return { sha, fromHead: false };
  if (explicitTarget) return null;
  const head = await c.adapter.resolveRef?.(host, dir, 'HEAD').catch(() => null);
  return isSha40(head) ? { sha: head, fromHead: true } : null;
}
function watchCommand(cwd: string): string {
  const beside = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'hooks.mjs');
  const hooksPath = fs.existsSync(beside) ? beside : path.resolve(cwd, 'dist', 'hooks.mjs');
  const quote = (p: string) => `"${path.resolve(p).replace(/"/g, '\\"')}"`;
  return `node ${quote(hooksPath)} watch --cwd ${quote(cwd)} --interval 3000 --timeout 1800`;
}
function explainAllowed(v: unknown): string | null {
  if (v == null) return null;
  if (!Array.isArray(v)) return 'invalid_allowed_files: expected string[]';
  if (v.length > 200) return 'invalid_allowed_files: too many paths';
  for (const item of v) {
    if (typeof item !== 'string' || !item.trim()) return 'invalid_allowed_files: expected repo-relative paths';
    if (!normalizeRepoPath(item)) return 'invalid_allowed_files: path must stay inside the repo';
    if (hasUnsupportedAllowedGlob(item)) return 'invalid_allowed_files: 仅支持仓库相对路径、目录前缀与带固定前缀的 */**';
  }
  return null;
}
function explainVerify(v: unknown): string | null {
  if (v == null) return null;
  if (typeof v === 'string' || !Array.isArray(v)) return 'invalid_verify_commands: expected argv arrays, not a shell command';
  if (v.length > 8) return 'invalid_verify_commands: at most 8 commands';
  for (const cmd of v) {
    if (!Array.isArray(cmd) || cmd.length === 0 || cmd.length > 32 || !cmd.every((x) => typeof x === 'string' && x.length > 0 && x.length <= 4000 && x.trim().length > 0 && !/[\0\r\n]/.test(x))) {
      return 'invalid_verify_commands: each command must be a non-empty string[] argv';
    }
  }
  return null;
}
const explainGroup = (v: unknown): string | null => v == null ? null : typeof v !== 'string' ? 'invalid_review_group' : (!v.trim() || normalizeReviewGroup(v) ? null : 'invalid_review_group');
// 归一化会把非法值吞成 null；显式传了却不合法必须报错，不能静默退化成“未设置”。
const explainTimeout = (v: unknown): string | null => v == null || v === '' ? null : normalizeTimeoutSeconds(v) === null ? 'invalid_timeout_seconds: expected integer seconds >= 30 (max 21600)' : null;
function parseSubmitSpec(item: { allowed_files?: unknown; verify_commands?: unknown; review_group?: unknown; timeout_seconds?: unknown }): { err: string } | TicketSpec {
  const err = explainAllowed(item.allowed_files) ?? explainVerify(item.verify_commands) ?? explainGroup(item.review_group) ?? explainTimeout(item.timeout_seconds);
  if (err) return { err };
  const spec = normalizeTicketSpec(item);
  return Array.isArray(item.verify_commands) && spec.verify_commands.length !== item.verify_commands.length ? { err: 'invalid_verify_commands: each command must be a non-empty string[] argv' } : spec;
}
function reachesDep(start: string, goal: string, graph: Map<string, string[]>): boolean {
  const seen = new Set<string>(), stack = [...(graph.get(start) ?? [])];
  while (stack.length) {
    const n = stack.pop()!;
    if (n === goal) return true;
    if (!seen.has(n)) { seen.add(n); for (const d of graph.get(n) ?? []) if (!seen.has(d)) stack.push(d); }
  }
  return false;
}
function overlapLabels(a: string[], b: string[]): string[] {
  const out: string[] = [], seen = new Set<string>();
  for (const x of a) for (const y of b) {
    if (!allowedPatternsOverlap(x, y)) continue;
    const nx = normalizeRepoPath(x) ?? x, ny = normalizeRepoPath(y) ?? y, label = nx === ny ? nx : `${nx} ~ ${ny}`;
    if (!seen.has(label)) { seen.add(label); out.push(label); }
  }
  return out;
}
function allowedFilesCollisionError(store: HufuStore, items: Array<{ record: TicketRecord; deps: string[] }>): string {
  const graph = new Map<string, string[]>();
  for (const t of store.listTickets()) graph.set(t.id, depsOf(t));
  for (const it of items) graph.set(it.record.id, it.deps);
  const parts: string[] = [];
  for (let i = 0; i < items.length; i += 1) for (let j = i + 1; j < items.length; j += 1) {
    const a = items[i]!.record, b = items[j]!.record, af = a.allowed_files ?? [], bf = b.allowed_files ?? [];
    if (!af.length || !bf.length || reachesDep(a.id, b.id, graph) || reachesDep(b.id, a.id, graph)) continue;
    const labels = overlapLabels(af, bf);
    if (labels.length) parts.push(`${a.id} x ${b.id} [${labels.join(', ')}]`);
  }
  return parts.length ? `allowed_files_collision: ${parts.join('; ')}` : '';
}
export type PreparedTicket = { record: TicketRecord; deps: string[]; autoWorktree: boolean; executor?: string; prompt: string | null };
async function prepareTicketInput(c: Ctx, item: Record<string, any>, fallback: { wave?: number; host?: string; targetBranch?: string; explicitTarget?: boolean; waveBaseSha?: string; waveBaseFromHead?: boolean; idx?: number }): Promise<{ err: string } | PreparedTicket> {
  if (item.id !== undefined && (typeof item.id !== 'string' || !item.id.trim() || /[\r\n]/.test(item.id))) return { err: 'invalid_id' } as const;
  const id = String(item.id ? item.id.trim() : `T-${Date.now()}${fallback.idx != null ? `-${fallback.idx + 1}` : ''}`);
  const title = typeof item.title === 'string' && item.title.trim() ? item.title.trim() : '';
  if (!title) return { err: 'invalid_title' } as const;
  const wave = item.wave == null ? (fallback.wave ?? 1) : item.wave;
  if (typeof wave !== 'number' || !Number.isInteger(wave) || wave < 1) return { err: 'invalid_wave: expected integer >= 1' } as const;
  const deps = item.depends_on == null ? [] : strArr(item.depends_on);
  const skills = item.skills == null ? [] : strArr(item.skills);
  const tags = item.tags == null ? [] : strArr(item.tags);
  if (!deps) return { err: 'invalid_depends_on' } as const;
  if (!skills) return { err: 'invalid_skills' } as const;
  if (!tags) return { err: 'invalid_tags' } as const;
  const stream = item.stream_id;
  if (stream != null && !isStreamId(stream)) return { err: 'invalid_stream_id' } as const;
  const stream_id = stream === undefined ? streamIdFromTags(tags) : stream;
  if (item.tips != null && typeof item.tips !== 'string') return { err: 'invalid_tips' } as const;
  const spec = parseSubmitSpec(item);
  if ('err' in spec) return { err: spec.err } as const;
  if (item.mr_iid != null && !c.project) return { err: 'missing_project: configure tracker.project in .hufu/config.json' } as const;
  const reqHost = String(item.host || fallback.host || c.targetHost || 'local');
  if (c.cfg.runner.hosts?.length && !c.cfg.runner.hosts.includes(reqHost)) return { err: `disallowed_host: ${reqHost} not in runner.hosts` } as const;
  const hasExplicitTarget = Boolean(item.target_branch) || Boolean(fallback.explicitTarget);
  const targetBranch = String(item.target_branch || fallback.targetBranch || c.targetBranch || 'main');
  let base_sha = '';
  const sameWaveTarget = reqHost === (fallback.host || reqHost) && targetBranch === (fallback.targetBranch || targetBranch);
  const canReuseWaveSha = sameWaveTarget && fallback.waveBaseSha && isSha40(fallback.waveBaseSha) && !(Boolean(item.target_branch) && fallback.waveBaseFromHead);
  if (item.base_sha != null && String(item.base_sha).trim()) {
    base_sha = assertSha40(String(item.base_sha).trim(), 'base_sha');
  } else if (canReuseWaveSha) {
    base_sha = fallback.waveBaseSha!;
  } else {
    const resolved = await resolveSubmitBase(c, reqHost, targetBranch, hasExplicitTarget);
    if (!resolved) return { err: `missing_base_sha: failed to resolve ${targetBranch}` } as const;
    base_sha = resolved.sha;
  }
  const slug = uniqueSlug(id);
  const branch = typeof item.branch === 'string' && item.branch.trim() ? item.branch.trim() : `hufu/${slug}`;
  if (BAD_BRANCH_RE.test(branch)) return { err: `invalid_branch: ${branch}` } as const;
  let worktree = typeof item.worktree === 'string' && item.worktree.trim() ? item.worktree.trim() : '';
  const autoWorktree = !worktree;
    if (!worktree) {
      if (reqHost === 'local') {
        const ws = resolveWorkspace(c.cwd);
        const wtBase = c.cfg.runner.worktrees_root || (ws.gitCommonDir ? path.join(ws.gitCommonDir, 'hufu', 'worktrees') : path.join(c.cwd, '.hufu', 'worktrees'));
        const cand = path.resolve(wtBase, slug);
        if (!isInsideReal(wtBase, cand)) return { err: 'invalid_worktree: escapes worktrees root' } as const;
        worktree = cand;
      } else {
        const sshCfg = c.cfg.runner.ssh_hosts?.[reqHost];
        if (sshCfg?.worktrees_root) {
          const wtRoot = sshCfg.worktrees_root.replace(/\/+$/, ''), cand = path.posix.join(wtRoot, slug);
          if (!cand.startsWith(`${wtRoot}/`) || cand.includes('..')) return { err: 'invalid_worktree: escapes remote worktrees_root' } as const;
          worktree = cand;
        } else worktree = `${(sshCfg?.runs_dir || '~/.hufu/runs').replace(/\/+$/, '')}/worktrees/${uniqueSlug(path.basename(sshCfg?.repo_dir || c.cwd) || 'repo')}/${slug}`;
      }
    }
  const record: TicketRecord = {
    id, title, state: 'queued', revision: 1, host: reqHost, worktree, branch, target_branch: targetBranch, base_sha,
    head_sha: null, reviewed_sha: null, author_family: item.author_family ? String(item.author_family) : null,
    mr_iid: item.mr_iid != null ? Number(item.mr_iid) : null, mr_url: item.mr_url ? String(item.mr_url) : null,
    start_fails: 0, review_fails: 0, hops: 0, pending_input_json: '[]', updated_at: c.store.now(),
    wave, stream_id, depends_on_json: JSON.stringify(deps), skills_json: JSON.stringify(skills), tags_json: JSON.stringify(tags),
    tips: item.tips != null ? String(item.tips) : null,
    ...(spec.allowed_files.length ? { allowed_files: spec.allowed_files } : {}),
    ...(spec.verify_commands.length ? { verify_commands: spec.verify_commands } : {}),
    review_group: spec.review_group, timeout_seconds: spec.timeout_seconds ?? null,
  };
  return { record, deps, autoWorktree, executor: item.executor ? String(item.executor) : undefined, prompt: item.prompt != null ? String(item.prompt) : null } as const;
}
function hasWaveCycle(store: HufuStore, items: Array<{ id: string; deps: string[] }>): boolean {
  const existing = store.listTickets();
  const seenIds = new Set(existing.map((t) => t.id));
  const graph = new Map<string, string[]>();
  for (const t of existing) graph.set(t.id, depsOf(t));
  for (const it of items) {
    if (seenIds.has(it.id)) return true;
    seenIds.add(it.id);
    graph.set(it.id, it.deps);
  }
  const state = new Map<string, 1 | 2>();
  const dfs = (u: string): boolean => {
    const st = state.get(u);
    if (st === 1) return true;
    if (st === 2) return false;
    state.set(u, 1);
    for (const v of graph.get(u) ?? []) {
      if (v === u || dfs(v)) return true;
    }
    state.set(u, 2);
    return false;
  };
  for (const it of items) if (dfs(it.id)) return true;
  return false;
}
function schedulePacedKick(c: Ctx, ids: string[], paceMs: number): void {
  if (!ids.length) return;
  const delay = Math.max(100, Math.min(60000, paceMs));
  const step = (remaining: string[]) => {
    const t = setTimeout(() => {
      c.waveTimers.delete(t);
      if (c.stale || !remaining.length || isExternalAutopilotLive(c.store)) return;
      const head = remaining[0]!, tail = remaining.slice(1);
      const tk = c.store.getTicket(head);
      if (tk && tk.state === 'queued' && !c.store.hasInflight(head)) {
        void ensureFreshHostHealth(c, tk.host).then(() => {
          if (c.stale || isExternalAutopilotLive(c.store)) return;
          const cur = c.store.getTicket(head);
          if (!cur || cur.state !== 'queued' || c.store.hasInflight(head) || c.engine.isStopIntentLive(head)) {
            clearKickPending(c, head);
            if (tail.length) step(tail);
            return;
          }
          const adm = admissionFor(c, 'impl', cur.host);
          if (adm.allowCount > 0) {
            const kp = getKickPending(c, head);
            void c.engine.kick(head, kp?.executor ?? undefined, admissionCfgFor(c, cur.host)?.max_concurrency).then((rk) => {
              const after = c.store.getTicket(head);
              if (rk.ok || !after || after.state !== 'queued' || rk.reason?.startsWith('executor_rejected:')) clearKickPending(c, head);
            }).catch(() => {});
            if (tail.length) step(tail);
          } else {
            step(remaining);
          }
        }).catch(() => { step(remaining); });
        return;
      }
      if (tail.length) step(tail);
    }, delay);
    t.unref?.();
    c.waveTimers.add(t);
  };
  step(ids);
}

type SubmitKind = 'ticket' | 'wave';

function readTopLevelTests(cwd: string): Array<{ file: string; text: string }> {
  const out: Array<{ file: string; text: string }> = [], deadline = Date.now() + 25;
  try {
    for (const ent of fs.readdirSync(path.join(cwd, 'tests'), { withFileTypes: true })) {
      if (out.length >= 40 || Date.now() >= deadline) break;
      if (!ent.isFile()) continue;
      const file = path.join(cwd, 'tests', ent.name);
      if (fs.statSync(file).size > 131072) continue;
      out.push({ file: `tests/${ent.name}`, text: fs.readFileSync(file, 'utf8') });
    }
  } catch { /* 软提示扫描失败不影响派票 */ }
  return out;
}
/** 软提示：绝不拦截，只在成功回执里提醒主会话。 */
export function submitWarnings(c: Ctx, prepped: readonly PreparedTicket[], readyCount?: number): string[] | undefined {
  const out: string[] = [];
  const impacted = prepped.filter(({ record }) => record.allowed_files?.some((file) => file === 'src' || file.startsWith('src/')));
  const tests = impacted.length ? readTopLevelTests(c.cwd) : [];
  for (const { record, prompt } of prepped) {
    if ((record.allowed_files?.length ?? 0) > 10) out.push(`${record.id}: allowed_files ${record.allowed_files!.length} 项，建议拆票`);
    if ((record.verify_commands ?? []).some((cmd) => cmd.includes('test') && cmd.filter((a) => /(?:^|\/)tests?\//.test(a)).length > 3) || (record.verify_commands ?? []).some((cmd) => /^npm(?:\.cmd)?$/.test(cmd[0] ?? '') && cmd[1] === 'test')) out.push(`${record.id}: verify_commands 打包过多或全量 npm test，建议只跑定向单测`);
    const intent = `${record.title}\n${prompt ?? ''}`;
    if (!/删除|移除|更名|重命名|\b(?:delete|remove|rename)\b/i.test(intent)) continue;
    for (const source of (record.allowed_files ?? []).filter((file) => file.startsWith('src/'))) {
      if (!intent.includes(source)) continue;
      const withoutExt = source.replace(/\.[^./]+$/, '');
      for (const testFile of tests) {
        if (fileMatchesAllowed(testFile.file, record.allowed_files ?? []) || (!testFile.text.includes(source) && !testFile.text.includes(withoutExt))) continue;
        out.push(`${record.id}: ${testFile.file} 引用了 ${source} 但未在 allowed_files 中`);
      }
    }
  }
  if (readyCount != null && readyCount >= 3 && os.freemem() < 6 * 1024 ** 3) out.push(`本机空闲内存 ${(os.freemem() / 1024 ** 3).toFixed(1)}GB < 6GB，本波 ${readyCount} 票同时起跑可能吃紧`);
  return out.length ? [...new Set(out)] : undefined;
}

function validateSubmission(store: HufuStore, items: PreparedTicket[], kind: SubmitKind, recheck = false): string {
  const quarantined = ({ record }: PreparedTicket) => store.hasWorktreeQuarantine(record.host, record.worktree, record.branch);
  if (kind === 'ticket') {
    const item = items[0]!;
    if (recheck && quarantined(item)) return 'worktree_rollback_in_progress';
    if (item.deps.length && store.hasDepCycle(item.record.id, item.deps)) return 'dep_cycle: circular dependency';
  }
  const active = items.some((p) => p.autoWorktree) ? store.listTickets().filter((t) => !DONE.has(t.state)) : [];
  for (const item of items) {
    if (store.getTicket(item.record.id)) return 'duplicate_ticket';
    if ((kind === 'wave' || !recheck) && quarantined(item)) return 'worktree_rollback_in_progress';
    if (item.autoWorktree && active.some((t) => sameWorktreeOrBranch(t, item.record))) return 'worktree_branch_conflict';
  }
  if (kind === 'wave' && hasWaveCycle(store, items.map((p) => ({ id: p.record.id, deps: p.deps })))) return 'dep_cycle: circular dependency';
  return '';
}

async function ensureSubmissionWorktrees(c: Ctx, items: PreparedTicket[], kind: SubmitKind, owner: string, created: CreatedWorktree[]): Promise<string> {
  if (!c.adapter.ensureWorktree) return '';
  try {
    for (const { autoWorktree, record } of items) {
      if (!autoWorktree) continue;
      if (!c.store.renewMetaLock('submit_lock', owner, 120_000)) return 'submit_busy: submit lock lost';
      const ew = await c.adapter.ensureWorktree(record.host, record.worktree, record.branch, record.base_sha);
      if (!ew.ok) {
        const label = kind === 'wave' ? `ensure_worktree_failed (${record.id})` : 'ensure_worktree_failed';
        return `${label}: ${ew.error || 'unknown'}`;
      }
      record.worktree = ew.worktree;
      if (ew.created) created.push({ host: record.host, worktree: record.worktree, branch: record.branch, base_sha: record.base_sha, branch_created: ew.branch_created === true });
    }
  } catch (e) { return `ensure_worktree_failed: ${(e as Error).message}`; }
  return '';
}

async function persistSubmission(c: Ctx, items: PreparedTicket[], kind: SubmitKind, owner: string, lockAtMs: number, save: () => void): Promise<string> {
  const preCheck = c.store.tx(() => validateSubmission(c.store, items, kind));
  if (preCheck) return preCheck;
  // 注意力例外预算：本仓 + 近期工作区的未决裁决卡达到 budgets.max_open_cards 就拒绝新派发；未配置上限时是空操作。
  const budget = exceptionBudgetReached(c);
  if (budget) return budget;
  const created: CreatedWorktree[] = [];
  const prompts: string[] = [];
  let committed = false;
  try {
    const worktreeErr = await ensureSubmissionWorktrees(c, items, kind, owner, created);
    if (worktreeErr) return worktreeErr;
    const txErr = c.store.tx(() => {
      if (!c.store.renewMetaLock('submit_lock', owner, 120_000)) return 'submit_busy: submit lock lost';
      const validation = validateSubmission(c.store, items, kind, true);
      if (validation) return validation;
      const finalBudget = exceptionBudgetReached(c);
      if (finalBudget) return finalBudget;
      for (const { record, prompt } of items) {
        if (prompt == null) continue;
        const saved = c.engine.savePromptExclusive(record.id, prompt, lockAtMs);
        if (saved.created) prompts.push(saved.path);
      }
      save();
      return '';
    });
    committed = !txErr;
    return txErr;
  } catch (e) {
    return (e as Error).message;
  } finally {
    if (!committed) {
      for (const file of prompts) { try { fs.unlinkSync(file); } catch {} }
      await rollbackPreSubmit(c, created, owner);
    }
  }
}

export async function runSubmitTicket(c: Ctx, args: Record<string, any>, flag: { mutated: boolean }) {
  if (isSelfPluginDir(c.cwd) && !process.env.HUFU_CWD) return errRes('unbound_workspace: pass local repo cwd or configure HUFU_CWD');
  return await withSubmitLock(c, async (lockOwner, lockAtMs) => {
    const prep = await prepareTicketInput(c, args, {});
    if ('err' in prep) return errRes(prep.err);
    const { record, deps, executor } = prep;
    const slot = applySlot(c, [prep], args.slot);
    if (slot.err) return errRes(slot.err);
    const warnings = submitWarnings(c, [prep]);
    const subErr = await persistSubmission(c, [prep], 'ticket', lockOwner, lockAtMs, () => {
      c.store.saveTicket(record);
      c.store.audit(record.id, 'upsert', record.state);
      for (const [id, port] of Object.entries(slot.ports ?? {})) saveSlotPort(c.store, id, port);
    });
    if (subErr) return errRes(subErr);
    syncBoundTrackerIssuesBestEffort(c.store, c.cwd, c.cfg, 'upsert', [record]);
    flag.mutated = true;
    const watch_cmd = watchCommand(c.cwd);
    const blocked_by = deps.filter((dep) => c.store.getTicket(dep)?.state !== 'merged');
    if (args.kick === true && blocked_by.length) { c.store.audit(record.id, 'dep_wait', blocked_by.join(',')); return submitRes({ ticket: presentTicket(c.store.getTicket(record.id)), kicked: { ok: false, reason: 'blocked_by_deps' }, blocked_by, watch_cmd, ...(slot.view ? { slot: slot.view } : {}), ...(warnings ? { warnings } : {}) }); }
    let kicked: { ok: boolean; reason?: string; dispatch_id?: string } | null = null;
    if (args.kick === true) {
      setKickPending(c, record.id, executor);
      await ensureFreshHostHealth(c, record.host);
      const adm = admissionFor(c, 'impl', record.host);
      if (adm.allowCount > 0) {
        kicked = await c.engine.kick(record.id, executor, admissionCfgFor(c, record.host)?.max_concurrency);
        const after = c.store.getTicket(record.id);
        if (kicked.ok || !after || after.state !== 'queued' || kicked.reason?.startsWith('executor_rejected:')) clearKickPending(c, record.id);
      } else {
        const delay = Math.max(100, Math.min(60000, adm.paceMs));
        setKickPending(c, record.id, executor, Date.now() + Math.max(0, delay - 100));
        schedulePacedKick(c, [record.id], adm.paceMs);
        kicked = { ok: false, reason: `admission_${adm.zone}:${adm.reason}` };
      }
    }
    return submitRes({ ticket: presentTicket(c.store.getTicket(record.id)), kicked, blocked_by, watch_cmd, ...(slot.view ? { slot: slot.view } : {}), ...(warnings ? { warnings } : {}) });
  });
}

export async function runSubmitWave(c: Ctx, args: Record<string, any>, flag: { mutated: boolean }) {
  if (isSelfPluginDir(c.cwd) && !process.env.HUFU_CWD) return errRes('unbound_workspace: pass local repo cwd or configure HUFU_CWD');
  if (!Array.isArray(args.tickets) || args.tickets.length === 0) return errRes('invalid_tickets: non-empty array required');
  const waveDefault = args.wave == null ? 1 : args.wave;
  if (typeof waveDefault !== 'number' || !Number.isInteger(waveDefault) || waveDefault < 1) return errRes('invalid_wave: expected integer >= 1');
  const waveHost = args.host ? String(args.host) : c.targetHost;
  const explicitWaveTarget = Boolean(args.target_branch);
  const waveTarget = args.target_branch ? String(args.target_branch) : c.targetBranch;
  if (c.cfg.runner.hosts?.length && !c.cfg.runner.hosts.includes(waveHost)) return errRes(`disallowed_host: ${waveHost} not in runner.hosts`);
  for (const item of args.tickets) {
    const err = explainAllowed(asObj(item).allowed_files);
    if (err) return errRes(err);
  }
  return await withSubmitLock(c, async (lockOwner, lockAtMs) => {
    const codingAllow = new Set([...c.cfg.runner.coding_executors, ...c.cfg.runner.review_executors]);
    const reviewAllow = new Set([...c.engine.reviewPool, ...c.cfg.runner.review_executors]);
    const validatePin = (val: unknown, allow: Set<string>, label: string): string | undefined => {
      if (val === undefined || val === null) return undefined;
      if (typeof val !== 'string' || !val.trim() || !allow.has(val.trim())) throw new Error(`invalid_${label}`);
      return val.trim();
    };
    let codingPin: string | undefined, reviewPin: string | undefined;
    try {
      codingPin = validatePin(args.coding_pin, codingAllow, 'coding_pin');
      reviewPin = validatePin(args.review_pin, reviewAllow, 'review_pin');
    } catch (e) { return errRes((e as Error).message); }
    let waveBaseSha: string | undefined;
    let waveBaseFromHead = false;
    const needsSharedBase = args.tickets.some((it: unknown) => {
      if (!it || typeof it !== 'object') return false;
      const o = it as Record<string, unknown>;
      return !o.base_sha && (!o.host || o.host === waveHost) && (!o.target_branch || o.target_branch === waveTarget);
    });
    if (needsSharedBase) {
      const resolved = await resolveSubmitBase(c, waveHost, waveTarget, explicitWaveTarget);
      if (!resolved) return errRes(`missing_base_sha: failed to resolve ${waveTarget}`);
      waveBaseSha = resolved.sha;
      waveBaseFromHead = resolved.fromHead;
    }
    const prepped: PreparedTicket[] = [];
    const batchIds = new Set<string>();
    const batchBranches = new Set<string>();
    const batchAutoBranches = new Set<string>();
    const batchWts: Array<{ host: string; worktree: string }> = [];
    for (let i = 0; i < args.tickets.length; i += 1) {
      const rawItem = args.tickets[i];
      if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) return errRes(`invalid_ticket_item:${i}`);
      const prep = await prepareTicketInput(c, rawItem as Record<string, any>, { wave: waveDefault, host: waveHost, targetBranch: waveTarget, explicitTarget: explicitWaveTarget, waveBaseSha, waveBaseFromHead, idx: i });
      if ('err' in prep) return errRes(prep.err);
      const brKey = `${prep.record.host}\0${prep.record.branch}`;
      if (batchIds.has(prep.record.id) || c.store.getTicket(prep.record.id)) return errRes(`duplicate_ticket: ${prep.record.id}`);
      if (batchWts.some((w) => w.host === prep.record.host && sameWorktree(w.host, w.worktree, prep.record.worktree)) || (prep.autoWorktree ? batchBranches.has(brKey) : batchAutoBranches.has(brKey))) return errRes(`duplicate_branch: ${prep.record.branch}`);
      batchIds.add(prep.record.id);
      batchBranches.add(brKey);
      if (prep.autoWorktree) batchAutoBranches.add(brKey);
      batchWts.push({ host: prep.record.host, worktree: prep.record.worktree });
      prepped.push(prep);
    }
    const collision = allowedFilesCollisionError(c.store, prepped);
    if (collision) return errRes(collision);
    const slot = applySlot(c, prepped, args.slot);
    if (slot.err) return errRes(slot.err);
    const doKick = args.kick !== false;
    const subErr = await persistSubmission(c, prepped, 'wave', lockOwner, lockAtMs, () => {
      if (codingPin || reviewPin) {
        const policyKey = `session_policy:${c.sessionId}`;
        const nextPol = {
          ...(c.store.getMetaJson<SessionPolicy>(policyKey) ?? {}),
          ...(codingPin ? { coding_pin: codingPin } : {}),
          ...(reviewPin ? { review_pin: reviewPin } : {}),
          session_id: c.sessionId,
        };
        c.store.setMetaJson(policyKey, nextPol);
        c.store.setMetaJson('session_policy:active', nextPol);
      }
      const leaseUntil = Date.now() + Math.max(90_000, prepped.length * 60_000);
      for (const p of prepped) {
        c.store.putTicket(p.record);
        saveSlotPort(c.store, p.record.id, slot.ports?.[p.record.id] ?? 0);
        c.store.audit(p.record.id, 'upsert', p.record.title);
        const blocked = p.deps.some((dep) => c.store.getTicket(dep)?.state !== 'merged');
        if (doKick && !blocked) setKickPendingDirect(c.store, p.record.id, p.executor, leaseUntil);
      }
    });
    if (subErr) return errRes(subErr);
    syncBoundTrackerIssuesBestEffort(c.store, c.cwd, c.cfg, 'upsert', prepped.map((p) => p.record));
    flag.mutated = true;
    const readyItems: typeof prepped = [], blockedIds: string[] = [];
    for (const p of prepped) {
      const blocked = p.deps.filter((dep) => c.store.getTicket(dep)?.state !== 'merged');
      if (blocked.length) {
        if (doKick) c.store.audit(p.record.id, 'dep_wait', blocked.join(','));
        blockedIds.push(p.record.id);
      } else readyItems.push(p);
    }
    const kicked: Array<{ id: string; ok: boolean; reason?: string }> = [];
    const queuedForPace: string[] = [];
    if (doKick && readyItems.length) {
      const paceSet = new Set<string>();
      const doneIds = new Set<string>();
      try {
        const hostsSeen = [...new Set(readyItems.map((x) => x.record.host))];
        for (const h of hostsSeen) await ensureFreshHostHealth(c, h);
        const hostUsed = new Map<string, number>();
        let maxPace = 1000;
        for (const p of readyItems) {
          const h = p.record.host;
          const adm = admissionFor(c, 'impl', h);
          maxPace = Math.max(maxPace, adm.paceMs);
          const used = hostUsed.get(h) ?? 0;
          if (used < adm.allowCount) {
            const rk = await c.engine.kick(p.record.id, p.executor, admissionCfgFor(c, h)?.max_concurrency);
            const after = c.store.getTicket(p.record.id);
            if (rk.ok || !after || after.state !== 'queued' || rk.reason?.startsWith('executor_rejected:')) clearKickPending(c, p.record.id);
            else setKickPending(c, p.record.id, p.executor);
            doneIds.add(p.record.id);
            if (rk.ok) hostUsed.set(h, used + 1);
            kicked.push({ id: p.record.id, ok: rk.ok, ...(rk.reason ? { reason: rk.reason } : {}) });
          } else {
            queuedForPace.push(p.record.id);
          }
        }
        if (queuedForPace.length) {
          const delay = Math.max(100, Math.min(60000, maxPace));
          const prepById = new Map(readyItems.map((x) => [x.record.id, x]));
          queuedForPace.forEach((qid, idx) => {
            const p = prepById.get(qid);
            setKickPending(c, qid, p?.executor, Date.now() + Math.max(0, (idx + 1) * delay - 100));
          });
          schedulePacedKick(c, queuedForPace, maxPace);
          queuedForPace.forEach((qid) => paceSet.add(qid));
        }
      } finally {
        for (const p of readyItems) {
          if (!doneIds.has(p.record.id) && !paceSet.has(p.record.id)) clearKickPending(c, p.record.id);
        }
      }
    }
    const warnings = submitWarnings(c, prepped, doKick ? readyItems.length : undefined);
    return submitRes({
      tickets: prepped.map((p) => presentTicket(c.store.getTicket(p.record.id))),
      kicked,
      queued_for_pace: queuedForPace,
      blocked: blockedIds,
      admission: admissionFor(c, 'impl', waveHost),
      watch_cmd: watchCommand(c.cwd),
      ...(slot.view ? { slot: slot.view } : {}),
      ...(warnings ? { warnings } : {}),
    });
  });
}

export function setCampaign(c: Ctx, args: Record<string, any>, flag: { mutated: boolean }) {
  const objOrNull = (v: unknown, label: string): Record<string, unknown> | null => {
    if (v === null) return null;
    if (v && typeof v === 'object' && !Array.isArray(v)) return v as Record<string, unknown>;
    throw new Error(`invalid_${label}`);
  };
  const codingAllow = new Set([...c.cfg.runner.coding_executors, ...c.cfg.runner.review_executors]);
  const reviewAllow = new Set([...c.engine.reviewPool, ...c.cfg.runner.review_executors]);
  const checkPin = (val: unknown, allow: Set<string>): string | null | undefined => {
    if (val === undefined) return undefined;
    if (val === null) return null;
    if (typeof val !== 'string') throw new Error('invalid_policy');
    const s = val.trim();
    if (!s || !/^[a-zA-Z0-9._-]+$/.test(s) || !allow.has(s)) throw new Error('invalid_policy');
    return s;
  };
  const checkOptStr = (val: unknown, label: string): string | undefined => {
    if (val === undefined) return undefined;
    if (typeof val !== 'string') throw new Error(`invalid_${label}`);
    return val;
  };
  let plan: Record<string, unknown> | null | undefined, release: Record<string, unknown> | null | undefined, policy: SessionPolicy | null | undefined;
  try {
    if ('plan' in args) plan = objOrNull(args.plan, 'plan');
    if ('release' in args) release = objOrNull(args.release, 'release');
    if ('policy' in args) {
      const pObj = objOrNull(args.policy, 'policy');
      if (pObj === null) policy = null;
      else {
        policy = {
          ...(pObj.coding_pin !== undefined ? { coding_pin: checkPin(pObj.coding_pin, codingAllow) ?? null } : {}),
          ...(pObj.review_pin !== undefined ? { review_pin: checkPin(pObj.review_pin, reviewAllow) ?? null } : {}),
          ...(pObj.coding_boost !== undefined ? { coding_boost: checkOptStr(pObj.coding_boost, 'policy') } : {}),
          ...(pObj.review_boost !== undefined ? { review_boost: checkOptStr(pObj.review_boost, 'policy') } : {}),
          ...(pObj.note !== undefined ? { note: checkOptStr(pObj.note, 'policy') } : {}),
          session_id: c.sessionId,
        };
      }
    }
  } catch (e) { return errRes((e as Error).message); }
  if ([args, asObj(args.workflow), asObj(plan?.workflow)].some((obj) => 'auto_publish_mr' in obj) || args.auto_merge !== undefined || args.auto_delete !== undefined) return errRes('forbidden: automatic actions require trusted config');
  if (plan) {
    const ap = plan.autopilot && typeof plan.autopilot === 'object' ? plan.autopilot as Record<string, unknown> : null;
    if ('auto_publish_mr' in plan || 'auto_merge' in plan || 'auto_gc' in plan || 'auto_delete' in plan || 'final_verify_commands' in plan || (ap && ('auto_publish_mr' in ap || 'auto_merge' in ap || 'auto_gc' in ap || 'auto_delete' in ap || 'final_verify_commands' in ap))) {
      return errRes('forbidden: autopilot permissions and commands require trusted config');
    }
    if (plan.ticket_ids !== undefined && !strArr(plan.ticket_ids)) return errRes('invalid_plan');
  }
  if (args.enabled_skills !== undefined && !strArr(args.enabled_skills)) return errRes('invalid_enabled_skills');
  if (args.sync_remote !== undefined && typeof args.sync_remote !== 'boolean') return errRes('invalid_sync_remote');
  const binding = plan?.tracker_binding;
  if (binding != null && !isTrackerBinding(binding)) return errRes('invalid_tracker_binding');
  let binding_prompt_hint: string | undefined;
  if (plan) {
    maybeReloadConfig(c);
    const detected = c.detectedTracker;
    if (args.sync_remote === true && binding && binding.mode !== 'local_only') {
      try { plan = { ...plan, tracker_binding: syncPlanTracker(detected, plan as unknown as CampaignPlan) }; }
      catch (e) { return errRes((e as Error).message); }
    } else if (binding == null && detected.kind !== 'local') {
      binding_prompt_hint = `检测到远端仓库 ${detected.kind}:${detected.project}，开跑前请向用户显性确认绑定模式（bound_plan / bound_mr / local_only）`;
    }
  }
  if (plan !== undefined) c.store.setMetaJson('campaign_plan', plan);
  if (args.sync_remote === true && plan?.tracker_binding) {
    const ids = strArr(plan.ticket_ids);
    syncBoundTrackerIssuesBestEffort(c.store, c.cwd, c.cfg, 'upsert', ids ? c.store.listTickets().filter((t) => ids.includes(t.id)) : undefined);
  }
  if (release !== undefined) c.store.setMetaJson('release_state', release);
  if (policy !== undefined) { c.store.setMetaJson(`session_policy:${c.sessionId}`, policy); c.store.setMetaJson('session_policy:active', policy); }
  if (args.enabled_skills !== undefined) {
    const dir = path.join(c.cwd, '.hufu'), file = path.join(dir, 'config.json');
    if (fs.existsSync(dir) && fs.lstatSync(dir).isSymbolicLink()) return errRes('unsafe_config_path: symlinked .hufu');
    fs.mkdirSync(dir, { recursive: true });
    const rootReal = normFsPath(fs.realpathSync(c.cwd)), dirReal = normFsPath(fs.realpathSync(dir));
    if (dirReal !== rootReal && !dirReal.startsWith(`${rootReal}${path.sep}`)) return errRes('unsafe_config_path: .hufu escapes workspace');
    if (fs.existsSync(file) && fs.lstatSync(file).isSymbolicLink()) return errRes('unsafe_config_path: symlinked config.json');
    const raw = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, any> : { schema_version: 1 };
    raw.workflow = { ...asObj(raw.workflow), enabled_skills: [...args.enabled_skills] };
    const tmpFile = path.join(dir, `config.json.tmp.${process.pid}.${Date.now()}`);
    fs.writeFileSync(tmpFile, `${JSON.stringify(raw, null, 2)}\n`);
    fs.renameSync(tmpFile, file);
    maybeReloadConfig(c);
  }
  flag.mutated = true;
  return okRes({ ...(binding_prompt_hint ? { binding_prompt_hint } : {}), plan: c.store.getMetaJson('campaign_plan'), release: c.store.getMetaJson('release_state'), policy: c.store.getMetaJson(`session_policy:${c.sessionId}`), auto_merge: isAutoMergeActive(c.cfg), gc_auto_delete: Boolean(c.cfg.gc.auto_delete), workflow: redactWorkflowForView(c.cfg.workflow) });
}
