import fs from 'node:fs';
import path from 'node:path';
import { compactRunnerSignatures, parseVerdict, quotaFromStderrTail, redactRunnerText, runnerResultSummary, textField } from './runner-shared.ts';
import { extractCliUsage } from './token-ledger.ts';
import type { DispatchObservation } from './types.ts';

export interface RemoteRawResult {
  hufu_raw_result?: boolean; dispatch_id?: string; stdout?: string; stdout_full?: string; stderr?: string; combined?: string; head_sha?: string | null;
  cancelled?: boolean; timed_out?: boolean; still_alive?: boolean; spawn_error?: string | null; exit_code?: number | null;
  worker_duration_ms?: number; timeout_s?: number; model_version?: string; thinking?: string; family?: string; role?: string;
  want_head?: string; executor?: string; run_dir?: string; command?: string;
}

export function finalizeRawResult(raw: RemoteRawResult, writeReviewSummary = (file: string, text: string) => {
  fs.writeFileSync(file, text, { encoding: 'utf8', mode: 0o600 });
}): DispatchObservation {
  const did = String(raw.dispatch_id ?? '');
  const combined = raw.combined || '', stderr = raw.stderr || '';
  const output = combined || stderr || raw.stdout || '';
  const hint = { cli: textField(raw.executor), family: textField(raw.family) };
  // The worker appends stderr to combined. Keep diagnostics out of review verdicts.
  const combinedStdout = !stderr ? combined : combined.endsWith(stderr) ? combined.slice(0, -stderr.length) : '';
  const stdout = raw.stdout_full || raw.stdout?.trim() || combinedStdout;
  const extracted = extractCliUsage(stdout, hint);
  const recovered = !extracted.assistant_text?.trim() && combinedStdout && combinedStdout !== stdout ? extractCliUsage(combinedStdout, hint) : null;
  const assistantText = extracted.assistant_text?.trim() || recovered?.assistant_text?.trim();
  const cleanText = assistantText ? redactRunnerText(assistantText) : '';
  const summary = runnerResultSummary(cleanText, output, stderr, raw.exit_code);
  const usage = extracted.usage ?? recovered?.usage ?? extractCliUsage(stderr, hint).usage ?? undefined;
  const base: DispatchObservation = { schema_version: 1, dispatch_id: did, remote: 'dead' };
  let obs: DispatchObservation;
  if (raw.spawn_error) obs = { ...base, kind: 'error', error_code: 'SPAWN_FAIL', summary: `CLI spawn failed: ${raw.command || 'cli'} (${raw.spawn_error})` };
  else if (raw.cancelled) obs = { ...base, kind: 'error', summary: 'cancelled' };
  else if (raw.timed_out) obs = { ...base, remote: raw.still_alive ? 'unknown' : 'dead', kind: 'error', error_code: 'INFRA_TIMEOUT', summary: `worker timeout after ${Math.trunc(Number(raw.timeout_s) || 0)}s` };
  else if (raw.exit_code !== 0) {
    const quota = quotaFromStderrTail(raw.stderr || '');
    obs = { ...base, kind: 'error', exit_code: raw.exit_code, ...(quota ? { error_code: 'QUOTA_FREEZE' as const, retry_after_sec: 120 } : {}), ...(usage ? { usage } : {}), summary };
  } else if (raw.role === 'review') {
    const summaryPath = raw.run_dir ? path.join(raw.run_dir, 'review-summary.md') : '';
    if (summaryPath) {
      try { writeReviewSummary(summaryPath, cleanText || redactRunnerText(compactRunnerSignatures(raw.stdout || output)) || 'empty review output'); } catch { /* receipt can still be finalized */ }
    }
    const real = typeof raw.head_sha === 'string' && /^[0-9a-f]{40}$/i.test(raw.head_sha) ? raw.head_sha.toLowerCase() : '';
    const want = typeof raw.want_head === 'string' ? raw.want_head : '';
    if (want && real && want !== real) obs = { ...base, kind: 'error', exit_code: 0, summary: 'worktree HEAD changed during review' };
    else {
      const parsed = parseVerdict(assistantText || raw.stdout || '');
      const passOk = parsed.verdict !== 'pass' || Boolean(real && real === (want || real));
      obs = real && passOk
        ? { ...base, kind: 'done', exit_code: 0, ...(usage ? { usage } : {}), summary, review: { family: textField(raw.family), head_sha: real, verdict: parsed.verdict, verdict_invalid: parsed.verdict_invalid, summary_path: summaryPath } }
        : { ...base, kind: 'error', exit_code: 0, summary: 'missing 40-char head_sha for review' };
    }
  } else {
    const head = typeof raw.head_sha === 'string' && /^[0-9a-f]{40}$/i.test(raw.head_sha) ? raw.head_sha : '';
    obs = { ...base, kind: 'done', exit_code: 0, ...(head ? { head_sha: head } : {}), ...(usage ? { usage } : {}), summary };
  }
  if (textField(raw.model_version)) obs.model_version = textField(raw.model_version);
  if (textField(raw.thinking)) obs.thinking = textField(raw.thinking);
  if (typeof raw.worker_duration_ms === 'number' && Number.isFinite(raw.worker_duration_ms)) obs.worker_duration_ms = Math.max(0, Math.trunc(raw.worker_duration_ms));
  return obs;
}
