"""DSH compatibility fixes for the pinned PyRiichi 0.1.1 engine."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Optional

from pyriichi import GameAction, GamePhase, RuleEngine, Tile
from pyriichi.hand import MeldType
from pyriichi.rules import ActionResult, RyuukyokuResult, RyuukyokuType


@dataclass(frozen=True)
class _PendingAddedKan:
    player: int
    tile: Tile
    responders: tuple[int, ...]


class EngineInvariantError(RuntimeError):
    """The engine reached a state that must not be exposed as a valid snapshot."""


class DshRuleEngine(RuleEngine):
    """Patch added-kan and rinshan terminal handling without modifying PyRiichi."""

    def __init__(self, num_players: int = 4):
        super().__init__(num_players=num_players)
        self._dsh_pending_added_kan: _PendingAddedKan | None = None
        self._dsh_finishing_added_kan = False
        self.last_win_kind: str | None = None
        self.last_win_from: int | None = None
        self.last_win_tile: Tile | None = None

    def start_round(self) -> None:
        super().start_round()
        self._dsh_pending_added_kan = None
        self._dsh_finishing_added_kan = False
        self.last_win_kind = None
        self.last_win_from = None
        self.last_win_tile = None

    def _added_kan_tile(self, player: int, tile: Optional[Tile]) -> Tile | None:
        if player != self._current_player:
            return None
        candidates = [
            meld
            for meld in self._hands[player].can_kan(None)
            if meld.type == MeldType.OPEN_KAN and meld.called_tile is not None
        ]
        called_tile = candidates[0].called_tile if tile is None and candidates else tile
        if called_tile is None or not any(
            meld.called_tile == called_tile for meld in candidates
        ):
            return None
        hand_tiles = self._hands[player].tiles
        return next(
            (
                hand_tile
                for hand_tile in hand_tiles
                if self._same_tile_variant(hand_tile, called_tile)
            ),
            next(
                (
                    hand_tile
                    for hand_tile in hand_tiles
                    if self._same_tile_type(hand_tile, called_tile)
                ),
                None,
            ),
        )

    def _check_chankan(self, kan_player: int, kan_tile: Tile) -> list[int]:
        if self._dsh_finishing_added_kan:
            return []
        return super()._check_chankan(kan_player, kan_tile)

    def _handle_kan(
        self, player: int, tile: Optional[Tile] = None, **kwargs
    ) -> ActionResult:
        added_tile = self._added_kan_tile(player, tile)
        if not self._dsh_finishing_added_kan and added_tile is not None:
            responders = tuple(super()._check_chankan(player, added_tile))
            if responders:
                self._pending_kan_tile = (player, added_tile)
                self._dsh_pending_added_kan = _PendingAddedKan(
                    player=player,
                    tile=added_tile,
                    responders=responders,
                )
                waiting = {
                    responder: [GameAction.RON, GameAction.PASS]
                    for responder in responders
                }
                self._waiting_for_actions = waiting
                return ActionResult(waiting_for=waiting)
        return super()._handle_kan(player, tile=tile, **kwargs)

    def _resolve_decisions(self) -> ActionResult:
        pending = self._dsh_pending_added_kan
        if pending is None:
            return super()._resolve_decisions()

        actions = self._incoming_actions
        self._incoming_actions = {}
        ron_players = [
            player
            for player, (action, _, _) in actions.items()
            if action == GameAction.RON
        ]
        if not ron_players:
            self._dsh_finishing_added_kan = True
            try:
                result = super()._handle_kan(pending.player, tile=pending.tile)
            finally:
                self._dsh_finishing_added_kan = False
                self._dsh_pending_added_kan = None
                self._pending_kan_tile = None
            return result

        ordered = [
            player
            for offset in range(1, self._num_players)
            if (player := (pending.player + offset) % self._num_players) in ron_players
        ]
        ruleset = self._game_state.ruleset
        if len(ordered) >= 3 and not ruleset.allow_triple_ron:
            self._remove_robbed_added_tile(pending.player, pending.tile)
            self._dsh_pending_added_kan = None
            self._pending_kan_tile = None
            self._waiting_for_actions = {}
            result = ActionResult(
                ryuukyoku=RyuukyokuResult(
                    ryuukyoku=True,
                    ryuukyoku_type=RyuukyokuType.SANCHA_RON,
                )
            )
            self._settle_ryuukyoku_round(
                ruleset.abortive_draw_dealer_continues
            )
            result.phase = self._phase
            return result

        if len(ordered) >= 3:
            winners = ordered[:3]
        elif ruleset.head_bump_only:
            winners = ordered[:1]
        elif len(ordered) == 2 and ruleset.allow_double_ron:
            winners = ordered
        else:
            winners = ordered[:1]

        result = ActionResult(chankan=True, winners=winners)
        for winner in winners:
            win_result = self.check_win(winner, pending.tile, is_chankan=True)
            if win_result is not None:
                result.win_results[winner] = win_result

        if set(result.win_results) != set(winners):
            raise EngineInvariantError("chankan winner could not be scored")

        for index, winner in enumerate(winners):
            win_result = result.win_results[winner]
            score_result = win_result.score_result
            if index > 0 and score_result.riichi_sticks_bonus > 0:
                score_result.total_points -= score_result.riichi_sticks_bonus
                score_result.riichi_sticks_bonus = 0
            self.apply_win_score(win_result)

        self._remove_robbed_added_tile(pending.player, pending.tile)
        self._dsh_pending_added_kan = None
        self._pending_kan_tile = None
        self._waiting_for_actions = {}
        self._phase = GamePhase.WINNING
        result.phase = self._phase
        self.last_win_kind = "chankan"
        self.last_win_from = pending.player
        self.last_win_tile = pending.tile
        return result

    def _remove_robbed_added_tile(self, player: int, tile: Tile) -> None:
        hand = self._hands[player]
        index = next(
            (
                index
                for index, hand_tile in enumerate(hand._tiles)
                if self._same_tile_variant(hand_tile, tile)
            ),
            None,
        )
        if index is None:
            index = next(
                (
                    index
                    for index, hand_tile in enumerate(hand._tiles)
                    if self._same_tile_type(hand_tile, tile)
                ),
                None,
            )
        if index is None:
            raise EngineInvariantError(
                "robbed added-kan tile is missing from the declarer's hand"
            )
        removed = hand._tiles.pop(index)
        hand._tile_counts_cache = None
        hand._tenpai_discards = None
        if hand._last_drawn_tile is removed:
            hand._last_drawn_tile = None

    def _draw_rinshan_tile(
        self, player: int, result: ActionResult, *, kan_type: MeldType
    ) -> bool:
        drew_tile = super()._draw_rinshan_tile(player, result, kan_type=kan_type)
        if result.rinshan_win is None:
            return drew_tile

        result.winners = [player]
        result.win_results = {player: result.rinshan_win}
        self.apply_win_score(result.rinshan_win)
        self._waiting_for_actions = {}
        self._phase = GamePhase.WINNING
        result.phase = self._phase
        self.last_win_kind = "rinshan"
        self.last_win_from = None
        self.last_win_tile = result.rinshan_tile
        return drew_tile
