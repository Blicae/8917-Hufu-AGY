import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const PLUGIN_FILES = [
  'plugin.json',
  'hooks.json',
  'mcp_config.json',
  'assets/logo.png',
  'rules/AGENTS.md',
  'skills/hufu-setup/SKILL.md',
  'skills/hufu-counsel/SKILL.md',
  'skills/hufu-handoff/SKILL.md',
  'dist/mcp-server.mjs',
  'dist/hooks.mjs',
  'dist/local-runner.mjs',
  'dist/ssh-runner.mjs',
  'dist/remote-worker.mjs',
  'dist/app.html',
] as const;

export const RETIRED_PLUGIN_FILES = ['dist/remote-worker.py'] as const;

export function retiredPluginFiles(dir: string): string[] {
  return RETIRED_PLUGIN_FILES.filter((rel) => fs.lstatSync(path.join(dir, rel), { throwIfNoEntry: false }) !== undefined);
}

function normForCompare(p: string): string {
  const abs = path.resolve(p);
  let real = abs;
  try {
    real = fs.realpathSync(abs);
  } catch {
    // Destination may not exist yet before install creates it.
  }
  return process.platform === 'win32' ? real.toLowerCase() : real;
}

function sha256File(filePath: string): string {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex');
}

function readVersion(root: string): string {
  const raw = JSON.parse(fs.readFileSync(path.join(root, 'plugin.json'), 'utf8')) as { version?: unknown };
  return typeof raw.version === 'string' && raw.version ? raw.version : 'unknown';
}

function parseArgs(argv: string[]): { dest: string; check: boolean } {
  let dest = process.env.HUFU_PLUGIN_DIR?.trim() || path.join(os.homedir(), '.gemini', 'config', 'plugins', 'hufu-agy');
  let check = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--check') {
      check = true;
      continue;
    }
    if (arg === '--dest') {
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) {
        throw new Error('Missing path argument after --dest');
      }
      dest = next;
      i += 1;
      continue;
    }
    if (arg && arg.startsWith('--dest=')) {
      const val = arg.slice('--dest='.length);
      if (!val) throw new Error('Missing path value in --dest=');
      dest = val;
      continue;
    }
    if (arg) {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return { dest: path.resolve(dest), check };
}

function main(): void {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const { dest, check } = parseArgs(process.argv.slice(2));

  if (normForCompare(dest) === normForCompare(root)) {
    throw new Error(`Refusing to overwrite source repository: ${dest}`);
  }

  const missing = PLUGIN_FILES.filter((rel) => !fs.existsSync(path.join(root, rel)));
  if (missing.length > 0) {
    throw new Error(`Missing build/plugin files (${missing.join(', ')}). Run "npm run build" first.`);
  }

  const version = readVersion(root);
  let mismatches = 0;

  for (const rel of PLUGIN_FILES) {
    const src = path.join(root, rel);
    const dst = path.join(dest, rel);
    if (!check) {
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      const tmp = `${dst}.tmp.${process.pid}`;
      try { fs.copyFileSync(src, tmp); fs.renameSync(tmp, dst); }
      finally { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); }
    }
    if (!fs.existsSync(dst) || sha256File(src) !== sha256File(dst)) {
      mismatches += 1;
      console.error(`[install:plugin] mismatch: ${rel}`);
    }
  }

  if (mismatches > 0) {
    throw new Error(`Verification failed: ${mismatches}/${PLUGIN_FILES.length} files differ in ${dest}`);
  }

  const retired = retiredPluginFiles(dest);
  if (check && retired.length) {
    throw new Error(`Verification failed in ${dest}: retired file present: ${retired.join(', ')}`);
  }
  for (const rel of retired) {
    const dst = path.join(dest, rel);
    const parent = path.relative(normForCompare(dest), normForCompare(path.dirname(dst)));
    if (path.isAbsolute(parent) || parent === '..' || parent.startsWith(`..${path.sep}`)) {
      throw new Error(`Refusing to remove retired file outside the plugin directory: ${rel}`);
    }
    fs.rmSync(dst, { force: true });
  }

  const mode = check ? 'check' : 'installed';
  console.log(`[install:plugin] ${mode} hufu-agy@${version} -> ${dest} (${PLUGIN_FILES.length}/${PLUGIN_FILES.length} files verified)`);
  // A hot install replaces files a running IDE still holds open: without a restart the old MCP server and panel keep serving.
  if (mode === 'installed') console.log('[install:plugin] 提示：若 IDE 正在运行旧版 MCP 或面板，请重启 MCP Server 并重开 Hufu 面板使新版生效。');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (err) {
    console.error(`[install:plugin] ${(err as Error).message}`);
    process.exit(1);
  }
}
