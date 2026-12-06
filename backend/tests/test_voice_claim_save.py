"""The one way a voice is learned: a press during a take, then a name."""

import wave
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import mock

import numpy as np

from backend import main
from backend.voice_extract import VoiceExtractor
from backend.voice_profiles import DIMENSIONS, SLOTS, VoiceProfileStore

RATE = 16000


def unit(seed: int) -> np.ndarray:
    raw = np.random.default_rng(seed).normal(size=DIMENSIONS)
    return (raw / np.linalg.norm(raw)).astype(np.float32)


def tone(seconds: float) -> bytes:
    t = np.arange(int(seconds * RATE)) / RATE
    return (np.sin(2 * np.pi * 220 * t) * 8000).astype("<i2").tobytes()


class FakeModel:
    def __init__(self, value=None):
        self.value = unit(5) if value is None else value

    def embed(self, audio):
        return self.value

    def extract(self, mixture, embedding):
        return mixture


class ClaimTests(unittest.TestCase):
    def setUp(self):
        self._tmp = TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.store = VoiceProfileStore(Path(self._tmp.name) / "voice_profiles.json")
        saved = (main.VOICE_PROFILES, main._ACTIVE_VOICE_MASK)
        main.VOICE_PROFILES = self.store
        main._ACTIVE_VOICE_CLAIM[0] = None

        def restore():
            main.VOICE_PROFILES, main._ACTIVE_VOICE_MASK = saved
            main._ACTIVE_VOICE_CLAIM[0] = None

        self.addCleanup(restore)

    def extractor(self, seconds: float, model=None) -> VoiceExtractor:
        gate = VoiceExtractor(model or FakeModel(), None)
        gate.feed(tone(seconds))
        main._ACTIVE_VOICE_MASK = gate
        return gate

    def test_a_press_sets_the_owner_and_save_keeps_the_wav_and_the_embedding(self):
        gate = self.extractor(5.0)
        self.assertFalse(gate.has_owner)
        self.assertTrue(main.claim_voice_for_recording()["claimed"])
        self.assertTrue(gate.has_owner)
        saved = main.save_claimed_voice(payload={"name": "  я   сегодня "})
        profile = self.store.profiles()[saved["saved_slot"]]
        self.assertEqual(profile.name, "я сегодня")
        self.assertEqual(self.store.enabled_slot(), profile.slot)
        np.testing.assert_allclose(profile.as_vector(), unit(5), atol=1e-6)
        capture = Path(profile.capture)
        self.assertEqual(capture.parent, self.store.captures_dir)
        self.assertRegex(capture.name, r"^slot1-\d{8}T\d{6}Z\.wav$")
        with wave.open(str(capture)) as handle:
            self.assertEqual((handle.getframerate(), handle.getnchannels(), handle.getsampwidth()), (RATE, 1, 2))
            self.assertGreaterEqual(handle.getnframes(), int(main.CLAIM_MIN_SECONDS * RATE))

    def test_the_press_refuses_what_it_cannot_use(self):
        with self.assertRaises(main.HTTPException) as caught:
            main.claim_voice_for_recording()  # no recording
        self.assertEqual(caught.exception.status_code, 400)
        self.extractor(0.5)
        with self.assertRaises(main.HTTPException) as caught:
            main.claim_voice_for_recording()
        self.assertIn("keep speaking", caught.exception.detail)
        model = FakeModel()
        model.embed = lambda audio: None
        self.extractor(5.0, model)
        with self.assertRaises(main.HTTPException):
            main.claim_voice_for_recording()
        self.assertIsNone(main._ACTIVE_VOICE_CLAIM[0])

    def test_save_needs_a_claim_and_a_name_and_a_free_slot(self):
        with self.assertRaises(main.HTTPException) as caught:
            main.save_claimed_voice(payload={"name": "я"})
        self.assertIn("That is me", caught.exception.detail)
        main._ACTIVE_VOICE_CLAIM[0] = {"pcm": tone(3.0), "embedding": unit(1)}
        with self.assertRaises(main.HTTPException) as caught:
            main.save_claimed_voice(payload={"name": "   "})
        self.assertEqual(caught.exception.status_code, 400)
        for slot in range(1, SLOTS + 1):
            self.store.save(slot, f"track {slot}", unit(slot + 10))
        with self.assertRaises(main.HTTPException) as caught:
            main.save_claimed_voice(payload={"name": "ещё"})
        self.assertEqual(caught.exception.status_code, 409)

    def test_the_new_voice_replaces_the_enabled_one_and_the_claim_ends_with_the_take(self):
        self.store.save(1, "old", unit(2))
        main._ACTIVE_VOICE_CLAIM[0] = {"pcm": tone(3.0), "embedding": unit(3)}
        self.assertEqual(main.save_claimed_voice(payload={"name": "new"})["saved_slot"], 2)
        self.assertEqual(self.store.enabled_slot(), 2)
        main.clear_active_voice_mask()
        self.assertIsNone(main._ACTIVE_VOICE_CLAIM[0])
        self.assertIsNone(main._ACTIVE_VOICE_MASK)


if __name__ == "__main__":  # pragma: no cover
    unittest.main()
