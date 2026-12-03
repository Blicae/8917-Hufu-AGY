import fs from 'node:fs';
import path from 'node:path';

const ENTRY_RE = /\.(?:cjs|mjs|js)$/i;
const SET_RE = /^\s*(?:@?\s*)?SET\s+"?([A-Za-z_][A-Za-z0-9_]*)=(.*?)"?\s*$/i;
const NODE_RE = /^(?:node|node\.exe)$/i;

/** 把 shim 行里的 `%~dp0` / `%dp0%` 与已登记的 `SET "VAR=..."` 变量展开成绝对路径。 */
function expand(raw: string, shimDir: string, vars: ReadonlyMap<string, string>): string {
  const dp0 = shimDir.endsWith(path.sep) ? shimDir : `${shimDir}${path.sep}`;
  let s = raw.trim().replace(/%~?dp0%?/gi, dp0);
  for (let i = 0; i < 8 && /%[A-Za-z_][A-Za-z0-9_]*%/i.test(s); i += 1) {
    s = s.replace(/%([A-Za-z_][A-Za-z0-9_]*)%/gi, (m, name: string) => vars.has(name.toUpperCase()) ? vars.get(name.toUpperCase())! : m);
  }
  return s.replace(/\//g, path.sep);
}

/** 解析 Windows npm `.cmd` / `.bat` shim，返回可直接 `spawn`（`shell: false`）的等价命令 `[node, entry, ...args]`。
 *  支持 `"%_prog%" "%dp0%\x.js" %*` 与 npm 11 的 `SET "VAR=%~dp0\..."` 两种写法；解不出或入口不存在返回 null，由调用方原样回退。 */
export function resolveWinShim(cmdFile: string, args: string[]): { bin: string; args: string[] } | null {
  let text: string;
  try { text = fs.readFileSync(cmdFile, 'utf8'); } catch { return null; }
  const shimDir = path.dirname(path.resolve(cmdFile));
  const lines = text.split(/\r?\n/);
  const vars = new Map<string, string>();
  for (const line of lines) {
    const m = SET_RE.exec(line);
    if (m) vars.set(m[1]!.toUpperCase(), expand(m[2]!, shimDir, vars));
  }
  const isFile = (p: string) => { try { return fs.statSync(p).isFile(); } catch { return false; } };
  // 优先认带 `%*` 的调用行；没有调用行的批处理只认带脚本扩展名的入口，不猜无扩展名文件。
  const invocations = lines.filter((l) => l.includes('%*'));
  for (const line of invocations.length ? invocations : lines) {
    for (const quoted of line.matchAll(/"([^"]+)"/g)) {
      const p = path.resolve(expand(quoted[1]!, shimDir, vars));
      const name = path.basename(p);
      if (NODE_RE.test(name) || (!ENTRY_RE.test(name) && !line.includes('%*')) || !isFile(p)) continue;
      return { bin: process.execPath, args: [p, ...args] };
    }
  }
  return null;
}
