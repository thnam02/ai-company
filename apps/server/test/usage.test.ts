import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { InMemoryEventStore, type EngineEvent } from '@ai-company/core';
import { parsePricing, priceFor, UsageTally } from '../src/usage.ts';

let seq = 0;
const ev = (type: string, over: Partial<EngineEvent> = {}): EngineEvent => ({ seq: ++seq, at: 1_000, type, ...over }) as EngineEvent;
const registered = (id: string, model: string) => ev('agent.registered', { agentId: id, data: { agent: { id, model } } });

describe('usage and cost per agent (M6)', () => {
  test('pricing: an exact model ref wins over its provider; prices are USD per million tokens', () => {
    const pricing = parsePricing({ ollama: { input: 0, output: 0 }, claude: { input: 3, output: 15 }, 'claude:claude-haiku-5-5': { input: 1, output: 5 } });
    assert.deepEqual(priceFor(pricing, 'ollama:qwen3:8b'), { input: 0, output: 0 });
    assert.deepEqual(priceFor(pricing, 'claude:claude-haiku-5-5'), { input: 1, output: 5 });
    assert.deepEqual(priceFor(pricing, 'claude:claude-opus-5-5'), { input: 3, output: 15 });
    assert.equal(priceFor(pricing, 'openai:gpt'), null);
    assert.deepEqual(parsePricing(undefined), {});
    assert.throws(() => parsePricing({ claude: { input: -1, output: 1 } }), /pricing "claude": input and output must be non-negative numbers \(USD per million tokens\)/);
    assert.throws(() => parsePricing({ claude: 3 }), /pricing "claude"/);
    assert.throws(() => parsePricing([]), /pricing must be an object/);
  });

  test('tokens and cost add up per agent, priced with the model the agent had at the time', () => {
    const pricing = parsePricing({ ollama: { input: 0, output: 0 }, claude: { input: 3, output: 15 } });
    const store = new InMemoryEventStore();
    for (const e of [
      registered('ava', 'claude:claude-opus-5-5'),
      registered('kai', 'ollama:qwen3:8b'),
      ev('goal.step', { agentId: 'ava', data: { tokens: 1_200_000, input: 1_000_000, output: 200_000 } }),
      ev('task.step', { agentId: 'kai', taskId: 't', data: { tokens: 5_000, input: 4_000, output: 1_000 } }),
      ev('agent.updated', { agentId: 'kai', data: { profile: { id: 'kai', model: 'claude:claude-sonnet-5-5' } } }),
      ev('task.usage', { agentId: 'kai', taskId: 't', data: { tokens: 2_000_000, input: 1_000_000, output: 1_000_000 } }),
      ev('tool.allowed', { agentId: 'kai', taskId: 't', data: { tool: 'files.read' } }),
    ]) store.append(e);
    const tally = new UsageTally(pricing);
    tally.catchUp(store);
    const usage = tally.snapshot();
    assert.deepEqual(usage.agents.ava, { tokens: 1_200_000, input: 1_000_000, output: 200_000, cost: 6, unpricedTokens: 0, estimated: false });
    // 4k + 1k tokens on Ollama cost nothing; the 2M on Claude after the change cost 3 + 15.
    assert.deepEqual(usage.agents.kai, { tokens: 2_005_000, input: 1_004_000, output: 1_001_000, cost: 18, unpricedTokens: 0, estimated: false });
    assert.deepEqual(usage.total, { tokens: 3_205_000, cost: 24, unpricedTokens: 0, estimated: false });

    // Catching up again only reads new events.
    store.append(ev('task.step', { agentId: 'kai', taskId: 't', data: { tokens: 1_000_000, input: 1_000_000, output: 0 } }));
    tally.catchUp(store);
    assert.equal(tally.snapshot().agents.kai.cost, 21);
  });

  test('a model with no price is counted, not guessed; a step without a split is priced at the higher rate and marked estimated', () => {
    const tally = new UsageTally(parsePricing({ claude: { input: 3, output: 15 } }));
    const store = new InMemoryEventStore();
    for (const e of [
      registered('ava', 'openai:gpt-x'),
      registered('rex', 'claude:claude-opus-5-5'),
      ev('goal.step', { agentId: 'ava', data: { tokens: 700 } }),
      ev('goal.step', { agentId: 'rex', data: { tokens: 1_000_000 } }),
      ev('goal.step', { agentId: 'ghost', data: { tokens: 10 } }),
    ]) store.append(e);
    tally.catchUp(store);
    const usage = tally.snapshot();
    assert.deepEqual(usage.agents.ava, { tokens: 700, input: 0, output: 0, cost: null, unpricedTokens: 700, estimated: false });
    assert.deepEqual(usage.agents.rex, { tokens: 1_000_000, input: 0, output: 0, cost: 15, unpricedTokens: 0, estimated: true });
    assert.deepEqual(usage.agents.ghost, { tokens: 10, input: 0, output: 0, cost: null, unpricedTokens: 10, estimated: false });
    assert.deepEqual(usage.total, { tokens: 1_000_710, cost: 15, unpricedTokens: 710, estimated: true });
  });
});
