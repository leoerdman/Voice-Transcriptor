"""The slots on disk: what the store refuses, and what it must never lose."""

import json
import tempfile
import unittest
from pathlib import Path

import numpy as np

from backend.voice_profiles import DIMENSIONS, SLOTS, ProfileError, VoiceProfileStore


def vector(seed: int = 1) -> np.ndarray:
    raw = np.random.default_rng(seed).normal(size=DIMENSIONS).astype(np.float32)
    return raw / np.linalg.norm(raw)


def entry(seed: int = 1, name: str = "Good") -> dict:
    return {"name": name, "vector": [float(v) for v in vector(seed)], "created_at": "t"}


class StoreTestCase(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.path = Path(self._tmp.name) / "voice_profiles.json"
        self.store = VoiceProfileStore(self.path)

    def write(self, **data) -> None:
        self.path.write_text(json.dumps({"model": "ps4", **data}), encoding="utf-8")


class RoundTripTests(StoreTestCase):
    def test_a_profile_survives_a_reload_with_its_capture(self):
        self.store.save(1, "  Leo   himself ", vector(3), capture="C:/data/voice_profiles/slot1.wav")
        again = VoiceProfileStore(self.path).profiles()[1]
        self.assertEqual((again.name, again.slot), ("Leo himself", 1))
        self.assertEqual(again.capture, "C:/data/voice_profiles/slot1.wav")
        np.testing.assert_allclose(again.as_vector(), vector(3), atol=1e-6)
        entry_keys = set(json.loads(self.path.read_text(encoding="utf-8"))["profiles"]["1"])
        self.assertEqual(entry_keys, {"name", "vector", "created_at", "capture"})

    def test_every_slot_is_always_drawn(self):
        self.store.save(3, "c", vector())
        slots = self.store.slots()
        self.assertEqual(len(slots), SLOTS)
        self.assertEqual([i + 1 for i, s in enumerate(slots) if s is not None], [3])

    def test_saving_the_same_slot_replaces_it(self):
        self.store.save(1, "old", vector(1))
        self.store.save(1, "new", vector(2))
        self.assertEqual([p.name for p in self.store.profiles().values()], ["new"])


class RefusalTests(StoreTestCase):
    def test_what_cannot_be_a_voice_is_refused(self):
        bad = [
            (SLOTS + 1, "x", vector()),
            (1, "x", np.ones(DIMENSIONS - 1)),
            (1, "x", np.zeros(DIMENSIONS)),
            (1, "x", np.full(DIMENSIONS, np.nan)),
            (1, "   ", vector()),
        ]
        for slot, name, vec in bad:
            with self.assertRaises(ProfileError):
                self.store.save(slot, name, vec)


class OwnershipTests(StoreTestCase):
    def test_the_first_profile_is_the_owner_and_can_be_switched_or_cleared(self):
        self.store.save(2, "a", vector(1))
        self.assertEqual(self.store.enabled_slot(), 2)
        self.store.save(1, "b", vector(2))
        self.assertEqual(self.store.enabled_slot(), 2)
        self.store.set_enabled(1)
        self.assertEqual(self.store.enabled().name, "b")
        self.store.set_enabled(None)
        self.assertIsNone(self.store.enabled())
        with self.assertRaises(ProfileError):
            self.store.set_enabled(5)

    def test_deleting_the_owner_hands_over_and_an_empty_slot_reports_it(self):
        self.store.save(1, "a", vector(1))
        self.store.save(2, "b", vector(2))
        self.assertTrue(self.store.delete(1))
        self.assertEqual(self.store.enabled_slot(), 2)
        self.assertFalse(self.store.delete(1))


class BrokenFileTests(StoreTestCase):
    def test_a_half_written_file_reads_as_no_profiles(self):
        self.path.write_text('{"model": "ps4", "profiles": {"1": {"name": "Le', encoding="utf-8")
        self.assertEqual(self.store.profiles(), {})
        self.assertIsNone(self.store.enabled())

    def test_one_bad_entry_does_not_take_the_others_with_it(self):
        self.write(enabled=1, profiles={"1": entry(), "2": {**entry(), "vector": [0.1, 0.2]}})
        self.assertEqual(sorted(self.store.profiles()), [1])
        self.assertEqual(self.store.enabled_slot(), 1)

    def test_an_enabled_slot_that_holds_nothing_is_not_an_owner(self):
        self.write(enabled=2, profiles={"1": entry()})
        self.assertIsNone(self.store.enabled())

    def test_an_old_format_file_is_skipped_so_a_cam_vector_is_never_read_as_ps4(self):
        self.path.write_text(
            json.dumps({"version": 1, "enabled": 1, "profiles": {"1": entry()}}), encoding="utf-8"
        )
        self.assertEqual(self.store.profiles(), {})
        self.assertIsNone(self.store.enabled_slot())
        self.store.save(1, "again", vector(2))
        self.assertEqual(json.loads(self.path.read_text(encoding="utf-8"))["model"], "ps4")
        self.assertEqual(self.store.enabled().name, "again")


if __name__ == "__main__":  # pragma: no cover
    unittest.main()
