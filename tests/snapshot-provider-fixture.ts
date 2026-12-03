import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { Sha40, SnapshotDigest } from '../src/types.ts';

// 双快照纯函数底座（专利 P-04）：Git 工作区取「提交 + 工作树状态与脏文件内容」指纹；非 Git 目录取内容 Merkle 指纹。不强改引擎脱离 Git。
const sha256 = (data: string | Buffer): string => crypto.createHash('sha256').update(data).digest('hex');
const gitEnv = (): NodeJS.ProcessEnv => { const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0' }; delete env.GIT_DIR; delete env.GIT_WORK_TREE; return env; };
const git = (dir: string, args: string[]): string => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', shell: false, windowsHide: true, env: gitEnv(), stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 * 1024 * 1024 });

/** 流式哈希单个文件内容（1MiB 分块，不受大文件内存限制）；读不到（已删除 / 目录 / 无权限）记占位而非抛错。 */
const hashInto = (h: crypto.Hash, file: string, missing: string): void => {
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, 'r');
    const buf = Buffer.allocUnsafe(1024 * 1024);
    for (let n = fs.readSync(fd, buf, 0, buf.length, null); n > 0; n = fs.readSync(fd, buf, 0, buf.length, null)) h.update(buf.subarray(0, n));
  } catch { h.update(missing); }
  finally { if (fd !== undefined) try { fs.closeSync(fd); } catch { /* best effort */ } }
};

/** Git 快照：HEAD 树对象 + 工作树脏文件 / 未跟踪文件的路径、状态与内容指纹（SHA-1）及跟踪文件数；非 Git 目录抛错，由调用方降级到 folder 模式。 */
export function computeGitSnapshot(dir: string): SnapshotDigest {
  let tree = '';
  try { tree = git(dir, ['rev-parse', '--verify', 'HEAD^{tree}']).trim(); } catch { /* not a git repository / unborn HEAD */ }
  if (!/^[0-9a-f]{40}$/.test(tree)) throw new Error(`computeGitSnapshot: cannot resolve HEAD tree under ${path.basename(dir)}`);
  // --no-renames：每条记录固定 `XY <path>`，重命名的两端各自成条，免去 NUL 分隔的原路径解析。
  const status = git(dir, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames']);
  const file_count = git(dir, ['ls-files', '-z']).split('\0').filter(Boolean).length;
  const h = crypto.createHash('sha1').update(`${tree}\0`);
  // 只看 porcelain 状态不够：同一个已修改文件再次改动内容时状态行不变，须把脏文件与未跟踪文件的内容一并计入。
  for (const entry of status.split('\0')) {
    if (!entry) continue;
    h.update(`\0${entry}\0`);
    hashInto(h, path.join(dir, entry.slice(3)), '<unreadable>');
  }
  return { mode: 'git', digest: h.digest('hex'), file_count };
}

type Leaf = { rel: string; size: number; hash: string };

const collect = (dir: string, base: string, out: Leaf[]): void => {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (ent.name.startsWith('.')) continue;
    const full = path.join(dir, ent.name);
    // withFileTypes 下软链既非目录也非文件：不跟随，天然避免环。
    if (ent.isDirectory()) collect(full, base, out);
    else if (ent.isFile()) out.push({ rel: path.relative(base, full).replace(/\\/g, '/'), size: fs.statSync(full).size, hash: sha256(fs.readFileSync(full)) });
  }
};

/** Merkle 根：叶子 = sha256(规范相对路径 + 文件大小 + 内容 sha256)，按路径排序后逐层两两求和（奇数复用末位），取前 40 位十六进制对齐 Sha40。 */
const merkleRoot = (leaves: readonly Leaf[]): Sha40 => {
  let level = leaves.map((leaf) => sha256(`${leaf.rel}\0${leaf.size}\0${leaf.hash}`));
  while (level.length > 1) level = level.flatMap((hash, i) => (i % 2 ? [] : [sha256(`${hash}${level[i + 1] ?? hash}`)]));
  return (level[0] ?? sha256('')).slice(0, 40);
};

export interface FolderSnapshotOptions { readOnly?: boolean }

/** 目录 Merkle 快照：遍历非隐藏条目，按规范相对路径排序计算全量文件元信息与内容指纹；`allowed_files: []` 等只读场景打 `read_only: true`。 */
export function computeFolderMerkleSnapshot(dir: string, opts: FolderSnapshotOptions = {}): SnapshotDigest {
  const real = fs.realpathSync(dir);
  if (!fs.statSync(real).isDirectory()) throw new Error('computeFolderMerkleSnapshot: not a directory');
  const leaves: Leaf[] = [];
  collect(real, real, leaves);
  leaves.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  return { mode: 'folder', digest: merkleRoot(leaves), file_count: leaves.length, ...(opts.readOnly ? { read_only: true } : {}) };
}
