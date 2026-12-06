"""The room decides the scale: who is speaking, judged against the other voices.

The numbers these tests pin are the ones measured on the desk on 2026-11-24,
because they are the whole reason this module exists: an absolute cosine to an
enrolled profile left a 0.018 gap between the owner and a stranger across
sessions, while the same audio clustered inside one recording separated them
completely.
"""

import unittest
from unittest import mock

import numpy as np

import backend.voice_cohort as voice_cohort

from backend.voice_diarize import (
    BOOTSTRAP_WINDOWS,
    DEFAULT_CLOSE_MARGIN,
    DEFAULT_OPEN_MARGIN,
    MIN_WINDOWS,
    SAME_VOICE_COSINE,
    DiarizedScorer,
    SessionDiarizer,
    TrackScorer,
)


def unit(seed: int) -> np.ndarray:
    rng = np.random.default_rng(seed)
    vector = rng.normal(size=32)
    return vector / np.linalg.norm(vector)


def two_voices(seed_a: int = 1, seed_b: int = 2, jitter: float = 0.12):
    """Two well-separated voices, each with its own spread of windows."""
    a, b = unit(seed_a), unit(seed_b)
    rng = np.random.default_rng(7)
    voice_a = np.stack([v / np.linalg.norm(v) for v in a + rng.normal(scale=jitter, size=(12, 32))])
    voice_b = np.stack([v / np.linalg.norm(v) for v in b + rng.normal(scale=jitter, size=(12, 32))])
    return voice_a, voice_b


def interleaved(a, b):
    """Both voices, alternating, so the rolling buffer holds both."""
    out = []
    for index in range(max(len(a), len(b))):
        if index < len(a):
            out.append(a[index])
        if index < len(b):
            out.append(b[index])
    return out


class FakeEmbedder:
    """An embedder whose windows are pre-answered, for the scorer's tests."""

    def __init__(self, vectors, window_bytes: int = 4) -> None:
        self._vectors = list(vectors)
        self._window_bytes = window_bytes
        self.index = 0

    def embed(self, window: bytes):
        if self.index >= len(self._vectors):
            return None
        vector = self._vectors[self.index]
        self.index += 1
        return vector

    def close(self) -> None:
        pass


class TheSplitTests(unittest.TestCase):
    def test_a_recording_with_one_voice_is_not_split_in_two(self):
        # Two halves of one voice clustered apart must not become "owner" and
        # "stranger": that would withhold half of a room where nobody else is.
        voice, _ = two_voices()
        diarizer = SessionDiarizer(voice[0])
        for vector in voice:
            diarizer.observe(vector)
        self.assertTrue(diarizer.ready)
        self.assertTrue(diarizer.one_voice)

    def test_two_voices_are_seen_as_two(self):
        voice_a, voice_b = two_voices()
        diarizer = SessionDiarizer(voice_a[0])
        # The take opens with the owner; the buffer then holds both.
        for vector in list(voice_a[:3]) + interleaved(voice_a[3:], voice_b):
            diarizer.observe(vector)
        self.assertTrue(diarizer.ready)
        self.assertFalse(diarizer.one_voice)

    def test_the_owner_cluster_is_the_one_nearest_the_opening_voice(self):
        # The split is anchored to the voice that opened the take, not to a
        # profile learned in another session: on this desk that profile
        # scored its own owner at 0.20-0.22 and a stranger at 0.12-0.16.
        voice_a, voice_b = two_voices()
        diarizer = SessionDiarizer(voice_a[0])
        for vector in list(voice_a[:3]) + interleaved(voice_a[3:], voice_b):
            diarizer.observe(vector)
        own = [diarizer.owner_similarity(v) for v in voice_a[3:]]
        other = [diarizer.owner_similarity(v) for v in voice_b]
        self.assertGreater(float(np.median(own)), float(np.median(other)) + 0.3)

    def test_nothing_is_answered_before_there_are_windows_to_split(self):
        diarizer = SessionDiarizer(unit(1))
        diarizer.observe(unit(1))
        self.assertFalse(diarizer.ready)
        self.assertIsNone(diarizer.margin(unit(1)))
        self.assertEqual(MIN_WINDOWS, 6)


class TheScorerTests(unittest.TestCase):
    def test_the_score_is_closeness_to_the_room_s_owner_voice(self):
        voice_a, voice_b = two_voices()
        embedder = FakeEmbedder(np.vstack([voice_a, voice_b]))
        scorer = DiarizedScorer(embedder, voice_a.mean(axis=0))
        scores = [scorer(None) for _ in range(24)]
        # The first three windows are the opening reference itself: no
        # verdict exists until they have been heard.
        own = [value for value in scores[:12] if value is not None]
        other = [value for value in scores[12:] if value is not None]
        self.assertTrue(own and other)
        self.assertGreater(float(np.median(own)), float(np.median(other)) + 0.3)

    def test_the_gate_opens_where_the_measurement_says(self):
        # The pair is the diarizer's own scale, not the enrolled voice's floor:
        # 0.5 means "as close to this room's owner as to the other voice".
        self.assertEqual(DEFAULT_OPEN_MARGIN, 0.50)
        self.assertEqual(DEFAULT_CLOSE_MARGIN, 0.42)

    def test_before_the_opening_three_windows_there_is_no_verdict(self):
        enrolled = unit(3)
        embedder = FakeEmbedder([enrolled] * 3)
        scorer = DiarizedScorer(embedder, enrolled)
        self.assertIsNone(scorer(None))
        self.assertIsNone(scorer(None))
        self.assertAlmostEqual(float(scorer(None)), 1.0, places=5)

    def test_an_unknown_window_is_not_a_verdict(self):
        scorer = DiarizedScorer(FakeEmbedder([]), unit(1))
        self.assertIsNone(scorer(None))

    def test_the_same_voice_pin_is_where_the_theme_says(self):
        self.assertEqual(SAME_VOICE_COSINE, 0.75)

    def test_an_opening_that_is_a_stranger_never_opens(self):
        """The first voice is followed only once the cohort says it is his.

        Measured 2026-12-03 on the labelled refs: the owner's opening sat
        at z 0.65-1.37 against the track and every other voice at -0.11 to
        -0.70. An opening that sits with the average stranger is refused
        for the whole take; one press of "That is me" overrides it.
        """
        owner = unit(1)
        stranger = unit(2)
        rng = np.random.default_rng(11)
        near_stranger = stranger + rng.normal(scale=0.02, size=(40, 32))
        cohort = np.stack([v / np.linalg.norm(v) for v in near_stranger])
        embedder = FakeEmbedder([stranger for _ in range(24)])
        scorer = DiarizedScorer(embedder, owner, cohort=cohort)
        values = [scorer(None) for _ in range(24)]
        scores = [float(value) for value in values if value is not None]
        self.assertTrue(scores)
        self.assertLess(max(scores), DEFAULT_CLOSE_MARGIN)

    def test_the_owner_still_opens_the_gate(self):
        owner = unit(5)
        embedder = FakeEmbedder([owner for _ in range(12)])
        scorer = DiarizedScorer(embedder, owner)
        values = [scorer(None) for _ in range(12)]
        scores = [float(value) for value in values if value is not None]
        self.assertTrue(scores)
        self.assertGreater(float(np.median(scores)), DEFAULT_OPEN_MARGIN)


if __name__ == "__main__":
    unittest.main()
class TheOpeningSecondsTests(unittest.TestCase):
    """A stranger must be judged when he speaks, not twenty seconds later."""

    def test_the_first_windows_alone_make_a_model_to_judge_against(self):
        voice_a, voice_b = two_voices()
        diarizer = SessionDiarizer(voice_a[0])
        for vector in voice_a[:3]:
            diarizer.observe(vector)
        # The split is not ready — two voices have not been heard — and the
        # answer is still usable, because it is the owner's own opening.
        self.assertFalse(diarizer.ready)
        own = diarizer.owner_similarity(voice_a[3])
        other = diarizer.owner_similarity(voice_b[0])
        self.assertIsNotNone(own)
        self.assertIsNotNone(other)
        self.assertGreater(float(own), float(other) + 0.3)

    def test_a_stranger_at_the_fifth_window_is_judged_at_the_fifth_window(self):
        voice_a, voice_b = two_voices()
        embedder = FakeEmbedder(list(voice_a[:5]) + list(voice_b) + list(voice_a[5:]))
        scorer = DiarizedScorer(embedder, np.mean(voice_a[:5], axis=0))
        scores = [scorer(None) for _ in range(5 + len(voice_b) + 10)]
        owner = scores[:5] + scores[5 + len(voice_b):]
        stranger = scores[5:5 + len(voice_b)]
        owner = [score for score in owner if score is not None]
        stranger = [score for score in stranger if score is not None]
        kept_owner = sum(1 for s in owner if s >= 0.5) / len(owner)
        kept_stranger = sum(1 for s in stranger if s >= 0.5) / len(stranger)
        # Measured on the desk: the owner kept 100% of his windows and the
        # stranger none. On synthetic voices the split re-forms around the
        # interruption, so the bar here is the guarantee that matters — the
        # stranger is withheld, and the owner is not cut in half.
        self.assertGreater(kept_owner, 0.75)
        self.assertLess(kept_stranger, 0.1)

    def test_three_windows_is_the_measured_floor(self):
        self.assertEqual(BOOTSTRAP_WINDOWS, 3)
class TheClaimTests(unittest.TestCase):
    """A claimed voice is the one fact no inference on this desk supplies."""

    def test_a_claimed_voice_outranks_the_inferred_one(self):
        voice_a, voice_b = two_voices()
        diarizer = SessionDiarizer(voice_b[0])
        for vector in voice_b:
            diarizer.observe(vector)
        inferred = diarizer.owner_similarity(voice_a[0])
        diarizer.set_owner(voice_a[0])
        claimed = diarizer.owner_similarity(voice_a[0])
        self.assertTrue(diarizer.claimed)
        self.assertGreater(float(claimed), float(inferred))

    def test_the_scorer_passes_the_claim_through(self):
        # The defect: ``set_owner`` wrote the claim and ``__call__`` never read
        # it, so the button did nothing at all.
        voice_a, voice_b = two_voices()
        scorer = DiarizedScorer(FakeEmbedder(list(voice_b) * 2), voice_b[0])
        before = [scorer(None) for _ in range(len(voice_b))]
        before = [value for value in before if value is not None]
        self.assertFalse(scorer.claimed)
        scorer.set_owner(voice_a[0])
        self.assertTrue(scorer.claimed)
        after = scorer.diarizer.owner_similarity(voice_a[0])
        self.assertGreater(float(after), float(np.median(before)))


class TheCohortTests(unittest.TestCase):
    """The ruler and the track can disagree; the claim outranks both."""

    def test_a_claim_outranks_the_cohort(self):
        owner, other = unit(1), unit(2)
        cohort = np.stack([unit(1000 + index) for index in range(40)])
        scorer = DiarizedScorer(FakeEmbedder([owner]), owner, cohort=cohort)
        scorer.set_owner(owner)
        self.assertGreater(scorer(b"x"), 0.9)
        stranger_scorer = DiarizedScorer(FakeEmbedder([other]), owner, cohort=cohort)
        stranger_scorer.set_owner(owner)
        self.assertLess(stranger_scorer(b"x"), 0.769)

    def test_the_opening_uses_the_track_it_matches(self):
        first, second = unit(1), unit(2)
        rng = np.random.default_rng(21)
        near_second = second + rng.normal(scale=0.02, size=(40, 32))
        cohort = np.stack([v / np.linalg.norm(v) for v in near_second])
        # An opening that is the owner's first track passes; the same
        # cohort read against the second track also judges correctly, so
        # the best-matching track is the one the ruler is read against.
        owner_scorer = DiarizedScorer(FakeEmbedder([first] * 4), first, cohort=cohort)
        for _ in range(3):
            owner_scorer(None)
        self.assertTrue(owner_scorer._boot_is_owner())

    def test_a_cohort_that_disagrees_with_the_track_does_not_open(self):
        owner, other = unit(1), unit(2)
        rng = np.random.default_rng(22)
        near_other = other + rng.normal(scale=0.02, size=(40, 32))
        cohort = np.stack([v / np.linalg.norm(v) for v in near_other])
        # A later window that the raw track likes cannot reopen a take
        # whose opening was refused: measured on a real 309 s take, seven
        # such windows at 0.52 let the room through.
        windows = [other, other, other, other * 0.0 + owner, owner, owner]
        scorer = DiarizedScorer(FakeEmbedder(windows), owner, cohort=cohort, closes={1: 0.5})
        for _ in range(3):
            scorer(None)
        self.assertFalse(scorer._boot_is_owner())
        self.assertLess(float(scorer(None)), DEFAULT_CLOSE_MARGIN)
        self.assertEqual(float(scorer(None)), 0.0)


    def test_the_cohort_is_cleaned_of_the_owner(self):
        owner, other = unit(1), unit(2)
        cohort = np.stack([owner] * 5 + [other] * 20)
        scorer = DiarizedScorer(FakeEmbedder([]), owner, cohort=cohort)
        self.assertEqual(scorer._cohort.shape[0], 20)


class TrackScorerTests(unittest.TestCase):
    """The enrolled voice is the reference; the cohort is only the ruler."""

    @staticmethod
    def cohort_against(owner, mean_cos: float = 0.25, spread: float = 0.08, count: int = 200):
        """Strangers at a realistic distance from the owner, not orthogonal."""
        rng = np.random.default_rng(7)
        rows = []
        for _ in range(count):
            noise = rng.normal(size=32)
            noise -= owner * float(np.dot(noise, owner))
            noise /= np.linalg.norm(noise)
            target = float(np.clip(mean_cos + rng.normal(scale=spread), -0.9, 0.9))
            rows.append(target * owner + np.sqrt(1.0 - target * target) * noise)
        return np.stack([row / np.linalg.norm(row) for row in rows])

    def test_the_enrolled_voice_opens_and_a_stranger_does_not(self):
        owner, stranger = unit(1), unit(9)
        scorer = TrackScorer(
            FakeEmbedder([owner, stranger]), [(1, owner)], cohort=self.cohort_against(owner)
        )
        self.assertGreater(float(scorer(None)), 1.0)
        self.assertLess(float(scorer(None)), 0.5)

    def test_a_claim_replaces_the_enrolled_track(self):
        owner, claimed = unit(1), unit(7)
        scorer = TrackScorer(
            FakeEmbedder([claimed, owner]), [(1, owner)], cohort=self.cohort_against(owner)
        )
        scorer.set_owner(claimed)
        claimed_score = float(scorer(None))
        owner_score = float(scorer(None))
        self.assertGreater(claimed_score, 1.0)
        self.assertLess(owner_score, claimed_score)

    def test_a_window_below_the_track_is_refused(self):
        owner = unit(1)
        scorer = TrackScorer(FakeEmbedder([unit(9)]), [(1, owner)], cohort=self.cohort_against(owner))
        self.assertLess(float(scorer(None)), 0.5)
