import { describe, expect, it } from 'vitest';

import { answerOrder } from './answer-order';

describe('answerOrder', () => {
  it('takes answers that come in the order they were asked', () => {
    const order = answerOrder();
    const first = order.ask();
    const second = order.ask();
    expect(order.take(first)).toBe(true);
    expect(order.take(second)).toBe(true);
  });

  it('leaves out an answer a later one has overtaken', () => {
    const order = answerOrder();
    const first = order.ask();
    const second = order.ask();
    expect(order.take(second)).toBe(true);
    expect(order.take(first)).toBe(false);
  });

  it('leaves out what was asked before a save, not what comes after it', () => {
    const order = answerOrder();
    const before = order.ask();
    order.saved();
    const after = order.ask();
    expect(order.take(before)).toBe(false);
    expect(order.take(after)).toBe(true);
  });
});
