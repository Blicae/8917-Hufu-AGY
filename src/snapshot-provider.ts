import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { Sha40, SnapshotDigest } from './types.ts';

// 双快照纯函数底座（专利 P-04）：Git 工作区取「提交 + 工作树状态」指纹；非 Git 目录取内容 Merkle 指纹。不强改引擎脱离 Git。
const sha256 = (data: string | Buffer): string => crypto.createHash('sha256').update(data).digest('hex');
const gitEnv = (): NodeJS.ProcessEnv => { const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0' }; delete env.GIT_DIR; delete env.GIT_WORK_TREE; return env; };
const git = (dir: string, args: string[]): string => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', shell: false, windowsHide: true, env: gitEnv(), stdio: ['ignore', 'pipe', 'ignore'] });

/** Git 快照：HEAD 树对象 + 工作树状态（含未提交改动）的 SHA-1 指纹与跟踪文件数；非 Git 目录抛错，由调用方降级到 folder 模式。 */
export function computeGitSnapshot(dir: string): SnapshotDigest {
  let tree = '';
  try { tree = git(dir, ['rev-parse', '--verify', 'HEAD^{tree}']).trim(); } catch { /* not a git repository / unborn HEAD */ }
  if (!/^[0-9a-f]{40}$/.test(tree)) throw new Error(`computeGitSnapshot: cannot resolve HEAD tree under ${path.basename(dir)}`);
  const status = git(dir, ['status', '--porcelain=v1', '-z', '--untracked-files=all']);
  const file_count = git(dir, ['ls-files', '-z']).split('\0').filter(Boolean).length;
  return { mode: 'git', digest: crypto.createHash('sha1').update(`${tree}\0${status}`).digest('hex'), file_count };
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
