import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export interface WorkspaceInfo {
  normCwd: string;
  worktreeRoot: string;
  gitMainRoot: string | null;
  gitCommonDir: string | null;
  isLinkedWorktree: boolean;
  worktreeKey: string;
  isGit: boolean;
}

/** 向上找到最近已存在的真实路径，再拼回尚未创建的尾部相对段。 */
export function nearestReal(p: string): string {
  const parts: string[] = [];
  for (let cur = path.resolve(p), prev = ''; cur !== prev; prev = cur, cur = path.dirname(cur)) {
    try { return path.join(fs.realpathSync(cur), ...parts); } catch { parts.unshift(path.basename(cur)); }
  }
  return path.resolve(p);
}

export function normFsPath(p: string): string {
  const real = nearestReal(p);
  const trimmed = real.length > 3 ? real.replace(/[\\/]+$/, '') : real;
  return process.platform === 'win32' ? trimmed.replace(/^[a-z]:/, (m) => m.toUpperCase()) : trimmed;
}

/** 比较键：只统一斜杠、去尾分隔符并小写，不 realpath，以便和库里记下的路径对齐。 */
export function normWtKey(p: string): string {
  return p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

export function isInsideReal(parent: string, child: string): boolean {
  const rel = path.relative(normFsPath(parent), normFsPath(child));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/** 解析 git origin，返回小写 `host/repo/path`（去掉尾部 `.git`）。 */
export function remoteHost(url: string): string {
  const raw = url.trim();
  if (!raw) return '';
  let host = '';
  let rest = '';
  if (raw.includes('://')) {
    try {
      const u = new URL(raw);
      host = u.hostname.toLowerCase();
      rest = u.pathname.replace(/^\/+/, '').replace(/\/+$/, '');
    } catch { return ''; }
  } else {
    const m = raw.match(/^(?:[^@]+@)?([^:/]+)[:/](.+)$/);
    if (!m?.[1] || !m[2]) return '';
    host = m[1].toLowerCase();
    rest = m[2].replace(/^\/+/, '').replace(/\/+$/, '');
  }
  rest = rest.replace(/\.git$/i, '').replace(/\/+$/, '');
  return host ? (rest ? `${host}/${rest}` : host) : '';
}

export function pathHash(p: string): string {
  return crypto.createHash('sha256').update(normFsPath(p)).digest('hex').slice(0, 16);
}

const PLUGIN_SELF_ROOT = (() => {
  try {
    const here = path.dirname(fileURLToPath(import.meta.url));
    return normFsPath(path.basename(here) === 'dist' || path.basename(here) === 'src' ? path.dirname(here) : here);
  } catch { return ''; }
})();

export function isSelfPluginDir(dir: string): boolean {
  try {
    const norm = normFsPath(dir);
    if (fs.existsSync(path.join(norm, '.git'))) return false;
    if (PLUGIN_SELF_ROOT && norm === PLUGIN_SELF_ROOT) return true;
    const pj = path.join(norm, 'plugin.json');
    if (!fs.existsSync(pj)) return false;
    const parsed = JSON.parse(fs.readFileSync(pj, 'utf8')) as { name?: unknown };
    return parsed?.name === 'hufu-agy' || parsed?.name === '8917-hufu-agy';
  } catch { return false; }
}

const hasHufuAnchor = (d: string): boolean => {
  const h = path.join(d, '.hufu');
  return fs.existsSync(path.join(h, 'config.json')) || fs.existsSync(path.join(h, 'HANDOFF.md')) || fs.existsSync(path.join(h, 'STATE.md'));
};

/** 统一解析当前目录所在的工作树根、Git 公共目录与非 Git 锚点。 */
export function resolveWorkspace(cwd: string): WorkspaceInfo {
  const normCwd = normFsPath(cwd);
  for (let d = normCwd, prev = ''; d !== prev; prev = d, d = path.dirname(d)) {
    const git = path.join(d, '.git');
    if (!fs.existsSync(git)) continue;
    try {
      const st = fs.statSync(git);
      if (st.isDirectory()) {
        const common = normFsPath(git);
        return { normCwd, worktreeRoot: d, gitMainRoot: d, gitCommonDir: common, isLinkedWorktree: false, worktreeKey: pathHash(d), isGit: true };
      }
      if (st.isFile()) {
        const m = fs.readFileSync(git, 'utf8').match(/gitdir:\s*(.+)/);
        if (m?.[1]) {
          const gd = path.resolve(d, m[1].trim()), marker = path.join(gd, 'commondir');
          const common = normFsPath(fs.existsSync(marker) ? path.resolve(gd, fs.readFileSync(marker, 'utf8').trim()) : gd);
          const mainRoot = path.basename(common) === '.git' ? path.dirname(common) : d;
          return { normCwd, worktreeRoot: d, gitMainRoot: mainRoot, gitCommonDir: common, isLinkedWorktree: true, worktreeKey: pathHash(d), isGit: true };
        }
      }
    } catch {}
    break;
  }
  const homeNorm = normFsPath(os.homedir());
  let nonGitRoot = normCwd;
  for (let d = normCwd, depth = 0, prev = ''; d !== prev && depth <= 8; depth++, prev = d, d = path.dirname(d)) {
    if (d === homeNorm) break;
    if (hasHufuAnchor(d)) { nonGitRoot = d; break; }
  }
  return { normCwd, worktreeRoot: nonGitRoot, gitMainRoot: null, gitCommonDir: null, isLinkedWorktree: false, worktreeKey: pathHash(nonGitRoot), isGit: false };
}

export function clipUtf8(buf: Buffer, max = 2048, over = buf.length > max, note = '\n…[已截断：STATE.md 超过 2KB]'): string {
  if (!over) return buf.toString('utf8');
  const noteBytes = Buffer.byteLength(note, 'utf8'), limit = Math.max(0, max - noteBytes);
  let end = Math.min(buf.length, limit);
  while (end > 0 && end < buf.length && (buf[end]! & 0xc0) === 0x80) end--;
  return buf.subarray(0, end).toString('utf8') + note;
}

export type SafeFileResult = { kind: 'ok'; buf: Buffer; size: number; mtimeMs: number } | { kind: 'missing' } | { kind: 'unsafe' };
export function inspectSafeFile(cwd: string, file: string, maxRead: number): SafeFileResult {
  try {
    const dir = path.dirname(file);
    let dst: fs.Stats;
    try {
      dst = fs.lstatSync(dir);
      if (!dst.isDirectory() || !isInsideReal(cwd, dir)) return { kind: 'unsafe' };
    } catch (e: unknown) {
      return (e as NodeJS.ErrnoException)?.code === 'ENOENT' ? { kind: 'missing' } : { kind: 'unsafe' };
    }
    let st: fs.Stats;
    try { st = fs.lstatSync(file); } catch (e: unknown) {
      return (e as NodeJS.ErrnoException)?.code === 'ENOENT' ? { kind: 'missing' } : { kind: 'unsafe' };
    }
    if (!st.isFile() || !isInsideReal(cwd, file)) return { kind: 'unsafe' };
    const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    try {
      const dst2 = fs.lstatSync(dir);
      if (!dst2.isDirectory() || !isInsideReal(cwd, dir)) return { kind: 'unsafe' };
      if ((dst.ino !== 0 && dst2.ino !== dst.ino) || (dst.dev !== 0 && dst2.dev !== dst.dev)) return { kind: 'unsafe' };
      const fst = fs.fstatSync(fd);
      if (!fst.isFile() || !isInsideReal(cwd, file)) return { kind: 'unsafe' };
      if ((st.ino !== 0 && fst.ino !== st.ino) || (st.dev !== 0 && fst.dev !== st.dev)) return { kind: 'unsafe' };
      const buf = Buffer.allocUnsafe(Math.min(fst.size, maxRead));
      const n = fs.readSync(fd, buf, 0, buf.length, 0);
      return { kind: 'ok', buf: buf.subarray(0, n), size: fst.size, mtimeMs: fst.mtimeMs };
    } finally { fs.closeSync(fd); }
  } catch { return { kind: 'unsafe' }; }
}
