import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SERVER_VERSION } from './mcp-snapshot.ts';

/** 三方版本漂移自检结果：磁盘 manifest / 入口脚本 mtime ↔ 内存 MCP 进程。 */
export type McpDriftInfo = {
  stale: boolean;
  running_version: string;
  disk_version: string | null;
  mtime_changed: boolean;
  hint?: string;
};

export type McpDriftOptions = {
  /** 入口脚本路径（默认取本模块自身，捆绑后即 dist/mcp-server.mjs）。 */
  script_path?: string;
  /** 插件清单路径（默认取入口脚本上溯的 ../plugin.json，绝不信任业务 cwd）。 */
  manifest_path?: string;
  /** 启动时记录的入口脚本 mtimeMs（默认取模块加载时的快照）。 */
  baseline_mtime_ms?: number | null;
  /** 内存中的 MCP 版本（默认取 SERVER_VERSION）。 */
  running_version?: string;
  /** 缓存窗口，默认 5000ms。 */
  cache_ms?: number;
  /** 注入时钟，便于测试缓存过期。 */
  now?: number;
};

/** 变更类工具：一旦检测到漂移必须刹车，避免旧版进程写入新版语义的数据。 */
export const MCP_WRITE_TOOLS = new Set([
  'hufu_submit_ticket', 'hufu_submit_wave', 'hufu_answer_card', 'hufu_stop_ticket', 'hufu_stop_all',
  'hufu_reconcile', 'hufu_close_ticket', 'hufu_gc_prune', 'hufu_set_campaign',
  'hufu_append_input', 'hufu_bind_mr',
]);

export const MCP_DRIFT_RELOAD_HINT = '请在 Customizations 中关闭并重新开启 hufu-agy 重载后再操作';

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const MANIFEST_PATH = path.resolve(path.dirname(SCRIPT_PATH), '..', 'plugin.json');
const CACHE_MS = 5000;

function statMtimeMs(target: string): number | null {
  try { return fs.statSync(target).mtimeMs; } catch { return null; }
}

function readManifestVersion(target: string): string | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(target, 'utf8')) as { version?: unknown };
    return typeof parsed.version === 'string' && parsed.version.trim() ? parsed.version.trim() : null;
  } catch { return null; }
}

// 启动时快照：入口脚本 mtime 与内存 SERVER_VERSION，此后不再随磁盘变化。
const STARTUP_MTIME_MS = statMtimeMs(SCRIPT_PATH);

const cache = new Map<string, { at: number; manifestMtime: number | null; info: McpDriftInfo }>();

/**
 * 只读检查磁盘清单版本与入口脚本 mtime 是否已偏离当前内存进程。
 * 缺文件 / 坏 JSON 一律安全降级为 disk_version=null，不抛错、不阻断只读链路。
 */
export function detectMcpDrift(opts: McpDriftOptions = {}): McpDriftInfo {
  const scriptPath = opts.script_path ?? SCRIPT_PATH;
  const manifestPath = opts.manifest_path ?? MANIFEST_PATH;
  const baseline = opts.baseline_mtime_ms === undefined ? STARTUP_MTIME_MS : opts.baseline_mtime_ms;
  const running = opts.running_version ?? SERVER_VERSION;
  const now = opts.now ?? Date.now();
  const ttl = opts.cache_ms ?? CACHE_MS;
  const key = `${scriptPath}|${manifestPath}|${baseline}|${running}`;
  const hit = cache.get(key);
  // 注入 now 的单测钉死纯 TTL（5 秒内不读盘）。真实时钟只 stat plugin.json 的 mtimeMs：
  // 未变则命中缓存，hufu_ui_poll 不重复 parse；变了立刻重读，避免看板在 5 秒内漏报漂移。
  if (hit && now - hit.at < ttl && (opts.now !== undefined || statMtimeMs(manifestPath) === hit.manifestMtime)) return hit.info;

  const manifestMtime = statMtimeMs(manifestPath);
  const diskVersion = readManifestVersion(manifestPath);
  const current = statMtimeMs(scriptPath);
  const mtimeChanged = baseline !== null && current !== null && current !== baseline;
  const versionChanged = diskVersion !== null && diskVersion !== running;
  const stale = versionChanged || mtimeChanged;
  const info: McpDriftInfo = {
    stale,
    running_version: running,
    disk_version: diskVersion,
    mtime_changed: mtimeChanged,
    ...(stale ? { hint: MCP_DRIFT_RELOAD_HINT } : {}),
  };
  if (cache.size > 32) cache.clear();
  cache.set(key, { at: now, manifestMtime, info });
  return info;
}

/** 写入门禁的固定文案：与面板提示同源，便于用户直接照做。 */
export function mcpDriftReloadText(info: McpDriftInfo): string {
  return `reload_required: 插件磁盘已更新至 ${info.disk_version ?? 'unknown'}，当前 MCP 进程仍为 ${info.running_version}，请在 Customizations 中关闭并重新开启 hufu-agy 重载后再操作`;
}

/** 变更类工具的写入门禁：漂移且未显式放行时返回拦截文案，否则返回 null。 */
export function mcpDriftGate(toolName: string, info: McpDriftInfo, opts: { allow_stale?: boolean } = {}): string | null {
  if (!MCP_WRITE_TOOLS.has(toolName)) return null;
  if (!info.stale) return null;
  const allow = opts.allow_stale ?? process.env.HUFU_ALLOW_STALE_MCP === '1';
  if (allow) return null;
  return mcpDriftReloadText(info);
}
