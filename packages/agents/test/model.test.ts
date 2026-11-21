import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { contextUse, type ChatRequest } from '../src/model.ts';

const request = (chars: number, numCtx?: number): ChatRequest => ({
  model: 'm',
  messages: [{ role: 'user', content: 'x'.repeat(chars) }],
  ...(numCtx ? { options: { numCtx } } : {}),
});
const counted = (inputTokens: number) => ({ inputTokens, outputTokens: 1 });

describe('context use: is a prompt likely truncated?', () => {
  test('a prompt that fits, counted about as sent, is not truncated', () => {
    const use = contextUse(request(7_000, 4_096), counted(1_900));
    assert.deepEqual(use, { promptChars: 7_000, sentTokens: 2_000, numCtx: 4_096, truncated: false });
  });

  test('a prompt larger than num_ctx is truncated, whatever the count says', () => {
    assert.equal(contextUse(request(20_000, 4_096), counted(5_000)).truncated, true);
  });

  test('a count far below what was sent means the provider cut it (Ollama reports about num_ctx/2)', () => {
    // An ~80k-character prompt at num_ctx 4096 came back counted as 2050 in a probe.
    assert.equal(contextUse(request(12_000, 4_096), counted(2_050)).truncated, true);
    // Short prompts are not judged by ratio: templates and tokenizers vary too much.
    assert.equal(contextUse(request(2_000, 4_096), counted(200)).truncated, false);
  });

  test('without num_ctx or real counts there is nothing to compare', () => {
    assert.equal(contextUse(request(100_000), counted(10)).truncated, false);
    assert.equal(contextUse(request(12_000, 4_096), { inputTokens: 10, outputTokens: 1, estimated: true }).truncated, false);
  });

  test("earlier tool calls' arguments count toward the prompt", () => {
    // Run 5 of the M5b eval: a 1.6 KB brief written with files_write was replayed every turn, uncounted.
    const call = { id: 'c1', name: 'files_write', arguments: { path: 'brief.md', content: 'x'.repeat(3_500) } };
    const r: ChatRequest = { model: 'm', messages: [{ role: 'user', content: 'go' }, { role: 'assistant', content: '', toolCalls: [call] }], options: { numCtx: 4_096 } };
    const use = contextUse(r, counted(1_000));
    assert.equal(use.promptChars, 2 + JSON.stringify([call]).length);
    assert.ok(use.sentTokens > 1_000);
  });

  test('tools and the output schema count toward the prompt', () => {
    const r: ChatRequest = { ...request(10), tools: [{ name: 't', description: 'd', parameters: { type: 'object' } }], format: { type: 'object' } };
    assert.equal(contextUse(r, counted(5)).promptChars, 10 + JSON.stringify(r.tools).length + JSON.stringify(r.format).length);
  });
});
