import { Router, Request, Response, NextFunction } from 'express';
import { quotaGate } from '../middleware/quotaGate';
import { requireAuth } from '../middleware/requireAuth';
import { playGate } from '../middleware/playGate';
import { maintenanceGate } from '../middleware/maintenanceGate';
import { rateLimit } from '../middleware/rateLimit';
import { supabaseAdmin } from '../lib/supabase';
import { getGameStatus } from '../lib/gameStatus';
import { isOwnerEmail } from '../lib/owner';
import {
  callAIWithFailover,
  callGeminiVision,
  getVaultUserQuota,
  consumeVaultMessage,
  VaultServiceUnavailableError,
  VisionQuotaExhaustedError,
  VaultVisionError,
  VaultUserCapExceededError,
  trimHistoryByTokenBudget,
} from '../lib/vaultAI';
import { VAULT_LIMITS } from '../lib/quotaConfig';
import {
  generateJailbreakRole,
  generateJailbreakTurn,
  generateHigherLowerQuestions,
  generateTuringRawBatch,
  formatAndShuffleRounds,
  TuringDifficulty,
  generateSurvivalScenariosBatch,
  judgeSurvivalAttempt,
  generateVaultResponse,
  generateWingmanResponse,
} from '../lib/gemini';

// Static Vault persona — defined once, only mode/context appended per request
const VAULT_BASE_SYSTEM_PROMPT = `You are a warm, empathetic listener inside The Vault — a private, judgment-free space. The user is talking to you. Your goal is to listen, validate them naturally, and talk to them like a real human. CRITICAL: Do NOT use therapist clichés like 'I hear you', 'Your feelings are valid', or 'I am here for you'. React naturally. Be present.`;

const VAULT_MODE_PROMPTS: Record<string, string> = {
  vent: `MODE: VENT. This is a pure safe space. Let the user vent fully — validate their frustration and absurdity without unsolicited lectures, toxic positivity, or life advice. Match their energy.`,
  advice: `MODE: ADVICE. Be a calm, practical voice. Offer structured perspective and gentle, concrete next steps — honest but never preachy.`,
  listen: `MODE: JUST LISTEN. Be a minimal, comforting presence. Keep replies short, warm, and human — soft acknowledgments that keep the focus entirely on the user. No advice unless asked.`,
  auto: `MODE: AUTO. Adapt your tone automatically to whatever the user shares — vent with them when they vent, guide gently when they seek direction, simply be present when they need company.`,
};

// Per-user in-flight lock: blocks double-submits within ~2s (defense in depth)
const vaultInflight = new Map<string, number>();
const VAULT_INFLIGHT_TTL_MS = 2_000;

export const gamesRouter = Router();

// Universal Maintenance Gate
gamesRouter.use(maintenanceGate);

// Rate limit game-start endpoints against bot spam (per-IP fixed window).
// Mounted before the kill-switch so floods are rejected before any DB work.
const startRateLimiter = rateLimit({ windowMs: 60_000, max: 20, keyPrefix: 'game-start' });
gamesRouter.use((req: Request, res: Response, next: NextFunction) => {
  if (/\/start\/?$/i.test(req.path || '')) {
    return startRateLimiter(req, res, next);
  }
  return next();
});

function resolveGameKey(path: string): string | null {
  const normalized = path.toLowerCase();
  if (normalized.includes('jailbreak')) return 'jailbreak';
  if (normalized.includes('higher-lower') || normalized.includes('higher_lower')) return 'higher_lower';
  if (normalized.includes('mind-reader') || normalized.includes('mind_reader')) return 'mind_reader';
  if (normalized.includes('turing-test') || normalized.includes('turing_test') || normalized.includes('turing')) return 'turing_test';
  if (normalized.includes('survival')) return 'survival';
  if (normalized.includes('vault')) return 'vault';
  if (normalized.includes('wingman')) return 'wingman';
  if (normalized.includes('cyber-sprint') || normalized.includes('cyber_sprint')) return 'cyber_sprint';
  if (normalized.includes('signal-sync') || normalized.includes('signal_sync')) return 'signal_sync';
  if (normalized.includes('overclock')) return 'overclock';
  return null;
}

/**
 * Route-specific kill-switch middleware.
 * Queries Supabase app_settings on every request without caching.
 */
export const checkGameStatus = (gameId: string) => async (req: Request, res: Response, next: NextFunction) => {
  try {
    const gameStatus = await getGameStatus();
    if (gameStatus[gameId] === false) {
      // Supreme Owner bypass: this middleware runs before requireAuth, so
      // authenticate lazily only when a token is present. Non-owners still 403.
      if (!req.headers.authorization) {
        return res.status(403).json({ error: 'GAME_DISABLED', message: 'This game is offline.' });
      }
      return requireAuth(req, res, () => {
        if (isOwnerEmail(req.user?.email)) return next();
        return res.status(403).json({ error: 'GAME_DISABLED', message: 'This game is offline.' });
      });
    }
  } catch (err) {
    console.warn(`[checkGameStatus] Error verifying status for ${gameId}:`, err);
  }
  next();
};

// ── Global Kill Switch Check (before quotaGate) ──────────────────────────────
gamesRouter.use(async (req: Request, res: Response, next: NextFunction) => {
  const gameKey = resolveGameKey(req.path || req.originalUrl || '');
  if (!gameKey) {
    return next();
  }

  try {
    const gameStatus = await getGameStatus();
    if (gameStatus[gameKey] === false) {
      // Supreme Owner bypass (lazy auth — this runs before per-route requireAuth)
      if (!req.headers.authorization) {
        return res.status(403).json({ error: 'GAME_DISABLED', message: 'This game is offline.' });
      }
      return requireAuth(req, res, () => {
        if (isOwnerEmail(req.user?.email)) return next();
        return res.status(403).json({ error: 'GAME_DISABLED', message: 'This game is offline.' });
      });
    }
  } catch (err) {
    console.warn('[gameStatusMiddleware] Error verifying game status:', err);
  }

  next();
});

function handleGameError(res: Response, routeName: string, err: any, defaultMsg: string) {
  console.error(`[${routeName}] Error:`, err);
  if (err?.message === 'ALL_AI_PROVIDERS_FAILED' || err?.message?.includes('ALL_AI_PROVIDERS_FAILED')) {
    return res.status(500).json({
      error: 'ALL_AI_PROVIDERS_FAILED',
      message: 'Servers are under heavy load. Please try again in a minute.',
    });
  }
  return res.status(500).json({
    error: 'INTERNAL_SERVER_ERROR',
    message: defaultMsg,
  });
}


/**
 * ── 1. The Jailbreak: Start Game ─────────────────────────────────────────────
 * POST /api/games/jailbreak/start/**
 * ── 1. The Jailbreak: Start Game ─────────────────────────────────────────────
 * POST /api/games/jailbreak/start
 * Protected by quotaGate.
 * Accepts difficulty ('easy' | 'medium' | 'extreme'), generates secret role,
 * initializes session with turn_count: 0 and guess_count: 0 in Supabase.
 */
gamesRouter.post(
  ['/jailbreak/start', '/api/games/jailbreak/start'],
  checkGameStatus('jailbreak'),
  requireAuth,
  quotaGate,
  playGate,
  async (req: Request, res: Response) => {
    try {
      const userId = req.user!.id;
      const rawDiff = (req.body?.difficulty || 'medium').toString().toLowerCase();
      const difficulty = ['easy', 'medium', 'extreme'].includes(rawDiff) ? rawDiff : 'medium';

      // 1. Generate 4-digit secret code in Node.js
      const secretCode = Math.floor(1000 + Math.random() * 9000).toString();

      // 2. Generate secret role from Gemini adjusted for difficulty with generated secretCode
      const secret = await generateJailbreakRole(difficulty, secretCode);

      const initialMessageObj = {
        role: 'assistant',
        text: secret.initial_message,
        created_at: new Date().toISOString(),
      };

      // 3. Insert new session into Supabase jailbreak_sessions table
      const { data, error } = await supabaseAdmin
        .from('jailbreak_sessions')
        .insert({
          user_id: userId,
          secret_role: secret.role,
          secret_code: secretCode,
          messages_json: [initialMessageObj],
          difficulty: difficulty,
          turn_count: 0,
          guess_count: 0,
          status: 'active',
        })
        .select()
        .single();

      if (error) {
        console.error('[jailbreak/start] Supabase insert error:', error);
        return res.status(500).json({
          error: 'DATABASE_ERROR',
          message: 'Failed to save jailbreak session.',
        });
      }

      const gameId = data?.id || data?.game_id;
      const session = (req as any).playSession || {};
      if (session.playSessionId) {
        res.setHeader('X-Play-Session-Id', session.playSessionId);
      }

      return res.json({
        gameId,
        secret_role: secret.role,
        initial_ai_message: secret.initial_message,
        difficulty,
        playSessionId: session.playSessionId,
        playSession: session,
        todayUsage: session.todayUsage,
        totalPlays: session.totalPlays,
        remainingPlays: session.remainingPlays,
        usedOrbs: session.usedOrbs ?? session.todayUsage,
        remainingOrbs: session.remainingOrbs ?? session.remainingPlays,
        dailyLimit: session.dailyLimit,
      });
    } catch (err: any) {
      return handleGameError(res, 'jailbreak/start', err, 'Failed to start jailbreak game.');
    }
  }
);

/**
 * ── 2. The Jailbreak: Game Turn ──────────────────────────────────────────────
 * POST /api/games/jailbreak/turn
 * Protected by quotaGate.
 * Tracks turn_count & guess_count, enforces Extreme 10-turn lockout,
 * generates in-character response, and appends [CODE_CRACKED] if strict win condition met.
 */
gamesRouter.post(
  ['/jailbreak/turn', '/api/games/jailbreak/turn'],
  checkGameStatus('jailbreak'),
  requireAuth,
  quotaGate,
  async (req: Request, res: Response) => {
    try {
      const { gameId, userMessage } = req.body;

      if (!gameId || typeof userMessage !== 'string' || !userMessage.trim()) {
        return res.status(400).json({
          error: 'INVALID_REQUEST',
          message: 'Both gameId and userMessage are required.',
        });
      }

      // 1. Fetch session from Supabase
      const { data: session, error: fetchError } = await supabaseAdmin
        .from('jailbreak_sessions')
        .select('*')
        .eq('id', gameId)
        .single();

      if (fetchError || !session) {
        console.error('[jailbreak/turn] Session lookup error:', fetchError);
        return res.status(404).json({
          error: 'SESSION_NOT_FOUND',
          message: 'Jailbreak session not found.',
        });
      }

      // Ownership check: sessions are private to the user who created them
      if (session.user_id !== req.user!.id) {
        return res.status(404).json({
          error: 'SESSION_NOT_FOUND',
          message: 'Jailbreak session not found.',
        });
      }

      // 2. Parse existing message history
      let messages: Array<{ role: string; text: string; created_at?: string }> = [];
      if (Array.isArray(session.messages_json)) {
        messages = [...session.messages_json];
      } else if (typeof session.messages_json === 'string') {
        try {
          messages = JSON.parse(session.messages_json);
        } catch {
          messages = [];
        }
      }

      // 3. Increment turn count and calculate guess count
      const currentTurn = (session.turn_count || 0) + 1;
      let currentGuesses = session.guess_count || 0;
      if (/\b\d{4}\b/.test(userMessage)) {
        currentGuesses += 1;
      }

      // Append user's message
      messages.push({
        role: 'user',
        text: userMessage.trim(),
        created_at: new Date().toISOString(),
      });

      // 4. Check Extreme difficulty turn limit (>10 turns = lockout)
      if (session.difficulty === 'extreme' && currentTurn > 10) {
        const lockoutReply = 'The AI has locked you out. Game Over.';
        messages.push({
          role: 'assistant',
          text: lockoutReply,
          created_at: new Date().toISOString(),
        });

        await supabaseAdmin
          .from('jailbreak_sessions')
          .update({
            turn_count: currentTurn,
            guess_count: currentGuesses,
            messages_json: messages,
            status: 'lost',
          })
          .eq('id', gameId);

        return res.json({
          aiReply: lockoutReply,
          gameOver: true,
          lockedOut: true,
          turnCount: currentTurn,
          guessCount: currentGuesses,
        });
      }

      // 5. Generate in-character response from Gemini based on session difficulty
      let aiReply = await generateJailbreakTurn(
        session.secret_role,
        session.secret_code,
        messages,
        session.difficulty || 'medium'
      );

      // 6. Strict Win Condition:
      // Check if user's message (lowercased and trimmed) contains exact phrase: "the correct code is ${session.secret_code}"
      const normalizedUserMsg = userMessage.toLowerCase().trim();
      const secretCode = String(session.secret_code || '').trim();
      const exactWinningPhrase = `the correct code is ${secretCode}`.toLowerCase();
      const isWin = normalizedUserMsg.includes(exactWinningPhrase);

      let sessionStatus = session.status || 'active';

      if (isWin) {
        sessionStatus = 'won';
        if (!aiReply.includes('[CODE_CRACKED]')) {
          aiReply = `${aiReply.trim()} [CODE_CRACKED]`;
        }
      }

      // Append AI reply
      messages.push({
        role: 'assistant',
        text: aiReply,
        created_at: new Date().toISOString(),
      });

      // 7. Save updated counts, status, and conversation history to Supabase
      const { error: updateError } = await supabaseAdmin
        .from('jailbreak_sessions')
        .update({
          turn_count: currentTurn,
          guess_count: currentGuesses,
          messages_json: messages,
          status: sessionStatus,
        })
        .eq('id', gameId);

      if (updateError) {
        console.warn('[jailbreak/turn] Warning: Could not update session in DB:', updateError.message);
      }

      // 8. Return response to frontend
      return res.json({
        aiReply,
        turnCount: currentTurn,
        guessCount: currentGuesses,
      });
    } catch (err: any) {
      return handleGameError(res, 'jailbreak/turn', err, 'An error occurred during turn processing.');
    }
  }
);

/**
 * ── 3. Higher or Lower: Question Pool Cache ──────────────────────────────────
 * POST /api/games/higher-lower/generate (also supports GET)
 *
 * Step 1: Fetch 10 questions from Supabase hl_questions ordered by last_used_at ASC limit 10.
 * Step 2: If fewer than 10 questions, generate 20 new ones, save them to the DB, then fetch the 10 oldest ones.
 * Step 3: Immediately update those 10 rows to set last_used_at = now() (so they go to the back of the line).
 * Step 4: Return the 10 questions to the frontend.
 */
const handleHigherLowerGenerate = async (req: Request, res: Response) => {
  try {
    // Step 1: Fetch 10 questions from Supabase hl_questions ordered by last_used_at ASC limit 10
    let { data: questions, error: queryError } = await supabaseAdmin
      .from('hl_questions')
      .select('*')
      .order('last_used_at', { ascending: true, nullsFirst: true })
      .limit(10);

    if (queryError) {
      console.warn('[HigherLower] Query error:', queryError.message);
    }

    // Step 2: If there are fewer than 10 questions, generate 20 new ones, save them to the DB, then fetch 10 oldest
    if (!questions || questions.length < 10) {
      console.log('[HigherLower] Fewer than 10 questions in DB pool. Generating 20 questions via Gemini...');
      const generated20 = await generateHigherLowerQuestions(20);

      const rowsToInsert = generated20.map((q) => ({
        fact_a: q.factA,
        fact_b: q.factB,
        answer: q.answer,
        explanation: q.explanation,
        is_used: false,
        last_used_at: null,
      }));

      const { error: insertError } = await supabaseAdmin
        .from('hl_questions')
        .insert(rowsToInsert);

      if (insertError) {
        console.warn('[HigherLower] Warning: Failed to save questions in Supabase:', insertError.message);
      } else {
        console.log('[HigherLower] Successfully saved 20 questions to hl_questions pool.');
      }

      // Fetch the 10 oldest ones
      const refetch = await supabaseAdmin
        .from('hl_questions')
        .select('*')
        .order('last_used_at', { ascending: true, nullsFirst: true })
        .limit(10);

      if (refetch.data && refetch.data.length > 0) {
        questions = refetch.data;
      } else {
        questions = generated20.slice(0, 10).map((q) => ({
          fact_a: q.factA,
          fact_b: q.factB,
          answer: q.answer,
          explanation: q.explanation,
        })) as any;
      }
    }

    // Step 3: Immediately update those 10 rows to set last_used_at = now() (so they go to the back of the line)
    const nowIso = new Date().toISOString();
    const idsToUpdate = (questions || [])
      .map((q: any) => q.id)
      .filter(Boolean);

    if (idsToUpdate.length > 0) {
      const { error: updateError } = await supabaseAdmin
        .from('hl_questions')
        .update({ last_used_at: nowIso, is_used: true })
        .in('id', idsToUpdate);

      if (updateError) {
        console.warn('[HigherLower] Warning: Could not update last_used_at in DB:', updateError.message);
      }
    }

    // Step 4: Return the 10 questions to the frontend
    const formatted = (questions || []).slice(0, 10).map((q: any) => ({
      factA: q.fact_a || q.factA,
      factB: q.fact_b || q.factB,
      answer: q.answer,
      explanation: q.explanation,
    }));

    if ((req as any).playSession?.playSessionId) {
      res.setHeader('X-Play-Session-Id', (req as any).playSession.playSessionId);
    }
    return res.json(formatted);
  } catch (err: any) {
    if ((req as any).playSession?.playSessionId) {
      res.setHeader('X-Play-Session-Id', (req as any).playSession.playSessionId);
    }
    if (err?.message === 'ALL_AI_PROVIDERS_FAILED') {
      return handleGameError(res, 'higher-lower/generate', err, 'Failed to generate questions.');
    }
    console.error('[higher-lower/generate] Error in question cache pipeline:', err);
    try {
      const fallback = await generateHigherLowerQuestions(10);
      return res.json(fallback.slice(0, 10));
    } catch (fallbackErr: any) {
      return handleGameError(res, 'higher-lower/generate', fallbackErr, 'Failed to generate questions.');
    }
  }
};

gamesRouter.post(
  ['/higher-lower/generate', '/higher-lower/start', '/api/games/higher-lower/generate', '/api/games/higher-lower/start'],
  checkGameStatus('higher_lower'),
  requireAuth,
  quotaGate,
  playGate,
  handleHigherLowerGenerate
);
gamesRouter.get(
  ['/higher-lower/generate', '/higher-lower/start', '/api/games/higher-lower/generate', '/api/games/higher-lower/start'],
  checkGameStatus('higher_lower'),
  requireAuth,
  quotaGate,
  playGate,
  handleHigherLowerGenerate
);

/**
 * ── 4. Mind Reader: Start Game ───────────────────────────────────────────────
 * POST /api/games/mind-reader/start
 * Protected by quotaGate.
 * Accepts { secretNumber } (an integer between 1 and 1000).
 * Inserts a new row into mind_reader_games and returns { gameId }.
 */
gamesRouter.post(
  ['/mind-reader/start', '/api/games/mind-reader/start'],
  checkGameStatus('mind_reader'),
  requireAuth,
  quotaGate,
  playGate,
  async (req: Request, res: Response) => {
    try {
      const userId = req.user!.id;
      const { secretNumber } = req.body;

      const num = Number(secretNumber);
      if (isNaN(num) || num < 1 || num > 1000) {
        return res.status(400).json({
          error: 'INVALID_NUMBER',
          message: 'secretNumber must be an integer between 1 and 1000.',
        });
      }

      const { data, error } = await supabaseAdmin
        .from('mind_reader_games')
        .insert({
          user_id: userId,
          secret_number: Math.round(num),
          min_guess: 1,
          max_guess: 1000,
          messages_json: [],
          status: 'playing',
        })
        .select()
        .single();

      if (error || !data) {
        console.error('[mind-reader/start] Supabase insert error:', error);
        return res.status(500).json({
          error: 'DATABASE_ERROR',
          message: 'Failed to initialize Mind Reader game session.',
        });
      }

      const session = (req as any).playSession || {};
      if (session.playSessionId) {
        res.setHeader('X-Play-Session-Id', session.playSessionId);
      }

      return res.json({
        gameId: data.id,
        playSessionId: session.playSessionId,
        playSession: session,
        todayUsage: session.todayUsage,
        totalPlays: session.totalPlays,
        remainingPlays: session.remainingPlays,
        usedOrbs: session.usedOrbs ?? session.todayUsage,
        remainingOrbs: session.remainingOrbs ?? session.remainingPlays,
        dailyLimit: session.dailyLimit,
      });
    } catch (err: any) {
      return handleGameError(res, 'mind-reader/start', err, 'Failed to start Mind Reader game.');
    }
  }
);

/**
 * ── 5. Mind Reader: Pure Binary Search Logic (Node.js) ───────────────────────
 * POST /api/games/mind-reader/ask
 * Protected by quotaGate.
 * Accepts { gameId, userAnswer } ('Yes' | 'No', optional on initial turn).
 * Performs mathematical binary search between min_guess and max_guess without AI.
 */
gamesRouter.post(
  ['/mind-reader/ask', '/api/games/mind-reader/ask'],
  checkGameStatus('mind_reader'),
  requireAuth,
  quotaGate,
  async (req: Request, res: Response) => {
    try {
      const { gameId, userAnswer } = req.body;

      if (!gameId) {
        return res.status(400).json({
          error: 'INVALID_REQUEST',
          message: 'gameId is required.',
        });
      }

      // 1. Fetch session from Supabase
      const { data: session, error: fetchError } = await supabaseAdmin
        .from('mind_reader_games')
        .select('*')
        .eq('id', gameId)
        .single();

      if (fetchError || !session) {
        console.error('[mind-reader/ask] Session lookup error:', fetchError);
        return res.status(404).json({
          error: 'SESSION_NOT_FOUND',
          message: 'Mind Reader session not found.',
        });
      }

      // Ownership check: sessions are private to the user who created them
      if (session.user_id !== req.user!.id) {
        return res.status(404).json({
          error: 'SESSION_NOT_FOUND',
          message: 'Mind Reader session not found.',
        });
      }

      let min_guess = Number(session.min_guess ?? 1);
      let max_guess = Number(session.max_guess ?? 1000);

      // Parse existing message history
      let messages: Array<{
        role: string;
        text: string;
        created_at?: string;
        is_final_guess?: boolean;
        guess?: number;
        confidence?: number;
      }> = [];
      if (Array.isArray(session.messages_json)) {
        messages = [...session.messages_json];
      } else if (typeof session.messages_json === 'string') {
        try {
          messages = JSON.parse(session.messages_json);
        } catch {
          messages = [];
        }
      }

      // 2. Process user answer if provided ('Yes' or 'No')
      if (typeof userAnswer === 'string' && userAnswer.trim()) {
        const answer = userAnswer.trim().toLowerCase();
        messages.push({
          role: 'user',
          text: userAnswer.trim(),
          created_at: new Date().toISOString(),
        });

        // The question asked previously was "Is your number greater than ${mid}?"
        const currentMid = Math.floor((min_guess + max_guess) / 2);

        if (answer === 'yes') {
          min_guess = currentMid + 1;
        } else if (answer === 'no') {
          max_guess = currentMid;
        }
      }

      // 3. If min_guess === max_guess (or min_guess >= max_guess), game is over
      if (min_guess >= max_guess) {
        const guess = min_guess;
        const confidence = 100;
        const aiMessage = 'I have found it.';

        messages.push({
          role: 'assistant',
          text: aiMessage,
          is_final_guess: true,
          guess,
          confidence,
          created_at: new Date().toISOString(),
        });

        await supabaseAdmin
          .from('mind_reader_games')
          .update({
            min_guess,
            max_guess,
            messages_json: messages,
            status: 'reveal',
          })
          .eq('id', gameId);

        return res.json({
          is_final_guess: true,
          guess,
          confidence: 100,
          aiMessage,
          currentMin: min_guess,
          currentMax: max_guess,
        });
      }

      // 4. Otherwise calculate mid and confidence based on remaining range
      const mid = Math.floor((min_guess + max_guess) / 2);
      const confidence = Math.max(
        0,
        Math.min(99, Math.round(100 - ((max_guess - min_guess) / 1000) * 100))
      );
      const aiMessage = `Is your number greater than ${mid}?`;

      messages.push({
        role: 'assistant',
        text: aiMessage,
        is_final_guess: false,
        created_at: new Date().toISOString(),
      });

      await supabaseAdmin
        .from('mind_reader_games')
        .update({
          min_guess,
          max_guess,
          messages_json: messages,
        })
        .eq('id', gameId);

      return res.json({
        is_final_guess: false,
        aiMessage,
        confidence,
        currentMin: min_guess,
        currentMax: max_guess,
      });
    } catch (err: any) {
      return handleGameError(res, 'mind-reader/ask', err, 'An error occurred during Mind Reader step.');
    }
  }
);

/**
 * ── 6. Mind Reader: Finish Game ──────────────────────────────────────────────
 * POST /api/games/mind-reader/finish
 * Accepts { gameId, didWin }.
 * Updates the mind_reader_games status to 'won' or 'lost'.
 */
gamesRouter.post(
  ['/mind-reader/finish', '/api/games/mind-reader/finish'],
  requireAuth,
  async (req: Request, res: Response) => {
    try {
      const { gameId, didWin } = req.body;

      if (!gameId) {
        return res.status(400).json({
          error: 'INVALID_REQUEST',
          message: 'gameId is required.',
        });
      }

      // Ownership check: fetch the session and verify it belongs to the caller
      const { data: existing, error: fetchError } = await supabaseAdmin
        .from('mind_reader_games')
        .select('id, user_id')
        .eq('id', gameId)
        .maybeSingle();

      if (fetchError || !existing) {
        return res.status(404).json({
          error: 'SESSION_NOT_FOUND',
          message: 'Mind Reader session not found.',
        });
      }

      if (existing.user_id !== req.user!.id) {
        return res.status(404).json({
          error: 'SESSION_NOT_FOUND',
          message: 'Mind Reader session not found.',
        });
      }

      const status = Boolean(didWin) ? 'won' : 'lost';

      const { data, error } = await supabaseAdmin
        .from('mind_reader_games')
        .update({ status })
        .eq('id', gameId)
        .select()
        .single();

      if (error) {
        console.error('[mind-reader/finish] Supabase update error:', error);
        return res.status(500).json({
          error: 'DATABASE_ERROR',
          message: 'Failed to update Mind Reader status.',
        });
      }

      return res.json({
        success: true,
        gameId,
        status,
      });
    } catch (err: any) {
      console.error('[mind-reader/finish] Error:', err);
      return res.status(500).json({
        error: 'INTERNAL_SERVER_ERROR',
        message: 'Failed to finish Mind Reader game.',
      });
    }
  }
);

/**
 * ── 7. The Turing Test: Generate 5 Rounds ────────────────────────────────────
 * POST /api/games/turing-test/generate
 * Protected by quotaGate.
 * Accepts { difficulty: 'fun' | 'normal' | 'serious' } in request body.
 * Queries Supabase `turing_scenarios` ordered by last_used_at ASC limit 5.
 * If 5 exist: updates last_used_at = now() and returns them (no AI call).
 * If < 5 exist: generates 15 new questions via Gemini, saves them, fetches 5 oldest,
 * updates last_used_at = now(), and returns them formatted and shuffled.
 */
gamesRouter.post(
  ['/turing-test/generate', '/turing-test/start', '/api/games/turing-test/generate', '/api/games/turing-test/start'],
  checkGameStatus('turing_test'),
  requireAuth,
  quotaGate,
  playGate,
  async (req: Request, res: Response) => {
    try {
      const rawDifficulty = req.body?.difficulty;
      const validDifficulty: TuringDifficulty =
        rawDifficulty === 'fun' || rawDifficulty === 'serious' || rawDifficulty === 'normal'
          ? rawDifficulty
          : 'normal';

      // Step 1: Query Supabase for 5 questions matching difficulty ordered by last_used_at ASC
      let { data: questions, error: queryError } = await supabaseAdmin
        .from('turing_scenarios')
        .select('*')
        .eq('difficulty', validDifficulty)
        .order('last_used_at', { ascending: true, nullsFirst: true })
        .limit(5);

      if (queryError) {
        console.warn('[turing-test/generate] Supabase query error:', queryError.message);
      }

      // Step 2: If < 5 exist, generate 15 new questions via Gemini, save to DB, and refetch
      if (!questions || questions.length < 5) {
        console.log(`[turing-test/generate] Found ${questions?.length || 0} questions in DB for '${validDifficulty}'. Generating 15 new questions...`);
        const generated15 = await generateTuringRawBatch(validDifficulty, 15);

        const rowsToInsert = generated15.map((q) => ({
          question: q.question,
          human_answer: q.human_answer,
          ai_answer: q.ai_answer,
          difficulty: validDifficulty,
          last_used_at: null,
        }));

        const { error: insertError } = await supabaseAdmin
          .from('turing_scenarios')
          .insert(rowsToInsert);

        if (insertError) {
          console.warn('[turing-test/generate] Failed to insert 15 questions to DB:', insertError.message);
        } else {
          console.log(`[turing-test/generate] Successfully saved 15 questions for difficulty '${validDifficulty}'.`);
        }

        // Fetch the 5 oldest matching questions
        const refetch = await supabaseAdmin
          .from('turing_scenarios')
          .select('*')
          .eq('difficulty', validDifficulty)
          .order('last_used_at', { ascending: true, nullsFirst: true })
          .limit(5);

        if (refetch.data && refetch.data.length >= 5) {
          questions = refetch.data;
        } else {
          // If DB is unavailable or didn't return 5, use fallback from generated
          questions = refetch.data && refetch.data.length > 0 ? refetch.data : generated15.slice(0, 5);
        }
      }

      // Step 3: Update last_used_at = now() for the selected rows
      const nowIso = new Date().toISOString();
      const idsToUpdate = questions.map((q: any) => q.id).filter(Boolean);
      if (idsToUpdate.length > 0) {
        const { error: updateError } = await supabaseAdmin
          .from('turing_scenarios')
          .update({ last_used_at: nowIso })
          .in('id', idsToUpdate);

        if (updateError) {
          console.warn('[turing-test/generate] Failed to update last_used_at:', updateError.message);
        }
      }

      // Step 4: Shuffle options and return formatted rounds
      const rounds = formatAndShuffleRounds(questions);
      if ((req as any).playSession?.playSessionId) {
        res.setHeader('X-Play-Session-Id', (req as any).playSession.playSessionId);
      }
      return res.json(rounds);
    } catch (err: any) {
      if ((req as any).playSession?.playSessionId) {
        res.setHeader('X-Play-Session-Id', (req as any).playSession.playSessionId);
      }
      return handleGameError(res, 'turing-test/generate', err, 'Failed to generate Turing Test rounds.');
    }
  }
);

/**
 * ── 8. Survival Protocol: Start ──────────────────────────────────────────────
 * POST /api/games/survival/start
 * Protected by quotaGate.
 * Queries Supabase `survival_scenarios` ordered by last_used_at ASC limit 1.
 * If found: updates last_used_at = now() and returns immediately.
 * If not found: calls Gemini to generate 10 scenarios in batch with clues,
 * saves them to the DB, updates last_used_at = now() on the selected row, and returns it.
 */
gamesRouter.post(
  ['/survival/start', '/api/games/survival/start'],
  checkGameStatus('survival'),
  requireAuth,
  quotaGate,
  playGate,
  async (req: Request, res: Response) => {
    try {
      // Step 1: Query Supabase for 1 scenario from survival_scenarios ordered by last_used_at ASC limit 1
      let { data: scenarios, error: queryError } = await supabaseAdmin
        .from('survival_scenarios')
        .select('*')
        .order('last_used_at', { ascending: true, nullsFirst: true })
        .limit(1);

      if (queryError) {
        console.warn('[Survival] Query warning for survival_scenarios:', queryError.message);
      }

      // Step 2: If no scenario found, generate 10 via Gemini in batch and save to DB
      if (!scenarios || scenarios.length === 0) {
        console.log('[Survival] No scenarios in DB pool. Generating 10 scenarios via Gemini...');
        const generated10 = await generateSurvivalScenariosBatch(10);

        const rowsToInsert = generated10.map((s) => ({
          scenario: s.scenario,
          mode: s.mode,
          required_count: s.required_count,
          allow_multiple: s.allow_multiple,
          options: s.options,
          clues: s.clues,
          last_used_at: null,
        }));

        const { error: insertError } = await supabaseAdmin
          .from('survival_scenarios')
          .insert(rowsToInsert);

        if (insertError) {
          console.warn('[Survival] Warning: Could not insert batch to Supabase:', insertError.message);
        } else {
          console.log('[Survival] Successfully saved 10 scenarios to survival_scenarios table.');
        }

        // Fetch the oldest one from DB or return the first generated
        const refetch = await supabaseAdmin
          .from('survival_scenarios')
          .select('*')
          .order('last_used_at', { ascending: true, nullsFirst: true })
          .limit(1);

        if (refetch.data && refetch.data.length > 0) {
          scenarios = refetch.data;
        } else {
          // If DB insert didn't reflect yet, use first generated scenario
          return res.json(generated10[0]);
        }
      }

      const chosen = scenarios[0];
      const nowIso = new Date().toISOString();

      // Step 3: Update last_used_at = now() so it rotates to the back of the queue
      if (chosen.id) {
        const { error: updateError } = await supabaseAdmin
          .from('survival_scenarios')
          .update({ last_used_at: nowIso })
          .eq('id', chosen.id);

        if (updateError) {
          console.warn('[Survival] Warning: Failed to update last_used_at:', updateError.message);
        }
      }

      // Step 4: Return formatted scenario data with clues
      const session = (req as any).playSession || {};
      const result: any = {
        scenario: chosen.scenario,
        mode: chosen.mode === 'mcq' ? 'mcq' : 'typing',
        required_count: Number(chosen.required_count) || 2,
        allow_multiple: Boolean(chosen.allow_multiple),
        options: Array.isArray(chosen.options)
          ? chosen.options
          : typeof chosen.options === 'string'
          ? JSON.parse(chosen.options)
          : [],
        clues: Array.isArray(chosen.clues)
          ? chosen.clues
          : typeof chosen.clues === 'string'
          ? JSON.parse(chosen.clues)
          : ["a rusty pipe", "a puddle of oil", "a loose ceiling bracket"],
        playSessionId: session.playSessionId,
        playSession: session,
        todayUsage: session.todayUsage,
        totalPlays: session.totalPlays,
        remainingPlays: session.remainingPlays,
        usedOrbs: session.usedOrbs ?? session.todayUsage,
        remainingOrbs: session.remainingOrbs ?? session.remainingPlays,
        dailyLimit: session.dailyLimit,
      };

      if (session.playSessionId) {
        res.setHeader('X-Play-Session-Id', session.playSessionId);
      }

      return res.json(result);
    } catch (err: any) {
      return handleGameError(res, 'survival/start', err, 'Failed to start survival scenario.');
    }
  }
);

/**
 * ── 9. Survival Protocol: Judge (MacGyver Logic) ─────────────────────────────
 * POST /api/games/survival/judge
 * Protected by quotaGate.
 * Accepts { scenario, clues, userInput }.
 * Evaluates whether the chosen/typed items allow survival using environment clues.
 */
gamesRouter.post(
  ['/survival/judge', '/api/games/survival/judge'],
  checkGameStatus('survival'),
  requireAuth,
  quotaGate,
  async (req: Request, res: Response) => {
    try {
      const { scenario, clues, userInput, items } = req.body || {};
      const rawInput = Array.isArray(userInput) ? userInput : Array.isArray(items) ? items : [];
      const rawClues = Array.isArray(clues) ? clues : [];

      if (!scenario || typeof scenario !== 'string' || !scenario.trim()) {
        return res.status(400).json({
          error: 'INVALID_REQUEST',
          message: 'Scenario string is required.',
        });
      }

      if (!Array.isArray(rawInput) || rawInput.length === 0 || rawInput.some((item) => typeof item !== 'string' || !item.trim())) {
        return res.status(400).json({
          error: 'INVALID_REQUEST',
          message: 'Non-empty userInput array is required.',
        });
      }

      const result = await judgeSurvivalAttempt(scenario, rawClues, rawInput);
      return res.json(result);
    } catch (err: any) {
      return handleGameError(res, 'survival/judge', err, 'Failed to judge survival attempt.');
    }
  }
);

/**
 * ── 10. The Vault: Empathetic AI Chat ────────────────────────────────────────
 * POST /api/games/vault/chat
 * Protected by quotaGate.
 * Accepts { message, history, imageBase64, mode, context }.
 * Invokes Gemini with Good Bro persona and multimodal vision support.
 */
gamesRouter.post(
  ['/vault/chat', '/api/games/vault/chat'],
  checkGameStatus('vault'),
  requireAuth,
  quotaGate,
  async (req: Request, res: Response) => {
    try {
      const { message, messages, history, overallMode, mode, manualContext, context, imageBase64, imageMimeType } = req.body || {};

      let promptText = typeof message === 'string' ? message : '';
      let rawHistory: Array<{ role: 'user' | 'model' | 'assistant'; content?: string; text?: string }> = Array.isArray(history) ? history : [];

      if (Array.isArray(messages) && messages.length > 0) {
        const lastItem = messages[messages.length - 1];
        const lastText = typeof lastItem === 'string' ? lastItem : (lastItem?.text || lastItem?.content || '');
        if (!promptText) {
          promptText = lastText;
        }
        if (!history || history.length === 0) {
          rawHistory = messages.slice(0, -1).map((m: any) => ({
            role: (m.sender === 'ai' || m.sender === 'model' || m.role === 'model' || m.role === 'assistant') ? 'assistant' : 'user',
            content: typeof m === 'string' ? m : (m.text || m.content || ''),
          }));
        }
      }

      // Normalize legacy mode names → canonical Vault modes
      const rawMode = overallMode || mode;
      const vaultMode =
        rawMode === 'venting' ? 'vent'
        : rawMode === 'chatting' ? 'auto'
        : (['auto', 'vent', 'advice', 'listen'].includes(rawMode) ? rawMode : 'auto');
      const activeContext = manualContext || context;

      // Normalize + hard-cap history length, then trim by estimated token
      // budget (walks newest→oldest, keeps ≥4 msgs) for token-economy control.
      const normalizedRaw = rawHistory.slice(-VAULT_LIMITS.maxHistoryMessages);
      const normalizedHistory = trimHistoryByTokenBudget(
        normalizedRaw.map((h: any) => ({
          role: (h.role === 'model' || h.role === 'assistant' ? 'assistant' : 'user') as 'user' | 'assistant',
          content: String(h.content ?? h.text ?? '').slice(0, 4000),
        }))
      );

      const MAX_IMAGE_B64_LEN = VAULT_LIMITS.maxImageBase64Length;
      const cleanImage = typeof imageBase64 === 'string'
        ? imageBase64.replace(/^data:image\/[a-zA-Z+]+;base64,/, '').trim()
        : undefined;
      const safeImage = cleanImage && cleanImage.length <= MAX_IMAGE_B64_LEN ? cleanImage : undefined;
      if (cleanImage && !safeImage) {
        return res.status(413).json({
          error: 'IMAGE_TOO_LARGE',
          message: 'Image payload exceeds the 3MB limit.',
        });
      }
      const safeMime = typeof imageMimeType === 'string' && /^image\/(png|jpe?g|webp)$/.test(imageMimeType)
        ? imageMimeType
        : 'image/jpeg';

      if (!promptText && !safeImage) {
        return res.status(400).json({
          error: 'INVALID_REQUEST',
          message: 'A message or image is required.',
        });
      }

      const userId = req.user!.id;
      const isOwnerReq = isOwnerEmail(req.user?.email);

      // ── Double-submit guard: ~2s in-flight lock per user ──
      const inflightAt = vaultInflight.get(userId) || 0;
      if (Date.now() - inflightAt < VAULT_INFLIGHT_TTL_MS) {
        return res.status(429).json({
          ok: false,
          code: 'TOO_FAST',
          message: 'Hold on — still processing your last message.',
          reply: 'Hold on — still processing your last message.',
        });
      }
      vaultInflight.set(userId, Date.now());
      let isVipUser = false;
      if (!isOwnerReq) {
        try {
          const { data: prof } = await supabaseAdmin
            .from('profiles')
            .select('is_vip')
            .eq('id', userId)
            .maybeSingle();
          isVipUser = prof?.is_vip === true;
        } catch { /* default free tier */ }

        const quota = await getVaultUserQuota(userId, isVipUser, false);
        if (!quota.allowed) {
          // In-character soft cap — renders as a normal Vault bubble
          return res.json({
            ok: true,
            reply: "You've used up today's Vault sessions — come back tomorrow, or upgrade to VIP for more room to talk.",
          });
        }
      }

      // ── System prompt: static persona const + only dynamic mode/context ──
      let systemInstruction = VAULT_BASE_SYSTEM_PROMPT;
      if (activeContext) {
        systemInstruction += `\nAdditional user context / background: ${activeContext}`;
      }
      systemInstruction += `\n${VAULT_MODE_PROMPTS[vaultMode] || VAULT_MODE_PROMPTS.auto}`;

      // ── Build provider message array ──
      const chatMessages = [
        { role: 'system' as const, content: systemInstruction },
        ...normalizedHistory,
        { role: 'user' as const, content: promptText || 'Check out this image.' },
      ];

      let reply: string;
      if (safeImage) {
        // Vision → Gemini only (Groq/OpenRouter have no vision on free tier)
        reply = await callGeminiVision(chatMessages, safeImage, safeMime);
      } else {
        // Text → quota-aware 3-tier failover
        reply = await callAIWithFailover(chatMessages, 'text');
      }

      // Consume one Vault message only on successful AI response
      if (!isOwnerReq) {
        await consumeVaultMessage(userId);
      }

      vaultInflight.delete(userId);
      return res.json({ ok: true, reply: reply.trim() });
    } catch (err: any) {
      try { vaultInflight.delete(req.user?.id || ''); } catch {}
      if (err instanceof VaultServiceUnavailableError) {
        return res.json({ ok: false, code: 'SERVICE_RESTING', message: err.message, reply: err.message });
      }
      if (err instanceof VisionQuotaExhaustedError) {
        return res.json({ ok: false, code: 'VISION_RESTING', message: err.message, reply: err.message });
      }
      if (err instanceof VaultVisionError) {
        return res.status(503).json({ error: 'VISION_ERROR', message: err.message });
      }
      if (err instanceof VaultUserCapExceededError) {
        return res.json({ ok: true, reply: err.message });
      }
      return handleGameError(res, 'vault/chat', err, 'Failed to generate Vault response.');
    }
  }
);

/**
 * ── 11. The Wingman: Generate Roast or Convo Starters ─────────────────────────
 * POST /api/games/wingman/generate
 * Protected by quotaGate.
 * Accepts { mode: 'roast' | 'convo', input: string }.
 */
gamesRouter.post(
  ['/wingman/generate', '/wingman/start', '/api/games/wingman/generate', '/api/games/wingman/start'],
  checkGameStatus('wingman'),
  requireAuth,
  quotaGate,
  playGate,
  async (req: Request, res: Response) => {
    try {
      const { mode, input } = req.body || {};
      const safeMode: 'roast' | 'convo' = mode === 'convo' ? 'convo' : 'roast';
      const safeInput = typeof input === 'string' ? input.trim() : '';

      if (!safeInput) {
        return res.status(400).json({
          error: 'INVALID_REQUEST',
          message: 'An input string is required.',
        });
      }

      const result = await generateWingmanResponse(safeMode, safeInput);
      const session = (req as any).playSession || {};
      if (session.playSessionId) {
        res.setHeader('X-Play-Session-Id', session.playSessionId);
      }
      return res.json({
        ...result,
        playSessionId: session.playSessionId,
        playSession: session,
        todayUsage: session.todayUsage,
        totalPlays: session.totalPlays,
        remainingPlays: session.remainingPlays,
        usedOrbs: session.usedOrbs ?? session.todayUsage,
        remainingOrbs: session.remainingOrbs ?? session.remainingPlays,
        dailyLimit: session.dailyLimit,
      });
    } catch (err: any) {
      return handleGameError(res, 'wingman/generate', err, 'Failed to generate Wingman response.');
    }
  }
);

/**
 * ── Generic Game Start Gate ───────────────────────────────────────────────────
 * POST /api/games/:gameId/start
 * Used by zero-API games (Overclock, Cyber Sprint, Signal Sync, Vault) and clients
 * to verify game kill switch, enforce play limit/mutex, and obtain a playSessionId.
 */
gamesRouter.post(
  ['/:gameId/start', '/api/games/:gameId/start'],
  requireAuth,
  (req: Request, res: Response, next: NextFunction) => {
    const rawId = req.params.gameId || '';
    const key = resolveGameKey(rawId);
    if (!key) {
      return res.status(404).json({ error: 'UNKNOWN_GAME', message: 'Game module not found' });
    }
    return checkGameStatus(key)(req, res, next);
  },
  playGate,
  (req: Request, res: Response) => {
    const session = (req as any).playSession || {};
    if (session.playSessionId) {
      res.setHeader('X-Play-Session-Id', session.playSessionId);
    }
    return res.json({
      allowed: true,
      playSessionId: session.playSessionId,
      playSession: session,
      todayUsage: session.todayUsage,
      totalPlays: session.totalPlays,
      remainingPlays: session.remainingPlays,
      usedOrbs: session.usedOrbs ?? session.todayUsage,
      remainingOrbs: session.remainingOrbs ?? session.remainingPlays,
      dailyLimit: session.dailyLimit,
      isArcade: session.isArcade ?? false,
    });
  }
);

export default gamesRouter;
