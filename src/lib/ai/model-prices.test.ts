import { describe, expect, it } from 'vitest';

import {
  estimateCallMicros,
  estimateOpenRouterCallMicros,
  modelPrice,
  UNPRICED_CALL_MICROS,
  usageMicros,
} from './model-prices';

describe('DeepSeek prices (390)', () => {
  it('are the peak list prices, input as a cache miss', () => {
    expect(modelPrice('deepseek-flash')).toEqual({ input: 0.3, output: 1.2 });
    expect(modelPrice('deepseek-v4-pro')).toEqual({
      input: 1.32,
      output: 3.96,
    });
  });

  it('count a finished call by its usage', () => {
    // 1M in + 1M out at $0.30 + $1.20 = $1.50 = 1,500,000 micros.
    expect(
      usageMicros('deepseek-flash', {
        promptTokens: 1_000_000,
        completionTokens: 1_000_000,
        totalTokens: 2_000_000,
      })
    ).toBe(1_500_000);
    expect(
      usageMicros('deepseek-v4-pro', {
        promptTokens: 1000,
        completionTokens: 1000,
        totalTokens: 2000,
      })
    ).toBe(5280);
  });

  it('reserve by size, not the unpriced floor', () => {
    expect(estimateCallMicros('deepseek-flash', 3000, 1024)).toBe(
      Math.ceil(1000 * 0.3 + 1024 * 1.2)
    );
    expect(estimateCallMicros('deepseek-flash', 3000, 1024)).not.toBe(
      UNPRICED_CALL_MICROS
    );
  });
});

describe('OpenRouter ids (418)', () => {
  it('are priced by the name after the vendor', () => {
    expect(modelPrice('deepseek/deepseek-v4-pro')).toEqual(
      modelPrice('deepseek-v4-pro')
    );
    expect(modelPrice('deepseek/deepseek-v4-pro')).not.toBeNull();
    expect(modelPrice('moonshotai/kimi-k2.6')).toBeNull();
  });

  it('reserve the dearest price for a model the table does not know', () => {
    expect(estimateOpenRouterCallMicros('moonshotai/kimi-k2.6', 3, 100)).toBe(
      10 + 100 * 50
    );
    expect(
      estimateOpenRouterCallMicros('deepseek/deepseek-v4-pro', 3, 100)
    ).toBe(estimateCallMicros('deepseek-v4-pro', 3, 100));
  });
});
