import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** 唯一官方静态源：硬编码在源码里，绝不接受任何配置或环境变量覆盖（防 SSRF / 防劫持）。 */
export const UPDATE_CHECK_URL = 'https://raw.githubusercontent.com/Blicae/hufu-AGY/plugin-dist/latest.json';
/** 展示用 Release 链接：只由本地模板拼纯数字版本，绝不采信远端 JSON 里的 release_url。 */
export const RELEASE_TAG_BASE = 'https://github.com/Blicae/hufu-AGY/releases/tag/';
export const UPDATE_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
export const UPDATE_RETRY_BACKOFF_MS = 60 * 60 * 1000;
export const UPDATE_FETCH_TIMEOUT_MS = 2500;
export const UPDATE_MAX_BODY_BYTES = 4096;
const LOCK_STALE_MS = 15_000; // 持锁进程崩溃后的回收阈值；按真实时钟判定，与注入的 now 无关
const STRICT_SEMVER_RE = /^\d+\.\d+\.\d+$/;
const ISO_TIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

/** 落盘缓存只保留受信任白名单字段：远端任何额外内容（highlights / release_url 等）一律不入盘。 */
export type UpdateCache = { schema_version: 1; checked_at: number; latest_version: string | null; published_at: string | null; next_retry_at: number | null };
export type UpdateInfo = { current_version: string; latest_version: string | null; update_available: boolean; published_at: string | null; checked_at: number | null; release_url: string | null };
export type RefreshOptions = { enabled?: boolean; offline?: boolean; signal?: AbortSignal; cachePath?: string; env?: NodeJS.ProcessEnv; now?: number; timeoutMs?: number; mockFetch?: typeof fetch };
export type RefreshResult = { status: 'disabled' | 'aborted' | 'fresh' | 'fetched' | 'failed' | 'locked'; cache: UpdateCache | null; fetched: boolean };
type RemoteLatest = { version: string; published_at: string | null };

export function isStrictSemver(value: unknown): value is string {
  return typeof value === 'string' && STRICT_SEMVER_RE.test(value);
}

/** 严格三段纯数字比较；非法输入直接拒收（抛 TypeError），避免把垃圾版本当成"相等"。 */
export function compareSemver(a: string, b: string): number {
  if (!isStrictSemver(a) || !isStrictSemver(b)) throw new TypeError(`strict X.Y.Z required, got "${String(a)}" / "${String(b)}"`);
  const left = a.split('.');
  const right = b.split('.');
  for (let i = 0; i < 3; i += 1) {
    // BigInt 段比较：0.10.0 > 0.9.0，且超长数字段不会因浮点精度误判。
    const l = BigInt(left[i]!);
    const r = BigInt(right[i]!);
    if (l !== r) return l > r ? 1 : -1;
  }
  return 0;
}

/** 远端是否严格更新；任何非法输入都返回 false（fail-open，本地开发版高于远端时不误报）。 */
export function isRemoteNewer(remote: string, current: string): boolean {
  return isStrictSemver(remote) && isStrictSemver(current) && compareSemver(remote, current) > 0;
}

export function resolveUpdateCachePath(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.HUFU_UPDATE_CACHE_PATH?.trim();
  return override ? path.resolve(override) : path.join(os.homedir(), '.hufu', 'update-check.json');
}

function sanitizePublishedAt(value: unknown): string | null {
  return typeof value === 'string' && value.length <= 64 && ISO_TIME_RE.test(value) ? value : null;
}

const finiteOrNull = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) ? value : null);

/** 白名单重建：schema 不符 / 缺 checked_at 一律判为无缓存，绝不透传未知字段。 */
function sanitizeCache(raw: unknown): UpdateCache | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const doc = raw as Record<string, unknown>;
  const checkedAt = finiteOrNull(doc.checked_at);
  if (doc.schema_version !== 1 || checkedAt === null) return null;
  return {
    schema_version: 1,
    checked_at: checkedAt,
    latest_version: isStrictSemver(doc.latest_version) ? doc.latest_version : null,
    published_at: sanitizePublishedAt(doc.published_at),
    next_retry_at: finiteOrNull(doc.next_retry_at),
  };
}

/** 纯只读：只读盘、绝不发网络、绝不写盘，供 hooks / doctor / snapshot 0ms 消费。 */
export function readUpdateCache(cachePath: string): UpdateCache | null {
  try {
    return sanitizeCache(JSON.parse(fs.readFileSync(cachePath, 'utf8')));
  } catch {
    return null;
  }
}

/** 纯计算：Release 链接只由本地模板拼接，update_available 只认严格数值比较。 */
export function buildUpdateInfo(currentVersion: string, cache: UpdateCache | null): UpdateInfo {
  const latest = cache?.latest_version ?? null;
  return {
    current_version: currentVersion,
    latest_version: latest,
    update_available: latest !== null && isRemoteNewer(latest, currentVersion),
    published_at: cache?.published_at ?? null,
    checked_at: cache?.checked_at ?? null,
    release_url: latest === null ? null : `${RELEASE_TAG_BASE}${latest}`,
  };
}

/** 到期判定：失败后的 next_retry_at 优先于 24h TTL，绝不静默一整天。 */
function isDue(cache: UpdateCache | null, now: number): boolean {
  if (!cache) return true;
  if (cache.next_retry_at !== null) return now >= cache.next_retry_at;
  return now - cache.checked_at >= UPDATE_CACHE_TTL_MS;
}

function createLockFile(file: string, token: string): boolean {
  try {
    const fd = fs.openSync(file, 'wx');
    try { fs.writeSync(fd, token); } finally { fs.closeSync(fd); }
    return true;
  } catch { return false; }
}

function releaseLock(lockPath: string, token: string): void {
  try { if (fs.readFileSync(lockPath, 'utf8') === token) fs.rmSync(lockPath, { force: true }); } catch { /* 已释放或被回收 */ }
}

/** 跨进程单写者：O_CREAT|O_EXCL 写唯一令牌；过期锁在独立 reclaim 临界区内复查并原子接管，防并发误删新锁。 */
function acquireLock(lockPath: string): string | null {
  const token = `${process.pid}-${crypto.randomUUID()}`;
  if (createLockFile(lockPath, token)) return token;
  const stat = fs.statSync(lockPath, { throwIfNoEntry: false });
  if (!stat) return createLockFile(lockPath, token) ? token : null;
  if (Date.now() - stat.mtimeMs <= LOCK_STALE_MS) return null;
  const reclaimPath = `${lockPath}.reclaim`;
  if (!createLockFile(reclaimPath, token)) {
    const rstat = fs.statSync(reclaimPath, { throwIfNoEntry: false });
    if (rstat && Date.now() - rstat.mtimeMs > LOCK_STALE_MS) fs.rmSync(reclaimPath, { force: true });
    return null;
  }
  try {
    // 临界区内复查过期状态：若锁已消失则直接新建而不 rmSync，防删掉并发快速路径的新锁。
    const fresh = fs.statSync(lockPath, { throwIfNoEntry: false });
    if (!fresh) return createLockFile(lockPath, token) ? token : null;
    if (Date.now() - fresh.mtimeMs <= LOCK_STALE_MS) return null;
    fs.rmSync(lockPath, { force: true });
    return createLockFile(lockPath, token) ? token : null;
  } finally { releaseLock(reclaimPath, token); }
}

/** 临时文件 + 原子 rename；Windows 目标瞬时占用仅重试 rename，持续占用则保留旧缓存不删不撕裂。 */
function writeCacheAtomic(cachePath: string, cache: UpdateCache): boolean {
  fs.mkdirSync(path.dirname(cachePath), { recursive: true });
  const payload = `${JSON.stringify(cache, null, 2)}\n`;
  const tmp = `${cachePath}.tmp.${process.pid}.${crypto.randomUUID()}`;
  fs.writeFileSync(tmp, payload, 'utf8');
  try {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try { fs.renameSync(tmp, cachePath); return true; } catch (err) {
        if (!['EPERM', 'EACCES', 'EBUSY'].includes((err as NodeJS.ErrnoException).code ?? '')) throw err;
      }
    }
    return false;
  } finally { if (fs.existsSync(tmp)) fs.rmSync(tmp, { force: true }); }
}

/** 只解析受信任白名单：schema_version 必须为 1，version 必须严格三段纯数字，其余字段一律丢弃。 */
function parseRemote(text: string): RemoteLatest | null {
  let doc: unknown;
  try { doc = JSON.parse(text); } catch { return null; }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return null;
  const raw = doc as Record<string, unknown>;
  if (raw.schema_version !== 1 || !isStrictSemver(raw.version)) return null;
  return { version: raw.version, published_at: sanitizePublishedAt(raw.published_at) };
}

/** 响应体按字节封顶：声明长度超限直接拒收，流式读取累计超限立刻 cancel。 */
async function readCapped(res: Response, limit: number): Promise<string | null> {
  const declared = Number(res.headers.get('content-length') ?? '');
  if (Number.isFinite(declared) && declared > limit) return null;
  const body = res.body;
  if (!body) return null;
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limit) { await reader.cancel().catch(() => undefined); return null; }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { merged.set(chunk, offset); offset += chunk.byteLength; }
  return new TextDecoder('utf-8').decode(merged);
}

/** 安全网络护栏：硬编码 URL、拒绝重定向、组合超时与外部 signal、零标识性请求头。 */
async function fetchLatest(opts: RefreshOptions): Promise<RemoteLatest | null> {
  const impl = opts.mockFetch ?? globalThis.fetch;
  if (typeof impl !== 'function') return null;
  const timeout = AbortSignal.timeout(opts.timeoutMs ?? UPDATE_FETCH_TIMEOUT_MS);
  const signal = opts.signal ? AbortSignal.any([timeout, opts.signal]) : timeout;
  try {
    const res = await impl.call(globalThis, UPDATE_CHECK_URL, {
      method: 'GET',
      redirect: 'error',
      signal,
      headers: { accept: 'application/json' },
    });
    const text = res.ok && res.status === 200 ? await readCapped(res, UPDATE_MAX_BODY_BYTES) : null;
    return text === null ? null : parseRemote(text);
  } catch {
    return null;
  }
}

/** 单写者异步刷新：先做零外联短路，再抢锁、锁内复查 TTL，最后原子写盘。
 *  100% fail-open：任何异常都降级为 status='failed'，绝不抛给调用方。 */
export async function refreshUpdateCache(opts: RefreshOptions = {}): Promise<RefreshResult> {
  const env = opts.env ?? process.env;
  const cachePath = opts.cachePath ?? resolveUpdateCachePath(env);
  const now = opts.now ?? Date.now();
  try {
    if (opts.signal?.aborted === true) return { status: 'aborted', cache: readUpdateCache(cachePath), fetched: false };
    // 测试隔离环境（HUFU_USER_CONFIG 已设）默认严格零外联，仅允许显式 mockFetch。
    const isolated = Boolean(env.HUFU_USER_CONFIG?.trim()) && !opts.mockFetch;
    if (env.HUFU_NO_UPDATE_CHECK === '1' || opts.enabled === false || opts.offline === true || isolated) return { status: 'disabled', cache: readUpdateCache(cachePath), fetched: false };
    const previous = readUpdateCache(cachePath);
    if (!isDue(previous, now)) return { status: 'fresh', cache: previous, fetched: false };

    fs.mkdirSync(path.dirname(cachePath), { recursive: true });
    const lockPath = `${cachePath}.lock`;
    const lockToken = acquireLock(lockPath);
    if (!lockToken) return { status: 'locked', cache: previous, fetched: false };
    try {
      // 锁内复查：另一个进程可能刚刷新过，避免重复外联。
      const latest = readUpdateCache(cachePath);
      if (!isDue(latest, now)) return { status: 'fresh', cache: latest, fetched: false };
      const remote = await fetchLatest(opts);
      const base = latest ?? previous;
      const cache: UpdateCache = remote
        ? { schema_version: 1, checked_at: now, latest_version: remote.version, published_at: remote.published_at, next_retry_at: null }
        : { schema_version: 1, checked_at: now, latest_version: base?.latest_version ?? null, published_at: base?.published_at ?? null, next_retry_at: now + UPDATE_RETRY_BACKOFF_MS };
      const written = writeCacheAtomic(cachePath, cache);
      return written
        ? { status: remote ? 'fetched' : 'failed', cache, fetched: remote !== null }
        : { status: 'failed', cache: readUpdateCache(cachePath), fetched: false };
    } finally {
      releaseLock(lockPath, lockToken);
    }
  } catch {
    return { status: 'failed', cache: readUpdateCache(cachePath), fetched: false };
  }
}
