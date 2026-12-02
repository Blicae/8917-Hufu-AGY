import assert from 'node:assert/strict';
import test from 'node:test';
import { extractCliUsage, type CliTokenUsage } from '../src/token-ledger.ts';

const usage = (input: number | null, output: number | null, cache: number | null): CliTokenUsage => ({ input_tokens: input, output_tokens: output, cache_read_tokens: cache });
const ndjson = (rows: unknown[]): string => rows.map((row) => JSON.stringify(row)).join('\n');

test('type-less assistant messages contribute assistant text and usage; other speakers contribute neither', () => {
  const nested = extractCliUsage(ndjson([
    { message: { role: 'user', content: 'please continue' } },
    { message: { role: 'assistant', content: [{ type: 'text', text: 'let me look' }, { type: 'tool_use', id: 't1', name: 'Read', input: {} }], usage: { input_tokens: 10, output_tokens: 2 } } },
    { message: { role: 'assistant', content: [{ type: 'text', text: 'all done' }] } },
    { message: { role: 'system', content: 'hidden system note' } },
    { message: { content: 'no role at all' } },
  ]));
  assert.equal(nested.format, 'generic');
  assert.equal(nested.assistant_text, 'let me look\nall done');
  assert.deepEqual(nested.usage, usage(10, 2, null));

  // Flat shape: the role sits on the row itself, and `model` is the Gemini wording of assistant.
  const flat = extractCliUsage(ndjson([
    { role: 'assistant', content: 'top-level answer', usage: { input_tokens: 4, output_tokens: 1, cache_read_tokens: 2 } },
    { role: 'model', content: 'model wording' },
    { role: 'user', content: 'USER_TURN_MUST_NOT_LEAK' },
  ]));
  assert.equal(flat.format, 'generic');
  assert.equal(flat.assistant_text, 'top-level answer\nmodel wording');
  assert.deepEqual(flat.usage, usage(4, 1, 2));
  assert.equal(flat.assistant_text?.includes('USER_TURN_MUST_NOT_LEAK'), false);
  // Only text parts count: thinking and tool parts of an assistant message are not prose.
  const parts = extractCliUsage(JSON.stringify({ role: 'assistant', content: [{ type: 'thinking', thinking: 'hidden' }, { type: 'output_text', text: 'visible' }] }));
  assert.equal(parts.assistant_text, 'visible');
});

test('top-level output and response strings are assistant text; non-string shapes are ignored', () => {
  const got = extractCliUsage(ndjson([
    { output: 'first answer', usage: { input_tokens: 5, output_tokens: 1 } },
    { response: 'second answer' },
    { output: 42 },
    { response: { text: 'not a string' } },
    { output: [{ type: 'message', content: [{ type: 'output_text', text: 'array shape' }] }] },
  ]));
  assert.equal(got.format, 'generic');
  assert.equal(got.assistant_text, 'first answer\nsecond answer');
  assert.deepEqual(got.usage, usage(5, 1, null));

  // A reviewer that answers with a bare envelope keeps its verdict line.
  const verdict = extractCliUsage(JSON.stringify({ response: 'Reviewed the diff.\n\nVERDICT: PASS', usage: { input_tokens: 9, output_tokens: 2 } }));
  assert.equal(verdict.assistant_text, 'Reviewed the diff.\n\nVERDICT: PASS');
  assert.deepEqual(verdict.usage, usage(9, 2, null));

  // An assistant row without content parts still reads its top-level output.
  const noContent = extractCliUsage(JSON.stringify({ role: 'assistant', output: 'flat answer', usage: { input_tokens: 6, output_tokens: 3 } }));
  assert.equal(noContent.assistant_text, 'flat answer');
  assert.deepEqual(noContent.usage, usage(6, 3, null));
  // The envelope is only read on a flat assistant row, never beside a nested message; content parts always win.
  assert.equal(extractCliUsage(JSON.stringify({ message: { role: 'assistant' }, output: 'ENVELOPE_MUST_NOT_LEAK' })).assistant_text, null);
  assert.equal(extractCliUsage(JSON.stringify({ role: 'assistant', content: 'from content', output: 'ENVELOPE_MUST_NOT_LEAK' })).assistant_text, 'from content');
});

test('tool output is never read as assistant text and never counts as an event', () => {
  const toolRows = [
    { type: 'tool_result', tool_use_id: 't1', output: 'TOOL_STDOUT_MARKER' },
    { type: 'function_call_output', call_id: 'c1', output: 'TOOL_STDOUT_MARKER' },
    { role: 'tool', output: 'TOOL_STDOUT_MARKER' },
    { role: 'function', content: [{ type: 'text', text: 'TOOL_STDOUT_MARKER' }] },
    { role: 'user', output: 'TOOL_STDOUT_MARKER' },
    { role: 'system', response: 'TOOL_STDOUT_MARKER' },
    { role: 'developer', output: 'TOOL_STDOUT_MARKER' },
    { tool_call_id: 'call_1', output: 'TOOL_STDOUT_MARKER' },
    { tool_use_id: 'tu_1', output: 'TOOL_STDOUT_MARKER' },
    { role: 'assistant', tool_call_id: 'call_1', output: 'TOOL_STDOUT_MARKER' },
    { message: { role: 'assistant', tool_use_id: 'tu_1', content: 'TOOL_STDOUT_MARKER' } },
    { message: { role: 'tool', content: [{ type: 'tool_result', content: 'TOOL_STDOUT_MARKER' }] } },
    { message: { role: 'tool', output: 'TOOL_STDOUT_MARKER' } },
  ];
  for (const row of toolRows) {
    const got = extractCliUsage(JSON.stringify(row));
    assert.equal(got.assistant_text, null, JSON.stringify(row));
    assert.equal(got.usage, null, JSON.stringify(row));
    assert.equal(got.format, 'unknown', `a tool row must not count as an event: ${JSON.stringify(row)}`);
  }
  // Tagged tool rows keep their type: a typed row is never promoted either.
  assert.equal(extractCliUsage(JSON.stringify({ type: 'tool_result', output: 'TOOL_STDOUT_MARKER' })).assistant_text, null);

  // In a mixed stream the tool rows add neither prose nor events, so format detection stays with the real CLI.
  const mixed = extractCliUsage(ndjson([
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'real answer' }], usage: { input_tokens: 3, output_tokens: 1, cache_read_input_tokens: 0 } } },
    { role: 'tool', output: 'TOOL_STDOUT_MARKER' },
    { type: 'tool_result', tool_use_id: 'x', output: 'TOOL_STDOUT_MARKER' },
    { tool_call_id: 'c', output: 'TOOL_STDOUT_MARKER' },
  ]));
  assert.equal(mixed.format, 'claude');
  assert.equal(mixed.assistant_text, 'real answer');
  assert.equal(mixed.assistant_text?.includes('TOOL_STDOUT_MARKER'), false);
});

test('the generic usage-only contract and the typed Pi JSONL contract are unchanged', () => {
  const trailing = extractCliUsage('working on the task\nnot a json object {\n{"input_tokens":3,"output_tokens":1}\n');
  assert.equal(trailing.format, 'generic');
  assert.equal(trailing.assistant_text, null);
  assert.deepEqual(trailing.usage, usage(3, 1, null));

  const dirty = extractCliUsage(JSON.stringify({ usage: { input_tokens: '12', output_tokens: -3, cache_read_tokens: true } }));
  assert.equal(dirty.format, 'generic');
  assert.equal(dirty.usage, null);
  assert.equal(dirty.assistant_text, null);

  const pi = extractCliUsage(ndjson([
    { type: 'session', version: 3, id: 'sess-pi', timestamp: '2026-04-02T00:00:00.000Z', cwd: '/work' },
    { type: 'message', timestamp: '2026-04-02T00:00:01.000Z', message: { role: 'user', content: 'hi', usage: { input: 999, output: 999, cacheRead: 999 } } },
    { type: 'message', timestamp: '2026-04-02T00:00:02.000Z', message: { role: 'assistant', content: [{ type: 'text', text: 'pi says' }, { type: 'thinking', thinking: 'hidden' }], usage: { input: 20, output: 4, cacheRead: 7 } } },
  ]));
  assert.equal(pi.format, 'generic');
  assert.equal(pi.assistant_text, 'pi says');
  assert.deepEqual(pi.usage, usage(20, 4, 7));

  assert.deepEqual(extractCliUsage('hello from the tool\nVERDICT: PASS'), { usage: null, assistant_text: null, format: 'unknown' });
  assert.deepEqual(extractCliUsage(''), { usage: null, assistant_text: null, format: 'unknown' });
  // A typed row keeps its meaning: only `type: "message"` rows are messages, other types are left to their own format.
  assert.equal(extractCliUsage(JSON.stringify({ type: 'text', text: 'stream chunk' })).format, 'unknown');
  assert.equal(extractCliUsage(JSON.stringify({ type: 'error', output: 'boom' })).format, 'unknown');
});
