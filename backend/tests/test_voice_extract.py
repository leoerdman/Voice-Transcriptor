import unittest

import numpy as np

from backend.voice_extract import RATE, VoiceExtractor, float_to_pcm, istft, pcm_to_float, stft


class _Model:
    """Stands in for the network: the 'extracted' voice is the input scaled by ``gain``."""

    def __init__(self, gain=1.0):
        self.gain, self.calls = gain, 0

    def extract(self, mixture, embedding):
        self.calls += 1
        return mixture * self.gain


def _voice(seconds, seed=0):
    return (np.random.default_rng(seed).standard_normal(int(seconds * RATE)) * 0.1).astype(np.float32)


def _run(extractor, pcm, step):
    out = [b for i in range(0, len(pcm), step) for b in extractor.feed(pcm[i : i + step])]
    return b"".join(out + extractor.flush())


class VoiceExtractTests(unittest.TestCase):
    def test_stft_roundtrip(self):
        x = _voice(1)
        self.assertLess(float(np.abs(istft(stft(x), x.size) - x).max()), 1e-5)

    def test_every_byte_out_in_order_for_any_chunking(self):
        pcm = float_to_pcm(_voice(5.3))
        for step in (641, 3200, 40000, len(pcm)):
            out = _run(VoiceExtractor(_Model(), np.ones(192)), pcm, step)
            self.assertEqual(len(out), len(pcm), step)
            self.assertLess(np.abs(pcm_to_float(out) - pcm_to_float(pcm)).max(), 1e-3, step)
        self.assertEqual(len(_run(VoiceExtractor(_Model(), np.ones(192)), pcm[:20001], 1)), 20001)

    def test_no_owner_passes_the_stream_and_a_claim_mid_stream_keeps_the_count(self):
        pcm, model = float_to_pcm(_voice(6)), _Model(0.5)
        extractor = VoiceExtractor(model, None)
        half = len(pcm) // 2
        before = b"".join(b for i in range(0, half, 3200) for b in extractor.feed(pcm[i : i + 3200]))
        self.assertEqual((before, extractor.state, extractor.withheld_bytes, model.calls), (pcm[: len(before)], "idle", 0, 0))
        extractor.claim(np.ones(192))
        after = _run(extractor, pcm[len(before) :], 3200)
        self.assertEqual(len(before) + len(after), len(pcm))
        self.assertGreater(model.calls, 0)

    def test_silence_is_zeros_and_costs_no_inference(self):
        model = _Model()
        extractor = VoiceExtractor(model, np.ones(192))
        out = _run(extractor, bytes(RATE * 2 * 3), 3200)
        self.assertEqual((len(out), any(out), model.calls, extractor.withheld_bytes), (RATE * 6, False, 0, 0))

    def test_residue_is_zeroed_and_the_owner_is_not(self):
        pcm = float_to_pcm(_voice(4))
        quiet, loud = _Model(1e-3), _Model(0.5)
        gated, kept = VoiceExtractor(quiet, np.ones(192)), VoiceExtractor(loud, np.ones(192))
        self.assertFalse(any(_run(gated, pcm, 3200)))
        self.assertGreater(gated.withheld_bytes, 0)
        self.assertTrue(any(_run(kept, pcm, 3200)))
        self.assertEqual((kept.withheld_bytes, kept.state), (0, "open"))


if __name__ == "__main__":
    unittest.main()
