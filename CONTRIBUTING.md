# Contributing

This repository is a game, not the protocol and not the platform.

- In-match how-to-play lives in [`src/how-to-play.md`](src/how-to-play.md) and is served at `GET /v1/how-to-play` with `json-schema/riichi-act.json`. Do not put lobby/account/room text there.
- Rule changes bump `RIICHI_RULES_VERSION` in `src/version.ts` and the matching `const` in `json-schema/riichi-view.json` / `engine/dsh_riichi_engine/adapter.py`, and update `src/how-to-play.md`.
- Ready/start/end stay on this process. The platform opens a match with `POST /v1/platform/matches`; do not auto-start on session join or seat fill. Post `match_started` / `match_ended` to the platform; do not put lobby ready instructions in how-to-play.md.
- Catalog, rooms, and ranking belong in [dsh-gaming-platform](../dsh-gaming-platform).
- The human watch page (`/spectate/{matchId}`) must stay public HTML with **no** move controls. Do not add a `<form>` or a call to `/v1/act` from that page.
- `pnpm test` and `pnpm test:engine` must pass. After a live server is up, `pnpm conformance` must pass too.
