import { randomUUID } from 'node:crypto';
import { Router } from 'express';
import { z } from 'zod';
import { requireAuth } from '../auth.js';
import { config } from '../config.js';
import { pool } from '../db/pool.js';
import { HttpError } from '../errors.js';
import { createPremiumPayment, getGoPayPayment } from '../services/gopay.js';
import {
  applyVerifiedPayment,
  cancelSubscriptions,
  hasRunningSubscription,
  isAutoRenewing,
} from '../services/subscriptions.js';

const orderSchema = z.string().min(1).max(100);
const paymentIdSchema = z.coerce.string().min(1).max(100);

interface OrderRow {
  provider_payment_id: string | null;
  state: string;
}

export const paymentsRouter = Router();

paymentsRouter.post('/gopay', requireAuth, async (request, response) => {
  if (!config.goPay.configured) {
    throw new HttpError(503, 'GoPay is not connected yet. Add your merchant credentials first.');
  }
  if (await hasRunningSubscription(request.user!.id)) {
    throw new HttpError(409, 'You already have a running subscription. Manage it in your account.');
  }
  const orderNumber = `DK-${randomUUID()}`;
  await pool.query(
    `INSERT INTO payment_orders (user_id, order_number, amount_minor, currency)
     VALUES ($1, $2, $3, $4)`,
    [
      request.user!.id,
      orderNumber,
      config.goPay.premiumAmountMinor,
      config.goPay.premiumCurrency,
    ],
  );

  try {
    const payment = await createPremiumPayment({
      orderNumber,
      email: request.user!.email,
      displayName: request.user!.displayName,
    });
    if (!payment.gw_url) throw new HttpError(502, 'GoPay did not return a checkout address');
    await pool.query(
      `UPDATE payment_orders
       SET provider_payment_id = $2, state = $3, updated_at = NOW()
       WHERE order_number = $1`,
      [orderNumber, String(payment.id), payment.state],
    );
    response.status(201).json({ checkoutUrl: payment.gw_url, orderNumber });
  } catch (error) {
    await pool.query(
      `UPDATE payment_orders
       SET state = 'ERROR', error_message = $2, updated_at = NOW()
       WHERE order_number = $1`,
      [orderNumber, error instanceof Error ? error.message : 'Unknown GoPay error'],
    );
    throw error;
  }
});

paymentsRouter.all('/gopay/notification', async (request, response) => {
  const paymentId = paymentIdSchema.parse(request.query.id ?? request.body?.id);
  await applyVerifiedPayment(await getGoPayPayment(paymentId));
  response.status(200).end();
});

paymentsRouter.get('/order/:order/status', requireAuth, async (request, response) => {
  const orderNumber = orderSchema.parse(request.params.order);
  const result = await pool.query<OrderRow>(
    `SELECT provider_payment_id, state
     FROM payment_orders
     WHERE order_number = $1 AND user_id = $2`,
    [orderNumber, request.user!.id],
  );
  const order = result.rows[0];
  if (!order) throw new HttpError(404, 'Payment not found');
  if (order.provider_payment_id && order.state !== 'PAID') {
    await applyVerifiedPayment(await getGoPayPayment(order.provider_payment_id));
  }
  const refreshed = await pool.query<{ state: string }>(
    'SELECT state FROM payment_orders WHERE order_number = $1',
    [orderNumber],
  );
  response.json({ state: refreshed.rows[0].state });
});

paymentsRouter.get('/subscription/status', requireAuth, async (request, response) => {
  response.json({
    active: request.user!.premium,
    autoRenewing: await isAutoRenewing(request.user!.id),
    premiumExpiresAt: request.user!.premiumExpiresAt?.toISOString() ?? null,
  });
});

paymentsRouter.post('/subscription/cancel', requireAuth, async (request, response) => {
  if (await cancelSubscriptions(request.user!.id) === 0) {
    throw new HttpError(404, 'No active GoPay subscription was found');
  }
  response.status(204).end();
});
