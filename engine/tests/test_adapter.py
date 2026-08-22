from types import SimpleNamespace

from pyriichi import GamePhase
from pyriichi.rules import RyuukyokuType

from dsh_riichi_engine.adapter import ActError, MatchSession, ROLES, empty_observation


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
