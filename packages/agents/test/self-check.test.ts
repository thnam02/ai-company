import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { matchSelfCheck } from '../src/roles.ts';

const CRITERIA = ['brief.md is one page (≤ 500 tokens) with concise product overview', 'Includes key points from the notes', "Uses the team's “house” style – no jargon"];

describe("worker self-check: the model's items are mapped onto the exact criteria", () => {
  test('a criterion copied with plain symbols, other case, spacing or a trailing full stop still counts', () => {
    // Run 5 of the M5b eval: Kai's submissions were refused four times on the "≤" criterion.
    const items = [
      { criterion: 'Brief.md is one page (<= 500 tokens)  with concise product overview.', met: true },
      { criterion: 'includes key points from the notes', met: true, note: 'all three' },
      { criterion: `Uses the team's "house" style - no jargon`, met: false },
    ];
    assert.deepEqual(matchSelfCheck(CRITERIA, items), [
      { criterion: CRITERIA[0], met: true },
      { criterion: CRITERIA[1], met: true, note: 'all three' },
      { criterion: CRITERIA[2], met: false },
    ]);
  });

  test('an exact copy always maps to itself; criteria that read alike are never guessed between', () => {
    const alike = ['Under 200 words', 'Under 200 words.', 'Uses ≤ 3 links'];
    assert.deepEqual(
      matchSelfCheck(alike, [{ criterion: 'Under 200 words', met: true }, { criterion: 'Under 200 words.', met: true }, { criterion: 'under 200 words', met: true }, { criterion: 'uses <= 3 links', met: true }]).map((s) => s.criterion),
      ['Under 200 words', 'Under 200 words.', 'under 200 words', 'Uses ≤ 3 links'],
    );
    // An exact copy wins over reading it as a number.
    assert.deepEqual(matchSelfCheck(['Has a title', '1'], [{ criterion: '1', met: true }]).map((s) => s.criterion), ['1']);
    // A long run of dots is trimmed quickly.
    const start = Date.now();
    matchSelfCheck(['a'], [{ criterion: `${'.'.repeat(50_000)}x`, met: true }]);
    assert.ok(Date.now() - start < 200);
  });

  test('a criterion named by its number counts; anything else is passed on for the engine to refuse', () => {
    assert.deepEqual(
      matchSelfCheck(CRITERIA, [{ criterion: '2', met: true }, { criterion: 'Criterion #3', met: true }, { criterion: '9', met: true }, { criterion: 'Something else', met: true }, null, 'x', { met: 'yes' }]),
      [
        { criterion: CRITERIA[1], met: true },
        { criterion: CRITERIA[2], met: true },
        { criterion: '9', met: true },
        { criterion: 'Something else', met: true },
        { criterion: '', met: false },
      ],
    );
    assert.deepEqual(matchSelfCheck(CRITERIA, 'all met'), []);
  });
});
