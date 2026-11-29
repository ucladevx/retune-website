import { api, getServerNow, startPolling } from './api.mjs?v=2';
import { Ocean } from './ocean.mjs';
import { tierImage } from './presentation.mjs';
import { TIERS } from './rules.mjs';

const els = {
  canvas: document.getElementById('ocean-canvas'),
  phasePill: document.getElementById('screen-phase'),
  playersPill: document.getElementById('screen-players'),

  viewLobby: document.getElementById('view-lobby'),
  joinUrl: document.getElementById('join-url'),
  lobbyPlayers: document.getElementById('lobby-players'),

  viewQuestion: document.getElementById('view-question'),
  qRoundPill: document.getElementById('q-round-pill'),
  qTimer: document.getElementById('q-timer'),
  qPrompt: document.getElementById('q-prompt'),
  qProgressFill: document.getElementById('q-progress-fill'),
  qProgressText: document.getElementById('q-progress-text'),

  viewReveal: document.getElementById('view-reveal'),
  revealHeading: document.getElementById('reveal-heading'),
  revealHighlights: document.getElementById('reveal-highlights'),
  revealLeaderboard: document.getElementById('reveal-leaderboard'),

  viewSummary: document.getElementById('view-summary'),
  summaryPodium: document.getElementById('summary-podium'),
  summaryLeaderboard: document.getElementById('summary-leaderboard'),
};

const ocean = new Ocean(els.canvas, null);
let latestState = null;

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function buildJoinUrl() {
  const url = new URL('./', window.location.href);
  return url.origin + url.pathname;
}

function hideAll() {
  els.viewLobby.classList.add('hidden');
  els.viewQuestion.classList.add('hidden');
  els.viewReveal.classList.add('hidden');
  els.viewSummary.classList.add('hidden');
}

function renderBoardRows(rows) {
  return rows
    .map((r, i) => {
      const tierBadge = r.tier ? tierImage(r.tier) : '';
      const delta = r.roundDelta ? `<span class="delta-tag">+${r.roundDelta}</span>` : '';
      return `
        <div class="board-row ${i === 0 ? 'top1' : ''}">
          <div class="board-left">
            <span>#${r.rank}</span>
            <img src="./assets/${escapeHtml(r.buddy || 'krill')}.svg" alt="">
            <span>${escapeHtml(r.name)}</span>
            ${tierBadge}
          </div>
          <div class="board-right">
            ${delta}
            <span>${r.depth}m</span>
          </div>
        </div>
      `;
    })
    .join('');
}

function renderHighlights(highlights) {
  if (!highlights) return '';
  const winners = highlights.krillionWinners?.length
    ? highlights.krillionWinners.map(name => `<div>${escapeHtml(name)}</div>`).join('')
    : '<div style="opacity:.7">No Krillions this round</div>';

  const rarest = highlights.rarestAnswers?.length
    ? highlights.rarestAnswers
        .map(r => `<div>${tierImage(r.tier)} ${escapeHtml(r.name)}: ${escapeHtml(r.answer)}</div>`)
        .join('')
    : '<div style="opacity:.7">No rare pulls yet</div>';

  const counts = highlights.tierCounts || {};
  const breakdown = Object.entries(TIERS)
    .map(([key, info]) => `<span style="color:${info.color};margin-right:10px">${info.name}: ${counts[key] || 0}</span>`)
    .join('');

  return `
    <div class="highlight-box"><h3>ONE IN A KRILLION</h3>${winners}</div>
    <div class="highlight-box"><h3>DEEPEST PULLS</h3>${rarest}</div>
    <div class="highlight-box"><h3>TIER BREAKDOWN</h3><div>${breakdown}</div></div>
  `;
}

function render(state) {
  latestState = state;
  els.phasePill.textContent = state.phase;
  els.playersPill.textContent = `${state.totalPlayers} diver${state.totalPlayers === 1 ? '' : 's'}`;

  hideAll();

  if (state.phase === 'LOBBY') {
    ocean.setPhase('intro');
    els.viewLobby.classList.remove('hidden');
    els.joinUrl.textContent = buildJoinUrl();
    els.lobbyPlayers.innerHTML = (state.players || [])
      .map(p => `<span class="player-chip"><img src="./assets/${escapeHtml(p.buddy || 'krill')}.svg" alt="">${escapeHtml(p.name)}</span>`)
      .join('');
  } else if (state.phase === 'COUNTDOWN' || state.phase === 'QUESTION') {
    ocean.setPhase(state.phase === 'COUNTDOWN' ? 'preview' : 'answering');
    els.viewQuestion.classList.remove('hidden');
    els.qRoundPill.textContent = `ROUND ${state.roundIndex + 1} / ${state.totalRounds}`;
    els.qPrompt.textContent = state.prompt?.text || '';
    const pct = state.totalPlayers ? Math.round((state.answeredCount / state.totalPlayers) * 100) : 0;
    els.qProgressFill.style.width = `${pct}%`;
    els.qProgressText.textContent = `${state.answeredCount} / ${state.totalPlayers} answered`;
  } else if (state.phase === 'REVEAL') {
    ocean.setPhase('landed');
    els.viewReveal.classList.remove('hidden');
    els.revealHeading.textContent = `ROUND ${state.roundIndex + 1} / ${state.totalRounds} — LEADERBOARD`;
    els.revealHighlights.innerHTML = renderHighlights(state.highlights);
    els.revealLeaderboard.innerHTML = renderBoardRows(state.leaderboard || []);
  } else if (state.phase === 'SUMMARY') {
    ocean.setPhase('surface');
    els.viewSummary.classList.remove('hidden');
    const board = state.leaderboard || [];
    const top3 = board.slice(0, 3);
    els.summaryPodium.innerHTML = top3
      .map(
        (p, idx) => `
          <div class="podium-slot ${idx === 0 ? 'first' : ''}">
            <div style="font-size:28px;color:var(--gold)">#${p.rank}</div>
            <img src="./assets/${escapeHtml(p.buddy || 'krill')}.svg" width="44" height="44" alt="">
            <div style="font-size:30px">${escapeHtml(p.name)}</div>
            <div style="font-size:24px;color:var(--accent)">${p.depth}m (${p.score} pts)</div>
          </div>
        `
      )
      .join('');
    els.summaryLeaderboard.innerHTML = renderBoardRows(board);
  }
}

function timerLoop() {
  if (latestState && (latestState.phase === 'COUNTDOWN' || latestState.phase === 'QUESTION')) {
    const now = getServerNow();
    if (latestState.phase === 'COUNTDOWN' && latestState.questionStartsAt) {
      const s = Math.max(0, Math.ceil((latestState.questionStartsAt - now) / 1000));
      els.qTimer.textContent = s > 0 ? `STARTING IN ${s}` : 'GO!';
      els.qTimer.classList.remove('urgent');
    } else if (latestState.phase === 'QUESTION' && latestState.questionEndsAt) {
      const s = Math.max(0, Math.ceil((latestState.questionEndsAt - now) / 1000));
      els.qTimer.textContent = `${s}s`;
      els.qTimer.classList.toggle('urgent', s <= 3);
    }
  }
  requestAnimationFrame(timerLoop);
}

els.joinUrl.textContent = buildJoinUrl();
requestAnimationFrame(timerLoop);
startPolling(signal => api.getScreenState(signal), render);
