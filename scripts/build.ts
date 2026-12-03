import fs from 'node:fs';
import path from 'node:path';
import * as esbuild from 'esbuild';

const root = process.cwd();

function readVersion(file: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || !('version' in parsed)) return undefined;
    const version = (parsed as { version?: unknown }).version;
    return typeof version === 'string' && version ? version : undefined;
  } catch {
    return undefined;
  }
}

const pkgVersion = readVersion(path.join(root, 'package.json'));
const pluginVersion = readVersion(path.join(root, 'plugin.json'));
if (!pkgVersion || !pluginVersion || pkgVersion !== pluginVersion) {
  throw new Error(`package.json version (${pkgVersion ?? 'missing'}) and plugin.json version (${pluginVersion ?? 'missing'}) must both exist and match`);
}

const distDir = path.join(root, 'dist');
fs.mkdirSync(distDir, { recursive: true });
const versionDefine = { __HUFU_VERSION__: JSON.stringify(pkgVersion) };

async function buildNodeEntry(srcRel: string, outRel: string): Promise<void> {
  const entry = path.join(root, srcRel);
  if (!fs.existsSync(entry)) throw new Error(`missing build entry: ${srcRel}`);
  await esbuild.build({
    entryPoints: [entry],
    outfile: path.join(root, outRel),
    bundle: true,
    platform: 'node',
    target: 'node24',
    format: 'esm',
    external: ['node:*'],
    banner: { js: '#!/usr/bin/env node' },
    define: versionDefine,
    logLevel: 'silent',
  });
  console.log(`[build] built ${outRel}`);
}

async function buildPanelHtml(): Promise<void> {
  const entry = path.join(root, 'src/ui/panel.ts');
  if (!fs.existsSync(entry)) throw new Error('missing build entry: src/ui/panel.ts');
  const panelLogo = path.join(root, 'assets/logo-panel.png');
  const mainLogo = path.join(root, 'assets/logo.png');
  const logoFile = fs.existsSync(panelLogo) ? panelLogo : (fs.existsSync(mainLogo) ? mainLogo : null);
  const logoUri = logoFile ? `data:image/png;base64,${fs.readFileSync(logoFile).toString('base64')}` : '';
  const result = await esbuild.build({
    entryPoints: [entry],
    bundle: true,
    platform: 'browser',
    target: 'es2022',
    format: 'iife',
    minify: true,
    charset: 'utf8',
    define: { __HUFU_LOGO_URI__: JSON.stringify(logoUri), ...versionDefine },
    write: false,
    logLevel: 'silent',
  });
  const outFile = result.outputFiles[0];
  if (!outFile) {
    throw new Error('esbuild produced no output for src/ui/panel.ts');
  }
  const cssPath = path.join(root, 'src/ui/panel.css');
  const css = fs.existsSync(cssPath) ? fs.readFileSync(cssPath, 'utf8').replace(/<\/style/gi, '<\\/style') : '';
  const js = outFile.text.replace(/<\/script/gi, '<\\/script');
  const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Hufu</title>
${logoUri ? `<link rel="icon" type="image/png" href="${logoUri}">` : ''}
${css ? `<style>${css}</style>` : ''}
</head>
<body>
<div id="app"></div>
<script>${js}</script>
</body>
</html>
`;
  fs.writeFileSync(path.join(distDir, 'app.html'), html, 'utf8');
  console.log('[build] built dist/app.html');
}

await buildNodeEntry('src/mcp-server.ts', 'dist/mcp-server.mjs');
await buildNodeEntry('src/hooks.ts', 'dist/hooks.mjs');
await buildNodeEntry('src/local-runner.ts', 'dist/local-runner.mjs');
await buildNodeEntry('src/ssh-runner.ts', 'dist/ssh-runner.mjs');
// 远端执行机只保证 Node >= 20：压成单文件 ESM，脚本文本随 ssh payload 推送后在远端以 data: URL 模块执行，故不挂 shebang。
await esbuild.build({
  entryPoints: [path.join(root, 'src/remote-worker.ts')],
  outfile: path.join(distDir, 'remote-worker.mjs'),
  bundle: true,
  platform: 'node',
  target: 'node20',
  format: 'esm',
  minify: true,
  external: ['node:*'],
  logLevel: 'silent',
});
console.log('[build] built dist/remote-worker.mjs');
// 老环境升级后 dist 里可能还留着已退役的 Python worker，残留会让入口探测误判。
fs.rmSync(path.join(distDir, 'remote-worker.py'), { force: true });
await buildPanelHtml();
