import fs from 'node:fs';
import path from 'node:path';

export function writeJsonAtomic(file: string, data: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}`;
  fs.writeFileSync(tmp, JSON.stringify(data), { encoding: 'utf8', mode: 0o600 });
  try { fs.chmodSync(tmp, 0o600); } catch { /* mode already requested at write */ }
  fs.renameSync(tmp, file);
  try { fs.chmodSync(file, 0o600); } catch { /* best-effort private file */ }
}

export function readJson<T>(file: string): T | null {
  try { return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) as T : null; } catch { return null; }
}

export function envJson<T>(key: string): T | undefined {
  const raw = process.env[key];
  if (!raw) return undefined;
  try { return JSON.parse(raw) as T; } catch { return undefined; }
}

/** 仅按最后一条非空行判定。合法 VERDICT 头或单行 JSON verdict 返回 verdict_invalid=false；缺头则 ask 且 verdict_invalid=true。 */
export function parseVerdict(text: string): { verdict: 'pass' | 'fail' | 'ask'; verdict_invalid: boolean } {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const last = lines[lines.length - 1];
  if (!last) return { verdict: 'ask', verdict_invalid: true };
  const m = last.match(/^VERDICT:\s*(PASS|FAIL|ASK)\s*$/i);
  if (m?.[1]) return { verdict: m[1].toLowerCase() as 'pass' | 'fail' | 'ask', verdict_invalid: false };
  try {
    const obj = JSON.parse(last) as { verdict?: unknown };
    if (obj && (obj.verdict === 'pass' || obj.verdict === 'fail' || obj.verdict === 'ask')) return { verdict: obj.verdict, verdict_invalid: false };
  } catch {}
  return { verdict: 'ask', verdict_invalid: true };
}
