import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { loadConfig } from '../src/config.ts';
import { resolveDisplayTerms } from '../src/runbook.ts';

function tempWorkspace(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hufu-config-counsel-'));
  fs.mkdirSync(path.join(dir, '.git'));
  fs.mkdirSync(path.join(dir, '.hufu'));
  return dir;
}

function withUserConfig<T>(file: string, doc: Record<string, unknown> | null, fn: () => T): T {
  if (doc) fs.writeFileSync(file, JSON.stringify(doc), 'utf8');
  const prevUser = process.env.HUFU_USER_CONFIG;
  const prevOperator = process.env.HUFU_CONFIG;
  const prevProfile = process.env.HUFU_PROFILE;
  process.env.HUFU_USER_CONFIG = file;
  delete process.env.HUFU_CONFIG;
  delete process.env.HUFU_PROFILE;
  try { return fn(); }
  finally {
    if (prevUser === undefined) delete process.env.HUFU_USER_CONFIG; else process.env.HUFU_USER_CONFIG = prevUser;
    if (prevOperator === undefined) delete process.env.HUFU_CONFIG; else process.env.HUFU_CONFIG = prevOperator;
    if (prevProfile === undefined) delete process.env.HUFU_PROFILE; else process.env.HUFU_PROFILE = prevProfile;
  }
}

test('display.counsel_active is off by default', () => {
  const dir = tempWorkspace();
  try {
    withUserConfig(path.join(dir, 'user.json'), null, () => {
      assert.equal(loadConfig(dir).display?.counsel_active, false);
    });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('display.counsel_active can be enabled by the trusted user layer', () => {
  const dir = tempWorkspace();
  try {
    withUserConfig(path.join(dir, 'user.json'), { display: { counsel_active: true } }, () => {
      assert.equal(loadConfig(dir).display?.counsel_active, true);
    });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('repository config cannot enable counsel_active', () => {
  const dir = tempWorkspace();
  try {
    fs.writeFileSync(path.join(dir, '.hufu', 'config.json'), JSON.stringify({
      display: { counsel_active: true, terms: { report: '仓库战报' } },
    }), 'utf8');
    withUserConfig(path.join(dir, 'user.json'), {}, () => {
      const cfg = loadConfig(dir);
      assert.equal(cfg.display?.counsel_active, false);
      assert.equal(cfg.display?.terms?.report, '仓库战报');
      assert.ok(cfg.config_meta?.ignored_untrusted.includes('display.counsel_active'));
    });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('custom display.terms pass through the unified config', () => {
  const dir = tempWorkspace();
  try {
    withUserConfig(path.join(dir, 'user.json'), {
      display: { terms: { autopilot: '持续巡航', counsel: '随行参谋', report: ' 简报 ' } },
    }, () => {
      assert.deepEqual(loadConfig(dir).display?.terms, {
        autopilot: '持续巡航', counsel: '随行参谋', report: '简报',
      });
    });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('the default display terms use the finalized runbook vocabulary', () => {
  assert.equal(resolveDisplayTerms().autopilot, '无人值守');
  assert.equal(resolveDisplayTerms().capsules, '经验规则');
  assert.equal(resolveDisplayTerms({ autopilot: '自定义推进' }).autopilot, '自定义推进');
});

test('explicit coding_tiers and review_tiers override stale executor tier fields', () => {
  const dir = tempWorkspace();
  try {
    withUserConfig(path.join(dir, 'user.json'), {
      runner: {
        executors: { codex: { command: 'codex', coding_tier: 2, review_tier: 2 } },
        coding_tiers: { tier1: ['codex'] }, review_tiers: { tier1: ['codex'] },
      },
    }, () => {
      const spec = loadConfig(dir).runner.executors?.codex;
      assert.equal(spec?.coding_tier, 1);
      assert.equal(spec?.review_tier, 1);
    });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('config schema is valid JSON and covers the core configuration', () => {
  const schema = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'schemas', 'config.schema.json'), 'utf8')) as {
    $schema: string;
    properties: Record<string, any>;
    $defs: Record<string, any>;
  };
  assert.match(schema.$schema, /draft(?:\/2020-12\/schema|-07\/schema)/);
  for (const key of ['tracker', 'runner', 'workflow', 'routing', 'telemetry', 'display', 'budgets', 'hooks', 'gc']) {
    assert.ok(schema.properties[key], `missing root property ${key}`);
  }
  assert.ok(schema.$defs.telemetry.properties.command.examples.includes('builtin'));
  assert.equal(schema.$defs.display.properties.counsel_active.type, 'boolean');
  assert.ok(schema.$defs.displayTerms.properties.autopilot);
  assert.ok(schema.$defs.runner.properties.coding_tiers);
  assert.ok(schema.$defs.runner.properties.review_tiers);
  assert.ok(schema.$defs.runner.properties.admission);
  assert.ok(schema.$defs.executor.properties.telemetry_pool);
});
