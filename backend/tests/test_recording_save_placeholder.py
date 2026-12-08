"""A provider that failed is not written to History as "No speech captured"."""

import unittest

from backend.main import NO_SPEECH_PLACEHOLDER, _placeholder_source_text


class ThePlaceholderTests(unittest.TestCase):
    def test_a_provider_failure_is_named_in_the_saved_text(self):
        out = _placeholder_source_text("", "", "deepgram", "Deepgram is unreachable.")
        self.assertTrue(out.startswith("[Transcription failed:"))
        self.assertIn("Deepgram is unreachable.", out)
        self.assertNotIn("No speech captured", out)

    def test_silence_without_a_failure_keeps_the_placeholder(self):
        self.assertEqual(_placeholder_source_text("", "", "deepgram", ""), NO_SPEECH_PLACEHOLDER)

    def test_a_transcript_is_never_replaced(self):
        self.assertEqual(_placeholder_source_text("said", "said", "deepgram", "x"), "said")

    def test_no_provider_keeps_the_source_empty(self):
        self.assertEqual(_placeholder_source_text("", "", "none", "x"), "")


if __name__ == "__main__":
    unittest.main()
