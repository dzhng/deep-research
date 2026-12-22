import assert from 'node:assert';
import { describe, it } from 'node:test';

import { countTokens, trimPrompt } from './providers';

const ZH_SENTENCE =
  '香港電動車充電網絡近年快速發展，政府推出多項資助計劃，鼓勵私人屋苑安裝充電設施。';

describe('trimPrompt', () => {
  it('passes through empty and short text', () => {
    assert.equal(trimPrompt('', 1000), '');
    assert.equal(trimPrompt('hello', 1000), 'hello');
  });

  it('keeps ~1000 tokens of Chinese, not the old 140-char floor', () => {
    const out = trimPrompt(ZH_SENTENCE.repeat(2000), 1000);
    assert.ok(out.length > 800, `kept only ${out.length} chars`);
    assert.ok(countTokens(out) <= 1000, `over budget: ${countTokens(out)}`);
  });

  it('keeps >20k chars of Chinese at a 25k-token content budget', () => {
    const out = trimPrompt(ZH_SENTENCE.repeat(4000), 25_000);
    assert.ok(out.length > 20_000, `kept only ${out.length} chars`);
    assert.ok(countTokens(out) <= 25_000);
  });

  it('still trims English to budget', () => {
    const out = trimPrompt('word '.repeat(60_000), 1000);
    assert.ok(out.length > 3000 && out.length <= 6000, `out=${out.length}`);
    assert.ok(countTokens(out) <= 1000);
  });

  it('does not hang on long unbroken runs (js-tiktoken quadratic case)', () => {
    const t0 = Date.now();
    const out = trimPrompt('研究'.repeat(6000), 1000);
    assert.ok(Date.now() - t0 < 5000, `took ${Date.now() - t0}ms`);
    assert.ok(out.length > 800, `kept only ${out.length} chars`);
    assert.ok(countTokens(out) <= 1000);
  });

  it('trims large Chinese text fast via sampled density', () => {
    const t0 = Date.now();
    const out = trimPrompt(ZH_SENTENCE.repeat(4000), 25_000); // 160k chars
    assert.ok(Date.now() - t0 < 1500, `took ${Date.now() - t0}ms`);
    assert.ok(out.length > 20_000);
    assert.ok(countTokens(out) <= 25_000);
  });

  it('handles heterogeneous and emoji text at sample boundaries', () => {
    const mixed = 'word '.repeat(20_000) + ZH_SENTENCE.repeat(2000) + '😀'.repeat(5000);
    const out = trimPrompt(mixed, 10_000);
    assert.ok(out.length > 0);
    assert.ok(countTokens(out) <= 10_000, `over: ${countTokens(out)}`);
  });

  it('countTokens is sane for Chinese and English', () => {
    assert.equal(countTokens('研究'.repeat(1000)), 1000);
    const en = countTokens('word '.repeat(1000));
    assert.ok(en >= 900 && en <= 1100, `en=${en}`);
  });
});
