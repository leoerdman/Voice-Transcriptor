"""The gate on a thread hands over the same bytes in the same order.

What is pinned is the seam the call site adds: a thread boundary in the middle
of a recording, a submit that never waits for the network, and the flush that
stands between the last seconds and the Finalize frame. The gate is a stub.
"""

from __future__ import annotations

import array
import asyncio
import threading
import time
import unittest

from backend.audio_constants import LIVE_PCM_BYTES_PER_SEC
from backend.voice_mask_worker import MaskWorker

CHUNK = 1600  # 50 ms


class FakeGate:
    """The extractor's contract: keep or zero each chunk, optionally slowly."""

    def __init__(self, refuse: bool = False, delay: float = 0.0) -> None:
        self.refuse, self.delay = refuse, delay
        self.withheld_bytes = 0
        self.state = "idle"
        self._heard = 0

    def feed(self, data: bytes):
        time.sleep(self.delay)
        self._heard += len(data)
        self.state = "closed" if self.refuse else "open"
        if self.refuse:
            self.withheld_bytes += len(data)
            return [bytes(len(data))]
        return [data]

    def flush(self):
        return []

    def heard_seconds(self) -> float:
        return self._heard / LIVE_PCM_BYTES_PER_SEC


def counting_pcm(ms: int) -> bytes:
    """Every sample differs from its neighbours, so a swap is visible."""
    return array.array("h", [(i % 300) + 1 for i in range(ms * 16)]).tobytes()


def chunks(data: bytes):
    return [data[i : i + CHUNK] for i in range(0, len(data), CHUNK)]


class MaskWorkerTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self) -> None:
        self.sent: list = []
        self.reports: list = []

    async def _run(self, gate, data: bytes, **kwargs) -> bytes:
        worker = MaskWorker(
            gate, self.sent.append, on_state=lambda s: self.reports.append((threading.get_ident(), s)), **kwargs
        )
        for chunk in chunks(data):
            worker.submit(chunk)
        await worker.close()
        self.worker = worker
        return b"".join(self.sent)

    async def test_the_bytes_leave_whole_and_in_order(self):
        data = counting_pcm(4000)
        self.assertEqual(await self._run(FakeGate(), data), data)

    async def test_a_refused_recording_keeps_its_length(self):
        data = counting_pcm(4000)
        self.assertEqual(await self._run(FakeGate(refuse=True), data), bytes(len(data)))

    async def test_emit_runs_on_the_loop_thread(self):
        seen: list = []
        worker = MaskWorker(FakeGate(), lambda _d: seen.append(threading.get_ident()))
        for chunk in chunks(counting_pcm(1000)):
            worker.submit(chunk)
        await worker.close()
        self.assertEqual(set(seen), {threading.get_ident()})

    async def test_submit_does_not_wait_for_the_gate(self):
        worker = MaskWorker(FakeGate(delay=0.2), self.sent.append)
        started = time.monotonic()
        for chunk in chunks(counting_pcm(2000)):
            worker.submit(chunk)
        self.assertLess(time.monotonic() - started, 0.2)
        await worker.close()

    async def test_a_gate_that_falls_behind_withholds_what_it_cannot_judge(self):
        data = counting_pcm(4000)
        out = await self._run(FakeGate(delay=0.1), data, max_pending_bytes=4 * CHUNK)
        self.assertTrue(self.worker.degraded)
        self.assertEqual(len(out), len(data), "the byte count never moves")
        self.assertEqual(out[-20 * CHUNK :], bytes(20 * CHUNK))
        self.assertTrue(self.reports[-1][1].degraded)

    async def test_a_byte_after_the_flush_still_leaves_and_close_is_idempotent(self):
        worker = MaskWorker(FakeGate(), self.sent.append)
        await worker.close()
        await worker.close()
        worker.submit(b"\x01\x00" * 10)
        self.assertEqual(b"".join(self.sent), b"\x01\x00" * 10)

    async def test_the_report_says_how_much_and_the_final_is_the_last_word(self):
        await self._run(FakeGate(refuse=True), counting_pcm(4000))
        finals = [s for _, s in self.reports if s.final]
        self.assertEqual(len(finals), 1)
        self.assertTrue(self.reports[-1][1].final)
        self.assertEqual(finals[0].state, "closed")
        self.assertAlmostEqual(finals[0].withheld_sec, 4.0, places=2)
        self.assertEqual({tid for tid, _ in self.reports}, {threading.get_ident()})

    async def test_a_burst_coalesces_and_an_open_gate_withholds_nothing(self):
        await self._run(FakeGate(refuse=True), counting_pcm(10_000))
        self.assertLessEqual(len(self.reports), 30)  # 200 chunks, a line per changed second
        self.reports.clear()
        await self._run(FakeGate(), counting_pcm(3000))
        self.assertEqual((self.reports[-1][1].state, self.reports[-1][1].withheld_sec), ("open", 0.0))


if __name__ == "__main__":  # pragma: no cover
    unittest.main()
