import assert from 'node:assert/strict';
import fs from 'node:fs';
import { builtinModules } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

/**
 * 运行边界静态测试：只扫 src 下全部 .ts 的真实运行时导入（正确区分 `import type` / 全 `type` 具名导入 /
 * `typeof import(...)` 这三类编译期擦除边），把三层运行边界固化成可验证契约：
 *   A 浏览器沙盘（src/ui/**）零 Node 内置、零服务端运行时导入；
 *   B 远端 Node 20 Worker（src/remote-worker.ts 运行时闭包）零 node:sqlite / store / ui / mcp-*；
 *   C core 不反向依赖 hooks.ts 与 src/ui/**（只允许 hooks.ts 单向依赖 core）；
 *   D W1 瘦身后的 6 个核心文件与新拆子模块全部 <= 650 行，防回归黄线。
 */

const root = fileURLToPath(new URL('..', import.meta.url));

type EdgeKind = 'runtime' | 'type';
type EdgeForm = 'import' | 'export' | 'side-effect' | 'dynamic' | 'require';
type ModuleEdge = { spec: string; kind: EdgeKind; form: EdgeForm; line: number };

const FROM_RE = /\b(?:import|export)\s*(type\s+)?(\{[^}]*\}|[A-Za-z_$][\w$]*(?:\s*,\s*\{[^}]*\})?|\*(?:\s+as\s+[A-Za-z_$][\w$]*)?)\s*from\s*['"]([^'"]+)['"]/g;
const SIDE_EFFECT_RE = /\bimport\s*['"]([^'"]+)['"]/g;
const DYNAMIC_RE = /(\btypeof\s+)?\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
const REQUIRE_RE = /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g;

const BUILTIN_SET = new Set<string>(builtinModules);

function lineAt(text: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index && i < text.length; i += 1) if (text.charCodeAt(i) === 10) line += 1;
  return line;
}

/** `{ type A, type B }` 这类全 type 具名导入会被 TS / esbuild 整体擦除，等价于 `import type`。 */
function allSpecifiersAreTypes(clause: string): boolean {
  if (!clause.startsWith('{')) return false;
  const specs = clause.slice(1, -1).split(',').map((s) => s.trim()).filter(Boolean);
  return specs.length > 0 && specs.every((s) => /^type\s/.test(s));
}

export function parseModuleEdges(text: string): ModuleEdge[] {
  const edges: ModuleEdge[] = [];
  for (const m of text.matchAll(FROM_RE)) {
    const clause = (m[2] ?? '').trim();
    const typeOnly = Boolean(m[1]) || allSpecifiersAreTypes(clause);
    edges.push({ spec: m[3] ?? '', kind: typeOnly ? 'type' : 'runtime', form: m[0].startsWith('export') ? 'export' : 'import', line: lineAt(text, m.index ?? 0) });
  }
  for (const m of text.matchAll(SIDE_EFFECT_RE)) edges.push({ spec: m[1] ?? '', kind: 'runtime', form: 'side-effect', line: lineAt(text, m.index ?? 0) });
  // `typeof import('node:sqlite')` 位于类型位置，同样被擦除；裸 `import('...')` 才是运行时边。
  for (const m of text.matchAll(DYNAMIC_RE)) edges.push({ spec: m[2] ?? '', kind: m[1] ? 'type' : 'runtime', form: 'dynamic', line: lineAt(text, m.index ?? 0) });
  for (const m of text.matchAll(REQUIRE_RE)) edges.push({ spec: m[1] ?? '', kind: 'runtime', form: 'require', line: lineAt(text, m.index ?? 0) });
  return edges.sort((a, b) => a.line - b.line);
}

export function resolveSpecifier(fromRel: string, spec: string): string {
  if (!spec.startsWith('.')) return spec;
  return path.posix.normalize(path.posix.join(path.posix.dirname(fromRel), spec));
}

export function isNodeBuiltin(spec: string): boolean {
  return spec.startsWith('node:') || BUILTIN_SET.has(spec) || BUILTIN_SET.has(spec.replace(/^node:/, ''));
}

function packageRoot(spec: string): string {
  const parts = spec.split('/');
  return spec.startsWith('@') ? parts.slice(0, 2).join('/') : (parts[0] ?? spec);
}

function walkTs(dir: string): string[] {
  const out: string[] = [];
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) out.push(...walkTs(full));
    else if (ent.isFile() && ent.name.endsWith('.ts')) out.push(full);
  }
  return out;
}

const SRC_FILES = walkTs(path.join(root, 'src')).map((f) => path.relative(root, f).replaceAll('\\', '/')).sort();
const SOURCES = new Map<string, string>(SRC_FILES.map((rel) => [rel, fs.readFileSync(path.join(root, rel), 'utf8')]));
const GRAPH = new Map<string, ModuleEdge[]>(SRC_FILES.map((rel) => [rel, parseModuleEdges(SOURCES.get(rel) ?? '')]));
const PKG = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')) as { dependencies?: Record<string, string>; devDependencies?: Record<string, string> };
const DEV_DEPS = new Set(Object.keys(PKG.devDependencies ?? {}));
const RUNTIME_DEPS = Object.keys(PKG.dependencies ?? {});

const UI_FILES = SRC_FILES.filter((rel) => rel.startsWith('src/ui/'));
const UI_TYPE_ALLOWLIST = new Set(['src/types.ts', 'src/mcp-bulletin.ts']);
const REMOTE_ENTRY = 'src/remote-worker.ts';
const CORE_MODULES = [
  'src/store.ts', 'src/engine.ts', 'src/routing.ts', 'src/verify-gate.ts', 'src/handoff.ts',
  'src/mcp-bulletin.ts', 'src/mcp-reconcile.ts', 'src/mcp-snapshot.ts', 'src/mcp-submit.ts',
];
const ENTRY_AGGREGATION = ['src/mcp-server.ts', 'src/hooks.ts', 'src/autopilot.ts'];
const SLIM_CORE_FILES = ['src/hooks.ts', 'src/verify-gate.ts', 'src/routing.ts', 'src/mcp-submit.ts', 'src/ui/views.ts', 'src/ui/panel.ts'];
const SLIM_SUBMODULES = [
  'src/transcript-scan.ts', 'src/session-health.ts', 'src/verify-patch.ts', 'src/routing-health.ts',
  'src/submit-validate.ts', 'src/ui/views-board.ts', 'src/ui/panel-actions.ts',
];
const MAX_LINES = 650;

/** 规则 A：浏览器沙盘只允许 src/ui/** 内部运行时边 + 构建期 devDependencies 裸包，类型边只放行白名单。 */
export function ruleAViolations(rel: string, edges: readonly ModuleEdge[]): string[] {
  const out: string[] = [];
  if (!rel.startsWith('src/ui/')) return out;
  for (const edge of edges) {
    const target = resolveSpecifier(rel, edge.spec);
    if (edge.kind === 'runtime') {
      if (isNodeBuiltin(edge.spec)) out.push(`${rel}:${edge.line} 浏览器沙盘不得运行时导入 Node 内置模块 ${edge.spec}`);
      else if (!edge.spec.startsWith('.')) {
        if (!DEV_DEPS.has(packageRoot(edge.spec))) out.push(`${rel}:${edge.line} 裸包 ${edge.spec} 未在 devDependencies 声明（运行时 dependencies 必须为 0）`);
      } else if (!target.startsWith('src/ui/')) out.push(`${rel}:${edge.line} 浏览器沙盘不得运行时导入服务端模块 ${target}`);
    } else if (edge.spec.startsWith('.') && !target.startsWith('src/ui/') && !UI_TYPE_ALLOWLIST.has(target)) {
      out.push(`${rel}:${edge.line} 纯类型导入只允许 src/ui/** 与 ${[...UI_TYPE_ALLOWLIST].join(' / ')}，实际 ${target}`);
    }
  }
  return out;
}

type Closure = { members: string[]; outsideSrc: Array<{ from: string; spec: string; line: number }>; bare: Array<{ from: string; spec: string; line: number }> };

export function runtimeClosure(graph: ReadonlyMap<string, ModuleEdge[]>, entry: string): Closure {
  const members = new Set<string>();
  const outsideSrc: Closure['outsideSrc'] = [];
  const bare: Closure['bare'] = [];
  const queue = [entry];
  while (queue.length > 0) {
    const cur = queue.shift() as string;
    if (members.has(cur)) continue;
    members.add(cur);
    for (const edge of graph.get(cur) ?? []) {
      if (edge.kind !== 'runtime') continue;
      if (!edge.spec.startsWith('.')) { bare.push({ from: cur, spec: edge.spec, line: edge.line }); continue; }
      const target = resolveSpecifier(cur, edge.spec);
      if (!target.startsWith('src/') || !graph.has(target)) { outsideSrc.push({ from: cur, spec: edge.spec, line: edge.line }); continue; }
      if (!members.has(target)) queue.push(target);
    }
  }
  return { members: [...members].sort(), outsideSrc, bare };
}

/** 规则 B：远端 Worker 运行时闭包不得引入 node:sqlite / store / ui / mcp-*，也不得把宿主脚本拖进远端包。 */
export function ruleBViolations(graph: ReadonlyMap<string, ModuleEdge[]>, sources: ReadonlyMap<string, string>, entry = REMOTE_ENTRY): string[] {
  const out: string[] = [];
  const closure = runtimeClosure(graph, entry);
  for (const member of closure.members) {
    if (member === 'src/store.ts') out.push(`${entry} 运行时闭包含 ${member}（远端 Worker 不得依赖 SQLite 存储层）`);
    if (member.startsWith('src/ui/')) out.push(`${entry} 运行时闭包含浏览器沙盘模块 ${member}`);
    if (/^src\/mcp-/.test(member)) out.push(`${entry} 运行时闭包含 MCP 控制面模块 ${member}`);
    for (const edge of graph.get(member) ?? []) {
      if (edge.kind !== 'runtime') continue;
      if (edge.spec === 'node:sqlite') out.push(`${member}:${edge.line} 远端 Worker 闭包不得运行时导入 node:sqlite`);
    }
    const source = sources.get(member) ?? '';
    const at = source.indexOf('node:sqlite');
    if (at >= 0) out.push(`${member}:${lineAt(source, at)} 远端 Worker 闭包源码出现 node:sqlite（含 typeof import / createRequire 绕行）`);
  }
  for (const hit of closure.outsideSrc) out.push(`${hit.from}:${hit.line} 远端 Worker 闭包不得运行时导入 src/ 之外的宿主模块 ${hit.spec}`);
  return out;
}

/** 规则 C：core 不反向依赖 hooks.ts 与浏览器沙盘；hooks.ts 只允许单向依赖 core。 */
export function ruleCViolations(rel: string, edges: readonly ModuleEdge[]): string[] {
  const out: string[] = [];
  for (const edge of edges) {
    if (edge.kind !== 'runtime') continue;
    const target = resolveSpecifier(rel, edge.spec);
    if (target === 'src/hooks.ts') out.push(`${rel}:${edge.line} 不得运行时导入 src/hooks.ts（只允许 hooks.ts 单向依赖 core）`);
    else if (target.startsWith('src/ui/') && !rel.startsWith('src/ui/')) out.push(`${rel}:${edge.line} 服务端模块不得运行时导入浏览器沙盘 ${target}`);
  }
  return out;
}

function countLines(text: string): number {
  return text.split(/\r?\n/).length;
}

test('parser separates type-only imports from real runtime imports', () => {
  const edges = parseModuleEdges([
    "import type { A } from './types.ts';",
    "import { type B, type C } from './mcp-bulletin.ts';",
    "import { d, type E } from './engine.ts';",
    "import fs from 'node:fs';",
    "import './side-effect.ts';",
    "export * from './star.ts';",
    "export type { F } from './types.ts';",
    "export { g } from './g.ts';",
    "const mod = await import('./dynamic.ts');",
    "const t: typeof import('node:sqlite') = null as never;",
    "const r = require('node:child_process');",
    "import{h}from'./tight.ts';",
  ].join('\n'));
  assert.deepEqual(edges.map((e) => `${e.form}:${e.kind}:${e.spec}`), [
    'import:type:./types.ts',
    'import:type:./mcp-bulletin.ts',
    'import:runtime:./engine.ts',
    'import:runtime:node:fs',
    'side-effect:runtime:./side-effect.ts',
    'export:runtime:./star.ts',
    'export:type:./types.ts',
    'export:runtime:./g.ts',
    'dynamic:runtime:./dynamic.ts',
    'dynamic:type:node:sqlite',
    'require:runtime:node:child_process',
    'import:runtime:./tight.ts',
  ]);
  assert.equal(isNodeBuiltin('node:sqlite'), true);
  assert.equal(isNodeBuiltin('fs'), true);
  assert.equal(isNodeBuiltin('@modelcontextprotocol/ext-apps'), false);
  assert.equal(resolveSpecifier('src/ui/panel.ts', '../types.ts'), 'src/types.ts');
});

test('规则 A：浏览器沙盘零 Node 内置与零服务端运行时导入，且与 scripts/build.ts 浏览器打包契约对齐', () => {
  assert.ok(UI_FILES.length >= 7, `src/ui/** 模块数异常：${UI_FILES.length}`);
  for (const rel of UI_FILES) {
    const violations = ruleAViolations(rel, GRAPH.get(rel) ?? []);
    assert.deepEqual(violations, [], violations.join('\n'));
    const source = SOURCES.get(rel) ?? '';
    assert.doesNotMatch(source, /\brequire\s*\(|\bcreateRequire\s*\(/, `${rel} 出现 CommonJS require，绕过 ESM 导入图`);
    assert.doesNotMatch(source, /\bprocess\./, `${rel} 引用 Node 全局 process，浏览器打包后不可用`);
  }
  // 面板入口的运行时闭包必须恰好覆盖 src/ui/**，既不逃逸到服务端，也不留游离模块。
  const closure = runtimeClosure(GRAPH, 'src/ui/panel.ts');
  assert.deepEqual(closure.members, UI_FILES, 'src/ui/panel.ts 运行时闭包必须恰好等于 src/ui/**');
  assert.deepEqual(closure.outsideSrc, [], '面板闭包不得逃出 src/ui/**');
  for (const hit of closure.bare) assert.equal(isNodeBuiltin(hit.spec), false, `${hit.from}:${hit.line} 面板闭包引入 Node 内置 ${hit.spec}`);
  assert.equal(RUNTIME_DEPS.length, 0, 'package.json 运行时 dependencies 必须为 0');

  const build = fs.readFileSync(path.join(root, 'scripts/build.ts'), 'utf8');
  const start = build.indexOf('async function buildPanelHtml');
  const end = build.indexOf('await buildNodeEntry(', start);
  assert.ok(start >= 0 && end > start, 'scripts/build.ts 缺少 buildPanelHtml 段');
  const panelBuild = build.slice(start, end);
  assert.match(panelBuild, /src\/ui\/panel\.ts/, '面板打包入口必须是 src/ui/panel.ts');
  assert.match(panelBuild, /platform: 'browser'/, '面板必须按 browser 平台打包');
  assert.match(panelBuild, /format: 'iife'/, '面板必须打成 iife 单文件');
  assert.doesNotMatch(panelBuild, /external:/, '浏览器打包不得声明 external，否则会放过 Node 内置导入');
  assert.match(build, /src\/remote-worker\.ts/);
  assert.match(build, /target: 'node20'/, '远端 Worker 必须按 Node 20 目标打包');
});

test('规则 A 检测器对合成违规必须报错（防假绿）', () => {
  assert.deepEqual(ruleAViolations('src/ui/fake.ts', parseModuleEdges("import fs from 'node:fs';")), ['src/ui/fake.ts:1 浏览器沙盘不得运行时导入 Node 内置模块 node:fs']);
  assert.deepEqual(ruleAViolations('src/ui/fake.ts', parseModuleEdges("import { HufuStore } from '../store.ts';")), ['src/ui/fake.ts:1 浏览器沙盘不得运行时导入服务端模块 src/store.ts']);
  assert.deepEqual(ruleAViolations('src/ui/fake.ts', parseModuleEdges("import type { Row } from '../types.ts';")), []);
  assert.deepEqual(ruleAViolations('src/ui/fake.ts', parseModuleEdges("import { x } from 'some-runtime-dep';")), ['src/ui/fake.ts:1 裸包 some-runtime-dep 未在 devDependencies 声明（运行时 dependencies 必须为 0）']);
  assert.deepEqual(ruleAViolations('src/ui/fake.ts', parseModuleEdges("import type { X } from '../engine.ts';")), ['src/ui/fake.ts:1 纯类型导入只允许 src/ui/** 与 src/types.ts / src/mcp-bulletin.ts，实际 src/engine.ts']);
});

test('规则 B：远端 Node 20 Worker 运行时闭包零 node:sqlite / store / ui / mcp-*', () => {
  const closure = runtimeClosure(GRAPH, REMOTE_ENTRY);
  assert.ok(closure.members.includes(REMOTE_ENTRY));
  for (const expected of ['src/adapter.ts', 'src/verify-gate.ts', 'src/env.ts', 'src/types.ts', 'src/runner-shared.ts']) {
    assert.ok(closure.members.includes(expected), `闭包应包含 ${expected}，实际：${closure.members.join(', ')}`);
  }
  const violations = ruleBViolations(GRAPH, SOURCES);
  assert.deepEqual(violations, [], violations.join('\n'));
  assert.equal(closure.members.includes('src/store.ts'), false);
  assert.equal(closure.members.some((m) => m.startsWith('src/ui/')), false);
  assert.equal(closure.members.some((m) => /^src\/mcp-/.test(m)), false);
  assert.deepEqual(closure.outsideSrc, []);
});

test('规则 B 检测器对合成违规必须报错（防假绿）', () => {
  const graph = new Map<string, ModuleEdge[]>([
    ['src/remote-worker.ts', parseModuleEdges("import { HufuStore } from './store.ts';\nimport { loadSqlite } from './lazy.ts';")],
    ['src/store.ts', parseModuleEdges("import { DatabaseSync } from 'node:sqlite';")],
    ['src/lazy.ts', parseModuleEdges("const m = await import('node:sqlite');")],
    ['src/ui/panel.ts', parseModuleEdges("import { boardHTML } from './views.ts';")],
  ]);
  const sources = new Map<string, string>([
    ['src/remote-worker.ts', "import { HufuStore } from './store.ts';\nimport { loadSqlite } from './lazy.ts';"],
    ['src/store.ts', "import { DatabaseSync } from 'node:sqlite';"],
    ['src/lazy.ts', "const m = await import('node:sqlite');"],
    ['src/ui/panel.ts', "import { boardHTML } from './views.ts';"],
  ]);
  const violations = ruleBViolations(graph, sources);
  assert.ok(violations.some((v) => v.includes('src/store.ts')), violations.join('\n'));
  assert.ok(violations.some((v) => v.includes('node:sqlite')), violations.join('\n'));
});

test('规则 C：core 零运行时导入 src/hooks.ts 与 src/ui/**，hooks.ts 只单向依赖 core', () => {
  for (const rel of CORE_MODULES) assert.ok(SOURCES.has(rel), `缺少核心模块 ${rel}`);
  const violations: string[] = [];
  for (const rel of SRC_FILES) violations.push(...ruleCViolations(rel, GRAPH.get(rel) ?? []));
  assert.deepEqual(violations, [], violations.join('\n'));
  // 入口聚合层确实依赖 core（证明扫描非空转）；入口之间可以互相聚合（如 mcp-server 拉起 autopilot），但 core 永不反向导入入口层。
  const hookEdges = (GRAPH.get('src/hooks.ts') ?? []).filter((e) => e.kind === 'runtime' && e.spec.startsWith('.'));
  assert.ok(hookEdges.length >= 5, `hooks.ts 应单向依赖多个 core 模块，实际 ${hookEdges.length}`);
  for (const entry of ENTRY_AGGREGATION) {
    assert.ok(SOURCES.has(entry), `缺少入口聚合模块 ${entry}`);
    const importers = SRC_FILES.filter((rel) => rel !== entry && (GRAPH.get(rel) ?? []).some((e) => e.kind === 'runtime' && resolveSpecifier(rel, e.spec) === entry));
    const fromCore = importers.filter((rel) => !ENTRY_AGGREGATION.includes(rel));
    assert.deepEqual(fromCore, [], `${entry} 只允许被入口聚合层导入，core 不得反向依赖：${fromCore.join(', ')}`);
  }
});

test('规则 C 检测器对合成违规必须报错（防假绿）', () => {
  assert.deepEqual(ruleCViolations('src/engine.ts', parseModuleEdges("import { runWatch } from './hooks.ts';")), ['src/engine.ts:1 不得运行时导入 src/hooks.ts（只允许 hooks.ts 单向依赖 core）']);
  assert.deepEqual(ruleCViolations('src/store.ts', parseModuleEdges("import { boardHTML } from './ui/views.ts';")), ['src/store.ts:1 服务端模块不得运行时导入浏览器沙盘 src/ui/views.ts']);
  assert.deepEqual(ruleCViolations('src/engine.ts', parseModuleEdges("import type { HufuStore } from './store.ts';")), []);
  assert.deepEqual(ruleCViolations('src/ui/panel.ts', parseModuleEdges("import { boardHTML } from './views.ts';")), []);
});

test('规则 D：W1 瘦身后的核心文件与新拆子模块全部 <= 650 行（防回归黄线）', () => {
  const over: string[] = [];
  for (const rel of [...SLIM_CORE_FILES, ...SLIM_SUBMODULES]) {
    const source = SOURCES.get(rel);
    assert.ok(source !== undefined, `缺少瘦身模块 ${rel}`);
    const lines = countLines(source);
    if (lines > MAX_LINES) over.push(`${rel} = ${lines} 行 > ${MAX_LINES}`);
  }
  assert.deepEqual(over, [], over.join('\n'));
  // 新拆子模块必须真的被接回主链，而不是留在仓里当死代码。
  for (const [host, sub] of [
    ['src/hooks.ts', 'src/transcript-scan.ts'], ['src/hooks.ts', 'src/session-health.ts'],
    ['src/verify-gate.ts', 'src/verify-patch.ts'], ['src/routing.ts', 'src/routing-health.ts'],
    ['src/mcp-submit.ts', 'src/submit-validate.ts'], ['src/ui/views.ts', 'src/ui/views-board.ts'],
    ['src/ui/panel.ts', 'src/ui/panel-actions.ts'],
  ] as const) {
    const wired = (GRAPH.get(host) ?? []).some((e) => resolveSpecifier(host, e.spec) === sub);
    assert.equal(wired, true, `${host} 未接回新拆子模块 ${sub}`);
  }
});
