"""The owner's feedback on Solo: every take's words, and "this is mine".

Two halves (docs/SOLO.md section 7):

* **Words sidecar.** A live take's word list (and Solo's verdict per word)
  is filed as ``<stem>.words.json`` beside the recording, so the recording's
  own name carries it: it is found, kept and deleted with its siblings.
* **Training set.** Pressing the hotkey on selected text finds the take those
  words came from and sets a copy of its audio and words aside, with the
  indices of the words the owner marked. These training takes ARE the learned
  voice: the anchors and rejected voices Solo judges by are derived from their
  cached embeddings, newest take first, and nothing else stores them. The set
  is a cycle: the newest ``TRAINING_TAKES`` takes, within ``TRAINING_DISK_MB``
  of audio, oldest evicted first. A take is processed in the background, one at
  a time; one without its embeddings is pending, so a restart loses nothing.

What a take teaches: the marked words are the owner (anchors); the rest of
that take is "probably not the owner", and only the spans the clustering would
never merge with an owner anchor become the voice's negatives. Unselected text
can be the owner's own misrecognised speech, so what resembles the owner is
never held against them.
"""

from __future__ import annotations

import hashlib
import json
import logging
import os
import re
import secrets
import shutil
import threading
import wave
import zipfile
from collections import OrderedDict
from dataclasses import dataclass, replace
from datetime import datetime, timezone
from difflib import SequenceMatcher
from pathlib import Path
from typing import Callable, Iterable, List, Optional, Sequence, Tuple

import numpy as np

from backend import voice_attribution as va
from backend.audio_constants import LIVE_SAMPLE_RATE_HZ

logger = logging.getLogger(__name__)

WORDS_SUFFIX = ".words.json"
#: The training set is a cycle (docs/SOLO.md 7.4): the newest takes, within a disk budget.
TRAINING_TAKES = 10
TRAINING_DISK_MB = 600
#: What attribution is given, newest take first.
ANCHOR_CAP = 100
NEGATIVE_CAP = 120
#: A selection must match at least this many words, and at least this share of itself.
MATCH_MIN_WORDS = 3
MATCH_MIN_SHARE = 0.5
#: Takes whose words wait for their recording to be saved (a stop-to-save gap).
_STASH_MAX = 8

# ----------------------------------------------------------------- words sidecar

_stash: "OrderedDict[str, List[dict]]" = OrderedDict()
_stash_lock = threading.Lock()


def take_words(words: Sequence[dict], verdicts: Optional[Sequence[str]] = None) -> List[dict]:
    """``{word, start, end}`` per word, plus ``verdict`` (owner / other / overlap) when Solo ran."""
    out = []
    for i, w in enumerate(words):
        item = {"word": str(w.get("word") or ""), "start": float(w["start"]), "end": float(w["end"])}
        if verdicts is not None:
            item["verdict"] = verdicts[i]
        out.append(item)
    return out


def stash_take_words(session_id: str, words: List[dict]) -> None:
    """Hold a finished take's words until its recording is saved under that session id."""
    if not session_id or not words:
        return
    with _stash_lock:
        _stash[session_id] = words
        while len(_stash) > _STASH_MAX:
            _stash.popitem(last=False)


def pop_take_words(session_id: str) -> Optional[List[dict]]:
    with _stash_lock:
        return _stash.pop(session_id, None)


def sidecar_path(directory: Path, stem: str) -> Path:
    return Path(directory) / f"{stem}{WORDS_SUFFIX}"


def write_sidecar(directory: Path, stem: str, words: List[dict]) -> Path:
    from backend.storage import atomic_write_json

    path = sidecar_path(directory, stem)
    atomic_write_json(path, {"version": 1, "words": words})
    return path


def read_sidecar(path: Path) -> List[dict]:
    """The words a sidecar holds; unreadable or malformed reads as none."""
    try:
        data = json.loads(Path(path).read_text(encoding="utf-8"))
        return [
            {**w, "start": float(w["start"]), "end": float(w["end"]), "word": str(w["word"])}
            for w in data["words"]
        ]
    except (OSError, ValueError, KeyError, TypeError):
        return []


def take_hash(words: Sequence[dict]) -> str:
    """A take's identity: its words and their times, so a rename of the recording keeps it."""
    shape = [[str(w["word"]), round(float(w["start"]), 3), round(float(w["end"]), 3)] for w in words]
    return hashlib.sha1(json.dumps(shape, separators=(",", ":")).encode("utf-8")).hexdigest()


def sidecars(directories: Iterable[Path]) -> List[Path]:
    """Every sidecar across the archive folders, newest first."""
    found: List[Tuple[float, Path]] = []
    for directory in directories:
        try:
            with os.scandir(directory) as entries:
                for entry in entries:
                    if entry.name.endswith(WORDS_SUFFIX) and entry.is_file():
                        found.append((entry.stat().st_mtime, Path(entry.path)))
        except OSError:
            continue
    found.sort(key=lambda pair: pair[0], reverse=True)
    return [path for _, path in found]


# --------------------------------------------------------------------- matching


def _token(text: object) -> str:
    return "".join(re.findall(r"[^\W_]+", str(text).casefold()))


def match_selection(
    selection: str, takes: Iterable[Sequence[dict]]
) -> Optional[Tuple[int, List[int]]]:
    """``(which take, indices of its words the selection matched)`` or None.

    Text is compared as case- and punctuation-free tokens, and the take whose
    word sequence contains the most of the selection wins (the earlier in
    ``takes``, the newer, on a tie). Fewer than ``MATCH_MIN_WORDS`` words, or
    under ``MATCH_MIN_SHARE`` of the selection, is no match. ``takes`` is read
    lazily and left as soon as one holds the whole selection: nothing newer
    can beat it, and the older ones need not be read.
    """
    wanted = [t for t in (_token(part) for part in selection.split()) if t]
    best: Optional[Tuple[int, List[int]]] = None
    for k, words in enumerate(takes):
        index = [i for i, w in enumerate(words) if _token(w["word"])]
        tokens = [_token(words[i]["word"]) for i in index]
        blocks = SequenceMatcher(None, tokens, wanted, autojunk=False).get_matching_blocks()
        matched = [index[a + j] for a, _, size in blocks for j in range(size)]
        if len(matched) > (len(best[1]) if best else 0):
            best = (k, matched)
            if len(matched) >= len(wanted):
                break
    if best is None or len(best[1]) < max(MATCH_MIN_WORDS, MATCH_MIN_SHARE * len(wanted)):
        return None
    return best


# ------------------------------------------------------------------ training set

CACHE_NAME = "embeddings.npz"
_ID = re.compile(r"^\d{8}T\d{6}[0-9a-f]+$")


@dataclass(frozen=True)
class Learned:
    owner_sec: float = 0.0
    other_sec: float = 0.0


@dataclass(frozen=True)
class Cache:
    """What a processed take taught: embedding rows and the audio they cover."""

    anchors: np.ndarray
    negatives: np.ndarray
    learned: Learned


def _rows(vectors: Sequence[np.ndarray]) -> np.ndarray:
    return np.vstack(vectors).astype(np.float32) if len(vectors) else np.zeros((0, va.EMBED_DIM), np.float32)


def _far(rows: np.ndarray, anchors: np.ndarray) -> np.ndarray:
    """Which rows the clustering would never merge with an owner anchor."""
    if not len(rows) or not len(anchors):
        return np.zeros(len(rows), dtype=bool)
    return (rows @ anchors.T).max(axis=1) < 1.0 - va.CLUSTER_DISTANCE


def _read_cache(directory: Path) -> Optional[Cache]:
    """The take's embeddings; none, or ones of another model or damaged, is pending."""
    try:
        with np.load(directory / CACHE_NAME, allow_pickle=False) as data:
            anchors, negatives = data["anchors"], data["negatives"]
            if (
                str(data["model"]) != va.MODEL_NAME
                or anchors.ndim != 2
                or negatives.ndim != 2
                or anchors.shape[1] != va.EMBED_DIM
                or negatives.shape[1] != va.EMBED_DIM
                or not (np.isfinite(anchors).all() and np.isfinite(negatives).all())
            ):
                return None
            return Cache(
                anchors.astype(np.float32),
                negatives.astype(np.float32),
                Learned(float(data["owner_sec"]), float(data["other_sec"])),
            )
    except FileNotFoundError:
        return None
    except (OSError, ValueError, KeyError, EOFError, zipfile.BadZipFile) as e:
        logger.warning("voice feedback: %s is unreadable (%s); the take is pending again", directory.name, e)
        return None


@dataclass(frozen=True)
class Take:
    id: str
    directory: Path
    #: Indices of the words the owner marked as theirs.
    marks: Tuple[int, ...]
    #: None while the take is pending.
    cache: Optional[Cache]

    @property
    def wav(self) -> Path:
        return self.directory / "take.wav"

    def words(self) -> List[dict]:
        """Every word of the take, with Solo's verdict where there was one."""
        try:
            return json.loads((self.directory / "words.json").read_text(encoding="utf-8"))
        except (OSError, ValueError) as e:
            raise ValueError(f"training take {self.id} has no readable words: {e}") from e


def _banks(takes: Sequence[Take]) -> Tuple[List[np.ndarray], List[np.ndarray]]:
    """The owner's anchors and the rejected voices, newest take first, capped."""
    done = [t.cache for t in takes if t.cache is not None]
    anchors = [row for c in done for row in c.anchors][:ANCHOR_CAP]
    negatives = [row for c in done for row in c.negatives]
    if anchors and negatives:
        # What resembles ANY owner anchor is never held against the owner.
        far = _far(_rows(negatives), _rows(anchors))
        negatives = [row for row, ok in zip(negatives, far) if ok]
    return anchors, negatives[:NEGATIVE_CAP]


class TrainingSet:
    """``<root>/<id>/{take.wav, words.json, item.json, embeddings.npz}``; the id orders the takes by age.

    ``item.json`` is ``{"matched": [word indices]}``; ``embeddings.npz`` exists
    once the take is processed. A take the owner marks again moves to a new id,
    so the newest id is the one that was touched last.
    """

    def __init__(self, root: Path) -> None:
        self.root = Path(root)

    @staticmethod
    def _new_id() -> str:
        return datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%S%f") + secrets.token_hex(2)

    def add(self, wav: Path, words: List[dict], marks: Sequence[int]) -> str:
        """Copy the take's audio and words aside. The original is free to change after this."""
        from backend.storage import atomic_copy_file, atomic_write_json

        take_id = self._new_id()
        building = self.root / f".{take_id}.part"
        try:
            building.mkdir(parents=True)
            atomic_copy_file(Path(wav), building / "take.wav")
            atomic_write_json(building / "words.json", words)
            atomic_write_json(building / "item.json", {"matched": sorted({int(i) for i in marks})})
            os.replace(building, self.root / take_id)
        except BaseException:
            shutil.rmtree(building, ignore_errors=True)
            raise
        self.trim()
        return take_id

    def remark(self, take_id: str, marks: Sequence[int]) -> str:
        """Union new marks into a take, drop its embeddings and make it the newest; its new id."""
        from backend.storage import atomic_write_json

        take = self.load(take_id)
        (take.directory / CACHE_NAME).unlink(missing_ok=True)
        atomic_write_json(
            take.directory / "item.json", {"matched": sorted({*take.marks, *(int(i) for i in marks)})}
        )
        new_id = self._new_id()
        os.replace(take.directory, self.root / new_id)
        self.trim()
        return new_id

    def ids(self) -> List[str]:
        """Every take, oldest first."""
        try:
            names = [p.name for p in self.root.iterdir() if p.is_dir()]
        except OSError:
            return []
        return sorted(n for n in names if _ID.match(n))

    def pending(self) -> List[str]:
        """The takes without their embeddings, oldest first."""
        return [i for i in self.ids() if _read_cache(self.root / i) is None]

    def load(self, take_id: str) -> Take:
        """The take, or a ValueError when its files are not what ``add`` wrote.

        Keys an older build wrote beyond ``matched`` (its voice slot, the
        selection) are ignored.
        """
        if not _ID.match(take_id):
            raise ValueError(f"{take_id!r} is not a training take")
        directory = self.root / take_id
        try:
            meta = json.loads((directory / "item.json").read_text(encoding="utf-8"))
            marks = tuple(int(i) for i in meta["matched"])
        except (OSError, KeyError, TypeError, ValueError) as e:
            raise ValueError(f"training take {take_id} is unreadable: {e}") from e
        return Take(take_id, directory, marks, _read_cache(directory))

    def takes(self) -> List[Take]:
        """The readable takes, newest first."""
        out = []
        for take_id in reversed(self.ids()):
            try:
                out.append(self.load(take_id))
            except ValueError as e:
                logger.warning("voice feedback: %s", e)
        return out

    def find(self, words: Sequence[dict]) -> Optional[Take]:
        """The take that holds these words, if the owner has marked it."""
        wanted = take_hash(words)
        for take in self.takes():
            try:
                if take_hash(take.words()) == wanted:
                    return take
            except ValueError:
                continue
        return None

    def banks(self) -> Tuple[List[np.ndarray], List[np.ndarray]]:
        return _banks(self.takes())

    def status(self) -> dict:
        takes = self.takes()
        anchors, negatives = _banks(takes)
        return {
            "takes": len(takes),
            "takesKept": TRAINING_TAKES,
            "pending": sum(t.cache is None for t in takes),
            "ownerSec": round(sum(t.cache.learned.owner_sec for t in takes if t.cache), 1),
            "anchors": len(anchors),
            "negatives": len(negatives),
        }

    def save_cache(self, take_id: str, cache: Cache) -> None:
        directory = self.root / take_id
        building = directory / "embeddings.tmp"
        with open(building, "wb") as handle:
            np.savez(
                handle,
                model=va.MODEL_NAME,
                anchors=cache.anchors,
                negatives=cache.negatives,
                owner_sec=cache.learned.owner_sec,
                other_sec=cache.learned.other_sec,
            )
        os.replace(building, directory / CACHE_NAME)

    def remove(self, take_id: str) -> bool:
        """Delete one take; whether it was there."""
        if not _ID.match(take_id) or not (self.root / take_id).is_dir():
            return False
        shutil.rmtree(self.root / take_id, ignore_errors=True)
        return True

    def clear(self) -> None:
        for take_id in self.ids():
            self.remove(take_id)

    def trim(self) -> None:
        """Evict the oldest takes while the set is over its count or its disk budget.

        The newest take is never evicted; if it alone is over the disk budget it stays, and the log says so.
        """
        limit = TRAINING_DISK_MB * 1024 * 1024
        ids = self.ids()
        sizes = {}
        for take_id in ids:
            try:
                sizes[take_id] = (self.root / take_id / "take.wav").stat().st_size
            except OSError:
                sizes[take_id] = 0
        total = sum(sizes.values())
        while len(ids) > 1 and (len(ids) > TRAINING_TAKES or total > limit):
            oldest = ids.pop(0)
            total -= sizes[oldest]
            self.remove(oldest)
            logger.info("voice feedback: training take %s evicted (oldest)", oldest)
        if total > limit:
            logger.warning(
                "voice feedback: the newest training take alone is %.0f MB, over the %d MB budget; kept",
                total / (1024 * 1024),
                TRAINING_DISK_MB,
            )


@dataclass(frozen=True)
class Found:
    """The take a selection came from."""

    words: List[dict]
    #: Indices of the words the selection matched.
    marks: List[int]
    #: The recording's sidecar, when the take is not in the training set yet.
    sidecar: Optional[Path] = None
    #: The training take that already holds these words.
    training: Optional[str] = None


def find_take(selection: str, training: TrainingSet, sidecar_paths: Iterable[Path]) -> Optional[Found]:
    """Match the selection against the training takes, then the recordings' sidecars, newest first.

    A sidecar whose words a training take already holds is the same take and
    is skipped; sidecars are read only as far as the match needs.
    """
    pool: List[Found] = []
    seen = set()

    def candidates():
        for take in training.takes():
            try:
                words = take.words()
            except ValueError:
                continue
            seen.add(take_hash(words))
            pool.append(Found(words, [], training=take.id))
            yield words
        for path in sidecar_paths:
            words = read_sidecar(path)
            if not words or take_hash(words) in seen:
                continue
            pool.append(Found(words, [], sidecar=path))
            yield words

    match = match_selection(selection, candidates())
    return None if match is None else replace(pool[match[0]], marks=match[1])


# ---------------------------------------------------------------------- learning


def _read_pcm(wav: Path) -> bytes:
    """The take's PCM16 mono audio; whatever is wrong with the file is a ValueError (it never will be fine)."""
    try:
        with wave.open(str(wav), "rb") as handle:
            if (handle.getnchannels(), handle.getsampwidth(), handle.getframerate()) != (
                1,
                2,
                LIVE_SAMPLE_RATE_HZ,
            ):
                raise ValueError("the saved take is not 16 kHz mono PCM16")
            return handle.readframes(handle.getnframes())
    except (OSError, EOFError, wave.Error) as e:
        raise ValueError(f"the saved take cannot be read: {e}") from e


def learn(take: Take, embed: Optional[Callable[[np.ndarray], Optional[np.ndarray]]] = None) -> Cache:
    """What the take teaches: the marked words are the owner, the far-off rest is not."""
    embed = embed or va.shared_embedder()
    words = take.words()
    pcm = _read_pcm(take.wav)
    marked = set(take.marks)
    usable = [(i, w) for i, w in enumerate(words) if w.get("verdict") != "overlap"]
    _, _, owner, owner_sec = va.embed_spans([w for i, w in usable if i in marked], pcm, embed)
    if not owner:  # nothing of the owner was heard: nothing to judge the rest by
        return Cache(_rows([]), _rows([]), Learned())
    _, _, rest, rest_sec = va.embed_spans([w for i, w in usable if i not in marked], pcm, embed)
    anchors, rest_rows = _rows(owner), _rows(rest)
    far = _far(rest_rows, anchors)
    return Cache(
        anchors,
        rest_rows[far],
        Learned(sum(owner_sec), sum(s for s, ok in zip(rest_sec, far) if ok)),
    )


def drain(
    training: TrainingSet,
    embed: Optional[Callable[[np.ndarray], Optional[np.ndarray]]] = None,
) -> Optional[Learned]:
    """Process the pending takes, oldest first; what was learned in total, None when nothing ran.

    A take that can never be learned from (an unreadable file) is dropped; one
    that waits on the machine (the embedder missing offline, a cache that would
    not save) stays pending for the next drain, and the drain stops there. A
    take moved under the drain (marked again) is picked up under its new id.
    """
    total: Optional[Learned] = None
    while True:
        pending = training.pending()
        if not pending:
            return total
        take_id = pending[0]
        try:
            cache = learn(training.load(take_id), embed)
            training.save_cache(take_id, cache)
        except va.AttributionError as e:
            logger.warning("voice feedback: %s waits, %s", take_id, e)
            return total
        except FileNotFoundError:
            continue
        except OSError as e:
            # Nothing is unreadable here (see _read_pcm): the cache could not be saved.
            logger.warning("voice feedback: %s waits, its embeddings were not saved: %s", take_id, e)
            return total
        except Exception as e:  # noqa: BLE001 - a bad take must not block the ones behind it
            logger.warning("voice feedback: %s dropped, %s", take_id, e)
            training.remove(take_id)
            continue
        total = Learned(
            (total.owner_sec if total else 0.0) + cache.learned.owner_sec,
            (total.other_sec if total else 0.0) + cache.learned.other_sec,
        )
