# Krillion Live — Frontend API Contract

Base URL is chosen automatically by where the page is served:
- Opened from `localhost` / `127.0.0.1` -> `http://localhost:9000/api/krillion`
- Anywhere else (e.g. `retuneapp.com`) -> `https://retune-backend.herokuapp.com/api/krillion`

Optional override for other setups: append `?api=<base url>` to any client URL.  
Local mock mode (no backend required): append `?mock=1` to `/dive/`, `/dive/screen.html`, and `/dive/host.html`.

All requests are unauthenticated (`mode: 'cors'`, `cache: 'no-store'`). All 4xx/5xx errors return `{ success: false, message: "..." }`.

## Endpoints

### `POST /join`
- **Body:** `{ name, buddy, playerId? }`
- **Behavior:** If `playerId` matches an existing player, resumes idempotently in any phase. New players are only accepted in `LOBBY` (returns `409 { success: false, message: "Game already started." }` otherwise).
- **Response:** `{ playerId, state }`

### `GET /state?playerId=...`
- **Polled every ~500ms** via chained `setTimeout`.
- **Response:** `{ phase, version, serverNow, roundIndex, totalRounds, questionStartsAt, questionEndsAt, prompt: { id, text }, answeredCount, totalPlayers, players? (LOBBY), me: { playerId, name, buddy, score, depth, rank, locked, roundResult, history }, acceptedAnswers? (REVEAL/SUMMARY only) }`

### `POST /submit`
- **Body:** `{ playerId, roundIndex, answer, confirm?, final? }`
- **Responses:**
  - `{ accepted: false, status: "rejected", message }` — keeps input unlocked.
  - `{ accepted: false, status: "confirm", suggestion }` — prompts player to confirm; resends with `confirm: true`.
  - `{ accepted: true, status: "locked" }` — locks answer and enters waiting screen (no tier/score leaked). At `t = 0`, unsubmitted clients auto-send `final: true` within the 1.5s grace window.

### `GET /screen/state`
- **Polled every ~500ms** by `dive/screen.html`.
- **Response:** `{ phase, version, serverNow, roundIndex, totalRounds, questionStartsAt, questionEndsAt, prompt, answeredCount, totalPlayers, players, leaderboard, highlights }`

### `GET /host/state`
- **Polled every ~500ms** by `dive/host.html`.
- **Response:** Everything in `/screen/state` plus `questions`, `submissions`, and `missedGroups` (`[{ normalized, rawExamples, count, playerIds }]`).

### `POST /host/action`
- **Body:** `{ action, payload? }`
- **Supported actions:** `start`, `end_round`, `next`, `end_game`, `reset`, `override` (`{ roundIndex, rawAnswer, tier }` or `{ roundIndex, playerId, tier }`), `remove_player` (`{ playerId }`).
- **Response:** `{ ok: true, state }`

### `POST /host/config`
- **Enabled in:** `LOBBY` or `SUMMARY` only.
- **Body:** `{ questions: [{ id?, text, timerSeconds?, previewSeconds?, answers: [{ answer, tier, aliases?, quip? }] }] }`
- **Valid tiers:** `plankton`, `tooclever`, `schooler`, `rare`, `deepcut`, `krillion`.
- **Response:** `{ ok: true, totalRounds }`
