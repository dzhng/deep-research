import { createFireworks } from '@ai-sdk/fireworks';
import { createOpenAI } from '@ai-sdk/openai';
import {
  extractReasoningMiddleware,
  LanguageModelV1,
  wrapLanguageModel,
} from 'ai';
import { getEncoding } from 'js-tiktoken';

// Providers
const openai = process.env.OPENAI_KEY
  ? createOpenAI({
      apiKey: process.env.OPENAI_KEY,
      baseURL: process.env.OPENAI_ENDPOINT || 'https://api.openai.com/v1',
    })
  : undefined;

const fireworks = process.env.FIREWORKS_KEY
  ? createFireworks({
      apiKey: process.env.FIREWORKS_KEY,
    })
  : undefined;

const customModel = process.env.CUSTOM_MODEL
  ? openai?.(process.env.CUSTOM_MODEL, {
      structuredOutputs: true,
    })
  : undefined;

// Models

const o3MiniModel = openai?.('o3-mini', {
  reasoningEffort: 'medium',
  structuredOutputs: true,
});

const deepSeekR1Model = fireworks
  ? wrapLanguageModel({
      model: fireworks(
        'accounts/fireworks/models/deepseek-r1',
      ) as LanguageModelV1,
      middleware: extractReasoningMiddleware({ tagName: 'think' }),
    })
  : undefined;

export function getModel(): LanguageModelV1 {
  if (customModel) {
    return customModel;
  }

  const model = deepSeekR1Model ?? o3MiniModel;
  if (!model) {
    throw new Error('No model found');
  }

  return model as LanguageModelV1;
}

const encoder = getEncoding('o200k_base');

// js-tiktoken's encode is quadratic on long unbroken runs (no whitespace or
// punctuation): 2,000 Chinese chars take ~4.5s and 12,000 chars do not
// finish in 12s, synchronously blocking the event loop. Break such runs
// with spaces before counting; each inserted space adds roughly one token,
// so subtract them back out. Measured exact on Chinese test strings.
export function countTokens(text: string): number {
  let inserted = 0;
  const broken = text.replace(/[^\s]{200,}/g, run => {
    const chars = Array.from(run);
    const parts: string[] = [];
    for (let i = 0; i < chars.length; i += 20) {
      parts.push(chars.slice(i, i + 20).join(''));
    }
    inserted += parts.length - 1;
    return parts.join(' ');
  });
  return Math.max(0, encoder.encode(broken).length - inserted);
}

// Exact counting is slow on large CJK text even with punctuation
// (~1.5-3s for 80-160k chars), and trimPrompt only needs density, not an
// exact count. Above this size, estimate from three samples (start,
// middle, end) so heterogeneous text is still represented.
const ExactCountLimit = 60_000;

function estimateTokens(text: string): number {
  if (text.length <= ExactCountLimit) {
    return countTokens(text);
  }
  const sampleSize = 4_000;
  const starts = [
    0,
    Math.floor(text.length / 2 - sampleSize / 2),
    text.length - sampleSize,
  ];
  let sampledTokens = 0;
  let sampledChars = 0;
  for (const start of starts) {
    let sample = text.slice(start, start + sampleSize);
    // Avoid splitting a surrogate pair at the sample edge.
    const last = sample.charCodeAt(sample.length - 1);
    if (last >= 0xd800 && last <= 0xdbff) sample = sample.slice(0, -1);
    sampledTokens += countTokens(sample);
    sampledChars += sample.length;
  }
  return Math.ceil((sampledTokens / sampledChars) * text.length);
}

// Cut at the last separator at or before `target`, if one is reasonably
// close, so trimmed text does not end mid-sentence or mid-word.
function cutAtBoundary(prompt: string, target: number): string {
  const slice = prompt.slice(0, target);
  const boundary = Math.max(
    slice.lastIndexOf('\n'),
    slice.lastIndexOf('。'),
    slice.lastIndexOf('. '),
    slice.lastIndexOf(' '),
  );
  return boundary > target * 0.8 ? slice.slice(0, boundary + 1) : slice;
}

// Trim prompt to maximum context size (in tokens).
//
// The previous implementation assumed 3 characters per token, which holds
// for English but not Chinese (~1 char/token): any long Chinese content
// collapsed to a 140-character floor, effectively destroying Chinese
// research. This version measures the actual token density of the text
// and cuts proportionally, then verifies against the budget.
export function trimPrompt(
  prompt: string,
  contextSize = Number(process.env.CONTEXT_SIZE) || 128_000,
) {
  if (!prompt) {
    return '';
  }

  const tokens = estimateTokens(prompt);
  // For large text the count is a sample estimate; only trust it to pass
  // the text through untrimmed with a safety margin.
  const passThroughLimit =
    prompt.length > ExactCountLimit ? contextSize * 0.95 : contextSize;
  if (tokens <= passThroughLimit) {
    return prompt;
  }

  // First cut from measured density, then rescale if verification shows
  // the density of the kept prefix differs from the whole text.
  let target = Math.floor((contextSize / tokens) * prompt.length * 0.98);
  for (let attempt = 0; attempt < 4; attempt++) {
    const trimmed = cutAtBoundary(prompt, Math.max(1, target));
    const trimmedTokens = estimateTokens(trimmed);
    const limit =
      trimmed.length > ExactCountLimit ? contextSize * 0.97 : contextSize;
    if (trimmedTokens <= limit) {
      return trimmed;
    }
    target = Math.floor(target * (contextSize / trimmedTokens) * 0.98);
  }
  // Density kept shifting; hard-cut to a size that fits even at
  // 2 tokens per character (worst realistic case).
  return prompt.slice(0, Math.max(1, Math.floor(contextSize / 2)));
}
