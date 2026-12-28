import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GoPayPayment } from './services/gopay.js';

const goPay = vi.hoisted(() => {
  process.env.APP_BASE_URL = 'https://dilemma.test';
  process.env.GOPAY_GOID = '1';
  process.env.GOPAY_CLIENT_ID = 'test-client';
  process.env.GOPAY_CLIENT_SECRET = 'test-secret';
  return {
    payments: new Map<string, unknown>(),
    voided: [] as string[],
    failVoid: false,
    nextId: Date.now() * 1_000,
  };
});

vi.mock('./services/gopay.js', () => ({
  createPremiumPayment: async () => {
    const payment = {
      id: ++goPay.nextId, state: 'CREATED', amount: 200, currency: 'EUR', gw_url: 'https://gopay.test/pay',
    };
    goPay.payments.set(String(payment.id), payment);
    return payment;
  },
  getGoPayPayment: async (id: string) => goPay.payments.get(id),
  voidGoPayRecurrence: async (id: string) => {
    if (goPay.failVoid) throw new Error('GoPay is down');
    goPay.voided.push(id);
    (goPay.payments.get(id) as GoPayPayment).recurrence = { recurrence_state: 'STOPPED' };
  },
}));

const { createApp } = await import('./app.js');
const { runMigrations } = await import('./db/migrations.js');
const { pool } = await import('./db/pool.js');

const app = createApp();
const emails: string[] = [];
const players = [{ id: '1', name: 'Alice' }, { id: '2', name: 'Bob' }];

type Agent = ReturnType<typeof request.agent>;

async function newUser(): Promise<Agent> {
  const email = `payments-${Date.now()}-${Math.random().toString(16).slice(2)}@example.com`;
  emails.push(email);
  const agent = request.agent(app);
  await agent.post('/api/auth/register')
    .send({ email, password: 'integration-password', displayName: 'Payer' })
    .expect(201);
  return agent;
}

async function checkout(agent: Agent) {
  const response = await agent.post('/api/payments/gopay').expect(201);
  return { id: String(goPay.nextId), order: response.body.orderNumber as string };
}

async function notify(id: string, change: Partial<GoPayPayment>) {
  Object.assign(goPay.payments.get(id) as GoPayPayment, change);
  await request(app).get(`/api/payments/gopay/notification?id=${id}`).expect(200);
}

async function renew(parentId: string, amount = 200): Promise<string> {
  const id = String(++goPay.nextId);
  goPay.payments.set(id, { id, parent_id: parentId, state: 'PAID', amount, currency: 'EUR' });
  await notify(id, {});
  return id;
}

async function status(agent: Agent) {
  const { body } = await agent.get('/api/payments/subscription/status').expect(200);
  return body as { active: boolean; autoRenewing: boolean; premiumExpiresAt: string | null };
}

beforeAll(async () => {
  await runMigrations();
});

beforeEach(() => {
  goPay.voided.length = 0;
  goPay.failVoid = false;
});

afterAll(async () => {
  await pool.query('DELETE FROM users WHERE email = ANY($1::TEXT[])', [emails]);
  await pool.end();
});

describe('GoPay subscriptions', () => {
  it('activates Premium only after GoPay reports the payment as paid', async () => {
    const user = await newUser();
    const payment = await checkout(user);
    await notify(payment.id, { state: 'PAYMENT_METHOD_CHOSEN' });
    expect(await status(user)).toMatchObject({ active: false, autoRenewing: false });

    await notify(payment.id, { state: 'PAID' });
    expect(await status(user)).toMatchObject({ active: true, autoRenewing: true });
    await user.post('/api/games/bomb/start').send(players).expect(200);
  });

  it('credits each payment once, even when notifications arrive together', async () => {
    const user = await newUser();
    const payment = await checkout(user);
    await Promise.all([1, 2, 3].map(() => notify(payment.id, { state: 'PAID' })));
    const first = await status(user);

    const renewal = await renew(payment.id);
    const second = await status(user);
    expect(Date.parse(second.premiumExpiresAt!)).toBeGreaterThan(Date.parse(first.premiumExpiresAt!));

    await Promise.all([notify(renewal, {}), notify(renewal, {})]);
    expect(await status(user)).toEqual(second);
  });

  it('ignores a renewal with an unexpected amount', async () => {
    const user = await newUser();
    const payment = await checkout(user);
    await notify(payment.id, { state: 'PAID' });
    const before = await status(user);
    await renew(payment.id, 1);
    expect(await status(user)).toEqual(before);
  });

  it('does not grant another month when a cancelled order is checked again', async () => {
    const user = await newUser();
    const payment = await checkout(user);
    await notify(payment.id, { state: 'PAID' });
    const paid = await status(user);

    await user.post('/api/payments/subscription/cancel').expect(204);
    await user.get(`/api/payments/order/${payment.order}/status`).expect(200, { state: 'PAID' });
    await notify(payment.id, {});

    expect(await status(user)).toEqual({ ...paid, autoRenewing: false });
    await user.post('/api/payments/subscription/cancel').expect(404);
  });

  it('rejects a second checkout until the running subscription ends', async () => {
    const user = await newUser();
    const payment = await checkout(user);
    await notify(payment.id, { state: 'PAID' });
    await user.post('/api/payments/gopay').expect(409);

    // The customer cancelled directly at GoPay, so the app has not been told.
    Object.assign(goPay.payments.get(payment.id) as GoPayPayment, {
      recurrence: { recurrence_state: 'STOPPED' },
    });
    await user.post('/api/payments/gopay').expect(201);
    expect(await status(user)).toMatchObject({ active: true, autoRenewing: false });
  });

  it('stops the newer recurrence when two parallel checkouts are paid', async () => {
    const user = await newUser();
    const first = await checkout(user);
    const second = await checkout(user);
    await notify(first.id, { state: 'PAID' });
    await notify(second.id, { state: 'PAID' });
    expect(goPay.voided).toEqual([second.id]);

    await user.post('/api/payments/subscription/cancel').expect(204);
    expect(goPay.voided).toEqual([second.id, first.id]);
  });

  it('cancels every running recurrence if stopping a duplicate failed before', async () => {
    const user = await newUser();
    const first = await checkout(user);
    const second = await checkout(user);
    goPay.failVoid = true;
    await notify(first.id, { state: 'PAID' });
    await notify(second.id, { state: 'PAID' });
    await user.post('/api/payments/subscription/cancel').expect(500);
    expect(await status(user)).toMatchObject({ autoRenewing: true });

    goPay.failVoid = false;
    await user.post('/api/payments/subscription/cancel').expect(204);
    expect([...goPay.voided].sort()).toEqual([first.id, second.id].sort());
    expect(await status(user)).toMatchObject({ autoRenewing: false });
  });

  it('keeps cancellation available after an abandoned checkout', async () => {
    const user = await newUser();
    const abandoned = await checkout(user);
    const paid = await checkout(user);
    await notify(paid.id, { state: 'PAID' });
    await notify(abandoned.id, { state: 'TIMEOUTED' });
    // Make the unfinished order the most recent one, as after a lapsed renewal.
    await pool.query(
      "UPDATE payment_orders SET created_at = NOW() + INTERVAL '1 hour' WHERE order_number = $1",
      [abandoned.order],
    );
    expect(await status(user)).toMatchObject({ autoRenewing: true });
    await user.post('/api/payments/subscription/cancel').expect(204);
    expect(goPay.voided).toEqual([paid.id]);
  });

  it('removes exactly the refunded month and does so only once', async () => {
    const user = await newUser();
    const payment = await checkout(user);
    await notify(payment.id, { state: 'PAID' });
    const paid = await status(user);
    const renewal = await renew(payment.id);

    await notify(renewal, { state: 'PARTIALLY_REFUNDED' });
    expect((await status(user)).premiumExpiresAt).not.toBe(paid.premiumExpiresAt);
    await notify(renewal, { state: 'REFUNDED' });
    await notify(renewal, { state: 'REFUNDED' });
    expect((await status(user)).premiumExpiresAt).toBe(paid.premiumExpiresAt);

    await notify(payment.id, { state: 'REFUNDED' });
    expect(await status(user)).toMatchObject({ active: false });
    await user.post('/api/games/bomb/start').send(players).expect(403);
  });
});
