import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { getEncoding } from 'js-tiktoken';

import { trimPrompt } from './providers';

describe('trimPrompt', () => {
  it('respects a small token budget for a token-dense prompt', () => {
    const prompt = '[]{}'.repeat(100);
    const contextSize = 20;
    const trimmed = trimPrompt(prompt, contextSize);

    assert.ok(getEncoding('o200k_base').encode(trimmed).length <= contextSize);
    assert.ok(trimmed.length > 0 && prompt.startsWith(trimmed));
  });

  it('backs off when the token budget ends inside a Unicode character', () => {
    assert.equal(trimPrompt('A💻', 2), 'A');
  });
});
