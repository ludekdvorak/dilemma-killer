import request from 'supertest';
import { afterAll, expect, it, vi } from 'vitest';

vi.stubEnv('APP_BASE_URL', 'https://dilemma.test');
vi.stubEnv('GOPAY_GOID', '1');
vi.stubEnv('GOPAY_CLIENT_ID', 'test-client');
vi.stubEnv('GOPAY_CLIENT_SECRET', 'test-secret');
vi.stubEnv('SUPPORT_URL', 'https://ko-fi.com/example');

const { createApp } = await import('./app.js');
const { pool } = await import('./db/pool.js');
const app = createApp();
const players = [{ id: '1', name: 'Alice' }, { id: '2', name: 'Bob' }];

afterAll(async () => {
  vi.unstubAllEnvs();
  await pool.end();
});

it('locks the three premium games once GoPay is configured', async () => {
  const games = await request(app).get('/api/games').expect(200);
  expect(games.body.filter((game: { locked: boolean }) => game.locked).map((game: { id: string }) => game.id))
    .toEqual(['roulette', 'horserace', 'bomb']);
  await request(app).post('/api/games/dice/roll').send(players).expect(200);
  for (const path of ['roulette/spin', 'horserace/race', 'bomb/start']) {
    await request(app).post(`/api/games/${path}`).send(players).expect(403);
  }
});

it('publishes the configured support link', async () => {
  const response = await request(app).get('/api/config').expect(200);
  expect(response.body.supportUrl).toBe('https://ko-fi.com/example');
});

it('rejects a support link that is not HTTPS', async () => {
  vi.stubEnv('SUPPORT_URL', 'javascript:alert(1)');
  vi.resetModules();
  await expect(import('./config.js')).rejects.toThrow('Invalid environment configuration');
});
