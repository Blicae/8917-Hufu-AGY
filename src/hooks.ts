import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_HANDOFF, loadConfig } from './config.ts';
import { redactSecrets } from './env.ts';
import { bindSessionHealthReader, formatHandoffIndex, inspectHandoff, maybeHandoffPrompt, readFencedHandoff, shortConv, syncHandoffMtime } from './handoff.ts';
import { FACTS_FILE, FACTS_MAX_BYTES, VER, advanceNotify, bulletinDelta, completeSignals, readStateSignals, renderMilestoneNotice, seedSignals, type NotifyCursor } from './hooks-notify.ts';
import { DEFAULT_COMPACT_CEILING, finiteToken, hookCursorPath, projectHealth, readSessionHealth, sessionHealthPath, writeAtomicJson } from './session-health.ts';
import { readCounselNotes, scanTranscript, type LongJsonState } from './transcript-scan.ts';
import type { DisplayTerms, HandoffConfig, HufuConfig, NotifyMode } from './types.ts';
import { RELEASE_TAG_BASE, isRemoteNewer, readUpdateCache, resolveUpdateCachePath } from './update-check.ts';
import { DEFAULT_DISPLAY_TERMS, resolveDisplayTerms } from './runbook.ts';
import { runWatch } from './watch.ts';
import { clipUtf8, inspectSafeFile, isSelfPluginDir, recordRecentWorkspace, resolveWorkspace } from './workspace.ts';

export { clipUtf8, inspectHandoff };
export { redactSecrets };
export { hookCursorPath, readSessionHealth, sessionHealthPath };
export { readCounselTakeaways } from './transcript-scan.ts';
export type { SessionHealth, SessionHealthSlot } from './session-health.ts';

const MAX = 2048, WARN = 2 * 1024 * 1024;
const NOTE = '\n…[已截断：STATE.md 超过 2KB]';
const RESUME_RE = /^\s*(?:接棒(?:\s+([0-9a-f]{6,24}))?|resume\s+handoff(?:\s+([0-9a-f]{6,24}))?)(?:$|[\s\p{P}])/iu;

type Cursor = NotifyCursor & {
  version: number; hash: string; tx_bytes?: number; scan_offset?: number; long_state?: LongJsonState;
  pending_reanchor?: boolean; compactions?: number; reanchors?: number; last_reanchor_at?: string | null;
  last_compaction_tx_bytes?: number;
  user_turns?: number; last_user_hash?: string; context_tokens?: number | null;
  compact_samples?: number[];
  last_checkpoint_turn?: number; handoff_mtime_ms?: number; last_handoff_turn?: number; last_handoff_tx_bytes?: number;
  last_prompt_turn?: number; last_prompt_tx_bytes?: number; consecutive_unwritten?: number;
  pending_warn?: boolean; warned_tx?: boolean; warned_comp?: number; warned_ratio?: boolean;
  update_notified_version?: string;
};

type HookBody = {
  hookEventName?: string; hook_event_name?: string; event?: string;
  conversationId?: string; conversation_id?: string;
  transcriptPath?: string; transcript_path?: string; cwd?: string;
  lastUserInput?: string; last_user_input?: string;
  isSubagent?: boolean; is_subagent?: boolean; subagent?: boolean;
  parentConversationId?: string; parent_conversation_id?: string;
};

export type HookExtra = { lastUserInput?: string; isSubagent?: boolean };
type CounselDisplay = { counsel_active: boolean; terms: DisplayTerms };
const defaultDisplay = (): CounselDisplay => ({ counsel_active: true, terms: { ...DEFAULT_DISPLAY_TERMS } });
function counselAnchor(display: CounselDisplay, notifyMode: NotifyMode, reanchor: boolean, turns: number, newTurn: boolean): string {
  if (notifyMode === 'quiet' || !display.counsel_active || (!reanchor && (turns <= 0 || turns % 12 !== 0 || !newTurn))) return '';
  const notes = readCounselNotes(path.join(os.homedir(), '.hufu', 'counsel-prefs.jsonl'), 300);
  const cues = [
    notes.some((note) => note.kind === 'resonance') ? '延续已验证的顺畅节奏' : '',
    notes.some((note) => note.kind === 'friction') ? '减少已确认的打断与重复' : '',
  ].filter(Boolean);
  const label = display.terms.counsel || DEFAULT_DISPLAY_TERMS.counsel;
  return `【${label} · 心流陪伴】延续当前目标与协作节奏；先保心流，需要裁决时再展开。${cues.length ? `\n【默契提示】${cues.join('；')}；观察原文仅保留在本机。` : ''}`;
}
function safeHooksCfg(cwd: string): HufuConfig['hooks'] & { notify_mode: NotifyMode; handoff: HandoffConfig; compaction_warn_count: number; contextCeiling: number | null; display: CounselDisplay; updateCheck: boolean } {
  try {
    const { hooks: h, display, config_meta: meta, updates } = loadConfig(cwd), th = h.handoff?.context_token_threshold;
    return {
      display: { counsel_active: display?.counsel_active !== false, terms: resolveDisplayTerms(display?.terms) },
      notify_mode: h.notify_mode ?? 'milestone',
      state_md_max_bytes: h.state_md_max_bytes || MAX, transcript_warn_bytes: h.transcript_warn_bytes || WARN,
      compaction_warn_count: h.compaction_warn_count || 4, handoff: { ...DEFAULT_HANDOFF, ...(h.handoff ?? {}) },
      contextCeiling: meta?.handoff_context_threshold_explicit && th !== undefined ? Math.floor(th) : null,
      updateCheck: updates?.check !== false,
    };
  } catch { return { display: defaultDisplay(), notify_mode: 'milestone', state_md_max_bytes: MAX, transcript_warn_bytes: WARN, compaction_warn_count: 4, handoff: { ...DEFAULT_HANDOFF }, contextCeiling: null, updateCheck: true }; }
}

const PLUGIN_MANIFEST = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'plugin.json');
function diskPluginVersion(): string | null {
  try {
    const v = (JSON.parse(fs.readFileSync(PLUGIN_MANIFEST, 'utf8')) as { version?: unknown }).version;
    return typeof v === 'string' && v.trim() ? v.trim() : null;
  } catch { return null; }
}
/** 纯本地模板：只拼版本号与纯数字 Tag 链接，绝不采信远端自由文本；磁盘已追平远端时返回空串，让位给 mcp-drift 重载提醒。 */
export function updateNoticeLine(latest: string | null, diskVersion: string | null, notified?: string): string {
  if (!latest || !diskVersion || notified === latest || !isRemoteNewer(latest, diskVersion)) return '';
  return `【虎符 · 更新】发现新版本 ${latest}（本机 ${diskVersion}）：${RELEASE_TAG_BASE}${latest}`;
}
/** 0ms 纯读：只读本机缓存与磁盘清单，绝不发网络、绝不写回 update-check.json（避免与 mcp-server 的 RMW 竞态）。 */
function sessionUpdateNotice(cfg: ReturnType<typeof safeHooksCfg>, cur: Cursor): string {
  if (process.env.HUFU_NO_UPDATE_CHECK === '1' || cfg.updateCheck === false) return '';
  const latest = readUpdateCache(resolveUpdateCachePath())?.latest_version ?? null;
  const line = updateNoticeLine(latest, diskPluginVersion(), cur.update_notified_version);
  if (line && latest) cur.update_notified_version = latest;
  return line;
}
function medianTokens(samples: number[]): number | null {
  const xs = samples.map(finiteToken).filter((n): n is number => n !== null).slice(-8).sort((a, b) => a - b);
  if (!xs.length) return null;
  const mid = Math.floor(xs.length / 2);
  return xs.length % 2 ? xs[mid]! : Math.round((xs[mid - 1]! + xs[mid]!) / 2);
}
type Water = { observed: number | null; source: 'observed' | 'config' | 'default'; ceiling: number; ratio: number; level: 'ok' | 'warn' | 'critical' };
function waterOf(cur: Cursor, cfg: ReturnType<typeof safeHooksCfg>): Water {
  const observed = medianTokens(Array.isArray(cur.compact_samples) ? cur.compact_samples : []), explicit = cfg.contextCeiling;
  const source: Water['source'] = observed ? 'observed' : explicit ? 'config' : 'default';
  const ceiling = observed ?? explicit ?? DEFAULT_COMPACT_CEILING, ratio = ceiling > 0 ? (finiteToken(cur.context_tokens) ?? 0) / ceiling : 0;
  const level: Water['level'] = ratio >= 0.90 || (cur.compactions ?? 0) >= (cfg.compaction_warn_count || 6) ? 'critical' : ratio >= 0.70 ? 'warn' : 'ok';
  return { observed, source, ceiling, ratio, level };
}

function redactThenClip(raw: { buf: Buffer; size: number }, max: number, note = NOTE): string {
  const redacted = Buffer.from(redactSecrets(raw.buf.toString('utf8')).text, 'utf8');
  return clipUtf8(redacted, max, raw.size > max || redacted.length > max, note);
}

function readSafeFile(cwd: string, file: string, maxRead: number): { buf: Buffer; size: number; mtimeMs: number } | null {
  const res = inspectSafeFile(cwd, file, maxRead);
  return res.kind === 'ok' ? res : null;
}

/** A file of the board directory `<root>/.hufu`: STATE.md itself or the facts filed next to it. */
function readBoardFile(root: string, name: string, maxRead: number): { buf: Buffer; size: number; mtimeMs: number } | null {
  return readSafeFile(root, path.join(root, '.hufu', name), maxRead);
}

function readCursor(cwd: string, conversationId?: string): Cursor | null {
  try {
    const raw: unknown = JSON.parse(fs.readFileSync(hookCursorPath(cwd, conversationId), 'utf8'));
    if (!raw || typeof raw !== 'object') return null;
    const row = raw as Partial<Cursor>;
    return typeof row.version === 'number' && typeof row.hash === 'string' ? (row as Cursor) : null;
  } catch { return null; }
}

function inject(text: string, userMarkdown?: string): string {
  const sys: { systemMessage: string; metadata?: { user_markdown: string } } = { systemMessage: text };
  if (userMarkdown) sys.metadata = { user_markdown: userMarkdown };
  return JSON.stringify({ injectSteps: [{ systemMessage: sys }] });
}

function warnPrompt(cur: Cursor, cfg: ReturnType<typeof safeHooksCfg>, curConv: string | undefined, water: Water): string | undefined {
  const overTx = (cur.tx_bytes ?? 0) > cfg.transcript_warn_bytes;
  const overComp = (cur.compactions ?? 0) >= (cfg.compaction_warn_count || 6);
  const overRatio = water.ratio >= 0.90;
  const needTx = overTx && !cur.warned_tx;
  const needComp = overComp && (cur.warned_comp ?? 0) < (cur.compactions ?? 0);
  const needRatio = overRatio && !cur.warned_ratio;
  if (!cur.pending_warn && !needTx && !needComp && !needRatio) return undefined;
  cur.pending_warn = false;
  if (overTx) cur.warned_tx = true;
  if (overComp) cur.warned_comp = cur.compactions ?? 0;
  if (overRatio) cur.warned_ratio = true;
  const tag = shortConv(curConv);
  const parts: string[] = [];
  if (overTx) parts.push(`对话记录已超过 ${(cfg.transcript_warn_bytes / 1048576).toFixed(0)}MB`);
  if (overComp) parts.push(`主会话已累计压缩 ${cur.compactions ?? 0} 次`);
  if (overRatio) parts.push(`上下文已到压缩线 ${Math.round(water.ratio * 100)}%`);
  return `【虎符 · 护航】${parts.join('，')}，建议适时新开一个窗口继续，以免主对话被执行尾气拖慢。\n\n一键接棒口令：\`接棒 ${tag}\` / \`resume handoff ${tag}\``;
}

export function runHook(event: string, cwd: string, transcriptPath?: string, conversationId?: string, extra?: HookExtra): string {
  if (process.env.HUFU_DISABLE_HOOKS === '1' || process.env.HUFU_WORKER === '1' || extra?.isSubagent === true) return '';
  const ws = resolveWorkspace(cwd), anchorRoot = ws.worktreeRoot;
  if ((event === 'SessionStart' || event === 'PreInvocation') && !isSelfPluginDir(anchorRoot)) {
    recordRecentWorkspace(anchorRoot, conversationId);
  }
  const cfg = safeHooksCfg(anchorRoot);
  const prev = readCursor(anchorRoot, conversationId);
  const tx = scanTranscript(transcriptPath, prev);
  const compacted = Boolean(tx && (tx.shrunk || tx.checkpoints > 0));
  const cur: Cursor = prev ? { ...prev } : { version: 0, hash: '', compactions: 0, reanchors: 0, last_reanchor_at: null, user_turns: 0 };
  if (tx) {
    cur.tx_bytes = tx.bytes;
    cur.scan_offset = tx.scanOffset;
    if (tx.longState) cur.long_state = tx.longState; else delete cur.long_state;
    cur.user_turns = (cur.user_turns ?? 0) + tx.userTurns;
    if (tx.preCompactSamples.length) {
      cur.compact_samples = [...(Array.isArray(cur.compact_samples) ? cur.compact_samples : []), ...tx.preCompactSamples]
        .map((n) => finiteToken(n)).filter((n): n is number => n !== null).slice(-8);
    }
    if (tx.resetContext || tx.shrunk) cur.context_tokens = tx.contextTokens;
    else if (tx.contextTokens !== null) cur.context_tokens = tx.contextTokens;
    if (compacted) {
      cur.compactions = (cur.compactions ?? 0) + Math.max(1, tx.checkpoints);
      cur.pending_reanchor = true;
      cur.last_checkpoint_turn = cur.user_turns ?? 0;
      cur.last_compaction_tx_bytes = tx.shrunk ? 0 : tx.bytes;
      const tokensDropped = tx.checkpoints > 0 || cur.context_tokens == null || (prev?.context_tokens != null && cur.context_tokens < prev.context_tokens);
      if (tokensDropped) cur.warned_ratio = false;
      if (cur.compactions >= cfg.compaction_warn_count) cur.pending_warn = true;
    }
    if (tx.bytes > cfg.transcript_warn_bytes && !cur.warned_tx) cur.pending_warn = true;
  }
  let wantsResume = false;
  let resumeOwner: string | undefined;
  let newInput = false;
  if (extra?.lastUserInput) {
    const uHash = crypto.createHash('sha256').update(extra.lastUserInput).digest('hex').slice(0, 16);
    if (cur.last_user_hash !== uHash) {
      newInput = true;
      cur.last_user_hash = uHash;
      if (!tx || tx.userTurns === 0) cur.user_turns = (cur.user_turns ?? 0) + 1;
      const rm = RESUME_RE.exec(extra.lastUserInput);
      if (rm) {
        wantsResume = true;
        resumeOwner = (rm[1] || rm[2] || '').trim() || undefined;
      }
    }
  }
  syncHandoffMtime(anchorRoot, cur, conversationId);
  const water = waterOf(cur, cfg);
  // Only a real user turn moves the active-window pin: a new prompt in the hook body, a fresh
  // USER_INPUT row in the transcript, or the first time this conversation is ever seen.
  const promote = event === 'SessionStart' || (event === 'PreInvocation' && (newInput || !prev || (tx?.userTurns ?? 0) > 0));

  if (event === 'SessionStart' || event === 'PreInvocation') {
    const mainRoot = ws.isLinkedWorktree ? ws.gitMainRoot : null, stateMax = cfg.state_md_max_bytes + 64;
    const wtState = readBoardFile(anchorRoot, 'STATE.md', stateMax);
    const stateRoot = wtState ? anchorRoot : mainRoot;
    const stateRaw = wtState ?? (mainRoot ? readBoardFile(mainRoot, 'STATE.md', stateMax) : null);
    const hIndex = event === 'SessionStart' ? formatHandoffIndex(anchorRoot, cfg, conversationId) : '';
    const stateText = stateRaw ? redactThenClip(stateRaw, cfg.state_md_max_bytes, NOTE) : '';
    const version = stateText ? (VER.exec(stateText)?.[1] ? Number(VER.exec(stateText)![1]) : 0) : 0;
    const hash = stateText ? crypto.createHash('sha256').update(stateText).digest('hex') : '';
    // The document is folded; the cursor works from the complete facts filed beside it and falls back to
    // what the document shows when they are missing or stale. A seed counts only what it really injected.
    const shown = readStateSignals(stateText);
    const full = completeSignals(stateRaw && stateRoot ? readBoardFile(stateRoot, FACTS_FILE, FACTS_MAX_BYTES) : null, shown, version);
    const seed = seedSignals(shown, full);
    if (event === 'SessionStart') advanceNotify(cur, seed, 'seed');

    if (event === 'PreInvocation') {
      const mustReanchor = Boolean(cur.pending_reanchor);
      // 参谋只进入已有看板的虎符工作区（本工作树或 linked worktree 的主仓 STATE.md）。普通仓库第 12 轮保持静默。
      const companion = stateRaw ? counselAnchor(cfg.display, cfg.notify_mode, mustReanchor, cur.user_turns ?? 0, newInput || (tx?.userTurns ?? 0) > 0 || !prev) : '';
      const userMd = warnPrompt(cur, cfg, conversationId, water);
      const resumeRes = wantsResume && cfg.handoff.enabled ? readFencedHandoff(anchorRoot, cfg.handoff.max_bytes, conversationId, true, resumeOwner) : { block: '', over: false };
      // Board pushes key on structured signals tracked per window, never on the STATE.md version or
      // hash: a re-anchor injects the whole document (nothing left to announce), "milestone" announces
      // only what is new to this window, "verbose" keeps the legacy compact delta, "quiet" stays mute
      // (it also skips the rolling-checkpoint nag; re-anchor, explicit 接棒 and health warnings remain).
      const delta = advanceNotify(cur, mustReanchor ? seed : full, mustReanchor ? 'seed' : prev ? 'delta' : 'first');
      const stateChanged = Boolean(stateText) && (!prev || prev.hash !== hash || (version > 0 && prev.version !== version));
      const board = cfg.notify_mode === 'quiet' ? '' : cfg.notify_mode === 'verbose' ? (stateChanged ? bulletinDelta(stateText) : '') : renderMilestoneNotice(delta);
      const checkpointTip = mustReanchor || cfg.notify_mode === 'quiet' ? '' : maybeHandoffPrompt(anchorRoot, ws, cfg, cur, conversationId, tx, Boolean(resumeRes.block), water.level);
      if (!mustReanchor && !board && !userMd && !resumeRes.block && !checkpointTip && !companion) {
        if (tx || prev || (conversationId && conversationId !== 'default')) {
          writeAtomicJson(hookCursorPath(anchorRoot, conversationId), cur);
          projectHealth(anchorRoot, conversationId, cur, water, promote);
        }
        return '';
      }
      if (stateText) { cur.version = version; cur.hash = hash; }
      if (mustReanchor) {
        cur.pending_reanchor = false;
        cur.reanchors = (cur.reanchors ?? 0) + 1;
        cur.last_reanchor_at = new Date().toISOString();
        const ho = cfg.handoff.enabled ? (resumeRes.block ? resumeRes : readFencedHandoff(anchorRoot, cfg.handoff.max_bytes, conversationId, wantsResume, resumeOwner)) : { block: '', over: false };
        const maxB = cfg.handoff.max_bytes;
        const limTxt = maxB % 1024 === 0 ? `${maxB / 1024}KB` : `${maxB}B`;
        const slimTip = ho.over ? `\n> 注意：\`${ho.rel ?? '.hufu/HANDOFF.md'}\` 已超 ${limTxt} 上限，请尽快覆写瘦身。` : '';
        const anchored = stateText
          ? clipUtf8(Buffer.from(`【防偏移重锚】检测到对话压缩，已重新校准当前目标与波次状态：\n${stateText}`, 'utf8'), cfg.state_md_max_bytes, undefined, NOTE)
          : ho.block
            ? '【防偏移重锚】检测到对话压缩，已重新注入工作区语义交接快照：'
            : (userMd ? '【虎符换窗提醒】检测到对话压缩，请留意下方会话健康提示。' : '');
        writeAtomicJson(hookCursorPath(anchorRoot, conversationId), cur);
        projectHealth(anchorRoot, conversationId, cur, water, promote);
        const out = `${anchored}${slimTip}${ho.block}${companion ? `\n\n${companion}` : ''}`.trimStart();
        return (out || userMd) ? inject(out || '【防偏移重锚】', userMd) : '';
      }
      writeAtomicJson(hookCursorPath(anchorRoot, conversationId), cur);
      projectHealth(anchorRoot, conversationId, cur, water, promote);
      const out = [board, resumeRes.block.trimStart(), checkpointTip, companion].filter(Boolean).join('\n\n') || '【虎符换窗提醒】请留意下方会话健康提示。';
      return inject(out, userMd);
    }

    // 每会话每版本仅提醒一次：游标记账，缓存只读不改写。
    const notice = event === 'SessionStart' && cfg.notify_mode !== 'quiet' ? sessionUpdateNotice(cfg, cur) : '';

    if (!stateText) {
      if (notice || tx || prev || (conversationId && conversationId !== 'default')) {
        writeAtomicJson(hookCursorPath(anchorRoot, conversationId), cur);
        projectHealth(anchorRoot, conversationId, cur, water, promote);
      }
      const head = hIndex.trimStart();
      return notice ? inject(head ? `${head}\n\n${notice}` : notice) : (hIndex ? inject(head) : '');
    }
    cur.version = version; cur.hash = hash;
    cur.pending_reanchor = false;
    cur.reanchors = (cur.reanchors ?? 0) + 1;
    cur.last_reanchor_at = new Date().toISOString();
    writeAtomicJson(hookCursorPath(anchorRoot, conversationId), cur);
    projectHealth(anchorRoot, conversationId, cur, water, promote);
    return inject(`${stateText}${hIndex}${notice ? `\n\n${notice}` : ''}`);
  }

  if (event === 'Stop') {
    if (tx || prev) { writeAtomicJson(hookCursorPath(anchorRoot, conversationId), cur); projectHealth(anchorRoot, conversationId, cur, water, false, true); }
    return '';
  }
  return '';
}

function pickStr(...vals: unknown[]): string | undefined {
  for (const v of vals) if (typeof v === 'string' && v) return v;
  return undefined;
}
function pickBool(...vals: unknown[]): boolean | undefined {
  for (const v of vals) if (typeof v === 'boolean') return v;
  return undefined;
}
function eventArg(argv: string[]): string {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--event') return argv[i + 1] ?? '';
    if (argv[i]?.startsWith('--event=')) return argv[i]!.slice(8);
    if (argv[i] === 'SessionStart' || argv[i] === 'PreInvocation' || argv[i] === 'Stop') return argv[i]!;
  }
  return '';
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (argv[0] === 'init') {
    const { runInitCli } = await import('./init-scaffold.ts');
    process.exitCode = runInitCli(argv.slice(1));
    return;
  }
  if (argv[0] === 'watch') {
    try { await runWatch(argv.slice(1)); } catch { /* standby watcher stays exit 0 */ }
    process.exit(0);
  }
  if (argv[0] === 'autopilot') {
    const here = fileURLToPath(import.meta.url), ext = path.extname(here) || '.mjs';
    const entry = path.join(path.dirname(here), `mcp-server${ext}`);
    const r = spawnSync(process.execPath, [entry, 'autopilot', ...argv.slice(1)], { stdio: 'inherit', shell: false, windowsHide: true });
    process.exit(r.status ?? 1);
  }
  if (argv[0] === 'doctor') {
    // doctor.ts pulls in install-plugin.ts, whose direct-run guard compares argv[1] with import.meta.url.
    // Inside dist/hooks.mjs both name this bundle, so argv[1] is blanked for the lazy module init:
    // only runDoctorCli may start here. Hook events never load this module at all.
    const entry = process.argv[1];
    process.argv[1] = '';
    const mod = await import('../scripts/doctor.ts').finally(() => { if (entry !== undefined) process.argv[1] = entry; });
    process.exitCode = mod.runDoctorCli(argv.slice(1));
    return;
  }
  if (process.env.HUFU_DISABLE_HOOKS === '1' || process.env.HUFU_WORKER === '1') return;
  const chunks: Buffer[] = [];
  if (!process.stdin.isTTY) for await (const c of process.stdin) chunks.push(Buffer.from(c));
  let body: HookBody = {};
  try {
    const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8').trim() || '{}');
    if (parsed && typeof parsed === 'object') body = parsed as HookBody;
  } catch { /* 坏 JSON 按空载荷处理 */ }
  const ev = eventArg(process.argv.slice(2)) || pickStr(body.hookEventName, body.hook_event_name, body.event) || '';
  const isSub = pickBool(body.isSubagent, body.is_subagent, body.subagent) === true || Boolean(pickStr(body.parentConversationId, body.parent_conversation_id));
  const out = runHook(ev, pickStr(body.cwd) ?? process.cwd(), pickStr(body.transcriptPath, body.transcript_path), pickStr(body.conversationId, body.conversation_id), {
    lastUserInput: pickStr(body.lastUserInput, body.last_user_input),
    isSubagent: isSub,
  });
  if (out) process.stdout.write(out);
}

bindSessionHealthReader(readSessionHealth);

if (/(?:^|[\\/])hooks\.(?:ts|mjs|js)$/.test(process.argv[1] ?? '')) void main();
