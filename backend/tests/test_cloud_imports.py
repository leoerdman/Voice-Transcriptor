"""Check startup in a clean interpreter, independent of test discovery order."""

import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path


class CloudImportsTest(unittest.TestCase):
    def test_backend_import_defers_native_audio_stack(self):
        profile = tempfile.TemporaryDirectory()
        self.addCleanup(profile.cleanup)
        subprocess.run(
            [
                sys.executable,
                "-c",
                "import sys, backend.main; "
                "loaded = {'numpy', 'soundfile'} & sys.modules.keys(); "
                "sys.exit(f'eager imports: {loaded}' if loaded else 0)",
            ],
            cwd=Path(__file__).resolve().parents[2],
            env={**os.environ, "TRANSCRIPTOR_DATA_DIR": profile.name},
            check=True,
        )
