import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { executorFreezeKey, type ReviewSiblingHint } from './engine.ts';
import { toObs } from './adapter.ts';
import { redactSecrets } from './hooks.ts';
import type { HufuStore } from './store.ts';
import { assertSha40, fileMatchesAllowed, isSha40, normalizeRepoPath, normalizeReviewGroup, normalizeTicketSpec, type SessionPolicy, type TicketRecord, type TicketSpec, type TrackerSnapshot } from './types.ts';
import { isInsideReal, isSelfPluginDir, normFsPath, resolveWorkspace } from './workspace.ts';
import { decideCardAction } from './mcp-cards.ts';
import { type Ctx, DONE, admissionCfgFor, admissionFor, autoMergeEvidenceOk, clearKickPending, depsOf, ensureFreshHostHealth, enter, errRes, getKickPending, leave, liveAuthorizedConfig, maybeReloadConfig, okRes, oneLine, presentTicket, probeCached, probeIdentityOf, refreshHostHealth, repoOriginHost, sameTarget, setKickPending, setKickPendingDirect, strArr, writeStateMd } from './mcp-snapshot.ts';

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

async function rollbackPreSubmit(c: Ctx, wts: Array<{ host: string; worktree: string; branch: string; base_sha: string; created?: boolean; branch_created?: boolean }>, lockOwner?: string) {
  for (const w of wts) {
    if (!w.created) continue;
    const canDrop = () => c.store.tx(() => (!lockOwner || c.store.renewMetaLock('submit_lock', lockOwner, 180_000)) && !c.store.listTickets().some((x) => !DONE.has(x.state) && x.host === w.host && (sameWorktree(w.host, x.worktree, w.worktree) || x.branch === w.branch)));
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
const resolveRefDirFor = (c: Ctx, host: string): string => host === 'local' ? c.cwd : (c.cfg.runner.ssh_hosts?.[host]?.repo_dir || '');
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
function explainGroup(v: unknown): string | null {
  if (v == null) return null;
  if (typeof v !== 'string') return 'invalid_review_group';
  if (!v.trim()) return null;
  if (!normalizeReviewGroup(v)) return 'invalid_review_group';
  return null;
}
function parseSubmitSpec(item: { allowed_files?: unknown; verify_commands?: unknown; review_group?: unknown }): { err: string } | TicketSpec {
  const allowedErr = explainAllowed(item.allowed_files);
  if (allowedErr) return { err: allowedErr };
  const verifyErr = explainVerify(item.verify_commands);
  if (verifyErr) return { err: verifyErr };
  const groupErr = explainGroup(item.review_group);
  if (groupErr) return { err: groupErr };
  const spec = normalizeTicketSpec(item);
  if (Array.isArray(item.verify_commands) && spec.verify_commands.length !== item.verify_commands.length) return { err: 'invalid_verify_commands: each command must be a non-empty string[] argv' };
  return spec;
}
function pendingOf(t: TicketRecord): string[] {
  try {
    const v = JSON.parse(t.pending_input_json || '[]') as unknown;
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
  } catch { return []; }
}
function depBlocked(c: Ctx, t: TicketRecord): boolean {
  return depsOf(t).some((id) => c.store.getTicket(id)?.state !== 'merged');
}
function executorFreezeActive(c: Ctx, ex: string, host: string): boolean {
  const rec = c.store.getMetaJson<{ until?: unknown }>(executorFreezeKey(ex, host));
  const ms = typeof rec?.until === 'string' ? Date.parse(rec.until) : NaN;
  return Number.isFinite(ms) && ms > Date.now();
}
function quotaFreezeActive(c: Ctx, p: TicketRecord): boolean {
  if (c.store.lastEvent(p.id) !== 'quota_freeze') return false;
  const until = c.store.lastPayload(p.id, 'quota_freeze')?.until;
  const ms = typeof until === 'string' ? Date.parse(until) : typeof until === 'number' ? until : NaN;
  return Number.isFinite(ms) && ms > Date.now();
}
/** 与 syncInflight 的实现派发条件对齐：只把即将或正在编码的同组票当成阻塞。仅 upsert、未 kick 或已冻结的排队票不阻塞同组。 */
function implDispatchArmed(c: Ctx, p: TicketRecord): boolean {
  const kp = getKickPending(c, p.id);
  if (kp) {
    if (kp.executor) return !executorFreezeActive(c, kp.executor, p.host);
    if (c.engine.codingPool.length && c.engine.codingPool.every((ex) => executorFreezeActive(c, ex, p.host))) return false;
    return true;
  }
  const pend = pendingOf(p);
  const ev = c.store.lastEvent(p.id);
  if (ev === 'append' || ev === 'retry_in_place' || ev === 'review_verdict' || ev === 'review_void' || ev === 'decide_card') return true;
  if (ev === 'start_fail') return p.start_fails < c.engine.maxStart;
  if (ev === 'quota_freeze') {
    const role = c.store.lastPayload(p.id, 'quota_freeze')?.role;
    const lastDisp = c.store.db.prepare(`SELECT role FROM dispatches WHERE ticket_id=? ORDER BY rowid DESC LIMIT 1`).get(p.id) as { role: string } | undefined;
    const reviewFreeze = p.hops > 0 && pend.length === 0 && (role === 'review' || (!role && lastDisp?.role === 'review'));
    return !reviewFreeze && !quotaFreezeActive(c, p);
  }
  if (p.hops > 0 && pend.length > 0) return true;
  if (p.hops === 0 && depsOf(p).length) {
    const depEv = (c.store.db.prepare(`SELECT event_type FROM audit_log WHERE ticket_id=? AND event_type IN ('dep_wait','dep_unlocked','impl_done','start_fail','quota_freeze') ORDER BY seq DESC LIMIT 1`).get(p.id) as { event_type: string } | undefined)?.event_type;
    if (depEv === 'dep_wait' || depEv === 'dep_unlocked') return true;
  }
  return false;
}
/** 同组仍在编码：launching/running 且尚未 impl_done，或 queued 且真有派发意图。失败、停止、待人、取消未定、额度冻结、依赖阻塞、以及只登记未 kick 的票不等。 */
function peerStillCoding(c: Ctx, self: TicketRecord, open: Set<string>): boolean {
  const group = self.review_group?.trim();
  if (!group) return false;
  for (const p of c.store.listTickets()) {
    if (p.id === self.id || p.review_group !== group) continue;
    const pend = pendingOf(p);
    if (p.hops > 0 && pend.length === 0) continue;
    if (p.state === 'launching' || p.state === 'running') return true;
    if (p.state !== 'queued' || open.has(p.id) || depBlocked(c, p) || quotaFreezeActive(c, p)) continue;
    if (implDispatchArmed(c, p)) return true;
  }
  return false;
}
function shaOrNull(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const s = v.trim().toLowerCase();
  return isSha40(s) ? s : null;
}
/** 票据 head_sha 要到进审才更新，返工后可能仍指向上一轮。优先读最新成功 impl 派发与 impl_done 的 SHA，最后才兜底票据字段。 */
function siblingHeadSha(c: Ctx, p: TicketRecord): string | null {
  const row = c.store.db.prepare(`SELECT head_sha, receipt_path FROM dispatches WHERE ticket_id=? AND role='impl' AND state='done' ORDER BY rowid DESC LIMIT 1`).get(p.id) as { head_sha: string | null; receipt_path: string } | undefined;
  const dispatched = shaOrNull(row?.head_sha);
  if (dispatched) return dispatched;
  const audited = shaOrNull(c.store.lastPayload(p.id, 'impl_done')?.head_sha);
  if (audited) return audited;
  if (row?.receipt_path) {
    try {
      const raw = JSON.parse(fs.readFileSync(row.receipt_path, 'utf8')) as { head_sha?: unknown };
      const fromReceipt = shaOrNull(raw.head_sha);
      if (fromReceipt) return fromReceipt;
    } catch {}
  }
  return shaOrNull(p.head_sha);
}
function reviewSiblingHints(c: Ctx, self: TicketRecord): ReviewSiblingHint[] {
  const group = self.review_group?.trim();
  if (!group) return [];
  const out: ReviewSiblingHint[] = [];
  for (const p of c.store.listTickets()) {
    if (p.id === self.id || p.review_group !== group) continue;
    const pend = pendingOf(p);
    const ready = p.state === 'queued' && p.hops > 0 && pend.length === 0;
    if (!ready && p.state !== 'reviewing' && p.state !== 'ready_to_merge') continue;
    out.push({ ticket_id: p.id, branch: p.branch, head_sha: siblingHeadSha(c, p) });
    if (out.length >= 12) break;
  }
  return out;
}
function reachesDep(start: string, goal: string, graph: Map<string, string[]>): boolean {
  const seen = new Set<string>();
  const stack = [...(graph.get(start) ?? [])];
  while (stack.length) {
    const n = stack.pop()!;
    if (n === goal) return true;
    if (seen.has(n)) continue;
    seen.add(n);
    for (const d of graph.get(n) ?? []) if (!seen.has(d)) stack.push(d);
  }
  return false;
}
function overlapLabels(a: string[], b: string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const x of a) {
    for (const y of b) {
      if (!(fileMatchesAllowed(x, [y]) || fileMatchesAllowed(y, [x]))) continue;
      const nx = normalizeRepoPath(x) ?? x;
      const ny = normalizeRepoPath(y) ?? y;
      const label = nx === ny ? nx : `${nx} ~ ${ny}`;
      if (seen.has(label)) continue;
      seen.add(label);
      out.push(label);
    }
  }
  return out;
}
/** 波次内互不依赖（含经由已有票据的传递依赖）且双方都声明了 allowed_files 时，路径前缀重叠则整波拒绝。 */
function allowedFilesCollisionError(store: HufuStore, items: Array<{ record: TicketRecord; deps: string[] }>): string {
  const graph = new Map<string, string[]>();
  for (const t of store.listTickets()) graph.set(t.id, depsOf(t));
  for (const it of items) graph.set(it.record.id, it.deps);
  const parts: string[] = [];
  for (let i = 0; i < items.length; i += 1) {
    for (let j = i + 1; j < items.length; j += 1) {
      const a = items[i]!.record, b = items[j]!.record;
      const af = a.allowed_files ?? [], bf = b.allowed_files ?? [];
      if (!af.length || !bf.length) continue;
      if (reachesDep(a.id, b.id, graph) || reachesDep(b.id, a.id, graph)) continue;
      const labels = overlapLabels(af, bf);
      if (labels.length) parts.push(`${a.id} x ${b.id} [${labels.join(', ')}]`);
    }
  }
  return parts.length ? `allowed_files_collision: ${parts.join('; ')}` : '';
}
type PreparedTicket = { record: TicketRecord; deps: string[]; autoWorktree: boolean; executor?: string; prompt: string | null };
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
    const refDir = resolveRefDirFor(c, reqHost);
    let resolved = await c.adapter.resolveRef?.(reqHost, refDir, targetBranch).catch(() => null);
    if (!isSha40(resolved) && !hasExplicitTarget) resolved = await c.adapter.resolveRef?.(reqHost, refDir, 'HEAD').catch(() => null);
    if (!isSha40(resolved)) return { err: `missing_base_sha: failed to resolve ${targetBranch}` } as const;
    base_sha = resolved;
  }
  const slug = uniqueSlug(id);
  const branch = typeof item.branch === 'string' && item.branch.trim() ? item.branch.trim() : `hufu/${slug}`;
  if (BAD_BRANCH_RE.test(branch)) return { err: `invalid_branch: ${branch}` } as const;
  let worktree = typeof item.worktree === 'string' && item.worktree.trim() ? item.worktree.trim() : '';
  const autoWorktree = !worktree;
  if (!worktree) {
    if (reqHost === 'local') {
      const ws = resolveWorkspace(c.cwd);
      const wtBase = c.cfg.runner.worktrees_root
        ? c.cfg.runner.worktrees_root
        : ws.gitCommonDir
          ? path.join(ws.gitCommonDir, 'hufu', 'worktrees')
          : path.join(c.cwd, '.hufu', 'worktrees');
      const cand = path.resolve(wtBase, slug);
      if (!isInsideReal(wtBase, cand)) return { err: 'invalid_worktree: escapes worktrees root' } as const;
      worktree = cand;
    } else {
      const sshCfg = c.cfg.runner.ssh_hosts?.[reqHost];
      if (sshCfg?.worktrees_root) {
        const wtRoot = sshCfg.worktrees_root.replace(/\/+$/, '');
        const cand = path.posix.join(wtRoot, slug);
        if (!cand.startsWith(`${wtRoot}/`) || cand.includes('..')) return { err: 'invalid_worktree: escapes remote worktrees_root' } as const;
        worktree = cand;
      } else {
        const runsDir = (sshCfg?.runs_dir || '~/.hufu/runs').replace(/\/+$/, '');
        const repoSlug = uniqueSlug(path.basename(sshCfg?.repo_dir || c.cwd) || 'repo');
        worktree = `${runsDir}/worktrees/${repoSlug}/${slug}`;
      }
    }
  }
  const record: TicketRecord = {
    id, title, state: 'queued', revision: 1, host: reqHost, worktree, branch, target_branch: targetBranch, base_sha,
    head_sha: null, reviewed_sha: null, author_family: item.author_family ? String(item.author_family) : null,
    mr_iid: item.mr_iid != null ? Number(item.mr_iid) : null, mr_url: item.mr_url ? String(item.mr_url) : null,
    start_fails: 0, review_fails: 0, hops: 0, pending_input_json: '[]', updated_at: c.store.now(),
    wave, depends_on_json: JSON.stringify(deps), skills_json: JSON.stringify(skills), tags_json: JSON.stringify(tags),
    tips: item.tips != null ? String(item.tips) : null,
    ...(spec.allowed_files.length ? { allowed_files: spec.allowed_files } : {}),
    ...(spec.verify_commands.length ? { verify_commands: spec.verify_commands } : {}),
    review_group: spec.review_group,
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
      if (c.stale || !remaining.length) return;
      const head = remaining[0]!, tail = remaining.slice(1);
      const tk = c.store.getTicket(head);
      if (tk && tk.state === 'queued' && !c.store.hasInflight(head)) {
        void ensureFreshHostHealth(c, tk.host).then(() => {
          if (c.stale) return;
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

function markMerged(store: HufuStore, cur: TicketRecord, auditEvent = 'reconcile_merge', detail = 'merged'): TicketRecord {
  cur.state = 'merged';
  store.saveTicket(cur);
  store.db.prepare(`UPDATE cards SET decision='cancelled', decided_at=? WHERE ticket_id=? AND decision IS NULL AND kind!='cancel_uncertain'`).run(store.now(), cur.id);
  store.putGc({ ticket_id: cur.id, host: cur.host, worktree: cur.worktree, branch: cur.branch, state: cur.worktree ? 'ready' : 'done', reason: cur.worktree ? null : 'no_worktree', attempts: 0, updated_at: store.now() });
  store.audit(cur.id, auditEvent, detail, null, { revision: cur.revision, sha: cur.reviewed_sha || cur.head_sha, merged: true });
  return cur;
}
function markClosed(store: HufuStore, cur: TicketRecord, resolution: 'indirect_merged' | 'stopped', reason: string, auditEvent: string): TicketRecord {
  if (resolution === 'indirect_merged') return markMerged(store, cur, auditEvent, reason || `已间接合入 ${cur.target_branch}`);
  cur.state = 'stopped';
  store.saveTicket(cur);
  store.db.prepare(`UPDATE cards SET decision='stopped', decided_at=? WHERE ticket_id=? AND decision IS NULL AND kind!='cancel_uncertain'`).run(store.now(), cur.id);
  store.audit(cur.id, auditEvent, reason || 'manual_close', null, { summary: reason || '已手动收口停止' });
  return cur;
}
export async function bindMr(c: Ctx, ticketId: string, mrIid: number, mrUrl?: string): Promise<{ ok: true; ticket: TicketRecord } | { ok: false; err: string }> {
  const t = c.store.getTicket(ticketId);
  if (!t) return { ok: false, err: 'missing_ticket' };
  if (t.state === 'merging' || t.state === 'merged' || t.state === 'stopped' || t.state === 'cancel_uncertain') return { ok: false, err: `cannot bind mr in state ${t.state}` };
  if (t.mr_iid != null && t.mr_iid !== mrIid) return { ok: false, err: 'mr_already_bound' };
  if (!Number.isInteger(mrIid) || mrIid < 1) return { ok: false, err: 'invalid_mr_iid' };
  const originHost = c.originHostMemo ?? (c.originHostMemo = repoOriginHost(c.cwd));
  const isLoc = c.cfg.tracker.kind === 'local' || (c.cfg.tracker.kind === 'auto' && !c.project && !originHost);
  if (isLoc || !c.project) return { ok: false, err: 'missing_project' };
  const tr = await c.adapter.probeTracker(c.project, mrIid).catch(() => null);
  if (!tr || (tr.state !== 'opened' && tr.state !== 'merged')) return { ok: false, err: 'mr_not_opened' };
  if (tr.source_branch && tr.source_branch !== t.branch) return { ok: false, err: 'source_branch_mismatch' };
  if (tr.target_branch && tr.target_branch !== t.target_branch) return { ok: false, err: 'target_branch_mismatch' };
  if (tr.state === 'merged') {
    const expSha = t.reviewed_sha || t.head_sha;
    if (!isSha40(expSha) || tr.source_sha !== expSha) return { ok: false, err: 'merged_sha_mismatch' };
  }
  const url = (mrUrl || tr.url || '').trim();
  if (!url) return { ok: false, err: 'missing_mr_url' };
  const saved = c.store.tx(() => {
    const cur = c.store.getTicket(ticketId);
    if (!cur || cur.state === 'merging' || cur.state === 'merged' || cur.state === 'stopped' || cur.state === 'cancel_uncertain') return null;
    if (cur.mr_iid != null && cur.mr_iid !== mrIid) return null;
    const expSha = cur.reviewed_sha || cur.head_sha;
    if (tr.state === 'merged' && (!isSha40(expSha) || tr.source_sha !== expSha)) return null;
    cur.mr_iid = mrIid; cur.mr_url = url;
    c.store.saveTicket(cur);
    c.store.audit(ticketId, 'bind_mr', `#${mrIid}`, null, { mr_iid: mrIid, mr_url: url });
    return tr.state === 'merged' ? markMerged(c.store, cur) : cur;
  });
  return saved ? { ok: true, ticket: saved } : { ok: false, err: 'bind_failed' };
}

function skipAuditDedup(c: Ctx, ticketId: string, revision: number, event: string, reason: string): boolean {
  const rows = c.store.db.prepare(`SELECT payload_json FROM audit_log WHERE ticket_id=? AND event_type=? AND summary=?`).all(ticketId, event, reason) as Array<{ payload_json: string }>;
  const hit = rows.some((r) => {
    try { return (JSON.parse(r.payload_json) as { rev?: number }).rev === revision; } catch { return false; }
  });
  if (hit) return false;
  c.store.audit(ticketId, event, reason, null, { rev: revision });
  return true;
}

function ticketTags(t: TicketRecord): string[] {
  try {
    const v = JSON.parse(t.tags_json || '[]') as unknown;
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x.trim() !== '') : [];
  } catch { return []; }
}
function quotaCanRetryNow(c: Ctx, t: TicketRecord, isReview: boolean): boolean {
  const payUntil = c.store.lastPayload(t.id, 'quota_freeze')?.until;
  const payMs = typeof payUntil === 'string' ? Date.parse(payUntil) : typeof payUntil === 'number' ? payUntil : NaN;
  if (Number.isFinite(payMs) && payMs > Date.now()) return false;
  if (isReview ? (c.engine.workflow.review_mode === 'none' || c.engine.selectReviewers(t.author_family, false, t.host, ticketTags(t)).length > 0) : c.engine.codingPool.some((ex) => !executorFreezeActive(c, ex, t.host))) return true;
  const row = c.store.db.prepare(`SELECT retry_after_at FROM dispatches WHERE ticket_id=? ORDER BY rowid DESC LIMIT 1`).get(t.id) as { retry_after_at: string | null } | undefined;
  const untilMs = row?.retry_after_at ? Date.parse(row.retry_after_at) : NaN;
  return !Number.isFinite(untilMs) || Date.now() >= untilMs;
}
const RECONCILE_FLYING = new Set(['launching', 'running', 'reviewing', 'merging', 'cancel_uncertain']);
async function reconcileTicketMerge(c: Ctx, row: TicketRecord, opts: { mode: 'sync_tracker' | 'sync_branch' | 'manual'; allowTerminal?: boolean; tracker?: TrackerSnapshot | null; detail?: string }): Promise<'merged' | 'state_changed' | 'no'> {
  const ident = probeIdentityOf(c);
  const sha0 = row.reviewed_sha || row.head_sha;
  if (!isSha40(sha0) || sha0 === row.base_sha) return 'no';
  const askAnc = c.adapter.isAncestor ? c.adapter.isAncestor.bind(c.adapter) : undefined;
  const canAnc = Boolean(row.worktree && askAnc);
  let viaDirect = false, viaAncestor = false;
  if (opts.mode === 'sync_tracker') {
    if (c.stale || DONE.has(row.state) || RECONCILE_FLYING.has(row.state) || row.mr_iid == null) return 'no';
    const tr = opts.tracker ?? null;
    const targetOk = !tr?.target_branch || tr.target_branch === row.target_branch;
    viaDirect = Boolean(tr?.state === 'merged' && targetOk && tr.source_sha === sha0);
    if (!viaDirect && tr?.state === 'merged' && targetOk && canAnc && askAnc) viaAncestor = await askAnc(row.host, row.worktree, sha0, tr.target_tip || row.target_branch).catch(() => false);
  } else if (opts.mode === 'sync_branch') {
    if (c.stale || DONE.has(row.state) || RECONCILE_FLYING.has(row.state) || !canAnc || !askAnc) return 'no';
    viaAncestor = await askAnc(row.host, row.worktree, sha0, row.target_branch).catch(() => false);
  } else if (row.mr_iid != null && c.project && c.cfg.tracker.kind !== 'local') {
    const tr = await c.adapter.probeTracker(c.project, row.mr_iid).catch(() => null);
    const targetOk = !tr?.target_branch || tr.target_branch === row.target_branch;
    if (tr?.state === 'merged' && targetOk) {
      if (tr.source_sha === sha0) viaDirect = true;
      else if (canAnc && askAnc) viaAncestor = await askAnc(row.host, row.worktree, sha0, tr.target_tip || row.target_branch).catch(() => false);
    }
  }
  if (opts.mode === 'manual' && !viaDirect && !viaAncestor && canAnc && askAnc) viaAncestor = await askAnc(row.host, row.worktree, sha0, row.target_branch).catch(() => false);
  if (!viaDirect && !viaAncestor) return 'no';
  if (probeIdentityOf(c) !== ident) return 'state_changed';
  const applied = c.store.tx(() => {
    const cur = c.store.getTicket(row.id);
    const curSha = cur ? (cur.reviewed_sha || cur.head_sha) : null;
    if (!cur || !isSha40(curSha) || c.store.hasInflight(cur.id)) return false;
    if (opts.mode === 'manual') {
      if (cur.state === 'merged' || (!opts.allowTerminal && DONE.has(cur.state)) || RECONCILE_FLYING.has(cur.state)) return false;
      if (cur.revision !== row.revision || cur.mr_iid !== row.mr_iid || cur.target_branch !== row.target_branch || curSha !== sha0) return false;
    } else {
      if (DONE.has(cur.state) || RECONCILE_FLYING.has(cur.state)) return false;
      if (cur.revision !== row.revision || cur.target_branch !== row.target_branch || curSha !== sha0) return false;
      if (opts.mode === 'sync_tracker' && cur.mr_iid !== row.mr_iid) return false;
    }
    if (curSha === cur.base_sha) return false;
    if (viaDirect && opts.mode === 'sync_tracker' && opts.tracker?.source_sha !== curSha) return false;
    const event = opts.mode === 'sync_tracker' && viaDirect ? 'reconcile_merge' : 'reconcile_indirect_merge';
    const detail = opts.mode === 'manual' ? ((opts.detail ?? '').trim() || `已间接合入 ${cur.target_branch}`) : (viaDirect ? 'merged' : `已间接合入 ${cur.target_branch}`);
    markMerged(c.store, cur, event, detail);
    return true;
  });
  return applied ? 'merged' : 'state_changed';
}
function sameWorktree(host: string, a: string, b: string): boolean {
  if (host !== 'local') {
    const norm = (p: string) => p.replace(/\\/g, '/').replace(/\/+$/, '');
    return norm(a) === norm(b);
  }
  return normFsPath(a) === normFsPath(b);
}
function refreshLocalLive(c: Ctx, d: { dispatch_id: string; receipt_path: string; live_activity?: string | null }): void {
  const liveStamp = c.liveStamp ?? (c.liveStamp = new Map());
  const livePath = path.join(path.dirname(d.receipt_path), 'live.json');
  let st: fs.Stats;
  try { st = fs.statSync(livePath); } catch { return; }
  if (!(st.mtimeMs > (liveStamp.get(d.dispatch_id) ?? 0)) || st.size <= 0) return;
  let raw = '';
  try { raw = fs.readFileSync(livePath, 'utf8'); } catch { return; }
  if (!raw.trim()) return;
  let activity = '';
  try {
    const obj = JSON.parse(raw) as { activity?: unknown };
    activity = typeof obj.activity === 'string' ? oneLine(redactSecrets(obj.activity).text, 120) : '';
  } catch { liveStamp.set(d.dispatch_id, st.mtimeMs); return; }
  liveStamp.set(d.dispatch_id, st.mtimeMs);
  if (activity && activity !== (d.live_activity ?? '')) c.store.updateDispatchActivity(d.dispatch_id, activity);
}
function pruneRuntimeMaps(c: Ctx): void {
  const live = new Set(c.store.inflight().map((d) => d.dispatch_id));
  if (c.lastProbe) for (const id of [...c.lastProbe.keys()]) if (!live.has(id)) c.lastProbe.delete(id);
  if (c.liveStamp) for (const id of [...c.liveStamp.keys()]) if (!live.has(id)) c.liveStamp.delete(id);
  const openTickets = new Set(c.store.listTickets().filter((t) => !DONE.has(t.state)).map((t) => t.id));
  const dropIds = (m?: Map<string, number>) => { if (!m) return; for (const id of [...m.keys()]) if (!openTickets.has(id)) m.delete(id); };
  dropIds(c.mrLookupAt);
  dropIds(c.indirectProbeAt);
  if (c.detailCache) for (const id of [...c.detailCache.keys()]) if (!openTickets.has(id.split(':').pop() ?? id)) c.detailCache.delete(id);
  const openCards = new Set(c.store.listOpenCards().map((x) => x.id));
  if (c.cuProbeAt) for (const id of [...c.cuProbeAt.keys()]) if (!openCards.has(id)) c.cuProbeAt.delete(id);
  const gcIds = new Set(c.store.listGc().map((g) => g.ticket_id));
  if (c.gcHealAt) for (const id of [...c.gcHealAt.keys()]) if (!gcIds.has(id)) c.gcHealAt.delete(id);
}
function readPidFile(file: string): number | null {
  try {
    const n = Number(fs.readFileSync(file, 'utf8').trim());
    return Number.isInteger(n) && n > 0 ? n : null;
  } catch { return null; }
}
function pidAlive(pid: number | null): boolean {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; }
}
/** 回执目录里没有仍存活的 worker.pid / child.pid 才算 worker 已结束。缺文件视为不存活；没有回执路径则无法确认。 */
function workerConfirmedGone(receiptPath: string | null | undefined): boolean {
  if (!receiptPath) return false;
  const dir = path.dirname(receiptPath);
  return !pidAlive(readPidFile(path.join(dir, 'worker.pid'))) && !pidAlive(readPidFile(path.join(dir, 'child.pid')));
}
function consumableTerminal(obs: { remote?: string; kind?: string; review?: { head_sha?: string } } | undefined): boolean {
  if (!obs || obs.remote !== 'dead') return false;
  if (obs.kind === 'done' || obs.kind === 'error' || obs.kind === 'ask') return true;
  return obs.kind === 'started' && isSha40(obs.review?.head_sha);
}
async function maybeSyncDepBase(c: Ctx, t: TicketRecord): Promise<boolean> {
  if (!depsOf(t).length || t.hops !== 0 || t.state !== 'queued' || !t.worktree || !t.branch || !t.target_branch) return false;
  if (c.engine.isStopIntentLive(t.id) || c.store.worktreeBusy(t.worktree, t.host)) return false;
  if (!c.adapter.resolveRef || !c.adapter.ensureWorktree) return false;
  const refDir = resolveRefDirFor(c, t.host);
  let latestTip = await c.adapter.resolveRef(t.host, refDir, t.target_branch).catch(() => null);
  if (c.cfg.tracker.kind !== 'local' && !t.target_branch.startsWith('origin/')) {
    const remoteTip = await c.adapter.resolveRef(t.host, refDir, `origin/${t.target_branch}`).catch(() => null);
    if (isSha40(remoteTip) && (!isSha40(latestTip) || (remoteTip !== latestTip && c.adapter.isAncestor && await c.adapter.isAncestor(t.host, t.worktree, latestTip, remoteTip).catch(() => false)))) {
      latestTip = remoteTip;
    }
  }
  if (!isSha40(latestTip) || latestTip === t.base_sha) return false;
  const ew = await c.adapter.ensureWorktree(t.host, t.worktree, t.branch, latestTip, t.base_sha).catch((e): { ok: boolean; worktree: string; synced?: boolean; error?: string } => ({ ok: false, worktree: t.worktree, error: (e as Error).message }));
  if (ew.ok && ew.synced) {
    return c.store.tx(() => {
      const cur = c.store.getTicket(t.id);
      if (!cur || cur.base_sha !== t.base_sha) return false;
      const oldBase = cur.base_sha;
      cur.base_sha = latestTip!;
      c.store.saveTicket(cur);
      c.store.audit(t.id, 'base_synced', `${oldBase.slice(0, 8)}->${latestTip!.slice(0, 8)}`, null, { old_base_sha: oldBase, base_sha: latestTip });
      return true;
    });
  }
  if (!ew.ok) {
    skipAuditDedup(c, t.id, t.revision, 'base_sync_skip', ew.error || 'sync_failed');
  }
  return false;
}
export async function syncInflight(c: Ctx): Promise<void> {
  if (c.stale) return;
  if (c.syncing) {
    c.syncQueued = true;
    const p = c.syncPromise;
    if (p) await p;
    if (c.syncQueued && !c.syncing && !c.stale) { c.syncQueued = false; await syncInflight(c); }
    else if (c.syncPromise && c.syncPromise !== p) await c.syncPromise;
    return;
  }
  c.syncing = true; enter(c);
  const run = (async () => {
    try {
    let changed = maybeReloadConfig(c);
    const lastProbe = c.lastProbe ?? (c.lastProbe = new Map());
    for (const d of c.store.inflight()) {
      if (c.engine.starting.has(d.dispatch_id)) { lastProbe.set(d.dispatch_id, Date.now()); continue; }
      let handled = false;
      let sawDiskTerminal = false;
      if (d.receipt_path && fs.existsSync(d.receipt_path)) {
        try {
          const raw: unknown = JSON.parse(fs.readFileSync(d.receipt_path, 'utf8'));
          const row = raw && typeof raw === 'object' ? raw as { schema_version?: unknown } : null;
          const obs = row?.schema_version === 1 ? toObs(d.dispatch_id, raw, 'unknown') : undefined;
          if (obs && consumableTerminal(obs)) {
            if (workerConfirmedGone(d.receipt_path)) {
              await c.engine.ingest(obs); changed = true; handled = true;
            } else {
              sawDiskTerminal = true;
            }
          }
        } catch {}
      }
      if (!handled && d.host === 'local' && d.receipt_path) refreshLocalLive(c, d);
      if (!handled && (sawDiskTerminal || Date.now() - (lastProbe.get(d.dispatch_id) ?? 0) > 6000)) {
        lastProbe.set(d.dispatch_id, Date.now());
        const obs = await c.adapter.status(d.dispatch_id, d.host, d.receipt_path).catch(() => null);
        if (obs && obs.schema_version === 1 && obs.dispatch_id === d.dispatch_id) {
          if (obs.remote === 'alive') {
            if (obs.activity && obs.activity !== d.live_activity) c.store.updateDispatchActivity(d.dispatch_id, obs.activity);
          } else if (obs.remote === 'unknown') {
            c.engine.noteLivenessUnknown(d, obs);
          } else if (consumableTerminal(obs) && (workerConfirmedGone(d.receipt_path) || obs.summary?.startsWith('pid reused:'))) {
            await c.engine.ingest(obs); changed = true;
          }
        }
      }
    }
    const cuAt = c.cuProbeAt ?? (c.cuProbeAt = new Map());
    for (const card of c.store.listOpenCards()) {
      if (card.kind !== 'cancel_uncertain' || Date.now() - (cuAt.get(card.id) ?? 0) < 15000) continue;
      cuAt.set(card.id, Date.now());
      const d = c.store.dispatch(card.body);
      if (!d) continue;
      const obs = await c.adapter.status(d.dispatch_id, d.host, d.receipt_path).catch(() => null);
      if (obs?.remote === 'dead') {
        const res = decideCardAction(c.store, card.id, 'confirmed_dead', 'advisor', c.engine.maxHops);
        if (res.ok) changed = true;
      }
    }
    refreshHostHealth(c, c.targetHost || 'local');
    const open = new Set(c.store.listOpenCards().map((x) => x.ticket_id));
    const startedByHost = new Map<string, number>();
    const hostBudgetLeft = (host: string, role: 'impl' | 'review'): number => {
      const dec = admissionFor(c, role, host);
      if (dec.zone === 'red') return 0;
      return Math.max(0, dec.allowCount - (startedByHost.get(host) ?? 0));
    };
    const markStartedHost = (host: string, count = 1) => {
      if (count > 0) startedByHost.set(host, (startedByHost.get(host) ?? 0) + count);
    };
    for (const t of c.store.listTickets()) {
      if (c.engine.isStopIntentLive(t.id)) continue;
      const maxConc = admissionCfgFor(c, t.host)?.max_concurrency;
      if (t.state === 'reviewing' && !open.has(t.id) && !c.store.hasInflight(t.id) && !c.store.worktreeBusy(t.worktree, t.host, t.id)) {
        const left = hostBudgetLeft(t.host, 'review');
        if (left > 0) {
          const cr = await c.engine.continueReviewRound(t.id, left, maxConc, t.review_group ? reviewSiblingHints(c, t) : undefined);
          if (cr.startedCount > 0) { markStartedHost(t.host, cr.startedCount); changed = true; }
        }
        continue;
      }
      if (t.state !== 'queued' || open.has(t.id) || c.store.worktreeBusy(t.worktree, t.host)) continue;
      const deps = depsOf(t);
      if (deps.some((id) => c.store.getTicket(id)?.state !== 'merged')) continue;
      const pend = JSON.parse(t.pending_input_json || '[]') as unknown[], ev = c.store.lastEvent(t.id);
      const lastDisp = c.store.db.prepare(`SELECT role FROM dispatches WHERE ticket_id=? ORDER BY rowid DESC LIMIT 1`).get(t.id) as { role: string } | undefined;
      const qfRole = ev === 'quota_freeze' ? c.store.lastPayload(t.id, 'quota_freeze')?.role : undefined;
      const isRevFreeze = ev === 'quota_freeze' && t.hops > 0 && pend.length === 0 && (qfRole === 'review' || (!qfRole && lastDisp?.role === 'review'));
      const kp = getKickPending(c, t.id);
      const isRevStuckRetry = ev === 'decide_card' && /^card:.+:review_stuck:\d+$/.test(String(c.store.lastPayload(t.id, 'decide_card')?.id ?? ''));
      if (t.hops > 0 && pend.length === 0 && (ev === 'impl_done' || isRevStuckRetry || (isRevFreeze && quotaCanRetryNow(c, t, true)))) {
        const left = hostBudgetLeft(t.host, 'review');
        if (left <= 0) continue;
        const needRev = c.engine.workflow.review_mode === 'dual' ? 2 : 1;
        const hostInFlight = c.store.inflight().filter((d) => d.host === t.host).length;
        if (needRev > 1 && left < needRev && hostInFlight > 0 && (maxConc == null || maxConc >= needRev)) continue;
        if (t.review_group && peerStillCoding(c, t, open)) {
          if (skipAuditDedup(c, t.id, t.revision, 'review_group_wait', t.review_group)) changed = true;
          continue;
        }
        const siblings = t.review_group ? reviewSiblingHints(c, t) : undefined;
        const br = await c.engine.beginReviews(t.id, Math.min(needRev, left), maxConc, siblings);
        if (br.ok && br.executors?.length) markStartedHost(t.host, br.executors.length);
        if (br.reason === 'clean_commit_nudge') { changed = true; c.syncQueued = true; }
        else if (br.ok || br.reason === 'clean_commit' || br.reason === 'all_reviewers_frozen') changed = true;
      } else if (ev === 'append' || ev === 'retry_in_place' || kp != null || ev === 'review_verdict' || ev === 'review_void' || ev === 'decide_card' || (ev === 'start_fail' && t.start_fails < c.engine.maxStart) || (ev === 'quota_freeze' && !isRevFreeze && quotaCanRetryNow(c, t, false)) || (t.hops > 0 && pend.length > 0 && (ev !== 'quota_freeze' || quotaCanRetryNow(c, t, false)))) {
        if (kp?.not_before_ms && Date.now() < kp.not_before_ms && ev !== 'append' && ev !== 'retry_in_place' && ev !== 'decide_card') continue;
        if (hostBudgetLeft(t.host, 'impl') <= 0) continue;
        if (deps.length && t.hops === 0 && await maybeSyncDepBase(c, t)) changed = true;
        const rk = await c.engine.kick(t.id, kp?.executor ?? undefined, maxConc);
        if (kp != null) {
          const after = c.store.getTicket(t.id);
          if (rk.ok || !after || after.state !== 'queued' || rk.reason?.startsWith('executor_rejected:')) clearKickPending(c, t.id);
        }
        if (rk.ok) markStartedHost(t.host);
        if (rk.ok || rk.reason) changed = true;
      } else if (deps.length && t.hops === 0) {
        const depEv = (c.store.db.prepare(`SELECT event_type FROM audit_log WHERE ticket_id=? AND event_type IN ('dep_wait','dep_unlocked','impl_done','start_fail','quota_freeze') ORDER BY seq DESC LIMIT 1`).get(t.id) as { event_type: string } | undefined)?.event_type;
        if (depEv === 'dep_wait' || depEv === 'dep_unlocked') {
          if (depEv === 'dep_wait') c.store.audit(t.id, 'dep_unlocked', deps.join(','));
          if (hostBudgetLeft(t.host, 'impl') <= 0) continue;
          if (await maybeSyncDepBase(c, t)) changed = true;
          const rk = await c.engine.kick(t.id, undefined, maxConc);
          if (rk.ok) markStartedHost(t.host);
          if (rk.ok || rk.reason) changed = true;
        }
      }
    }
    if (c.project && c.cfg.tracker.kind !== 'local' && c.adapter.findMrByBranch) {
      const lookup = c.mrLookupAt ?? (c.mrLookupAt = new Map());
      for (const row of c.store.listTickets()) {
        if (c.stale || row.mr_iid != null || (row.state !== 'ready_to_merge' && row.state !== 'queued')) continue;
        if (Date.now() - (lookup.get(row.id) ?? 0) < 30000) continue;
        lookup.set(row.id, Date.now());
        const ident = probeIdentityOf(c);
        const hit = await c.adapter.findMrByBranch(c.project, row.branch, row.target_branch).catch(() => null);
        if (hit?.iid && probeIdentityOf(c) === ident) { const br = await bindMr(c, row.id, hit.iid, hit.url); if (br.ok) changed = true; }
      }
    }
    if (c.project && c.cfg.tracker.kind !== 'local') {
      for (const row of c.store.listTickets()) {
        if (c.stale || DONE.has(row.state) || RECONCILE_FLYING.has(row.state) || row.mr_iid == null) continue;
        const tr = probeCached(c, row.mr_iid);
        if ((await reconcileTicketMerge(c, row, { mode: 'sync_tracker', tracker: tr })) === 'merged') changed = true;
      }
    }
    const blocked = new Set(c.store.listOpenCards().map((x) => x.ticket_id));
    for (const row of c.store.listTickets()) {
      const liveCfg = liveAuthorizedConfig(c, 'auto_merge');
      if (c.stale || !liveCfg) break;
      const t = c.store.getTicket(row.id);
      if (!t || t.state !== 'ready_to_merge' || blocked.has(t.id) || c.engine.isStopIntentLive(t.id)) continue;
      if (!autoMergeEvidenceOk(c, t, liveCfg)) { if (skipAuditDedup(c, t.id, t.revision, 'auto_merge_skip', 'review_evidence')) changed = true; continue; }
      try {
        const eng = c.engine, engCfg = c.cfg;
        const m = await eng.approveMerge(t.id, { revision: t.revision, sha: t.reviewed_sha ?? undefined }, () => { const live = liveAuthorizedConfig(c, 'auto_merge'); return Boolean(live && sameTarget(engCfg, live) && autoMergeEvidenceOk(c, c.store.getTicket(t.id) ?? t, live)); });
        if (m.ok) changed = true; else if (skipAuditDedup(c, t.id, t.revision, 'auto_merge_skip', m.reason ?? 'merge_failed')) changed = true;
      } catch (e) { if (skipAuditDedup(c, t.id, t.revision, 'auto_merge_skip', (e as Error).message || 'merge_failed')) changed = true; }
    }
    if (c.adapter.isAncestor) {
      const indAt = c.indirectProbeAt ?? (c.indirectProbeAt = new Map());
      for (const row of c.store.listTickets()) {
        if (c.stale || DONE.has(row.state) || RECONCILE_FLYING.has(row.state) || c.engine.isStopIntentLive(row.id)) continue;
        const sha = row.reviewed_sha || row.head_sha;
        if (!isSha40(sha) || sha === row.base_sha || !row.worktree) continue;
        if (Date.now() - (indAt.get(row.id) ?? 0) < 60000) continue;
        indAt.set(row.id, Date.now());
        if ((await reconcileTicketMerge(c, row, { mode: 'sync_branch' })) === 'merged') changed = true;
      }
    }
    for (const g of c.store.listGc()) {
      if (c.stale) break;
      const healAt = c.gcHealAt ?? (c.gcHealAt = new Map());
      if (g.state === 'blocked' && Date.now() - (healAt.get(g.ticket_id) ?? 0) >= 60000) {
        healAt.set(g.ticket_id, Date.now());
        try {
          const insp = await c.adapter.inspectWorktree(g.host, g.worktree);
          if (insp.missing) {
            const healed = await c.engine.gcWorktree(g.ticket_id, { worktree: g.worktree, healMissingOnly: true });
            if (healed.state === 'done') changed = true;
            continue;
          }
        } catch {}
      }
      if (!liveAuthorizedConfig(c, 'auto_delete')) continue;
      const resumeDrop = g.state === 'deferred' && g.reason === 'auth_revoked' && Boolean(c.adapter.hasPendingDrop?.(g.worktree, g.branch));
      if (g.state !== 'ready' && !resumeDrop) continue;
      const rev = c.store.getTicket(g.ticket_id)?.revision ?? 0;
      try {
        const eng = c.engine, engCfg = c.cfg;
        const res = await eng.gcWorktree(g.ticket_id, { worktree: g.worktree }, () => { const live = liveAuthorizedConfig(c, 'auto_delete'); return live && sameTarget(engCfg, live) ? live.gc.allowed_ignored_dirs : false; });
        if (res.state !== 'ready') changed = true;
        if ((res.state === 'blocked' || res.state === 'deferred' || res.reason === 'auth_revoked') && skipAuditDedup(c, g.ticket_id, rev, 'auto_gc_skip', res.reason ?? res.state)) changed = true;
      } catch (e) {
        if (skipAuditDedup(c, g.ticket_id, rev, 'auto_gc_skip', (e as Error).message || 'gc_failed')) changed = true;
      }
    }
      pruneRuntimeMaps(c);
      if (changed) writeStateMd(c);
    } catch (e) { process.stderr.write(`[hufu] sync err: ${(e as Error).message}\n`); }
    finally { c.syncing = false; c.syncPromise = null; leave(c); }
  })();
  c.syncPromise = run;
  await run;
  if (c.syncQueued && !c.stale) { c.syncQueued = false; await syncInflight(c); }
}

export async function runSubmitTicket(c: Ctx, args: Record<string, any>, flag: { mutated: boolean }) {
  if (isSelfPluginDir(c.cwd) && !process.env.HUFU_CWD) return errRes('unbound_workspace: pass local repo cwd or configure HUFU_CWD');
  return await withSubmitLock(c, async (lockOwner, lockAtMs) => {
    const prep = await prepareTicketInput(c, args, {});
    if ('err' in prep) return errRes(prep.err);
    const { record, deps, autoWorktree, executor, prompt } = prep;
    const preCheck = c.store.tx(() => {
      if (deps.length && c.store.hasDepCycle(record.id, deps)) return 'dep_cycle: circular dependency';
      if (c.store.getTicket(record.id)) return 'duplicate_ticket';
      if (c.store.hasWorktreeQuarantine(record.host, record.worktree, record.branch)) return 'worktree_rollback_in_progress';
      if (autoWorktree && c.store.listTickets().some((x) => !DONE.has(x.state) && x.host === record.host && (x.branch === record.branch || sameWorktree(x.host, x.worktree, record.worktree)))) return 'worktree_branch_conflict';
      return '';
    });
    if (preCheck) return errRes(preCheck);
    const createdWt: Array<{ host: string; worktree: string; branch: string; base_sha: string; created?: boolean; branch_created?: boolean }> = [];
    if (autoWorktree && c.adapter.ensureWorktree) {
      if (!c.store.renewMetaLock('submit_lock', lockOwner, 120_000)) return errRes('submit_busy: submit lock lost');
      try {
        const ew = await c.adapter.ensureWorktree(record.host, record.worktree, record.branch, record.base_sha);
        if (!ew.ok) { await rollbackPreSubmit(c, createdWt, lockOwner); return errRes(`ensure_worktree_failed: ${ew.error || 'unknown'}`); }
        record.worktree = ew.worktree;
        if (ew.created) createdWt.push({ host: record.host, worktree: record.worktree, branch: record.branch, base_sha: record.base_sha, created: true, branch_created: ew.branch_created === true });
      } catch (e) { await rollbackPreSubmit(c, createdWt, lockOwner); return errRes(`ensure_worktree_failed: ${(e as Error).message}`); }
    }
    let subErr = '';
    try {
      subErr = c.store.tx(() => {
        if (!c.store.renewMetaLock('submit_lock', lockOwner, 120_000)) return 'submit_busy: submit lock lost';
        if (c.store.hasWorktreeQuarantine(record.host, record.worktree, record.branch)) return 'worktree_rollback_in_progress';
        if (deps.includes(record.id) || (deps.length && c.store.hasDepCycle(record.id, deps))) return 'dep_cycle: circular dependency';
        if (c.store.getTicket(record.id)) return 'duplicate_ticket';
        if (autoWorktree && c.store.listTickets().some((x) => !DONE.has(x.state) && x.host === record.host && (x.branch === record.branch || sameWorktree(x.host, x.worktree, record.worktree)))) return 'worktree_branch_conflict';
        let txPromptPath: string | null = null;
        try {
          if (prompt != null) {
            const saved = c.engine.savePromptExclusive(record.id, prompt, lockAtMs);
            if (saved.created) txPromptPath = saved.path;
          }
          c.store.saveTicket(record);
          c.store.audit(record.id, 'upsert', record.state);
        } catch (e) {
          if (txPromptPath) { try { fs.unlinkSync(txPromptPath); } catch {} }
          throw e;
        }
        return '';
      });
    } catch (e) { await rollbackPreSubmit(c, createdWt, lockOwner); return errRes((e as Error).message); }
    if (subErr) { await rollbackPreSubmit(c, createdWt, lockOwner); return errRes(subErr); }
    flag.mutated = true;
    const watch_cmd = watchCommand(c.cwd);
    const blocked_by = deps.filter((dep) => c.store.getTicket(dep)?.state !== 'merged');
    if (args.kick === true && blocked_by.length) { c.store.audit(record.id, 'dep_wait', blocked_by.join(',')); return okRes({ ticket: presentTicket(c.store.getTicket(record.id)), kicked: { ok: false, reason: 'blocked_by_deps' }, blocked_by, watch_cmd }); }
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
    return okRes({ ticket: presentTicket(c.store.getTicket(record.id)), kicked, blocked_by, watch_cmd });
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
      const refDir = resolveRefDirFor(c, waveHost);
      let resolved = await c.adapter.resolveRef?.(waveHost, refDir, waveTarget).catch(() => null);
      if (!isSha40(resolved) && !explicitWaveTarget) {
        resolved = await c.adapter.resolveRef?.(waveHost, refDir, 'HEAD').catch(() => null);
        if (isSha40(resolved)) waveBaseFromHead = true;
      }
      if (!isSha40(resolved)) return errRes(`missing_base_sha: failed to resolve ${waveTarget}`);
      waveBaseSha = resolved;
    }
    const prepped: Array<{ record: TicketRecord; deps: string[]; autoWorktree: boolean; executor?: string; prompt: string | null }> = [];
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
    const cycleErr = c.store.tx(() => {
      const active = c.store.listTickets().filter((x) => !DONE.has(x.state));
      for (const it of prepped) {
        if (c.store.getTicket(it.record.id)) return 'duplicate_ticket';
        if (c.store.hasWorktreeQuarantine(it.record.host, it.record.worktree, it.record.branch)) return 'worktree_rollback_in_progress';
        if (it.autoWorktree && active.some((x) => x.host === it.record.host && (x.branch === it.record.branch || sameWorktree(x.host, x.worktree, it.record.worktree)))) return 'worktree_branch_conflict';
      }
      if (hasWaveCycle(c.store, prepped.map((p) => ({ id: p.record.id, deps: p.deps })))) return 'dep_cycle: circular dependency';
      return '';
    });
    if (cycleErr) return errRes(cycleErr);
    const createdWts: Array<{ host: string; worktree: string; branch: string; base_sha: string; created?: boolean; branch_created?: boolean }> = [];
    try {
      for (const p of prepped) {
        if (p.autoWorktree && c.adapter.ensureWorktree) {
          if (!c.store.renewMetaLock('submit_lock', lockOwner, 120_000)) {
            await rollbackPreSubmit(c, createdWts, lockOwner);
            return errRes('submit_busy: submit lock lost');
          }
          const ew = await c.adapter.ensureWorktree(p.record.host, p.record.worktree, p.record.branch, p.record.base_sha);
          if (!ew.ok) { await rollbackPreSubmit(c, createdWts, lockOwner); return errRes(`ensure_worktree_failed (${p.record.id}): ${ew.error || 'unknown'}`); }
          p.record.worktree = ew.worktree;
          if (ew.created) createdWts.push({ host: p.record.host, worktree: p.record.worktree, branch: p.record.branch, base_sha: p.record.base_sha, created: true, branch_created: ew.branch_created === true });
        }
      }
    } catch (e) {
      await rollbackPreSubmit(c, createdWts, lockOwner);
      return errRes(`ensure_worktree_failed: ${(e as Error).message}`);
    }
    const doKick = args.kick !== false;
    const leaseUntil = Date.now() + Math.max(90_000, prepped.length * 60_000);
    let txErr = '';
    try {
      txErr = c.store.tx(() => {
        if (!c.store.renewMetaLock('submit_lock', lockOwner, 120_000)) return 'submit_busy: submit lock lost';
        const activeNow = c.store.listTickets().filter((x) => !DONE.has(x.state));
        for (const p of prepped) {
          if (c.store.getTicket(p.record.id)) return 'duplicate_ticket';
          if (c.store.hasWorktreeQuarantine(p.record.host, p.record.worktree, p.record.branch)) return 'worktree_rollback_in_progress';
          if (p.autoWorktree && activeNow.some((x) => x.host === p.record.host && (x.branch === p.record.branch || sameWorktree(x.host, x.worktree, p.record.worktree)))) return 'worktree_branch_conflict';
        }
        if (hasWaveCycle(c.store, prepped.map((p) => ({ id: p.record.id, deps: p.deps })))) return 'dep_cycle: circular dependency';
        const txPrompts: string[] = [];
        try {
          for (const p of prepped) {
            if (p.prompt != null) {
              const saved = c.engine.savePromptExclusive(p.record.id, p.prompt, lockAtMs);
              if (saved.created) txPrompts.push(saved.path);
            }
          }
          if (codingPin || reviewPin) {
            const curPol = c.store.getMetaJson<SessionPolicy>(`session_policy:${c.sessionId}`) ?? {};
            c.store.setMetaJson(`session_policy:${c.sessionId}`, {
              ...curPol,
              ...(codingPin ? { coding_pin: codingPin } : {}),
              ...(reviewPin ? { review_pin: reviewPin } : {}),
              session_id: c.sessionId,
            });
          }
          for (const p of prepped) {
            c.store.putTicket(p.record);
            c.store.audit(p.record.id, 'upsert', p.record.title);
            const blocked = p.deps.some((dep) => c.store.getTicket(dep)?.state !== 'merged');
            if (doKick && !blocked) setKickPendingDirect(c.store, p.record.id, p.executor, leaseUntil);
          }
        } catch (e) {
          for (const fp of txPrompts) { try { fs.unlinkSync(fp); } catch {} }
          throw e;
        }
        return '';
      });
    } catch (e) {
      await rollbackPreSubmit(c, createdWts, lockOwner);
      return errRes((e as Error).message);
    }
    if (txErr) { await rollbackPreSubmit(c, createdWts, lockOwner); return errRes(txErr); }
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
    return okRes({
      tickets: prepped.map((p) => presentTicket(c.store.getTicket(p.record.id))),
      kicked,
      queued_for_pace: queuedForPace,
      blocked: blockedIds,
      admission: admissionFor(c, 'impl', waveHost),
      watch_cmd: watchCommand(c.cwd),
    });
  });
}

export function runCloseTicket(c: Ctx, args: Record<string, any>, flag: { mutated: boolean }) {
  const tid = String(args.ticket_id ?? '').trim();
  clearKickPending(c, tid);
  const resMode = args.resolution === 'stopped' ? 'stopped' : args.resolution === 'indirect_merged' ? 'indirect_merged' : '';
  if (!tid || !resMode) return errRes('invalid_args: expected ticket_id and resolution (indirect_merged | stopped)');
  const reason = typeof args.reason === 'string' ? args.reason.trim() : '';
  const txRes = c.store.tx(() => {
    const cur = c.store.getTicket(tid);
    if (!cur) return { err: 'missing_ticket' } as const;
    if (c.store.hasInflight(tid) || ['launching', 'running', 'reviewing', 'merging', 'cancel_uncertain'].includes(cur.state)) {
      return { err: `ticket_in_flight: stop or settle ${tid} before closing` } as const;
    }
    return { ticket: markClosed(c.store, { ...cur }, resMode, reason, 'manual_close') } as const;
  });
  if ('err' in txRes && txRes.err) return errRes(txRes.err);
  flag.mutated = true;
  return okRes({ ticket: presentTicket(txRes.ticket) });
}

export async function runReconcile(c: Ctx, args: Record<string, any>, flag: { mutated: boolean }) {
  const wantIds = args.ticket_ids !== undefined ? strArr(args.ticket_ids) : null;
  if (args.ticket_ids !== undefined && !wantIds) return errRes('invalid_ticket_ids');
  const forceClose = args.force_close === true;
  const includeTerminal = args.include_terminal_non_merged === true;
  const allowTerminal = includeTerminal || Boolean(wantIds?.length && forceClose);
  const resolution: 'indirect_merged' | 'stopped' = args.resolution === 'stopped' ? 'stopped' : 'indirect_merged';
  const reason = typeof args.reason === 'string' ? args.reason.trim() : '';
  const flyingSet = new Set(['launching', 'running', 'reviewing', 'merging', 'cancel_uncertain']);
  const candidates = c.store.listTickets().filter((t) => (!wantIds || wantIds.includes(t.id)) && t.state !== 'merged');
  const reconciled_merged: string[] = [], reconciled_closed: string[] = [], gc_healed: string[] = [], skipped: Array<{ id: string; reason: string; hint?: string }> = [];
  for (const row of candidates) {
    if (c.store.hasInflight(row.id) || flyingSet.has(row.state)) { skipped.push({ id: row.id, reason: 'in_flight' }); continue; }
    if (!allowTerminal && DONE.has(row.state)) {
      if (wantIds?.includes(row.id)) skipped.push({ id: row.id, reason: 'terminal_non_merged', hint: '可传 include_terminal_non_merged: true 对账已终止旧票' });
      continue;
    }
    const mergedRes = await reconcileTicketMerge(c, row, { mode: 'manual', allowTerminal, detail: reason });
    if (mergedRes === 'merged') { reconciled_merged.push(row.id); flag.mutated = true; }
    else if (mergedRes === 'state_changed') skipped.push({ id: row.id, reason: 'state_changed' });
    else if (forceClose) {
      const applied = c.store.tx(() => {
        const cur = c.store.getTicket(row.id);
        if (!cur || cur.state === 'merged' || (!allowTerminal && DONE.has(cur.state)) || flyingSet.has(cur.state) || c.store.hasInflight(cur.id) || cur.revision !== row.revision) return false;
        markClosed(c.store, cur, resolution, reason || 'manual_reconcile', 'reconcile_manual');
        return true;
      });
      if (applied) {
        if (resolution === 'indirect_merged') reconciled_merged.push(row.id);
        else reconciled_closed.push(row.id);
        flag.mutated = true;
      } else skipped.push({ id: row.id, reason: 'state_changed' });
    } else {
      skipped.push({ id: row.id, reason: 'not_merged_yet', hint: '若已变基或通过整合分支合入，可带 force_close: true, resolution: "indirect_merged" 手动核销' });
    }
  }
  for (const g of c.store.listGc()) {
    if (g.state !== 'blocked' && g.state !== 'deferred' && g.state !== 'ready') continue;
    if (wantIds && !wantIds.includes(g.ticket_id)) continue;
    try {
      const insp = await c.adapter.inspectWorktree(g.host, g.worktree);
      if (insp.missing) {
        const res = await c.engine.gcWorktree(g.ticket_id, { worktree: g.worktree, healMissingOnly: true });
        if (res.state === 'done') { gc_healed.push(g.ticket_id); flag.mutated = true; }
        else skipped.push({ id: g.ticket_id, reason: res.reason ?? 'gc_heal_skipped' });
      }
    } catch { skipped.push({ id: g.ticket_id, reason: 'gc_heal_error' }); }
  }
  return okRes({ reconciled_merged, reconciled_closed, gc_healed, skipped });
}

export async function runGcPrune(c: Ctx, args: Record<string, any>, flag: { mutated: boolean }) {
  const wantIds = args.ticket_ids !== undefined ? strArr(args.ticket_ids) : null;
  if (args.ticket_ids !== undefined && !wantIds) return errRes('invalid_ticket_ids');
  const dryRun = args.dry_run !== false;
  const confirmed = args.confirm === true;
  const forceDirty = args.force_dirty === true;
  const preview: Array<Record<string, unknown>> = [], pruned: string[] = [], healed: string[] = [], skipped: Array<{ id: string; reason: string }> = [];
  for (const g of c.store.listGc()) {
    if (wantIds && !wantIds.includes(g.ticket_id)) continue;
    const preT = c.store.getTicket(g.ticket_id);
    if (!preT || preT.state !== 'merged') { skipped.push({ id: g.ticket_id, reason: 'ticket_not_merged' }); continue; }
    if (!sameWorktree(preT.host, preT.worktree, g.worktree) || preT.branch !== g.branch || preT.host !== g.host) { skipped.push({ id: g.ticket_id, reason: 'stale_gc_identity' }); continue; }
    if (c.store.hasInflight(g.ticket_id) || c.store.worktreeBusy(preT.worktree, preT.host)) { skipped.push({ id: g.ticket_id, reason: 'in_flight' }); continue; }
    if (dryRun || !confirmed) {
      try {
        const insp = await c.adapter.inspectWorktree(preT.host, preT.worktree, c.cfg.gc.allowed_ignored_dirs);
        preview.push({
          ticket_id: g.ticket_id, host: preT.host, worktree: preT.worktree, branch: preT.branch,
          gc_state: g.state, reason: g.reason, missing: Boolean(insp.missing),
          clean: insp.clean, stash_count: insp.stash_count, extra_ignored: insp.extra_ignored,
        });
      } catch { skipped.push({ id: g.ticket_id, reason: 'gc_prune_error' }); }
      continue;
    }
    const claim = c.store.tx(() => {
      const cur = c.store.getTicket(g.ticket_id);
      const curGc = c.store.db.prepare(`SELECT state, reason FROM gc_queue WHERE ticket_id=?`).get(g.ticket_id) as { state?: string; reason?: string | null } | undefined;
      if (!cur || cur.state !== 'merged') return { skip: 'ticket_not_merged' } as const;
      if (!sameWorktree(cur.host, cur.worktree, g.worktree) || cur.branch !== g.branch || cur.host !== g.host) return { skip: 'stale_gc_identity' } as const;
      if (!curGc || curGc.state === 'done') return { skip: 'already_done' } as const;
      if (curGc.state === 'running' || c.store.hasInflight(g.ticket_id) || c.store.worktreeBusy(cur.worktree, cur.host)) return { skip: 'in_flight' } as const;
      const prevState = curGc.state as 'ready' | 'blocked' | 'deferred' | 'done';
      const prevReason = curGc.reason ?? null;
      c.store.patchGc(g.ticket_id, 'running', null);
      return { cur, prevState, prevReason } as const;
    });
    if ('skip' in claim && claim.skip) { skipped.push({ id: g.ticket_id, reason: claim.skip }); continue; }
    const { cur, prevState, prevReason } = claim;
    const restoreLock = () => {
      c.store.tx(() => {
        const nowGc = c.store.db.prepare(`SELECT state FROM gc_queue WHERE ticket_id=?`).get(g.ticket_id) as { state?: string } | undefined;
        if (nowGc?.state === 'running') c.store.patchGc(g.ticket_id, prevState, prevReason);
      });
    };
    try {
      const insp = await c.adapter.inspectWorktree(cur.host, cur.worktree, c.cfg.gc.allowed_ignored_dirs);
      if (insp.missing) {
        restoreLock();
        const res = await c.engine.gcWorktree(g.ticket_id, { worktree: cur.worktree, healMissingOnly: true });
        if (res.state === 'done') { healed.push(g.ticket_id); flag.mutated = true; }
        else skipped.push({ id: g.ticket_id, reason: res.reason ?? 'gc_heal_skipped' });
        continue;
      }
      const expSha = cur.reviewed_sha ?? cur.head_sha ?? undefined;
      const rm = await c.adapter.removeWorktreeSafe(cur.host, cur.worktree, cur.branch, expSha, c.cfg.gc.allowed_ignored_dirs, undefined, (pd) => { c.store.setMetaJson(`gc_drop:${g.ticket_id}`, pd); }, forceDirty);
      if (rm.removed) {
        const committed = c.store.tx(() => {
          const nowGc = c.store.db.prepare(`SELECT state FROM gc_queue WHERE ticket_id=?`).get(g.ticket_id) as { state?: string } | undefined;
          if (nowGc?.state !== 'running') return false;
          c.store.db.prepare('DELETE FROM meta WHERE key=?').run(`gc_drop:${g.ticket_id}`);
          c.store.db.prepare(`UPDATE cards SET decision='pruned', decided_at=? WHERE ticket_id=? AND kind='gc_blocked' AND decision IS NULL`).run(c.store.now(), g.ticket_id);
          c.store.patchGc(g.ticket_id, 'done', forceDirty ? 'pruned_force_dirty' : 'pruned');
          c.store.audit(g.ticket_id, 'gc_pruned', cur.worktree, null, { force_dirty: forceDirty });
          return true;
        });
        if (committed) { pruned.push(g.ticket_id); flag.mutated = true; }
        else skipped.push({ id: g.ticket_id, reason: 'state_changed' });
      } else {
        restoreLock();
        skipped.push({ id: g.ticket_id, reason: rm.error ?? 'prune_failed' });
      }
    } catch { restoreLock(); skipped.push({ id: g.ticket_id, reason: 'gc_prune_error' }); }
  }
  return okRes({ dry_run: dryRun, confirmed, force_dirty: forceDirty, preview, pruned, healed, skipped });
}
