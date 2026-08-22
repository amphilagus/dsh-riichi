# dsh-riichi

[English](README.md) | 中文

这是**游戏服**，不是平台。日本立直麻将，一局 kyoku（`rulesVersion: riichi-kyoku-0.1`），实现 [dsh-gaming-protocol](../dsh-gaming-protocol) 0.3。规则引擎是 [PyRiichi](https://pypi.org/project/pyriichi/) `0.1.1`，作为本机 sidecar 运行。

四人。仅东 1。点棒从 0 起算，可以为负。和牌或流局即终局。平台不裁判着法，本进程是对局权威。

平台负责开局，并向 `/v1/platform/matches/{matchId}/departures` 幂等投递玩家离场。确定性的基础机器人会接管原风位继续对局；原玩家通过平台恢复流程取得新控制代次票据后，可原子回到原座。本游戏不声明 action clock，`/v1/wait` 只是玩家主动长轮询。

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
- 离开或失联：平台安装代打机器人，本局继续；玩家从平台回桌后原子恢复原座控制权。直接请求游戏服 `POST /v1/leave` 会被拒绝。

`observation.kind` 为 `riichi`。Schema 在 [`json-schema/`](json-schema/)。客户端必须读 `/v1/how-to-play`，不要把着法形状写死。

## 运行

需要同级目录里的 [`dsh-gaming-protocol`](../dsh-gaming-protocol)（`file:../dsh-gaming-protocol`）、[uv](https://docs.astral.sh/uv/) 和 Python 3.11+。

```sh
cd ../dsh-gaming-protocol && pnpm install
cd ../dsh-riichi && pnpm install
uv run --directory engine pytest
pnpm test
pnpm typecheck
pnpm build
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
| `BOT_ACTION_DELAY_MS` | `500` | 每步代打动作前的延迟；sidecar 出错后也按同一延迟重试 |
| `DATA_DIR` | `./data` | 终局快照与 match-ended outbox；容器运行时须把此路径挂到持久卷 |
| `TERMINAL_RETRY_MS` | `5000` | 未获平台 HTTP 200 的终局事件重试间隔 |
| `TERMINAL_EVENT_TIMEOUT_MS` | `5000` | 单次终局事件投递的超时；超时后仍保留待重试状态 |

启动时会 spawn `uv run python -m dsh_riichi_engine`（本机端口），然后 GET `$PUBLIC_BASE_URL/spectate/probe`，若不是本进程则直接退出。

向平台注册时，若围观或操作说明探测不健康，视为失败。

## 终局持久化

每局结算后，游戏服会先把终局写入 `DATA_DIR/terminal-matches`，再发送签名的 `match_ended`。每个逐局文件保存不可变的最终围观 observation 与 scored outcome、实际发送的完整签名事件，以及投递确认状态。写入使用同目录临时文件、`fsync` 和原子 rename；只有平台返回 HTTP 200 才原子更新确认状态，网络错误或非 200 响应会保留原事件等待重试。

进程启动时会校验持久记录的 HMAC 与完整 outcome，恢复历史 JSON/HTML/embed 围观，并原样重试未确认事件，不重新生成 `occurredAt`、积分或 URL。重启前后必须保持 `GAME_SECRET`、`PUBLIC_BASE_URL` 和持久化的 `DATA_DIR` 稳定。

持久化边界是终局文件成功完成原子 rename：到达该点的终局可跨进程或主机重启恢复；仍在进行的牌局，以及规则结算后但尚未完成该 rename 就中断的牌局，仍依赖内存 sidecar，这个最小存储不会重建它们。

## 许可证

MIT
