import assert from 'node:assert/strict';
import fs from 'node:fs';
import { builtinModules } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

/**
 * 运行边界静态门禁：用 TypeScript 编译器 AST（不是正则）识别 src 下全部 .ts 的真实运行时导入边，
 * 把三层运行边界固化成会红的契约：
 *   A 浏览器沙盘（src/ui/**）零 Node 内置、零服务端运行时导入；
 *   B 远端 Node 20 Worker（src/remote-worker.ts 运行时闭包）零 node:sqlite / store / ui / mcp-*；
 *   C core 不反向依赖 hooks.ts 与 src/ui/**（只允许 hooks.ts 单向依赖 core）；
 *   D W1 瘦身后的 6 个核心文件与 7 个新拆子模块全部 <= 650 行，防回归黄线。
 *
 * 为什么必须用 AST：正则只看得到引号字面量，会漏掉 import 语句里夹带块注释的写法、以及无替换模板
 * 字面量的动态导入这类真实运行时边；又会把注释与字符串里的导入文本、以及会被擦除的 import type
 * 与类型位置的 typeof import(...) 误判成违规。AST 还能对带插值的动态导入、createRequire /
 * getBuiltinModule 绕行 fail-closed，而不是静默放过——远端包一旦被拖进 node:sqlite，
 * Node 20 Worker 会直接启动失败。
 */

const root = fileURLToPath(new URL('..', import.meta.url));

type EdgeKind = 'runtime' | 'type' | 'unresolved';
type EdgeForm = 'import' | 'export' | 'side-effect' | 'dynamic' | 'require' | 'create-require';
type ModuleEdge = { spec: string | null; kind: EdgeKind; form: EdgeForm; line: number };

const BUILTIN_SET = new Set<string>(builtinModules);
/** 能在静态导入图之外加载内置模块的入口：出现即 fail-closed，不猜它有没有真的加载 node:sqlite。 */
const OPAQUE_LOADERS = ['createRequire', 'getBuiltinModule'] as const;
/** 浏览器沙盘里不允许出现的 Node 值引用（require / process / 模块加载器）。 */
const NODE_GLOBALS = ['require', 'process', 'createRequire', 'getBuiltinModule'] as const;

function literalText(node: ts.Node | undefined): string | null {
  if (!node) return null;
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  return null;
}

function parseSource(text: string, fileName: string): ts.SourceFile {
  return ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
}

function lineOf(sf: ts.SourceFile, node: ts.Node): number {
  return sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
}

function isRequireCallee(callee: ts.Expression): boolean {
  if (ts.isIdentifier(callee)) return callee.text === 'require';
  return ts.isPropertyAccessExpression(callee) && callee.name.text === 'require';
}

/** createRequire(import.meta.url)('node:sqlite') 这类“加载器返回值立刻调用”的形态。 */
function isCreateRequireResult(callee: ts.Expression): boolean {
  if (!ts.isCallExpression(callee)) return false;
  const inner = callee.expression;
  if (ts.isIdentifier(inner)) return inner.text === 'createRequire';
  return ts.isPropertyAccessExpression(inner) && inner.name.text === 'createRequire';
}

/**
 * 抽取一个模块的全部导入边。kind 语义：
 *   runtime    编译后仍然存在，必须计入运行时闭包；
 *   type       编译期擦除（import type / 全 type 具名导入 / 类型位置的 typeof import(...)）；
 *   unresolved 运行时边但目标无法静态解析（带插值的模板字面量、非字面量表达式），调用方必须 fail-closed。
 */
export function parseModuleEdges(text: string, fileName = 'module.ts'): ModuleEdge[] {
  const sf = parseSource(text, fileName);
  const edges: ModuleEdge[] = [];
  const push = (spec: string | null, typeOnly: boolean, form: EdgeForm, node: ts.Node): void => {
    edges.push({ spec, kind: spec === null ? 'unresolved' : typeOnly ? 'type' : 'runtime', form, line: lineOf(sf, node) });
  };
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node)) {
      const spec = literalText(node.moduleSpecifier);
      const clause = node.importClause;
      if (!clause) push(spec, false, 'side-effect', node);
      else {
        const named = clause.namedBindings;
        const allTypeNamed = !!named && ts.isNamedImports(named) && named.elements.length > 0 && named.elements.every((el) => el.isTypeOnly);
        push(spec, clause.isTypeOnly || (!clause.name && allTypeNamed), 'import', node);
      }
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier) {
      const spec = literalText(node.moduleSpecifier);
      const clause = node.exportClause;
      const allTypeNamed = !!clause && ts.isNamedExports(clause) && clause.elements.length > 0 && clause.elements.every((el) => el.isTypeOnly);
      push(spec, node.isTypeOnly || allTypeNamed, 'export', node);
    } else if (ts.isImportEqualsDeclaration(node)) {
      const ref = node.moduleReference;
      if (ts.isExternalModuleReference(ref)) push(literalText(ref.expression), node.isTypeOnly, 'require', node);
    } else if (ts.isImportTypeNode(node)) {
      const arg = node.argument;
      const spec = ts.isLiteralTypeNode(arg) ? literalText(arg.literal) : null;
      edges.push({ spec, kind: spec === null ? 'unresolved' : 'type', form: 'dynamic', line: lineOf(sf, node) });
    } else if (ts.isCallExpression(node)) {
      const callee = node.expression;
      const arg = node.arguments[0];
      if (callee.kind === ts.SyntaxKind.ImportKeyword) push(literalText(arg), false, 'dynamic', node);
      else if (isRequireCallee(callee)) push(literalText(arg), false, 'require', node);
      else if (isCreateRequireResult(callee)) push(literalText(arg), false, 'create-require', node);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return edges.sort((a, b) => a.line - b.line);
}

/**
 * 找值位置上的指定标识符（跳过类型位置与声明名）。
 * 全局成员名会命中；模块加载器的成员引用也会命中，防止经命名空间取出后再调用。
 * import { createRequire as cr } 按导入名命中，避免别名绕开检查。
 */
export function findValueIdentifiers(text: string, names: readonly string[], fileName = 'module.ts'): Array<{ name: string; line: number }> {
  const sf = parseSource(text, fileName);
  const wanted = new Set<string>(names);
  const hits: Array<{ name: string; line: number }> = [];
  const visit = (node: ts.Node): void => {
    if (ts.isImportSpecifier(node)) {
      const imported = node.propertyName ?? node.name;
      const clause = node.parent.parent;
      const typeOnly = node.isTypeOnly || (ts.isImportClause(clause) && clause.isTypeOnly);
      if (!typeOnly && wanted.has(imported.text)) hits.push({ name: imported.text, line: lineOf(sf, node) });
      return;
    }
    if (ts.isTypeNode(node)) return;
    if (ts.isElementAccessExpression(node)) {
      const name = literalText(node.argumentExpression);
      if (name !== null && wanted.has(name) && OPAQUE_LOADERS.some((loader) => loader === name)) {
        hits.push({ name, line: lineOf(sf, node.argumentExpression) });
      }
    }
    if (ts.isIdentifier(node) && wanted.has(node.text)) {
      const parent = node.parent;
      const isMember = !!parent && ts.isPropertyAccessExpression(parent) && parent.name === node;
      const isGlobalMember = isMember && !!parent && ts.isPropertyAccessExpression(parent) && ts.isIdentifier(parent.expression)
        && (parent.expression.text === 'globalThis' || parent.expression.text === 'global');
      const isLoaderMember = isMember && OPAQUE_LOADERS.some((loader) => loader === node.text);
      const isDeclName = !!parent && 'name' in parent && (parent as { name?: ts.Node }).name === node;
      if (isGlobalMember || isLoaderMember || (!isMember && !isDeclName)) hits.push({ name: node.text, line: lineOf(sf, node) });
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return hits;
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
const GRAPH = new Map<string, ModuleEdge[]>(SRC_FILES.map((rel) => [rel, parseModuleEdges(SOURCES.get(rel) ?? '', rel)]));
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
    if (edge.kind === 'unresolved' || edge.spec === null) {
      out.push(`${rel}:${edge.line} 浏览器沙盘含无法静态解析的 ${edge.form}，边界无法证明`);
      continue;
    }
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
      if (edge.kind !== 'runtime' || edge.spec === null) continue;
      if (!edge.spec.startsWith('.')) { bare.push({ from: cur, spec: edge.spec, line: edge.line }); continue; }
      const target = resolveSpecifier(cur, edge.spec);
      if (!target.startsWith('src/') || !graph.has(target)) { outsideSrc.push({ from: cur, spec: edge.spec, line: edge.line }); continue; }
      if (!members.has(target)) queue.push(target);
    }
  }
  return { members: [...members].sort(), outsideSrc, bare };
}

/**
 * 规则 B：远端 Worker 运行时闭包不得引入 node:sqlite / store / ui / mcp-*，也不得把宿主脚本或裸包拖进远端包。
 * 类型位置的 node:sqlite（import type / typeof import）被擦除，不算违规；无法静态解析的动态导入与
 * createRequire / getBuiltinModule 一律 fail-closed。
 */
export function ruleBViolations(graph: ReadonlyMap<string, ModuleEdge[]>, sources: ReadonlyMap<string, string>, entry = REMOTE_ENTRY): string[] {
  const out: string[] = [];
  const closure = runtimeClosure(graph, entry);
  for (const member of closure.members) {
    if (member === 'src/store.ts') out.push(`${entry} 运行时闭包含 ${member}（远端 Worker 不得依赖 SQLite 存储层）`);
    if (member.startsWith('src/ui/')) out.push(`${entry} 运行时闭包含浏览器沙盘模块 ${member}`);
    if (/^src\/mcp-/.test(member)) out.push(`${entry} 运行时闭包含 MCP 控制面模块 ${member}`);
    for (const edge of graph.get(member) ?? []) {
      if (edge.kind === 'unresolved' || edge.spec === null) {
        out.push(`${member}:${edge.line} 远端 Worker 闭包含无法静态解析的 ${edge.form}，边界无法证明`);
        continue;
      }
      if (edge.kind !== 'runtime') continue;
      if (edge.spec === 'node:sqlite') out.push(`${member}:${edge.line} 远端 Worker 闭包不得运行时导入 node:sqlite（${edge.form}）`);
      else if (!edge.spec.startsWith('.') && !isNodeBuiltin(edge.spec)) out.push(`${member}:${edge.line} 远端 Worker 闭包不得运行时导入裸包 ${edge.spec}（远端无 node_modules）`);
    }
    for (const hit of findValueIdentifiers(sources.get(member) ?? '', OPAQUE_LOADERS, member)) {
      out.push(`${member}:${hit.line} 远端 Worker 闭包引用 ${hit.name}，可绕开静态导入图加载 node:sqlite`);
    }
  }
  for (const hit of closure.outsideSrc) out.push(`${hit.from}:${hit.line} 远端 Worker 闭包不得运行时导入 src/ 之外的宿主模块 ${hit.spec}`);
  return out;
}

/** 规则 C：core 不反向依赖 hooks.ts 与浏览器沙盘；hooks.ts 只允许单向依赖 core。 */
export function ruleCViolations(rel: string, edges: readonly ModuleEdge[]): string[] {
  const out: string[] = [];
  const isCore = CORE_MODULES.includes(rel);
  for (const edge of edges) {
    if (edge.kind === 'unresolved' || edge.spec === null) {
      if (isCore) out.push(`${rel}:${edge.line} 核心模块含无法静态解析的 ${edge.form}，无法证明未反向依赖 hooks.ts / src/ui/**`);
      continue;
    }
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

const shape = (edges: readonly ModuleEdge[]): string[] => edges.map((e) => `${e.form}:${e.kind}:${e.spec ?? '<unresolved>'}`);

test('parser：AST 精确区分类型边、运行时边与无法解析边，且不被注释与字符串骗过', () => {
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
    'const tpl = await import(`./template.ts`);',
    'const dyn = await import(`./${name}.ts`);',
    "const t: typeof import('node:sqlite') = null as never;",
    "const r = require('node:child_process');",
    "import{h}from'./tight.ts';",
    "import /* 说明 */ { runWatch } from './hooks.ts';",
    "// import { fake } from './commented.ts';",
    "const s = \"import { fake2 } from './string.ts'\";",
  ].join('\n'));
  assert.deepEqual(shape(edges), [
    'import:type:./types.ts',
    'import:type:./mcp-bulletin.ts',
    'import:runtime:./engine.ts',
    'import:runtime:node:fs',
    'side-effect:runtime:./side-effect.ts',
    'export:runtime:./star.ts',
    'export:type:./types.ts',
    'export:runtime:./g.ts',
    'dynamic:runtime:./dynamic.ts',
    'dynamic:runtime:./template.ts',
    'dynamic:unresolved:<unresolved>',
    'dynamic:type:node:sqlite',
    'require:runtime:node:child_process',
    'import:runtime:./tight.ts',
    'import:runtime:./hooks.ts',
  ]);
  assert.deepEqual(shape(parseModuleEdges("const db = createRequire(import.meta.url)('node:sqlite');")), ['create-require:runtime:node:sqlite']);
  assert.deepEqual(shape(parseModuleEdges("import x = require('./legacy.ts');")), ['require:runtime:./legacy.ts']);
  assert.equal(isNodeBuiltin('node:sqlite'), true);
  assert.equal(isNodeBuiltin('fs'), true);
  assert.equal(isNodeBuiltin('@modelcontextprotocol/ext-apps'), false);
  assert.equal(resolveSpecifier('src/ui/panel.ts', '../types.ts'), 'src/types.ts');
});

test('value identifier 扫描：只命中值位置，跳过注释、普通字符串、类型位置与普通 process 成员名', () => {
  assert.deepEqual(findValueIdentifiers("const req = createRequire(import.meta.url);\nconst db = req('node:sqlite');", OPAQUE_LOADERS), [{ name: 'createRequire', line: 1 }]);
  assert.deepEqual(findValueIdentifiers("import type { DatabaseSync } from 'node:sqlite';\ntype T = typeof import('node:sqlite');", OPAQUE_LOADERS), []);
  assert.deepEqual(findValueIdentifiers("// createRequire(import.meta.url)\nconst s = 'createRequire';", OPAQUE_LOADERS), []);
  assert.deepEqual(findValueIdentifiers("import { createRequire as cr } from 'node:module';", OPAQUE_LOADERS), [{ name: 'createRequire', line: 1 }]);
  assert.deepEqual(findValueIdentifiers("import type { createRequire } from 'node:module';", OPAQUE_LOADERS), []);
  assert.deepEqual(findValueIdentifiers('globalThis.process.exit(1);', ['process']), [{ name: 'process', line: 1 }]);
  assert.deepEqual(findValueIdentifiers('const o = { process: 1 };\no.process;', ['process']), []);
});

test('规则 A：浏览器沙盘零 Node 内置与零服务端运行时导入，且与 scripts/build.ts 浏览器打包契约对齐', () => {
  assert.ok(UI_FILES.length >= 7, `src/ui/** 模块数异常：${UI_FILES.length}`);
  for (const rel of UI_FILES) {
    const violations = ruleAViolations(rel, GRAPH.get(rel) ?? []);
    assert.deepEqual(violations, [], violations.join('\n'));
    const hits = findValueIdentifiers(SOURCES.get(rel) ?? '', NODE_GLOBALS, rel);
    assert.deepEqual(hits, [], `${rel} 出现 Node 值引用：${hits.map((h) => `${h.name}@${h.line}`).join(', ')}`);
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
  // 无替换模板字面量的动态导入同样必须命中；带插值的无法解析边必须 fail-closed。
  assert.deepEqual(ruleAViolations('src/ui/fake.ts', parseModuleEdges('const m = await import(`../store.ts`);')), ['src/ui/fake.ts:1 浏览器沙盘不得运行时导入服务端模块 src/store.ts']);
  assert.deepEqual(ruleAViolations('src/ui/fake.ts', parseModuleEdges('const m = await import(`../${name}.ts`);')), ['src/ui/fake.ts:1 浏览器沙盘含无法静态解析的 dynamic，边界无法证明']);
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

test('规则 B 拦截远端依赖中的成员加载器', () => {
  const sources = new Map([
    [REMOTE_ENTRY, "import './loader.ts';"],
    ['src/loader.ts', [
      "import * as mod from 'node:module';",
      'const load = mod.createRequire(import.meta.url);',
      "load('node:sqlite');",
      "process.getBuiltinModule('node:sqlite');",
      "const loadByKey = mod['createRequire'](import.meta.url);",
      "loadByKey('node:sqlite');",
      "process[`getBuiltinModule`]('node:sqlite');",
      'type Factory = typeof mod.createRequire;',
      'type BuiltinLoader = typeof process.getBuiltinModule;',
      "// process.getBuiltinModule('node:sqlite');",
      'const example = "mod.createRequire(import.meta.url)";',
    ].join('\n')],
  ]);
  const graph = new Map([...sources].map(([rel, source]) => [rel, parseModuleEdges(source, rel)]));
  assert.deepEqual(ruleBViolations(graph, sources), [
    'src/loader.ts:2 远端 Worker 闭包引用 createRequire，可绕开静态导入图加载 node:sqlite',
    'src/loader.ts:4 远端 Worker 闭包引用 getBuiltinModule，可绕开静态导入图加载 node:sqlite',
    'src/loader.ts:5 远端 Worker 闭包引用 createRequire，可绕开静态导入图加载 node:sqlite',
    'src/loader.ts:7 远端 Worker 闭包引用 getBuiltinModule，可绕开静态导入图加载 node:sqlite',
  ]);
});

test('规则 B 检测器对合成违规必须报错（含模板字面量动态导入与 createRequire 绕行），且不误报被擦除的类型边', () => {
  const texts = new Map<string, string>([
    ['src/remote-worker.ts', [
      "import { HufuStore } from './store.ts';",
      "import { lazy } from './lazy.ts';",
      "import { typesOnly } from './types-only.ts';",
      "import { bypass } from './bypass.ts';",
      "import { bare } from './bare.ts';",
      'const dyn = await import(`./${name}.ts`);',
    ].join('\n')],
    ['src/store.ts', "import { DatabaseSync } from 'node:sqlite';"],
    ['src/lazy.ts', "const m = await import('node:sqlite');"],
    ['src/types-only.ts', "import type { DatabaseSync } from 'node:sqlite';\ntype T = typeof import('node:sqlite');\nexport const typesOnly = 1;"],
    ['src/bypass.ts', "import { createRequire } from 'node:module';\nconst req = createRequire(import.meta.url);\nexport const bypass = req('node:sqlite');"],
    ['src/bare.ts', "import { x } from 'left-pad';\nexport const bare = x;"],
  ]);
  const graph = new Map<string, ModuleEdge[]>([...texts].map(([rel, text]) => [rel, parseModuleEdges(text, rel)]));
  const violations = ruleBViolations(graph, texts);
  const joined = violations.join('\n');
  assert.ok(violations.some((v) => v.includes('src/store.ts')), joined);
  assert.ok(violations.some((v) => v.includes('src/lazy.ts') && v.includes('node:sqlite')), joined);
  assert.ok(violations.some((v) => v.includes('无法静态解析')), joined);
  assert.ok(violations.some((v) => v.includes('src/bypass.ts') && v.includes('createRequire')), joined);
  assert.ok(violations.some((v) => v.includes('left-pad')), joined);
  // import type / typeof import 的 node:sqlite 会被擦除，绝不能判违规。
  assert.equal(violations.some((v) => v.includes('src/types-only.ts')), false, joined);
  // 无替换模板字面量是可解析的运行时边，必须把 store.ts 拉进闭包。
  const tplGraph = new Map<string, ModuleEdge[]>([
    ['src/remote-worker.ts', parseModuleEdges('const m = await import(`./store.ts`);')],
    ['src/store.ts', parseModuleEdges("import { DatabaseSync } from 'node:sqlite';")],
  ]);
  assert.ok(ruleBViolations(tplGraph, new Map()).some((v) => v.includes('src/store.ts')), '模板字面量动态导入必须计入运行时闭包');
});

test('规则 C：core 零运行时导入 src/hooks.ts 与 src/ui/**，hooks.ts 只单向依赖 core', () => {
  for (const rel of CORE_MODULES) assert.ok(SOURCES.has(rel), `缺少核心模块 ${rel}`);
  const violations: string[] = [];
  for (const rel of SRC_FILES) violations.push(...ruleCViolations(rel, GRAPH.get(rel) ?? []));
  assert.deepEqual(violations, [], violations.join('\n'));
  // 入口聚合层确实依赖 core（证明扫描非空转）；入口之间可以互相聚合（如 mcp-server 拉起 autopilot），但 core 永不反向导入入口层。
  const hookEdges = (GRAPH.get('src/hooks.ts') ?? []).filter((e) => e.kind === 'runtime' && (e.spec ?? '').startsWith('.'));
  assert.ok(hookEdges.length >= 5, `hooks.ts 应单向依赖多个 core 模块，实际 ${hookEdges.length}`);
  for (const entry of ENTRY_AGGREGATION) {
    assert.ok(SOURCES.has(entry), `缺少入口聚合模块 ${entry}`);
    const importers = SRC_FILES.filter((rel) => rel !== entry && (GRAPH.get(rel) ?? []).some((e) => e.kind === 'runtime' && e.spec !== null && resolveSpecifier(rel, e.spec) === entry));
    const fromCore = importers.filter((rel) => !ENTRY_AGGREGATION.includes(rel));
    assert.deepEqual(fromCore, [], `${entry} 只允许被入口聚合层导入，core 不得反向依赖：${fromCore.join(', ')}`);
  }
});

test('规则 C 检测器对合成违规必须报错（防假绿，且不被注释与字符串误报）', () => {
  assert.deepEqual(ruleCViolations('src/engine.ts', parseModuleEdges("import /* 说明 */ { runWatch } from './hooks.ts';")), ['src/engine.ts:1 不得运行时导入 src/hooks.ts（只允许 hooks.ts 单向依赖 core）']);
  assert.deepEqual(ruleCViolations('src/engine.ts', parseModuleEdges("// import { runWatch } from './hooks.ts';\nconst s = \"from './hooks.ts'\";")), []);
  assert.deepEqual(ruleCViolations('src/store.ts', parseModuleEdges("import { boardHTML } from './ui/views.ts';")), ['src/store.ts:1 服务端模块不得运行时导入浏览器沙盘 src/ui/views.ts']);
  assert.deepEqual(ruleCViolations('src/engine.ts', parseModuleEdges("import type { HufuStore } from './store.ts';")), []);
  assert.deepEqual(ruleCViolations('src/ui/panel.ts', parseModuleEdges("import { boardHTML } from './views.ts';")), []);
  assert.deepEqual(ruleCViolations('src/engine.ts', parseModuleEdges('const m = await import(`./${name}.ts`);')), ['src/engine.ts:1 核心模块含无法静态解析的 dynamic，无法证明未反向依赖 hooks.ts / src/ui/**']);
  // 非核心模块的 data: URL 动态导入（ssh-runner 远端引导）不纳入规则 C。
  assert.deepEqual(ruleCViolations('src/ssh-runner.ts', parseModuleEdges("import('data:text/javascript;base64,' + b64);")), []);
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
    const wired = (GRAPH.get(host) ?? []).some((e) => e.spec !== null && resolveSpecifier(host, e.spec) === sub);
    assert.equal(wired, true, `${host} 未接回新拆子模块 ${sub}`);
  }
});
