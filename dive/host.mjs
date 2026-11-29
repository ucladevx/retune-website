import { api, ApiError, startPolling } from './api.mjs?v=2';
import { VALID_TIERS } from './config.mjs';
import { Ocean } from './ocean.mjs';
import { TIERS } from './rules.mjs';

const els = {
  canvas: document.getElementById('ocean-canvas'),
  phasePill: document.getElementById('host-phase'),
  roundPill: document.getElementById('host-round'),
  answeredPill: document.getElementById('host-answered'),
  hostStatus: document.getElementById('host-status'),

  btnStart: document.getElementById('btn-start'),
  btnEndRound: document.getElementById('btn-end-round'),
  btnNext: document.getElementById('btn-next'),
  btnEndGame: document.getElementById('btn-end-game'),
  btnReset: document.getElementById('btn-reset'),

  missedGroupsList: document.getElementById('missed-groups-list'),
  playersList: document.getElementById('players-list'),

  configJson: document.getElementById('config-json'),
  btnUploadConfig: document.getElementById('btn-upload-config'),
  btnLoadDefault: document.getElementById('btn-load-default'),
  btnLoadSample: document.getElementById('btn-load-sample'),
  configStatus: document.getElementById('config-status'),
};

new Ocean(els.canvas, null);

let latestState = null;
let actionInFlight = false;
let configInFlight = false;

const SAMPLE_TEMPLATE = {
  questions: [
    {
      id: 'q1',
      text: 'Name a classic pizza topping',
      timerSeconds: 25,
      previewSeconds: 3,
      answers: [
        { answer: 'Pepperoni', tier: 'plankton', aliases: ['pep'] },
        { answer: 'Pineapple', tier: 'tooclever' },
        { answer: 'Mushrooms', tier: 'schooler', aliases: ['mushroom'] },
        { answer: 'Jalapenos', tier: 'rare', aliases: ['jalapeno'] },
        { answer: 'Anchovies', tier: 'deepcut' },
        { answer: 'Artichoke Hearts', tier: 'krillion', aliases: ['artichoke'] },
      ],
    },
  ],
};

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function setStatus(el, msg, isErr = false) {
  el.textContent = msg;
  el.className = `status-msg ${isErr ? 'err' : 'ok'}`;
}

function tierOptionsHtml(selected = 'schooler') {
  return VALID_TIERS.map(t => `<option value="${t}" ${t === selected ? 'selected' : ''}>${TIERS[t].name} (${TIERS[t].score})</option>`).join('');
}

function syncButtonStates() {
  const phase = latestState?.phase;
  els.btnStart.disabled = actionInFlight || phase !== 'LOBBY';
  els.btnEndRound.disabled = actionInFlight || (phase !== 'COUNTDOWN' && phase !== 'QUESTION');
  els.btnNext.disabled = actionInFlight || phase !== 'REVEAL';
  els.btnEndGame.disabled = actionInFlight || phase === 'LOBBY' || phase === 'SUMMARY' || !phase;
  els.btnReset.disabled = actionInFlight;
  const canConfig = phase === 'LOBBY' || phase === 'SUMMARY';
  els.btnUploadConfig.disabled = configInFlight || !canConfig;
  els.btnLoadDefault.disabled = configInFlight || !canConfig;
}

async function runAction(action, payload, btn = null, busyLabel = 'WORKING...') {
  if (actionInFlight) return;
  actionInFlight = true;
  const origText = btn ? btn.textContent : null;
  if (btn) {
    btn.disabled = true;
    btn.textContent = busyLabel;
  }
  syncButtonStates();
  try {
    const res = await api.hostAction(action, payload);
    setStatus(els.hostStatus, `Action "${action}" succeeded.`);
    if (res.state) render(res.state);
  } catch (err) {
    setStatus(els.hostStatus, err instanceof ApiError ? err.message : `Action "${action}" failed.`, true);
  } finally {
    actionInFlight = false;
    if (btn && origText !== null) btn.textContent = origText;
    syncButtonStates();
  }
}

els.btnStart.addEventListener('click', () => runAction('start', undefined, els.btnStart, 'STARTING...'));
els.btnEndRound.addEventListener('click', () => runAction('end_round', undefined, els.btnEndRound, 'ENDING...'));
els.btnNext.addEventListener('click', () => runAction('next', undefined, els.btnNext, 'ADVANCING...'));
els.btnEndGame.addEventListener('click', () => runAction('end_game', undefined, els.btnEndGame, 'ENDING...'));
els.btnReset.addEventListener('click', () => {
  if (window.confirm('Reset the room back to LOBBY and clear all players/scores?')) {
    runAction('reset', undefined, els.btnReset, 'RESETTING...');
  }
});

async function loadDefaultIntoEditor(silent = false) {
  try {
    const res = await api.getDefaultConfig();
    if (Array.isArray(res?.questions)) {
      els.configJson.value = JSON.stringify({ questions: res.questions }, null, 2);
      if (!silent) setStatus(els.configStatus, `Loaded default questions into editor (${res.totalRounds ?? res.questions.length} rounds).`);
    }
  } catch (err) {
    if (!silent) {
      setStatus(els.configStatus, err instanceof ApiError ? err.message : 'Failed to fetch default questions.', true);
    }
  }
}

els.btnLoadDefault.addEventListener('click', async () => {
  if (configInFlight) return;
  configInFlight = true;
  const origText = els.btnLoadDefault.textContent;
  els.btnLoadDefault.textContent = 'LOADING...';
  syncButtonStates();
  try {
    const res = await api.hostConfigDefault();
    setStatus(els.configStatus, `Loaded default questions (${res.totalRounds} rounds).`);
    loadDefaultIntoEditor(true);
    const fresh = await api.getHostState();
    if (fresh) render(fresh);
  } catch (err) {
    setStatus(els.configStatus, err instanceof ApiError ? err.message : 'Failed to load default questions.', true);
  } finally {
    configInFlight = false;
    els.btnLoadDefault.textContent = origText;
    syncButtonStates();
  }
});

els.btnLoadSample.addEventListener('click', () => {
  loadDefaultIntoEditor(false);
});

function validateQuestionsConfig(parsed) {
  if (!parsed || !Array.isArray(parsed.questions) || !parsed.questions.length) {
    return 'JSON must have a non-empty "questions" array.';
  }
  for (let i = 0; i < parsed.questions.length; i++) {
    const q = parsed.questions[i];
    if (!q || typeof q.text !== 'string' || !q.text.trim()) {
      return `Question #${i + 1} is missing a non-empty "text" field.`;
    }
    if (!Array.isArray(q.answers) || !q.answers.length) {
      return `Question #${i + 1} must have a non-empty "answers" array.`;
    }
    for (let j = 0; j < q.answers.length; j++) {
      const a = q.answers[j];
      if (!a || typeof a.answer !== 'string' || !a.answer.trim()) {
        return `Question #${i + 1}, Answer #${j + 1} is missing "answer" (use "answer", not "text").`;
      }
      if (!VALID_TIERS.includes(a.tier)) {
        return `Question #${i + 1}, Answer "${a.answer}" has invalid tier "${a.tier}". Must be one of: ${VALID_TIERS.join(', ')}.`;
      }
    }
  }
  return null;
}

els.btnUploadConfig.addEventListener('click', async () => {
  if (configInFlight) return;
  let parsed;
  try {
    parsed = JSON.parse(els.configJson.value);
  } catch (err) {
    setStatus(els.configStatus, `Invalid JSON: ${err.message}`, true);
    return;
  }

  const errMsg = validateQuestionsConfig(parsed);
  if (errMsg) {
    setStatus(els.configStatus, errMsg, true);
    return;
  }

  configInFlight = true;
  const origText = els.btnUploadConfig.textContent;
  els.btnUploadConfig.textContent = 'UPLOADING...';
  syncButtonStates();
  try {
    const res = await api.hostConfig(parsed.questions);
    setStatus(els.configStatus, `Uploaded ${res.totalRounds} round(s) successfully.`);
    const fresh = await api.getHostState();
    if (fresh) render(fresh);
  } catch (err) {
    setStatus(els.configStatus, err instanceof ApiError ? err.message : 'Upload failed.', true);
  } finally {
    configInFlight = false;
    els.btnUploadConfig.textContent = origText;
    syncButtonStates();
  }
});

function render(state) {
  latestState = state;
  const { phase, roundIndex, totalRounds, answeredCount, totalPlayers } = state;

  els.phasePill.textContent = phase;
  els.roundPill.textContent = `Round ${roundIndex + 1} / ${totalRounds}`;
  els.answeredPill.textContent = `${answeredCount} / ${totalPlayers} answered`;

  syncButtonStates();

  // Missed groups override list
  const groups = state.missedGroups || [];
  if (!groups.length) {
    els.missedGroupsList.innerHTML = '<div style="opacity:.65;font-size:21px">No missed answers to override.</div>';
  } else {
    els.missedGroupsList.innerHTML = groups
      .map(
        (g, idx) => `
          <div class="list-item">
            <div>
              <strong>"${escapeHtml(g.rawExamples?.[0] || g.normalized)}"</strong>
              <span style="opacity:.75">(${g.count} player${g.count === 1 ? '' : 's'})</span>
            </div>
            <div style="display:flex;gap:6px;align-items:center">
              <select class="tier-select" id="mg-tier-${idx}">${tierOptionsHtml('schooler')}</select>
              <button class="btn small gold" data-override-raw="${escapeHtml(g.rawExamples?.[0] || g.normalized)}" data-select-id="mg-tier-${idx}">ACCEPT</button>
            </div>
          </div>
        `
      )
      .join('');

    els.missedGroupsList.querySelectorAll('[data-override-raw]').forEach(btn => {
      btn.addEventListener('click', () => {
        const rawAnswer = btn.dataset.overrideRaw;
        const tier = document.getElementById(btn.dataset.selectId).value;
        runAction('override', { roundIndex: state.roundIndex, rawAnswer, tier }, btn, 'SAVING...');
      });
    });
  }

  // Players & current round submissions
  const players = state.players || [];
  const subs = state.submissions || [];
  const rows = subs.length
    ? subs.map(s => ({
        playerId: s.playerId,
        name: s.name || s.playerName || 'Diver',
        sub: s,
      }))
    : players.map(p => ({
        playerId: p.playerId,
        name: p.name,
        sub: null,
      }));

  if (!rows.length) {
    els.playersList.innerHTML = '<div style="opacity:.65;font-size:21px">No players joined yet.</div>';
  } else {
    els.playersList.innerHTML = rows
      .map((row, idx) => {
        const sub = row.sub;
        const subLabel =
          phase === 'LOBBY'
            ? 'Ready'
            : sub
              ? sub.tier
                ? `${TIERS[sub.tier]?.name || sub.tier} (${escapeHtml(sub.matchedAnswer || sub.rawAnswer)})`
                : sub.locked
                  ? `Miss ("${escapeHtml(sub.rawAnswer || sub.lastAttempt || '')}")`
                  : 'Typing...'
              : '—';
        return `
          <div class="list-item">
            <div>
              <strong>${escapeHtml(row.name)}</strong>
              <span style="opacity:.8;margin-left:8px">${subLabel}</span>
            </div>
            <div style="display:flex;gap:6px;align-items:center">
              ${
                phase === 'REVEAL' && row.playerId
                  ? `<select class="tier-select" id="p-tier-${idx}">${tierOptionsHtml(sub?.tier || 'schooler')}</select>
                     <button class="btn small gold" data-override-player="${escapeHtml(row.playerId)}" data-select-id="p-tier-${idx}">SET</button>`
                  : ''
              }
              ${
                row.playerId
                  ? `<button class="btn small danger" data-remove-player="${escapeHtml(row.playerId)}">KICK</button>`
                  : ''
              }
            </div>
          </div>
        `;
      })
      .join('');

    els.playersList.querySelectorAll('[data-override-player]').forEach(btn => {
      btn.addEventListener('click', () => {
        const playerId = btn.dataset.overridePlayer;
        const tier = document.getElementById(btn.dataset.selectId).value;
        runAction('override', { roundIndex: state.roundIndex, playerId, tier }, btn, 'SAVING...');
      });
    });

    els.playersList.querySelectorAll('[data-remove-player]').forEach(btn => {
      btn.addEventListener('click', () => {
        runAction('remove_player', { playerId: btn.dataset.removePlayer }, btn, 'REMOVING...');
      });
    });
  }
}

loadDefaultIntoEditor(true);
startPolling(
  signal => api.getHostState(signal),
  render,
  err => setStatus(els.hostStatus, err instanceof ApiError ? err.message : 'Polling error', true)
);
