const ANSI_RE = /\x1b\[[0-9;]*[A-Za-z]/g;
const NODE_SUMMARY_RE = /(?:^|\n)\s*(?:ℹ|#)\s*(tests|pass|fail|cancelled|skipped|todo)\s+(\d+)/g;
const PYTEST_STATUS = String.raw`\d+ (?:passed|failed|skipped|xfailed|xpassed|errors?|warnings?|deselected|rerun)`;
const PYTEST_SUMMARY_RE = new RegExp(String.raw`^(?:=+ )?(?=\S)((?:${PYTEST_STATUS})(?:, ${PYTEST_STATUS})*|no tests ran) in [\d.]+s(?: \([^)]*\))?(?: =+)?[ \t]*$`, 'gm');
const VITEST_SUMMARY_RE = /^\s*Tests\s+([^\n]+)$/gm, JEST_SUMMARY_RE = /^\s*Tests:\s+([^\n]+)$/gm;
const LINE_SUMMARY_RE = /^\s*(\d+) (passing|pending|failing|passed|failed|skipped|flaky|todo|did not run|interrupted|tests? (?:passed|failed|skipped|todo))(?: \([^)]*\))?[ \t]*$/gm;
const UNITTEST_SUMMARY_RE = /^Ran (\d+) tests? in [\d.]+s\s*$/m, UNITTEST_STATUS_RE = /^(OK|FAILED|NO TESTS RAN)(?: \(([^)]*)\))?\s*$/m;
const COUNT_RE = /(\d+)\s+(passed|failed|skipped|todo|xfailed|xpassed|errors?|deselected)/g;
const countPairs = (text: string): Record<string, number> => Object.fromEntries([...text.matchAll(COUNT_RE)].map((m) => [m[2]!.replace(/s$/, ''), Number(m[1])]));
const counted = (pairs: Record<string, number>, kinds: readonly string[]) => kinds.reduce((sum, kind) => sum + (pairs[kind] ?? 0), 0);
const LINE_LABELS: Record<string, string> = { passing: 'passed', pending: 'skipped', failing: 'failed' };
const lineLabel = (label: string): string => LINE_LABELS[label] ?? label.replace(/^tests? /, '');

type Counts = { run: number; skipped: number };
type CountsDetail = Counts & { zero: boolean };
const emptyCounts = (): CountsDetail => ({ run: 0, skipped: 0, zero: false });
const addSegment = (total: CountsDetail, run: number, skipped: number): void => {
  total.run += run;
  total.skipped += skipped;
  total.zero ||= run === 0;
};

function parseTestRunnerCountsDetail(rawOutput: string): CountsDetail | null {
  const output = rawOutput.replace(ANSI_RE, '');
  const nodeSegments: Array<Record<string, number>> = [];
  for (const match of output.matchAll(NODE_SUMMARY_RE)) {
    if (match[1] === 'tests' || !nodeSegments.length) nodeSegments.push({});
    nodeSegments.at(-1)![match[1]!] = Number(match[2]);
  }
  const validNodeSegments = nodeSegments.filter((node) => node.tests !== undefined);
  if (validNodeSegments.length) {
    const total = emptyCounts();
    for (const node of validNodeSegments) {
      const judged = node.pass !== undefined || node.fail !== undefined;
      const run = judged ? (node.pass ?? 0) + (node.fail ?? 0) : Math.max(0, (node.tests ?? 0) - (node.skipped ?? 0) - (node.todo ?? 0));
      addSegment(total, run, node.skipped ?? 0);
    }
    return total;
  }
  const pytest = [...output.matchAll(PYTEST_SUMMARY_RE)];
  if (pytest.length) {
    const total = emptyCounts();
    for (const match of pytest) {
      const pairs = countPairs(match[1]!);
      const run = counted(pairs, ['passed', 'failed', 'xpassed', 'error']) + (pairs.passed ? pairs.xfailed ?? 0 : 0);
      addSegment(total, run, pairs.skipped ?? 0);
    }
    return total;
  }
  const summaries = [...output.matchAll(VITEST_SUMMARY_RE), ...output.matchAll(JEST_SUMMARY_RE)];
  const totals = emptyCounts();
  let claimed = false;
  for (const match of summaries) {
    const pairs = countPairs(match[1]!);
    if (!Object.keys(pairs).length) continue;
    claimed = true;
    addSegment(totals, counted(pairs, ['passed', 'failed']), pairs.skipped ?? 0);
  }
  if (claimed) return totals;
  const ran = UNITTEST_SUMMARY_RE.exec(output), status = UNITTEST_STATUS_RE.exec(output);
  if (ran && status) {
    const skipped = Number(status[2]?.match(/skipped=(\d+)/)?.[1] ?? 0);
    return { run: status[1] === 'NO TESTS RAN' ? 0 : Math.max(0, Number(ran[1]) - skipped), skipped, zero: status[1] === 'NO TESTS RAN' || Number(ran[1]) - skipped === 0 };
  }
  const lines = Object.fromEntries([...output.matchAll(LINE_SUMMARY_RE)].map((m) => [lineLabel(m[2]!), Number(m[1])]));
  if (!Object.keys(lines).length) return null;
  const run = (lines.passed ?? 0) + (lines.failed ?? 0);
  return { run, skipped: lines.skipped ?? 0, zero: run === 0 };
}

export function parseTestRunnerCounts(output: string): Counts | null {
  const counts = parseTestRunnerCountsDetail(output);
  return counts ? { run: counts.run, skipped: counts.skipped } : null;
}

const TEST_EXACT_RE = /^--test$/, SCRIPT_LIKE_RE = /[\\/]|\.[cm]?js$|\.ts$/i;
const nodeRunsTests = (args: readonly string[]): boolean => {
  for (const a of args) { if (TEST_EXACT_RE.test(a)) return true; if (!a.startsWith('-') && SCRIPT_LIKE_RE.test(a)) return false; }
  return false;
};
const PM_RE = /^(?:npm|pnpm|yarn)(?:\.cmd|\.exe)?$/, NPX_RE = /^npx(?:\.cmd|\.exe)?$/, TEST_SCRIPT_RE = /^(?:t|test)(?::[A-Za-z0-9_.-]+)?$/;
const RUNNER_RE = /^(?:vitest|jest|mocha|ava)(?:\.mjs|\.cjs|\.js|\.ts)?$/, PLAYWRIGHT_RE = /^playwright(?:\.mjs|\.cjs|\.js|\.ts)?$/;
const PM_VALUE_FLAGS_RE = /^(?:-C|-p|-w|--prefix|--package|--workspace|--loglevel|--registry|--cache|--userconfig|--dir|--cwd)$/;
const pmPositionals = (args: readonly string[]): string[] => {
  const out: string[] = [];
  let skipValue = false;
  for (const a of args) {
    if (skipValue) { skipValue = false; continue; }
    if (a === '--' && out.length) break;
    if (a.startsWith('-')) { skipValue = PM_VALUE_FLAGS_RE.test(a); continue; }
    if (!out.length && (a === 'run' || a === 'exec' || a === 'dlx')) continue;
    out.push(a.toLowerCase());
  }
  return out;
};
export const isTestCommand = (argv: readonly string[]): boolean => {
  const head = (argv[0] ?? '').replace(/\\/g, '/').split('/').pop()!.toLowerCase(), rest = argv.slice(1);
  if (PM_RE.test(head) || NPX_RE.test(head)) {
    const [subject, next] = pmPositionals(rest);
    return TEST_SCRIPT_RE.test(subject ?? '') || RUNNER_RE.test(subject ?? '') || (subject === 'playwright' && next === 'test');
  }
  return /^(?:pytest|py\.test)\d*(?:\.\d+)*(?:\.exe)?$/.test(head) || RUNNER_RE.test(head) || (PLAYWRIGHT_RE.test(head) && pmPositionals(rest)[0] === 'test')
    || (/^node(?:\.exe)?$/.test(head) && nodeRunsTests(rest))
    || (/^python\d*(?:\.\d+)?(?:\.exe)?$/.test(head) && rest[0] === '-m' && /^(?:pytest|py\.test|unittest)$/.test(rest[1] ?? ''));
};

export interface TestAssertionInvariant { run: number; skipped: number; fail: string | null }
export function parseTestAssertionInvariant(argv: readonly string[], output: string): TestAssertionInvariant | null {
  const counts = parseTestRunnerCountsDetail(output);
  if (!counts) return isTestCommand(argv) ? { run: 0, skipped: 0, fail: 'assertion_invariant: test command exited 0 without any test summary (0 tests ran)' } : null;
  const result = { run: counts.run, skipped: counts.skipped };
  if (counts.zero) return { ...result, fail: 'assertion_invariant: test command executed 0 tests (exit 0 fake green)' };
  if (counts.skipped > 0) return { ...result, fail: `assertion_invariant: ${counts.skipped} test(s) skipped; every test must execute` };
  return { ...result, fail: null };
}
