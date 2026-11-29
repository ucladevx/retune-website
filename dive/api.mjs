import { getApiBaseUrl, getRoomParam, GRACE_MS, isMockMode, POLL_INTERVAL_MS, VALID_TIERS } from './config.mjs';
import { matchAnswer, normalize, TIERS } from './rules.mjs';

let clockOffsetMs = 0;

export function updateClockOffset(serverNow) {
  if (typeof serverNow === 'number' && Number.isFinite(serverNow)) {
    clockOffsetMs = serverNow - Date.now();
  }
}

export function getServerNow() {
  return Date.now() + clockOffsetMs;
}

export class ApiError extends Error {
  constructor(status, message, data = null) {
    super(message || `Request failed (${status})`);
    this.name = 'ApiError';
    this.status = status;
    this.data = data;
  }
}

let rateLimitHandler = null;
export function onRateLimit(fn) {
  rateLimitHandler = fn;
}

function buildUrl(path, query = {}) {
  const base = getApiBaseUrl();
  const url = new URL(base + path);
  const room = getRoomParam();
  if (room) url.searchParams.set('room', room);
  for (const [k, v] of Object.entries(query)) {
    if (v !== undefined && v !== null && v !== '') {
      url.searchParams.set(k, String(v));
    }
  }
  return url.toString();
}

async function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function requestJson(method, path, { query, body, retry429 = false, timeoutMs = 4000, signal } = {}) {
  if (isMockMode()) {
    return mockRequest(method, path, { query, body });
  }

  let attempt = 0;
  while (true) {
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const onExternalAbort = () => controller?.abort();
    if (signal && controller) {
      if (signal.aborted) controller.abort();
      else signal.addEventListener('abort', onExternalAbort, { once: true });
    }
    const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
    let res;
    let data = null;
    try {
      res = await fetch(buildUrl(path, query), {
        method,
        mode: 'cors',
        cache: 'no-store',
        signal: controller?.signal,
        headers: body ? { 'Content-Type': 'application/json' } : undefined,
        body: body ? JSON.stringify(body) : undefined,
      });
      try {
        data = await res.json();
      } catch (parseErr) {
        if (controller?.signal?.aborted || parseErr?.name === 'AbortError') throw parseErr;
        data = null;
      }
    } catch (err) {
      if (err?.name === 'AbortError') {
        throw new ApiError(408, 'Request timed out — try again.');
      }
      throw err;
    } finally {
      if (timer) clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onExternalAbort);
    }

    if (res.status === 429) {
      if (rateLimitHandler) rateLimitHandler('Slow down — retrying...');
      if (retry429 && attempt < 2) {
        attempt += 1;
        await sleep(600 * attempt);
        continue;
      }
      throw new ApiError(429, data?.message || 'Slow down — too many requests.', data);
    }

    if (!res.ok) {
      throw new ApiError(res.status, data?.message || `HTTP ${res.status}`, data);
    }

    if (data && typeof data.serverNow === 'number') {
      updateClockOffset(data.serverNow);
    } else if (data?.state && typeof data.state.serverNow === 'number') {
      updateClockOffset(data.state.serverNow);
    }

    return data;
  }
}

export const api = {
  join({ name, buddy, playerId }) {
    // Joins usually follow a cold connection (page load or reconnect), so allow more time.
    return requestJson('POST', '/join', {
      body: { name, buddy, ...(playerId ? { playerId } : {}) },
      retry429: true,
      timeoutMs: 6000,
    });
  },
  getPlayerState(playerId, signal, timeoutMs = 2500) {
    return requestJson('GET', '/state', { query: { playerId, _t: Date.now() }, timeoutMs, signal });
  },
  submit({ playerId, roundIndex, answer, confirm, final }) {
    const body = { playerId, roundIndex, answer };
    if (confirm) body.confirm = true;
    if (final) body.final = true;
    // Submits can be the first request on a slow cellular connection, so allow more time.
    return requestJson('POST', '/submit', { body, retry429: true, timeoutMs: 6000 });
  },
  getScreenState(signal) {
    return requestJson('GET', '/screen/state', { query: { _t: Date.now() }, timeoutMs: 2500, signal });
  },
  getHostState(signal) {
    return requestJson('GET', '/host/state', { query: { _t: Date.now() }, timeoutMs: 2500, signal });
  },
  hostAction(action, payload) {
    return requestJson('POST', '/host/action', {
      body: payload !== undefined ? { action, payload } : { action },
    });
  },
  hostConfig(questions) {
    return requestJson('POST', '/host/config', { body: { questions } });
  },
  hostConfigDefault() {
    return requestJson('POST', '/host/config', { body: { useDefault: true } });
  },
  getDefaultConfig() {
    return requestJson('GET', '/host/config/default');
  },
};

export function startPolling(fetcher, onData, onError, intervalMs = POLL_INTERVAL_MS) {
  let stopped = false;
  let timer = null;
  let inFlight = false;
  let inFlightSince = 0;
  let activeController = null;
  let consecutiveErrors = 0;
  let lastSig = null;

  async function tick() {
    if (stopped || inFlight) return;
    inFlight = true;
    inFlightSince = Date.now();
    activeController = typeof AbortController !== 'undefined' ? new AbortController() : null;
    let hadError = false;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    try {
      const data = await fetcher(activeController?.signal, { consecutiveErrors });
      if (stopped) return;
      consecutiveErrors = 0;
      if (data && typeof data.serverNow === 'number') {
        updateClockOffset(data.serverNow);
      }
      const sig = data?.version !== undefined ? `${data.version}:${data.phase}:${data.roundIndex}` : null;
      if (sig === null || sig !== lastSig) {
        lastSig = sig;
        onData(data);
      }
    } catch (err) {
      hadError = true;
      consecutiveErrors += 1;
      if (!stopped && onError) onError(err, consecutiveErrors);
    } finally {
      inFlight = false;
      activeController = null;
      if (!stopped) {
        timer = setTimeout(tick, hadError ? 150 : intervalMs);
      }
    }
  }

  function wake() {
    if (stopped || document.hidden) return;
    if (inFlight) {
      if (activeController && Date.now() - inFlightSince > 500) {
        activeController.abort();
      }
      return;
    }
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    tick();
  }

  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', wake);
  }
  if (typeof window !== 'undefined') {
    window.addEventListener('focus', wake);
    window.addEventListener('pageshow', wake);
    window.addEventListener('online', wake);
  }

  tick();

  return {
    stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      if (activeController) activeController.abort();
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', wake);
      }
      if (typeof window !== 'undefined') {
        window.removeEventListener('focus', wake);
        window.removeEventListener('pageshow', wake);
        window.removeEventListener('online', wake);
      }
    },
    resetVersion() {
      lastSig = null;
    },
  };
}

// ============================================================================
// Parity-matched ?mock=1 simulator (BroadcastChannel + localStorage)
//
// Response shapes mirror replay-backend's dtos/krillionDto.js and
// services/krillionService.js. If the backend shape changes, update here too.
// ============================================================================

const MOCK_STORAGE_KEY = 'krillion_mock_room_v1';
const mockChannel = typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel('krillion-mock-room') : null;

const SAMPLE_QUESTIONS = [
  {
    id: 'q1',
    text: 'Name a classic pizza topping',
    timerSeconds: 20,
    previewSeconds: 3,
    answers: [
      { answer: 'Pepperoni', tier: 'plankton', aliases: ['pep'] },
      { answer: 'Cheese', tier: 'plankton', aliases: ['mozzarella'] },
      { answer: 'Pineapple', tier: 'tooclever', aliases: ['hawaiian'] },
      { answer: 'Mushrooms', tier: 'schooler', aliases: ['mushroom'] },
      { answer: 'Jalapenos', tier: 'rare', aliases: ['jalapeno'] },
      { answer: 'Anchovies', tier: 'deepcut', aliases: ['anchovy'] },
      { answer: 'Artichoke Hearts', tier: 'krillion', aliases: ['artichoke', 'artichokes'] },
    ],
  },
  {
    id: 'q2',
    text: 'Name a planet in our solar system',
    timerSeconds: 20,
    previewSeconds: 3,
    answers: [
      { answer: 'Earth', tier: 'plankton' },
      { answer: 'Mars', tier: 'plankton' },
      { answer: 'Pluto', tier: 'tooclever' },
      { answer: 'Saturn', tier: 'schooler' },
      { answer: 'Venus', tier: 'rare' },
      { answer: 'Uranus', tier: 'deepcut' },
      { answer: 'Neptune', tier: 'krillion' },
    ],
  },
  {
    id: 'q3',
    text: 'Name a musical instrument',
    timerSeconds: 20,
    previewSeconds: 3,
    answers: [
      { answer: 'Guitar', tier: 'plankton' },
      { answer: 'Piano', tier: 'plankton' },
      { answer: 'Triangle', tier: 'tooclever' },
      { answer: 'Violin', tier: 'schooler' },
      { answer: 'Saxophone', tier: 'rare', aliases: ['sax'] },
      { answer: 'Oboe', tier: 'deepcut' },
      { answer: 'Theremin', tier: 'krillion' },
    ],
  },
];

function createDefaultRoom() {
  return {
    roomId: 'default',
    phase: 'LOBBY',
    roundIndex: 0,
    version: 1,
    questionStartsAt: null,
    questionEndsAt: null,
    questions: structuredClone(SAMPLE_QUESTIONS),
    players: [],
    submissions: [],
  };
}

function loadMockRoom() {
  try {
    const raw = localStorage.getItem(MOCK_STORAGE_KEY);
    if (raw) return JSON.parse(raw);
  } catch {
    // ignore
  }
  const room = createDefaultRoom();
  saveMockRoom(room);
  return room;
}

function saveMockRoom(room) {
  recomputeScores(room);
  localStorage.setItem(MOCK_STORAGE_KEY, JSON.stringify(room));
  if (mockChannel) {
    try {
      mockChannel.postMessage({ type: 'room-updated', version: room.version });
    } catch {
      // ignore
    }
  }
}

/** A round counts toward totals only once it has been revealed (matches backend isRevealed). */
function isRevealedRound(room, idx) {
  if (idx < room.roundIndex) return true;
  return idx === room.roundIndex && (room.phase === 'REVEAL' || room.phase === 'SUMMARY');
}

function recomputeScores(room) {
  for (const p of room.players) {
    const subs = room.submissions.filter(s => s.playerId === p.playerId && isRevealedRound(room, s.roundIndex));
    p.score = subs.reduce((sum, s) => sum + (s.score || 0), 0);
    p.totalAnswerMs = subs.reduce((sum, s) => sum + (s.answerMs || 0), 0);
  }
}

function finalizeRoundMisses(room) {
  const rIdx = room.roundIndex;
  for (const p of room.players) {
    let sub = room.submissions.find(s => s.playerId === p.playerId && s.roundIndex === rIdx);
    if (!sub) {
      sub = {
        playerId: p.playerId,
        roundIndex: rIdx,
        rawAnswer: null,
        matchedAnswer: null,
        tier: null,
        score: 0,
        locked: true,
        lastAttempt: null,
        submittedAt: Date.now(),
        answerMs: (room.questions[rIdx]?.timerSeconds || 25) * 1000,
        overridden: false,
      };
      room.submissions.push(sub);
    } else if (!sub.locked) {
      sub.locked = true;
      sub.rawAnswer = sub.rawAnswer || sub.lastAttempt || null;
      sub.score = 0;
      sub.tier = null;
      sub.matchedAnswer = null;
    }
  }
  recomputeScores(room);
}

function advancePhaseIfNeeded(room) {
  const now = Date.now();
  let changed = false;

  if (room.phase === 'COUNTDOWN' && room.questionStartsAt && now >= room.questionStartsAt) {
    room.phase = 'QUESTION';
    room.version += 1;
    changed = true;
  }

  if (room.phase === 'QUESTION') {
    const rIdx = room.roundIndex;
    const lockedCount = room.submissions.filter(s => s.roundIndex === rIdx && s.locked).length;
    const allLocked = room.players.length > 0 && lockedCount >= room.players.length;
    const timeUp = room.questionEndsAt && now >= room.questionEndsAt + GRACE_MS;
    if (allLocked || timeUp) {
      finalizeRoundMisses(room);
      room.phase = 'REVEAL';
      room.version += 1;
      changed = true;
    }
  }

  if (changed) saveMockRoom(room);
  return room;
}

/** Mirrors rankedPlayers(): roundDelta/tier only exposed in REVEAL. */
function buildLeaderboard(room) {
  const showRound = room.phase === 'REVEAL';
  const rIdx = room.roundIndex;
  const sorted = [...room.players].sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if ((a.totalAnswerMs || 0) !== (b.totalAnswerMs || 0)) return (a.totalAnswerMs || 0) - (b.totalAnswerMs || 0);
    return a.joinedAt - b.joinedAt;
  });
  return sorted.map((p, idx) => {
    const sub = showRound ? room.submissions.find(s => s.playerId === p.playerId && s.roundIndex === rIdx) : null;
    return {
      playerId: p.playerId,
      name: p.name,
      buddy: p.buddy,
      score: p.score,
      depth: p.score * 10,
      rank: idx + 1,
      roundDelta: sub ? sub.score : 0,
      tier: sub ? sub.tier : null,
    };
  });
}

/** Mirrors highlights in screenState (REVEAL only). */
function buildHighlights(room) {
  const rIdx = room.roundIndex;
  const subs = room.submissions.filter(s => s.roundIndex === rIdx && s.locked && s.tier);
  const tierCounts = { plankton: 0, tooclever: 0, schooler: 0, rare: 0, deepcut: 0, krillion: 0 };
  for (const s of subs) tierCounts[s.tier] += 1;

  const nameOf = new Map(room.players.map(p => [p.playerId, p.name]));
  const krillionWinners = subs
    .filter(s => s.tier === 'krillion')
    .map(s => nameOf.get(s.playerId))
    .filter(Boolean);
  const rarestAnswers = [...subs]
    .sort((a, b) => b.score - a.score)
    .slice(0, 3)
    .map(s => ({ name: nameOf.get(s.playerId) || 'Unknown', answer: s.matchedAnswer, tier: s.tier }));

  return { tierCounts, krillionWinners, rarestAnswers };
}

/** Mirrors missedGroups in hostState: locked misses with text only. */
function buildMissedGroups(room) {
  const rIdx = room.roundIndex;
  const misses = room.submissions.filter(s => s.roundIndex === rIdx && s.locked && !s.tier && s.rawAnswer);
  const groups = new Map();
  for (const s of misses) {
    const key = normalize(s.rawAnswer);
    if (!key) continue;
    if (!groups.has(key)) {
      groups.set(key, { normalized: key, rawExamples: [], count: 0, playerIds: [] });
    }
    const g = groups.get(key);
    g.count += 1;
    g.playerIds.push(s.playerId);
    if (g.rawExamples.length < 5 && !g.rawExamples.includes(s.rawAnswer)) {
      g.rawExamples.push(s.rawAnswer);
    }
  }
  return [...groups.values()];
}

/** Mirrors base(): prompt and answeredCount are hidden in LOBBY and SUMMARY. */
function baseDto(room, q, lockedCount) {
  const active = room.phase !== 'LOBBY' && room.phase !== 'SUMMARY';
  return {
    phase: room.phase,
    version: room.version,
    serverNow: Date.now(),
    roundIndex: room.roundIndex,
    totalRounds: room.questions.length,
    questionStartsAt: room.questionStartsAt,
    questionEndsAt: room.questionEndsAt,
    prompt: active && q ? { id: q.id, text: q.text } : null,
    answeredCount: active ? lockedCount : 0,
    totalPlayers: room.players.length,
  };
}

function toScreenDto(room) {
  const q = room.questions[room.roundIndex] || null;
  const lockedCount = room.submissions.filter(s => s.roundIndex === room.roundIndex && s.locked).length;
  const fullBoard = buildLeaderboard(room);
  const leaderboard = (room.phase === 'SUMMARY' ? fullBoard : fullBoard.slice(0, 10)).map(
    ({ playerId, ...row }) => row
  );
  return {
    ...baseDto(room, q, lockedCount),
    players: room.phase === 'LOBBY' ? room.players.map(p => ({ name: p.name, buddy: p.buddy })) : null,
    leaderboard,
    highlights: room.phase === 'REVEAL' ? buildHighlights(room) : null,
  };
}

function toPlayerDto(room, playerId) {
  const q = room.questions[room.roundIndex] || null;
  const lockedCount = room.submissions.filter(s => s.roundIndex === room.roundIndex && s.locked).length;
  const revealed = room.phase === 'REVEAL' || room.phase === 'SUMMARY';
  const meRow = buildLeaderboard(room).find(r => r.playerId === playerId);
  const mePlayer = room.players.find(p => p.playerId === playerId);
  const currentSub = room.submissions.find(s => s.playerId === playerId && s.roundIndex === room.roundIndex);

  const history = room.submissions
    .filter(s => s.playerId === playerId && isRevealedRound(room, s.roundIndex))
    .sort((a, b) => a.roundIndex - b.roundIndex)
    .map(s => ({ roundIndex: s.roundIndex, tier: s.tier, score: s.score }));

  const roundResult =
    revealed && currentSub
      ? {
          tier: currentSub.tier,
          points: currentSub.score,
          roundDelta: currentSub.score,
          matchedAnswer: currentSub.matchedAnswer,
          rawAnswer: currentSub.rawAnswer,
          overridden: !!currentSub.overridden,
        }
      : null;

  return {
    ...baseDto(room, q, lockedCount),
    me: mePlayer
      ? {
          playerId: mePlayer.playerId,
          name: mePlayer.name,
          buddy: mePlayer.buddy,
          score: mePlayer.score,
          depth: mePlayer.score * 10,
          rank: meRow ? meRow.rank : null,
          locked: !!(currentSub && currentSub.locked),
          roundResult,
          history,
        }
      : null,
    acceptedAnswers:
      revealed && q
        ? q.answers.map(a => ({ answer: a.answer, tier: a.tier, points: TIERS[a.tier].score, aliases: a.aliases || [] }))
        : null,
  };
}

function toHostDto(room) {
  const screen = toScreenDto(room);
  const rIdx = room.roundIndex;
  const submissions = room.players.map(p => {
    const s = room.submissions.find(x => x.playerId === p.playerId && x.roundIndex === rIdx);
    return {
      playerId: p.playerId,
      name: p.name,
      locked: !!(s && s.locked),
      rawAnswer: s ? s.rawAnswer ?? s.lastAttempt ?? null : null,
      matchedAnswer: s ? s.matchedAnswer : null,
      tier: s ? s.tier : null,
      score: s ? s.score : 0,
      overridden: !!(s && s.overridden),
    };
  });
  return {
    ...screen,
    questions: room.questions.map(q => ({
      id: q.id,
      text: q.text,
      timerSeconds: q.timerSeconds,
      previewSeconds: q.previewSeconds,
      answerCount: q.answers.length,
    })),
    submissions,
    missedGroups: buildMissedGroups(room),
  };
}

async function mockRequest(method, path, { query = {}, body = {} } = {}) {
  const room = advancePhaseIfNeeded(loadMockRoom());

  if (method === 'POST' && path === '/join') {
    const name = String(body.name || '').trim().slice(0, 24);
    const buddy = String(body.buddy || 'krill').trim();
    const existing = body.playerId ? room.players.find(p => p.playerId === body.playerId) : null;
    if (existing) {
      return { playerId: existing.playerId, state: toPlayerDto(room, existing.playerId) };
    }
    if (room.phase !== 'LOBBY') {
      throw new ApiError(409, 'Game already started.', { success: false, message: 'Game already started.' });
    }
    if (!name) {
      throw new ApiError(400, 'Please enter a diver name.', { success: false, message: 'Please enter a diver name.' });
    }
    const playerId = (crypto.randomUUID ? crypto.randomUUID() : `p_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`);
    room.players.push({ playerId, name, buddy, score: 0, totalAnswerMs: 0, joinedAt: Date.now() });
    room.version += 1;
    saveMockRoom(room);
    return { playerId, state: toPlayerDto(room, playerId) };
  }

  if (method === 'GET' && path === '/state') {
    const playerId = query.playerId;
    return toPlayerDto(room, playerId);
  }

  if (method === 'POST' && path === '/submit') {
    const { playerId, roundIndex, answer = '', confirm = false, final = false } = body;
    const player = room.players.find(p => p.playerId === playerId);
    if (!player) {
      throw new ApiError(404, 'Player not found.', { success: false, message: 'Player not found.' });
    }
    if (room.phase !== 'QUESTION' || roundIndex !== room.roundIndex) {
      const existing = room.submissions.find(s => s.playerId === playerId && s.roundIndex === roundIndex);
      if (existing?.locked) return { accepted: true, status: 'locked' };
      throw new ApiError(409, 'Round is not accepting answers.', { success: false, message: 'Round is not accepting answers.' });
    }
    let sub = room.submissions.find(s => s.playerId === playerId && s.roundIndex === roundIndex);
    if (sub?.locked) {
      return { accepted: true, status: 'locked' };
    }

    const q = room.questions[roundIndex];
    const matched = matchAnswer(answer, q.answers);

    if (!matched && !final) {
      if (!sub) {
        sub = {
          playerId,
          roundIndex,
          rawAnswer: null,
          matchedAnswer: null,
          tier: null,
          score: 0,
          locked: false,
          lastAttempt: String(answer).trim(),
          submittedAt: null,
          answerMs: 0,
          overridden: false,
        };
        room.submissions.push(sub);
      } else {
        sub.lastAttempt = String(answer).trim();
      }
      room.version += 1;
      saveMockRoom(room);
      return { accepted: false, status: 'rejected', message: 'No echo — try another answer' };
    }

    if (matched && matched.correction && !confirm && !final) {
      return { accepted: false, status: 'confirm', suggestion: matched.answer };
    }

    const now = Date.now();
    const answerMs = room.questionStartsAt ? Math.max(0, now - room.questionStartsAt) : 0;
    const tier = matched ? matched.tier : null;
    const score = tier ? (TIERS[tier]?.score || 0) : 0;

    if (!sub) {
      sub = { playerId, roundIndex };
      room.submissions.push(sub);
    }
    Object.assign(sub, {
      rawAnswer: String(answer).trim(),
      matchedAnswer: matched ? matched.answer : null,
      tier,
      score,
      locked: true,
      lastAttempt: String(answer).trim(),
      submittedAt: now,
      answerMs,
      overridden: false,
    });

    room.version += 1;
    advancePhaseIfNeeded(room);
    saveMockRoom(room);
    return { accepted: true, status: 'locked' };
  }

  if (method === 'GET' && path === '/screen/state') {
    return toScreenDto(room);
  }

  if (method === 'GET' && path === '/host/state') {
    return toHostDto(room);
  }

  if (method === 'GET' && path === '/host/config/default') {
    return { ok: true, totalRounds: SAMPLE_QUESTIONS.length, questions: structuredClone(SAMPLE_QUESTIONS) };
  }

  if (method === 'POST' && path === '/host/action') {
    const { action, payload = {} } = body;
    const now = Date.now();

    if (action === 'start') {
      if (!room.questions.length) {
        throw new ApiError(400, 'No questions configured.', { success: false, message: 'No questions configured.' });
      }
      room.roundIndex = 0;
      const q = room.questions[0];
      room.phase = 'COUNTDOWN';
      room.questionStartsAt = now + (q.previewSeconds || 3) * 1000;
      room.questionEndsAt = room.questionStartsAt + (q.timerSeconds || 25) * 1000;
      room.version += 1;
    } else if (action === 'end_round') {
      if (room.phase === 'COUNTDOWN' || room.phase === 'QUESTION') {
        finalizeRoundMisses(room);
        room.phase = 'REVEAL';
        room.version += 1;
      }
    } else if (action === 'next') {
      if (room.roundIndex + 1 < room.questions.length) {
        room.roundIndex += 1;
        const q = room.questions[room.roundIndex];
        room.phase = 'COUNTDOWN';
        room.questionStartsAt = now + (q.previewSeconds || 3) * 1000;
        room.questionEndsAt = room.questionStartsAt + (q.timerSeconds || 25) * 1000;
      } else {
        room.phase = 'SUMMARY';
      }
      room.version += 1;
    } else if (action === 'end_game') {
      finalizeRoundMisses(room);
      room.phase = 'SUMMARY';
      room.version += 1;
    } else if (action === 'reset') {
      const fresh = createDefaultRoom();
      fresh.questions = room.questions;
      fresh.version = room.version + 1;
      saveMockRoom(fresh);
      return { ok: true, state: toHostDto(fresh) };
    } else if (action === 'remove_player') {
      room.players = room.players.filter(p => p.playerId !== payload.playerId);
      room.submissions = room.submissions.filter(s => s.playerId !== payload.playerId);
      room.version += 1;
    } else if (action === 'override') {
      const { roundIndex = room.roundIndex, rawAnswer, playerId, tier } = payload;
      if (!VALID_TIERS.includes(tier)) {
        throw new ApiError(400, 'Unknown tier.', { success: false, message: 'Unknown tier.' });
      }
      const score = TIERS[tier].score;
      const normTarget = rawAnswer ? normalize(rawAnswer) : null;
      for (const s of room.submissions) {
        if (s.roundIndex !== roundIndex) continue;
        const matchByPlayer = playerId && s.playerId === playerId;
        const matchByText = normTarget && s.rawAnswer && normalize(s.rawAnswer) === normTarget;
        if ((matchByPlayer || matchByText) && s.locked && s.tier === null) {
          s.tier = tier;
          s.score = score;
          s.matchedAnswer = s.rawAnswer;
          s.overridden = true;
        }
      }
      room.version += 1;
    } else {
      throw new ApiError(400, `Unknown action: ${action}`, { success: false, message: `Unknown action: ${action}` });
    }

    saveMockRoom(room);
    return { ok: true, state: toHostDto(room) };
  }

  if (method === 'POST' && path === '/host/config') {
    if (room.phase !== 'LOBBY' && room.phase !== 'SUMMARY') {
      throw new ApiError(409, 'Questions can only change in the lobby or after the game.', {
        success: false,
        message: 'Questions can only change in the lobby or after the game.',
      });
    }
    if (body.useDefault === true) {
      room.questions = structuredClone(SAMPLE_QUESTIONS);
      room.version += 1;
      saveMockRoom(room);
      return { ok: true, totalRounds: room.questions.length };
    }
    const questions = body.questions;
    if (!Array.isArray(questions) || !questions.length) {
      throw new ApiError(400, 'questions must be a non-empty array.', {
        success: false,
        message: 'questions must be a non-empty array.',
      });
    }
    for (const q of questions) {
      if (!q.text || !Array.isArray(q.answers) || !q.answers.length) {
        throw new ApiError(400, 'Each question needs text and answers.', {
          success: false,
          message: 'Each question needs text and answers.',
        });
      }
      for (const a of q.answers) {
        if (!a.answer || !VALID_TIERS.includes(a.tier)) {
          throw new ApiError(400, `Invalid answer or tier: ${a.tier}`, {
            success: false,
            message: `Invalid answer or tier: ${a.tier}`,
          });
        }
      }
    }
    room.questions = questions.map((q, idx) => ({
      id: q.id || `q${idx + 1}`,
      text: q.text,
      timerSeconds: Number(q.timerSeconds) || 25,
      previewSeconds: Number(q.previewSeconds) || 3,
      answers: q.answers,
    }));
    room.version += 1;
    saveMockRoom(room);
    return { ok: true, totalRounds: room.questions.length };
  }

  throw new ApiError(404, `Unknown mock endpoint: ${method} ${path}`, {
    success: false,
    message: `Unknown mock endpoint: ${method} ${path}`,
  });
}
