import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { normFsPath, readRecentWorkspaces, resolveWorkspace } from './workspace.ts';

/** `budgets.max_open_cards`：只接受正整数；未配置或非法值视为不设上限。 */
export function maxOpenCards(v: unknown): number | null {
  return typeof v === 'number' && Number.isInteger(v) && v > 0 ? v : null;
}

export type OpenCardCounts = { repo: string; open_cards: number };

function countOpenCards(db: Pick<DatabaseSync, 'prepare'>): number {
  return Number((db.prepare(`SELECT COUNT(*) AS n FROM cards WHERE decision IS NULL`).get() as { n: number }).n);
}

/** 只读打开其他工作区的库数未决裁决卡。任何一步失败都只跳过该工作区，绝不抛错，也不建库、不写库、不碰非 git 目录。
 *  没人在写的库（无 `-shm`）走 `immutable=1`：连 `-wal` / `-shm` 旁车文件都不生成；有活跃会话的库用普通只读打开，读得到尚未落盘的 WAL。 */
function foreignOpenCards(selfFile: string): OpenCardCounts[] {
  const out: OpenCardCounts[] = [], seen = new Set<string>([normFsPath(selfFile)]);
  for (const entry of readRecentWorkspaces()) {
    try {
      const common = resolveWorkspace(entry.root).gitCommonDir;
      if (!common) continue;
      const file = path.join(common, 'hufu', 'hufu.sqlite'), key = normFsPath(file);
      if (seen.has(key)) continue;
      seen.add(key);
      const target = !fs.existsSync(`${file}-shm`) && /^[A-Za-z0-9._:/\\-]+$/.test(file) ? `file:${file.replace(/\\/g, '/')}?immutable=1&mode=ro` : file;
      const db = new DatabaseSync(target, { readOnly: true });
      try { out.push({ repo: entry.root, open_cards: countOpenCards(db) }); } finally { db.close(); }
    } catch { /* 别的仓的库读不到就不计入，跨仓检查不得阻断派单 */ }
  }
  return out;
}

/** 汇总本仓与近期工作区的未决裁决卡；本仓读失败同样只跳过跨仓部分。 */
export function openCardCounts(store: { db: Pick<DatabaseSync, 'prepare'>; dbDir: string }): { self: number; others: OpenCardCounts[] } {
  const self = countOpenCards(store.db);
  let others: OpenCardCounts[] = [];
  try { others = foreignOpenCards(path.join(store.dbDir, 'hufu.sqlite')); } catch { others = []; }
  return { self, others };
}

/** 达到或超过上限时返回给主会话的说明；未设上限或未达上限返回 null。 */
export function exceptionBudgetReached(store: { db: Pick<DatabaseSync, 'prepare'>; dbDir: string }, limit: unknown): string | null {
  const max = maxOpenCards(limit);
  if (max === null) return null;
  const { self, others } = openCardCounts(store);
  const total = self + others.reduce((n, o) => n + o.open_cards, 0);
  if (total < max) return null;
  const foreign = others.filter((o) => o.open_cards > 0).map((o) => `${o.repo}: ${o.open_cards}`).join(', ');
  return `exception_budget_reached: 未决裁决卡 ${total} 张已达上限 ${max}（本仓 ${self}${foreign ? `；其他工作区 ${foreign}` : ''}）。先裁决或停止现有卡片后再派新单；stop / 裁决与查询通道不受影响。`;
}
