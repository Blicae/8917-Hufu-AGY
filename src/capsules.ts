import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { attestCapsuleFitness, attestationMatches, capsulesRoot, ensureCapsuleKeyPair, readCapsulePublicKey, recomputeEpochScore, redactText, scanAndRedactCapsule, type DsseEnvelope } from './capsules-crypto.ts';
import type { GuardrailRule } from './guardrails.ts';

/** 兵书残页：跨项目沉淀的「失败 → 修复」经验页。派单前纯代码确定性匹配注入，未命中零 Token 负担。 */
export type CapsuleScope = 'worker' | 'orchestrator';
export interface CapsuleMatch { engines: string[]; platforms: string[]; file_globs: string[]; error_regex: string; excludes: string[] }
export interface CapsulePatch { coder_hint: string; reviewer_rule: string; verify_guard_regex: string }
export interface CapsuleFitness { confidence: number; verified_saves: number; false_alarms: number; last_verified_at: string; dep_major: string | null; local_saves?: number; local_alarms?: number }
export interface Capsule {
  capsule_id: string; schema_version: 1; scope: CapsuleScope; stack_bucket: string; status: 'active' | 'draft';
  title?: string; guardrail?: GuardrailRule;
  match: CapsuleMatch; patch: CapsulePatch; fitness: CapsuleFitness;
  provenance_chain: Array<{ ticket_id: string; revision: number; trigger: string; at: string }>;
  attestation?: DsseEnvelope;
}

export const MAX_CAPSULES = 3, CAPSULE_BUDGET_BYTES = 600, STALE_AFTER_DAYS = 180, AFFINITY_FLOOR = 0.35;
export const capsuleLibraryDir = (root = capsulesRoot()): string => root;
export const capsuleDraftsDir = (root = capsulesRoot()): string => path.join(root, DRAFTS_DIR);
const DRAFTS_DIR = 'drafts', ARCHIVE_DIR = 'archive';
const clip = (s: string | undefined, n: number): string => [...(s ?? '').replace(/\s+/g, ' ').trim()].slice(0, n).join('');
const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
export const capsuleTitle = (c: Pick<Capsule, 'stack_bucket' | 'patch'>): string => {
  const hint = c.patch.coder_hint.trim();
  const sentence = hint.match(/^.*?[。！？.!?]/u)?.[0] ?? hint.split(/\r?\n/, 1)[0] ?? '';
  return clip(`${c.stack_bucket}: ${sentence}`, 80);
};

const globRe = (glob: string): RegExp => new RegExp(`${escapeRe(glob).replace(/\\\*\\\*\//g, "(?:.*/)?").replace(/\\\*\\\*/g, ".*").replace(/\\\*/g, "[^/]*")}$`);
const globHit = (globs: readonly string[], files: readonly string[]): boolean => globs.some((g) => files.some((f) => {
  try { return globRe(g).test(f.replace(/\\/g, '/')); } catch { return false; }
}));

export interface CapsuleQuery { text: string; scope?: CapsuleScope; engines?: readonly string[]; platforms?: readonly string[]; files?: readonly string[]; stack_bucket?: string; dep_major?: string | null; dir?: string; root?: string; now?: Date }
export interface CapsuleSummary extends Record<string, unknown> { capsule_id: string; scope: CapsuleScope; stack_bucket: string; status: 'active' | 'draft' | 'stale' | 'tripped'; confidence: number; verified_saves: number; false_alarms: number; last_verified_at: string; stale: boolean; tripped: boolean; file: string }

/** 核心依赖主版本漂移，或距 `last_verified_at` 超过 180 天（缺失亦然）即 `Stale`：归档且不再参与注入。 */
export function isCapsuleStale(c: Pick<Capsule, 'fitness'>, now = new Date(), depMajor?: string | null): boolean {
  const own = c.fitness?.dep_major;
  if (own && depMajor && own !== depMajor) return true;
  const at = Date.parse(c.fitness?.last_verified_at ?? '');
  return !Number.isFinite(at) || now.getTime() - at > STALE_AFTER_DAYS * 86_400_000;
}
/** 亲和度 0 秒止损：`Global × Local` 乘积（拉普拉斯平滑的净命中率）跌破阈值立即熔断停用；无本地证据时 Local 取中性值 1。 */
export function evaluateCapsuleAffinity(c: Pick<Capsule, 'fitness'>, opts: { threshold?: number; local?: { saves: number; alarms: number } } = {}): { score: number; tripped: boolean } {
  const f = c.fitness, saves = Math.max(0, f?.verified_saves ?? 0), alarms = Math.max(0, f?.false_alarms ?? 0);
  const global = (saves + 1) / (saves + alarms + 2);
  const ls = Math.max(0, opts.local?.saves ?? f?.local_saves ?? 0), la = Math.max(0, opts.local?.alarms ?? f?.local_alarms ?? 0);
  const local = ls + la > 0 ? (ls + 1) / (ls + la + 2) : 1;
  const score = Math.round(global * local * 1000) / 1000;
  return { score, tripped: score < (opts.threshold ?? AFFINITY_FLOOR) };
}

const readJson = (file: string): unknown => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } };
const jsonFiles = (dir: string): string[] => { try { return fs.readdirSync(dir).filter((f) => f.endsWith('.json')).sort().map((f) => path.join(dir, f)); } catch { return []; } };
const strList = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === 'string');
/** 逐字段严格校验：共享目录里一份缺字段/类型损坏的残页在入口即判无效，绝不让它带着非数组字段进到匹配循环。 */
const asCapsule = (v: unknown): Capsule | null => {
  if (!v || typeof v !== 'object') return null;
  const c = v as Partial<Capsule>, m = c.match, p = c.patch, f = c.fitness;
  return c.schema_version === 1 && typeof c.capsule_id === 'string' && typeof c.stack_bucket === 'string' && (c.scope === 'worker' || c.scope === 'orchestrator') && (c.status === 'active' || c.status === 'draft')
    && !!m && strList(m.engines) && strList(m.platforms) && strList(m.file_globs) && strList(m.excludes) && typeof m.error_regex === 'string'
    && !!p && typeof p.coder_hint === 'string' && typeof p.reviewer_rule === 'string' && typeof p.verify_guard_regex === 'string'
    && !!f && typeof f.confidence === 'number' && Number.isFinite(f.confidence) && Number.isFinite(f.verified_saves) && Number.isFinite(f.false_alarms) && typeof f.last_verified_at === 'string'
    && (c.title === undefined || typeof c.title === 'string') && (c.guardrail === undefined || (!!c.guardrail && typeof c.guardrail === 'object'))
    && Array.isArray(c.provenance_chain) ? { ...c, title: c.title || capsuleTitle(c as Capsule) } as Capsule : null;
};
export function readCapsule(file: string): Capsule | null { return asCapsule(readJson(file)); }

const safeRegex = (re: string): RegExp | null => { if (!re) return null; try { return new RegExp(re, 'i'); } catch { return null; } };
/** 核心依赖主版本：取票工作树 `package.json#engines.node` 的主版本；读不到（非 Node 仓 / 远端路径）返回 null，不参与漂移判定。 */
export function detectDepMajor(worktree: string): string | null {
  try {
    const node = (JSON.parse(fs.readFileSync(path.join(worktree, 'package.json'), 'utf8')) as { engines?: { node?: unknown } }).engines?.node;
    const m = /^\s*(?:>=|>|=|\^|~)?\s*v?(\d+)/.exec(typeof node === 'string' ? node : '');
    return m ? m[1]! : null;
  } catch { return null; }
}

/** 派单前确定性极速匹配：返回实际装填进 Markdown 的残页，供提示注入与结局归因共用同一份清单。 */
export function selectCapsules(q: CapsuleQuery): { capsules: Capsule[]; markdown: string } {
  const dir = q.dir ?? q.root ?? capsuleLibraryDir(), text = q.text ?? '', scope = q.scope ?? 'worker';
  const keyRoot = q.root ?? (q.dir ? null : capsulesRoot());
  const scored: Array<{ c: Capsule; score: number; rank: number }> = [];
  const seen = new Set<string>();
  let key: string | null = null;
  for (const [from, status] of [[dir, 'active'], [path.join(dir, DRAFTS_DIR), 'draft']] as const) {
    for (const file of jsonFiles(from)) {
      try {
        const c = asCapsule(readJson(file));
        if (!c || c.scope !== scope || c.status !== status || seen.has(c.capsule_id)) continue;
        if (isCapsuleStale(c, q.now, q.dep_major) || evaluateCapsuleAffinity(c).tripped || c.match.excludes.map(safeRegex).some((re) => re?.test(text))) continue;
        if (c.attestation) {
          if (!keyRoot) continue;
          key ??= readCapsulePublicKey(keyRoot);
          if (!key || !attestationMatches(c.attestation, key, c).ok) continue;
        }
        seen.add(c.capsule_id);
        const err = safeRegex(c.match.error_regex);
        let score = 0;
        if (err?.test(text) || err?.test(normalizeErrorText(text))) score += 3;
        if (c.match.engines.some((e) => q.engines?.includes(e))) score += 1;
        if (c.match.platforms.includes(process.platform) && c.match.platforms.length) score += 1;
        if (globHit(c.match.file_globs, q.files ?? [])) score += 2;
        if (q.stack_bucket && c.stack_bucket === q.stack_bucket) score += 1;
        if (score > 0) scored.push({ c, score, rank: status === 'draft' ? 1 : 0 });
      } catch { /* 单页损坏隔离：跳过该页，不影响其余残页与派单 */ }
    }
  }
  scored.sort((a, b) => b.score - a.score || a.rank - b.rank || a.c.capsule_id.localeCompare(b.c.capsule_id));
  return fitCapsules(scored.slice(0, MAX_CAPSULES).map((x) => x.c));
}
/** 保留旧字符串签名；调用方无需迁移即可继续只取注入正文。 */
export const matchCapsules = (q: CapsuleQuery): string => selectCapsules(q).markdown;

/** 按字节硬截断且不切碎多字节字符：截点落在续字节上时回退到该字符起点。 */
const clipBytes = (s: string, max: number): string => { const b = Buffer.from(s, 'utf8'); if (b.length <= max) return s; let end = max; while (end > 0 && (b[end]! & 0xc0) === 0x80) end--; return b.subarray(0, end).toString('utf8'); };
/** 合并正文按残页边界装填；返回值只含真正进入正文的残页，避免未注入内容被记成已使用。 */
const fitCapsules = (list: readonly Capsule[], budget = CAPSULE_BUDGET_BYTES): { capsules: Capsule[]; markdown: string } => {
  const head = '## 兵书残页（历史同类失败经验，仅供参考）';
  const lines: string[] = [head], capsules: Capsule[] = [];
  let used = Buffer.byteLength(head, 'utf8');
  for (const c of list) {
    const item = [`- ${c.capsule_id}${c.status === 'draft' ? ' [draft]' : ''} [conf ${c.fitness.confidence}] ${c.title ?? capsuleTitle(c)}`, c.patch.coder_hint && `  编码: ${clip(c.patch.coder_hint, 160)}`, c.patch.reviewer_rule && `  审查: ${clip(c.patch.reviewer_rule, 120)}`, c.patch.verify_guard_regex && `  守卫: ${clip(c.patch.verify_guard_regex, 80)}`].filter(Boolean).join('\n');
    const need = Buffer.byteLength(item, 'utf8') + 1;
    if (used + need > budget) {
      if (lines.length === 1) { lines.push(clipBytes(item, Math.max(0, budget - used - 2))); capsules.push(c); }
      break;
    }
    lines.push(item); capsules.push(c); used += need;
  }
  return { capsules, markdown: lines.length === 1 ? '' : lines.join('\n') + '\n' };
};
export const renderCapsules = (list: readonly Capsule[], budget = CAPSULE_BUDGET_BYTES): string => fitCapsules(list, budget).markdown;

export interface DistillInput {
  ticket_id: string; revision: number; trigger: 'fix_pass' | 'gate_cap' | 'verify_infra';
  title?: string; failure_text?: string; fix_text?: string; stack_bucket?: string; file_globs?: string[]; dep_major?: string | null;
  scope?: CapsuleScope; infra_failure?: boolean; override?: boolean; now?: Date; dir?: string; root?: string;
  /** 仓库身份（项目/仓库名）：共享草稿目录按 `repo_id + ticket_id + revision + trigger` 幂等，不同仓库复用同一票号互不吞并。 */
  repo_id?: string; worktree?: string;
}
export type DistillResult = { written: boolean; path: string; capsule_id: string; skipped?: 'infra' | 'override' | 'exists' | 'empty' };
/** 纯基建失败（额度/超时/沙箱/派发）没有可迁移的工程经验，不蒸馏。 */
const INFRA_RE = /\b(?:INFRA_TIMEOUT|QUOTA_FREEZE|SPAWN_FAIL|SANDBOX_INIT|rate limit|429)\b/i;
const ERR_TOKEN_RE = /(error TS\d+|\bE[A-Z]{3,}\b|AssertionError|TypeError|ReferenceError|SyntaxError|ModuleNotFoundError|Cannot find module|Module not found|ImportError|\w+Exception)/;

/** 派单查询与蒸馏共用同一套归一：路径、行号与哈希换成占位，敏感项先脱敏。草稿签名里的 `<path>` 才能命中带原始路径（`src/a.ts:3:1`）的真实审查反馈。 */
export const normalizeErrorText = (text: string): string => redactText(text.replace(/\b[0-9a-f]{7,40}\b/g, '#').replace(/:\d+(?::\d+)?\b/g, '').replace(/[A-Za-z]:[\\/][^\s]*|\S*\/[^\s:]+/g, '<path>'));

/** 从失败文本提炼可复用的错误签名（取首个含错误码的行，归一后按字面量转义；脱敏占位符转成 `\S+` 通配，使签名仍能命中含真实 IP / 内网域名的原文），用于 `error_regex` 与 `verify_guard_regex`。 */
export const errorSignature = (text: string | undefined): string => {
  const line = (text ?? '').split(/\r?\n/).map((l) => l.trim()).find((l) => ERR_TOKEN_RE.test(l)) ?? '';
  return escapeRe(clip(normalizeErrorText(line).replace(/\[REDACTED[^\]]*\]/g, '\u0000'), 80)).replace(/\u0000/g, '\\S+');
};

/** 自动蒸馏：`fail -> fix -> pass` 通关或门禁 `gate_cap` 熔断时幂等落盘脱敏候选草稿到 `drafts/`；同一 `repo_id + ticket_id + revision + trigger` 只生成一次。 */
export function distillCapsuleDraft(input: DistillInput): DistillResult {
  const scope = input.scope ?? 'worker', keyRoot = input.root ?? capsulesRoot(), dir = input.dir ?? capsuleDraftsDir(keyRoot);
  const capsule_id = `cap_${crypto.createHash('sha256').update(`${scope}|${input.repo_id ?? ''}|${input.ticket_id}|${input.revision}|${input.trigger}`).digest('hex').slice(0, 12)}`;
  const file = path.join(dir, `${capsule_id}.json`);
  const skip = (reason: DistillResult['skipped']): DistillResult => ({ written: false, path: file, capsule_id, skipped: reason });
  if (input.override) return skip('override');
  if (input.infra_failure || (input.trigger !== 'verify_infra' && INFRA_RE.test(input.failure_text ?? ''))) return skip('infra');
  if (fs.existsSync(file)) return skip('exists');
  const signature = errorSignature(input.failure_text) || (input.trigger === 'fix_pass' ? '' : escapeRe(input.trigger));
  if (!signature && !input.fix_text) return skip('empty');
  const now = (input.now ?? new Date()).toISOString();
  const draft: Capsule = {
    capsule_id, schema_version: 1, scope, stack_bucket: input.stack_bucket || 'general', status: 'draft',
    match: { engines: [], platforms: [], file_globs: input.file_globs ?? [], error_regex: signature, excludes: [] },
    patch: {
      coder_hint: input.trigger === 'verify_infra' ? `编排守则: ${clip(input.failure_text, 160)}` : `修复要点: ${clip(input.fix_text, 160) || '参照历史返修记录处理同类失败后复验'}`,
      reviewer_rule: `复核确认 ${signature || '该门禁失败'} 不再出现`,
      verify_guard_regex: signature,
    },
    fitness: { confidence: 0.5, verified_saves: 0, false_alarms: 0, last_verified_at: now, dep_major: input.dep_major ?? (input.worktree ? detectDepMajor(input.worktree) : null) },
    provenance_chain: [{ ticket_id: input.ticket_id, revision: input.revision, trigger: input.trigger, at: now }],
  };
  let { capsule } = scanAndRedactCapsule(draft);
  // 封签在脱敏之后计算并绑定落盘正文的内容指纹：入库/导出若再改动 match 或 patch，验签即判 content_mismatch。
  if (scope === 'orchestrator') capsule = { ...capsule, attestation: attestCapsuleFitness(capsule, { verified_saves: 0, false_alarms: 0, injections: 0 }, ensureCapsuleKeyPair(keyRoot).private_key, input.now) };
  fs.mkdirSync(dir, { recursive: true });
  try { fs.writeFileSync(file, JSON.stringify(capsule, null, 2) + '\n', { flag: 'wx' }); }
  catch (e) { if ((e as NodeJS.ErrnoException).code === 'EEXIST') return skip('exists'); throw e; }
  return { written: true, path: file, capsule_id };
}

/** 派单侧的安全匹配：残页库整体不可读时按无残页继续，绝不在启动执行器前把异常记成启动失败。 */
export const safeMatchCapsules = (q: CapsuleQuery): string => { try { return matchCapsules(q); } catch { return ''; } };

/** 门禁熔断 / 校验基建事故的批量蒸馏：worker 残页沉淀修法，orchestrator 残页沉淀编排经验（带 DSSE 封签）；单层失败不影响其余。 */
export function distillGateIncident(input: DistillInput, scopes: readonly CapsuleScope[] = ['worker', 'orchestrator']): DistillResult[] {
  return scopes.map((scope) => { try { return distillCapsuleDraft({ ...input, scope }); } catch { return { written: false, path: '', capsule_id: '', skipped: 'empty' as const }; } });
}

type AuditDb = { prepare(sql: string): { get(...args: unknown[]): unknown } };
/** 引擎返修后首次过审时取料：最近一次 FAIL 的审查摘要 + 最近一次实现自测摘要（均在事务外查询）。 */
export function collectFixPass(db: AuditDb, t: { id: string; revision: number; title: string; tags?: string[]; repo_id?: string; worktree?: string }): DistillInput {
  const fail = db.prepare(`SELECT payload_json FROM audit_log WHERE ticket_id=? AND event_type='review_verdict' AND summary LIKE '%:fail' ORDER BY seq DESC LIMIT 1`).get(t.id) as { payload_json: string } | undefined;
  const done = db.prepare(`SELECT payload_json FROM audit_log WHERE ticket_id=? AND event_type='impl_done' ORDER BY seq DESC LIMIT 1`).get(t.id) as { payload_json: string } | undefined;
  const pick = (row: typeof fail, k1: string, k2: string): string => { try { const p = JSON.parse(row?.payload_json ?? '{}') as Record<string, unknown>; return String(p[k1] ?? p[k2] ?? ''); } catch { return ''; } };
  return { ticket_id: t.id, revision: t.revision, trigger: 'fix_pass', title: t.title, failure_text: pick(fail, 'full_summary', 'summary'), fix_text: pick(done, 'full_summary', 'summary'), stack_bucket: t.tags?.[0], repo_id: t.repo_id, dep_major: t.worktree ? detectDepMajor(t.worktree) : null };
}

/** 把草稿/外部残页转正入库（落 `<root>/<capsule_id>.json`），入库前全量脱敏。 */
export function saveCapsule(capsule: Capsule, root = capsulesRoot()): string {
  const { capsule: clean } = scanAndRedactCapsule({ ...capsule, status: 'active' });
  // 带封签的残页必须先以原件正文通过本机验签，否则拒收入库：转正不能让被改过正文或他机密钥的残页重新获得注入资格，更不能覆盖同 id 的有效版本。
  // 原件验签通过、仅因入库脱敏改动正文时，降级为无封签残页（不带失效封签入库）。
  if (capsule.attestation) {
    const key = ensureCapsuleKeyPair(root).public_key;
    const verdict = attestationMatches(capsule.attestation, key, capsule);
    if (!verdict.ok) throw new Error(`capsule attestation rejected: ${verdict.reason}`);
    if (!attestationMatches(clean.attestation!, key, clean).ok) delete clean.attestation;
  }
  fs.mkdirSync(root, { recursive: true });
  const file = path.join(root, `${clean.capsule_id}.json`);
  fs.writeFileSync(file, JSON.stringify(clean, null, 2) + '\n');
  return file;
}

/** 只读面板用：活跃库 + 草稿箱的逐页摘要，`status` 为实时推导（stale / tripped 不参与注入）。 */
export function listCapsuleSummaries(root = capsulesRoot(), now = new Date()): CapsuleSummary[] {
  const out: CapsuleSummary[] = [];
  for (const [dir, base] of [[capsuleLibraryDir(root), 'active'], [capsuleDraftsDir(root), 'draft']] as const) {
    for (const file of jsonFiles(dir)) {
      const c = asCapsule(readJson(file));
      if (!c) continue;
      const stale = isCapsuleStale(c, now), tripped = !stale && evaluateCapsuleAffinity(c).tripped;
      const { confidence, verified_saves, false_alarms, last_verified_at } = c.fitness;
      out.push({ capsule_id: c.capsule_id, scope: c.scope, stack_bucket: c.stack_bucket, status: stale ? 'stale' : tripped ? 'tripped' : base, confidence, verified_saves, false_alarms, last_verified_at, stale, tripped, file });
    }
  }
  return out.sort((a, b) => a.capsule_id.localeCompare(b.capsule_id));
}

/** 180 天归档：把活跃库中已 Stale 的残页移入 `archive/` 并标记 `status`，返回归档 id。 */
export function archiveStaleCapsules(root = capsulesRoot(), now = new Date()): string[] {
  const archived: string[] = [];
  for (const file of jsonFiles(capsuleLibraryDir(root))) {
    const c = readCapsule(file);
    if (!c || !isCapsuleStale(c, now)) continue;
    fs.mkdirSync(path.join(root, ARCHIVE_DIR), { recursive: true });
    fs.writeFileSync(path.join(root, ARCHIVE_DIR, path.basename(file)), JSON.stringify(c, null, 2) + '\n');
    fs.unlinkSync(file);
    archived.push(c.capsule_id);
  }
  return archived;
}

/** Agent Skills 单向导出：始终导出脱敏副本，正文只含可迁移的提示与守卫，不带 provenance。 */
export function exportCapsuleAsSkillMd(capsule: Capsule): string {
  const { capsule: c, findings } = scanAndRedactCapsule(capsule);
  const lines = ['---', `name: hufu-capsule-${c.capsule_id}`, `scope: ${c.scope}`, `stack_bucket: ${c.stack_bucket}`, `confidence: ${c.fitness.confidence}`, '---', '', `# ${c.stack_bucket}`, '', '## 编码提示', c.patch.coder_hint, '', '## 审查规则', c.patch.reviewer_rule, '', '## 校验守卫', c.patch.verify_guard_regex];
  if (findings.length) lines.push('', `> 导出时已脱敏 ${findings.length} 处敏感项。`);
  return lines.join('\n') + '\n';
}

