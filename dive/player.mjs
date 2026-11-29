import { api, ApiError, getServerNow, onRateLimit, startPolling } from './api.mjs?v=2';
import { GRACE_MS } from './config.mjs';
import { Ocean } from './ocean.mjs';
import { diveChart, DROP_MS, easeInOut, easeOut, tierImage } from './presentation.mjs';
import { TIERS } from './rules.mjs';
import { Sound } from './sound.mjs';

const STORAGE_KEY = 'krillion_player_v1';
const BUDDIES = ['krill', 'plankton', 'tooclever', 'schooler', 'rare', 'deepcut', 'evil'];
const RING_CIRCUMFERENCE = 2 * Math.PI * 27;

const els = {
  game: document.getElementById('game'),
  canvas: document.getElementById('ocean-canvas'),
  flash: document.getElementById('flash'),
  mascot: document.getElementById('mascot'),
  mascotImg: document.getElementById('mascot-img'),
  hudDepth: document.getElementById('hud-depth'),
  hudRank: document.getElementById('hud-rank'),
  roundDots: document.getElementById('round-dots'),
  muteBtn: document.getElementById('mute-btn'),

  joinPanel: document.getElementById('join-panel'),
  joinForm: document.getElementById('join-form'),
  nameInput: document.getElementById('name-input'),
  buddyRow: document.getElementById('buddy-row'),
  joinBtn: document.getElementById('join-btn'),
  joinError: document.getElementById('join-error'),

  lobbyPanel: document.getElementById('lobby-panel'),
  lobbyWelcome: document.getElementById('lobby-welcome'),
  lobbyCount: document.getElementById('lobby-count'),
  lobbyChips: document.getElementById('lobby-chips'),

  promptCard: document.getElementById('prompt-card'),
  roundLabel: document.getElementById('round-label'),
  timerRing: document.getElementById('timer-ring'),
  timerProgress: document.getElementById('timer-progress'),
  timerLabel: document.getElementById('timer-label'),
  promptText: document.getElementById('prompt-text'),
  countdownBanner: document.getElementById('countdown-banner'),

  answerForm: document.getElementById('answer-form'),
  answerInput: document.getElementById('answer-input'),
  submitBtn: document.getElementById('submit-btn'),
  feedbackMsg: document.getElementById('feedback-msg'),
  confirmBox: document.getElementById('confirm-box'),
  confirmText: document.getElementById('confirm-text'),
  confirmYes: document.getElementById('confirm-yes'),
  confirmNo: document.getElementById('confirm-no'),

  waitingBox: document.getElementById('waiting-box'),
  waitingProgress: document.getElementById('waiting-progress'),

  revealPanel: document.getElementById('reveal-panel'),
  revealTierBadge: document.getElementById('reveal-tier-badge'),
  revealScore: document.getElementById('reveal-score'),
  revealAnswer: document.getElementById('reveal-answer'),
  revealTotal: document.getElementById('reveal-total'),
  acceptedList: document.getElementById('accepted-list'),

  summaryPanel: document.getElementById('summary-panel'),
  summaryStats: document.getElementById('summary-stats'),
  summaryChart: document.getElementById('summary-chart'),
  summaryHistory: document.getElementById('summary-history'),

  toast: document.getElementById('toast'),
  fallingAnswer: document.getElementById('falling-answer'),
  tierLines: document.getElementById('tier-lines'),
  plungeReadout: document.getElementById('plunge-readout'),
};

const ocean = new Ocean(els.canvas, els.mascot);
const sound = new Sound();

let selectedBuddy = 'krill';
let playerSession = loadSession();
let latestState = null;
let poller = null;

let lastPhase = null;
let lastRoundIndex = -1;
let lastPlungedRoundIndex = -1;
let lastRenderedRevealSig = null;
let pendingSuggestion = null;
let lockedRoundIndex = -1;
let submitInFlight = false;
let finalSentForRound = -1;
let lastTickSecond = -1;
let plungeAnimId = null;
let settleAnimId = null;
let settleTimeoutId = null;
let toastTimer = null;

function setVisualPhase(phase, tier) {
  document.body.dataset.phase = phase;
  if (tier !== undefined) {
    document.body.dataset.tier = tier || 'miss';
  }
  ocean.setPhase(phase);
}

function setMascotBuddy(buddy, gold = false) {
  els.mascot.dataset.buddy = buddy;
  els.mascot.classList.toggle('gold', !!gold);
  const sprite = buddy === 'krill' && gold ? 'krill-gold' : buddy;
  els.mascotImg.src = `./assets/${sprite}.svg`;
}

function hasKrillionHit(me) {
  if (!me) return false;
  if (me.roundResult?.tier === 'krillion') return true;
  return Array.isArray(me.history) && me.history.some(h => h.tier === 'krillion');
}

function triggerFlash(color) {
  if (!els.flash) return;
  els.flash.style.background = color;
  els.flash.classList.remove('on');
  void els.flash.offsetWidth;
  els.flash.classList.add('on');
}

function triggerShake() {
  if (!els.game) return;
  els.game.classList.remove('shake');
  void els.game.offsetWidth;
  els.game.classList.add('shake');
  setTimeout(() => els.game.classList.remove('shake'), 500);
}

function cancelDiveAnimations() {
  if (plungeAnimId) {
    cancelAnimationFrame(plungeAnimId);
    plungeAnimId = null;
  }
  if (settleAnimId) {
    cancelAnimationFrame(settleAnimId);
    settleAnimId = null;
  }
  if (settleTimeoutId) {
    clearTimeout(settleTimeoutId);
    settleTimeoutId = null;
  }
}

function animateDepthSettle(fromDepth, toDepth, gold = false) {
  if (settleAnimId) cancelAnimationFrame(settleAnimId);
  const started = performance.now();
  const duration = gold ? 1100 : 700;
  function frame(now) {
    const p = Math.min(1, (now - started) / duration);
    const e = 1 - (1 - p) ** 4;
    const live = fromDepth + (toDepth - fromDepth) * e;
    ocean.depth = live;
    els.hudDepth.textContent = `${Math.round(live)}m`;
    if (p < 1) {
      settleAnimId = requestAnimationFrame(frame);
    } else {
      settleAnimId = null;
      ocean.depth = toDepth;
      els.hudDepth.textContent = `${Math.round(toDepth)}m`;
      if (gold) {
        els.hudDepth.classList.remove('slam');
        els.revealScore.classList.remove('slam');
        void els.hudDepth.offsetWidth;
        els.hudDepth.classList.add('slam');
        els.revealScore.classList.add('slam');
        setTimeout(() => {
          els.hudDepth.classList.remove('slam');
          els.revealScore.classList.remove('slam');
        }, 520);
      }
    }
  }
  settleAnimId = requestAnimationFrame(frame);
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function showToast(msg, ms = 2600) {
  els.toast.textContent = msg;
  els.toast.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => els.toast.classList.add('hidden'), ms);
}

onRateLimit(msg => showToast(msg, 2200));

function loadSession() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function saveSession(session) {
  playerSession = session;
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(session));
  } catch {
    // ignore
  }
}

function renderBuddyPicker() {
  els.buddyRow.innerHTML = BUDDIES.map(
    b => `<button type="button" class="buddy-btn ${b === selectedBuddy ? 'selected' : ''}" data-buddy="${b}" aria-label="${b}"><img src="./assets/${b}.svg" alt=""></button>`
  ).join('');
  els.buddyRow.querySelectorAll('.buddy-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      selectedBuddy = btn.dataset.buddy;
      setMascotBuddy(selectedBuddy, false);
      renderBuddyPicker();
    });
  });
}

els.muteBtn.addEventListener('click', () => {
  sound.init();
  sound.mute(!sound.muted);
  els.muteBtn.textContent = sound.muted ? 'SFX OFF' : 'SFX ON';
});

els.joinForm.addEventListener('submit', async e => {
  e.preventDefault();
  await sound.init();
  const name = els.nameInput.value.trim();
  if (!name) return;

  els.joinBtn.disabled = true;
  els.joinError.classList.add('hidden');
  try {
    const res = await api.join({ name, buddy: selectedBuddy });
    saveSession({ playerId: res.playerId, name, buddy: selectedBuddy });
    setMascotBuddy(selectedBuddy, false);
    sound.event('begin');
    startPlayerPolling();
    if (res.state) applyState(res.state);
  } catch (err) {
    els.joinError.textContent = err instanceof ApiError ? err.message : 'Could not join game.';
    els.joinError.classList.remove('hidden');
  } finally {
    els.joinBtn.disabled = false;
  }
});

const FINAL_RETRY_MAX = 8;

function isRetryableSubmitError(err) {
  // Network failures (no ApiError) and timeouts/server errors are worth retrying.
  if (!(err instanceof ApiError)) return true;
  return err.status === 408 || err.status === 429 || err.status >= 500;
}

// The auto-submit at t = 0 is one-shot from the timer loop, so a dropped request
// would otherwise lose the player's answer. Retry it until the grace window closes.
function scheduleFinalRetry({ answer, roundIndex, attempt, err }) {
  if (!isRetryableSubmitError(err) || attempt >= FINAL_RETRY_MAX) return;
  const delay = Math.min(1500, 400 * (attempt + 1));
  setTimeout(() => {
    if (!latestState || latestState.roundIndex !== roundIndex) return;
    if (latestState.phase === 'REVEAL' || lockedRoundIndex === roundIndex) return;
    if (getServerNow() > (latestState.questionEndsAt ?? 0) + GRACE_MS) return;
    submitAnswer({ answer, final: true, attempt: attempt + 1 });
  }, delay);
}

async function submitAnswer({ answer, confirm = false, final = false, attempt = 0 }) {
  if (!playerSession || !latestState) return;
  const roundIndex = latestState.roundIndex;
  if (lockedRoundIndex === roundIndex && !final) return;
  if (submitInFlight && !final) return;
  if (!final) {
    submitInFlight = true;
    els.submitBtn.disabled = true;
    els.confirmYes.disabled = true;
    els.submitBtn.textContent = 'SENDING...';
    if (confirm) els.confirmYes.textContent = 'SENDING...';
  }
  try {
    const res = await api.submit({
      playerId: playerSession.playerId,
      roundIndex,
      answer,
      confirm,
      final,
    });

    // If phase moved to REVEAL while in flight, ignore silently
    if (latestState && latestState.phase === 'REVEAL') return;

    if (res.accepted && res.status === 'locked') {
      lockedRoundIndex = roundIndex;
      pendingSuggestion = null;
      els.confirmBox.classList.add('hidden');
      els.answerForm.classList.add('hidden');
      els.waitingBox.classList.remove('hidden');
      els.feedbackMsg.textContent = '';
      if (!final) {
        sound.event('submit');
        ocean.burst('#4de3ff', 18);
      }
      return;
    }

    if (!res.accepted && res.status === 'confirm') {
      pendingSuggestion = res.suggestion;
      els.confirmText.textContent = `Did you mean "${res.suggestion}"?`;
      els.confirmBox.classList.remove('hidden');
      els.feedbackMsg.textContent = '';
      return;
    }

    if (!res.accepted && res.status === 'rejected') {
      pendingSuggestion = null;
      els.confirmBox.classList.add('hidden');
      els.feedbackMsg.textContent = res.message || 'No echo — try another answer';
      els.answerInput.classList.remove('shake');
      void els.answerInput.offsetWidth;
      els.answerInput.classList.add('shake');
      sound.event('reject');
    }
  } catch (err) {
    if (latestState && latestState.phase === 'REVEAL') return;
    if (final) {
      scheduleFinalRetry({ answer, roundIndex, attempt, err });
      return;
    }
    els.feedbackMsg.textContent = err instanceof ApiError ? err.message : 'Submit failed — try again';
  } finally {
    if (!final) {
      submitInFlight = false;
      els.submitBtn.disabled = false;
      els.confirmYes.disabled = false;
      els.submitBtn.textContent = 'DIVE';
      els.confirmYes.textContent = 'YES, LOCK IN';
    }
  }
}

els.answerForm.addEventListener('submit', e => {
  e.preventDefault();
  sound.init().catch(() => {});
  const val = els.answerInput.value.trim();
  if (!val) return;
  submitAnswer({ answer: val });
});

els.answerInput.addEventListener('input', () => {
  const rect = els.answerInput.getBoundingClientRect();
  ocean.typeAt(rect.left + rect.width / 2, rect.top, 1);
  if (pendingSuggestion) {
    pendingSuggestion = null;
    els.confirmBox.classList.add('hidden');
  }
});

els.confirmYes.addEventListener('click', () => {
  if (!pendingSuggestion) return;
  submitAnswer({ answer: pendingSuggestion, confirm: true });
});

els.confirmNo.addEventListener('click', () => {
  pendingSuggestion = null;
  els.confirmBox.classList.add('hidden');
  els.answerInput.focus();
});

function hideAllPanels() {
  els.joinPanel.classList.add('hidden');
  els.lobbyPanel.classList.add('hidden');
  els.promptCard.classList.add('hidden');
  els.revealPanel.classList.add('hidden');
  els.summaryPanel.classList.add('hidden');
  els.fallingAnswer.classList.add('hidden');
  els.tierLines.classList.add('hidden');
  els.plungeReadout.classList.add('hidden');
}

function showRevealPanel(animate = true) {
  els.joinPanel.classList.add('hidden');
  els.lobbyPanel.classList.add('hidden');
  els.promptCard.classList.add('hidden');
  els.summaryPanel.classList.add('hidden');
  els.fallingAnswer.classList.add('hidden');
  els.tierLines.classList.add('hidden');
  els.plungeReadout.classList.add('hidden');
  if (animate) {
    els.revealPanel.classList.remove('landed-enter');
    els.revealPanel.classList.remove('hidden');
    void els.revealPanel.offsetWidth;
    els.revealPanel.classList.add('landed-enter');
  } else {
    els.revealPanel.classList.remove('hidden');
  }
}

function renderRoundDots(totalRounds, roundIndex, phase) {
  if (!totalRounds) {
    els.roundDots.innerHTML = '';
    return;
  }
  els.roundDots.innerHTML = Array.from({ length: totalRounds }, (_, i) => {
    const cls = i < roundIndex || phase === 'SUMMARY' ? 'done' : i === roundIndex && phase !== 'LOBBY' ? 'active' : '';
    return `<span class="round-dot ${cls}"></span>`;
  }).join('');
}

function runPlungeAnimation(startDepth, finalDepth, result, priorKrillion, roundIndex, onLanded) {
  cancelDiveAnimations();
  const tierKey = result?.tier || 'miss';
  const tierInfo = result?.tier ? TIERS[result.tier] : null;
  const tierColor = tierInfo?.color || '#7d93b8';
  const duration = DROP_MS[tierKey] || 1800;
  const start = performance.now();
  const points = result?.points || 0;
  const answerText = result?.matchedAnswer || result?.rawAnswer || '';

  document.documentElement.style.setProperty('--tier', tierColor);
  els.revealPanel.classList.add('hidden');
  els.tierLines.classList.toggle('hidden', !result?.tier);
  els.plungeReadout.classList.remove('hidden');
  els.plungeReadout.textContent = `${Math.round(startDepth)}m`;

  const tierLineEls = Array.from(els.tierLines.querySelectorAll('.tier-line'));
  tierLineEls.forEach(line => line.classList.remove('active'));
  let lastPassed = -1;

  if (answerText) {
    els.fallingAnswer.textContent = `“${answerText.toUpperCase()}”`;
    els.fallingAnswer.style.color = tierColor;
    els.fallingAnswer.style.setProperty('--chip-color', tierColor);
    els.fallingAnswer.classList.remove('hidden');
  } else {
    els.fallingAnswer.classList.add('hidden');
  }

  setVisualPhase('plunge', tierKey);
  if (result?.tier) {
    sound.event('sink');
  } else {
    sound.event('miss');
    triggerShake();
  }

  function step(now) {
    const t = Math.min(1, (now - start) / duration);
    const e = easeInOut(t);
    ocean.drop(startDepth, { tier: result?.tier || null, score: points }, t);

    if (answerText) {
      const sway =
        tierKey === 'plankton'
          ? 36 * Math.sin(t * 7) * (1 - 0.25 * t)
          : tierKey === 'tooclever'
            ? 7 * Math.sin(t * 42)
            : Math.sin(t * (tierKey === 'krillion' ? 24 : 16)) * (1 - t) * (tierKey === 'krillion' ? 26 : 14);
      els.fallingAnswer.style.left = `calc(50% - 24px + ${sway}px)`;
      els.fallingAnswer.style.rotate = `${sway * (tierKey === 'plankton' ? 0.55 : 0.4)}deg`;
      els.fallingAnswer.style.top = `${ocean.layout().height / 2 - 60}px`;
    }

    if (result?.tier) {
      const travelled = 90 + (points * 10 - 90) * e;
      tierLineEls.forEach((line, i) => {
        if (travelled >= Number(line.dataset.score) * 10 - 4 && !line.classList.contains('active')) {
          line.classList.add('active');
          if (i > lastPassed) {
            sound.event('tier');
            lastPassed = i;
          }
        }
      });
    }

    const liveDepth = Math.round(startDepth + points * 10 * e);
    els.plungeReadout.textContent = `${liveDepth}m`;
    els.hudDepth.textContent = `${tierKey === 'krillion' ? Math.round(startDepth) : liveDepth}m`;

    if (t < 1) {
      plungeAnimId = requestAnimationFrame(step);
    } else {
      plungeAnimId = null;
      ocean.cameraDepth = ocean.cameraTarget;
      els.fallingAnswer.classList.add('hidden');
      els.tierLines.classList.add('hidden');
      els.plungeReadout.classList.add('hidden');

      // Settling / landing phase (mirrors OpenKrillion's showLanding)
      setVisualPhase('landed', tierKey);
      document.documentElement.style.setProperty('--tier', tierColor);
      ocean.target = finalDepth;
      if (!ocean.fx) ocean.fx = { tier: result?.tier || null, progress: 1 };
      ocean.moveCamera(finalDepth + 30, 500);

      if (result?.tier) {
        sound.event(result.tier);
      }
      if (['rare', 'tooclever'].includes(tierKey)) {
        triggerShake();
      }
      if (points >= 60) {
        ocean.burst(tierColor, points === 100 ? 36 : 22);
        triggerFlash(tierColor);
      } else if (result?.tier) {
        ocean.burst(tierColor, 18);
      }

      if (tierKey === 'krillion') {
        els.mascot.classList.remove('celebrate');
        void els.mascot.offsetWidth;
        els.mascot.classList.add('celebrate');
        setTimeout(() => els.mascot.classList.remove('celebrate'), 1250);
        ocean.goldLandAt = performance.now();
        settleTimeoutId = setTimeout(() => {
          settleTimeoutId = null;
          if (latestState?.phase !== 'REVEAL' || latestState?.roundIndex !== roundIndex) return;
          setMascotBuddy(selectedBuddy, true);
          ocean.burst('#ffd166', 42);
          animateDepthSettle(startDepth, finalDepth, true);
        }, 1000);
      } else {
        setMascotBuddy(selectedBuddy, priorKrillion);
        animateDepthSettle(startDepth, finalDepth, false);
      }

      if (onLanded) onLanded();
    }
  }
  plungeAnimId = requestAnimationFrame(step);
}

function renderRevealCard(state, isLiveUpdate = false) {
  const me = state.me;
  const res = me?.roundResult;
  const tierInfo = res?.tier ? TIERS[res.tier] : null;

  if (tierInfo) {
    els.revealTierBadge.style.color = tierInfo.color;
    els.revealTierBadge.innerHTML = `${tierImage(res.tier)} <span>${escapeHtml(tierInfo.name)}</span>`;
    els.revealScore.textContent = `+${res.points ?? 0}`;
    els.revealAnswer.textContent = res.matchedAnswer || res.rawAnswer || '';
  } else {
    els.revealTierBadge.style.color = '#8fa3c4';
    els.revealTierBadge.innerHTML = `<span>MISS</span>`;
    els.revealScore.textContent = '+0';
    els.revealAnswer.textContent = res?.rawAnswer ? `"${res.rawAnswer}" — no match` : 'No answer submitted';
  }

  els.revealTotal.textContent = `Total: ${me?.depth ?? 0}m (${me?.score ?? 0} pts)`;

  if (Array.isArray(state.acceptedAnswers) && state.acceptedAnswers.length) {
    els.acceptedList.classList.remove('hidden');
    els.acceptedList.innerHTML = state.acceptedAnswers
      .map(a => {
        const t = TIERS[a.tier];
        return `<div class="accepted-item"><span>${escapeHtml(a.answer)}</span><span style="color:${t?.color || '#fff'}">${escapeHtml(t?.name || a.tier)}</span></div>`;
      })
      .join('');
  } else {
    els.acceptedList.classList.add('hidden');
  }

  if (isLiveUpdate) {
    document.documentElement.style.setProperty('--tier', tierInfo?.color || '#7d93b8');
    document.body.dataset.tier = res?.tier || 'miss';
    ocean.setDepth(me?.depth ?? 0);
    setMascotBuddy(selectedBuddy, hasKrillionHit(me));
    if (tierInfo) {
      ocean.burst(tierInfo.color, 26);
      if ((res?.points ?? 0) >= 60) triggerFlash(tierInfo.color);
    }
    showToast(`Host override: ${tierInfo ? `${tierInfo.name} (+${res.points ?? 0})` : 'Updated'}`);
  }
}

function applyState(state) {
  latestState = state;
  const { phase, roundIndex, totalRounds, me } = state;

  // If player was removed or room was reset, return to join screen
  if (playerSession && !me) {
    localStorage.removeItem(STORAGE_KEY);
    playerSession = null;
    if (poller) poller.stop();
    cancelDiveAnimations();
    hideAllPanels();
    els.joinPanel.classList.remove('hidden');
    setVisualPhase('intro');
    return;
  }

  if (!plungeAnimId && !settleAnimId && !settleTimeoutId) {
    els.hudDepth.textContent = `${me?.depth ?? 0}m`;
  }
  if (me?.rank && phase !== 'LOBBY') {
    els.hudRank.textContent = `#${me.rank}`;
    els.hudRank.classList.remove('hidden');
  } else {
    els.hudRank.classList.add('hidden');
  }
  renderRoundDots(totalRounds, roundIndex, phase);

  const phaseChanged = phase !== lastPhase || roundIndex !== lastRoundIndex;
  if (phase !== 'REVEAL' && (plungeAnimId || settleAnimId || settleTimeoutId)) {
    cancelDiveAnimations();
  }

  if (phase === 'LOBBY') {
    hideAllPanels();
    els.lobbyPanel.classList.remove('hidden');
    ocean.roundIndex = 0;
    setVisualPhase('intro');
    setMascotBuddy(selectedBuddy, false);
    lockedRoundIndex = -1;
    lastPlungedRoundIndex = -1;
    lastRenderedRevealSig = null;
    pendingSuggestion = null;
    finalSentForRound = -1;
    lastTickSecond = -1;
    els.lobbyWelcome.textContent = `Welcome, ${me.name}! Waiting for host to start...`;
    els.lobbyCount.textContent = `${state.totalPlayers} diver${state.totalPlayers === 1 ? '' : 's'} ready`;
    const players = state.players || [];
    els.lobbyChips.innerHTML = players
      .map(p => `<span class="player-chip"><img src="./assets/${escapeHtml(p.buddy || 'krill')}.svg" alt="">${escapeHtml(p.name)}</span>`)
      .join('');
    lastPhase = phase;
    lastRoundIndex = -1;
    return;
  } else if (phase === 'COUNTDOWN' || phase === 'QUESTION') {
    hideAllPanels();
    els.promptCard.classList.remove('hidden');
    ocean.roundIndex = roundIndex + 1;
    setMascotBuddy(selectedBuddy, hasKrillionHit(me));
    els.roundLabel.textContent = `ROUND ${roundIndex + 1} / ${totalRounds}`;
    els.promptText.textContent = state.prompt?.text || '';

    if (roundIndex !== lastRoundIndex) {
      lockedRoundIndex = me?.locked ? roundIndex : -1;
      pendingSuggestion = null;
      finalSentForRound = -1;
      lastTickSecond = -1;
      els.answerInput.value = '';
      els.feedbackMsg.textContent = '';
      els.confirmBox.classList.add('hidden');
      ocean.round(me?.depth ?? 0);
    }

    if (phase === 'COUNTDOWN') {
      setVisualPhase('preview');
      els.countdownBanner.classList.remove('hidden');
      els.answerForm.classList.add('hidden');
      els.waitingBox.classList.add('hidden');
    } else {
      setVisualPhase('answering');
      els.countdownBanner.classList.add('hidden');
      if (me?.locked || lockedRoundIndex === roundIndex) {
        lockedRoundIndex = roundIndex;
        els.answerForm.classList.add('hidden');
        els.waitingBox.classList.remove('hidden');
        els.waitingProgress.textContent = `${state.answeredCount} / ${state.totalPlayers} divers locked in`;
      } else {
        els.waitingBox.classList.add('hidden');
        els.answerForm.classList.remove('hidden');
        if (phaseChanged) els.answerInput.focus();
      }
    }
  } else if (phase === 'REVEAL') {
    ocean.roundIndex = roundIndex + 1;
    const res = me?.roundResult;
    const sig = `${roundIndex}:${res?.tier || 'miss'}:${res?.points || 0}:${res?.overridden ? 1 : 0}`;

    if (lastPlungedRoundIndex !== roundIndex) {
      hideAllPanels();
      lastPlungedRoundIndex = roundIndex;
      lastRenderedRevealSig = sig;
      const finalDepth = me?.depth ?? 0;
      const prevDepth = Math.max(0, finalDepth - (res?.points ?? 0) * 10);
      const priorKrillion = Array.isArray(me?.history) && me.history.some(h => h.roundIndex !== roundIndex && h.tier === 'krillion');
      renderRevealCard(state, false);
      runPlungeAnimation(prevDepth, finalDepth, res, priorKrillion, roundIndex, () => {
        if (latestState?.phase === 'REVEAL' && latestState?.roundIndex === roundIndex) {
          showRevealPanel(true);
        }
      });
    } else if (sig !== lastRenderedRevealSig) {
      lastRenderedRevealSig = sig;
      renderRevealCard(state, true);
      if (!plungeAnimId) showRevealPanel(false);
    } else if (!plungeAnimId) {
      showRevealPanel(false);
    }
  } else if (phase === 'SUMMARY') {
    hideAllPanels();
    els.summaryPanel.classList.remove('hidden');
    if (phaseChanged) {
      setVisualPhase('done');
      setMascotBuddy(selectedBuddy, hasKrillionHit(me));
      const surfaceDuration = Math.min(9000, Math.max(2500, ((me?.depth ?? 0) + 30) * 3));
      ocean.moveCamera(-45, surfaceDuration, easeOut);
      sound.event('surface');
    }
    els.summaryStats.textContent = `${me.score} pts · ${me.depth}m · Rank #${me.rank}`;
    // Server history carries only roundIndex/tier/score (no answer text).
    const hist = (me.history || []).map(h => ({ ...h, answer: TIERS[h.tier]?.name || 'Miss' }));
    els.summaryChart.innerHTML = hist.length ? diveChart(hist, escapeHtml) : '';
    els.summaryHistory.innerHTML = hist
      .map(
        h =>
          `<div class="history-row"><span>R${h.roundIndex + 1}: ${escapeHtml(h.answer)}</span><span>${tierImage(h.tier)} +${h.score ?? 0}</span></div>`
      )
      .join('');
  }

  lastPhase = phase;
  lastRoundIndex = roundIndex;
}

// 60fps synced timer ring + auto-submit final: true at t = 0
function updateTimerLoop() {
  if (latestState && (latestState.phase === 'COUNTDOWN' || latestState.phase === 'QUESTION')) {
    const now = getServerNow();
    if (latestState.phase === 'COUNTDOWN' && latestState.questionStartsAt) {
      const rem = Math.max(0, Math.ceil((latestState.questionStartsAt - now) / 1000));
      els.timerLabel.textContent = rem > 0 ? String(rem) : 'GO';
      els.timerRing.classList.remove('urgent');
      els.timerProgress.style.strokeDashoffset = '0';
    } else if (latestState.phase === 'QUESTION' && latestState.questionEndsAt && latestState.questionStartsAt) {
      const total = Math.max(1000, latestState.questionEndsAt - latestState.questionStartsAt);
      const remainingMs = Math.max(0, latestState.questionEndsAt - now);
      const frac = remainingMs / total;
      els.timerProgress.style.strokeDashoffset = String(RING_CIRCUMFERENCE * (1 - frac));
      const secs = Math.ceil(remainingMs / 1000);
      els.timerLabel.textContent = String(secs);

      const lockedThisRound = lockedRoundIndex === latestState.roundIndex;
      if (secs <= 3 && secs > 0) {
        els.timerRing.classList.add('urgent');
        if (secs !== lastTickSecond && !lockedThisRound) {
          lastTickSecond = secs;
          sound.event('tick');
        }
      } else {
        els.timerRing.classList.remove('urgent');
      }

      if (remainingMs <= 0 && !lockedThisRound && finalSentForRound !== latestState.roundIndex) {
        finalSentForRound = latestState.roundIndex;
        submitAnswer({ answer: els.answerInput.value.trim(), final: true });
      }
    }
  }
  requestAnimationFrame(updateTimerLoop);
}

function startPlayerPolling() {
  if (poller) poller.stop();
  poller = startPolling(
    // First poll after a failure gets a longer timeout: the connection may need to be re-established.
    (signal, ctx) => api.getPlayerState(playerSession.playerId, signal, ctx.consecutiveErrors > 0 ? 6000 : 2500),
    state => applyState(state),
    (err, consecutiveErrors) => {
      if (err instanceof ApiError && err.status === 404) {
        localStorage.removeItem(STORAGE_KEY);
        playerSession = null;
        poller.stop();
        hideAllPanels();
        els.joinPanel.classList.remove('hidden');
      } else if (consecutiveErrors >= 2) {
        showToast('Reconnecting...', 2000);
      }
    }
  );
}

async function boot() {
  renderBuddyPicker();
  requestAnimationFrame(updateTimerLoop);

  if (playerSession?.playerId) {
    els.nameInput.value = playerSession.name || '';
    selectedBuddy = playerSession.buddy || 'krill';
    setMascotBuddy(selectedBuddy, false);
    renderBuddyPicker();
    try {
      const res = await api.join({
        name: playerSession.name,
        buddy: selectedBuddy,
        playerId: playerSession.playerId,
      });
      saveSession({ playerId: res.playerId, name: playerSession.name, buddy: selectedBuddy });
      startPlayerPolling();
      if (res.state) applyState(res.state);
      return;
    } catch (err) {
      if (err instanceof ApiError && [400, 404, 409].includes(err.status)) {
        localStorage.removeItem(STORAGE_KEY);
        playerSession = null;
      } else {
        startPlayerPolling();
        showToast('Reconnecting...', 2500);
      }
    }
  }
}

boot();
