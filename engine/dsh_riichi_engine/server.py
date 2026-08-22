"""Loopback JSON HTTP for the TypeScript protocol shell."""

from __future__ import annotations

import argparse
import json
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any
from urllib.parse import urlparse

from dsh_riichi_engine.adapter import (
    ActError,
    EngineInvariantError,
    MatchSession,
    empty_observation,
)

STORE_LOCK = threading.Lock()
MATCHES: dict[str, MatchSession] = {}


def _read_json(handler: BaseHTTPRequestHandler) -> dict[str, Any]:
    length = int(handler.headers.get("content-length") or "0")
    if length <= 0:
        return {}
    raw = handler.rfile.read(length)
    if not raw:
        return {}
    body = json.loads(raw.decode("utf-8"))
    if not isinstance(body, dict):
        raise ValueError("json object required")
    return body


def _send(handler: BaseHTTPRequestHandler, status: int, body: dict[str, Any]) -> None:
    payload = json.dumps(body).encode("utf-8")
    handler.send_response(status)
    handler.send_header("content-type", "application/json")
    handler.send_header("content-length", str(len(payload)))
    handler.end_headers()
    handler.wfile.write(payload)


class EngineHandler(BaseHTTPRequestHandler):
    def log_message(self, format: str, *args: Any) -> None:  # noqa: A003
        return

    def do_GET(self) -> None:  # noqa: N802
        parsed = urlparse(self.path)
        parts = [p for p in parsed.path.split("/") if p]
        if parsed.path == "/health":
            _send(self, 200, {"ok": True})
            return
        if parsed.path == "/probe":
            _send(self, 200, {"observation": empty_observation()})
            return
        if len(parts) == 2 and parts[0] == "matches":
            match_id = parts[1]
            with STORE_LOCK:
                match = MATCHES.get(match_id)
            if not match:
                _send(self, 404, {"error": {"code": "no_match", "message": "unknown match"}})
                return
            try:
                snapshot = match.snapshot(None)
            except EngineInvariantError as err:
                _send(self, 500, {"error": {"code": "engine_invalid_state", "message": str(err)}})
                return
            _send(self, 200, snapshot)
            return
        if len(parts) == 4 and parts[0] == "matches" and parts[2] == "player":
            match_id = parts[1]
            try:
                player = int(parts[3])
            except ValueError:
                _send(self, 400, {"error": {"code": "bad_player", "message": "player must be 0-3"}})
                return
            if player < 0 or player > 3:
                _send(self, 400, {"error": {"code": "bad_player", "message": "player must be 0-3"}})
                return
            with STORE_LOCK:
                match = MATCHES.get(match_id)
            if not match:
                _send(self, 404, {"error": {"code": "no_match", "message": "unknown match"}})
                return
            try:
                snapshot = match.snapshot(player)
            except EngineInvariantError as err:
                _send(self, 500, {"error": {"code": "engine_invalid_state", "message": str(err)}})
                return
            _send(self, 200, snapshot)
            return
        _send(self, 404, {"error": {"code": "not_found", "message": "unknown path"}})

    def do_POST(self) -> None:  # noqa: N802
        parsed = urlparse(self.path)
        parts = [p for p in parsed.path.split("/") if p]
        try:
            body = _read_json(self)
        except Exception as err:
            _send(self, 400, {"error": {"code": "bad_json", "message": str(err)}})
            return
        if parsed.path == "/matches":
            match_id = body.get("matchId")
            if not isinstance(match_id, str) or not match_id:
                _send(self, 400, {"error": {"code": "missing_match", "message": "matchId is required"}})
                return
            seed = body.get("seed")
            seed_int = int(seed) if isinstance(seed, int) else None
            with STORE_LOCK:
                match = MatchSession(match_id, seed=seed_int)
                MATCHES[match_id] = match
                snap = match.snapshot(0)
            _send(self, 200, snap)
            return
        if len(parts) == 3 and parts[0] == "matches" and parts[2] == "act":
            match_id = parts[1]
            player = body.get("player")
            action = body.get("action")
            if not isinstance(player, int) or player < 0 or player > 3:
                _send(self, 400, {"error": {"code": "bad_player", "message": "player must be 0-3"}})
                return
            if not isinstance(action, dict):
                _send(self, 400, {"error": {"code": "illegal_action", "message": "action object required"}})
                return
            with STORE_LOCK:
                match = MATCHES.get(match_id)
                if not match:
                    _send(self, 404, {"error": {"code": "no_match", "message": "unknown match"}})
                    return
                try:
                    snap = match.act(player, action)
                except ActError as err:
                    _send(
                        self,
                        400,
                        {
                            "error": {"code": err.code, "message": err.message},
                            "legalActions": match.legal_actions(player),
                        },
                    )
                    return
                except EngineInvariantError as err:
                    _send(
                        self,
                        500,
                        {"error": {"code": "engine_invalid_state", "message": str(err)}},
                    )
                    return
            _send(self, 200, snap)
            return
        if len(parts) == 3 and parts[0] == "matches" and parts[2] == "query":
            match_id = parts[1]
            player = body.get("player")
            name = body.get("name")
            args = body.get("args") if isinstance(body.get("args"), dict) else {}
            if not isinstance(player, int) or player < 0 or player > 3:
                _send(self, 400, {"error": {"code": "bad_player", "message": "player must be 0-3"}})
                return
            if not isinstance(name, str) or not name:
                _send(self, 400, {"error": {"code": "missing_query_name", "message": "query name is required"}})
                return
            with STORE_LOCK:
                match = MATCHES.get(match_id)
                if not match:
                    _send(self, 404, {"error": {"code": "no_match", "message": "unknown match"}})
                    return
                try:
                    result = match.query(player, name, args)
                except ActError as err:
                    _send(self, 400, {"error": {"code": err.code, "message": err.message}})
                    return
            _send(self, 200, {"ok": True, "name": name, "result": result})
            return
        _send(self, 404, {"error": {"code": "not_found", "message": "unknown path"}})

    def do_DELETE(self) -> None:  # noqa: N802
        parsed = urlparse(self.path)
        parts = [p for p in parsed.path.split("/") if p]
        if len(parts) == 2 and parts[0] == "matches":
            with STORE_LOCK:
                MATCHES.pop(parts[1], None)
            _send(self, 200, {"ok": True})
            return
        _send(self, 404, {"error": {"code": "not_found", "message": "unknown path"}})


def serve(host: str, port: int) -> ThreadingHTTPServer:
    httpd = ThreadingHTTPServer((host, port), EngineHandler)
    return httpd


def main() -> None:
    parser = argparse.ArgumentParser(description="dsh-riichi PyRiichi sidecar")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=0)
    args = parser.parse_args()
    httpd = serve(args.host, args.port)
    actual = httpd.server_address[1]
    print(f"dsh-riichi-engine listening on {args.host}:{actual}", flush=True)
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        httpd.server_close()
