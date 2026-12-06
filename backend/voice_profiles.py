"""Seven slots, one kept voice: a name, a PS4 embedding and the WAV it came from.

A profile is made by one act, the owner's "That is me" press during a take
(docs/SOLO.md). The file is marked ``"model": "ps4"``: older files hold CAM++
vectors, which are also 192-d but live in another space, so a file without the
mark reads as no profiles and the owner presses once more.

A store that cannot read its own file must not stop the app from booting, so a
broken or half-written file also reads as no profiles.
"""

from __future__ import annotations

import json
import logging
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence, Tuple

import numpy as np

logger = logging.getLogger(__name__)

SLOTS = 7
#: PS4's embedding width (voice_extract.EMBED_DIM).
DIMENSIONS = 192
NAME_MAX_CHARS = 40
FILE_NAME = "voice_profiles.json"
MODEL = "ps4"


class ProfileError(ValueError):
    """A profile the store refuses to hold, with the reason it refuses."""


@dataclass(frozen=True)
class VoiceProfile:
    slot: int
    name: str
    #: The PS4 embedding the extractor is conditioned on.
    vector: Tuple[float, ...]
    created_at: str
    #: The enrolment WAV under ``captures_dir``, empty when none was kept.
    capture: str = ""

    def as_vector(self) -> np.ndarray:
        return np.asarray(self.vector, dtype=np.float32)


def default_profiles_path() -> Path:
    """``DATA_DIR/voice_profiles.json``, imported late so tests need no config."""
    from backend.config import DATA_DIR

    return Path(DATA_DIR) / FILE_NAME


def _clean_vector(vector: Sequence[float] | np.ndarray) -> Tuple[float, ...]:
    array = np.asarray(vector, dtype=np.float64).reshape(-1)
    if array.size != DIMENSIONS:
        raise ProfileError(f"a profile is {DIMENSIONS}-dimensional, got {array.size}")
    if not np.all(np.isfinite(array)) or float(np.linalg.norm(array)) <= 0.0:
        raise ProfileError("a profile holds finite, non-zero numbers")
    return tuple(float(v) for v in array)


def _clean_name(name: str) -> str:
    cleaned = " ".join(str(name or "").split())
    if not cleaned:
        raise ProfileError("a profile needs a name")
    if len(cleaned) > NAME_MAX_CHARS:
        raise ProfileError(f"a profile name is at most {NAME_MAX_CHARS} characters")
    return cleaned


def _clean_slot(slot: int) -> int:
    try:
        value = int(slot)
    except (TypeError, ValueError):
        raise ProfileError("a slot is a number") from None
    if not 1 <= value <= SLOTS:
        raise ProfileError(f"one more profile is refused: slots are 1-{SLOTS}")
    return value


class VoiceProfileStore:
    """The slots on disk, read whole and written whole by one atomic replace."""

    def __init__(self, path: Optional[Path] = None) -> None:
        self._path = Path(path) if path is not None else default_profiles_path()

    @property
    def path(self) -> Path:
        return self._path

    @property
    def captures_dir(self) -> Path:
        """Where the presses a profile was learned from are kept."""
        return self._path.parent / "voice_profiles"

    def _read(self) -> Dict[str, Any]:
        try:
            data = json.loads(self._path.read_text(encoding="utf-8"))
        except FileNotFoundError:
            return {}
        except (OSError, ValueError) as e:
            logger.warning("voice profiles unreadable (%s); treating as none", e)
            return {}
        if not isinstance(data, dict) or data.get("model") != MODEL:
            return {}
        return data

    def profiles(self) -> Dict[int, VoiceProfile]:
        """Everything the file holds, junk skipped rather than raised."""
        stored = self._read().get("profiles")
        if not isinstance(stored, dict):
            return {}
        found: Dict[int, VoiceProfile] = {}
        for key, entry in stored.items():
            try:
                slot = _clean_slot(key)
                if not isinstance(entry, dict):
                    continue
                found[slot] = VoiceProfile(
                    slot=slot,
                    name=_clean_name(entry.get("name")),
                    vector=_clean_vector(entry.get("vector") or []),
                    created_at=str(entry.get("created_at") or ""),
                    capture=str(entry.get("capture") or ""),
                )
            except ProfileError as e:
                logger.warning("voice profile slot %r skipped: %s", key, e)
        return found

    def enabled_slot(self) -> Optional[int]:
        """Which slot is let through right now, if any."""
        try:
            slot = _clean_slot(self._read().get("enabled"))
        except ProfileError:
            return None
        return slot if slot in self.profiles() else None

    def enabled(self) -> Optional[VoiceProfile]:
        slot = self.enabled_slot()
        return self.profiles().get(slot) if slot is not None else None

    def _write(self, profiles: Dict[int, VoiceProfile], enabled: Optional[int]) -> None:
        from backend.storage import atomic_write_json

        payload = {
            "version": 2,
            "model": MODEL,
            "enabled": enabled,
            "profiles": {
                str(slot): {
                    "name": profile.name,
                    "vector": list(profile.vector),
                    "created_at": profile.created_at,
                    "capture": profile.capture,
                }
                for slot, profile in sorted(profiles.items())
            },
        }
        self._path.parent.mkdir(parents=True, exist_ok=True)
        atomic_write_json(self._path, payload)

    def save(
        self,
        slot: int,
        name: str,
        vector: Sequence[float] | np.ndarray,
        capture: str = "",
    ) -> VoiceProfile:
        """Put a profile in a slot, replacing whatever was there.

        An existing enabled flag is kept; the first profile in an empty store
        becomes the kept one.
        """
        profile = VoiceProfile(
            slot=_clean_slot(slot),
            name=_clean_name(name),
            vector=_clean_vector(vector),
            created_at=datetime.now(timezone.utc).isoformat(timespec="seconds"),
            capture=str(capture or ""),
        )
        profiles = self.profiles()
        profiles[profile.slot] = profile
        self._write(profiles, self.enabled_slot() or profile.slot)
        return profile

    def delete(self, slot: int) -> bool:
        """Remove a slot. Returns whether there was one to remove."""
        target = _clean_slot(slot)
        profiles = self.profiles()
        if target not in profiles:
            return False
        del profiles[target]
        enabled = self.enabled_slot()
        if enabled == target:
            enabled = min(profiles) if profiles else None
        self._write(profiles, enabled)
        return True

    def set_enabled(self, slot: Optional[int]) -> None:
        """Keep one slot, or keep nobody (``None``), never a missing slot."""
        profiles = self.profiles()
        if slot is None:
            self._write(profiles, None)
            return
        target = _clean_slot(slot)
        if target not in profiles:
            raise ProfileError(f"slot {target} holds no profile")
        self._write(profiles, target)

    def slots(self) -> List[Optional[VoiceProfile]]:
        """Every slot in order, ``None`` where one is empty (the UI never renumbers)."""
        profiles = self.profiles()
        return [profiles.get(slot) for slot in range(1, SLOTS + 1)]
