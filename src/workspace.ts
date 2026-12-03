import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export interface WorkspaceInfo {
  normCwd: string; worktreeRoot: string; gitMainRoot: string | null; gitCommonDir: string | null;
  isLinkedWorktree: boolean; worktreeKey: string; isGit: boolean;
}

export function nearestReal(p: string): string {
  const parts: string[] = [];
  for (let cur = path.resolve(p), prev = ''; cur !== prev; prev = cur, cur = path.dirname(cur)) {
    try { return path.join(fs.realpathSync.native(cur), ...parts); } catch { parts.unshift(path.basename(cur)); }
  }
  return path.resolve(p);
}

export function normFsPath(p: string): string {
  const real = nearestReal(p), trimmed = real.length > 3 ? real.replace(/[\\/]+$/, '') : real;
  return process.platform === 'win32' ? trimmed.replace(/^[a-z]:/, (m) => m.toUpperCase()) : trimmed;
}

export const normWtKey = (p: string): string => p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
export const isInsideReal = (parent: string, child: string): boolean => {
  const rel = path.relative(normFsPath(parent), normFsPath(child));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
};

export function remoteHost(url: string): string {
  const raw = url.trim();
  if (!raw) return '';
  let host = '', rest = '';
  if (raw.includes('://')) {
    try { const u = new URL(raw); host = u.hostname.toLowerCase(); rest = u.pathname.replace(/^\/+|\/+$/g, ''); } catch { return ''; }
  } else {
    const m = raw.match(/^(?:[^@]+@)?([^:/]+)[:/](.+)$/);
    if (!m?.[1] || !m[2]) return '';
    host = m[1].toLowerCase(); rest = m[2].replace(/^\/+|\/+$/g, '');
  }
  rest = rest.replace(/\.git$/i, '').replace(/\/+$/, '');
  return host ? (rest ? `${host}/${rest}` : host) : '';
}

export function parseOriginTracker(url: string): { kind: 'github' | 'gitlab' | 'local'; host: string; project: string } {
  const raw = url.trim();
  const scp = raw.includes('://') ? null : raw.match(/^([^@:/\\\s]+@)?([a-z0-9.-]+):(.+)$/i);
  let host = '', pathname = '';
  if (scp && (scp[1] || scp[2]!.includes('.'))) {
    host = scp[2]!.toLowerCase();
    pathname = scp[3]!;
  } else {
    try {
      const parsed = new URL(raw);
      host = parsed.hostname.toLowerCase();
      if (['https:', 'http:', 'ssh:'].includes(parsed.protocol)) pathname = parsed.pathname;
    } catch {}
  }
  const project = pathname.replace(/^\/+|\/+$/g, '').replace(/\.git$/i, '').replace(/\/+$/, '');
  if (project && /\bgithub\b/.test(host)) return { kind: 'github', host, project };
  if (project && /\bgitlab\b/.test(host)) return { kind: 'gitlab', host, project };
  return { kind: 'local', host, project: '' };
}

export const pathHash = (p: string): string => crypto.createHash('sha256').update(normFsPath(p)).digest('hex').slice(0, 16);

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

export function resolveWorkspace(cwd: string): WorkspaceInfo {
  const normCwd = normFsPath(cwd);
  for (let d = normCwd, prev = ''; d !== prev; prev = d, d = path.dirname(d)) {
    const git = path.join(d, '.git');
    if (!fs.existsSync(git)) continue;
    try {
      const st = fs.statSync(git);
      if (st.isDirectory()) return { normCwd, worktreeRoot: d, gitMainRoot: d, gitCommonDir: normFsPath(git), isLinkedWorktree: false, worktreeKey: pathHash(d), isGit: true };
      if (st.isFile()) {
        const m = fs.readFileSync(git, 'utf8').match(/gitdir:\s*(.+)/);
        if (m?.[1]) {
          const gd = path.resolve(d, m[1].trim()), marker = path.join(gd, 'commondir');
          const common = normFsPath(fs.existsSync(marker) ? path.resolve(gd, fs.readFileSync(marker, 'utf8').trim()) : gd);
          return { normCwd, worktreeRoot: d, gitMainRoot: path.basename(common) === '.git' ? path.dirname(common) : d, gitCommonDir: common, isLinkedWorktree: true, worktreeKey: pathHash(d), isGit: true };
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

type RecentWorkspace = { root: string; updated_at: string; conv?: string };

function recentWorkspacesPath(): string {
  if (process.env.HUFU_RECENT_WORKSPACES) return process.env.HUFU_RECENT_WORKSPACES;
  const userConfig = process.env.HUFU_USER_CONFIG;
  return userConfig
    ? path.join(path.dirname(userConfig), `${path.basename(userConfig)}.recent-workspaces.json`)
    : path.join(os.homedir(), '.hufu', 'recent-workspaces.json');
}

function isRecentWorkspaceDir(root: string): boolean {
  try { return fs.statSync(root).isDirectory() && !isSelfPluginDir(root); } catch { return false; }
}

export function readRecentWorkspaces(maxAgeMs = 43_200_000): RecentWorkspace[] {
  try {
    const raw: unknown = JSON.parse(fs.readFileSync(recentWorkspacesPath(), 'utf8'));
    if (!Array.isArray(raw)) return [];
    const now = Date.now();
    return (raw as Array<Partial<RecentWorkspace> | null>).filter((entry): entry is RecentWorkspace => {
      if (!entry || typeof entry.root !== 'string' || typeof entry.updated_at !== 'string') return false;
      if (entry.conv !== undefined && typeof entry.conv !== 'string') return false;
      const updated = Date.parse(entry.updated_at);
      return Number.isFinite(updated) && now - updated <= maxAgeMs && isRecentWorkspaceDir(entry.root);
    }).sort((a, b) => Date.parse(b.updated_at) - Date.parse(a.updated_at));
  } catch { return []; }
}

export function recordRecentWorkspace(cwd: string, convId?: string): void {
  let tmp: string | undefined;
  try {
    const ws = resolveWorkspace(cwd), root = ws.gitMainRoot || ws.worktreeRoot;
    if (!isRecentWorkspaceDir(root)) return;
    const file = recentWorkspacesPath();
    const recent = readRecentWorkspaces(Infinity).filter((entry) => entry.root !== root);
    recent.unshift({ root, updated_at: new Date().toISOString(), conv: convId });
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    tmp = `${file}.${crypto.randomUUID()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(recent.slice(0, 12)), { mode: 0o600, flag: 'wx' });
    fs.renameSync(tmp, file);
    tmp = undefined;
  } catch { /* 工作区记录失败不阻断会话 */ }
  finally { if (tmp) try { fs.rmSync(tmp, { force: true }); } catch {} }
}

export function clipUtf8(buf: Buffer, max = 2048, over = buf.length > max, note = '\n…[已截断：STATE.md 超过 2KB]'): string {
  if (!over) return buf.toString('utf8');
  let end = Math.min(buf.length, Math.max(0, max - Buffer.byteLength(note, 'utf8')));
  while (end > 0 && end < buf.length && (buf[end]! & 0xc0) === 0x80) end--;
  return buf.subarray(0, end).toString('utf8') + note;
}

export type SafeFileResult = { kind: 'ok'; buf: Buffer; size: number; mtimeMs: number } | { kind: 'missing' } | { kind: 'unsafe' };
export function inspectSafeFile(cwd: string, file: string, maxRead: number): SafeFileResult {
  try {
    const dir = path.dirname(file);
    let dst: fs.Stats, st: fs.Stats;
    try { dst = fs.lstatSync(dir); if (!dst.isDirectory() || !isInsideReal(cwd, dir)) return { kind: 'unsafe' }; }
    catch (e) { return (e as NodeJS.ErrnoException)?.code === 'ENOENT' ? { kind: 'missing' } : { kind: 'unsafe' }; }
    try { st = fs.lstatSync(file); }
    catch (e) { return (e as NodeJS.ErrnoException)?.code === 'ENOENT' ? { kind: 'missing' } : { kind: 'unsafe' }; }
    if (!st.isFile() || !isInsideReal(cwd, file)) return { kind: 'unsafe' };
    const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    try {
      const dst2 = fs.lstatSync(dir), fst = fs.fstatSync(fd);
      if (!dst2.isDirectory() || !isInsideReal(cwd, dir) || (dst.ino !== 0 && dst2.ino !== dst.ino) || (dst.dev !== 0 && dst2.dev !== dst.dev)) return { kind: 'unsafe' };
      if (!fst.isFile() || !isInsideReal(cwd, file) || (st.ino !== 0 && fst.ino !== st.ino) || (st.dev !== 0 && fst.dev !== st.dev)) return { kind: 'unsafe' };
      const buf = Buffer.allocUnsafe(Math.min(fst.size, maxRead));
      const n = buf.length ? fs.readSync(fd, buf, 0, buf.length, 0) : 0;
      return { kind: 'ok', buf: buf.subarray(0, n), size: fst.size, mtimeMs: fst.mtimeMs };
    } finally { fs.closeSync(fd); }
  } catch { return { kind: 'unsafe' }; }
}
