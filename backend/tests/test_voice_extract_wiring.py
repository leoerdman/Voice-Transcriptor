"""Which gate a take gets, and that the state line carries the extractor."""

from __future__ import annotations

import asyncio
import unittest
from unittest import mock

import numpy as np

from backend.tests.test_live import IsolatedBackendMainImportMixin
from backend.tests.test_voice_claim_save import FakeModel, tone, unit
from backend.voice_extract import VoiceExtractor
from backend.voice_mask_worker import MaskWorker


class GateChoiceTests(IsolatedBackendMainImportMixin, unittest.TestCase):
    def setUp(self):
        super().setUp()
        self.model = FakeModel()
        self.present = True
        for patcher in (
            mock.patch("backend.voice_extract.models_present", lambda *a: self.present),
            mock.patch("backend.voice_extract.TargetSpeakerModel", lambda **_: self.model),
        ):
            patcher.start()
            self.addCleanup(patcher.stop)

    def enable(self):
        self.main.VOICE_PROFILES.save(1, "me", unit(2))

    def test_solo_off_passes_the_take_through_so_a_press_can_make_the_first_voice(self):
        gate = self.main.recording_voice_mask()
        self.assertFalse(gate.has_owner)
        self.assertIs(self.main._ACTIVE_VOICE_MASK, gate)
        self.assertEqual(b"".join(gate.feed(tone(3.0)) + gate.flush()), tone(3.0))
        self.assertEqual(gate.withheld_bytes, 0)

    def test_without_models_there_is_no_gate_and_solo_off_stays_quiet(self):
        self.present = False
        with self.assertNoLogs("backend.main", level="WARNING"):
            self.assertIsNone(self.main.recording_voice_mask())

    def test_models_present_gives_an_extractor_conditioned_on_the_profile(self):
        self.enable()
        gate = self.main.recording_voice_mask()
        self.assertIsInstance(gate, VoiceExtractor)
        self.assertTrue(gate.has_owner)
        self.assertIs(self.main._ACTIVE_VOICE_MASK, gate)

    def test_models_missing_means_no_gate_and_a_loud_warning(self):
        self.enable()
        self.present = False
        with self.assertLogs("backend.main", level="WARNING") as logs:
            self.assertIsNone(self.main.recording_voice_mask())
        self.assertIn("unmasked", " ".join(logs.output))

    def test_the_state_line_serialises_an_extractor(self):
        gate = VoiceExtractor(self.model, unit(2))
        gate.feed(tone(0.5))

        async def snapshot():
            return MaskWorker(gate, lambda _c: None)._snapshot(final=False)

        event = self.main._voice_mask_event(asyncio.run(snapshot()))
        self.assertEqual(event["type"], "voice-mask")
        self.assertAlmostEqual(event["heardSec"], 0.5)


if __name__ == "__main__":  # pragma: no cover
    unittest.main()
