import fs from 'node:fs';
import path from 'node:path';

export const MAX_FILE_LINES = 800;
/** 黄线只提醒不拦：给后续波次拆分留提前量；800 行硬错误不变。 */
export const WARN_FILE_LINES = 650;

let total = 0;
const violations: Array<{ fp: string; lines: number }> = [], warnings: Array<{ fp: string; lines: number }> = [];
for (const file of fs.readdirSync('src', { recursive: true, encoding: 'utf8' })) {
  const fp = path.join('src', file);
  if (fp.endsWith('.ts')) {
    const lines = fs.readFileSync(fp, 'utf8').split(/\r?\n/).length;
    total += lines;
    console.log(`${lines}\t${fp}`);
    if (lines > MAX_FILE_LINES) violations.push({ fp, lines });
    else if (lines > WARN_FILE_LINES) warnings.push({ fp, lines });
  }
}
console.log(`TOTAL\t${total}`);
for (const w of warnings) console.warn(`[loc] WARN: ${w.fp} has ${w.lines} lines (over ${WARN_FILE_LINES}, max ${MAX_FILE_LINES})`);
if (violations.length > 0) {
  for (const v of violations) {
    console.error(`[loc] FAIL: ${v.fp} has ${v.lines} lines (max ${MAX_FILE_LINES})`);
  }
  process.exit(1);
}
