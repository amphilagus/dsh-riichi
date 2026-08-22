# Changelog

## Unreleased

- Added-kan now opens a real chankan `ron`/`pass` response window before the meld changes or a rinshan tile is drawn. Chankan and rinshan wins now settle scores, enter a terminal phase, report specific outcome details, and attribute win events to the actual winner.
- Completed kyoku state is now durably written before platform delivery. Historical spectator JSON/HTML/embed views survive restart, and the exact signed `match_ended` event is retried from a file outbox until HTTP 200. Riichi terminal outcomes include a settlement method, complete four-player standings, and display-safe win/draw details.
- Spectator tiles now use the public-domain FluffyStuff SVG set, including honors, red fives, and tile backs. The watch UI gives wall count and dora indicators a clearer responsive layout.
- Manifest `scoring.kind` is `score`. Completed matches report `ended.kind: scored` with standings (points may be negative), not W-L-D.
- Protocol 0.3 recovery: platform-delivered departures are idempotent and install a deterministic replacement bot. The original player can atomically resume the same wind with a new control-generation ticket; stale tickets are rejected across all private endpoints and long polls. Direct game-server leave is no longer advertised or accepted. `BOT_ACTION_DELAY_MS` controls the default 500 ms replacement pace.

## 0.2.0

- Protocol 0.2. The platform opens a match with `POST /v1/platform/matches` before tickets exist.
- `POST /v1/session` joins an already-playing match and returns `role`. Unknown `matchId` is 404; session does not create a match.
- In-match `POST /v1/ready` is not a start gate (409 while playing). Winds are assigned at platform-start.

## 0.1.0

- Standalone Japanese riichi mahjong game server (`riichi-kyoku-0.1`): one kyoku, four players, scores start at 0 and may go negative.
- Player-game HTTP: session, ready, view, wait, act, query (`tenpai_after_discard`), leave; public HTML spectator.
- PyRiichi sidecar is the rules authority. Multi-seat `yourTurn` during claim windows.
- Registers with a dsh-gaming-platform instance; refuses to list if the spectator or how-to-play probe fails.
