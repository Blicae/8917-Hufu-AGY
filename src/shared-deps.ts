import fs from 'node:fs';
import path from 'node:path';

/** 浅扫时不进入这些目录。`node_modules` / `.venv` 本身要登记，不在此列。 */
const SCAN_SKIP = new Set(['.git', 'dist', 'build', '__pycache__', '.cache', 'coverage', '.next', 'out', 'target', '.turbo', '.pytest_cache', '.mypy_cache', 'htmlcov', '.parcel-cache']);
const DEP_NAMES = new Set(['node_modules', '.venv']);
type MaybePromise<T> = T | Promise<T>;

/** 只接受仓库内相对路径：拒绝绝对路径、`..`、`.git` 与空段。 */
export function normalizeSharedDepRel(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const rel = raw.trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
  if (!rel || rel.startsWith('/') || /^[A-Za-z]:/.test(rel)) return null;
  const parts = rel.split('/');
  if (parts.some((part) => part === '' || part === '.' || part === '..' || part === '.git' || part.includes('\0'))) return null;
  return parts.join('/');
}

/** 配置里的字符串数组：逐项清洗，非法项丢弃，全无合法项则当未配置。 */
export function normalizeSharedDepList(v: unknown): string[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const out: string[] = [], seen = new Set<string>();
  for (const item of v) {
    const rel = normalizeSharedDepRel(item);
    if (!rel || seen.has(rel)) continue;
    seen.add(rel);
    out.push(rel);
  }
  return out.length ? out : undefined;
}

const staysInside = (root: string, abs: string): boolean => {
  const rel = path.relative(path.resolve(root), path.resolve(abs));
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
};
const realDirInside = (rootReal: string, abs: string): string | null => {
  try {
    const real = fs.realpathSync.native(abs);
    return staysInside(rootReal, real) && fs.statSync(real).isDirectory() ? real : null;
  } catch { return null; }
};

/** 显式路径（须已存在的仓库内目录）与浅扫发现的 `node_modules` / `.venv` 去重合并。 */
export function discoverSharedDepPaths(mainDir: string, explicitPaths?: readonly unknown[], maxDepth = 3): string[] {
  const root = path.resolve(mainDir), out: string[] = [], seen = new Set<string>();
  let rootReal: string;
  try { rootReal = fs.realpathSync.native(root); } catch { return out; }
  const addIfDir = (rel: string): void => {
    const norm = normalizeSharedDepRel(rel);
    if (!norm || seen.has(norm)) return;
    const abs = path.resolve(root, ...norm.split('/'));
    if (!staysInside(root, abs) || path.resolve(abs) === root || !realDirInside(rootReal, abs)) return;
    seen.add(norm);
    out.push(norm);
  };
  for (const raw of explicitPaths ?? []) {
    const norm = normalizeSharedDepRel(raw);
    if (norm) addIfDir(norm);
  }
  const depth = Number.isInteger(maxDepth) && maxDepth > 0 ? maxDepth : 0;
  const walk = (dir: string, rel: string, level: number): void => {
    if (level >= depth) return;
    let ents: fs.Dirent[];
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const ent of ents) {
      const name = ent.name;
      if (name === '.git' || name.includes('\0')) continue;
      const childRel = rel ? `${rel}/${name}` : name, child = path.join(dir, name);
      const dep = DEP_NAMES.has(name);
      let isDir = ent.isDirectory();
      if (!isDir && ent.isSymbolicLink()) { try { isDir = fs.statSync(child).isDirectory(); } catch { isDir = false; } }
      if (!isDir) continue;
      if (dep) { addIfDir(childRel); continue; }
      if (SCAN_SKIP.has(name)) continue;
      walk(child, childRel, level + 1);
    }
  };
  walk(root, '', 0);
  return out;
}

/** 幂等补写 `/<rel>`。目录模式 `name/` 在 POSIX 上不匹配软链，这条无尾斜杠规则让 `git check-ignore` 认软链。 */
export function appendRepoExclude(commonDir: string, rel: string): void {
  const norm = normalizeSharedDepRel(rel);
  if (!norm || !commonDir.trim()) return;
  const line = `/${norm}`, file = path.join(commonDir.trim(), 'info', 'exclude');
  let text = '';
  try { text = fs.readFileSync(file, 'utf8'); } catch { /* no exclude file yet */ }
  if (text.split(/\r?\n/).includes(line)) return;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, `${text && !text.endsWith('\n') ? '\n' : ''}${line}\n`);
  } catch { /* read-only common dir */ }
}

/** 父目录已在、目标尚不存在、且 `git check-ignore` 通过时建 junction / dir 软链。返回实际建出的相对路径。 */
export async function linkSharedDepPaths(mainDir: string, wtDir: string, paths: readonly string[], gitCheckIgnore: (spec: string) => MaybePromise<boolean>, ensureExclude: (rel: string) => MaybePromise<void>): Promise<string[]> {
  const main = path.resolve(mainDir), wt = path.resolve(wtDir), created: string[] = [];
  let mainReal: string;
  try { mainReal = fs.realpathSync.native(main); } catch { return created; }
  const ignored = async (spec: string) => Boolean(await gitCheckIgnore(spec));
  for (const raw of paths) {
    const rel = normalizeSharedDepRel(raw);
    if (!rel) continue;
    const src = path.resolve(main, ...rel.split('/')), dst = path.resolve(wt, ...rel.split('/'));
    if (!staysInside(main, src) || !staysInside(wt, dst) || path.resolve(dst) === wt) continue;
    const srcReal = realDirInside(mainReal, src);
    if (!srcReal) continue;
    try { if (!fs.statSync(path.dirname(dst)).isDirectory()) continue; } catch { continue; }
    try { if (fs.lstatSync(dst, { throwIfNoEntry: false })) continue; } catch { continue; }
    if (!(await ignored(rel)) && await ignored(`${rel}/`)) await ensureExclude(rel);
    if (!(await ignored(rel))) continue;
    try {
      fs.symlinkSync(srcReal, dst, process.platform === 'win32' ? 'junction' : 'dir');
      created.push(rel);
    } catch { /* ignore fs restriction */ }
  }
  return created;
}

const isLinkOrJunction = (target: string, st: fs.Stats): boolean => {
  if (st.isSymbolicLink()) return true;
  if (process.platform !== 'win32' || !st.isDirectory()) return false;
  try { fs.readlinkSync(target); return true; } catch { return false; }
};

/** 按建链记录从深到浅摘除软链 / junction。只动链接本身，`unlink` 失败再 `rmdir`，绝不递归进真实目录。 */
export function unlinkSharedDepPaths(wtDir: string, relPaths: readonly string[]): void {
  const root = path.resolve(wtDir);
  const rels = [...new Set(relPaths.map((raw) => normalizeSharedDepRel(raw)).filter((rel): rel is string => Boolean(rel)))];
  rels.sort((a, b) => b.split('/').length - a.split('/').length || b.length - a.length);
  for (const rel of rels) {
    const target = path.resolve(root, ...rel.split('/'));
    if (!staysInside(root, target) || path.resolve(target) === root) continue;
    let st: fs.Stats;
    try { st = fs.lstatSync(target); } catch { continue; }
    if (!isLinkOrJunction(target, st)) continue;
    try { fs.unlinkSync(target); } catch { try { fs.rmdirSync(target); } catch { /* already gone */ } }
  }
}

const USER_CODE_RE = /\b(?:ModuleNotFoundError|ImportError|AssertionError)\b|\berror TS\d+\b/;
/** 识别校验所需的工具链、环境和执行预算故障。 */
export function isVerifyInfraFailure(output: string, exitCode?: number | null): boolean {
  if (exitCode === 127) return true;
  const text = output ?? '';
  if (USER_CODE_RE.test(text)) return false;
  if (/(?:^|\n)exit(?:\s+code)?\s+127\b/.test(text)) return true;
  const spawnMiss = /\bspawn\b[^\n]*\bENOENT\b/i.test(text) || (exitCode == null && /\bENOENT\b/.test(text))
    || /Failed to spawn:|command not found|is not recognized as an internal or external command/i.test(text);
  const shellMiss = /(?:^|\n)[ \t]*Command[ \t]+['"`]?[^\n]+?['"`]?[ \t]+not found\b/i.test(text)
    || /(?:^|\n)[ \t]*(?:(?:\/[\w./-]+)?(?:ba|da|z|a|k)?sh:[ \t]*(?:\d+:[ \t]*)?|(?!(?:\d+|user|\w*Error):))[\w.+-]+:[ \t]+not found\b/i.test(text);
  const uvMiss = /No virtual environment found|Failed to inspect Python interpreter|Virtual environment\b[^\n]*does not exist|failed to download\b[^\n]*offline/i.test(text);
  const verifyFailure = /verify command timed out|verify_patch: verify budget exhausted|verifier clean room was left behind/i.test(text);
  return spawnMiss || shellMiss || uvMiss || verifyFailure;
}
