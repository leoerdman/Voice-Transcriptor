"""The owner's feedback on Solo: words sidecars, "this is mine" matching, the queue and what it teaches."""

from __future__ import annotations

import asyncio
import importlib
import json
import os
import sys
import tempfile
import unittest
import wave
from pathlib import Path
from unittest import mock

import numpy as np

from backend import voice_attribution as va
from backend import voice_feedback as vf
from backend.voice_profiles import VoiceProfileStore

RATE = 16000


def unit(*parts: float) -> np.ndarray:
    vector = np.zeros(va.EMBED_DIM, dtype=np.float32)
    vector[: len(parts)] = parts
    return vector / np.linalg.norm(vector)


def words_of(text: str, step: float = 1.0, verdicts=None):
    out = []
    for i, token in enumerate(text.split()):
        word = {"word": token, "start": i * step, "end": i * step + 0.5}
        if verdicts:
            word["verdict"] = verdicts[i]
        out.append(word)
    return out


def write_wav(path: Path, amplitudes, seconds_each: float = 1.0) -> None:
    """One constant-level second per amplitude: the fake embedder reads the level."""
    pcm = np.concatenate([np.full(int(RATE * seconds_each), a, dtype="<i2") for a in amplitudes])
    with wave.open(str(path), "wb") as handle:
        handle.setnchannels(1)
        handle.setsampwidth(2)
        handle.setframerate(RATE)
        handle.writeframes(pcm.tobytes())


class MatchTests(unittest.TestCase):
    TAKES = [
        words_of("so we agreed on the budget for next quarter and moved on"),
        words_of("the weather today is really lovely in the park"),
    ]

    def test_case_punctuation_and_whitespace_do_not_matter(self):
        found = vf.match_selection("  Agreed, on THE budget!\n for next quarter. ", self.TAKES)
        self.assertEqual(found, (0, [2, 3, 4, 5, 6, 7, 8]))

    def test_the_take_holding_more_of_the_selection_wins(self):
        found = vf.match_selection("weather today is really lovely", self.TAKES)
        self.assertEqual(found[0], 1)

    def test_a_generator_of_takes_is_read_only_as_far_as_needed(self):
        read = []

        def takes():
            for k, words in enumerate(self.TAKES * 3):
                read.append(k)
                yield words

        self.assertEqual(vf.match_selection("the budget for next quarter", takes())[0], 0)
        self.assertEqual(read, [0])
        read.clear()
        self.assertEqual(vf.match_selection("weather today is really lovely", takes())[0], 1)
        self.assertEqual(read, [0, 1])

    def test_a_tie_goes_to_the_newer_take(self):
        twin = [self.TAKES[0], list(self.TAKES[0])]
        self.assertEqual(vf.match_selection("the budget for next quarter", twin)[0], 0)

    def test_fewer_than_three_matched_words_is_no_match(self):
        self.assertIsNone(vf.match_selection("budget quarter", self.TAKES))
        self.assertIsNotNone(vf.match_selection("on the budget", self.TAKES))

    def test_words_scattered_across_a_take_do_not_make_a_match(self):
        # "the", "on", "and" are all in take 0, but are three of ten selected words.
        self.assertIsNone(vf.match_selection("the elephant on a unicycle and other circus acts happen", self.TAKES))

    def test_a_selection_that_is_nowhere_is_no_match(self):
        self.assertIsNone(vf.match_selection("completely unrelated text about something else", self.TAKES))
        self.assertIsNone(vf.match_selection("", self.TAKES))
        self.assertIsNone(vf.match_selection("anything at all", []))

    def test_only_the_matched_words_are_named_not_the_gaps(self):
        take = [words_of("alpha beta gamma delta epsilon zeta")]
        take[0][2]["word"] = "XXXX"  # a word the selection does not have
        found = vf.match_selection("alpha beta delta epsilon", take)
        self.assertEqual(found, (0, [0, 1, 3, 4]))


class SidecarTests(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.dir = Path(self._tmp.name)

    def test_words_are_cut_down_to_what_the_sidecar_keeps(self):
        raw = [{"word": "hi", "start": 0, "end": 0.4, "confidence": 0.9, "speaker": 1}]
        self.assertEqual(vf.take_words(raw), [{"word": "hi", "start": 0.0, "end": 0.4}])
        self.assertEqual(
            vf.take_words(raw, ["owner"]),
            [{"word": "hi", "start": 0.0, "end": 0.4, "verdict": "owner"}],
        )

    def test_a_sidecar_is_named_by_the_recordings_stem_and_reads_back(self):
        words = vf.take_words(words_of("one two three"), ["owner", "other", "overlap"])
        path = vf.write_sidecar(self.dir, "20261207-101500", words)
        self.assertEqual(path.name, "20261207-101500.words.json")
        self.assertEqual(vf.read_sidecar(path), words)

    def test_a_broken_sidecar_reads_as_no_words(self):
        path = self.dir / "x.words.json"
        path.write_text("{not json", encoding="utf-8")
        self.assertEqual(vf.read_sidecar(path), [])
        self.assertEqual(vf.read_sidecar(self.dir / "absent.words.json"), [])

    def test_the_stash_hands_a_take_over_once_and_forgets_old_ones(self):
        vf.stash_take_words("a", [{"word": "x", "start": 0.0, "end": 1.0}])
        self.assertEqual(vf.pop_take_words("a")[0]["word"], "x")
        self.assertIsNone(vf.pop_take_words("a"))
        for i in range(12):
            vf.stash_take_words(f"s{i}", [{"word": "y", "start": 0.0, "end": 1.0}])
        self.assertIsNone(vf.pop_take_words("s0"))
        self.assertIsNotNone(vf.pop_take_words("s11"))
        vf.stash_take_words("", [{"word": "y", "start": 0.0, "end": 1.0}])  # no session id, no stash
        vf.stash_take_words("empty", [])
        self.assertIsNone(vf.pop_take_words("empty"))

    def test_the_newest_sidecars_come_first_and_only_up_to_the_limit(self):
        for i in range(5):
            path = vf.write_sidecar(self.dir, f"take{i}", [])
            os.utime(path, (1000 + i, 1000 + i))
        (self.dir / "take9.txt").write_text("not a sidecar", encoding="utf-8")
        newest = vf.sidecars([self.dir, self.dir / "missing"])[:3]
        self.assertEqual([p.name for p in newest], ["take4.words.json", "take3.words.json", "take2.words.json"])


def rows(*vectors) -> np.ndarray:
    return np.array(vectors, dtype=np.float32).reshape(-1, va.EMBED_DIM)


class TrainingSetTests(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.dir = Path(self._tmp.name)
        self.wav = self.dir / "take.wav"
        write_wav(self.wav, [1000, 2000])
        self.training = vf.TrainingSet(self.dir / "training")

    def add(self, text="a b c", marks=(0, 1)):
        return self.training.add(self.wav, words_of(text), marks)

    def process(self, take_id, anchors=(), negatives=(), owner_sec=1.0):
        self.training.save_cache(
            take_id, vf.Cache(rows(*anchors), rows(*negatives), vf.Learned(owner_sec, 0.5))
        )

    def test_a_take_is_a_copy_that_survives_the_original_and_a_reload(self):
        words = words_of("a b c", verdicts=["owner", "other", "owner"])
        take_id = self.training.add(self.wav, words, [1, 0, 1])
        self.wav.unlink()  # the recording is deleted, renamed or overwritten
        again = vf.TrainingSet(self.dir / "training")
        self.assertEqual(again.pending(), [take_id])
        take = again.load(take_id)
        self.assertEqual((take.marks, take.words()), ((0, 1), words))
        self.assertTrue(take.wav.is_file())

    def test_a_take_an_older_build_queued_is_a_training_take(self):
        take_id = self.add()
        path = self.dir / "training" / take_id / "item.json"
        path.write_text(json.dumps({"selection": "a b", "matched": [0, 1], "slot": 2}), encoding="utf-8")
        self.assertEqual(self.training.load(take_id).marks, (0, 1))
        self.assertEqual([t.id for t in self.training.takes()], [take_id])

    def test_the_newest_take_comes_first_and_a_half_built_one_is_not_a_take(self):
        first, second = self.add("x y z"), self.add("u v w")
        (self.dir / "training" / ".20990101T000000ffff.part").mkdir()
        self.assertEqual(self.training.ids(), [first, second])
        self.assertEqual([t.id for t in self.training.takes()], [second, first])

    def test_a_failed_copy_leaves_no_take_behind(self):
        with mock.patch("backend.storage.atomic_copy_file", side_effect=OSError("disk full")):
            with self.assertRaises(OSError):
                self.add()
        self.assertEqual([p.name for p in (self.dir / "training").iterdir()], [])

    def test_processing_keeps_the_take_and_caches_its_rows(self):
        take_id = self.add()
        self.assertEqual(self.training.status()["pending"], 1)
        self.process(take_id, anchors=[unit(1, 0)], negatives=[unit(0, 1)], owner_sec=2.5)
        self.assertEqual(self.training.pending(), [])
        self.assertEqual(
            self.training.status(),
            {"takes": 1, "takesKept": vf.TRAINING_TAKES, "pending": 0, "ownerSec": 2.5, "anchors": 1, "negatives": 1},
        )

    def test_a_cache_of_another_model_or_a_damaged_one_is_pending_again(self):
        take_id = self.add()
        self.process(take_id, anchors=[unit(1, 0)])
        cache = self.dir / "training" / take_id / vf.CACHE_NAME
        cache.write_bytes(b"not a zip")
        self.assertEqual(self.training.pending(), [take_id])
        np.savez(cache, model="other", anchors=rows(), negatives=rows(), owner_sec=0.0, other_sec=0.0)
        self.assertEqual(self.training.pending(), [take_id])

    def test_the_banks_are_newest_take_first_and_capped(self):
        old, new = self.add("x y z"), self.add("u v w")
        self.process(old, anchors=[unit(1, 0)] * 3)
        self.process(new, anchors=[unit(0, 1)])
        anchors, _ = self.training.banks()
        self.assertEqual([round(float(a @ unit(0, 1)), 1) for a in anchors], [1.0, 0.0, 0.0, 0.0])
        with mock.patch.object(vf, "ANCHOR_CAP", 2), mock.patch.object(vf, "NEGATIVE_CAP", 1):
            self.process(new, anchors=[unit(0, 1)], negatives=[unit(0, 0, 1), unit(0, 0, 0, 1)])
            anchors, negatives = self.training.banks()
        self.assertEqual(len(anchors), 2)
        self.assertEqual([round(float(n @ unit(0, 0, 1)), 1) for n in negatives], [1.0])

    def test_a_rejected_voice_that_sounds_like_any_anchor_is_not_held_against_the_owner(self):
        take_id = self.add()
        self.process(take_id, anchors=[unit(1, 0)], negatives=[unit(1, 0.1), unit(0, 1)])
        self.assertEqual(len(self.training.banks()[1]), 1)

    def test_the_oldest_take_is_evicted_past_the_count(self):
        with mock.patch.object(vf, "TRAINING_TAKES", 3):
            ids = [self.add(f"w{i} x y") for i in range(5)]
        self.assertEqual(self.training.ids(), ids[2:])

    def test_the_oldest_take_is_evicted_past_the_disk_budget(self):
        size = self.wav.stat().st_size
        with mock.patch.object(vf, "TRAINING_DISK_MB", 2.5 * size / (1024 * 1024)):
            ids = [self.add(f"w{i} x y") for i in range(4)]
        self.assertEqual(self.training.ids(), ids[2:])

    def test_the_newest_take_is_never_evicted_even_alone_over_the_budget(self):
        with mock.patch.object(vf, "TRAINING_DISK_MB", 1e-6), self.assertLogs(vf.logger, "WARNING") as logged:
            take_id = self.add()
        self.assertEqual(self.training.ids(), [take_id])
        self.assertIn("over the", logged.output[-1])

    def test_marking_a_take_again_unions_the_marks_drops_the_cache_and_makes_it_newest(self):
        first = self.add("x y z", marks=[0])
        second = self.add("u v w", marks=[0])
        self.process(first, anchors=[unit(1, 0)])
        renewed = self.training.remark(first, [2, 0])
        self.assertEqual(self.training.ids(), [second, renewed])
        take = self.training.load(renewed)
        self.assertEqual((take.marks, take.cache), ((0, 2), None))
        self.assertEqual(self.training.pending(), sorted([second, renewed]))

    def test_marking_again_counts_as_the_newest_for_eviction(self):
        with mock.patch.object(vf, "TRAINING_TAKES", 2):
            first = self.add("x y z")
            self.add("u v w")
            renewed = self.training.remark(first, [1])
            self.add("p q r")
        self.assertEqual(len(self.training.ids()), 2)
        self.assertIn(renewed, self.training.ids())

    def test_forget_clears_everything_and_reset_removes_one_take(self):
        first, second = self.add("x y z"), self.add("u v w")
        self.assertTrue(self.training.remove(first))
        self.assertFalse(self.training.remove(first))
        self.assertFalse(self.training.remove("../x"))
        self.assertEqual(self.training.ids(), [second])
        self.training.clear()
        self.assertEqual(self.training.status()["takes"], 0)

    def test_find_returns_the_take_that_holds_those_words_whatever_the_recording_is_called(self):
        take_id = self.add("x y z")
        self.assertEqual(self.training.find(words_of("x y z")).id, take_id)
        self.assertIsNone(self.training.find(words_of("x y w")))


class FindTakeTests(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.dir = Path(self._tmp.name)
        self.wav = self.dir / "take.wav"
        write_wav(self.wav, [1000])
        self.training = vf.TrainingSet(self.dir / "training")

    def sidecar(self, name, text):
        return vf.write_sidecar(self.dir, name, words_of(text))

    def test_a_take_beyond_the_twenty_newest_recordings_is_found(self):
        paths = [self.sidecar(f"r{i:02d}", f"filler{i} words here now") for i in range(30)]
        found = vf.find_take("filler29 words here now", self.training, paths)
        self.assertEqual(found.sidecar, paths[29])
        self.assertEqual(found.marks, [0, 1, 2, 3])

    def test_the_search_stops_at_the_first_take_holding_the_whole_selection(self):
        paths = [self.sidecar(f"r{i}", f"alpha beta gamma delta{i}") for i in range(4)]
        read = []
        real = vf.read_sidecar
        with mock.patch.object(vf, "read_sidecar", lambda p: (read.append(p), real(p))[1]):
            found = vf.find_take("alpha beta gamma", self.training, paths)
        self.assertEqual((found.sidecar, read), (paths[0], [paths[0]]))

    def test_a_training_take_is_matched_first_and_its_own_sidecar_is_the_same_take(self):
        paths = [self.sidecar("r0", "alpha beta gamma delta")]
        take_id = self.training.add(self.wav, words_of("alpha beta gamma delta"), [0])
        found = vf.find_take("beta gamma delta", self.training, paths)
        self.assertEqual((found.training, found.sidecar, found.marks), (take_id, None, [1, 2, 3]))

    def test_no_match_is_none(self):
        self.assertIsNone(vf.find_take("nothing like it anywhere", self.training, [self.sidecar("r", "alpha beta gamma")]))


class FeedbackCase(unittest.TestCase):
    """Amplitude is the fake voice: 1 is the owner, 2 a stranger, 3 sounds like the owner."""

    VOICES = {1: unit(1, 0), 2: unit(0, 1), 3: unit(1, 0.1), 4: unit(0, 0, 1)}

    @staticmethod
    def embed(samples):
        return FeedbackCase.VOICES[int(round(float(np.abs(samples).mean()) / 1000))]

    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.dir = Path(self._tmp.name)
        self.training = vf.TrainingSet(self.dir / "training")
        self.wav = self.dir / "take.wav"
        # Words one second apart: owner, stranger, owner-like stranger, two at once.
        write_wav(self.wav, [1000, 2000, 3000, 4000])
        self.words = words_of(
            "mine theirs lookalike together",
            verdicts=["owner", "other", "other", "overlap"],
        )

    def add(self, marks=(0,)):
        return self.training.add(self.wav, self.words, marks)


class LearnTests(FeedbackCase):
    def test_the_marked_words_become_anchors_and_the_far_rest_becomes_rejections(self):
        cache = vf.learn(self.training.load(self.add()), self.embed)
        self.assertEqual(len(cache.anchors), 1)
        self.assertEqual(len(cache.negatives), 1)  # the stranger; not the look-alike, not the overlap
        np.testing.assert_allclose(cache.negatives[0], unit(0, 1), atol=1e-6)
        self.assertAlmostEqual(cache.learned.owner_sec, 0.55, places=2)  # the take's first 0.55 s
        self.assertAlmostEqual(cache.learned.other_sec, 0.6, places=2)

    def test_overlap_words_teach_nothing_even_when_marked(self):
        cache = vf.learn(self.training.load(self.add(marks=(0, 3))), self.embed)
        self.assertEqual(len(cache.anchors), 1)

    def test_a_rest_that_sounds_like_the_marked_words_is_not_held_against_the_owner(self):
        # Marking the look-alike makes its own voice an anchor: nothing near it may be rejected.
        cache = vf.learn(self.training.load(self.add(marks=(2,))), self.embed)
        self.assertEqual(len(cache.anchors), 1)
        self.assertEqual([round(float(v @ unit(0, 1)), 3) for v in cache.negatives], [1.0])

    def test_a_press_that_yields_no_anchors_stores_no_negatives(self):
        cache = vf.learn(self.training.load(self.add(marks=(3,))), self.embed)  # only the overlapped word
        self.assertEqual((len(cache.anchors), len(cache.negatives), cache.learned), (0, 0, vf.Learned()))

    def test_a_take_that_is_not_16k_mono_is_refused(self):
        with wave.open(str(self.wav), "wb") as handle:
            handle.setnchannels(2)
            handle.setsampwidth(2)
            handle.setframerate(RATE)
            handle.writeframes(b"\x00" * 400)
        with self.assertRaises(ValueError):
            vf.learn(self.training.load(self.add()), self.embed)


class DrainTests(FeedbackCase):
    def test_a_processed_take_stays_in_the_set_with_its_embeddings(self):
        take_id = self.add()
        learned = vf.drain(self.training, self.embed)
        self.assertEqual((self.training.ids(), self.training.pending()), ([take_id], []))
        self.assertAlmostEqual(learned.owner_sec, 0.55, places=2)
        self.assertEqual(self.training.status()["anchors"], 1)
        self.assertIsNone(vf.drain(self.training, self.embed))  # nothing pending: nothing to report

    def test_a_take_stays_pending_when_its_embeddings_could_not_be_saved(self):
        take_id = self.add()
        with mock.patch.object(self.training, "save_cache", side_effect=OSError("disk full")):
            self.assertIsNone(vf.drain(self.training, self.embed))
        self.assertEqual(self.training.pending(), [take_id])
        learned = vf.drain(self.training, self.embed)  # the next drain finishes the job
        self.assertEqual(self.training.pending(), [])
        self.assertGreater(learned.owner_sec, 0.0)

    def test_the_pending_takes_are_worked_off_oldest_first_after_a_restart(self):
        first, second = self.add((0,)), self.add((2,))
        restarted = vf.TrainingSet(self.dir / "training")
        seen = []
        real = vf.learn
        with mock.patch.object(vf, "learn", lambda take, *a: (seen.append(take.id), real(take, *a))[1]):
            vf.drain(restarted, self.embed)
        self.assertEqual(seen, [first, second])
        self.assertEqual(restarted.pending(), [])
        self.assertEqual(len(restarted.banks()[0]), 2)

    def test_an_embedder_that_cannot_load_keeps_the_take_for_later(self):
        take_id = self.add()
        with mock.patch.object(vf, "learn", side_effect=va.AttributionError("offline")):
            self.assertIsNone(vf.drain(self.training, self.embed))
        self.assertEqual(self.training.pending(), [take_id])

    def test_an_unreadable_take_is_dropped_and_the_next_one_still_runs(self):
        bad = self.add()
        (self.training.root / bad / "take.wav").write_bytes(b"not a wav")
        good = self.add()
        learned = vf.drain(self.training, self.embed)
        self.assertEqual(self.training.ids(), [good])
        self.assertAlmostEqual(learned.owner_sec, 0.55, places=2)

    def test_a_take_marked_again_during_the_drain_is_processed_under_its_new_id(self):
        take_id = self.add()
        real = vf.learn
        moved = []

        def learn_then_remark(take, *a):
            cache = real(take, *a)
            if not moved:
                moved.append(self.training.remark(take.id, [2]))
            return cache

        with mock.patch.object(vf, "learn", learn_then_remark):
            vf.drain(self.training, self.embed)
        self.assertEqual(self.training.ids(), moved)
        self.assertEqual(self.training.pending(), [])
        self.assertEqual(self.training.load(moved[0]).marks, (0, 2))
        self.assertNotEqual(take_id, moved[0])


def _fresh_main_module(data_dir: str):
    os.environ["TRANSCRIPTOR_DISABLE_PARENT_WATCHDOG"] = "1"
    os.environ["TRANSCRIPTOR_DATA_DIR"] = data_dir
    for name in ("backend.main", "backend.config"):
        sys.modules.pop(name, None)
    return importlib.import_module("backend.main")


class RecordingIntegrationTests(unittest.TestCase):
    """The sidecar rides with the recording; the hotkey's request finds the take."""

    def setUp(self) -> None:
        self._old = {k: os.environ.get(k) for k in ("HOME", "USERPROFILE", "TRANSCRIPTOR_DATA_DIR")}
        self._home = tempfile.TemporaryDirectory()
        os.environ["HOME"] = os.environ["USERPROFILE"] = self._home.name  # Path.home() on Windows
        self._tmp = tempfile.TemporaryDirectory(dir=self._home.name)
        self.main = _fresh_main_module(self._tmp.name)
        self.store = VoiceProfileStore(Path(self._tmp.name) / "voice_profiles.json")
        self.addCleanup(self._cleanup)

    def _cleanup(self) -> None:
        try:
            self.main.jobs.shutdown(timeout=0.1)
        except Exception:
            pass
        for name in ("backend.main", "backend.config"):
            sys.modules.pop(name, None)
        for key, old in self._old.items():
            if old is None:
                os.environ.pop(key, None)
            else:
                os.environ[key] = old
        os.environ.pop("TRANSCRIPTOR_DISABLE_PARENT_WATCHDOG", None)
        self._tmp.cleanup()
        self._home.cleanup()

    def save(self, session_id: str, recorded_at_ms: int = 1_795_200_000_000, **extra) -> dict:
        async def write_tmp(tmp: Path) -> None:
            write_wav(tmp, [1000, 2000])

        return asyncio.run(self.main._save_recording_audio_source(
            orig_name="take.wav", write_tmp_audio=write_tmp, title="take",
            recorded_at_ms=recorded_at_ms, live_session_id=session_id,
            recording_collection=self.main.RECORDING_COLLECTION_LIVE, **extra,
        ))

    def root(self) -> Path:
        return Path(self.main._resolve_recordings_dir())

    def folder_of(self, saved: dict) -> Path:
        return Path(saved["archive_dir"])

    def test_a_live_take_is_saved_with_its_words_under_the_recordings_own_stem(self):
        vf.stash_take_words("sess-1", vf.take_words(words_of("alpha beta gamma"), ["owner", "other", "owner"]))
        saved = self.save("sess-1")
        stem = Path(saved["name"]).stem
        sidecar = self.folder_of(saved) / f"{stem}.words.json"
        self.assertEqual([w["verdict"] for w in vf.read_sidecar(sidecar)], ["owner", "other", "owner"])
        self.assertEqual(sorted(p.suffix for p in self.folder_of(saved).glob(f"{stem}.*")), [".json", ".txt", ".wav"])

    def test_a_save_without_words_writes_no_sidecar(self):
        saved = self.save("no-words")
        self.assertEqual(list(self.folder_of(saved).glob("*.words.json")), [])

    def test_delete_all_takes_the_sidecar_along(self):
        vf.stash_take_words("sess-2", vf.take_words(words_of("alpha beta gamma")))
        saved = self.save("sess-2")
        folder = self.folder_of(saved)
        self.main._register_archive_dir(folder)
        self.assertEqual(len(list(folder.glob("*.words.json"))), 1)
        self.main._delete_all_recordings_sync()
        self.assertEqual([p.name for p in folder.iterdir() if p.is_file()], [])

    def test_delete_all_puts_the_sidecar_back_when_the_recording_cannot_go(self):
        vf.stash_take_words("sess-3", vf.take_words(words_of("alpha beta gamma")))
        saved = self.save("sess-3")
        folder = self.folder_of(saved)
        self.main._register_archive_dir(folder)
        sidecar = next(folder.glob("*.words.json"))
        real_replace = os.replace

        def locked(src, dst, *a, **kw):
            if Path(src).name.endswith(".words.json"):
                raise PermissionError("locked")
            return real_replace(src, dst, *a, **kw)

        with mock.patch.object(self.main.os, "replace", locked):
            result = self.main._delete_all_recordings_sync()
        self.assertEqual(result, {"deleted": 0, "failed": 1})
        stem = sidecar.name[: -len(".words.json")]
        self.assertEqual(sorted(p.name for p in folder.iterdir() if p.is_file() and ".tmp-" not in p.name)[:3],
                         sorted([f"{stem}.txt", f"{stem}.wav", sidecar.name]))

    def test_a_sidecar_renamed_with_its_recording_is_still_found(self):
        # What follows the recording is its stem: a rename that keeps the stem pattern
        # moves the sidecar with it, and the matcher reads whichever sidecars exist.
        vf.stash_take_words("sess-4", vf.take_words(words_of("alpha beta gamma delta")))
        saved = self.save("sess-4")
        folder = self.folder_of(saved)
        stem = Path(saved["name"]).stem
        for suffix in (".txt", ".wav", ".words.json"):
            (folder / f"{stem}{suffix}").rename(folder / f"20300101-000000{suffix}")
        self.assertEqual(
            [p.name for p in vf.sidecars([folder])], ["20300101-000000.words.json"]
        )

    def press(self, selection: str) -> dict:
        return asyncio.run(self.main.mark_selection_as_mine({"selection": selection}))

    def solo_on(self):
        self.store.set_solo(True)

    def test_a_press_with_solo_off_still_teaches_so_a_take_can_be_fixed(self):
        vf.stash_take_words("sess-4", vf.take_words(words_of("alpha beta gamma delta")))
        self.save("sess-4")
        with mock.patch.object(self.main, "VOICE_PROFILES", self.store),                 mock.patch.object(self.main, "_kick_voice_feedback_drain", lambda: None):
            result = self.press("alpha beta gamma")
        self.assertFalse(self.store.voice().solo)
        self.assertEqual(result, {"queued": True, "words": 3})
        self.assertEqual(len(self.main.TRAINING_SET.ids()), 1)

    def test_a_press_makes_the_matched_take_a_training_take_and_a_miss_says_so(self):
        self.solo_on()
        vf.stash_take_words("sess-5", vf.take_words(words_of("alpha beta gamma delta epsilon")))
        self.save("sess-5")
        kicked = []
        with mock.patch.object(self.main, "VOICE_PROFILES", self.store), \
                mock.patch.object(self.main, "_kick_voice_feedback_drain", lambda: kicked.append(1)):
            miss = self.press("nothing like it in any take")
            hit = self.press("Beta, gamma; DELTA")
        self.assertEqual(miss["queued"], False)
        self.assertEqual(hit, {"queued": True, "words": 3})
        (take,) = self.main.TRAINING_SET.takes()
        self.assertEqual(take.marks, (1, 2, 3))
        self.assertTrue(take.wav.is_file())
        self.assertEqual(kicked, [1])

    def test_a_second_press_on_the_same_take_adds_to_its_marks_and_keeps_one_take(self):
        self.solo_on()
        vf.stash_take_words("sess-7", vf.take_words(words_of("alpha beta gamma delta epsilon zeta")))
        saved = self.save("sess-7")
        with mock.patch.object(self.main, "VOICE_PROFILES", self.store), \
                mock.patch.object(self.main, "_kick_voice_feedback_drain", lambda: None):
            self.press("alpha beta gamma")
            for audio in self.folder_of(saved).glob("*.wav"):
                audio.unlink()  # the take's own copy is what is marked now
            second = self.press("delta epsilon zeta")
        self.assertTrue(second["queued"])
        (take,) = self.main.TRAINING_SET.takes()
        self.assertEqual(take.marks, (0, 1, 2, 3, 4, 5))

    def test_a_take_whose_audio_is_gone_is_said_so(self):
        self.solo_on()
        vf.stash_take_words("sess-6", vf.take_words(words_of("alpha beta gamma delta")))
        saved = self.save("sess-6")
        for audio in self.folder_of(saved).glob("*.wav"):
            audio.unlink()
        with mock.patch.object(self.main, "VOICE_PROFILES", self.store):
            result = self.press("alpha beta gamma")
        self.assertFalse(result["queued"])
        self.assertEqual(self.main.TRAINING_SET.ids(), [])

    def words_of_recording(self, saved: dict):
        return self.main.get_recording_words(saved["name"], archive_dir=saved["archive_dir"])

    def test_the_words_route_gives_every_word_with_its_verdict_and_the_marks(self):
        self.solo_on()
        verdicts = ["owner", "other", "overlap", "owner", "owner"]
        vf.stash_take_words("sess-8", vf.take_words(words_of("alpha beta gamma delta epsilon"), verdicts))
        saved = self.save("sess-8")
        plain = self.words_of_recording(saved)
        self.assertEqual([w["verdict"] for w in plain["words"]], verdicts)
        self.assertEqual((plain["marked"], plain["trainingId"]), ([], None))
        with mock.patch.object(self.main, "VOICE_PROFILES", self.store), \
                mock.patch.object(self.main, "_kick_voice_feedback_drain", lambda: None):
            self.press("alpha delta epsilon")
        marked = self.words_of_recording(saved)
        self.assertEqual(marked["marked"], [0, 3, 4])
        self.assertEqual(marked["trainingId"], self.main.TRAINING_SET.ids()[0])

    def test_the_words_route_refuses_what_it_does_not_hold(self):
        from fastapi import HTTPException

        saved = self.save("sess-9")  # no words stashed: no sidecar
        for call in (
            lambda: self.main.get_recording_words(saved["name"], archive_dir=saved["archive_dir"]),
            lambda: self.main.get_recording_words("../../etc/passwd.txt", archive_dir=saved["archive_dir"]),
            lambda: self.main.get_recording_words(saved["name"], archive_dir="relative/dir"),
            lambda: self.main.get_recording_words(saved["name"], archive_dir="/definitely/outside/home"),
        ):
            with self.assertRaises(HTTPException) as caught:
                call()
            self.assertIn(caught.exception.status_code, (400, 403, 404))

    def test_the_words_route_and_the_reset_route_need_the_api_token(self):
        from fastapi.testclient import TestClient

        client = TestClient(self.main.app, base_url="http://127.0.0.1:8321")
        token = {"x-api-token": self.main.API_TOKEN}
        for method, url in (("get", "/api/recordings/x.txt/words"), ("delete", "/api/voice/training/20261207T101500ab12")):
            self.assertEqual(getattr(client, method)(url).status_code, 401)
            self.assertEqual(getattr(client, method)(url, headers=token).status_code, 404)

    def test_the_recording_says_it_has_words_for_the_original_view(self):
        vf.stash_take_words("sess-10", vf.take_words(words_of("alpha beta gamma")))
        with_words = self.save("sess-10")
        without = self.save("sess-11", recorded_at_ms=1_795_200_100_000)
        self.assertEqual(
            [self.main._read_recording_payload(Path(s["archive_dir"]) / s["name"])["has_words"] for s in (with_words, without)],
            [True, False],
        )

    def test_reset_removes_the_training_take_and_forget_removes_all(self):
        from fastapi import HTTPException

        main = self.main
        first = main.TRAINING_SET.add(self.wav_file(), words_of("x y z"), [0])
        second = main.TRAINING_SET.add(self.wav_file(), words_of("u v w"), [0])
        self.assertEqual(main.reset_training_marks(first)["takes"], 1)
        with self.assertRaises(HTTPException) as caught:
            main.reset_training_marks(first)
        self.assertEqual(caught.exception.status_code, 404)
        with self.assertRaises(HTTPException):
            main.reset_training_marks("..")
        self.assertEqual(main.TRAINING_SET.ids(), [second])
        self.assertEqual(main.forget_voice()["takes"], 0)
        self.assertEqual(main.TRAINING_SET.ids(), [])

    def wav_file(self) -> Path:
        path = Path(self._tmp.name) / "scratch.wav"
        write_wav(path, [1000])
        return path

    def test_the_voice_status_has_the_training_counts(self):
        take_id = self.main.TRAINING_SET.add(self.wav_file(), words_of("x y z"), [0])
        self.assertEqual(
            self.main.get_voice(),
            {"solo": False, "takes": 1, "takesKept": vf.TRAINING_TAKES, "pending": 1, "ownerSec": 0.0, "anchors": 0, "negatives": 0},
        )
        self.assertTrue(take_id)


if __name__ == "__main__":  # pragma: no cover
    unittest.main()
