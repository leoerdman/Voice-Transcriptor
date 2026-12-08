"""The voice file: the Solo flag, and what reads as Solo off."""

import json
import tempfile
import unittest
from pathlib import Path

from backend.voice_profiles import VoiceProfileStore


class StoreTestCase(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.path = Path(self._tmp.name) / "voice_profiles.json"
        self.store = VoiceProfileStore(self.path)

    def write(self, **data) -> None:
        self.path.write_text(json.dumps({"model": "cam_en_vox", **data}), encoding="utf-8")


class RoundTripTests(StoreTestCase):
    def test_solo_is_off_before_the_first_write(self):
        self.assertFalse(self.store.voice().solo)

    def test_the_file_holds_exactly_the_flag_and_the_marks(self):
        self.store.set_solo(True)
        self.assertTrue(VoiceProfileStore(self.path).voice().solo)
        self.assertEqual(
            json.loads(self.path.read_text(encoding="utf-8")),
            {"version": 5, "model": "cam_en_vox", "solo": True},
        )
        self.store.set_solo(False)
        self.assertFalse(self.store.voice().solo)


class BrokenFileTests(StoreTestCase):
    def test_a_half_written_file_reads_as_solo_off(self):
        self.path.write_text('{"model": "cam_en_vox", "version": 5, "so', encoding="utf-8")
        self.assertFalse(self.store.voice().solo)

    def test_an_older_layout_reads_as_solo_off_and_is_not_migrated(self):
        self.write(version=4, solo=True, anchors=[[0.1, 0.2]])
        self.assertFalse(self.store.voice().solo)
        self.assertEqual(json.loads(self.path.read_text(encoding="utf-8"))["version"], 4)

    def test_another_models_file_is_never_read(self):
        self.path.write_text(json.dumps({"version": 5, "model": "other", "solo": True}), encoding="utf-8")
        self.assertFalse(self.store.voice().solo)
        self.store.set_solo(True)
        self.assertEqual(json.loads(self.path.read_text(encoding="utf-8"))["model"], "cam_en_vox")


if __name__ == "__main__":  # pragma: no cover
    unittest.main()
