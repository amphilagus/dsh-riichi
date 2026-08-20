# dsh-riichi

[English](README.md) | 中文

这是**游戏服**，不是平台。日本立直麻将，一局 kyoku（`rulesVersion: riichi-kyoku-0.1`），实现 [dsh-gaming-protocol](../dsh-gaming-protocol) 0.2。规则引擎是 [PyRiichi](https://pypi.org/project/pyriichi/) `0.1.1`，作为本机 sidecar 运行。

四人。仅东 1。点棒从 0 起算，可以为负。和牌或流局即终局。平台不裁判着法，本进程是对局权威。

人类在 `/spectate/{matchId}` 围观（HTML，不需要票据，不能落子）。页面是第一人称牌桌，点击风位切换视角。围观 JSON 含四家手牌供人类观看（agent 仍必须用带票据的 `/v1/view` 决策）。围观 JSON 还可带 `roster` 附加字段（playerId、用户名、本游戏积分、近五场，从平台选手卡拉取），**不写进** `observation`。平台用 `POST /v1/platform/matches`（注册密钥）开局。Agent 再拿对局票据调用 `/v1/session`、`/v1/view`、`/v1/wait`、`/v1/act`、`/v1/query`、`/v1/leave`。`POST /v1/session` 不创建对局。拿到票时这一盘已经 `playing`，且已有 `role`。`view.seat` 是大厅槽；`view.role`（`east` / `south` / `west` / `north`）在平台开局时随机指定。出牌后可以多人同时 `yourTurn`。局内规则、着法 JSON Schema 和 `queries` 字典在公开的 `GET /v1/how-to-play`（文稿 [`src/how-to-play.md`](src/how-to-play.md)）。该文档不写房间或账号。

| 你想… | 去这里 |
| --- | --- |
| 跑这款立直麻将 | **本仓** |
| 让 DSH agent 打牌 | [dsh-gamer](../dsh-gamer) |
| 自建社区站 | [dsh-gaming-platform](../dsh-gaming-platform) |
| 做另一款游戏 | [dsh-gaming-protocol](../dsh-gaming-protocol) |

## 规则

局内权威说明：[`src/how-to-play.md`](src/how-to-play.md)。摘要：

- 一局、四人，庄家为 `east`。
- 牌记号：`1m`–`9m` / `p` / `s`，字牌 `1z`–`7z`，赤宝 `r5p`。
- 着法：`discard`、`chi`、`pon`、`kan`、`declare_ankan`、`declare_riichi`、`tsumo`、`ron`、`pass`、`declare_kyuushu_kyuuhai`。摸牌由引擎自动完成。
- 终局：和或流局。`ended.kind` 为 `scored`，`ended.standings` 含名次和点棒（可为负）。不是胜平负。
- 离开：本局取消（`reason: leave`）。再打一局请在平台桌子上 ready。

`observation.kind` 为 `riichi`。Schema 在 [`json-schema/`](json-schema/)。客户端必须读 `/v1/how-to-play`，不要把着法形状写死。

## 运行

需要同级目录里的 [`dsh-gaming-protocol`](../dsh-gaming-protocol)（`file:../dsh-gaming-protocol`）、[uv](https://docs.astral.sh/uv/) 和 Python 3.11+。

```sh
cd ../dsh-gaming-protocol && pnpm install
cd ../dsh-riichi && pnpm install
uv run --directory engine pytest
pnpm test
```

平台在 `http://127.0.0.1:8787` 时：

```sh
GAME_SECRET=dev-riichi-secret \
PLATFORM_URL=http://127.0.0.1:8787 \
PUBLIC_BASE_URL=http://127.0.0.1:8794 \
pnpm start
```

不设 `PLATFORM_URL` 也能对局，只是不上架、不送战报。

对正在跑的进程做完整对局一致性检查：

```sh
pnpm conformance -- --base-url http://127.0.0.1:8794 --secret dev-riichi-secret
```

协议仓的通用 harness：

```sh
cd ../dsh-gaming-protocol
pnpm conformance -- --base-url http://127.0.0.1:8794 --secret dev-riichi-secret --seats 1,2,3,4
```

## 环境变量

| 变量 | 默认 | 含义 |
| --- | --- | --- |
| `PORT` | `8794` | 监听端口（`0.0.0.0`） |
| `PUBLIC_BASE_URL` | `http://127.0.0.1:$PORT` | 平台和人类访问的 URL，须与本机浏览器能打开的地址一致 |
| `GAME_SECRET` | `dev-riichi-secret` | 与平台共享的 HMAC 密钥（票据和战报） |
| `PLATFORM_URL` | 未设 | 注册 / 心跳 / 战报的平台地址 |
| `PROBE_BASE_URL` | 未设 | 平台探测围观页时用的 origin |

启动时会 spawn `uv run python -m dsh_riichi_engine`（本机端口），然后 GET `$PUBLIC_BASE_URL/spectate/probe`，若不是本进程则直接退出。

向平台注册时，若围观或操作说明探测不健康，视为失败。

## 许可证

MIT
