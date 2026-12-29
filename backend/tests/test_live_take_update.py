"""A take's collection can change after the live socket opened (S-04).

A screen take whose screen session could not start is a voice take; the
renderer says so on the live socket and the recovery sidecar is re-filed,
so a crash after the demotion recovers the take under Live, not under
Screen Sessions with no screenshots."""

from __future__ import annotations

import asyncio
import json
import tempfile
import unittest
from pathlib import Path

from backend import main as backend_main


def _recovery(tmp: Path, collection: str = "screen", sid: str = "screen-20261120-161137-697") -> dict:
    meta = {"session_id": "s1", "recording_collection": collection, "screen_session_id": sid, "status": "recording"}
    meta_path = tmp / "s1.json"
    meta_path.write_text(json.dumps(meta), encoding="utf-8")
    return {"meta": dict(meta), "meta_path": meta_path}


class FakeSocket:
    def __init__(self, frames):
        self._frames = list(frames)

    async def receive(self):
        return self._frames.pop(0)


class TakeUpdateTests(unittest.TestCase):
    def test_adding_drawing_attaches_the_session_to_existing_audio(self):
        with tempfile.TemporaryDirectory() as d:
            rec = _recovery(Path(d), "live", "")
            sid = "screen-20261120-161137-697"
            backend_main._apply_live_take_update(rec, {
                "type": "take", "recording_collection": "screen", "screen_session_id": sid,
            })
            saved = json.loads(rec["meta_path"].read_text())
            self.assertEqual(saved["recording_collection"], "screen")
            self.assertEqual(saved["screen_session_id"], sid)

    def test_demotion_refiles_the_sidecar_as_live_and_drops_the_screen_session(self):
        with tempfile.TemporaryDirectory() as d:
            rec = _recovery(Path(d))
            backend_main._apply_live_take_update(rec, {"type": "take", "recording_collection": "live"})
            on_disk = json.loads(rec["meta_path"].read_text(encoding="utf-8"))
            self.assertEqual(on_disk["recording_collection"], "live")
            self.assertEqual(on_disk["screen_session_id"], "")
            self.assertEqual(on_disk["status"], "recording")
            self.assertEqual(rec["meta"]["recording_collection"], "live")

    def test_an_unsupported_collection_changes_nothing(self):
        with tempfile.TemporaryDirectory() as d:
            rec = _recovery(Path(d))
            backend_main._apply_live_take_update(rec, {"type": "take", "recording_collection": "nope"})
            on_disk = json.loads(rec["meta_path"].read_text(encoding="utf-8"))
            self.assertEqual(on_disk["recording_collection"], "screen")
            self.assertTrue(on_disk["screen_session_id"])

    def test_no_recovery_context_is_harmless(self):
        backend_main._apply_live_take_update(None, {"type": "take", "recording_collection": "live"})

    def test_the_live_receiver_applies_take_updates_and_never_returns_them(self):
        with tempfile.TemporaryDirectory() as d:
            rec = _recovery(Path(d))
            ws = FakeSocket([
                {"type": "websocket.receive", "text": json.dumps({"type": "take", "recording_collection": "live"})},
                {"type": "websocket.receive", "bytes": b"\x00\x01"},
            ])
            msg = asyncio.run(backend_main._ws_recv_live(ws, rec))
            self.assertEqual(msg, {"kind": "bytes", "data": b"\x00\x01"})
            self.assertEqual(rec["meta"]["recording_collection"], "live")

    def test_finalize_still_reaches_the_session(self):
        ws = FakeSocket([{"type": "websocket.receive", "text": json.dumps({"type": "finalize"})}])
        msg = asyncio.run(backend_main._ws_recv_live(ws, None))
        self.assertEqual(msg["payload"]["type"], "finalize")



class LiveSocketContractTests(unittest.TestCase):
    def test_take_update_matches_the_shared_contract(self):
        contract = json.loads(
            (Path(__file__).resolve().parents[2] / "contracts" / "live-socket.json").read_text(encoding="utf-8")
        )
        self.assertEqual(backend_main.LIVE_TAKE_CONTROL_TYPE, contract["takeUpdate"]["type"])
        with tempfile.TemporaryDirectory() as d:
            rec = _recovery(Path(d))
            payload = {k: v for k, v in contract["takeUpdate"].items() if not k.startswith("_")}
            backend_main._apply_live_take_update(rec, payload)
            self.assertEqual(rec["meta"]["recording_collection"], "live")


if __name__ == "__main__":
    unittest.main()
