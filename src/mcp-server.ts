import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { listUserWorkspaceHints, loadConfig, type AutopilotState, type WorkspaceSummary } from './types.ts';
import { isSelfPluginDir, normFsPath, pathHash, readRecentWorkspaces, resolveWorkspace } from './workspace.ts';
import { resolveDbPath } from './store.ts';
import { redactInlineDiff, redactSecrets } from './env.ts';
import { type CardAnnotation, verifyApproveOverride, verifyCancelDead, decideCardAction } from './mcp-cards.ts';
import { bindMr, isExternalAutopilotLive, runCloseTicket, runGcPrune, runReconcile, runSubmitTicket, runSubmitWave, syncInflight } from './mcp-reconcile.ts';
import { armSubmitUnfreeze, disarmSubmitUnfreeze, guardRepoDispatch, isDispatchFrozen, liftRepoDispatch, REPO_FREEZE_KEY, runAutopilot } from './autopilot.ts';
import { type Ctx, FLYING, SERVER_VERSION, admissionCfgFor, admissionFor, boardSummary, clearKickPending, depsOf, detectCapabilities, docPreviewRel, ensureFreshHostHealth, enter, errRes, formatWhy, leave, maybeReloadConfig, okRes, oneLine, openCtx, presentTicket, readDocPreview, readPanelHtml, redactEvents, setCampaign, snapshot, ticketDetail, unboundBoardSummary, unboundSnapshot, writeStateMd } from './mcp-snapshot.ts';
import { detectMcpDrift, mcpDriftGate, type McpDriftInfo } from './mcp-drift.ts';
import { CampaignStore } from './campaign-store.ts';
import { buildUpdateInfo, readUpdateCache, refreshUpdateCache, resolveUpdateCachePath } from './update-check.ts';

export { detectCapabilities };

const UI_URI = 'ui://hufu/panel', UI_MIME = 'text/html;profile=mcp-app', S_OPT = { type: 'string' }, N_OPT = { type: 'number' }, B_OPT = { type: 'boolean' }, S_ARR = { type: 'array', items: S_OPT }, ARGV_ARR = { type: 'array', items: S_ARR }, NULL_OBJ = { anyOf: [{ type: 'object' }, { type: 'null' }] };
const APP_ONLY = new Set(['hufu_ui_poll', 'hufu_ui_ticket_detail', 'hufu_ui_doc_preview']);
const PANE_META = { ui: { resourceUri: UI_URI }, 'com.google.antigravity/ui': { entrypoints: [{ type: 'aux_pane', title: '虎符' }, { type: 'global', title: '虎符 · 看板' }] } }, APP_META = { ui: { visibility: ['app'] } };
const PROTO = new Set(['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25']);
const TOOLS = [
  { name: 'hufu_board_summary', description: '读取当前虎符看板摘要并打开面板', inputSchema: { type: 'object', properties: { cwd: S_OPT, compact: B_OPT, wave: N_OPT } }, _meta: PANE_META },
  { name: 'hufu_submit_ticket', description: '提交一张单票并可选立即派发（branch/worktree/base_sha 可省略自动派生并确保隔离工作树；campaign_id 多活跃战役时必填）', inputSchema: { type: 'object', required: ['title'], properties: { campaign_id: S_OPT, id: S_OPT, title: S_OPT, prompt: S_OPT, worktree: S_OPT, branch: S_OPT, target_branch: S_OPT, base_sha: S_OPT, host: S_OPT, cwd: S_OPT, author_family: S_OPT, mr_iid: N_OPT, mr_url: S_OPT, kick: B_OPT, executor: S_OPT, wave: N_OPT, depends_on: S_ARR, skills: S_ARR, tags: S_ARR, stream_id: S_OPT, tips: S_OPT, allowed_files: S_ARR, verify_commands: ARGV_ARR, review_group: S_OPT, timeout_seconds: N_OPT, slot: S_OPT } } },
  { name: 'hufu_submit_wave', description: '原子校验 DAG 依赖并批量提交一个波次的多张票据，按主机健康准入平滑起跑', inputSchema: { type: 'object', required: ['tickets'], properties: { campaign_id: S_OPT, cwd: S_OPT, wave: N_OPT, target_branch: S_OPT, host: S_OPT, coding_pin: S_OPT, review_pin: S_OPT, kick: B_OPT, slot: S_OPT, tickets: { type: 'array', items: { type: 'object', required: ['title'], properties: { id: S_OPT, title: S_OPT, prompt: S_OPT, worktree: S_OPT, branch: S_OPT, target_branch: S_OPT, base_sha: S_OPT, host: S_OPT, author_family: S_OPT, mr_iid: N_OPT, mr_url: S_OPT, executor: S_OPT, wave: N_OPT, depends_on: S_ARR, skills: S_ARR, tags: S_ARR, stream_id: S_OPT, tips: S_OPT, allowed_files: S_ARR, verify_commands: ARGV_ARR, review_group: S_OPT, timeout_seconds: N_OPT } } } } } },
  { name: 'hufu_bind_mr', description: '后补绑定票据的 PR/MR 编号与链接', inputSchema: { type: 'object', required: ['ticket_id', 'mr_iid'], properties: { cwd: S_OPT, ticket_id: S_OPT, mr_iid: N_OPT, mr_url: S_OPT } } },
  { name: 'hufu_append_input', description: '向指定票据软追加需求并递增 revision（传入 retry: true 可将 failed 票据原地重置失败计数并重新入队）', inputSchema: { type: 'object', required: ['ticket_id'], properties: { cwd: S_OPT, ticket_id: S_OPT, text: S_OPT, retry: B_OPT } } },
  { name: 'hufu_answer_card', description: '参谋回答阻塞卡片（单写幂等；note / append_text 与裁决同一事务写入票据，不再需要先 append_input）', inputSchema: { type: 'object', required: ['card_id', 'decision'], properties: { cwd: S_OPT, card_id: S_OPT, decision: S_OPT, note: S_OPT, append_text: S_OPT } } },
  { name: 'hufu_stop_ticket', description: '停止票据后续派发并取消在飞任务', inputSchema: { type: 'object', required: ['ticket_id'], properties: { cwd: S_OPT, ticket_id: S_OPT } } },
  /**
   * 仓库级安全全停（不暴力删锁）：① 短事务内持久化仓级冻结标记 `meta['repo_dispatch_frozen']`（phase=cancelling）并废止当前 autopilot 租约，
   * MCP 与 autopilot 双驱动自此停止一切新派发；② 事务外逐票走 stopTicket → adapter.cancel()，全部回执落地后才把 phase 改为 settled。
   * 返回 `{ frozen, stopped_ids, uncertain_ids }`：取消结果未知或无法安全停止的票如实进 `uncertain_ids`，不报假成功。
   * cancelling 期间拒绝 resume 与新票/波次解冻。取消结束后，resume: true 或成功提交的新票/新波次（同一写入事务）才解冻。冻结期间看板只读轮询不受影响。
   */
  { name: 'hufu_stop_all', description: '仓库级安全全停：冻结全仓派发并废止自动推进租约，再逐票安全取消在飞/排队票；取消结果未知的票如实列入 uncertain_ids。逐票取消结束前拒绝解冻；结束后 resume: true 或成功提交新票/波次才恢复派发', inputSchema: { type: 'object', properties: { cwd: S_OPT, reason: S_OPT, resume: B_OPT } } },
  { name: 'hufu_reconcile', description: '对账核销已通过整合分支间接合入的票据，并清理失联工作树残留记录', inputSchema: { type: 'object', properties: { cwd: S_OPT, ticket_ids: S_ARR, force_close: B_OPT, resolution: S_OPT, reason: S_OPT, include_terminal_non_merged: B_OPT } } },
  { name: 'hufu_close_ticket', description: '手动核销或收口单张非在飞票据（indirect_merged 或 stopped）', inputSchema: { type: 'object', required: ['ticket_id', 'resolution'], properties: { cwd: S_OPT, ticket_id: S_OPT, resolution: S_OPT, reason: S_OPT } } },
  { name: 'hufu_gc_prune', description: '清理已合入票据的工作树残留（默认只预览，dry_run=false 且 confirm=true 才执行，prune_missing=true 可核销缺失或退役主机条目）', inputSchema: { type: 'object', properties: { cwd: S_OPT, ticket_ids: S_ARR, dry_run: B_OPT, confirm: B_OPT, force_dirty: B_OPT, prune_missing: B_OPT } } },
  { name: 'hufu_why', description: '读取指定票据的审计因果链', inputSchema: { type: 'object', required: ['ticket_id'], properties: { cwd: S_OPT, ticket_id: S_OPT } } },
  { name: 'hufu_set_campaign', description: '记录战役计划（含波次插槽 wave_slots）、发版态势与本会话置顶策略，并可选更新工作流技能；campaign_id / status / plan_markdown 走多战役写路径', inputSchema: { type: 'object', properties: { cwd: S_OPT, campaign_id: S_OPT, status: S_OPT, plan_markdown: S_OPT, plan: NULL_OBJ, release: NULL_OBJ, policy: NULL_OBJ, enabled_skills: S_ARR, sync_remote: B_OPT } } },
  { name: 'hufu_ui_poll', description: '面板只读轮询', inputSchema: { type: 'object', properties: { force: B_OPT, workspace: S_OPT } }, _meta: APP_META },
  { name: 'hufu_ui_ticket_detail', description: '面板只读读取票据与 MR/CI 详情', inputSchema: { type: 'object', required: ['ticket_id'], properties: { ticket_id: S_OPT, workspace: S_OPT } }, _meta: APP_META },
  { name: 'hufu_ui_doc_preview', description: '面板只读预览当前工作区的 STATE.md、HANDOFF 交接文档或战役计划书（doc: plan 配 campaign_id；脱敏纯文本，不提供写入）', inputSchema: { type: 'object', required: ['doc'], properties: { doc: S_OPT, owner: S_OPT, campaign_id: S_OPT, workspace: S_OPT } }, _meta: APP_META },
];
/** 面板顶部的醒目漂移提示：只读看板可继续看，写入已被拦截。 */
const driftNoticeText = (info: McpDriftInfo): string => `⚠️ MCP 版本漂移：插件磁盘已更新至 ${info.disk_version ?? 'unknown'}，当前 MCP 进程仍为 ${info.running_version}，请在 Customizations 中关闭并重新开启 hufu-agy 重载后再操作（只读看板可继续查看，写入已被拦截）`;

/** 只读透传本地更新缓存：0ms 同步读盘，绝不在看板轮询路径上发起任何网络请求。 */
const updateInfoOf = () => buildUpdateInfo(SERVER_VERSION, readUpdateCache(resolveUpdateCachePath()));
/** 漂移门禁一律读最新磁盘状态：5s 缓存会把「启动后立刻发生的入口脚本重建」掩盖在启动那次检查里。 */
const freshDrift = () => detectMcpDrift({ cache_ms: 0 });
/**
 * 漂移期后台逃逸堵洞：除 HUFU_ALLOW_STALE_MCP=1 显式放行外，漂移时一律不跑 syncInflight，
 * 后台派发 / 合入 / 远端写全部停摆，只读看板继续可用。
 */
export function driftBlocksBackground(info: McpDriftInfo = freshDrift()): boolean {
  return info.stale && process.env.HUFU_ALLOW_STALE_MCP !== '1';
}

/** 把 mcp_drift 与 update_info 挂到 structuredContent 供面板消费；notice=true 时在文本顶部插入漂移横幅。 */
function attachDrift(res: any, info: McpDriftInfo, notice = false): any {
  const base = res && typeof res === 'object' ? res : {};
  const first = Array.isArray(base.content) ? base.content[0] : undefined;
  const text = typeof first?.text === 'string' ? first.text : '';
  const body = base.structuredContent && typeof base.structuredContent === 'object' ? base.structuredContent : {};
  return { ...base, content: [{ type: 'text', text: notice && info.stale ? `${driftNoticeText(info)}\n${text}` : text }], structuredContent: { ...body, mcp_drift: info, update_info: updateInfoOf() } };
}

const uriToDir = (u: unknown): string | null => { if (typeof u !== 'string' || !u) return null; try { return u.startsWith('file:') ? fileURLToPath(u) : path.resolve(u); } catch { return null; } };

function loadOrCreateUiToken(): string {
  const envTok = process.env.HUFU_UI_TOKEN?.trim();
  if (envTok && /^[0-9a-f]{32}$/i.test(envTok)) return envTok.toLowerCase();
  const userCfg = process.env.HUFU_USER_CONFIG?.trim();
  const tokenFile = userCfg
    ? path.join(path.dirname(path.resolve(userCfg)), `${path.basename(userCfg)}.ui-token`)
    : path.join(os.homedir(), '.hufu', 'ui-token');
  try {
    const st = fs.lstatSync(tokenFile);
    if (st.isFile() && !st.isSymbolicLink()) {
      const existing = fs.readFileSync(tokenFile, 'utf8').trim();
      if (/^[0-9a-f]{32}$/i.test(existing)) return existing.toLowerCase();
    }
  } catch {}
  const fresh = crypto.randomBytes(16).toString('hex');
  try {
    fs.mkdirSync(path.dirname(tokenFile), { recursive: true, mode: 0o700 });
    const tmp = `${tokenFile}.tmp.${process.pid}.${Date.now()}`;
    fs.writeFileSync(tmp, `${fresh}\n`, { mode: 0o600 });
    fs.renameSync(tmp, tokenFile);
  } catch {}
  return fresh;
}

type StopAllResult = { frozen: true; lease_revoked: boolean; stopped_ids: string[]; uncertain_ids: string[] };

/** 第一步只写冻结标记并废止租约；第二步在事务外逐票调用 stopTicket。取消结束前 phase 保持 cancelling，拒绝解冻。 */
async function stopAll(c: Ctx, reason?: string): Promise<StopAllResult | null> {
  const note = oneLine(redactSecrets(redactInlineDiff(reason ?? '')).text, 200);
  const epoch = crypto.randomBytes(8).toString('hex');
  const plan = c.store.tx(() => {
    const freeze = c.store.getMetaJson<{ phase?: string }>(REPO_FREEZE_KEY);
    if (freeze?.phase === 'cancelling' && !liftRepoDispatch(c.store)) return null;
    c.store.setMetaJson(REPO_FREEZE_KEY, { reason: note, frozen_at: c.store.now(), pid: process.pid, phase: 'cancelling', epoch });
    const cur = c.store.getMetaJson<AutopilotState>('autopilot_state');
    const leaseRevoked = cur?.status === 'running' || cur?.status === 'verifying';
    if (cur && leaseRevoked) c.store.setMetaJson('autopilot_state', { ...cur, owner: `revoked:${cur.owner}`, pid: 0, expires_at: 0, status: 'stale' });
    const tickets = c.store.listTickets();
    const targets = tickets.filter((t) => !['merged', 'failed', 'stopped', 'cancel_uncertain', 'merging'].includes(t.state)).map((t) => t.id);
    const uncertain = tickets.filter((t) => t.state === 'cancel_uncertain' || t.state === 'merging').map((t) => t.id);
    return { leaseRevoked, targets, uncertain };
  });
  if (!plan) return null;
  const stoppedIds: string[] = [], uncertainIds = plan.uncertain;
  try {
    for (const id of plan.targets) {
      const ticket = await c.engine.stopTicket(id).catch(() => null);
      if (ticket?.state === 'stopped') stoppedIds.push(id);
      else uncertainIds.push(id);
    }
  } finally {
    c.store.tx(() => {
      const cur = c.store.getMetaJson<{ phase?: string; epoch?: string }>(REPO_FREEZE_KEY);
      if (cur?.phase === 'cancelling' && cur.epoch === epoch) c.store.setMetaJson(REPO_FREEZE_KEY, { ...cur, phase: 'settled' });
    });
  }
  return { frozen: true, lease_revoked: plan.leaseRevoked, stopped_ids: stoppedIds, uncertain_ids: uncertainIds.filter((id) => c.store.getTicket(id)?.state !== 'merged') };
}

async function main(): Promise<void> {
  const uiToken = loadOrCreateUiToken();
  const pinnedRoot = process.env.HUFU_CWD ? resolveWorkspace(process.env.HUFU_CWD).worktreeRoot : null;
  const ctxPool = new Map<string, Ctx>(), idToRoot = new Map<string, string>();
  const holder = { cur: guardRepoDispatch(openCtx(process.env.HUFU_CWD || process.cwd(), uiToken)) };
  if (!isSelfPluginDir(holder.cur.cwd)) {
    const initNorm = normFsPath(holder.cur.cwd);
    ctxPool.set(initNorm, holder.cur);
    idToRoot.set(pathHash(initNorm), initNorm);
  }
  let hostRoots: string[] = [];
  let bindTail: Promise<unknown> = Promise.resolve(), canRoots = false, rootsState: 'idle' | 'pending' | 'done' = 'idle', rootsSeq = 0;
  let rootsWait: Promise<void> | null = null, clearRootsTimer: (() => void) | null = null, resolveRoots: (() => void) | null = null;
  const finishRoots = () => { rootsState = 'done'; clearRootsTimer?.(); clearRootsTimer = null; resolveRoots?.(); resolveRoots = null; rootsWait = null; };
  const hasHufuAnchor = (d: string) => fs.existsSync(path.join(d, '.hufu', 'config.json')) || fs.existsSync(path.join(d, '.hufu', 'HANDOFF.md')) || fs.existsSync(path.join(d, '.hufu', 'STATE.md'));
  const hasHufuState = (d: string) => {
    if (hasHufuAnchor(d)) return true;
    const ws = resolveWorkspace(d);
    return Boolean(ws.gitCommonDir && fs.existsSync(path.join(ws.gitCommonDir, 'hufu', 'hufu.sqlite')));
  };
  const resolveRepoDir = (raw: string, strict = false): string | null => {
    const ws = resolveWorkspace(raw);
    const d = ws.isGit ? ws.worktreeRoot : (strict ? (hasHufuAnchor(ws.worktreeRoot) ? ws.worktreeRoot : null) : ws.worktreeRoot);
    return d && fs.existsSync(d) && !isSelfPluginDir(d) ? d : null;
  };
  const getOrOpenCtx = (dir: string, opts: { setDefault?: boolean; onlyIfPlaceholder?: boolean; guard?: () => boolean } = {}): Promise<Ctx> => {
    const run = bindTail.then(async () => {
      if (opts.guard && !opts.guard()) return holder.cur;
      if (opts.onlyIfPlaceholder && !isSelfPluginDir(holder.cur.cwd)) return holder.cur;
      const norm = normFsPath(dir);
      let next = ctxPool.get(norm);
      if (!next) {
        next = guardRepoDispatch(openCtx(norm, uiToken));
        ctxPool.set(norm, next);
        idToRoot.set(pathHash(norm), norm);
        // 漂移期首开工作区也必须零写入：boot reconcile 与 STATE.md 一律跳过，只读看板照常可用。
        if (process.env.HUFU_SKIP_BOOT_RECONCILE !== '1' && !driftBlocksBackground() && !next.managedTicketWorktree && !isSelfPluginDir(norm) && !isExternalAutopilotLive(next.store) && !isDispatchFrozen(next.store)) {
          enter(next);
          try { await next.engine.reconcileOnBoot(); writeStateMd(next); } catch (e) { process.stderr.write(`[hufu] boot reconcile err: ${(e as Error).message}\n`); } finally { leave(next); }
        }
      }
      if (opts.setDefault) {
        const old = holder.cur;
        holder.cur = next;
        if (old !== next && isSelfPluginDir(old.cwd)) {
          old.stale = true;
          if (old.ops === 0) try { old.store.db.close(); } catch {}
        }
      }
      return next;
    });
    bindTail = run.catch(() => {}); return run;
  };
  const discoverKnownRoots = (): string[] => {
    const seen = new Set<string>(), out: string[] = [];
    const push = (raw: string) => {
      const norm = normFsPath(raw);
      if (seen.has(norm) || !fs.existsSync(norm) || isSelfPluginDir(norm)) return;
      seen.add(norm);
      idToRoot.set(pathHash(norm), norm);
      out.push(norm);
    };
    if (!pinnedRoot) {
      for (const entry of readRecentWorkspaces()) {
        const resolved = resolveRepoDir(entry.root);
        if (resolved) push(resolved);
      }
    }
    for (const [k, ctx] of ctxPool.entries()) if (!ctx.stale && !isSelfPluginDir(ctx.cwd)) push(k);
    for (const r of hostRoots) push(r);
    if (!pinnedRoot) {
      for (const hint of listUserWorkspaceHints()) {
        const resolved = resolveRepoDir(hint, true);
        if (resolved && hasHufuState(resolved)) push(resolved);
      }
    }
    return out;
  };
  const listWorkspaceSummaries = (activeRoot: string): WorkspaceSummary[] => {
    const activeNorm = normFsPath(activeRoot);
    return discoverKnownRoots().map((root) => {
      const ctx = ctxPool.get(root);
      let active = 0, attention = 0, ready = 0, targetBranch: string | undefined;
      if (ctx && !ctx.stale) {
        targetBranch = ctx.targetBranch;
        const tickets = ctx.store.listTickets();
        const openSet = new Set(ctx.store.listOpenCards().map((x) => x.ticket_id));
        attention = openSet.size;
        for (const t of tickets) {
          if (t.state === 'ready_to_merge') ready += 1;
          else if ((t.state === 'waiting_human' || t.state === 'cancel_uncertain') && !openSet.has(t.id)) attention += 1;
          else if (FLYING.has(t.state)) active += 1;
        }
      }
      return { id: pathHash(root), name: path.basename(root) || ctx?.project || 'hufu', ...(targetBranch ? { target_branch: targetBranch } : {}), active, attention, ready, current: root === activeNorm };
    });
  };
  const activeContexts = (): Ctx[] => {
    const out: Ctx[] = [];
    const seenDb = new Set<string>();
    const pushCtx = (ctx: Ctx) => {
      if (ctx.stale || isSelfPluginDir(ctx.cwd)) return;
      const dbKey = normFsPath(resolveDbPath(process.env.HUFU_DB_PATH, ctx.cwd));
      if (seenDb.has(dbKey)) return;
      seenDb.add(dbKey);
      out.push(ctx);
    };
    pushCtx(holder.cur);
    for (const ctx of ctxPool.values()) pushCtx(ctx);
    return out;
  };
  const findCtxByTicket = (ticketId: string): Ctx | undefined => {
    if (!ticketId) return undefined;
    const hits = activeContexts().filter((ctx) => Boolean(ctx.store.getTicket(ticketId)));
    if (hits.length > 1) throw new Error('ambiguous_workspace: multiple active workspaces contain this ticket_id; pass cwd explicitly');
    return hits[0];
  };
  const findCtxByCard = (cardId: string): Ctx | undefined => {
    if (!cardId) return undefined;
    const hasCard = (ctx: Ctx) => Boolean(ctx.store.db.prepare('SELECT 1 FROM cards WHERE id=? LIMIT 1').get(cardId));
    const hits = activeContexts().filter(hasCard);
    if (hits.length > 1) throw new Error('ambiguous_workspace: multiple active workspaces contain this card_id; pass cwd explicitly');
    return hits[0];
  };
  if (process.env.HUFU_SKIP_BOOT_RECONCILE !== '1' && !driftBlocksBackground() && !holder.cur.managedTicketWorktree && !isSelfPluginDir(holder.cur.cwd) && !isExternalAutopilotLive(holder.cur.store) && !isDispatchFrozen(holder.cur.store)) {
    const c0 = enter(holder.cur);
    try { await c0.engine.reconcileOnBoot(); writeStateMd(c0); } catch (e) { process.stderr.write(`[hufu] boot reconcile err: ${(e as Error).message}\n`); } finally { leave(c0); }
  }
  setInterval(() => {
    if (driftBlocksBackground()) return;
    for (const ctx of ctxPool.values()) {
      if (ctx.stale || ctx.managedTicketWorktree || isSelfPluginDir(ctx.cwd) || isDispatchFrozen(ctx.store)) continue;
      if (ctx !== holder.cur) {
        const needsBg = ctx.store.inflight().length > 0 || ctx.store.listTickets().some((t) => FLYING.has(t.state) || t.state === 'ready_to_merge');
        if (!needsBg) continue;
      }
      void syncInflight(ctx);
    }
  }, 3000).unref();
  // 版本更新检查：启动延迟 3s 后异步刷新本地缓存（零阻塞）；stdin 结束立即 abort，绝不挂起退出。
  const updateAbort = new AbortController();
  const updateTimer = setTimeout(() => {
    if (process.env.HUFU_NO_UPDATE_CHECK === '1' || holder.cur.cfg.updates?.check === false) return;
    void refreshUpdateCache({ signal: updateAbort.signal }).catch(() => {});
  }, 3000);
  updateTimer.unref?.();
  let buf = Buffer.alloc(0), lspMode = false;
  const send = (msg: Record<string, unknown>) => { const b = JSON.stringify(msg); process.stdout.write(lspMode ? `Content-Length: ${Buffer.byteLength(b, 'utf8')}\r\n\r\n${b}` : `${b}\n`); };
  const handleTool = async (name: string, args: Record<string, any>, meta: Record<string, any> | undefined) => {
    if (APP_ONLY.has(name)) {
      const tok = typeof args._ui_token === 'string' ? args._ui_token : meta?.ui_token;
      if (meta?.caller === 'model' || args._caller === 'model' || typeof tok !== 'string' || !/^[0-9a-f]{32}$/i.test(tok)) {
        return errRes(`forbidden: ${name} requires valid app ui token`);
      }
      if (tok !== uiToken) {
        return { isError: true, content: [{ type: 'text', text: 'token_stale: MCP 服务已重启，请关闭并重新打开虎符面板' }], structuredContent: { error: 'token_stale', server_version: SERVER_VERSION } };
      }
    }
    // 三方漂移自检：变更类工具在漂移期间刹车，只读工具继续放行。
    const drift = freshDrift();
    const driftBlock = mcpDriftGate(name, drift);
    if (driftBlock) return { isError: true, content: [{ type: 'text', text: driftBlock }], structuredContent: { error: 'reload_required', mcp_drift: drift } };
    let bound: Ctx | undefined;
    try {
      if (name === 'hufu_ui_doc_preview') {
        const wsRaw = typeof args.workspace === 'string' ? args.workspace.trim() : '';
        if (wsRaw) {
          if (!idToRoot.has(wsRaw)) discoverKnownRoots();
          const wsRoot = idToRoot.get(wsRaw);
          const norm = wsRoot ? normFsPath(wsRoot) : '';
          const opened = norm ? ctxPool.get(norm) : undefined;
          if (!opened || opened.stale || (pinnedRoot && norm !== normFsPath(pinnedRoot))) return errRes('unknown_workspace');
          bound = opened;
        } else if (isSelfPluginDir(holder.cur.cwd)) {
          return errRes('unknown_workspace');
        }
      } else if (args.cwd !== undefined && typeof args.cwd === 'string') {
        const raw = args.cwd.trim(), dir = raw ? resolveRepoDir(raw) : null;
        if (!dir) return errRes('invalid_cwd: path does not exist or is a plugin dir');
        if (pinnedRoot && normFsPath(dir) !== normFsPath(pinnedRoot)) return errRes('cwd_conflict: workspace already bound to a different repo');
        rootsState = 'done';
        const promote = isSelfPluginDir(holder.cur.cwd) || hostRoots.length === 0 || hostRoots.includes(normFsPath(dir));
        try {
          bound = pinnedRoot ? holder.cur : await getOrOpenCtx(dir, { setDefault: promote });
        } finally { finishRoots(); }
      } else {
        if (rootsWait) await rootsWait;
        await bindTail;
        const wsId = typeof args.workspace === 'string' ? args.workspace.trim() : '';
        if (APP_ONLY.has(name) && wsId) {
          if (!idToRoot.has(wsId)) discoverKnownRoots();
          const wsRoot = idToRoot.get(wsId);
          if (wsRoot && (!pinnedRoot || normFsPath(wsRoot) === normFsPath(pinnedRoot))) {
            bound = await getOrOpenCtx(wsRoot);
          }
        }
        if (!bound && !pinnedRoot && name === 'hufu_submit_ticket' && isSelfPluginDir(holder.cur.cwd) && args.worktree) {
          const dir = resolveRepoDir(String(args.worktree), true);
          if (dir && String(args.host || loadConfig(dir).runner.target_host || 'local') === 'local') { rootsState = 'done'; try { bound = await getOrOpenCtx(dir, { setDefault: true }); } finally { finishRoots(); } }
        }
        if (!bound && !pinnedRoot && ctxPool.size >= 1) {
          if (typeof args.card_id === 'string' && args.card_id.trim()) bound = findCtxByCard(args.card_id.trim());
          else if (typeof args.ticket_id === 'string' && args.ticket_id.trim()) bound = findCtxByTicket(args.ticket_id.trim());
        }
        if (!bound && !pinnedRoot && isSelfPluginDir(holder.cur.cwd) && hostRoots[0]) {
          bound = await getOrOpenCtx(hostRoots[0], { setDefault: true });
        }
        if (name === 'hufu_ui_poll' && !wsId && !bound && !pinnedRoot && isSelfPluginDir(holder.cur.cwd)) {
          const recent = readRecentWorkspaces(12 * 3600_000);
          const hot = recent.filter((x) => Date.now() - Date.parse(x.updated_at) <= 30 * 60_000);
          if (hot.length === 1 || (hot.length === 0 && recent.length === 1)) {
            bound = await getOrOpenCtx((hot[0] ?? recent[0])!.root);
          }
        }
      }
    } catch (e) { return errRes((e as Error).message); }
    const targetCtx = bound ?? holder.cur;
    if (isSelfPluginDir(targetCtx.cwd) && !pinnedRoot) {
      if (name === 'hufu_ui_poll') return attachDrift(okRes(unboundSnapshot(listWorkspaceSummaries(''))), drift);
      if (name === 'hufu_board_summary') return attachDrift(unboundBoardSummary(args, listWorkspaceSummaries('')), drift, true);
      if (name === 'hufu_ui_doc_preview' || name === 'hufu_ui_ticket_detail') return errRes('unknown_workspace');
      return errRes('unbound_workspace: pass local repo cwd or configure HUFU_CWD');
    }
    const c = enter(targetCtx); const flag = { mutated: false };
    try {
      if (name === 'hufu_board_summary') return attachDrift(boardSummary(c, args, listWorkspaceSummaries(c.cwd)), drift, true);
      if (name === 'hufu_ui_poll') {
        if (isDispatchFrozen(c.store) || driftBlocksBackground(drift)) return attachDrift(okRes(snapshot(c, listWorkspaceSummaries(c.cwd))), drift);
        if (args.force === true && !isSelfPluginDir(c.cwd)) {
          await Promise.race([syncInflight(c).catch(() => {}), new Promise<void>((r) => setTimeout(r, 4000))]);
        } else {
          const st = setTimeout(() => void syncInflight(c), 0); st.unref?.();
        }
        return attachDrift(okRes(snapshot(c, listWorkspaceSummaries(c.cwd))), drift);
      }
      if (name === 'hufu_ui_ticket_detail') return await ticketDetail(c, args);
      if (name === 'hufu_ui_doc_preview') {
        if (isSelfPluginDir(c.cwd)) return errRes('unknown_workspace');
        if (args.doc === 'plan') {
          const cs = new CampaignStore(c.store, { cwd: c.cwd });
          const cid = typeof args.campaign_id === 'string' && args.campaign_id.trim() ? args.campaign_id.trim() : (cs.primaryActiveCampaign()?.id ?? '');
          if (!cid) return errRes('missing_campaign_id: doc=plan 需要 campaign_id');
          const full = cs.readPlanDoc(cid);
          if (full === null) return errRes('missing_doc');
          const clipped = full.slice(0, 16384);
          return okRes({ text: redactSecrets(clipped).text, rel: `.hufu/plans/${cid}.md`, truncated: clipped.length < full.length, bytes: Buffer.byteLength(full, 'utf8') }, redactSecrets(clipped).text);
        }
        const rel = docPreviewRel(args.doc, args.owner);
        const preview = readDocPreview(c.cwd, rel);
        return okRes(preview, preview.text);
      }
      if (name === 'hufu_bind_mr') {
        const res = await bindMr(c, String(args.ticket_id ?? ''), Number(args.mr_iid), args.mr_url ? String(args.mr_url) : undefined);
        if (!res.ok) return errRes(res.err);
        flag.mutated = true; return okRes({ ticket: presentTicket(res.ticket) });
      }
      if (name === 'hufu_why') {
        const id = String(args.ticket_id ?? '');
        const events = redactEvents(c.store.why(id));
        const summary = formatWhy(events, c.store.getTicket(id));
        return okRes({ events, summary }, `【虎符 · 因果】\n${summary}`);
      }
      if (name === 'hufu_submit_ticket' || name === 'hufu_submit_wave') {
        armSubmitUnfreeze(c.store);
        try { return name === 'hufu_submit_ticket' ? await runSubmitTicket(c, args, flag) : await runSubmitWave(c, args, flag); }
        finally { disarmSubmitUnfreeze(c.store); }
      }
      if (name === 'hufu_append_input') {
        const tid = String(args.ticket_id ?? '').trim();
        const rawText = typeof args.text === 'string' ? args.text : '';
        if (args.retry === true) {
          const r = c.engine.retryInPlace(tid, rawText || undefined);
          if (!r.ok || !r.ticket) return errRes(r.err || 'retry_failed');
          flag.mutated = true;
          const deps = depsOf(r.ticket);
          const blocked_by = deps.filter((dep) => c.store.getTicket(dep)?.state !== 'merged');
          if (blocked_by.length) {
            c.store.audit(tid, 'dep_wait', blocked_by.join(','));
            return okRes({ ticket: presentTicket(c.store.getTicket(tid)), retried: true, kicked: { ok: false, reason: 'blocked_by_deps' }, blocked_by });
          }
          await ensureFreshHostHealth(c, r.ticket.host);
          const adm = admissionFor(c, 'impl', r.ticket.host);
          const kicked = adm.allowCount > 0 ? await c.engine.kick(tid, undefined, admissionCfgFor(c, r.ticket.host)?.max_concurrency) : { ok: false, reason: `admission_${adm.zone}:${adm.reason}` };
          return okRes({ ticket: presentTicket(c.store.getTicket(tid)), retried: true, kicked });
        }
        if (!rawText.trim()) return errRes('missing_text: text is required unless retry is true');
        flag.mutated = true;
        return okRes({ ticket: presentTicket(await c.engine.appendInput(tid, rawText)) });
      }
      if (name === 'hufu_answer_card') {
        maybeReloadConfig(c);
        const cardId = String(args.card_id ?? '');
        const decision = String(args.decision ?? '');
        const annotation: CardAnnotation = {};
        for (const key of ['note', 'append_text'] as const) {
          if (args[key] === undefined || args[key] === null) continue;
          if (typeof args[key] !== 'string') return errRes(`invalid_${key}: expected string`);
          annotation[key] = args[key];
        }
        const meta = c.store.db.prepare('SELECT kind FROM cards WHERE id=?').get(cardId) as { kind: string } | undefined;
        const isGenericStop = meta && !/^card:.+:(?:review_cap|review_stuck):\d+$/.test(cardId)
          && (meta.kind === 'ask' || meta.kind === 'error' || meta.kind === 'gc_blocked')
          && (decision === 'stop' || decision === '停止');
        if (isGenericStop) {
          const res = await c.engine.answerCard(cardId, decision);
          flag.mutated = res.ok;
          return res.ok ? okRes({ decided: true }) : errRes(res.err!);
        }
        const aliveErr = await verifyCancelDead(c, cardId, decision);
        if (aliveErr) return errRes(aliveErr);
        const ov = await verifyApproveOverride(c, cardId, decision);
        if (ov.err) return errRes(ov.err);
        const res = decideCardAction(c.store, cardId, decision, 'advisor', c.engine.maxHops, c.engine.maxReview, ov.verifiedHead, annotation);
        flag.mutated = res.ok;
        // annotated 只回如实结果：裁决未落地、或裁决本身不保留批注（如 approve_override / stop）时不上报。
        return res.ok ? okRes({ decided: true, ...(res.annotated ? { annotated: true } : {}) }) : errRes(res.err!);
      }
      if (name === 'hufu_stop_ticket') { const tid = String(args.ticket_id ?? ''); clearKickPending(c, tid); flag.mutated = true; return okRes({ ticket: presentTicket(await c.engine.stopTicket(tid)) }); }
      if (name === 'hufu_stop_all') {
        if (args.reason !== undefined && args.reason !== null && typeof args.reason !== 'string') return errRes('invalid_reason: expected string');
        if (args.resume === true) {
          const lifted = liftRepoDispatch(c.store);
          if (!lifted && isDispatchFrozen(c.store)) return errRes('stop_all_in_progress');
          flag.mutated = true;
          return okRes({ frozen: false, stopped_ids: [], uncertain_ids: [] }, '【虎符 · 解冻】仓级派发已恢复');
        }
        const reason = typeof args.reason === 'string' ? args.reason : undefined;
        const res = await stopAll(c, reason);
        if (!res) return errRes('stop_all_in_progress');
        flag.mutated = true;
        for (const id of [...res.stopped_ids, ...res.uncertain_ids]) clearKickPending(c, id);
        return okRes(res, `【虎符 · 全量停止】已冻结派发 · 已停 ${res.stopped_ids.length} · 结果未知 ${res.uncertain_ids.length}${res.lease_revoked ? ' · 已废止自动推进租约' : ''}`);
      }
      if (name === 'hufu_close_ticket') return runCloseTicket(c, args, flag);
      if (name === 'hufu_reconcile') return await runReconcile(c, args, flag);
      if (name === 'hufu_gc_prune') return await runGcPrune(c, args, flag);
      if (name === 'hufu_set_campaign') return setCampaign(c, args, flag);
      return errRes(`unknown tool: ${name}`);
    } catch (e) { return errRes((e as Error).message); }
    finally { if (flag.mutated) writeStateMd(c); leave(c); }
  };
  const dispatch = async (raw: string) => {
    let msg: any;
    try { msg = JSON.parse(raw); } catch { return send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }); }
    if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0') return send({ jsonrpc: '2.0', id: msg?.id ?? null, error: { code: -32600, message: 'Invalid Request' } });
    if ((msg.id === 'hufu-roots' || (typeof msg.id === 'string' && msg.id.startsWith('hufu-roots-chg:'))) && typeof msg.method !== 'string') {
      const isInit = msg.id === 'hufu-roots';
      if (isInit && rootsState !== 'pending') return;
      try {
        const rawRoots = (Array.isArray(msg.result?.roots) ? msg.result.roots : []) as Array<{ uri?: unknown }>;
        const dirs: string[] = [...new Set<string>(rawRoots.map((r) => uriToDir(r?.uri)).map((u) => u ? resolveRepoDir(u, false) : null).filter((d): d is string => Boolean(d)).map(normFsPath))];
        hostRoots = dirs;
        if (!pinnedRoot && dirs[0]) {
          await getOrOpenCtx(dirs[0], isInit ? { onlyIfPlaceholder: true, setDefault: true, guard: () => rootsState === 'pending' && isSelfPluginDir(holder.cur.cwd) } : { setDefault: true });
        }
      } catch (e) { process.stderr.write(`[hufu] roots bind err: ${(e as Error).message}\n`); } finally { if (isInit) finishRoots(); }
      return;
    }
    if (typeof msg.method !== 'string') return send({ jsonrpc: '2.0', id: msg.id ?? null, error: { code: -32600, message: 'Invalid Request' } });
    const id = msg.id, m = msg.method;
    if (m === 'notifications/initialized') {
      if (!pinnedRoot && isSelfPluginDir(holder.cur.cwd) && canRoots && rootsState === 'idle') { rootsState = 'pending'; rootsWait = new Promise<void>((r) => { const t = setTimeout(finishRoots, 1500); clearRootsTimer = () => clearTimeout(t); resolveRoots = r; }); send({ jsonrpc: '2.0', id: 'hufu-roots', method: 'roots/list', params: {} }); }
      return;
    }
    if (m === 'notifications/roots/list_changed') {
      if (!pinnedRoot && canRoots) send({ jsonrpc: '2.0', id: `hufu-roots-chg:${++rootsSeq}`, method: 'roots/list', params: {} });
      return;
    }
    if (id === undefined) return;
    try {
      if (m === 'initialize') {
        if (msg.params?.capabilities?.roots) canRoots = true;
        const rootCandidates = [...(Array.isArray(msg.params?.workspaceFolders) ? msg.params.workspaceFolders : []), ...(Array.isArray(msg.params?.roots) ? msg.params.roots : [])] as Array<{ uri?: unknown }>;
        const parsedRoots: string[] = [...new Set<string>(rootCandidates.map((r) => uriToDir(r?.uri)).map((u) => u ? resolveRepoDir(u) : null).filter((d): d is string => Boolean(d)).map(normFsPath))];
        if (parsedRoots.length) hostRoots = parsedRoots;
        const rawDir = uriToDir(msg.params?.workspaceFolders?.[0]?.uri ?? msg.params?.roots?.[0]?.uri ?? msg.params?.rootUri), dir = rawDir ? resolveRepoDir(rawDir) : null;
        if (!pinnedRoot && isSelfPluginDir(holder.cur.cwd) && dir) { rootsState = 'done'; try { await getOrOpenCtx(dir, { setDefault: true, onlyIfPlaceholder: true }); } finally { finishRoots(); } }
        const reqVer = typeof msg.params?.protocolVersion === 'string' ? msg.params.protocolVersion : '';
        const warm = setTimeout(() => { try { if (!holder.cur.stale) detectCapabilities(holder.cur.cwd, holder.cur.cfg); } catch {} }, 10);
        warm.unref?.();
        return send({ jsonrpc: '2.0', id, result: { protocolVersion: PROTO.has(reqVer) ? reqVer : '2024-11-05', capabilities: { tools: {}, resources: {} }, serverInfo: { name: 'hufu-agy', version: SERVER_VERSION } } });
      }
      if (m === 'ping') return send({ jsonrpc: '2.0', id, result: {} });
      if (m === 'tools/list') return send({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
      if (m === 'resources/list') return send({ jsonrpc: '2.0', id, result: { resources: [{ uri: UI_URI, name: 'Hufu Panel', mimeType: UI_MIME, _meta: { ui: { prefersBorder: false } } }] } });
      if (m === 'resources/read') return msg.params?.uri !== UI_URI ? send({ jsonrpc: '2.0', id, error: { code: -32602, message: 'unknown resource' } }) : send({ jsonrpc: '2.0', id, result: { contents: [{ uri: UI_URI, mimeType: UI_MIME, text: readPanelHtml(holder.cur.cwd, uiToken), _meta: { ui: { prefersBorder: false } } }] } });
      if (m === 'tools/call') return send({ jsonrpc: '2.0', id, result: await handleTool(String(msg.params?.name ?? ''), (msg.params?.arguments ?? {}) as Record<string, any>, msg.params?._meta as Record<string, any> | undefined) });
      return send({ jsonrpc: '2.0', id, error: { code: -32601, message: `method not found: ${m}` } });
    } catch (e) { return send({ jsonrpc: '2.0', id, error: { code: -32603, message: (e as Error).message } }); }
  };
  const MAX_LSP_HDR = 16 * 1024, MAX_LSP_BODY = 16 * 1024 * 1024;
  let streamBroken = false;
  const abortStream = (msg: string) => {
    streamBroken = true;
    buf = Buffer.alloc(0);
    send({ jsonrpc: '2.0', id: null, error: { code: -32600, message: msg } });
    process.stdin.pause();
  };
  process.stdin.on('data', (chunk: Buffer) => {
    if (streamBroken) return;
    buf = Buffer.concat([buf, chunk]);
    for (;;) {
      const lead = buf.toString('utf8', 0, Math.min(buf.length, 64)).trimStart().toLowerCase();
      const headerish = lead.startsWith('content-length:') || lead.startsWith('content-type:') || (lead.length > 0 && ('content-length:'.startsWith(lead) || 'content-type:'.startsWith(lead)));
      if (headerish) {
        const hdr = buf.indexOf('\r\n\r\n');
        if (hdr === -1) {
          if (buf.length > MAX_LSP_HDR) abortStream('LSP header too large');
          break;
        }
        lspMode = true;
        if (hdr > MAX_LSP_HDR) { abortStream('LSP header too large'); break; }
        const hdrText = buf.subarray(0, hdr).toString('utf8');
        const clMatches = [...hdrText.matchAll(/^[ \t]*Content-Length:[ \t]*(.*)$/gim)];
        const len = clMatches.length === 1 && /^\d+$/.test(clMatches[0]![1]!.trim()) ? Number(clMatches[0]![1]!.trim()) : NaN;
        if (!Number.isSafeInteger(len) || len < 0 || len > MAX_LSP_BODY) {
          abortStream('invalid Content-Length');
          break;
        }
        if (len === 0) { buf = buf.subarray(hdr + 4); continue; }
        const end = hdr + 4 + len;
        if (buf.length < end) break;
        const raw = buf.subarray(hdr + 4, end).toString('utf8'); buf = buf.subarray(end); void dispatch(raw); continue;
      }
      const nl = buf.indexOf('\n');
      if (nl === -1) {
        if (buf.length > MAX_LSP_BODY) abortStream('frame too large');
        break;
      }
      const line = buf.subarray(0, nl).toString('utf8').trim(); buf = buf.subarray(nl + 1); if (line) void dispatch(line);
    }
  });
  process.stdin.on('end', () => {
    updateAbort.abort();
    clearTimeout(updateTimer);
    try { holder.cur.store.db.close(); } catch {}
    for (const ctx of ctxPool.values()) try { ctx.store.db.close(); } catch {}
  });
}
if (/(?:^|[\\/])mcp-server\.(?:ts|mjs|js)$/.test(process.argv[1] ?? '')) {
  if (process.argv[2] === 'autopilot') void runAutopilot(process.argv.slice(3)).then((code) => process.exit(code));
  else void main();
}
