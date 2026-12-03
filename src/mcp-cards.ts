import { isSha40, type Sha40, type TicketRecord } from './types.ts';
import type { HufuStore } from './store.ts';
import type { Ctx } from './mcp-snapshot.ts';
import { pendingLines, redactAuditText } from './verify-gate.ts';
import { stopEscalationArbitration } from './runbook.ts';

const CANCEL_OK = new Set(['confirmed_dead', '已确认停止']), CANCEL_STOP = new Set(['confirmed_dead_stop', '确认停止并归档']);

export async function verifyCancelDead(c: Ctx, cardId: string, decision: string): Promise<string | null> {
  if (!CANCEL_OK.has(decision) && !CANCEL_STOP.has(decision)) return null;
  const meta = c.store.db.prepare('SELECT kind, body FROM cards WHERE id=?').get(cardId) as { kind: string; body: string } | undefined;
  if (meta?.kind !== 'cancel_uncertain') return null;
  const d = c.store.dispatch(meta.body);
  if (!d) return null;
  const obs = await c.adapter.status(d.dispatch_id, d.host, d.receipt_path).catch(() => null);
  return obs?.remote === 'alive' ? 'dispatch still alive; stop remote process before confirmed_dead' : null;
}

export async function verifyApproveOverride(c: Ctx, cardId: string, decision: string): Promise<{ verifiedHead?: Sha40; err?: string }> {
  if (decision !== 'approve_override' || !/^card:.+:review_cap:\d+$/.test(cardId)) return {};
  const meta = c.store.db.prepare('SELECT ticket_id, decision FROM cards WHERE id=?').get(cardId) as { ticket_id: string; decision: string | null } | undefined;
  if (!meta) return { err: 'card missing' };
  if (meta.decision != null) return { err: 'card already decided' };
  const t = c.store.getTicket(meta.ticket_id);
  if (!t || t.state !== 'waiting_human') return {};
  if (!isSha40(t.head_sha)) return { err: 'cannot approve_override without valid 40-char head_sha' };
  const bound = c.store.lastPayload(t.id, 'review_bound');
  if (!bound || bound.head_sha !== t.head_sha) return { err: 'cannot approve_override: review_bound head_sha mismatch' };
  const insp = await c.adapter.inspectWorktree(t.host, t.worktree).catch(() => null);
  if (!insp || !insp.clean || insp.head_sha !== t.head_sha) return { err: 'cannot approve_override: worktree is dirty or HEAD drifted from reviewed head_sha' };
  return { verifiedHead: t.head_sha };
}

export type CardAnnotation = { note?: string; append_text?: string };
const NOTE_CAP = 8000;
const clipNote = (v: unknown): string => (typeof v === 'string' ? redactAuditText(v).replace(/\s+/g, ' ').trim().slice(0, NOTE_CAP) : '');
/** 参谋随裁决一次性加注，与卡片裁决同一事务落库：note 是给编码员的批注，append_text 是原样追加的需求。
 *  stop 类裁决丢弃加注；同一行已存在则不重放。省得参谋先 append_input 再 answer_card，被 autopilot 轮询抢跑成两轮。
 *  返回 null 表示没有可写入的加注；回执里的 annotated 只在真正改动 pending_input 时为 true。 */
const annotate = (pending: string, decision: string, extra?: CardAnnotation): string | null => {
  const stop = decision === 'stop' || decision === '停止';
  const note = stop ? '' : clipNote(extra?.note), text = stop ? '' : clipNote(extra?.append_text);
  if (!note && !text) return null;
  const lines = pendingLines(pending);
  let added = false;
  // 与 appendInput 同规：外部文本不得伪装成引擎的 review_fail 行。
  for (const line of [note ? `advisor_note: ${note}` : '', text ? (/^\s*review_fail:/i.test(text) ? `external:${text}` : text) : '']) if (line && !lines.includes(line)) { lines.push(line); added = true; }
  return added ? JSON.stringify(lines) : null;
};
export function decideCardAction(store: HufuStore, cardId: string, decision: string, verifiedBy?: 'advisor', maxHops = 8, maxReview = 2, verifiedOverrideHead?: Sha40, extra?: CardAnnotation): { ok: boolean; annotated?: boolean; err?: string } {
  let annotated = false;
  // 加注与票据状态在同一事务内一起落库；null 表示无需写入。
  const withNote = (t: TicketRecord, next: string): string => { const pending = annotate(next, decision, extra); if (pending === null) return next; annotated = true; return pending; };
  const meta = store.db.prepare('SELECT ticket_id, kind, decision FROM cards WHERE id=?').get(cardId) as { ticket_id: string; kind: string; decision: string | null } | undefined;
  const cuStop = CANCEL_STOP.has(decision);
  if (meta?.kind === 'cancel_uncertain' && !CANCEL_OK.has(decision) && !cuStop) return { ok: false, err: 'cancel_uncertain requires confirmed_dead or confirmed_dead_stop after verifying remote exited' };
  const isRevCap = Boolean(meta && /^card:.+:review_cap:\d+$/.test(cardId));
  const isRevStuck = Boolean(meta && /^card:.+:review_stuck:\d+$/.test(cardId));
  const isCleanOrConflict = Boolean(meta && /^card:.+:(?:clean_commit|merge_conflict|gate_cap):\d+$/.test(cardId));
  const isMergeConflict = Boolean(meta && /^card:.+:merge_conflict:\d+$/.test(cardId));
  const isGateCap = Boolean(meta && /^card:.+:gate_cap:\d+$/.test(cardId));
  const isCleanCommit = Boolean(meta && /^card:.+:clean_commit:\d+$/.test(cardId));
  const isVerifyInfra = Boolean(meta && /^card:.+:verify_infra:\d+$/.test(cardId));
  const retryRevCap = decision === 'retry_review' || decision === 'retry_impl';
  if (isRevCap && !retryRevCap && decision !== 'approve_override' && decision !== 'stop') return { ok: false, err: 'review_cap card requires approve_override, retry_impl, retry_review, or stop' };
  if (isRevStuck && decision !== 'retry_review' && decision !== 'stop') return { ok: false, err: 'review_stuck card requires retry_review or stop' };
  if (isCleanOrConflict && decision !== 'retry_impl' && decision !== 'stop') return { ok: false, err: 'card requires retry_impl or stop' };
  if (isVerifyInfra && decision !== 'retry_verify' && decision !== 'retry_impl' && decision !== 'stop') return { ok: false, err: 'verify_infra card requires retry_verify, retry_impl, or stop' };
  const curTicket = meta ? store.getTicket(meta.ticket_id) : undefined;
  if (curTicket?.state === 'cancel_uncertain' && meta?.kind !== 'cancel_uncertain') return { ok: false, err: 'ticket locked in cancel_uncertain; decide cancel_uncertain card first' };
  if ((isRevCap || isRevStuck || isCleanOrConflict || isVerifyInfra) && meta?.decision == null && curTicket?.state !== 'waiting_human') return { ok: false, err: 'ticket is not waiting_human' };
  if ((isGateCap || isCleanCommit || isVerifyInfra) && meta && store.hasInflight(meta.ticket_id)) return { ok: false, err: 'dispatch still inflight; retry shortly' };
  if (meta?.kind === 'cancel_uncertain') {
    const inFly = (store.db.prepare(`SELECT COUNT(*) c FROM dispatches WHERE ticket_id=? AND finished_at IS NULL`).get(meta.ticket_id) as { c: number | bigint }).c;
    if (Number(inFly) > 0) return { ok: false, err: 'sibling cancel in progress; retry shortly' };
  }
  if ((isRevCap || isRevStuck) && meta) {
    if (isRevCap && retryRevCap && curTicket && curTicket.hops >= Math.max(1, maxHops)) return { ok: false, err: 'max_hops budget exhausted; choose approve_override or stop' };
    if (isRevCap && decision === 'approve_override' && curTicket && (!isSha40(curTicket.head_sha) || (verifiedOverrideHead && curTicket.head_sha !== verifiedOverrideHead) || store.lastPayload(curTicket.id, 'review_bound')?.head_sha !== curTicket.head_sha)) {
      return { ok: false, err: 'cannot approve_override: missing valid review_bound head_sha' };
    }
    const revFly = (store.db.prepare(`SELECT COUNT(*) c FROM dispatches WHERE ticket_id=? AND role='review' AND finished_at IS NULL`).get(meta.ticket_id) as { c: number | bigint }).c;
    if (Number(revFly) > 0) return { ok: false, err: 'sibling review cancel in progress; retry shortly' };
  }
  if ((isCleanOrConflict || isVerifyInfra) && meta && decision === 'retry_impl' && curTicket && curTicket.hops >= Math.max(1, maxHops)) return { ok: false, err: 'max_hops budget exhausted; choose stop' };
  const ok = store.decideCard(cardId, decision, () => {
    const t = meta ? store.getTicket(meta.ticket_id) : undefined;
    if (!t || (meta?.kind !== 'cancel_uncertain' && t.state === 'cancel_uncertain')) return false;
    if (isRevCap || isRevStuck || isCleanOrConflict || isVerifyInfra) stopEscalationArbitration(store, t.id, `card decided: ${decision}`);
    if (isRevCap) {
      const revFly = (store.db.prepare(`SELECT COUNT(*) c FROM dispatches WHERE ticket_id=? AND role='review' AND finished_at IS NULL`).get(t.id) as { c: number | bigint }).c;
      if (Number(revFly) > 0 || t.state !== 'waiting_human' || (retryRevCap && t.hops >= Math.max(1, maxHops))) return false;
      if (decision === 'approve_override') {
        if (!isSha40(t.head_sha) || (verifiedOverrideHead && t.head_sha !== verifiedOverrideHead) || store.lastPayload(t.id, 'review_bound')?.head_sha !== t.head_sha) return false;
        t.revision += 1; t.reviewed_sha = t.head_sha; t.state = 'ready_to_merge'; store.saveTicket(t);
        store.audit(t.id, 'owner_override', t.head_sha, null, { card_id: cardId, revision: t.revision, review_fails: t.review_fails });
        return;
      }
      t.revision += 1;
      if (decision === 'stop') { t.state = 'stopped'; store.saveTicket(t); return; }
      t.review_fails = Math.max(0, Math.min(Math.max(1, maxReview), 2) - 1);
      if (decision === 'retry_impl') {
        t.reviewed_sha = null;
        const verdict = store.lastPayload(t.id, 'review_verdict');
        const note = [verdict?.full_summary, verdict?.summary].find((s): s is string => typeof s === 'string' && Boolean(s.trim())) ?? '';
        // Wave 1 保留的完整审查阻塞段要真正进入下一轮编码，2400 字才装得下。
        const cleanNote = [...redactAuditText(note).replace(/\s+/g, ' ').trim()].slice(0, 2400).join('');
        const arr = pendingLines(t.pending_input_json).filter((x) => !x.startsWith('review_fail:'));
        arr.push(`review_fail: ${cleanNote ? `${cleanNote} — ` : ''}请根据上述审查阻塞点修改代码、跑通验证并提交新 commit。`);
        t.pending_input_json = withNote(t, JSON.stringify(arr));
      } else {
        // retry_review 也把票据入队：批注同样要跟着进下一轮审查。
        t.pending_input_json = withNote(t, t.pending_input_json);
      }
      t.state = 'queued'; store.saveTicket(t);
      if (decision === 'retry_impl') store.audit(t.id, 'retry_impl', cardId);
      return;
    }
    if (isRevStuck) {
      const revFly = (store.db.prepare(`SELECT COUNT(*) c FROM dispatches WHERE ticket_id=? AND role='review' AND finished_at IS NULL`).get(t.id) as { c: number | bigint }).c;
      if (Number(revFly) > 0 || t.state !== 'waiting_human') return false;
      t.revision += 1;
      if (decision === 'stop') { t.state = 'stopped'; store.saveTicket(t); store.audit(t.id, 'stop', 'card_stop', null, { card_id: cardId }); return; }
      t.pending_input_json = withNote(t, t.pending_input_json);
      t.state = 'queued'; store.saveTicket(t); store.audit(t.id, 'retry_review', cardId);
      return;
    }
    if (isCleanOrConflict) {
      if (t.state !== 'waiting_human' || store.hasInflight(t.id) || (decision === 'retry_impl' && t.hops >= Math.max(1, maxHops))) return false;
      t.revision += 1;
      if (decision === 'stop') { t.state = 'stopped'; store.saveTicket(t); store.audit(t.id, 'stop', 'card_stop', null, { card_id: cardId }); return; }
      const arr = JSON.parse(t.pending_input_json || '[]') as string[];
      if (isMergeConflict) {
        t.reviewed_sha = null;
        arr.push(`merge_conflict: 请 rebase ${t.target_branch} 解决合并冲突、跑通验证并提交新 commit。`);
      } else if (!isGateCap && !arr.some((x) => typeof x === 'string' && x.startsWith('clean_commit_nudge:'))) {
        arr.push('clean_commit_nudge: 请检查 git status 并执行 git add / git commit 提交当前改动（如未完成请先补齐并验证）。');
      }
      t.pending_input_json = withNote(t, JSON.stringify(arr)); t.state = 'queued'; store.saveTicket(t); store.audit(t.id, 'retry_impl', cardId);
      return;
    }
    if (isVerifyInfra) {
      if (t.state !== 'waiting_human' || store.hasInflight(t.id) || (decision === 'retry_impl' && t.hops >= Math.max(1, maxHops))) return false;
      t.revision += 1;
      if (decision === 'stop') { t.state = 'stopped'; store.saveTicket(t); store.audit(t.id, 'stop', 'card_stop', null, { card_id: cardId }); return; }
      const arr = pendingLines(t.pending_input_json).filter((x) => !x.startsWith('verify_failed:'));
      if (decision === 'retry_verify') {
        t.pending_input_json = JSON.stringify(arr); t.state = 'queued'; store.saveTicket(t); store.audit(t.id, 'retry_verify', cardId);
        return;
      }
      const body = (store.db.prepare('SELECT body FROM cards WHERE id=?').get(cardId) as { body?: string } | undefined)?.body ?? '';
      const lead = body.split('\n').map((x) => x.trim()).find(Boolean) ?? '';
      if (lead) arr.push(`verify_failed: ${lead}`);
      t.pending_input_json = withNote(t, JSON.stringify(arr)); t.state = 'queued'; store.saveTicket(t); store.audit(t.id, 'retry_impl', cardId);
      return;
    }
    if (meta?.kind === 'cancel_uncertain') {
      const inFly = (store.db.prepare(`SELECT COUNT(*) c FROM dispatches WHERE ticket_id=? AND finished_at IS NULL`).get(t.id) as { c: number | bigint }).c;
      if (t.state !== 'cancel_uncertain' || Number(inFly) > 0) return false;
      const openCu = (store.db.prepare(`SELECT COUNT(*) c FROM cards WHERE ticket_id=? AND kind='cancel_uncertain' AND decision IS NULL AND id!=?`).get(t.id, cardId) as { c: number | bigint }).c;
      const priorStop = store.db.prepare(`SELECT 1 FROM cards WHERE ticket_id=? AND id!=? AND ((kind='cancel_uncertain' AND decision IN ('confirmed_dead_stop','确认停止并归档')) OR (expected_revision=? AND decision IN ('stop','停止'))) LIMIT 1`).get(t.id, cardId, t.revision);
      if (cuStop || priorStop) {
        if (Number(openCu) === 0) {
          t.revision += 1; t.state = 'stopped';
          store.db.prepare(`UPDATE cards SET decision='cancelled', decided_at=? WHERE ticket_id=? AND decision IS NULL AND id!=? AND kind!='cancel_uncertain'`).run(store.now(), t.id, cardId);
        }
        store.saveTicket(t);
        return;
      }
    } else if (t.state !== 'waiting_human') return;
    const openCu = (store.db.prepare(`SELECT COUNT(*) c FROM cards WHERE ticket_id=? AND kind='cancel_uncertain' AND decision IS NULL AND id!=?`).get(t.id, cardId) as { c: number | bigint }).c;
    const openOther = (store.db.prepare(`SELECT COUNT(*) c FROM cards WHERE ticket_id=? AND kind!='cancel_uncertain' AND decision IS NULL AND id!=?`).get(t.id, cardId) as { c: number | bigint }).c;
    const sameHead = meta?.kind === 'ask' && /^card:.+:same_head:\d+$/.test(cardId);
    const arr = sameHead ? pendingLines(t.pending_input_json) : JSON.parse(t.pending_input_json || '[]') as string[];
    arr.push(`card:${cardId}=${decision}${verifiedBy === 'advisor' && meta?.kind === 'cancel_uncertain' ? ' (verified_by=advisor)' : ''}`);
    if (sameHead && decision !== 'stop' && decision !== '停止' && !arr.some((x) => x.startsWith('same_head_nudge:'))) {
      arr.push('same_head_nudge: 上轮未产生新提交，请实际修改代码并执行 git add / git commit 生成新 HEAD 后交回。');
    }
    t.pending_input_json = withNote(t, JSON.stringify(arr));
    if (Number(openCu) === 0) {
      t.state = Number(openOther) > 0 ? 'waiting_human' : 'queued';
      const noReviewer = meta?.kind === 'error' && /^card:.+:no_reviewer:\d+$/.test(cardId);
      if (t.state === 'queued' && (sameHead || noReviewer)) t.revision += 1;
    }
    store.saveTicket(t);
  });
  // 裁决没落地时批注也没落地：不回报 annotated。
  return ok ? { ok: true, ...(annotated ? { annotated: true } : {}) } : { ok: false, err: 'card already decided, missing, or stale revision' };
}
