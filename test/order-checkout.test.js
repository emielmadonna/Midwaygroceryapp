import test from 'node:test';
import assert from 'node:assert/strict';

import { createSquareOrder } from '../src/lib/order-checkout.js';

test('web store orders let Square apply each item\'s taxes, like the register', async () => {
  let body;
  const order = await createSquareOrder({
    items: [{ variationId: 'VAR_CHIPS', quantity: 2 }],
    orderCode: 'MWO-TEST',
    env: { accessToken: 'token', locationId: 'location', environment: 'production', nodeEnv: 'production' },
    fetchImpl: async (_url, options) => {
      body = JSON.parse(options.body);
      return { ok: true, json: async () => ({ order: { id: 'o-1', total_money: { amount: 542, currency: 'USD' } } }) };
    },
  });

  assert.deepEqual(body.order.pricing_options, { auto_apply_taxes: true });
  assert.equal(body.order.line_items[0].base_price_money, undefined);
  // The amount charged is Square's total (price + Square tax), not a local sum.
  assert.equal(order.amountCents, 542);
});
