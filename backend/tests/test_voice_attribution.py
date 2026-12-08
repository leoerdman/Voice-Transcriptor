"""Solo's judge: the front end, the clustering and the keep mask."""

import glob
import hashlib
import io
import os
import tarfile
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import numpy as np

from backend import voice_attribution as va

RATE = 16000
ANALYSIS = Path(r"C:\Users\gzori\MCode\voice-transcriptor\.mcode\analysis")
SEG_MODEL = Path(
    os.environ.get("VT_SEG_MODEL")
    or ANALYSIS / "models" / "sherpa-onnx-pyannote-segmentation-3-0" / "model.onnx"
)
MODEL = Path(os.environ.get("VT_CAMPP_MODEL") or ANALYSIS / "models" / va.EMBEDDER.file)


def unit(*parts: float) -> np.ndarray:
    vector = np.zeros(va.EMBED_DIM, dtype=np.float32)
    vector[: len(parts)] = parts
    return vector / np.linalg.norm(vector)


def words_every(half_seconds: float, count: int, start: float = 0.0):
    return [{"word": f"w{i}", "start": start + i * half_seconds, "end": start + i * half_seconds + 0.3} for i in range(count)]


class ModelFileTests(unittest.TestCase):
    """The weights are fetched once, verified, and a wrong file is refused."""

    BODY = b"not the real weights"

    class Response:
        def __init__(self, body):
            self.body = body

        def raise_for_status(self):
            pass

        def iter_content(self, size):
            yield self.body

        def close(self):
            pass

    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.target = Path(self._tmp.name) / "models" / "m.onnx"
        self.spec = va.ModelSpec(
            file="m.onnx",
            url="https://example.invalid/m.onnx",
            bytes=len(self.BODY),
            sha256=hashlib.sha256(self.BODY).hexdigest(),
        )

    def fetch(self, body):
        return mock.patch(
            "backend.http_retry.request_with_retry", return_value=self.Response(body)
        )

    def test_a_download_is_verified_and_kept_then_not_fetched_again(self):
        with self.fetch(self.BODY) as get:
            self.assertEqual(va.ensure_model(self.spec, self.target), self.target)
            va.ensure_model(self.spec, self.target)
        self.assertEqual(get.call_count, 1)
        self.assertEqual(self.target.read_bytes(), self.BODY)
        self.assertEqual([p.name for p in self.target.parent.iterdir()], ["m.onnx"])

    def test_a_wrong_file_is_refused_and_leaves_nothing_behind(self):
        with self.fetch(b"x" * len(self.BODY)):
            with self.assertRaises(va.AttributionError):
                va.ensure_model(self.spec, self.target)
        self.assertEqual(list(self.target.parent.iterdir()), [])

    def test_a_corrupt_copy_on_disk_is_replaced(self):
        self.target.parent.mkdir(parents=True)
        self.target.write_bytes(b"x" * len(self.BODY))
        with self.fetch(self.BODY):
            va.ensure_model(self.spec, self.target)
        self.assertEqual(self.target.read_bytes(), self.BODY)

    def test_an_unreachable_host_is_a_named_failure(self):
        with mock.patch("backend.http_retry.request_with_retry", side_effect=OSError("offline")):
            with self.assertRaises(va.AttributionError):
                va.ensure_model(self.spec, self.target)


class ArchivedModelFileTests(unittest.TestCase):
    """The segmenter comes in a tarball: both hashes are checked, one member is taken."""

    MEMBER = "pkg/model.onnx"
    WEIGHTS = b"segmentation weights"

    def archive(self, extra=()):
        buffer = io.BytesIO()
        with tarfile.open(fileobj=buffer, mode="w:bz2") as tar:
            for name, body in [(self.MEMBER, self.WEIGHTS), *extra]:
                info = tarfile.TarInfo(name)
                info.size = len(body)
                tar.addfile(info, io.BytesIO(body))
        return buffer.getvalue()

    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.target = Path(self._tmp.name) / "models" / "seg.onnx"

    def spec(self, blob):
        return va.ModelSpec(
            file="seg.onnx",
            url="https://example.invalid/seg.tar.bz2",
            bytes=len(self.WEIGHTS),
            sha256=hashlib.sha256(self.WEIGHTS).hexdigest(),
            archive_bytes=len(blob),
            archive_sha256=hashlib.sha256(blob).hexdigest(),
            member=self.MEMBER,
        )

    def fetch(self, blob):
        return mock.patch(
            "backend.http_retry.request_with_retry", return_value=ModelFileTests.Response(blob)
        )

    def test_only_the_one_member_is_kept(self):
        blob = self.archive(extra=[("../escape.txt", b"no"), ("pkg/README", b"no")])
        with self.fetch(blob):
            va.ensure_model(self.spec(blob), self.target)
        self.assertEqual(self.target.read_bytes(), self.WEIGHTS)
        self.assertEqual([p.name for p in self.target.parent.iterdir()], ["seg.onnx"])
        self.assertFalse((self.target.parent.parent / "escape.txt").exists())

    def test_a_tarball_with_other_bytes_is_refused(self):
        blob = self.archive()
        with self.fetch(blob[:-1] + b"x"):
            with self.assertRaises(va.AttributionError):
                va.ensure_model(self.spec(blob), self.target)
        self.assertEqual(list(self.target.parent.iterdir()), [])

    def test_a_member_with_other_bytes_is_refused(self):
        blob = self.archive()
        spec = self.spec(blob)
        spec = va.ModelSpec(**{**spec.__dict__, "sha256": "0" * 64})
        with self.fetch(blob):
            with self.assertRaises(va.AttributionError):
                va.ensure_model(spec, self.target)
        self.assertEqual(list(self.target.parent.iterdir()), [])

    def test_a_missing_member_is_refused(self):
        blob = self.archive()
        spec = va.ModelSpec(**{**self.spec(blob).__dict__, "member": "pkg/other.onnx"})
        with self.fetch(blob):
            with self.assertRaises(va.AttributionError):
                va.ensure_model(spec, self.target)

    def test_the_shipped_specs_are_the_measured_files(self):
        self.assertEqual(va.SEGMENTER.archive_bytes, 6_958_444)
        self.assertEqual(va.SEGMENTER.bytes, 5_992_913)
        self.assertEqual(va.SEGMENTER.member, "sherpa-onnx-pyannote-segmentation-3-0/model.onnx")


class FbankTests(unittest.TestCase):
    def test_shape_follows_kaldi_snip_edges(self):
        feats = va.fbank80(np.random.default_rng(0).normal(size=RATE) * 1000)
        self.assertEqual(feats.shape, (1 + (RATE - 400) // 160, 80))
        self.assertEqual(feats.dtype, np.float32)

    def test_less_than_one_frame_is_nothing_to_embed(self):
        self.assertEqual(va.fbank80(np.ones(399)).shape, (0, 80))

    def test_each_bin_is_mean_removed_and_digital_silence_stays_finite(self):
        feats = va.fbank80(np.random.default_rng(1).normal(size=RATE) * 1000)
        np.testing.assert_allclose(feats.mean(axis=0), 0.0, atol=1e-4)
        silent = va.fbank80(np.zeros(RATE))
        self.assertTrue(np.all(np.isfinite(silent)))
        self.assertLess(float(np.abs(silent).max()), 1e-5)

    def test_a_tone_lights_the_bin_its_pitch_belongs_to(self):
        t = np.arange(RATE) / RATE
        low = va.fbank80(np.sin(2 * np.pi * 300 * t) * 8000).mean(axis=0)
        high = va.fbank80(np.sin(2 * np.pi * 3000 * t) * 8000).mean(axis=0)
        self.assertLess(int(np.argmax(low)), 20)
        self.assertGreater(int(np.argmax(high)), 50)

    def test_the_mel_bank_is_80_triangles_from_20_hz(self):
        bank = va._BANK
        self.assertEqual(bank.shape, (80, 257))
        self.assertTrue(np.all(bank >= 0.0) and np.all(bank.max(axis=1) > 0.0))
        self.assertEqual(float(bank[:, 0].max()), 0.0)  # nothing below 20 Hz


class ClusteringTests(unittest.TestCase):
    def test_the_cluster_holding_an_anchor_is_the_owner(self):
        owner = np.vstack([unit(1, 0.1 * i) for i in range(4)])
        other = np.vstack([unit(0.1 * i, 1) for i in range(4)])
        mask = va.owner_clusters(np.vstack([owner, other]), np.vstack([unit(1, 0.2)]))
        self.assertEqual(mask.tolist(), [True] * 4 + [False] * 4)

    def test_every_cluster_with_an_anchor_is_the_owner(self):
        # Two owner-sounding clusters, each seeded by its own anchor.
        near, far = unit(1, 0), unit(0, 1)
        stranger = unit(-1, -1)
        mask = va.owner_clusters(np.vstack([near, far, stranger]), np.vstack([near, far]))
        self.assertEqual(mask.tolist(), [True, True, False])

    def test_orthogonal_voices_never_merge_whatever_the_anchors(self):
        mask = va.owner_clusters(np.vstack([unit(0, 0, 1)]), np.vstack([unit(1)]))
        self.assertEqual(mask.tolist(), [False])

    def test_the_threshold_is_where_the_measurement_put_it(self):
        self.assertEqual(va.CLUSTER_DISTANCE, 0.7)
        just_in = unit(0.31, np.sqrt(1 - 0.31**2))  # cosine 0.31 to unit(1): distance 0.69
        just_out = unit(0.29, np.sqrt(1 - 0.29**2))
        self.assertEqual(va.owner_clusters(np.vstack([just_in]), np.vstack([unit(1)])).tolist(), [True])
        self.assertEqual(va.owner_clusters(np.vstack([just_out]), np.vstack([unit(1)])).tolist(), [False])


class SpanTests(unittest.TestCase):
    def test_words_join_while_the_gap_and_the_length_allow(self):
        words = [
            {"word": "a", "start": 0.0, "end": 0.3},
            {"word": "b", "start": 0.5, "end": 0.8},   # gap 0.2: same span
            {"word": "c", "start": 1.5, "end": 1.8},   # gap 0.7: new span
            {"word": "d", "start": 1.9, "end": 6.0},   # past 4 s from c: new span
        ]
        self.assertEqual(va._spans(words), [[0, 1], [2], [3]])

    def test_unsorted_input_is_read_in_time_order(self):
        words = [{"word": "b", "start": 0.5, "end": 0.8}, {"word": "a", "start": 0.0, "end": 0.3}]
        self.assertEqual(va._spans(words), [[1, 0]])


class AttributeTests(unittest.TestCase):
    """The mask, with an embedder that hears 'owner' before 5 s and 'stranger' after."""

    def setUp(self):
        self.pcm = b"\x10\x00" * (RATE * 20)
        self.heard = []

        def embed(samples):
            self.heard.append(len(samples))
            return unit(1, 0.05) if len(self.heard) % 2 else unit(0.05, 1)

        self.embed = embed

    def by_time(self, boundary):
        def embed(samples):
            return unit(1, 0.05) if embed.clock[0] < boundary else unit(0.05, 1)

        embed.clock = [0.0]
        return embed

    def test_words_follow_their_spans_label(self):
        words = words_every(1.0, 10)  # 10 one-word spans, a second apart
        labels = iter([True, False] * 5)
        calls = []

        def embed(samples):
            calls.append(len(samples))
            return unit(1, 0.05) if next(labels) else unit(0.05, 1)

        result = va.attribute(words, self.pcm, [unit(1)], embed=embed)
        self.assertEqual(result.keep, [True, False] * 5)
        self.assertTrue(all(n >= int(va.SPAN_WIDEN_SEC * RATE) - 1 for n in calls[1:]))  # short spans widened

    def test_a_span_with_no_audio_follows_the_nearest_one(self):
        pcm = b"\x10\x00" * (RATE * 2)
        words = [
            {"word": "a", "start": 0.0, "end": 1.0},
            {"word": "b", "start": 1.9, "end": 2.0},
            {"word": "ghost", "start": 30.0, "end": 30.3},  # past the audio: nothing to embed
        ]
        embed = lambda samples: unit(0.05, 1) if len(samples) > 12000 else unit(1, 0.05)  # noqa: E731
        result = va.attribute(words, pcm, [unit(1)], embed=embed)
        self.assertEqual(result.keep, [False, True, True])

    def test_when_nothing_can_be_embedded_everything_is_kept(self):
        result = va.attribute(words_every(1.0, 3), b"", [unit(1)], embed=lambda s: None)
        self.assertEqual(result.keep, [True] * 3)

    def test_no_words_is_an_empty_mask(self):
        self.assertEqual(va.attribute([], self.pcm, [unit(1)], embed=lambda s: unit(1)).keep, [])

    def test_without_anchors_every_word_is_kept_but_the_overlapped_and_nothing_is_embedded(self):
        words = words_every(1.0, 4)
        result = va.attribute(
            words, self.pcm, [], embed=lambda s: self.fail("no voice, no embedding"), overlap=[(1.0, 1.5)]
        )
        self.assertEqual(result.keep, [True, False, True, True])
        self.assertEqual(result.overlap, [False, True, False, False])


class NegativeTests(unittest.TestCase):
    """A cluster is the owner's when it holds more anchors than rejected voices."""

    def test_a_rejection_beside_a_stray_anchor_outvotes_it(self):
        voice = unit(1, 0.0)
        mask = va.owner_clusters(
            np.vstack([voice]),
            np.vstack([voice]),  # one anchor in the cluster ...
            np.vstack([unit(1, 0.05), unit(1, 0.1)]),  # ... two rejections beside it
        )
        self.assertEqual(mask.tolist(), [False])

    def test_equal_votes_are_not_the_owner(self):
        mask = va.owner_clusters(np.vstack([unit(1, 0)]), np.vstack([unit(1, 0.05)]), np.vstack([unit(1, 0.1)]))
        self.assertEqual(mask.tolist(), [False])

    def test_more_anchors_than_rejections_stay_the_owner(self):
        anchors = np.vstack([unit(1, 0.02), unit(1, 0.04), unit(1, 0.06)])
        mask = va.owner_clusters(np.vstack([unit(1, 0)]), anchors, np.vstack([unit(1, 0.1)]))
        self.assertEqual(mask.tolist(), [True])

    def test_a_rejection_in_another_cluster_changes_nothing(self):
        owner, stranger = np.vstack([unit(1, 0.1)]), unit(0, 1)
        mask = va.owner_clusters(np.vstack([owner[0], stranger]), np.vstack([unit(1, 0)]), np.vstack([stranger]))
        self.assertEqual(mask.tolist(), [True, False])

    def test_no_negatives_is_the_old_rule(self):
        mask = va.owner_clusters(np.vstack([unit(1, 0.1), unit(0, 1)]), np.vstack([unit(1, 0)]), None)
        self.assertEqual(mask.tolist(), [True, False])

    def test_attribute_passes_the_rejections_to_the_clustering(self):
        pcm = b"\x10\x00" * (RATE * 4)
        words = [{"word": "a", "start": 0.0, "end": 1.0}]
        embed = lambda s: unit(1, 0.1)  # noqa: E731
        self.assertEqual(va.attribute(words, pcm, [unit(1)], embed=embed).keep, [True])
        rejected = [unit(1, 0.12), unit(1, 0.08)]
        self.assertEqual(va.attribute(words, pcm, [unit(1)], embed=embed, negatives=rejected).keep, [False])


def log_softmax(winner, frames=589):
    """A synthetic segmenter answer: every frame is sure of class ``winner[f]``."""
    logits = np.full((frames, 7), -20.0)
    logits[np.arange(frames), winner] = 0.0
    return logits - np.log(np.exp(logits).sum(-1, keepdims=True))


class OverlapTests(unittest.TestCase):
    """Frames -> regions -> padded -> words dropped."""

    STEP = va.SEG_STEP / RATE

    def window(self, pair_from, pair_to):
        winner = np.zeros(589, dtype=int)  # silence ...
        winner[50:300] = 1  # ... one speaker ...
        winner[pair_from:pair_to] = 5  # ... two at once
        return log_softmax(winner)

    def test_classes_four_to_six_are_overlap_and_the_rest_is_not(self):
        prob = va._overlap_prob(np.stack([self.window(100, 120)]))
        self.assertEqual(prob.shape, (1, 589))
        self.assertTrue(np.all(prob[0, 100:120] > 0.99))
        self.assertTrue(np.all(prob[0, :100] < 0.01) and np.all(prob[0, 120:] < 0.01))

    def test_a_run_of_frames_becomes_one_padded_region(self):
        prob = va._overlap_prob(np.stack([self.window(100, 120)]))
        (start, end), = va.overlap_regions_from(prob, [0], 160_000)
        centre = lambda f: (f * va.SEG_STEP + va.SEG_CENTRE) / RATE  # noqa: E731
        self.assertAlmostEqual(start, centre(100) - self.STEP / 2 - va.OVERLAP_PAD_SEC, places=3)
        self.assertAlmostEqual(end, centre(119) + self.STEP / 2 + va.OVERLAP_PAD_SEC, places=3)

    def test_the_threshold_is_point_three(self):
        prob = np.zeros((1, 589))
        prob[0, 10:20] = 0.29
        prob[0, 30:40] = 0.30
        regions = va.overlap_regions_from(prob, [0], 160_000)
        self.assertEqual(len(regions), 1)
        self.assertGreater(regions[0][0], 30 * self.STEP - 0.2 - 0.02)

    def test_padded_regions_that_touch_become_one(self):
        prob = np.zeros((1, 589))
        prob[0, 100:110] = 1.0
        prob[0, 130:140] = 1.0  # 20 frames = 0.34 s apart, inside two paddings
        self.assertEqual(len(va.overlap_regions_from(prob, [0], 160_000)), 1)
        prob[0, 130:140] = 0.0
        prob[0, 300:310] = 1.0
        self.assertEqual(len(va.overlap_regions_from(prob, [0], 160_000)), 2)

    def test_a_frame_in_two_windows_is_their_mean(self):
        # Frames 400-419 of window 0 are frames 104-123 of the window 5 s later.
        first, second = np.zeros(589), np.zeros(589)
        first[400:420] = 0.5
        self.assertEqual(va.overlap_regions_from(np.stack([first, second]), [0, va.SEG_HOP], 240_000), [])  # mean 0.25
        second[104:124] = 0.5
        self.assertEqual(len(va.overlap_regions_from(np.stack([first, second]), [0, va.SEG_HOP], 240_000)), 1)
        first[400:420] = 1.0
        second[104:124] = 0.0
        self.assertEqual(len(va.overlap_regions_from(np.stack([first, second]), [0, va.SEG_HOP], 240_000)), 1)  # mean 0.5

    def test_a_region_never_starts_before_the_take(self):
        prob = np.zeros((1, 589))
        prob[0, 0:3] = 1.0
        self.assertEqual(va.overlap_regions_from(prob, [0], 160_000)[0][0], 0.0)

    def test_an_empty_answer_is_no_regions(self):
        self.assertEqual(va.overlap_regions_from(np.zeros((1, 589)), [0], 160_000), [])

    def test_windows_every_five_seconds_with_the_last_one_padded(self):
        seen = []

        def segment(batch):
            seen.append(batch.shape)
            return np.stack([log_softmax(np.zeros(589, dtype=int))] * len(batch))

        pcm = b"\x10\x00" * (RATE * 17)
        self.assertEqual(va.overlap_regions(pcm, segment), [])
        self.assertEqual(seen, [(3, 1, 160_000)])  # starts 0, 5 and 10 s; the last one is padded
        self.assertEqual(va.overlap_regions(b"", segment), [])
        seen.clear()
        va.overlap_regions(b"\x10\x00" * RATE, segment)
        self.assertEqual(seen, [(1, 1, 160_000)])

    def test_a_word_touching_a_region_is_dropped_whoever_said_it(self):
        pcm = b"\x10\x00" * (RATE * 10)
        words = [
            {"word": "before", "start": 1.0, "end": 1.3},
            {"word": "edge", "start": 2.9, "end": 3.2},   # only its last part is inside
            {"word": "inside", "start": 3.5, "end": 3.8},
            {"word": "after", "start": 6.0, "end": 6.3},
        ]
        heard = []

        def embed(samples):
            heard.append(len(samples))
            return unit(1, 0.05)  # everybody sounds like the owner

        result = va.attribute(words, pcm, [unit(1)], embed=embed, overlap=[(3.0, 4.0)])
        self.assertEqual(result.keep, [True, False, False, True])
        self.assertEqual(result.overlap, [False, True, True, False])
        self.assertEqual(len(heard), 2)  # the spans holding them never reached the clustering

    def test_when_everything_overlaps_nothing_is_embedded_and_nothing_stays(self):
        words = words_every(1.0, 3)
        embed = mock.Mock(return_value=unit(1))
        result = va.attribute(words, b"\x10\x00" * (RATE * 5), [unit(1)], embed=embed, overlap=[(0.0, 9.0)])
        self.assertEqual(result.keep, [False] * 3)
        embed.assert_not_called()

    def test_a_failed_detector_still_attributes_and_says_so(self):
        words = words_every(1.0, 3)
        pcm = b"\x10\x00" * (RATE * 5)
        with mock.patch.object(va, "shared_embedder", return_value=lambda s: unit(1, 0.05)),                 mock.patch.object(va, "overlap_regions", side_effect=va.AttributionError("offline")):
            result = va.judge(words, pcm, [unit(1)])
        self.assertEqual(result.keep, [True] * 3)
        self.assertTrue(result.overlap_failed)

    def test_judge_drops_the_regions_the_detector_found(self):
        words = words_every(1.0, 3)  # words at 0-0.3, 1-1.3, 2-2.3
        pcm = b"\x10\x00" * (RATE * 5)
        with mock.patch.object(va, "shared_embedder", return_value=lambda s: unit(1, 0.05)),                 mock.patch.object(va, "overlap_regions", return_value=[(0.9, 1.1)]):
            result = va.judge(words, pcm, [unit(1)])
        self.assertEqual(result.keep, [True, False, True])
        self.assertFalse(result.overlap_failed)


@unittest.skipUnless(SEG_MODEL.is_file(), "the segmentation weights are not on this machine")
class RealSegmenterTests(unittest.TestCase):
    """The real ONNX: shapes, normalisation, and a take through the whole detector."""

    @classmethod
    def setUpClass(cls):
        cls.segmenter = va.Segmenter(SEG_MODEL)

    def test_the_answer_is_589_log_softmax_frames_of_seven_classes(self):
        noise = (np.random.default_rng(0).normal(size=(2, 1, va.SEG_WINDOW)) * 0.05).astype(np.float32)
        out = self.segmenter(noise)
        self.assertEqual(out.shape, (2, 589, 7))
        np.testing.assert_allclose(np.exp(out).sum(-1), 1.0, atol=1e-3)

    def test_a_take_runs_end_to_end_and_the_regions_are_inside_it(self):
        rng = np.random.default_rng(1)
        pcm = (rng.normal(size=RATE * 12) * 1500).astype("<i2").tobytes()
        regions = va.overlap_regions(pcm, self.segmenter)
        for start, end in regions:
            self.assertTrue(0.0 <= start < end)

    def test_a_take_that_matches_the_measurement_run(self):
        reference = os.environ.get("VT_SEG_PARITY")
        if not reference:
            self.skipTest("no reference file (VT_SEG_PARITY=<wav>:<npy of mean overlap probability>)")
        import soundfile as sf

        wav, npy = reference.split("|")
        audio, rate = sf.read(wav, dtype="int16")
        self.assertEqual(rate, RATE)
        starts = list(range(0, max(1, len(audio) - va.SEG_WINDOW + 1), va.SEG_HOP))
        if starts[-1] + va.SEG_WINDOW < len(audio):
            starts.append(starts[-1] + va.SEG_HOP)
        samples = np.concatenate([audio / 32768.0, np.zeros(starts[-1] + va.SEG_WINDOW - len(audio))])
        windows = np.stack([samples[s:s + va.SEG_WINDOW] for s in starts])[:, None, :].astype(np.float32)
        prob = va._overlap_prob(self.segmenter(windows))
        np.testing.assert_allclose(prob, np.load(npy), atol=2e-3)


@unittest.skipUnless(MODEL.is_file(), "the CAM++ weights are not on this machine")
class RealModelTests(unittest.TestCase):
    """Two real voices through the real embedder."""

    @classmethod
    def setUpClass(cls):
        import soundfile as sf

        def ref(pattern):
            path = sorted(glob.glob(str(ANALYSIS / "refs" / pattern)))[0]
            data, rate = sf.read(path, dtype="int16")
            assert rate == RATE
            return data

        cls.embedder = va.Embedder(MODEL)
        # The owner's clean speech, then a take in the room: the owner, then Leo.
        cls.anchors = [cls.embedder(part) for part in np.array_split(ref("owner-*.wav"), 3)]
        mine, leo = ref("owner_room-*024657Z.wav"), ref("leo_room-*012443Z.wav")
        cls.pcm = np.concatenate([mine, leo]).tobytes()
        cls.mine_sec = len(mine) / RATE
        cls.owner_words = words_every(0.5, int(cls.mine_sec / 0.5) - 1)
        cls.other_words = words_every(0.5, int(len(leo) / RATE / 0.5) - 1, start=cls.mine_sec)
        cls.result = va.attribute(cls.owner_words + cls.other_words, cls.pcm, cls.anchors, embed=cls.embedder)

    def test_the_embedding_is_512_unit_numbers(self):
        self.assertEqual(self.anchors[0].shape, (va.EMBED_DIM,))
        self.assertAlmostEqual(float(np.linalg.norm(self.anchors[0])), 1.0, places=5)

    def test_the_owner_keeps_nearly_everything_and_the_stranger_nearly_nothing(self):
        split = len(self.owner_words)
        kept_mine = sum(self.result.keep[:split]) / split
        kept_other = sum(self.result.keep[split:]) / (len(self.result.keep) - split)
        self.assertGreaterEqual(kept_mine, 0.9)
        self.assertLessEqual(kept_other, 0.1)


if __name__ == "__main__":  # pragma: no cover
    unittest.main()
