import { Router, type Request } from 'express';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import type { GameId } from '../../shared/contracts.js';
import { config } from '../config.js';
import { pool } from '../db/pool.js';
import { HttpError } from '../errors.js';
import { drawCard, isGameLocked, listGames, raceHorses, rollDice, spinRoulette, spinSlots, spinWheel, startBomb } from '../services/games.js';
import { playersSchema } from '../validation.js';

const gameActionLimiter = rateLimit({
  windowMs: 60_000,
  limit: 120,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  keyGenerator: (request) => request.user
    ? `user:${request.user.id}`
    : `ip:${ipKeyGenerator(request.ip ?? 'unknown')}`,
  message: { message: 'Too many game actions. Please wait a moment.' },
});

async function recordPlay(userId: number | undefined, gameId: GameId, playerCount: number): Promise<void> {
  if (!userId) return;
  await pool.query(
    `INSERT INTO game_plays (user_id, game_id, player_count)
     VALUES ($1, $2, $3)`,
    [userId, gameId, playerCount],
  );
}

// Premium games are locked only while there is a way to buy Premium.
function hasFullAccess(request: Request): boolean {
  return !config.goPay.configured || (request.user?.premium ?? false);
}

function requireUnlocked(gameId: GameId, request: Request): void {
  if (isGameLocked(gameId, hasFullAccess(request))) {
    throw new HttpError(403, 'Premium is required for this game');
  }
}

export const gamesRouter = Router();

gamesRouter.get('/', (request, response) => {
  response.json(listGames(hasFullAccess(request)));
});

gamesRouter.post('/dice/roll', gameActionLimiter, async (request, response) => {
  requireUnlocked('dice', request);
  const players = playersSchema.parse(request.body);
  const result = rollDice(players);
  await recordPlay(request.user?.id, 'dice', players.length);
  response.json(result);
});

gamesRouter.post('/cards/draw', gameActionLimiter, async (request, response) => {
  requireUnlocked('cards', request);
  const players = playersSchema.parse(request.body);
  const result = drawCard(players);
  await recordPlay(request.user?.id, 'cards', players.length);
  response.json(result);
});

gamesRouter.post('/slots/spin', gameActionLimiter, async (request, response) => {
  requireUnlocked('slots', request);
  const players = playersSchema.parse(request.body);
  const result = spinSlots(players);
  await recordPlay(request.user?.id, 'slots', players.length);
  response.json(result);
});

gamesRouter.post('/roulette/spin', gameActionLimiter, async (request, response) => {
  requireUnlocked('roulette', request);
  const players = playersSchema.parse(request.body);
  const result = spinRoulette(players);
  await recordPlay(request.user?.id, 'roulette', players.length);
  response.json(result);
});

gamesRouter.post('/horserace/race', gameActionLimiter, async (request, response) => {
  requireUnlocked('horserace', request);
  const players = playersSchema.parse(request.body);
  const result = raceHorses(players);
  await recordPlay(request.user?.id, 'horserace', players.length);
  response.json(result);
});

gamesRouter.post('/bomb/start', gameActionLimiter, async (request, response) => {
  requireUnlocked('bomb', request);
  const players = playersSchema.parse(request.body);
  const result = startBomb(players);
  await recordPlay(request.user?.id, 'bomb', players.length);
  response.json(result);
});

export const wheelRouter = Router();

wheelRouter.post('/spin', gameActionLimiter, async (request, response) => {
  requireUnlocked('wheel', request);
  const players = playersSchema.parse(request.body);
  const result = spinWheel(players);
  await recordPlay(request.user?.id, 'wheel', players.length);
  response.json(result);
});
