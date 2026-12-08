"""Whether Solo is on: the one thing the voice file keeps.

The voice itself is the training set (``backend/voice_feedback.py``): the
owner's marked takes, newest kept. The file is marked with the embedding
model; a file made for another model, or by an older layout (which also held
the embeddings), reads as Solo off.

A store that cannot read its own file must not stop the app from booting, so a
broken or half-written file also reads as Solo off.
"""

from __future__ import annotations

import json
import logging
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Dict, Optional

from backend.voice_attribution import MODEL_NAME

logger = logging.getLogger(__name__)

FILE_NAME = "voice_profiles.json"
FILE_VERSION = 5


@dataclass(frozen=True)
class Voice:
    solo: bool = False


def default_profiles_path() -> Path:
    """``DATA_DIR/voice_profiles.json``, imported late so tests need no config."""
    from backend.config import DATA_DIR

    return Path(DATA_DIR) / FILE_NAME


class VoiceProfileStore:
    """The flag on disk, read whole and written whole by one atomic replace."""

    def __init__(self, path: Optional[Path] = None) -> None:
        self._path = Path(path) if path is not None else default_profiles_path()

    @property
    def path(self) -> Path:
        return self._path

    def _read(self) -> Dict[str, Any]:
        try:
            data = json.loads(self._path.read_text(encoding="utf-8"))
        except FileNotFoundError:
            return {}
        except (OSError, ValueError) as e:
            logger.warning("voice file unreadable (%s); treating as Solo off", e)
            return {}
        if (
            not isinstance(data, dict)
            or data.get("model") != MODEL_NAME
            or data.get("version") != FILE_VERSION
        ):
            return {}
        return data

    def voice(self) -> Voice:
        """What the file holds; junk reads as Solo off."""
        return Voice(solo=self._read().get("solo") is True)

    def set_solo(self, on: bool) -> None:
        from backend.storage import atomic_write_json

        self._path.parent.mkdir(parents=True, exist_ok=True)
        atomic_write_json(
            self._path, {"version": FILE_VERSION, "model": MODEL_NAME, "solo": bool(on)}
        )
