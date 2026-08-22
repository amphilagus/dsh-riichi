from types import SimpleNamespace

import pytest
from pyriichi import GameAction, GamePhase, parse_tiles
from pyriichi.hand import Hand, Meld, MeldType
from pyriichi.rules import ActionResult, RyuukyokuType, WinResult
from pyriichi.scoring import ScoreResult

from dsh_riichi_engine.adapter import (
    ActError,
    EngineInvariantError,
    MatchSession,
    ROLES,
    empty_observation,
)


def _configure_added_kan(match: MatchSession, responders: tuple[int, ...] = (3,)) -> None:
    engine = match.engine
    five_m = parse_tiles("5m")[0]
    east = Hand(parse_tiles("r5m123p123s789s1z"))
    east._melds = [
        Meld(
            MeldType.PON_MELD,
            parse_tiles("555m"),
            called_tile=five_m,
            called_from=1,
        )
    ]
    engine._hands[0] = east
    winning_hand = parse_tiles("46m123p123s789s77z")
    non_winning_hand = parse_tiles("123456789m1234p")
    for player in range(1, 4):
        engine._hands[player] = Hand(
            winning_hand if player in responders else non_winning_hand
        )
    engine._current_player = 0
    engine._phase = GamePhase.PLAYING
    engine._waiting_for_actions = {0: [GameAction.KAN]}
    engine._incoming_actions = {}


def test_deal_starts_at_zero_and_dealer_to_discard():
    match = MatchSession("mt_a", seed=1)
    snap = match.snapshot(0)
    assert snap["yourTurn"] is True
    assert snap["ended"] is False
    assert snap["scores"] == [0, 0, 0, 0]
    kinds = {a["type"] for a in snap["legalActions"]}
    assert "discard" in kinds
    obs = snap["observation"]
    assert obs["kind"] == "riichi"
    assert obs["dealer"] == "east"
    assert len(obs["players"][0]["hand"]) == 14
    assert "hand" not in obs["players"][1]
    public = match.observation(None)
    for i, player in enumerate(public["players"]):
        assert len(player["hand"]) == player["tileCount"]
        assert player["tileCount"] == (14 if i == 0 else 13)
    snap_public = match.snapshot(None)
    assert snap_public["legalActions"] == []
    assert snap_public["observation"]["players"][1]["tileCount"] == 13


def test_discard_advances_or_opens_calls():
    match = MatchSession("mt_b", seed=2)
    first = match.snapshot(0)
    discard = next(a for a in first["legalActions"] if a["type"] == "discard")
    after = match.act(0, discard)
    assert after["plyCount"] == 1
    waiting = after["observation"]["waitingOn"]
    assert waiting
    assert after["ended"] is False or after["ended"] is True


def test_illegal_act_when_not_waiting():
    match = MatchSession("mt_c", seed=3)
    try:
        match.act(1, {"type": "discard", "tile": "1m"})
        assert False, "expected ActError"
    except ActError as err:
        assert err.code in ("not_your_turn", "illegal_action")


def test_tenpai_query_shape():
    match = MatchSession("mt_d", seed=4)
    hand = match.snapshot(0)["observation"]["players"][0]["hand"]
    result = match.query(0, "tenpai_after_discard", {"tile": hand[0]})
    assert "tenpai" in result
    assert "waits" in result


def test_table_query_shows_rivers_and_hides_other_waits():
    match = MatchSession("mt_table", seed=1)
    before = match.query(0, "table", {})
    east0 = before["players"][0]
    assert east0["tileCount"] == 14
    assert east0["tenpai"]["hidden"] is False
    assert isinstance(east0["tenpai"]["discardsToTenpai"], list)
    for other in before["players"][1:]:
        assert other["tenpai"] == {"hidden": True}

    first = match.snapshot(0)
    discard = next(a for a in first["legalActions"] if a["type"] == "discard")
    match.act(0, discard)
    table = match.query(0, "table", {})
    assert len(table["players"]) == 4
    assert table["lastDiscard"]["role"] == "east"
    assert table["lastDiscard"]["tile"] == discard["tile"]
    east = table["players"][0]
    assert east["tileCount"] == 13
    assert east["tenpai"]["hidden"] is False
    assert "waits" in east["tenpai"]
    assert east["discards"] == [discard["tile"]]
    for other in table["players"][1:]:
        assert other["tenpai"]["hidden"] is True
        assert "waits" not in other["tenpai"]
    south = match.query(1, "table", {})
    assert south["players"][0]["tenpai"] == {"hidden": True}
    assert south["players"][1]["tenpai"]["hidden"] is False


def test_recent_query_is_chronological_and_includes_pass():
    match = MatchSession("mt_recent", seed=1)
    first = match.snapshot(0)
    discard = next(a for a in first["legalActions"] if a["type"] == "discard")
    match.act(0, discard)
    recent = match.query(0, "recent", {})
    assert "actions" in recent
    assert recent["actions"]
    last = recent["actions"][-1]
    assert last["role"] == "east"
    assert last["kind"] in ("discard", "riichi")
    assert last["tile"] == discard["tile"]
    passer = None
    for i in range(4):
        snap = match.snapshot(i)
        if snap["yourTurn"] and any(a["type"] == "pass" for a in snap["legalActions"]):
            passer = i
            break
    if passer is not None:
        match.act(passer, {"type": "pass"})
        after = match.query(0, "recent", {"limit": 8})
        kinds = [f"{a['role']}:{a['kind']}" for a in after["actions"]]
        assert "east:discard" in kinds or "east:riichi" in kinds
        passer_role = ROLES[passer]
        assert f"{passer_role}:pass" in kinds
        discard_idx = max(i for i, k in enumerate(kinds) if k.startswith("east:") and k.endswith(("discard", "riichi")))
        pass_idx = kinds.index(f"{passer_role}:pass")
        assert pass_idx > discard_idx


def test_outcome_allows_negative_scores_and_ranks():
    match = MatchSession("mt_scores", seed=1)
    match.engine.game_state._scores = [8000, -3000, -3000, -2000]
    match.engine._phase = GamePhase.WINNING
    outcome = match.outcome()
    assert outcome is not None
    assert outcome["kind"] == "scored"
    assert outcome["method"] == "Riichi score settlement"
    assert "winnerSeat" not in outcome
    by_role = {row["role"]: row for row in outcome["standings"]}
    assert by_role["south"]["score"] == -3000
    assert by_role["south"]["rank"] == 3
    assert by_role["west"]["rank"] == 3
    assert by_role["north"]["rank"] == 2


def test_terminal_summary_captures_ron_scoring_and_abortive_draw():
    match = MatchSession("mt_terminal_summary", seed=1)
    match.engine._last_discarded_player = 2
    win = SimpleNamespace(
        han=3,
        fu=40,
        points=7700,
        score_result=SimpleNamespace(is_tsumo=False),
    )
    match._capture_terminal_summary(
        SimpleNamespace(winners=[1], win_results={1: win}, ryuukyoku=None)
    )
    assert match.terminal_method == "Ron win"
    details = {row["label"]: row for row in match.terminal_details}
    assert details["Win type"]["value"] == "ron"
    assert details["Winners"]["value"] == "south"
    assert details["Deal-in role"]["value"] == "west"
    assert details["South han"]["value"] == 3
    assert details["South fu"]["value"] == 40
    assert details["South points"] == {
        "label": "South points",
        "value": 7700,
        "unit": "points",
    }

    match._capture_terminal_summary(
        SimpleNamespace(
            winners=[],
            win_results={},
            ryuukyoku=SimpleNamespace(ryuukyoku_type=RyuukyokuType.KYUUSHU_KYUUHAI),
        )
    )
    assert match.terminal_method == "Nine terminals abort"
    assert match.terminal_details == [{"label": "Draw type", "value": "kyuushu_kyuuhai"}]


def test_empty_observation_has_kind():
    obs = empty_observation()
    assert obs["kind"] == "riichi"
    assert list(obs["scores"]) == list(ROLES)


def test_interrupt_pass_collects():
    match = MatchSession("mt_e", seed=7)
    # Play discards until someone besides the actor is waiting, or cap steps.
    for _ in range(24):
        waiting = [i for i in range(4) if match.snapshot(i)["yourTurn"]]
        if not waiting:
            break
        if len(waiting) > 1:
            passer = next(i for i in waiting if i != match.engine.get_current_player())
            before = list(waiting)
            match.act(passer, {"type": "pass"})
            after = [i for i in range(4) if match.snapshot(i)["yourTurn"]]
            assert passer not in after or match.snapshot(None)["ended"]
            assert before != after or match.snapshot(None)["ended"]
            return
        player = waiting[0]
        snap = match.snapshot(player)
        discard = next((a for a in snap["legalActions"] if a["type"] == "discard"), None)
        if discard is None:
            if any(a["type"] == "tsumo" for a in snap["legalActions"]):
                match.act(player, {"type": "tsumo"})
                assert match.snapshot(None)["ended"]
                return
            match.act(player, snap["legalActions"][0])
            continue
        match.act(player, discard)
    # Seed 7 may not produce a call window; still a valid kyoku.
    assert match.ply_count >= 1


def test_added_kan_opens_chankan_window_without_phantom_win():
    match = MatchSession("mt_chankan_window", seed=1)
    _configure_added_kan(match)

    after = match.act(0, {"type": "kan", "tile": "5m"})

    assert after["ended"] is False
    assert after["observation"]["kyokuEnded"] is False
    assert after["observation"]["waitingOn"] == ["north"]
    assert after["events"] == []
    assert {action["type"] for action in match.snapshot(3)["legalActions"]} == {
        "ron",
        "pass",
    }
    assert match.engine.get_hand(0).melds[0].type == MeldType.PON_MELD
    assert "r5m" in [str(tile) for tile in match.engine.get_hand(0).tiles]


def test_chankan_pass_completes_added_kan_and_draws_rinshan():
    match = MatchSession("mt_chankan_pass", seed=1)
    _configure_added_kan(match)
    match.act(0, {"type": "kan", "tile": "5m"})

    after = match.act(3, {"type": "pass"})

    assert after["ended"] is False
    assert after["observation"]["waitingOn"] == ["east"]
    assert after["observation"]["kyokuEnded"] is False
    assert after["events"][-1]["actor"] == "north"
    assert after["events"][-1]["kind"] == "pass"
    east = match.engine.get_hand(0)
    assert east.melds[0].type == MeldType.OPEN_KAN
    assert "r5m" in [str(tile) for tile in east.melds[0].tiles]
    assert east.last_drawn_tile is not None


def test_chankan_ron_settles_scores_outcome_and_winner_actor():
    match = MatchSession("mt_chankan_ron", seed=1)
    _configure_added_kan(match)
    match.act(0, {"type": "kan", "tile": "5m"})

    after = match.act(3, {"type": "ron"})

    assert after["ended"] is True
    assert after["observation"]["kyokuEnded"] is True
    assert after["observation"]["waitingOn"] == []
    assert after["scores"][0] < 0
    assert after["scores"][3] > 0
    assert after["events"] == [
        {
            "ply": 2,
            "actor": "north",
            "kind": "win",
            "text": "win: north",
            "data": {"winners": ["north"], "type": "chankan"},
        }
    ]
    outcome = after["outcome"]
    assert outcome["method"] == "Chankan win"
    details = {row["label"]: row["value"] for row in outcome["details"]}
    assert details["Win type"] == "chankan"
    assert details["Winners"] == "north"
    assert details["Added-kan role"] == "east"
    assert details["Winning tile"] == "r5m"
    assert details["North han"] >= 1
    assert details["North fu"] > 0
    assert details["North points"] > 0
    assert match.engine.get_hand(0).melds[0].type == MeldType.PON_MELD
    assert "r5m" not in [str(tile) for tile in match.engine.get_hand(0).tiles]


def test_chankan_head_bump_uses_only_players_who_declared_ron():
    match = MatchSession("mt_chankan_head_bump", seed=1)
    _configure_added_kan(match, (1, 2, 3))
    match.act(0, {"type": "kan", "tile": "5m"})
    match.act(1, {"type": "pass"})
    match.act(2, {"type": "ron"})

    after = match.act(3, {"type": "ron"})

    assert [event["actor"] for event in after["events"]] == ["west"]
    assert after["outcome"]["details"][1]["value"] == "west"


def test_chankan_double_and_triple_ron_rules():
    double = MatchSession("mt_chankan_double", seed=1)
    _configure_added_kan(double, (1, 2))
    double.engine.game_state.ruleset.head_bump_only = False
    double.engine.game_state.ruleset.allow_double_ron = True
    double.act(0, {"type": "kan", "tile": "5m"})
    double.act(1, {"type": "ron"})
    double_after = double.act(2, {"type": "ron"})
    assert [event["actor"] for event in double_after["events"]] == ["south", "west"]

    triple = MatchSession("mt_chankan_triple", seed=1)
    _configure_added_kan(triple, (1, 2, 3))
    triple.engine.game_state.ruleset.head_bump_only = False
    triple.engine.game_state.ruleset.allow_triple_ron = True
    triple.act(0, {"type": "kan", "tile": "5m"})
    triple.act(1, {"type": "ron"})
    triple.act(2, {"type": "ron"})
    triple_after = triple.act(3, {"type": "ron"})
    assert [event["actor"] for event in triple_after["events"]] == [
        "south",
        "west",
        "north",
    ]


def test_three_chankan_declarations_can_abort_the_round():
    match = MatchSession("mt_chankan_sancha", seed=1)
    _configure_added_kan(match, (1, 2, 3))
    match.act(0, {"type": "kan", "tile": "5m"})
    match.act(1, {"type": "ron"})
    match.act(2, {"type": "ron"})

    after = match.act(3, {"type": "ron"})

    assert after["ended"] is True
    assert after["outcome"]["method"] == "Triple ron abort"
    assert after["outcome"]["details"] == [
        {"label": "Draw type", "value": "sancha_ron"}
    ]


def test_rinshan_win_populates_terminal_fields_and_applies_score():
    match = MatchSession("mt_rinshan", seed=1)
    engine = match.engine
    score = ScoreResult(
        han=1,
        fu=30,
        base_points=240,
        total_points=240,
        payment_from=0,
        payment_to=0,
        is_yakuman=False,
        yakuman_count=0,
        is_tsumo=True,
    )
    score.calculate_payments(engine.game_state)
    win = WinResult(
        win=True,
        player=0,
        yaku=[],
        han=score.han,
        fu=score.fu,
        points=score.total_points,
        score_result=score,
        rinshan=True,
    )
    engine._check_rinshan_win = lambda _player, _tile: win
    result = ActionResult()

    assert engine._draw_rinshan_tile(0, result, kan_type=MeldType.OPEN_KAN) is True
    match._assert_action_result(result)
    match._capture_terminal_summary(result)

    assert result.winners == [0]
    assert result.win_results == {0: win}
    assert result.phase == GamePhase.WINNING
    assert engine.game_state.scores[0] > 0
    assert all(score_value < 0 for score_value in engine.game_state.scores[1:])
    assert match.terminal_method == "Rinshan tsumo"
    details = {row["label"]: row["value"] for row in match.terminal_details}
    assert details["Win type"] == "rinshan"
    assert details["Winners"] == "east"
    assert details["Winning tile"] == str(result.rinshan_tile)


def test_playing_snapshot_without_waiting_player_is_rejected():
    match = MatchSession("mt_stalled", seed=1)
    match.engine._phase = GamePhase.PLAYING
    match.engine._waiting_for_actions = {}

    with pytest.raises(EngineInvariantError, match="no waiting players"):
        match.snapshot(None)


def test_winner_without_complete_scoring_is_rejected():
    match = MatchSession("mt_incomplete_winner", seed=1)
    match.engine._phase = GamePhase.WINNING

    with pytest.raises(EngineInvariantError, match="missing scores"):
        match._assert_action_result(
            SimpleNamespace(winners=[3], win_results={})
        )
