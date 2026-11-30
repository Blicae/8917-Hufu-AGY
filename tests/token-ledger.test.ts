import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  appendLedgerEntry, extractCliUsage, readLedgerEntries, summarizeLedger,
  type CliTokenUsage, type TokenLedgerEntry,
} from '../src/token-ledger.ts';

function usage(input: number | null, output: number | null, cache: number | null): CliTokenUsage {
  return { input_tokens: input, output_tokens: output, cache_read_tokens: cache };
}

function entry(over: Partial<TokenLedgerEntry> = {}): TokenLedgerEntry {
  return {
    ts: '2026-04-02T00:00:00.000Z',
    repo: 'acme/widgets',
    host: 'build-a',
    ticket_id: 'T-1',
    dispatch_id: 'd-1',
    role: 'impl',
    executor: 'claude',
    family: 'claude',
    model_version: 'claude-sonnet-test',
    thinking: null,
    duration_ms: 1500,
    input_tokens: null,
    output_tokens: null,
    cache_read_tokens: null,
    state: 'done',
    ...over,
  };
}

test('claude pretty JSON keeps explicit zero cache and ignores cache creation', () => {
  const raw = `{
  "type": "result",
  "subtype": "success",
  "is_error": false,
  "duration_ms": 1200,
  "num_turns": 1,
  "result": "use {braces} and \\"quotes\\"",
  "session_id": "sess-test",
  "usage": {
    "input_tokens": 15,
    "cache_creation_input_tokens": 50,
    "cache_read_input_tokens": 0,
    "output_tokens": 8
  }
}`;
  const got = extractCliUsage(raw, { cli: 'claude' });
  assert.equal(got.format, 'claude');
  assert.equal(got.assistant_text, 'use {braces} and "quotes"');
  assert.deepEqual(got.usage, usage(15, 8, 0));
});

test('claude modelUsage is a fallback snapshot and does not add cache creation', () => {
  const raw = JSON.stringify({
    type: 'result',
    result: 'from models',
    modelUsage: {
      'claude-sonnet-test': { inputTokens: 4, outputTokens: 2, cacheReadInputTokens: 1, cacheCreationInputTokens: 9 },
      'claude-haiku-test': { inputTokens: 3, outputTokens: 1, cacheReadInputTokens: 0 },
    },
  });
  const got = extractCliUsage(raw);
  assert.equal(got.format, 'claude');
  assert.equal(got.assistant_text, 'from models');
  assert.deepEqual(got.usage, usage(7, 3, 1));

  const both = JSON.stringify({
    type: 'result',
    result: 'usage wins',
    usage: { input_tokens: 2, output_tokens: 1, cache_read_input_tokens: 0 },
    modelUsage: { 'claude-sonnet-test': { inputTokens: 100, outputTokens: 100, cacheReadInputTokens: 100 } },
  });
  assert.deepEqual(extractCliUsage(both).usage, usage(2, 1, 0));
});

test('claude stream result is the session total and replaces assistant-message usage', () => {
  const lines = [
    { type: 'system', subtype: 'init', session_id: 'sess-test', model: 'claude-sonnet-test' },
    {
      type: 'assistant',
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: 'partial' }, { type: 'tool_use', name: 'Read', input: {} }],
        usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 1, cache_creation_input_tokens: 4 },
      },
    },
    {
      type: 'result', subtype: 'success', is_error: false, result: 'final answer', session_id: 'sess-test',
      usage: { input_tokens: 30, output_tokens: 12, cache_creation_input_tokens: 9, cache_read_input_tokens: 4 },
    },
  ];
  const got = extractCliUsage(lines.map((row) => JSON.stringify(row)).join('\n'));
  assert.equal(got.format, 'claude');
  assert.equal(got.assistant_text, 'final answer');
  assert.deepEqual(got.usage, usage(30, 12, 4));
});

test('claude stream without a result sums assistant turns and leaves missing cache null', () => {
  const lines = [
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'one' }], usage: { input_tokens: 10, output_tokens: 5 } } },
    { type: 'assistant', message: { role: 'assistant', content: 'two', usage: { input_tokens: 7, output_tokens: 3, cache_read_input_tokens: 2 } } },
  ];
  const got = extractCliUsage(lines.map((row) => JSON.stringify(row)).join('\r\n'));
  assert.equal(got.format, 'claude');
  assert.equal(got.assistant_text, 'one\ntwo');
  assert.deepEqual(got.usage, usage(17, 8, 2));
});

test('codex NDJSON sums turn.completed deltas and keeps agent_message text', () => {
  const lines = [
    { type: 'thread.started', thread_id: 'thread-test' },
    { type: 'turn.started' },
    { type: 'item.completed', item: { id: 'item-1', type: 'agent_message', text: 'first' } },
    { type: 'item.completed', item: { id: 'item-cmd', type: 'command_execution', command: 'npm test', aggregated_output: 'ok', exit_code: 0 } },
    { type: 'turn.completed', usage: { input_tokens: 100, cached_input_tokens: 40, output_tokens: 10, reasoning_output_tokens: 80 } },
    { type: 'item.completed', item: { id: 'item-2', type: 'agent_message', text: 'second' } },
    { type: 'turn.completed', usage: { input_tokens: 50, cached_input_tokens: null, output_tokens: 5, reasoning_output_tokens: 1 } },
    { type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 999, cached_input_tokens: 999, output_tokens: 999 } } } },
  ];
  const got = extractCliUsage(lines.map((row) => JSON.stringify(row)).join('\n'), { cli: 'codex' });
  assert.equal(got.format, 'codex');
  assert.equal(got.assistant_text, 'first\nsecond');
  assert.deepEqual(got.usage, usage(150, 15, 40));
});

test('pretty-printed codex turns sum, and token_count snapshots do not sum', () => {
  const pretty = [
    '{\n  "type": "turn.completed",\n  "usage": {"input_tokens": 4, "cached_input_tokens": 1, "output_tokens": 1}\n}',
    '{\n  "type": "turn.completed",\n  "usage": {"input_tokens": 6, "cached_input_tokens": null, "output_tokens": 1}\n}',
  ].join('\n');
  assert.deepEqual(extractCliUsage(pretty).usage, usage(10, 2, 1));

  const totals = [
    { msg: { type: 'token_count', info: { total_token_usage: { input_tokens: 10, cached_input_tokens: 1, output_tokens: 2 }, last_token_usage: { input_tokens: 10, cached_input_tokens: 1, output_tokens: 2 } } } },
    { msg: { type: 'token_count', info: { total_token_usage: { input_tokens: 12, cached_input_tokens: 4, output_tokens: 3 }, last_token_usage: { input_tokens: 5, cached_input_tokens: 0, output_tokens: 3 } } } },
  ];
  const got = extractCliUsage(totals.map((row) => JSON.stringify(row)).join('\n'));
  assert.equal(got.format, 'codex');
  assert.deepEqual(got.usage, usage(12, 3, 4));
});

test('gemini stats sum prompt, candidates and cached across models and skip thoughts', () => {
  const raw = [
    'note: tokens look like {not json',
    JSON.stringify({
      session_id: 'sess-gemini',
      response: 'gemini says hi',
      stats: {
        models: {
          'gemini-2.5-pro': { api: { totalRequests: 1, totalErrors: 0, totalLatencyMs: 10 }, tokens: { prompt: 100, candidates: 20, total: 223, cached: 5, thoughts: 100, tool: 0 } },
          'gemini-2.5-flash': { tokens: { prompt: 10, candidates: 4, total: 14, thoughts: 0, tool: 0 } },
        },
      },
    }, null, 2),
  ].join('\n');
  const got = extractCliUsage(raw, { family: 'gemini' });
  assert.equal(got.format, 'gemini');
  assert.equal(got.assistant_text, 'gemini says hi');
  assert.deepEqual(got.usage, usage(110, 24, 5));
});

test('gemini usageMetadata sums separate responses and does not treat totalTokenCount as a field', () => {
  const one = {
    candidates: [{ content: { role: 'model', parts: [{ text: 'hi' }] }, finishReason: 'STOP' }],
    usageMetadata: { promptTokenCount: 8, candidatesTokenCount: 2, totalTokenCount: 99 },
  };
  const alone = extractCliUsage(JSON.stringify(one));
  assert.equal(alone.format, 'gemini');
  assert.equal(alone.assistant_text, 'hi');
  assert.deepEqual(alone.usage, usage(8, 2, null));

  const two = [
    { candidates: [{ content: { role: 'model', parts: [{ text: 'a' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 1, cachedContentTokenCount: 4 } },
    { candidates: [{ content: { role: 'model', parts: [{ text: 'b' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 2 } },
  ];
  const got = extractCliUsage(two.map((row) => JSON.stringify(row)).join('\n'));
  assert.equal(got.assistant_text, 'a\nb');
  assert.deepEqual(got.usage, usage(13, 3, 4));
});

test('grok and OpenAI-compatible JSON map prompt and cached token details', () => {
  const grok = {
    id: 'chatcmpl-test', object: 'chat.completion', model: 'grok-test',
    choices: [{ index: 0, message: { role: 'assistant', content: 'grok reply' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 11, completion_tokens: 6, total_tokens: 999, prompt_tokens_details: { cached_tokens: 3, audio_tokens: 0 } },
  };
  const got = extractCliUsage(JSON.stringify(grok), { cli: 'grok', family: 'xai' });
  assert.equal(got.format, 'openai_compat');
  assert.equal(got.assistant_text, 'grok reply');
  assert.deepEqual(got.usage, usage(11, 6, 3));

  const responses = {
    object: 'response',
    output_text: 'SHOULD_NOT_DUP',
    output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'yo' }] }],
    usage: { input_tokens: 15, output_tokens: 3, total_tokens: 80, input_tokens_details: { cached_tokens: 6 } },
  };
  const resp = extractCliUsage(JSON.stringify(responses));
  assert.equal(resp.format, 'openai_compat');
  assert.equal(resp.assistant_text, 'yo');
  assert.deepEqual(resp.usage, usage(15, 3, 6));

  const stream = [
    { object: 'chat.completion.chunk', choices: [{ delta: { content: 'Hel' } }] },
    { object: 'chat.completion.chunk', choices: [{ delta: { content: 'lo' } }], usage: { prompt_tokens: 3, completion_tokens: 1, prompt_tokens_details: { cached_tokens: 0 } } },
  ];
  const streamed = extractCliUsage(stream.map((row) => JSON.stringify(row)).join('\n'));
  assert.equal(streamed.assistant_text, 'Hello');
  assert.deepEqual(streamed.usage, usage(3, 1, 0));

  const calls = [
    { object: 'chat.completion', choices: [{ message: { role: 'assistant', content: 'A' } }], usage: { prompt_tokens: 2, completion_tokens: 1, prompt_tokens_details: { cached_tokens: 0 } } },
    { object: 'chat.completion', choices: [{ message: { role: 'assistant', content: 'B' } }], usage: { prompt_tokens: 4, completion_tokens: 3 } },
  ];
  const summed = extractCliUsage(calls.map((row) => JSON.stringify(row)).join('\n'));
  assert.equal(summed.assistant_text, 'A\nB');
  assert.deepEqual(summed.usage, usage(6, 4, 0));
});

test('grok headless json keeps text and VERDICT and is not classified as claude', () => {
  const headless = {
    text: 'Reviewed the diff.\n\nVERDICT: PASS',
    thought: 'hidden reasoning',
    stopReason: 'end_turn',
    sessionId: 'sess-grok',
    requestId: 'req-grok',
    cwd: '/repo',
    num_turns: 2,
    usage: {
      input_tokens: 7210,
      cache_read_input_tokens: 41000,
      cache_creation_input_tokens: 120,
      output_tokens: 1893,
      reasoning_tokens: 412,
      total_tokens: 50103,
    },
    modelUsage: {
      'grok-test': { inputTokens: 9999, outputTokens: 9999, cacheReadInputTokens: 9999, cacheCreationInputTokens: 50 },
    },
  };
  const raw = ['note: not a json object {', JSON.stringify(headless, null, 2)].join('\n');
  const hinted = extractCliUsage(raw, { cli: 'grok' });
  const plain = extractCliUsage(raw);
  assert.equal(hinted.format, 'openai_compat');
  assert.equal(plain.format, 'openai_compat');
  assert.equal(hinted.assistant_text, 'Reviewed the diff.\n\nVERDICT: PASS');
  assert.equal(plain.assistant_text, hinted.assistant_text);
  assert.equal(hinted.assistant_text?.includes('hidden reasoning'), false);
  assert.deepEqual(hinted.usage, usage(7210, 1893, 41000));
  assert.deepEqual(plain.usage, hinted.usage);

  const minimal = {
    text: 'VERDICT: PASS',
    usage: { input_tokens: 9, output_tokens: 2, cache_read_input_tokens: 0, cache_creation_input_tokens: 5, reasoning_tokens: 4, total_tokens: 99 },
  };
  const mini = extractCliUsage(JSON.stringify(minimal), { cli: 'grok', family: 'xai' });
  assert.equal(mini.format, 'openai_compat');
  assert.equal(mini.assistant_text, 'VERDICT: PASS');
  assert.deepEqual(mini.usage, usage(9, 2, 0));

  const incomplete = { text: 'partial reply\nVERDICT: PASS', stopReason: 'end_turn', sessionId: 'sess-partial', usage_is_incomplete: true };
  const missing = extractCliUsage(JSON.stringify(incomplete), { cli: 'grok' });
  assert.equal(missing.format, 'openai_compat');
  assert.equal(missing.assistant_text, 'partial reply\nVERDICT: PASS');
  assert.equal(missing.usage, null);

  const modelsOnly = {
    text: 'from models',
    sessionId: 'sess-models',
    stopReason: 'end_turn',
    modelUsage: {
      'grok-test': { inputTokens: 4, outputTokens: 2, cacheReadInputTokens: 1, cacheCreationInputTokens: 9 },
      'grok-mini': { inputTokens: 3, outputTokens: 1, cacheReadInputTokens: 0 },
    },
  };
  assert.deepEqual(extractCliUsage(JSON.stringify(modelsOnly)).usage, usage(7, 3, 1));
});

test('grok streaming-json concatenates text chunks and keeps the end usage total', () => {
  const lines = [
    { type: 'thought', data: 'hidden reasoning' },
    { type: 'tool_call', toolCallId: 'call_1', toolName: 'read_file', status: 'in_progress' },
    { type: 'text', data: 'Reviewed the diff.\n\n' },
    { type: 'usage', messageId: 'resp_1', stopReason: 'end_turn', usage: { input_tokens: 100, output_tokens: 10, cache_read_input_tokens: 5, cache_creation_input_tokens: 1, reasoning_tokens: 3 } },
    { type: 'text', data: 'VERDICT: PASS' },
    {
      type: 'end', stopReason: 'end_turn', sessionId: 'sess-stream', requestId: 'req-stream', cwd: '/repo', num_turns: 2,
      usage: { input_tokens: 200, output_tokens: 20, cache_read_input_tokens: 8, cache_creation_input_tokens: 4, reasoning_tokens: 6, total_tokens: 999 },
      modelUsage: { 'grok-test': { inputTokens: 999, outputTokens: 999, cacheReadInputTokens: 999 } },
    },
  ];
  const got = extractCliUsage(lines.map((row) => JSON.stringify(row)).join('\n'), { cli: 'grok' });
  assert.equal(got.format, 'openai_compat');
  assert.equal(extractCliUsage(lines.map((row) => JSON.stringify(row)).join('\n')).format, 'openai_compat');
  assert.equal(got.assistant_text, 'Reviewed the diff.\n\nVERDICT: PASS');
  assert.equal(got.assistant_text?.includes('hidden reasoning'), false);
  assert.deepEqual(got.usage, usage(200, 20, 8));

  const turns = [
    { type: 'text', data: 'A' },
    { type: 'usage', messageId: 'resp_a', usage: { input_tokens: 10, output_tokens: 1, cache_read_input_tokens: 2 } },
    { type: 'text', data: 'B' },
    { type: 'usage', messageId: 'resp_b', usage: { input_tokens: 4, output_tokens: 1, cache_read_input_tokens: null, reasoning_tokens: 9 } },
  ];
  const summed = extractCliUsage(turns.map((row) => JSON.stringify(row)).join('\n'));
  assert.equal(summed.format, 'openai_compat');
  assert.equal(summed.assistant_text, 'AB');
  assert.deepEqual(summed.usage, usage(14, 2, 2));

  const failed = {
    type: 'error',
    message: 'interrupted before the verdict line',
    text: 'partial\nVERDICT: PASS',
    cwd: '/repo',
    usage: { input_tokens: 3, output_tokens: 1, cache_read_input_tokens: 0, reasoning_tokens: 8 },
  };
  const err = extractCliUsage(JSON.stringify(failed), { cli: 'grok' });
  assert.equal(err.format, 'openai_compat');
  assert.equal(err.assistant_text, 'partial\nVERDICT: PASS');
  assert.deepEqual(err.usage, usage(3, 1, 0));
});

test('Pi JSONL sums assistant turns and ignores user rows', () => {
  const lines = [
    { type: 'session', version: 3, id: 'sess-pi', timestamp: '2026-04-02T00:00:00.000Z', cwd: '/work' },
    { type: 'message', timestamp: '2026-04-02T00:00:01.000Z', message: { role: 'user', content: 'hi', usage: { input: 999, output: 999, cacheRead: 999 } } },
    { type: 'message', timestamp: '2026-04-02T00:00:02.000Z', message: { role: 'assistant', content: [{ type: 'text', text: 'pi says' }, { type: 'thinking', thinking: 'hidden' }], model: 'pi-test', usage: { input: 20, output: 4, cacheRead: 7, cacheWrite: 1, totalTokens: 32 } } },
    { type: 'message', timestamp: '2026-04-02T00:00:03.000Z', message: { role: 'assistant', content: [{ type: 'text', text: 'more' }], usage: { input: 5, output: 1, cacheRead: 0 } } },
  ];
  const got = extractCliUsage(lines.map((row) => JSON.stringify(row)).join('\n'), { cli: 'pi', family: 'pi' });
  assert.equal(got.format, 'generic');
  assert.equal(got.assistant_text, 'pi says\nmore');
  assert.deepEqual(got.usage, usage(25, 5, 7));
});

test('generic trailing JSON line survives prose and does not invent cache', () => {
  const raw = 'working on the task\nnot a json object {\n{"input_tokens":3,"output_tokens":1}\n';
  const got = extractCliUsage(raw);
  assert.equal(got.format, 'generic');
  assert.equal(got.assistant_text, null);
  assert.deepEqual(got.usage, usage(3, 1, null));
});

test('unconfirmed token fields stay null and a hint cannot relabel a recognized CLI', () => {
  assert.deepEqual(extractCliUsage(''), { usage: null, assistant_text: null, format: 'unknown' });
  assert.deepEqual(extractCliUsage('hello from the tool\nVERDICT: PASS'), { usage: null, assistant_text: null, format: 'unknown' });

  const allNull = extractCliUsage(JSON.stringify({ usage: { input_tokens: null, output_tokens: null, cache_read_tokens: null } }));
  assert.equal(allNull.format, 'generic');
  assert.equal(allNull.usage, null);

  const dirty = extractCliUsage(JSON.stringify({ usage: { input_tokens: '12', output_tokens: -3, cache_read_tokens: true, prompt_tokens: false } }));
  assert.equal(dirty.usage, null);

  const partial = extractCliUsage(JSON.stringify({ usage: { input_tokens: 10.9, output_tokens: Number.POSITIVE_INFINITY, cache_read_tokens: false } }));
  assert.deepEqual(partial.usage, usage(10, null, null));

  const zeros = extractCliUsage(JSON.stringify({ usage: { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0 } }));
  assert.deepEqual(zeros.usage, usage(0, 0, 0));

  const ambiguous = JSON.stringify({ usage: { input_tokens: 4, output_tokens: 1, cache_read_tokens: 2 } });
  assert.equal(extractCliUsage(ambiguous).format, 'generic');
  assert.equal(extractCliUsage(ambiguous, { cli: 'grok', family: 'xai' }).format, 'openai_compat');
  assert.deepEqual(extractCliUsage(ambiguous, { cli: 'claude', family: 'anthropic' }).usage, usage(4, 1, 2));

  const claude = JSON.stringify({ type: 'result', result: 'p', usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 1 } });
  assert.equal(extractCliUsage(claude, { cli: 'gemini', family: 'google' }).format, 'claude');
  assert.deepEqual(extractCliUsage(claude, { cli: 'gemini' }).usage, usage(1, 1, 1));
});

test('unclosed brace lines do not swallow a later JSON usage line', () => {
  const junk = '{\n'.repeat(5000);
  const line = JSON.stringify({ usage: { input_tokens: 6, output_tokens: 1, cache_read_tokens: 2 } });
  const started = Date.now();
  const got = extractCliUsage(`${junk}${line}\n`);
  assert.ok(Date.now() - started < 5000);
  assert.equal(got.format, 'generic');
  assert.deepEqual(got.usage, usage(6, 1, 2));
});

test('append-only ledger creates parents, skips corrupt lines, and aggregates across repo and host', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hufu-ledger-'));
  try {
    assert.deepEqual(readLedgerEntries(path.join(root, 'missing', 'usage-ledger.jsonl')), []);
    const file = path.join(root, 'nested', 'runs', 'usage-ledger.jsonl');
    const rows = [
      entry({ ts: '2026-04-01T00:00:00.000Z', repo: 'acme/alpha', host: 'h1', executor: 'claude', family: 'claude', dispatch_id: 'old', input_tokens: 7, output_tokens: 1, cache_read_tokens: 1 }),
      entry({ ts: '2026-04-02T00:00:00.000Z', repo: 'acme/alpha', host: 'h1', executor: 'claude', family: 'claude', dispatch_id: 'e2', input_tokens: 10, output_tokens: null, cache_read_tokens: 1 }),
      entry({ ts: '2026-04-02T01:00:00.000Z', repo: 'acme/alpha', host: 'h2', executor: 'codex', family: 'openai', dispatch_id: 'e3', model_version: null, thinking: 'low', input_tokens: 5, output_tokens: 2, cache_read_tokens: null, duration_ms: null }),
      entry({ ts: '2026-04-03T00:00:00.000Z', repo: 'acme/beta', host: 'h1', executor: 'claude', family: 'claude', dispatch_id: 'e4', input_tokens: null, output_tokens: 4, cache_read_tokens: 0 }),
      entry({ ts: '2026-04-03T02:00:00.000Z', repo: 'acme/beta', host: 'h2', executor: 'gemini', family: 'gemini', dispatch_id: 'e5', input_tokens: 7, output_tokens: 1, cache_read_tokens: 3 }),
    ];
    for (const row of rows) appendLedgerEntry(file, row);
    const first = fs.readFileSync(file, 'utf8');
    assert.equal(first.endsWith('\n'), true);
    assert.equal(first.split('\n').filter(Boolean).length, 5);
    appendLedgerEntry(file, entry({ dispatch_id: 'e6', input_tokens: 0, output_tokens: null, cache_read_tokens: null }));
    assert.equal(fs.readFileSync(file, 'utf8').startsWith(first), true);

    const seeded = `\n${JSON.stringify(rows[1])}\n{broken\n\nnot-json\n{"ts":\n${JSON.stringify({ ...rows[3], input_tokens: '5' })}\n`;
    const corruptPath = path.join(root, 'corrupt.jsonl');
    fs.writeFileSync(corruptPath, seeded, 'utf8');
    const readCorrupt = readLedgerEntries(corruptPath);
    assert.deepEqual(readCorrupt.map((row) => row.dispatch_id), ['e2', 'e4']);
    assert.equal(readCorrupt[1]?.input_tokens, null);
    assert.equal(readCorrupt[1]?.output_tokens, 4);
    assert.equal(readCorrupt[1]?.cache_read_tokens, 0);

    const read = readLedgerEntries(file);
    assert.equal(read.length, 6);
    assert.equal(read[2]?.model_version, null);
    assert.equal(read[2]?.thinking, 'low');
    assert.equal(read[2]?.duration_ms, null);
    assert.equal(read[2]?.cache_read_tokens, null);
    assert.equal(read[5]?.input_tokens, 0);

    const since = summarizeLedger(read, { sinceIso: '2026-04-02T00:00:00.000Z' });
    assert.equal(since.runs, 5);
    assert.equal(since.total_input_tokens, 22);
    assert.equal(since.total_output_tokens, 7);
    assert.equal(since.total_cache_read_tokens, 4);
    assert.deepEqual(since.by_host.h1, { runs: 2, total_input_tokens: 10, total_output_tokens: 4, total_cache_read_tokens: 1 });
    assert.deepEqual(since.by_host.h2, { runs: 2, total_input_tokens: 12, total_output_tokens: 3, total_cache_read_tokens: 3 });
    assert.deepEqual(since.by_executor.claude, { runs: 3, total_input_tokens: 10, total_output_tokens: 4, total_cache_read_tokens: 1 });
    assert.deepEqual(since.by_executor.codex, { runs: 1, total_input_tokens: 5, total_output_tokens: 2, total_cache_read_tokens: null });
    assert.deepEqual(since.by_executor.gemini, { runs: 1, total_input_tokens: 7, total_output_tokens: 1, total_cache_read_tokens: 3 });
    assert.deepEqual(since.by_repo['acme/alpha'], { runs: 2, total_input_tokens: 15, total_output_tokens: 2, total_cache_read_tokens: 1 });
    assert.deepEqual(since.by_repo['acme/beta'], { runs: 2, total_input_tokens: 7, total_output_tokens: 5, total_cache_read_tokens: 3 });

    const claudeOnly = summarizeLedger(read, { sinceIso: '2026-04-02T00:00:00.000Z', executor: 'claude' });
    assert.deepEqual({ runs: claudeOnly.runs, in: claudeOnly.total_input_tokens, out: claudeOnly.total_output_tokens, cache: claudeOnly.total_cache_read_tokens }, { runs: 3, in: 10, out: 4, cache: 1 });
    const oneHost = summarizeLedger(read, { repo: 'acme/beta', host: 'h2' });
    assert.equal(oneHost.runs, 1);
    assert.deepEqual(oneHost.by_executor.gemini?.total_input_tokens, 7);
    const none = summarizeLedger(read, { repo: 'missing/repo' });
    assert.equal(none.runs, 0);
    assert.equal(none.total_input_tokens, null);
    assert.equal(none.total_output_tokens, null);
    assert.equal(none.total_cache_read_tokens, null);
    assert.deepEqual(none.by_host, {});
    const blank = summarizeLedger([]);
    assert.equal(blank.runs, 0);
    assert.equal(blank.total_input_tokens, null);
    const onlyZero = summarizeLedger([entry({ input_tokens: 0 })]);
    assert.equal(onlyZero.runs, 1);
    assert.equal(onlyZero.total_input_tokens, 0);
    assert.equal(onlyZero.total_output_tokens, null);
    assert.equal(onlyZero.total_cache_read_tokens, null);
    const badSince = summarizeLedger(read, { sinceIso: 'not-a-date' });
    assert.equal(badSince.runs, 0);

    // 半截未换行坏行后追加新记录时，不能拼接到坏行同一行而丢记录
    const partialPath = path.join(root, 'partial.jsonl');
    fs.writeFileSync(partialPath, '{"ts":', 'utf8');
    appendLedgerEntry(partialPath, entry({ dispatch_id: 'p1', input_tokens: 10 }));
    appendLedgerEntry(partialPath, entry({ dispatch_id: 'p2', input_tokens: 10 }));
    appendLedgerEntry(partialPath, entry({ dispatch_id: 'p3', input_tokens: 10 }));
    const partialRead = readLedgerEntries(partialPath);
    assert.deepEqual(partialRead.map((row) => row.dispatch_id), ['p1', 'p2', 'p3']);
    assert.equal(summarizeLedger(partialRead).total_input_tokens, 30);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
