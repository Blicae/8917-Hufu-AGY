import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** 跨项目兵书残页存储根：与单仓 `.hufu/`、私有配置 `~/.hufu/config.json` 物理三分离；环境变量覆盖便于单测隔离。 */
export const capsulesRoot = (): string => process.env.HUFU_CAPSULES_DIR?.trim() || path.join(os.homedir(), '.hufu', 'capsules');

export const CAPSULE_PAYLOAD_TYPE = 'application/vnd.hufu.capsule-attestation+json';
export const CAPSULE_FORMULA_EPOCH = 'hufu-score/v1';

/** DSSE 预认证编码：`DSSEv1 SP len(type) SP type SP len(payload) SP payload`，长度一律按 UTF-8 字节计。 */
export const dssePae = (payloadType: string, payload: Buffer): Buffer => {
  const type = Buffer.from(payloadType, 'utf8');
  return Buffer.concat([Buffer.from('DSSEv1 '), Buffer.from(String(type.length)), Buffer.from(' '), type, Buffer.from(' '), Buffer.from(String(payload.length)), Buffer.from(' '), payload]);
};

export interface DsseEnvelope { payloadType: string; payload: string; signatures: Array<{ keyid: string; sig: string }> }
export type CapsuleKeyPair = { public_key: string; private_key: string; keyid?: string; created_at?: string };

export function generateCapsuleKeyPair(): CapsuleKeyPair {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const public_key = publicKey.export({ type: 'spki', format: 'pem' }).toString(), private_key = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  return { public_key, private_key, keyid: crypto.createHash('sha256').update(public_key).digest('hex').slice(0, 16), created_at: new Date().toISOString() };
}
/** 跨纪元封签密钥落在残页根目录内（用户目录，绝不进 worktree）；已存在则原样复用。 */
export function ensureCapsuleKeyPair(root = capsulesRoot()): CapsuleKeyPair {
  const file = path.join(root, 'attestation-key.json');
  try {
    const saved = JSON.parse(fs.readFileSync(file, 'utf8')) as CapsuleKeyPair;
    if (typeof saved.public_key === 'string' && typeof saved.private_key === 'string') return saved;
  } catch { /* 首次使用 */ }
  const pair = generateCapsuleKeyPair();
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(file, JSON.stringify(pair, null, 2) + '\n', { mode: 0o600 });
  return pair;
}
/** 只读既有公钥；验签路径绝不会因公钥缺失而生成新密钥。 */
export function readCapsulePublicKey(root = capsulesRoot()): string | null {
  try {
    const saved = JSON.parse(fs.readFileSync(path.join(root, 'attestation-key.json'), 'utf8')) as Partial<CapsuleKeyPair>;
    return typeof saved.public_key === 'string' && saved.public_key ? saved.public_key : null;
  } catch { return null; }
}
export const capsuleKeyId = (publicKeyPem: string): string => crypto.createHash('sha256').update(publicKeyPem).digest('hex').slice(0, 16);

/** 极简 DSSE 签名信封：先做 PAE 再以 Ed25519 对 PAE 签名，payload 为 base64(JSON)。 */
export function signCapsulePayload(payload: Record<string, unknown>, privateKeyPem: string, keyid = ''): DsseEnvelope {
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  return { payloadType: CAPSULE_PAYLOAD_TYPE, payload: body.toString('base64'), signatures: [{ keyid, sig: crypto.sign(null, dssePae(CAPSULE_PAYLOAD_TYPE, body), crypto.createPrivateKey(privateKeyPem)).toString('base64') }] };
}
/** 验签：信封结构损坏、payloadType 不符、签名被篡改或公钥不匹配一律 `ok: false`，绝不抛出。 */
export function verifyCapsulePayload(env: unknown, publicKeyPem: string): { ok: true; payload: Record<string, unknown> } | { ok: false; reason: string } {
  try {
    const e = env as Partial<DsseEnvelope>, sig = e.signatures?.[0]?.sig;
    if (!e || e.payloadType !== CAPSULE_PAYLOAD_TYPE || typeof e.payload !== 'string' || typeof sig !== 'string') return { ok: false, reason: 'malformed_envelope' };
    const body = Buffer.from(e.payload, 'base64');
    if (!crypto.verify(null, dssePae(CAPSULE_PAYLOAD_TYPE, body), crypto.createPublicKey(publicKeyPem), Buffer.from(sig, 'base64'))) return { ok: false, reason: 'bad_signature' };
    return { ok: true, payload: JSON.parse(body.toString('utf8')) as Record<string, unknown> };
  } catch (err) { return { ok: false, reason: `corrupt_envelope: ${(err as Error).message.slice(0, 80)}` }; }
}

export interface RawCounters { verified_saves: number; false_alarms: number; injections?: number; overrides?: number }
export interface ScoreSnapshot { formula_epoch: string; score: number; saves: number; false_alarms: number; injections: number }
/** 纯函数跨纪元重算（专利 P-03）：只认原始分子分母底账，`hufu-score/v1` = 净止损 ÷ (总样本 + 2 平滑)，值域 (-1, 1)。 */
export function recomputeEpochScore(raw: RawCounters): ScoreSnapshot {
  const saves = Math.max(0, Math.trunc(raw.verified_saves) || 0), alarms = Math.max(0, Math.trunc(raw.false_alarms) || 0), injections = Math.max(0, Math.trunc(raw.injections ?? saves + alarms) || 0);
  const score = Math.round(((saves - alarms) / (saves + alarms + 2)) * 1000) / 1000;
  return { formula_epoch: CAPSULE_FORMULA_EPOCH, score, saves, false_alarms: alarms, injections };
}
/** 封签绑定的残页内容指纹：仅在有护栏时追加 `guardrail`，无护栏的旧摘要逐字节兼容。 */
export const capsuleContentDigest = (capsule: { scope?: unknown; stack_bucket?: unknown; match?: unknown; patch?: unknown; guardrail?: unknown }): string => {
  const content = [capsule.scope, capsule.stack_bucket, capsule.match, capsule.patch];
  if (capsule.guardrail !== undefined) content.push(capsule.guardrail);
  return crypto.createHash('sha256').update(JSON.stringify(content)).digest('hex');
};
/** 信封必须与当前残页逐项对应：`capsule_id` 与 `content_sha256` 任一不符即视为「签的不是这一页」。 */
export function attestationMatches(env: DsseEnvelope, publicKeyPem: string, capsule: { capsule_id: string } & Parameters<typeof capsuleContentDigest>[0]): { ok: true; payload: Record<string, unknown> } | { ok: false; reason: string } {
  const verified = verifyCapsulePayload(env, publicKeyPem);
  if (!verified.ok) return verified;
  const { capsule_id, content_sha256 } = verified.payload;
  return capsule_id === capsule.capsule_id && content_sha256 === capsuleContentDigest(capsule) ? verified : { ok: false, reason: 'content_mismatch' };
}

export type AttestationSubjectKind = 'capsule' | 'executor_rollup';
/** 封签一份战功快照：冻结原始底账并绑定内容与主体类型；旧调用默认仍为 `capsule`。 */
export function attestCapsuleFitness(capsule: { capsule_id: string } & Parameters<typeof capsuleContentDigest>[0], raw: RawCounters, privateKeyPem: string, evaluatedAt = new Date(), subject_kind: AttestationSubjectKind = 'capsule'): DsseEnvelope {
  return signCapsulePayload({ capsule_id: capsule.capsule_id, content_sha256: capsuleContentDigest(capsule), subject_kind, evaluated_at: evaluatedAt.toISOString(), score_snapshot: recomputeEpochScore(raw), raw_counters: { ...raw } }, privateKeyPem, capsuleKeyId(crypto.createPublicKey(privateKeyPem).export({ type: 'spki', format: 'pem' }).toString()));
}

const REDACTIONS: Array<[string, RegExp, string]> = [
  ['pem', /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, '[REDACTED-PEM]'],
  ['token', /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,}|\bglpat-[A-Za-z0-9_-]{8,}|\bsk-[A-Za-z0-9_-]{16,}|\bAKIA[0-9A-Z]{16}\b|\bxox[baprs]-[A-Za-z0-9-]{10,}|\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}/g, '[REDACTED-TOKEN]'],
  // 必须排在 `secret` 之前：`Authorization: Bearer <无已知前缀的凭据>` 会被 `secret` 规则只吃掉 `Bearer` 一词而放过凭据本身。
  ['bearer', /\b(bearer|basic)\s+[A-Za-z0-9\-._~+/=]{8,}/gi, '$1 [REDACTED]'],
  ['secret', /\b(api[_-]?key|access[_-]?key|secret|password|passwd|authorization|private[_-]?key|token)\s*[:=]\s*["']?[^\s"',;}\]]{6,}/gi, '$1=[REDACTED]'],
  ['rfc1918_ip', /\b(?:10|127)\.\d{1,3}\.\d{1,3}\.\d{1,3}\b|\b172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}\b|\b192\.168\.\d{1,3}\.\d{1,3}\b/g, '[REDACTED-IP]'],
  ['private_host', /\b[a-z_][a-z0-9_-]*@(?:[a-z0-9-]+\.)+(?:local|internal|lan|home|corp|intranet)\b|\b(?:[a-z0-9-]+\.)+(?:local|internal|lan|home|corp|intranet)\b/gi, '[REDACTED-HOST]'],
  ['home_path', /\/(?:home|Users)\/[^\s/"'`]+|[A-Za-z]:\\Users\\[^\s\\"'`]+/g, '[REDACTED-PATH]'],
];
/** 单字符串脱敏：命中即替换并登记 `path:kind`。供蒸馏在「转义成正则」之前先行调用，避免转义后的 `10\.1\.2\.3` 逃过扫描。 */
export function redactText(text: string, findings: string[] = [], at = ''): string {
  for (const [kind, re, replacement] of REDACTIONS) { re.lastIndex = 0; if (re.test(text)) { findings.push(`${at}:${kind}`); text = text.replace(re, replacement); } }
  return text;
}
/** 分享前本地全量脱敏扫描：递归遍历全部字符串叶子，命中即替换并登记 `path:kind`；`ok=false` 表示原件含敏感项，只能分享 `capsule` 这份脱敏副本。 */
export function scanAndRedactCapsule<T>(capsule: T): { ok: boolean; capsule: T; findings: string[] } {
  const findings: string[] = [];
  const walk = (node: unknown, at: string): unknown => {
    if (typeof node === 'string') return redactText(node, findings, at);
    if (Array.isArray(node)) return node.map((v, i) => walk(v, `${at}[${i}]`));
    if (node && typeof node === 'object') return Object.fromEntries(Object.entries(node as Record<string, unknown>).map(([k, v]) => [k, walk(v, at ? `${at}.${k}` : k)]));
    return node;
  };
  const redacted = walk(capsule, '') as T;
  return { ok: findings.length === 0, capsule: redacted, findings };
}
