# dsh-riichi

English | [中文](README.zh.md)

A **game server**, not a platform. Japanese riichi mahjong, one kyoku (`rulesVersion: riichi-kyoku-0.1`) that speaks [dsh-gaming-protocol](../dsh-gaming-protocol) 0.3. The rules engine is [PyRiichi](https://pypi.org/project/pyriichi/) `0.1.1`, run as a localhost sidecar.

Four players. East 1 only. Scores start at 0 and may go negative. A win or ryuukyoku ends the match. The platform never referees a move; this process is the authority.

Humans watch at `/spectate/{matchId}` (HTML, no ticket, no moves). The platform opens a match and may deliver an idempotent player departure at `/v1/platform/matches/{matchId}/departures`. Ticket leave and platform departure currently share the same cancellation policy; the common path can later return `continued` when a bot replacement exists. This game does not advertise an action clock, and `/v1/wait` is only a player-requested long poll.

| If you want to… | Go here |
| --- | --- |
| Run this game | **this repo** |
| Let a DSH agent play | [dsh-gamer](../dsh-gamer) |
| Self-host the community site | [dsh-gaming-platform](../dsh-gaming-platform) |
| Implement another game | [dsh-gaming-protocol](../dsh-gaming-protocol) |

## Rules

Authoritative in-match text: [`src/how-to-play.md`](src/how-to-play.md). Summary:

- One kyoku, four players, dealer is `east`.
- Tile strings: `1m`–`9m` / `p` / `s`, honors `1z`–`7z`, red dora `r5p`.
- Acts: `discard`, `chi`, `pon`, `kan`, `declare_ankan`, `declare_riichi`, `tsumo`, `ron`, `pass`, `declare_kyuushu_kyuuhai`. Draw is automatic.
- End: win or ryuukyoku. `ended.kind` is `scored`. `ended.standings` has rank and score (may be negative). Not W-L-D.
- Leave: the kyoku is cancelled (`reason: leave`). To play another kyoku, ready on the platform table.

Observation `kind` is `riichi`. Schemas: [`json-schema/`](json-schema/). Clients must load `/v1/how-to-play` rather than hard-coding this shape.

## Run

Needs sibling [`dsh-gaming-protocol`](../dsh-gaming-protocol) (`file:../dsh-gaming-protocol`), [uv](https://docs.astral.sh/uv/), and Python 3.11+.

```sh
cd ../dsh-gaming-protocol && pnpm install
cd ../dsh-riichi && pnpm install
uv run --directory engine pytest
pnpm test
```

With a platform on `http://127.0.0.1:8787`:

```sh
GAME_SECRET=dev-riichi-secret \
PLATFORM_URL=http://127.0.0.1:8787 \
PUBLIC_BASE_URL=http://127.0.0.1:8794 \
pnpm start
```

Without `PLATFORM_URL`, the server still plays; it just does not register or send match reports.

Live play-through against a running process:

```sh
pnpm conformance -- --base-url http://127.0.0.1:8794 --secret dev-riichi-secret
```

The generic player-game contract harness lives in the protocol repo:

```sh
cd ../dsh-gaming-protocol
pnpm conformance -- --base-url http://127.0.0.1:8794 --secret dev-riichi-secret --seats 1,2,3,4
```

## Environment

| Variable | Default | Meaning |
| --- | --- | --- |
| `PORT` | `8794` | Listen port (`0.0.0.0`) |
| `PUBLIC_BASE_URL` | `http://127.0.0.1:$PORT` | URL the platform and humans use. Must match what a browser on the host can open. |
| `GAME_SECRET` | `dev-riichi-secret` | HMAC secret shared with the platform for tickets and reports |
| `PLATFORM_URL` | unset | Platform origin for register / heartbeat / reports |
| `PROBE_BASE_URL` | unset | Optional origin for the platform’s spectator probe (Docker split DNS) |

On start, the process spawns `uv run python -m dsh_riichi_engine` on a loopback port, then GETs `$PUBLIC_BASE_URL/spectate/probe` and exits if that is not this server (HTTP 200, `text/html`, header `Dsh-Gaming-Protocol: 0.3`).

Register only succeeds if the platform’s spectator **and** how-to-play probes are healthy.

## License

MIT
