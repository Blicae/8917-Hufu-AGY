import { normalizeRepoPath, type HostHealthSnapshot, type OrchestrationSlotSpec, type TicketRecord } from './types.ts';
import type { HufuStore } from './store.ts';

/** 官方纯声明式黄金插槽：只描述并行度、审查模式、端口错峰与溢出策略，不含任何命令或脚本。 */
export const GOLDEN_SLOTS: readonly OrchestrationSlotSpec[] = [
  {
    id: 'std-feature-dual', label: '标准特性双审', summary: '常规特性开发：写集互不相交即可并行，每票双异族审查', review_mode: 'dual',
    max_parallel: 4, port_base: 3100, port_stride: 10, overflow_to_ssh: true,
    rules: ['allowed_files 必须显式声明且同波任务物理不相交', '两个审查器必须异于作者家族且彼此异族'],
  },
  {
    id: 'safe-refactor-guard', label: '安全重构守卫', summary: '重构类改动：窄写集、低并行、验证命令全量兜底', review_mode: 'dual',
    max_parallel: 2, port_base: 3400, port_stride: 5, overflow_to_ssh: false,
    rules: ['allowed_files 只允许被重构模块及其直接测试', '必须提供 verify_commands'],
  },
  {
    id: 'parallel-test-fill', label: '并行补测', summary: '补测试：高并行、单审、测试端口按任务错峰', review_mode: 'single',
    max_parallel: 6, port_base: 3200, port_stride: 7, overflow_to_ssh: true,
    rules: ['写集只允许测试文件', '每个任务独占一个测试端口'],
  },
  {
    id: 'triage-race-3x', label: '三路竞速分诊', summary: '同一诊断目标三路并行，先给出可复现结论者胜出', review_mode: 'dual',
    max_parallel: 3, port_base: 3300, port_stride: 1, overflow_to_ssh: true,
    rules: ['三路写集必须物理不相交', '只读诊断任务不得声明生产写集'],
  },
];

export function listGoldenSlots(): OrchestrationSlotSpec[] { return GOLDEN_SLOTS.map((s) => ({ ...s, rules: [...(s.rules ?? [])] })); }
export function getGoldenSlot(id: string): OrchestrationSlotSpec | null {
  const slot = GOLDEN_SLOTS.find((s) => s.id === id);
  return slot ? { ...slot, rules: [...(slot.rules ?? [])] } : null;
}

export interface SlotTask { id: string; allowed_files?: readonly string[]; depends_on?: readonly string[] }
export interface SlotWaveTask { id: string; wave: number; port: number; suggest_host: string }
export interface SlotWavePlan {
  ok: true; slot: OrchestrationSlotSpec; waves: Array<{ index: number; task_ids: string[] }>; parallel: number;
  local_zone: HostHealthSnapshot['zone'] | 'unknown'; overflow_to: string[]; tasks: SlotWaveTask[];
}
export interface SlotWaveConflict { ok: false; error: 'unknown_slot' | 'duplicate_task' | 'dep_cycle' | 'write_set_conflict'; detail: string; conflicts?: Array<[string, string]> }

/** 目标工作树的路径大小写语义（对应 git `core.ignorecase`）。缺省按本平台默认文件系统：Windows / macOS 不敏感，Linux 敏感。
 *  判错方向是安全的：把敏感盘当成不敏感只会多串行一次，反过来才会把指向同一文件的写集编进同一并行波次。 */
const defaultIgnoreCase = (): boolean => process.platform === 'win32' || process.platform === 'darwin';

/** 写集物理重叠：同路径或互为目录前缀；空写集等于全仓，和任何同波任务都重叠。路径先归一（反斜杠、尾斜杠），
 *  大小写不敏感的工作树上再折叠大小写：`src/Foo.ts` 与 `src/foo.ts` 是同一个文件。 */
export function writeSetsOverlap(a: readonly string[], b: readonly string[], ignoreCase = defaultIgnoreCase()): boolean {
  if (!a.length || !b.length) return true;
  const fold = (raw: string) => { const p = normalizeRepoPath(raw) ?? raw; return ignoreCase ? p.toLowerCase() : p; }, xs = a.map(fold), ys = b.map(fold);
  return xs.some((x) => ys.some((y) => x === y || x.startsWith(`${y}/`) || y.startsWith(`${x}/`)));
}

/** 依赖分层：有依赖的任务排到其前置任务之后；外部依赖视为已满足，成环返回 false。 */
function levelTasks(tasks: readonly SlotTask[]): Map<string, number> | null {
  const waveOf = new Map<string, number>(), byId = new Map(tasks.map((t) => [t.id, t]));
  const visit = (id: string, stack: Set<string>): boolean => {
    const known = waveOf.get(id);
    if (known !== undefined) return true;
    if (stack.has(id)) return false;
    stack.add(id);
    let level = 1;
    for (const dep of byId.get(id)!.depends_on ?? []) {
      if (!byId.has(dep)) continue;
      if (!visit(dep, stack)) return false;
      level = Math.max(level, (waveOf.get(dep) ?? 0) + 1);
    }
    stack.delete(id);
    waveOf.set(id, level);
    return true;
  };
  for (const t of tasks) if (!visit(t.id, new Set())) return null;
  return waveOf;
}

/** 把任务编译成并行波次：校验同波写集物理不相交（按 `opts.ignoreCase` 给出的目标工作树大小写语义判重）、按 `port_base + idx * port_stride` 错峰分配端口，并按本机健康区给出溢出主机建议。 */
export function compileSlotWave(slotId: string, tasks: readonly SlotTask[], opts: { health?: HostHealthSnapshot | null; sshHosts?: readonly string[]; ignoreCase?: boolean } = {}): SlotWavePlan | SlotWaveConflict {
  const slot = GOLDEN_SLOTS.find((s) => s.id === slotId);
  if (!slot) return { ok: false, error: 'unknown_slot', detail: `unknown golden slot: ${slotId}` };
  const ids = tasks.map((t) => t.id), dup = ids.find((id, i) => ids.indexOf(id) !== i);
  if (dup !== undefined) return { ok: false, error: 'duplicate_task', detail: `duplicate task id: ${dup}` };
  const waveOf = levelTasks(tasks);
  if (!waveOf) return { ok: false, error: 'dep_cycle', detail: 'dependency cycle among depends_on' };
  const ignoreCase = opts.ignoreCase ?? defaultIgnoreCase(), files = new Map(tasks.map((t) => [t.id, t.allowed_files ?? []]));
  const mates = new Map<number, string[]>();
  for (const t of tasks) { const w = waveOf.get(t.id)!; mates.set(w, [...(mates.get(w) ?? []), t.id]); }
  const conflicts: Array<[string, string]> = [];
  for (const group of mates.values()) {
    for (let i = 0; i < group.length; i += 1) for (let j = i + 1; j < group.length; j += 1) {
      if (writeSetsOverlap(files.get(group[i]!)!, files.get(group[j]!)!, ignoreCase)) conflicts.push([group[i]!, group[j]!]);
    }
  }
  if (conflicts.length) return { ok: false, error: 'write_set_conflict', detail: `allowed_files overlap within a parallel wave: ${conflicts.map(([a, b]) => `${a}×${b}`).join(', ')}`, conflicts };
  const parallel = slot.max_parallel ?? tasks.length, zone = opts.health?.zone ?? 'unknown';
  // P-04：本机黄区只留一半并发、红区清空本地，其余席位轮转溢出到可用 ssh_hosts；健康未知或插槽不允许溢出时全部留在本机。
  const localCap = zone === 'red' ? 0 : zone === 'yellow' ? Math.max(1, Math.floor(parallel / 2)) : parallel;
  const hosts = (opts.sshHosts ?? []).filter((h): h is string => typeof h === 'string' && h.trim() !== '' && h !== 'local');
  const spill = slot.overflow_to_ssh === true && (zone === 'yellow' || zone === 'red') && hosts.length > 0;
  const out: SlotWaveTask[] = tasks.map((t, idx) => {
    const wave = waveOf.get(t.id)!, seat = mates.get(wave)!.indexOf(t.id);
    return {
      id: t.id, wave, port: (slot.port_base ?? 0) + idx * (slot.port_stride ?? 1),
      suggest_host: seat < localCap || !spill ? 'local' : hosts[(seat - localCap) % hosts.length]!,
    };
  });
  return {
    ok: true, slot: { ...slot, rules: [...(slot.rules ?? [])] },
    waves: [...mates.entries()].sort((a, b) => a[0] - b[0]).map(([index, task_ids]) => ({ index, task_ids })),
    parallel, local_zone: zone, overflow_to: [...new Set(out.map((t) => t.suggest_host).filter((h) => h !== 'local'))], tasks: out,
  };
}

export const slotPortKey = (ticketId: string): string => `slot_port:${ticketId}`;
const validPort = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v > 0 && v <= 65535;

/** 派发请求里的端口字段：只有持久化过合法端口的票据才带，无端口票据不污染请求。 */
export function slotPortReq(store: Pick<HufuStore, 'getMetaJson'>, ticketId: string): { slot_port?: number } {
  const port = store.getMetaJson<number>(slotPortKey(ticketId));
  return validPort(port) ? { slot_port: port } : {};
}
/** 端口只写 `meta` 键，不动 `schema_version`；与票据落在同一事务，提交失败随之回滚。 */
export function saveSlotPort(store: Pick<HufuStore, 'setMetaJson'>, ticketId: string, port: number): void {
  if (validPort(port)) store.setMetaJson(slotPortKey(ticketId), port);
}

/** 声明式黄金插槽：校验同波写集物理不相交，把插槽规则与错峰端口合并进各票锦囊，并给回执一份编排视图。不改写声明的 host / wave。 */
export function applySlot(c: { cfg: { runner: { ssh_hosts?: Record<string, unknown> } } }, prepped: readonly { record: TicketRecord; deps: string[] }[], slotId: unknown): { err?: string; view?: Record<string, unknown>; ports?: Record<string, number> } {
  if (slotId === undefined || slotId === null || slotId === '') return {};
  const id = typeof slotId === 'string' ? slotId.trim() : '';
  const slot = id ? getGoldenSlot(id) : null;
  if (!slot) return { err: `unknown_slot: ${typeof slotId === 'string' ? slotId : slotId}` };
  const plan = compileSlotWave(slot.id, prepped.map((p) => ({ id: p.record.id, allowed_files: p.record.allowed_files ?? [], depends_on: p.deps })), { sshHosts: Object.keys(c.cfg.runner.ssh_hosts ?? {}) });
  if (!plan.ok) return { err: `${plan.error}: ${plan.detail}` };
  const ports: Record<string, number> = {};
  for (const p of prepped) {
    const port = plan.tasks.find((x) => x.id === p.record.id)!.port;
    ports[p.record.id] = port;
    p.record.tips = [p.record.tips, ...(slot.rules ?? []), `slot_port: ${port}（插槽 ${slot.id} 错峰端口，需要监听端口的验证只用它）`].filter(Boolean).join('；');
  }
  return { ports, view: { id: slot.id, label: slot.label, review_mode: slot.review_mode, max_parallel: plan.parallel, waves: plan.waves, ports, rules: slot.rules ?? [], ...(plan.overflow_to.length ? { overflow_to: plan.overflow_to } : {}) } };
}
