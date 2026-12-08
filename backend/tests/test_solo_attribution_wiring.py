"""Solo at the end of a take: other voices leave the envelope, the owner's never do."""

import asyncio
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import mock

import numpy as np

import wave

from backend import main, voice_attribution, voice_feedback
from backend.voice_attribution import EMBED_DIM, Attribution
from backend.voice_profiles import VoiceProfileStore


def unit(seed: int) -> np.ndarray:
    raw = np.random.default_rng(seed).normal(size=EMBED_DIM)
    return (raw / np.linalg.norm(raw)).astype(np.float32)


def word(text, start):
    return {"word": text, "start": start, "end": start + 0.3}


def envelope(*segments):
    return {"type": "final", "text": "x", "segments": list(segments), "durationSec": 9.0, "stats": {"a": 1}}


SEGMENTS = (
    {"start": 0.0, "end": 1.0, "text": "good morning", "words": [word("good", 0.0), word("morning", 0.5)]},
    {"start": 2.0, "end": 3.0, "text": "stranger talks", "words": [word("stranger", 2.0), word("talks", 2.5)]},
    {"start": 4.0, "end": 5.0, "text": "me again", "words": [word("me", 4.0), word("again", 4.5)]},
)


class SoloAttributionTests(unittest.TestCase):
    def setUp(self):
        self._tmp = TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.store = VoiceProfileStore(Path(self._tmp.name) / "voice_profiles.json")
        self.training = voice_feedback.TrainingSet(Path(self._tmp.name) / "training")
        self.pcm = b"\x01\x00" * 32000
        patches = [
            mock.patch.object(main, "VOICE_PROFILES", self.store),
            mock.patch.object(main, "TRAINING_SET", self.training),
            mock.patch.object(main, "_recovery_spool_bytes", lambda recovery: self.pcm),
            mock.patch.object(voice_attribution, "overlap_regions", lambda pcm: []),
        ]
        for patch in patches:
            patch.start()
            self.addCleanup(patch.stop)

    def teach(self, anchors=(), negatives=()):
        """One processed training take holding these rows."""
        wav = Path(self._tmp.name) / "take.wav"
        with wave.open(str(wav), "wb") as handle:
            handle.setnchannels(1)
            handle.setsampwidth(2)
            handle.setframerate(16000)
            handle.writeframes(b"\x00\x00" * 160)
        take_id = self.training.add(wav, [], [])
        rows = lambda vectors: np.array(vectors, dtype=np.float32).reshape(-1, EMBED_DIM)
        self.training.save_cache(
            take_id, voice_feedback.Cache(rows(anchors), rows(negatives), voice_feedback.Learned(1.0, 1.0))
        )

    def learn_voice(self):
        self.teach(anchors=[unit(1)])
        self.store.set_solo(True)

    def run_it(self, payload):
        return asyncio.run(main._apply_solo_attribution(payload, {"session_id": "take-1"}))

    def attribute_with(self, keep):
        return mock.patch.object(
            voice_attribution, "attribute", lambda *a, **k: Attribution(list(keep))
        )

    def test_with_solo_off_the_envelope_is_untouched(self):
        payload = envelope(*SEGMENTS)
        self.assertIs(self.run_it(payload), payload)

    def test_other_voices_leave_and_the_text_is_rebuilt(self):
        self.learn_voice()
        with self.attribute_with([True, True, False, False, True, True]):
            out = self.run_it(envelope(*SEGMENTS))
        self.assertEqual(out["text"], "good morning me again")
        self.assertEqual([s["text"] for s in out["segments"]], ["good morning", "me again"])
        self.assertEqual(out["stats"], {"a": 1, "solo": {"removedWords": 2, "overlapWords": 0, "failed": False}})
        self.assertEqual(out["durationSec"], 5.0)

    def test_a_segment_losing_one_word_keeps_the_rest(self):
        self.learn_voice()
        with self.attribute_with([True, False, True, True, True, True]):
            out = self.run_it(envelope(*SEGMENTS))
        self.assertEqual(out["segments"][0]["text"], "good")
        self.assertEqual(out["segments"][0]["words"], [word("good", 0.0)])
        self.assertEqual(out["stats"]["solo"]["removedWords"], 1)

    def test_a_failure_keeps_the_whole_transcript_and_says_so(self):
        self.learn_voice()
        payload = envelope(*SEGMENTS)
        with mock.patch.object(voice_attribution, "attribute", side_effect=RuntimeError("no model")):
            out = self.run_it(payload)
        self.assertEqual(out["segments"], payload["segments"])
        self.assertEqual(out["text"], "x")
        self.assertEqual(out["stats"]["solo"], {"removedWords": 0, "overlapWords": 0, "failed": True})

    def test_segments_without_word_times_cannot_be_told_apart(self):
        self.learn_voice()
        out = self.run_it(envelope({"start": 0.0, "end": 1.0, "text": "no words"}))
        self.assertTrue(out["stats"]["solo"]["failed"])
        self.assertEqual(out["segments"][0]["text"], "no words")

    def test_an_unreadable_spool_is_a_failure_not_a_pass(self):
        self.learn_voice()
        self.pcm = b""
        out = self.run_it(envelope(*SEGMENTS))
        self.assertTrue(out["stats"]["solo"]["failed"])

    def test_the_stop_is_told_how_long_the_pass_may_take_before_it_runs(self):
        self.learn_voice()
        told = []
        with self.attribute_with([True] * 6):
            asyncio.run(main._apply_solo_attribution(envelope(*SEGMENTS), {}, told.append))
        seconds = len(self.pcm) / main.LIVE_PCM_BYTES_PER_SEC
        self.assertEqual(
            told,
            [voice_attribution.BUDGET_FIXED_SEC + voice_attribution.BUDGET_SEC_PER_AUDIO_SEC * seconds],
        )

    def test_overlap_words_leave_and_are_counted_apart_from_other_voices(self):
        self.learn_voice()
        verdict = Attribution(
            [True, False, False, False, True, True],
            overlap=[False, False, False, True, False, False],
        )
        with mock.patch.object(voice_attribution, "attribute", lambda *a, **k: verdict):
            out = self.run_it(envelope(*SEGMENTS))
        self.assertEqual(out["text"], "good me again")
        self.assertEqual(out["stats"]["solo"], {"removedWords": 2, "overlapWords": 1, "failed": False})

    def test_a_detector_that_could_not_run_is_said_not_hidden(self):
        self.learn_voice()
        with mock.patch.object(voice_attribution, "overlap_regions", side_effect=RuntimeError("no model")),                 self.attribute_with([True] * 6):
            out = self.run_it(envelope(*SEGMENTS))
        self.assertEqual(out["text"], "good morning stranger talks me again")
        self.assertEqual(
            out["stats"]["solo"],
            {"removedWords": 0, "overlapWords": 0, "failed": False, "overlapFailed": True},
        )

    def test_the_rejected_voices_reach_the_judge(self):
        self.learn_voice()
        self.teach(negatives=[unit(9)])
        seen = {}

        def judge(words, pcm, anchors, negatives=()):
            seen["negatives"] = len(negatives)
            return Attribution([True] * len(words))

        with mock.patch.object(voice_attribution, "judge", judge):
            self.run_it(envelope(*SEGMENTS))
        self.assertEqual(seen, {"negatives": 1})

    def tearDown(self):
        voice_feedback.pop_take_words("take-1")

    def test_every_take_keeps_its_words_with_the_verdict_when_solo_ran(self):
        self.run_it(envelope(*SEGMENTS))  # Solo off: words, no verdict
        plain = voice_feedback.pop_take_words("take-1")
        self.assertEqual([w["word"] for w in plain], ["good", "morning", "stranger", "talks", "me", "again"])
        self.assertTrue(all("verdict" not in w for w in plain))
        self.learn_voice()
        verdict = Attribution([True, True, False, False, True, False], overlap=[False, False, False, False, False, True])
        with mock.patch.object(voice_attribution, "attribute", lambda *a, **k: verdict):
            self.run_it(envelope(*SEGMENTS))
        judged = voice_feedback.pop_take_words("take-1")
        self.assertEqual(
            [w["verdict"] for w in judged], ["owner", "owner", "other", "other", "owner", "overlap"]
        )
        self.assertEqual(set(judged[0]), {"word", "start", "end", "verdict"})

    def test_a_take_without_word_times_leaves_no_sidecar(self):
        self.run_it(envelope({"start": 0.0, "end": 1.0, "text": "no words"}))
        self.assertIsNone(voice_feedback.pop_take_words("take-1"))

    def test_solo_on_with_nothing_learned_keeps_every_word_but_the_overlapped_and_says_so(self):
        self.store.set_solo(True)
        with mock.patch.object(voice_attribution, "overlap_regions", lambda pcm: [(2.0, 2.2)]), \
                mock.patch.object(voice_attribution, "shared_embedder", side_effect=AssertionError("no voice, no embedding")):
            out = self.run_it(envelope(*SEGMENTS))
        self.assertEqual(out["text"], "good morning talks me again")
        self.assertEqual(
            out["stats"]["solo"],
            {"removedWords": 0, "overlapWords": 1, "failed": False, "unlearned": True},
        )

    def test_a_take_never_teaches_the_voice(self):
        self.learn_voice()
        self.pcm = b"\x01\x00" * (200 * 16000)
        with self.attribute_with([True] * 6):
            self.run_it(envelope(*SEGMENTS))
        self.assertEqual(self.training.status()["takes"], 1)
        self.assertEqual(len(self.training.banks()[0]), 1)


if __name__ == "__main__":  # pragma: no cover
    unittest.main()
