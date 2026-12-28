import type { PoolClient } from 'pg';
import { pool } from '../db/pool.js';
import { getGoPayPayment, voidGoPayRecurrence, type GoPayPayment } from './gopay.js';

interface PaymentOrder {
  id: number;
  user_id: number;
  amount_minor: number;
  currency: string;
  credited: boolean;
  revoked: boolean;
}

interface ActiveRecurrence {
  id: number;
  provider_payment_id: string;
}

const orderColumns = `id, user_id, amount_minor, currency,
  credited_duration IS NOT NULL AS credited, revoked_at IS NOT NULL AS revoked`;

// Checkout orders own the recurrence; monthly renewals are stored as GOPAY-* orders.
const activeRecurrenceFilter = `order_number LIKE 'DK-%'
  AND provider_payment_id IS NOT NULL
  AND credited_duration IS NOT NULL
  AND recurrence_canceled_at IS NULL`;

async function lockOrder(client: PoolClient, paymentId: string): Promise<PaymentOrder | undefined> {
  const result = await client.query<PaymentOrder>(
    `SELECT ${orderColumns} FROM payment_orders WHERE provider_payment_id = $1 FOR UPDATE`,
    [paymentId],
  );
  return result.rows[0];
}

async function findOrCreateOrder(
  client: PoolClient,
  payment: GoPayPayment,
): Promise<PaymentOrder | undefined> {
  const paymentId = String(payment.id);
  const existing = await lockOrder(client, paymentId);
  if (existing || !payment.parent_id || payment.state !== 'PAID') return existing;

  await client.query(
    `INSERT INTO payment_orders (
       user_id, order_number, provider_payment_id, amount_minor, currency, state
     )
     SELECT user_id, $2, $3, amount_minor, currency, 'PAID'
     FROM payment_orders
     WHERE provider_payment_id = $1 AND amount_minor = $4 AND currency = $5
     ON CONFLICT (provider_payment_id) DO NOTHING`,
    [String(payment.parent_id), `GOPAY-${paymentId}`, paymentId, payment.amount, payment.currency],
  );
  return lockOrder(client, paymentId);
}

async function creditMonth(client: PoolClient, order: PaymentOrder): Promise<void> {
  await client.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [order.user_id]);
  // The exact duration is stored so that a refund removes precisely what was added.
  await client.query(
    `WITH period AS (
       SELECT GREATEST(COALESCE(premium_expires_at, NOW()), NOW()) AS starts_at
       FROM users WHERE id = $1
     ), extended AS (
       UPDATE users
       SET premium = TRUE, premium_expires_at = period.starts_at + INTERVAL '1 month'
       FROM period
       WHERE users.id = $1
       RETURNING users.premium_expires_at - period.starts_at AS duration
     )
     UPDATE payment_orders
     SET credited_duration = extended.duration
     FROM extended
     WHERE payment_orders.id = $2`,
    [order.user_id, order.id],
  );
}

async function revokeMonth(client: PoolClient, order: PaymentOrder): Promise<void> {
  await client.query(
    `UPDATE users
     SET premium_expires_at = users.premium_expires_at - payment_orders.credited_duration
     FROM payment_orders
     WHERE users.id = payment_orders.user_id AND payment_orders.id = $1`,
    [order.id],
  );
  await client.query('UPDATE payment_orders SET revoked_at = NOW() WHERE id = $1', [order.id]);
}

async function recordPayment(payment: GoPayPayment): Promise<number | undefined> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const order = await findOrCreateOrder(client, payment);
    if (!order || order.amount_minor !== payment.amount || order.currency !== payment.currency) {
      await client.query('ROLLBACK');
      return undefined;
    }

    await client.query(
      `UPDATE payment_orders
       SET state = $2,
           recurrence_canceled_at = CASE
             WHEN $3 THEN COALESCE(recurrence_canceled_at, NOW())
             ELSE recurrence_canceled_at
           END,
           updated_at = NOW()
       WHERE id = $1`,
      [order.id, payment.state, payment.recurrence?.recurrence_state === 'STOPPED'],
    );
    if (payment.state === 'PAID' && !order.credited) await creditMonth(client, order);
    if (payment.state === 'REFUNDED' && order.credited && !order.revoked) await revokeMonth(client, order);
    await client.query('COMMIT');
    return order.user_id;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

async function activeRecurrences(userId: number): Promise<ActiveRecurrence[]> {
  const result = await pool.query<ActiveRecurrence>(
    `SELECT id, provider_payment_id
     FROM payment_orders
     WHERE user_id = $1 AND ${activeRecurrenceFilter}
     ORDER BY created_at, id`,
    [userId],
  );
  return result.rows;
}

async function markRecurrenceCanceled(orderId: number): Promise<void> {
  await pool.query(
    `UPDATE payment_orders
     SET recurrence_canceled_at = COALESCE(recurrence_canceled_at, NOW()), updated_at = NOW()
     WHERE id = $1`,
    [orderId],
  );
}

async function isStoppedAtGoPay(recurrence: ActiveRecurrence): Promise<boolean> {
  const payment = await getGoPayPayment(recurrence.provider_payment_id);
  return payment.recurrence?.recurrence_state === 'STOPPED';
}

async function stopRecurrence(recurrence: ActiveRecurrence): Promise<void> {
  if (!(await isStoppedAtGoPay(recurrence))) {
    await voidGoPayRecurrence(recurrence.provider_payment_id);
  }
  await markRecurrenceCanceled(recurrence.id);
}

/** Two checkouts opened in parallel can both be paid. Only the oldest one may keep renewing. */
async function stopDuplicateRecurrences(userId: number): Promise<void> {
  const [, ...duplicates] = await activeRecurrences(userId);
  for (const duplicate of duplicates) {
    try {
      await stopRecurrence(duplicate);
    } catch (error) {
      // The payment itself is already recorded. The next verified payment retries this.
      console.error(`Could not stop duplicate GoPay recurrence for order ${duplicate.id}`, error);
    }
  }
}

/** Applies a payment read from GoPay. Safe to call repeatedly for the same payment. */
export async function applyVerifiedPayment(payment: GoPayPayment): Promise<void> {
  const userId = await recordPayment(payment);
  if (userId && payment.state === 'PAID') await stopDuplicateRecurrences(userId);
}

export async function isAutoRenewing(userId: number): Promise<boolean> {
  return (await activeRecurrences(userId)).length > 0;
}

/** Asks GoPay before blocking a checkout, because a customer can also cancel outside the app. */
export async function hasRunningSubscription(userId: number): Promise<boolean> {
  let running = false;
  for (const recurrence of await activeRecurrences(userId)) {
    if (await isStoppedAtGoPay(recurrence)) await markRecurrenceCanceled(recurrence.id);
    else running = true;
  }
  return running;
}

/** Stops every running recurrence and returns how many there were. */
export async function cancelSubscriptions(userId: number): Promise<number> {
  const recurrences = await activeRecurrences(userId);
  const results = await Promise.allSettled(recurrences.map(stopRecurrence));
  const failure = results.find((result) => result.status === 'rejected');
  if (failure) throw failure.reason;
  return recurrences.length;
}
