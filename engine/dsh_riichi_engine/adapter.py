"""PyRiichi adapter: one kyoku per match, scores start at 0."""

from __future__ import annotations

import random
import threading
from typing import Any, Optional

from pyriichi import GameAction, GamePhase, Tile, parse_tiles
from pyriichi.errors import PyRiichiError, RuleError
from pyriichi.hand import MeldType

from dsh_riichi_engine.rule_engine import DshRuleEngine, EngineInvariantError

ROLES = ("east", "south", "west", "north")
RULES_VERSION = "riichi-kyoku-0.1"
KIND = "riichi"

_SHUFFLE_LOCK = threading.Lock()


def parse_tile(raw: str) -> Tile:
    tiles = parse_tiles(raw)
    if len(tiles) != 1:
        raise ValueError(f"expected one tile, got {raw!r}")
    return tiles[0]


def tile_str(tile: Tile | None) -> str | None:
    if tile is None:
        return None
    return str(tile)


def _action_code(action: GameAction) -> str:
    value = action.value
    if isinstance(value, str):
        return value
    return str(value[0])


def _unique_tile_strings(tiles: list[Tile]) -> list[str]:
    seen: set[str] = set()
    out: list[str] = []
    for tile in tiles:
        key = str(tile)
        if key in seen:
            continue
        seen.add(key)
        out.append(key)
    return out


def _meld_json(meld: Any) -> dict[str, Any]:
    kind = _action_code(meld.type) if hasattr(meld.type, "value") else str(meld.type)
    if hasattr(meld.type, "value") and not isinstance(meld.type.value, str):
        kind = meld.type.value[0]
    mapping = {
        "chi_meld": "chi",
        "pon_meld": "pon",
        "open_kan": "kan",
        "closed_kan": "ankan",
    }
    return {
        "type": mapping.get(kind, kind),
        "tiles": [str(t) for t in meld.tiles],
        "calledTile": tile_str(meld.called_tile),
        "calledFrom": meld.called_from,
        "concealed": bool(meld.is_concealed()),
    }


def _empty_player(role: str, *, include_hand: bool) -> dict[str, Any]:
    body: dict[str, Any] = {
        "role": role,
        "tileCount": 0,
        "melds": [],
        "discards": [],
        "riichi": False,
    }
    if include_hand:
        body["hand"] = []
        body["drawn"] = None
    return body


def empty_observation() -> dict[str, Any]:
    return {
        "kind": KIND,
        "rulesVersion": RULES_VERSION,
        "roundWind": "east",
        "roundNumber": 1,
        "honba": 0,
        "riichiSticks": 0,
        "dealer": "east",
        "wallRemaining": 69,
        "doraIndicators": [],
        "scores": {role: 0 for role in ROLES},
        "players": [_empty_player(role, include_hand=False) for role in ROLES],
        "lastAction": None,
        "waitingOn": [],
        "kyokuEnded": False,
    }


class MatchSession:
    def __init__(self, match_id: str, seed: int | None = None) -> None:
        self.match_id = match_id
        self.seed = seed
        self.ply_count = 0
        self.last_events: list[dict[str, Any]] = []
        self.log: list[dict[str, Any]] = []
        self.terminal_method: str | None = None
        self.terminal_details: list[dict[str, Any]] = []
        self.engine = DshRuleEngine(num_players=4)
        self.engine.start_game()
        self.engine.game_state._scores = [0, 0, 0, 0]
        self._start_round(seed)
        self.engine.deal()

    def _start_round(self, seed: int | None) -> None:
        if seed is None:
            self.engine.start_round()
            return
        rng = random.Random(seed)
        with _SHUFFLE_LOCK:
            original = random.shuffle

            def _shuffle(seq: Any, rng_impl: random.Random = rng) -> None:
                rng_impl.shuffle(seq)

            random.shuffle = _shuffle  # type: ignore[method-assign]
            try:
                self.engine.start_round()
            finally:
                random.shuffle = original  # type: ignore[method-assign]

    def _role(self, player: int) -> str:
        return ROLES[player]

    def _ended(self) -> bool:
        return self.engine.get_phase() in (
            GamePhase.WINNING,
            GamePhase.RYUUKYOKU,
            GamePhase.ENDED,
        )

    def _waiting_players(self) -> list[int]:
        if self._ended():
            return []
        waiting = self.engine.waiting_for_actions or {}
        return sorted(int(p) for p in waiting.keys())

    def legal_actions(self, player: int) -> list[dict[str, Any]]:
        if self._ended():
            return []
        codes = list(self.engine.get_available_actions(player))
        if not codes:
            return []
        hand = self.engine.get_hand(player)
        last = self.engine._last_discarded_tile
        out: list[dict[str, Any]] = []
        for action in codes:
            if action == GameAction.DISCARD:
                tiles = hand.tiles
                if hand.is_riichi and hand.last_drawn_tile is not None:
                    tiles = [hand.last_drawn_tile]
                for raw in _unique_tile_strings(tiles):
                    out.append({"type": "discard", "tile": raw})
            elif action == GameAction.DECLARE_RIICHI:
                for raw in _unique_tile_strings(hand.tenpai_discards):
                    out.append({"type": "declare_riichi", "tile": raw})
            elif action == GameAction.CHI and last is not None:
                for sequence in hand.can_chi(last, from_player=0):
                    out.append(
                        {
                            "type": "chi",
                            "tile": str(last),
                            "sequence": [str(t) for t in sequence],
                        }
                    )
            elif action == GameAction.PON:
                out.append({"type": "pon"})
            elif action == GameAction.KAN:
                if player != self.engine.get_current_player() and last is not None:
                    out.append({"type": "kan"})
                else:
                    for meld in hand.can_kan(None):
                        if meld.type == MeldType.OPEN_KAN and meld.called_tile is not None:
                            out.append({"type": "kan", "tile": str(meld.called_tile)})
            elif action == GameAction.DECLARE_ANKAN:
                for meld in hand.can_kan(None):
                    if meld.type == MeldType.CLOSED_KAN and meld.tiles:
                        out.append({"type": "declare_ankan", "tile": str(meld.tiles[0])})
            elif action == GameAction.TSUMO:
                out.append({"type": "tsumo"})
            elif action == GameAction.RON:
                out.append({"type": "ron"})
            elif action == GameAction.PASS:
                out.append({"type": "pass"})
            elif action == GameAction.DECLARE_KYUUSHU_KYUUHAI:
                out.append({"type": "declare_kyuushu_kyuuhai"})
        return out

    def observation(self, viewer: int | None) -> dict[str, Any]:
        state = self.engine.game_state
        tileset = self.engine.tileset
        dora: list[str] = []
        wall_remaining = 0
        if tileset is not None:
            wall_remaining = tileset.remaining
            try:
                dora = [str(t) for t in self.engine.get_revealed_dora_indicators()]
            except Exception:
                dora = []
        scores = {ROLES[i]: int(state.scores[i]) for i in range(4)}
        players: list[dict[str, Any]] = []
        for i, role in enumerate(ROLES):
            reveal = viewer is None or viewer == i
            try:
                hand = self.engine.get_hand(i)
            except Exception:
                players.append(_empty_player(role, include_hand=reveal))
                continue
            body: dict[str, Any] = {
                "role": role,
                "tileCount": len(hand.tiles),
                "melds": [_meld_json(m) for m in hand.melds],
                "discards": [str(t) for t in hand.discards],
                "riichi": bool(hand.is_riichi),
            }
            if reveal:
                body["hand"] = [str(t) for t in hand.tiles]
                body["drawn"] = tile_str(hand.last_drawn_tile)
            players.append(body)
        last_action = None
        if self.engine._last_discarded_tile is not None and self.engine._last_discarded_player is not None:
            last_action = {
                "type": "discard",
                "tile": str(self.engine._last_discarded_tile),
                "role": self._role(self.engine._last_discarded_player),
            }
        return {
            "kind": KIND,
            "rulesVersion": RULES_VERSION,
            "roundWind": "east",
            "roundNumber": 1,
            "honba": int(state.honba),
            "riichiSticks": int(state.riichi_sticks),
            "dealer": "east",
            "wallRemaining": wall_remaining,
            "doraIndicators": dora,
            "scores": scores,
            "players": players,
            "lastAction": last_action,
            "waitingOn": [self._role(p) for p in self._waiting_players()],
            "kyokuEnded": self._ended(),
        }

    def snapshot(self, player: int | None) -> dict[str, Any]:
        self._assert_progress_state()
        ended = self._ended()
        your_turn = False
        legal: list[dict[str, Any]] = []
        if player is not None and not ended:
            legal = self.legal_actions(player)
            your_turn = player in self._waiting_players()
        return {
            "observation": self.observation(player),
            "legalActions": legal,
            "yourTurn": your_turn,
            "ended": ended,
            "plyCount": self.ply_count,
            "scores": [int(s) for s in self.engine.game_state.scores],
            "events": list(self.last_events),
            "outcome": self.outcome() if ended else None,
        }

    def outcome(self) -> dict[str, Any] | None:
        if not self._ended():
            return None
        scores = [int(s) for s in self.engine.game_state.scores]
        ranked = sorted(range(4), key=lambda i: (-scores[i], i))
        standings = []
        rank = 1
        for pos, player in enumerate(ranked):
            if pos > 0 and scores[player] < scores[ranked[pos - 1]]:
                rank = pos + 1
            standings.append(
                {
                    "role": self._role(player),
                    "enginePlayer": player,
                    "rank": rank,
                    "score": scores[player],
                }
            )
        return {
            "kind": "scored",
            "method": self.terminal_method or "Riichi score settlement",
            "standings": standings,
            "details": list(self.terminal_details),
        }

    def _capture_terminal_summary(self, result: Any) -> None:
        if result.winners:
            winners = [int(player) for player in result.winners]
            win_results = [result.win_results[player] for player in winners if player in result.win_results]
            is_tsumo = bool(win_results) and all(win.score_result.is_tsumo for win in win_results)
            win_kind = self.engine.last_win_kind
            if win_kind == "chankan":
                self.terminal_method = "Chankan win"
            elif win_kind == "rinshan":
                self.terminal_method = "Rinshan tsumo"
            else:
                self.terminal_method = "Tsumo win" if is_tsumo else "Ron win"
            details: list[dict[str, Any]] = [
                {
                    "label": "Win type",
                    "value": win_kind or ("tsumo" if is_tsumo else "ron"),
                },
                {"label": "Winners", "value": ", ".join(self._role(player) for player in winners)},
            ]
            if win_kind == "chankan" and self.engine.last_win_from is not None:
                details.append(
                    {
                        "label": "Added-kan role",
                        "value": self._role(self.engine.last_win_from),
                    }
                )
            elif not is_tsumo and self.engine._last_discarded_player is not None:
                details.append(
                    {"label": "Deal-in role", "value": self._role(self.engine._last_discarded_player)}
                )
            if self.engine.last_win_tile is not None:
                details.append(
                    {"label": "Winning tile", "value": str(self.engine.last_win_tile)}
                )
            for player in winners:
                win = result.win_results.get(player)
                if win is None:
                    continue
                role = self._role(player).capitalize()
                details.extend(
                    [
                        {"label": f"{role} han", "value": int(win.han)},
                        {"label": f"{role} fu", "value": int(win.fu)},
                        {"label": f"{role} points", "value": int(win.points), "unit": "points"},
                    ]
                )
            self.terminal_details = details[:16]
            return

        if result.ryuukyoku:
            rtype = result.ryuukyoku.ryuukyoku_type
            code = _action_code(rtype) if rtype is not None else "exhaustive_draw"
            methods = {
                "exhaustive_draw": "Exhaustive draw",
                "kyuushu_kyuuhai": "Nine terminals abort",
                "suufon_renda": "Four winds abort",
                "suucha_riichi": "Four riichi abort",
                "suukan_sanra": "Four kan abort",
                "sancha_ron": "Triple ron abort",
            }
            self.terminal_method = methods.get(code, "Riichi draw settlement")
            self.terminal_details = [{"label": "Draw type", "value": code}]

    def _events_from_result(self, player: int, action: dict[str, Any], result: Any) -> list[dict[str, Any]]:
        actor = self._role(player)
        ply = self.ply_count
        events: list[dict[str, Any]] = []
        tile = action.get("tile")
        kind = action.get("type")
        if result.discarded or kind in ("discard", "declare_riichi"):
            shown = tile or tile_str(self.engine._last_discarded_tile)
            events.append(
                {
                    "ply": ply,
                    "actor": actor,
                    "kind": "riichi" if result.riichi or kind == "declare_riichi" else "discard",
                    "text": f"{actor} discarded {shown}"
                    + (" and declared riichi" if result.riichi or kind == "declare_riichi" else ""),
                    "data": {"tile": shown},
                }
            )
        if result.called_action is not None:
            call = _action_code(result.called_action)
            called = tile_str(result.called_tile) or tile
            events.append(
                {
                    "ply": ply,
                    "actor": actor,
                    "kind": call,
                    "text": f"{actor} called {call}" + (f" on {called}" if called else ""),
                    "data": {"tile": called},
                }
            )
        if result.winners:
            winners = [self._role(int(w)) for w in result.winners]
            win_kind = self.engine.last_win_kind or "win"
            for winner in winners:
                events.append(
                    {
                        "ply": ply,
                        "actor": winner,
                        "kind": "win",
                        "text": f"win: {winner}",
                        "data": {"winners": winners, "type": win_kind},
                    }
                )
        if result.ryuukyoku:
            rtype = result.ryuukyoku.ryuukyoku_type
            code = _action_code(rtype) if rtype is not None else "exhaustive_draw"
            events.append(
                {
                    "ply": ply,
                    "actor": actor,
                    "kind": "ryuukyoku",
                    "text": f"ryuukyoku ({code})",
                    "data": {"type": code},
                }
            )
        if kind == "pass":
            events.append(
                {
                    "ply": ply,
                    "actor": actor,
                    "kind": "pass",
                    "text": f"{actor} passed",
                    "data": {},
                }
            )
        return events

    def act(self, player: int, action: dict[str, Any]) -> dict[str, Any]:
        if self._ended():
            raise ActError("game_over", "kyoku already ended")
        if player not in self._waiting_players():
            raise ActError("not_your_turn", "this seat may not act now")
        kind = action.get("type")
        if not isinstance(kind, str):
            raise ActError("illegal_action", "action type is required")
        mapping = {
            "discard": GameAction.DISCARD,
            "chi": GameAction.CHI,
            "pon": GameAction.PON,
            "kan": GameAction.KAN,
            "declare_ankan": GameAction.DECLARE_ANKAN,
            "declare_riichi": GameAction.DECLARE_RIICHI,
            "tsumo": GameAction.TSUMO,
            "ron": GameAction.RON,
            "pass": GameAction.PASS,
            "declare_kyuushu_kyuuhai": GameAction.DECLARE_KYUUSHU_KYUUHAI,
        }
        game_action = mapping.get(kind)
        if game_action is None:
            raise ActError("illegal_action", f"unknown action type {kind}")
        tile: Optional[Tile] = None
        kwargs: dict[str, Any] = {}
        raw_tile = action.get("tile")
        if isinstance(raw_tile, str) and raw_tile:
            try:
                tile = parse_tile(raw_tile)
            except Exception as err:
                raise ActError("illegal_action", f"bad tile {raw_tile}") from err
        if kind == "chi":
            seq = action.get("sequence")
            if not isinstance(seq, list) or not seq:
                raise ActError("illegal_action", "chi requires sequence")
            try:
                kwargs["sequence"] = [parse_tile(str(item)) for item in seq]
            except Exception as err:
                raise ActError("illegal_action", "bad chi sequence") from err
            if tile is None and self.engine._last_discarded_tile is not None:
                tile = self.engine._last_discarded_tile
        try:
            result = self.engine.execute_action(player, game_action, tile=tile, **kwargs)
        except (RuleError, PyRiichiError, ValueError) as err:
            raise ActError("illegal_action", str(err)) from err
        self._assert_action_result(result)
        self.ply_count += 1
        self.last_events = self._events_from_result(player, action, result)
        self.log.extend(self.last_events)
        if self._ended():
            self._capture_terminal_summary(result)
        return self.snapshot(player)

    def _assert_action_result(self, result: Any) -> None:
        if result.winners:
            winners = {int(player) for player in result.winners}
            if set(result.win_results) != winners or not self._ended():
                raise EngineInvariantError(
                    "winning result is missing scores or a terminal phase"
                )
        self._assert_progress_state()

    def _assert_progress_state(self) -> None:
        if self.engine.get_phase() == GamePhase.PLAYING and not self.engine.waiting_for_actions:
            raise EngineInvariantError(
                "playing engine has no waiting players"
            )

    def _kans(self, hand: Any) -> list[dict[str, Any]]:
        out: list[dict[str, Any]] = []
        for meld in hand.melds:
            if meld.type == MeldType.CLOSED_KAN:
                tile = str(meld.tiles[0]) if meld.tiles else None
                out.append({"tile": tile, "kind": "an", "concealed": True})
            elif meld.type == MeldType.OPEN_KAN:
                tile = tile_str(meld.called_tile) or (str(meld.tiles[0]) if meld.tiles else None)
                out.append({"tile": tile, "kind": "daiminkan", "concealed": False})
        return out

    def _wait_list(self, player: int, hand: Any) -> list[dict[str, Any]]:
        waits: list[dict[str, Any]] = []
        for tile in sorted(hand.get_machi_tiles(), key=str):
            remaining = max(0, 4 - self.engine._visible_tile_type_count(player, hand, tile))
            waits.append({"tile": str(tile), "remaining": remaining})
        return waits

    def _self_tenpai(self, player: int) -> dict[str, Any]:
        empty = {
            "hidden": False,
            "winning": False,
            "tenpai": False,
            "furiten": False,
            "waits": [],
            "discardsToTenpai": [],
        }
        try:
            hand = self.engine.get_hand(player)
        except Exception:
            return empty
        furiten = bool(self.engine.is_furiten(player))
        winning = False
        try:
            winning = GameAction.TSUMO in list(self.engine.get_available_actions(player))
        except Exception:
            winning = False
        fourteen = len(hand.tiles) % 3 == 2
        if fourteen:
            discards: list[dict[str, Any]] = []
            for raw in _unique_tile_strings(hand.tenpai_discards):
                try:
                    hint = self.engine.get_tenpai_hint_after_discard(player, parse_tile(raw))
                except (RuleError, PyRiichiError, ValueError):
                    hint = None
                if hint is None:
                    continue
                discards.append(
                    {
                        "tile": raw,
                        "furiten": bool(hint.furiten),
                        "waits": [{"tile": str(w.tile), "remaining": int(w.remaining)} for w in hint.waits],
                    }
                )
            return {
                "hidden": False,
                "winning": winning,
                "tenpai": len(discards) > 0,
                "furiten": furiten,
                "waits": [],
                "discardsToTenpai": discards,
            }
        waits = self._wait_list(player, hand)
        return {
            "hidden": False,
            "winning": False,
            "tenpai": len(waits) > 0,
            "furiten": furiten,
            "waits": waits,
            "discardsToTenpai": [],
        }

    def _table_query(self, viewer: int) -> dict[str, Any]:
        obs = self.observation(viewer)
        players: list[dict[str, Any]] = []
        for i, role in enumerate(ROLES):
            try:
                hand = self.engine.get_hand(i)
                discards = [str(t) for t in hand.discards]
                melds = [_meld_json(m) for m in hand.melds]
                kans = self._kans(hand)
                riichi = bool(hand.is_riichi)
                tile_count = len(hand.tiles)
            except Exception:
                discards, melds, kans, riichi, tile_count = [], [], [], False, 0
            row: dict[str, Any] = {
                "role": role,
                "riichi": riichi,
                "score": int(self.engine.game_state.scores[i]),
                "tileCount": tile_count,
                "discards": discards,
                "melds": melds,
                "kans": kans,
            }
            if i == viewer:
                row["tenpai"] = self._self_tenpai(i)
            else:
                row["tenpai"] = {"hidden": True}
            players.append(row)
        last_discard = None
        if self.engine._last_discarded_tile is not None and self.engine._last_discarded_player is not None:
            last_discard = {
                "role": self._role(self.engine._last_discarded_player),
                "tile": str(self.engine._last_discarded_tile),
            }
        return {
            "dealer": obs["dealer"],
            "wallRemaining": obs["wallRemaining"],
            "honba": obs["honba"],
            "riichiSticks": obs["riichiSticks"],
            "doraIndicators": obs["doraIndicators"],
            "waitingOn": obs["waitingOn"],
            "lastAction": obs["lastAction"],
            "lastDiscard": last_discard,
            "kyokuEnded": obs["kyokuEnded"],
            "players": players,
        }

    def _recent_query(self, args: dict[str, Any]) -> dict[str, Any]:
        raw = args.get("limit")
        if raw is None:
            limit = 24
        elif isinstance(raw, bool) or not isinstance(raw, (int, float)):
            raise ActError("bad_query", "limit must be a number")
        else:
            limit = int(raw)
        limit = min(64, max(1, limit))
        actions: list[dict[str, Any]] = []
        for event in self.log[-limit:]:
            data = event.get("data") if isinstance(event.get("data"), dict) else {}
            tile = data.get("tile") if isinstance(data, dict) else None
            row: dict[str, Any] = {
                "ply": event.get("ply"),
                "role": event.get("actor"),
                "kind": event.get("kind"),
                "text": event.get("text"),
                "data": data,
            }
            if isinstance(tile, str) and tile:
                row["tile"] = tile
            actions.append(row)
        return {"actions": actions}

    def query(self, player: int, name: str, args: dict[str, Any]) -> Any:
        if name == "table":
            return self._table_query(player)
        if name == "recent":
            return self._recent_query(args)
        if name != "tenpai_after_discard":
            raise ActError("unknown_query", f"unknown query {name}")
        raw = args.get("tile")
        if not isinstance(raw, str) or not raw:
            raise ActError("bad_query", "tile is required")
        try:
            hint = self.engine.get_tenpai_hint_after_discard(player, parse_tile(raw))
        except (RuleError, PyRiichiError, ValueError) as err:
            raise ActError("bad_query", str(err)) from err
        if hint is None:
            return {"tenpai": False, "furiten": False, "waits": []}
        return {
            "tenpai": True,
            "furiten": bool(hint.furiten),
            "waits": [{"tile": str(w.tile), "remaining": int(w.remaining)} for w in hint.waits],
        }


class ActError(Exception):
    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
