"""Solo: whose words are these? Decided after transcription (docs/SOLO.md).

The take is transcribed whole, other voices included. Every stretch of words
is then embedded with CAM++ (3D-Speaker, English VoxCeleb, 512-d) and the
stretches are clustered together with the owner's anchor embeddings; whatever
clusters with an anchor is the owner, the rest is dropped from the transcript.

Two models: CAM++ says whose voice a stretch is; pyannote segmentation says
where two people talk at once, and those words leave the transcript whoever
said them. Pure of the app: bytes and word lists in, a keep mask out. The one
thing that touches the disk or the network is ``ensure_model``.
"""

from __future__ import annotations

import hashlib
import logging
import os
import tarfile
import threading
from dataclasses import dataclass, field, replace
from pathlib import Path
from typing import Callable, Dict, FrozenSet, List, Optional, Sequence, Tuple

import numpy as np

from backend.audio_constants import LIVE_SAMPLE_RATE_HZ

logger = logging.getLogger(__name__)

MODEL_NAME = "cam_en_vox"
_RELEASES = "https://github.com/k2-fsa/sherpa-onnx/releases/download/"


@dataclass(frozen=True)
class ModelSpec:
    """One ONNX file the app fetches on first need, and how to verify it."""

    file: str
    url: str
    bytes: int
    sha256: str
    #: Set when ``url`` is a ``.tar.bz2`` holding the file as ``member``; the
    #: archive is verified too, and only that one member is extracted.
    archive_bytes: int = 0
    archive_sha256: str = ""
    member: str = ""


EMBEDDER = ModelSpec(
    file="3dspeaker_speech_campplus_sv_en_voxceleb_16k.onnx",
    url=_RELEASES
    + "speaker-recongition-models/3dspeaker_speech_campplus_sv_en_voxceleb_16k.onnx",
    bytes=29_596_979,
    sha256="98daf9bcf1c8abf3db374fec4c27a5eda7c58705bb3f180d057b085a72a88bb5",
)
#: pyannote segmentation-3.0, the sherpa-onnx ONNX export (MIT): who speaks in
#: each 17 ms frame of a 10 s window, up to two at once.
SEGMENTER = ModelSpec(
    file="pyannote_segmentation_3_0.onnx",
    url=_RELEASES
    + "speaker-segmentation-models/sherpa-onnx-pyannote-segmentation-3-0.tar.bz2",
    bytes=5_992_913,
    sha256="220ad67ca923bef2fa91f2390c786097bf305bceb5e261d4af67b38e938e1079",
    archive_bytes=6_958_444,
    archive_sha256="24615ee884c897d9d2ba09bb4d30da6bb1b15e685065962db5b02e76e4996488",
    member="sherpa-onnx-pyannote-segmentation-3-0/model.onnx",
)
EMBED_DIM = 512
THREADS = 4

#: Words closer than this and not past ``SPAN_MAX_SEC`` share one embedding.
SPAN_GAP_SEC = 0.4
SPAN_MAX_SEC = 4.0
#: A shorter span is widened to this around its centre; one with less audio
#: than ``SPAN_MIN_AUDIO_SEC`` (a take's edge) is not embedded, and its words
#: follow the nearest span's label.
SPAN_WIDEN_SEC = 0.6
SPAN_MIN_AUDIO_SEC = 0.2

#: Average-linkage cosine distance above which two clusters stay apart. Measured
#: on the eval set: 0.7 leaked about 1% of the other speaker's words and kept
#: about 99% of the owner's clear words on takes of 60 s or more; 0.6 cut the
#: owner's recall and 0.8 merged the speakers. The threshold is brittle, so it
#: moves only with a new measurement.
CLUSTER_DISTANCE = 0.7

#: The stop's wait for a Solo pass, announced to the renderer before it runs:
#: 309 s of take took 3.8 s wall / 14.6 s CPU (4 threads, idle i7-13650HX),
#: so CPU time per audio second bounds a busy machine; plus a fixed part for
#: loading the session and the drain/recovery already in front of it.
BUDGET_SEC_PER_AUDIO_SEC = 0.05
BUDGET_FIXED_SEC = 15.0

#: Overlap, measured on long takes (docs/SOLO.md section 6): a frame is overlap
#: from this probability up, regions are padded, and a word touching one is
#: dropped, the owner's own included.
OVERLAP_PROB = 0.3
OVERLAP_PAD_SEC = 0.2
#: The segmenter reads 10 s windows every 5 s and answers 589 frames of 270
#: samples each (the first frame's receptive field centres on sample 495).
SEG_WINDOW = 160_000
SEG_HOP = 80_000
SEG_STEP = 270
SEG_CENTRE = 495
SEG_BATCH = 8

_FRAME = 400  # 25 ms at 16 kHz
_SHIFT = 160  # 10 ms
_FFT = 512
_MELS = 80
_MEL_LOW_HZ = 20.0
_PREEMPHASIS = 0.97
_LOG_FLOOR = float(np.finfo(np.float32).eps)


class AttributionError(RuntimeError):
    """The model is missing, corrupt or cannot run; the caller keeps the take."""


# ------------------------------------------------------------------ model file


def model_path(spec: ModelSpec) -> Path:
    from backend.config import DATA_DIR

    return Path(DATA_DIR) / "models" / spec.file


def _intact(path: Path, size: int, sha256: str) -> bool:
    try:
        if path.stat().st_size != size:
            return False
        digest = hashlib.sha256()
        with path.open("rb") as handle:
            for block in iter(lambda: handle.read(1 << 20), b""):
                digest.update(block)
    except OSError:
        return False
    return digest.hexdigest() == sha256


def _extract_member(archive: Path, spec: ModelSpec, dest: Path) -> None:
    """Copy the one wanted member out; no other name in the archive is ever used as a path."""
    with tarfile.open(archive, "r:bz2") as tar:
        member = tar.getmember(spec.member)
        source = tar.extractfile(member) if member.isfile() and member.size == spec.bytes else None
        if source is None:
            raise AttributionError(f"{spec.member} is not the expected file in the archive")
        with source, dest.open("wb") as handle:
            for block in iter(lambda: source.read(1 << 20), b""):
                handle.write(block)


def ensure_model(spec: ModelSpec, path: Optional[Path] = None) -> Path:
    """The verified weights, downloaded on first need through the app's HTTP helper."""
    target = Path(path) if path is not None else model_path(spec)
    if _intact(target, spec.bytes, spec.sha256):
        return target
    from backend.http_retry import request_with_retry

    logger.info("solo: downloading %s (%d bytes)", spec.file, spec.archive_bytes or spec.bytes)
    target.parent.mkdir(parents=True, exist_ok=True)
    download = target.with_name(target.name + ".part")
    extracted = target.with_name(target.name + ".extracted")
    try:
        response = request_with_retry("GET", spec.url, stream=True, timeout=(10.0, 60.0))
        try:
            response.raise_for_status()
            with download.open("wb") as handle:
                for block in response.iter_content(1 << 20):
                    handle.write(block)
        finally:
            response.close()
        wanted = (spec.archive_bytes, spec.archive_sha256) if spec.member else (spec.bytes, spec.sha256)
        if not _intact(download, *wanted):
            raise AttributionError(
                f"the downloaded {spec.file} is not the expected file "
                f"(size {wanted[0]}, sha256 {wanted[1]}); refusing it"
            )
        if spec.member:
            _extract_member(download, spec, extracted)
            if not _intact(extracted, spec.bytes, spec.sha256):
                raise AttributionError(f"{spec.file} unpacked to the wrong bytes; refusing it")
            os.replace(extracted, target)
        else:
            os.replace(download, target)
    except AttributionError:
        raise
    except Exception as e:
        raise AttributionError(f"could not download {spec.file}: {e}") from e
    finally:
        download.unlink(missing_ok=True)
        extracted.unlink(missing_ok=True)
    return target


# --------------------------------------------------------------------- front end


def _mel_bank() -> np.ndarray:
    """Kaldi's triangles: evenly spaced in mel, read on the FFT's own grid."""
    mel = lambda f: 1127.0 * np.log1p(np.asarray(f, dtype=np.float64) / 700.0)  # noqa: E731
    low, high = float(mel(_MEL_LOW_HZ)), float(mel(LIVE_SAMPLE_RATE_HZ / 2.0))
    delta = (high - low) / (_MELS + 1)
    grid = mel(np.arange(_FFT // 2 + 1) * LIVE_SAMPLE_RATE_HZ / _FFT)
    left = low + delta * np.arange(_MELS)[:, None]
    centre, right = left + delta, left + 2 * delta
    bank = np.minimum((grid - left) / (centre - left), (right - grid) / (right - centre))
    return np.clip(bank, 0.0, None).astype(np.float32)


_BANK = _mel_bank()
# Kaldi's "povey" window: a Hann (not periodic) raised to 0.85.
_WINDOW = ((0.5 - 0.5 * np.cos(2.0 * np.pi * np.arange(_FRAME) / (_FRAME - 1))) ** 0.85).astype(
    np.float32
)


def fbank80(samples: np.ndarray) -> np.ndarray:
    """Kaldi fbank of int16-range samples: (frames, 80), per-utterance mean removed.

    Dither 0, snip edges, DC offset removed and 0.97 pre-emphasis per frame,
    power spectrum at 512, natural log: what the model was trained on.
    """
    x = np.asarray(samples, dtype=np.float32)
    if x.size < _FRAME:
        return np.empty((0, _MELS), dtype=np.float32)
    count = 1 + (x.size - _FRAME) // _SHIFT
    frames = x[np.arange(count)[:, None] * _SHIFT + np.arange(_FRAME)]
    frames = frames - frames.mean(axis=1, keepdims=True)
    previous = np.concatenate([frames[:, :1], frames[:, :-1]], axis=1)
    frames = (frames - _PREEMPHASIS * previous) * _WINDOW
    power = np.abs(np.fft.rfft(frames, n=_FFT, axis=1)) ** 2
    feats = np.log(np.maximum(power @ _BANK.T, _LOG_FLOOR))
    return (feats - feats.mean(axis=0, keepdims=True)).astype(np.float32)


def _open_session(path: Path):
    """One CPU ONNX session, or the reason it could not be had."""
    try:
        import onnxruntime as ort

        options = ort.SessionOptions()
        options.intra_op_num_threads = THREADS
        options.inter_op_num_threads = 1
        return ort.InferenceSession(str(path), options, providers=["CPUExecutionProvider"])
    except Exception as e:
        raise AttributionError(f"could not load {Path(path).name}: {e}") from e


class Embedder:
    """One ONNX session: int16-range samples in, an L2-normalised vector out."""

    def __init__(self, path: Path) -> None:
        self._session = _open_session(path)
        self._lock = threading.Lock()

    def __call__(self, samples: np.ndarray) -> Optional[np.ndarray]:
        feats = fbank80(samples)
        if feats.shape[0] == 0:
            return None
        with self._lock:
            out = self._session.run(None, {"x": feats[None]})[0]
        vector = np.asarray(out, dtype=np.float32).reshape(-1)
        norm = float(np.linalg.norm(vector))
        if not np.isfinite(norm) or norm == 0.0:
            return None
        return vector / norm


class Segmenter:
    """The overlap detector's ONNX session: windows ``(N, 1, 160000)`` in, log-softmax out."""

    def __init__(self, path: Path) -> None:
        self._session = _open_session(path)
        self._lock = threading.Lock()

    def __call__(self, windows: np.ndarray) -> np.ndarray:
        with self._lock:
            return np.asarray(self._session.run(None, {"x": windows})[0], dtype=np.float32)


_shared: Dict[str, object] = {}
_shared_lock = threading.Lock()


def _shared_session(spec: ModelSpec, cls):
    """The app's one session of a model, loaded (and the weights fetched) on first use."""
    with _shared_lock:
        if spec.file not in _shared:
            _shared[spec.file] = cls(ensure_model(spec))
        return _shared[spec.file]


def shared_embedder() -> Embedder:
    return _shared_session(EMBEDDER, Embedder)


def shared_segmenter() -> Segmenter:
    return _shared_session(SEGMENTER, Segmenter)


def pcm_samples(pcm: bytes) -> np.ndarray:
    """PCM16LE mono bytes as the int16-range floats the front end expects."""
    usable = len(pcm) - (len(pcm) % 2)
    return np.frombuffer(bytes(pcm[:usable]), dtype="<i2").astype(np.float32)


# -------------------------------------------------------------------- attribution


@dataclass(frozen=True)
class Attribution:
    #: One flag per input word, in input order: the owner said it.
    keep: List[bool]
    #: One flag per word: it touched overlapped speech and was dropped for that
    #: (``keep`` is False there too). Empty when no detector ran.
    overlap: List[bool] = field(default_factory=list)
    #: The detector failed: the take was attributed without dropping overlap.
    overlap_failed: bool = False


def _spans(words: Sequence[dict]) -> List[List[int]]:
    """Word indexes grouped into spans by the gap and length rule."""
    order = sorted(range(len(words)), key=lambda i: (words[i]["start"], words[i]["end"]))
    spans: List[List[int]] = []
    start = end = 0.0
    for i in order:
        w = words[i]
        if spans and w["start"] - end <= SPAN_GAP_SEC and max(end, w["end"]) - start <= SPAN_MAX_SEC:
            spans[-1].append(i)
            end = max(end, w["end"])
        else:
            spans.append([i])
            start, end = w["start"], w["end"]
    return spans


def owner_clusters(
    vectors: np.ndarray, anchors: np.ndarray, negatives: Optional[np.ndarray] = None
) -> np.ndarray:
    """Which rows of ``vectors`` are the owner's: average linkage, cosine.

    The anchors and the owner's rejected voices (``negatives``) are extra items
    in the clustering. A cluster is the owner's when it holds more anchors than
    negatives, so a stranger the owner rejected in this room outvotes a lone
    anchor that strayed next to it. Rows, anchors and negatives are unit vectors.
    """
    if negatives is None or not len(negatives):
        negatives = np.empty((0, vectors.shape[1]), dtype=vectors.dtype)
    items = np.vstack([vectors, anchors, negatives])
    n = len(items)
    dist = 1.0 - items @ items.T
    np.fill_diagonal(dist, np.inf)
    size = np.ones(n)
    label = np.arange(n)
    # Each row's nearest neighbour is cached, so a merge rescans only the rows
    # it touched: O(n^2) rather than a full-matrix search per merge (O(n^3)),
    # which a multi-hour take would feel.
    nearest = dist.argmin(axis=1)
    for _ in range(n - 1):
        i = int(np.argmin(dist[np.arange(n), nearest]))
        j = int(nearest[i])
        if dist[i, j] > CLUSTER_DISTANCE:
            break
        merged = (size[i] * dist[i] + size[j] * dist[j]) / (size[i] + size[j])
        dist[i, :] = dist[:, i] = merged
        dist[i, i] = np.inf
        dist[j, :] = dist[:, j] = np.inf
        size[i] += size[j]
        label[label == j] = i
        stale = (nearest == i) | (nearest == j)
        stale[[i, j]] = True
        nearest[stale] = dist[stale].argmin(axis=1)
        closer = merged < dist[np.arange(n), nearest]
        nearest[closer] = i
    first, last = len(vectors), len(vectors) + len(anchors)
    votes = np.bincount(label[first:last], minlength=n) - np.bincount(label[last:], minlength=n)
    return votes[label[:first]] > 0


def _centre(words: Sequence[dict], span: Sequence[int]) -> float:
    return float(np.mean([(words[i]["start"] + words[i]["end"]) / 2.0 for i in span]))


def embed_spans(
    words: Sequence[dict],
    pcm: bytes,
    embed: Callable[[np.ndarray], Optional[np.ndarray]],
    skip: FrozenSet[int] = frozenset(),
) -> Tuple[List[List[int]], Dict[int, int], List[np.ndarray], List[float]]:
    """``(spans, span index -> row, vectors, audio seconds per row)`` by the span rules.

    A span holding a word in ``skip`` is not embedded, and neither is one with
    too little audio; the caller decides what their words follow.
    """
    samples = pcm_samples(pcm)
    rate = float(LIVE_SAMPLE_RATE_HZ)
    spans = _spans(words)
    row_of: Dict[int, int] = {}
    vectors: List[np.ndarray] = []
    audio_sec: List[float] = []
    for index, span in enumerate(spans):
        if skip.intersection(span):
            continue
        start = min(words[i]["start"] for i in span)
        end = max(words[i]["end"] for i in span)
        if end - start < SPAN_WIDEN_SEC:
            centre = (start + end) / 2.0
            start, end = centre - SPAN_WIDEN_SEC / 2.0, centre + SPAN_WIDEN_SEC / 2.0
        first, last = max(0, int(start * rate)), min(len(samples), int(end * rate))
        if (last - first) / rate < SPAN_MIN_AUDIO_SEC:
            continue
        vector = embed(samples[first:last])
        if vector is not None:
            row_of[index] = len(vectors)
            vectors.append(vector)
            audio_sec.append((last - first) / rate)
    return spans, row_of, vectors, audio_sec


def attribute(
    words: Sequence[dict],
    pcm: bytes,
    anchors: Sequence[np.ndarray],
    embed: Optional[Callable[[np.ndarray], Optional[np.ndarray]]] = None,
    negatives: Sequence[np.ndarray] = (),
    overlap: Sequence[Tuple[float, float]] = (),
) -> Attribution:
    """Which of ``words`` (``{word, start, end}`` on the take's clock) the owner said.

    ``pcm`` is the take's PCM16 mono audio. ``embed`` defaults to the app's
    CAM++ session. ``overlap`` is the take's overlapped regions in seconds: a
    word touching one is dropped whoever said it, and its span is left out of
    the clustering. Without anchors no word can be attributed, so every word
    but the overlapped ones is kept; when nothing can be embedded likewise: the
    owner never loses a word to a guess.
    """
    hit = [any(w["start"] < end and w["end"] > start for start, end in overlap) for w in words]

    keep = [True] * len(words)
    if len(anchors):
        spans, row_of, vectors, _ = embed_spans(
            words, pcm, embed or shared_embedder(), frozenset(i for i, h in enumerate(hit) if h)
        )
    else:
        vectors = []
    if vectors:
        matrix = np.vstack(vectors)
        anchor_matrix = np.vstack([np.asarray(a, dtype=np.float32) for a in anchors])
        negative_matrix = (
            np.vstack([np.asarray(n, dtype=np.float32) for n in negatives]) if len(negatives) else None
        )
        owner = owner_clusters(matrix, anchor_matrix, negative_matrix)

        rows = list(row_of)
        row_centres = np.array([_centre(words, spans[k]) for k in rows])
        for index, span in enumerate(spans):
            row = row_of.get(index)
            if row is None:  # too little audio, or overlap: follow the nearest span
                row = row_of[rows[int(np.argmin(np.abs(row_centres - _centre(words, span))))]]
            for i in span:
                keep[i] = bool(owner[row])
    keep = [k and not h for k, h in zip(keep, hit)]
    return Attribution(keep, hit if overlap else [])


def judge(
    words: Sequence[dict],
    pcm: bytes,
    anchors: Sequence[np.ndarray],
    negatives: Sequence[np.ndarray] = (),
) -> Attribution:
    """``attribute`` plus the overlap drop. A detector that cannot run costs only the drop."""
    try:
        regions, failed = overlap_regions(pcm), False
    except Exception as e:  # noqa: BLE001 - the take is still attributed
        logger.warning("solo: overlap detector failed, overlap kept: %s", e)
        regions, failed = [], True
    result = attribute(words, pcm, anchors, negatives=negatives, overlap=regions)
    return replace(result, overlap_failed=failed)


# ------------------------------------------------------------------------ overlap


def _overlap_prob(logp: np.ndarray) -> np.ndarray:
    """``(N, frames, 7)`` log-softmax -> ``(N, frames)``: two voices at once (classes 4-6)."""
    return np.exp(logp[..., 4:7]).sum(axis=-1)


def overlap_regions_from(
    prob: np.ndarray, starts: Sequence[int], n_samples: int
) -> List[Tuple[float, float]]:
    """Padded regions, in seconds, where the windows' mean overlap probability is high.

    ``prob[k]`` is window k's per-frame probability, the window starting at
    sample ``starts[k]``; a frame covered by several windows is their mean.
    """
    frames = int(np.ceil(n_samples / SEG_STEP)) + 1
    total, count = np.zeros(frames), np.zeros(frames)
    for window, start in zip(prob, starts):
        first = int(round(start / SEG_STEP))
        part = window[: max(0, frames - first)]
        total[first:first + len(part)] += part
        count[first:first + len(part)] += 1
    mean = total / np.maximum(count, 1)
    edges = np.diff(np.concatenate([[0], (mean >= OVERLAP_PROB).astype(int), [0]]))
    rate = float(LIVE_SAMPLE_RATE_HZ)
    half = SEG_STEP / 2.0
    regions: List[List[float]] = []
    for lo, hi in zip(np.flatnonzero(edges == 1), np.flatnonzero(edges == -1)):
        begin = (lo * SEG_STEP + SEG_CENTRE - half) / rate - OVERLAP_PAD_SEC
        end = ((hi - 1) * SEG_STEP + SEG_CENTRE + half) / rate + OVERLAP_PAD_SEC
        if regions and begin <= regions[-1][1]:
            regions[-1][1] = max(regions[-1][1], end)
        else:
            regions.append([begin, end])
    return [(max(0.0, float(a)), float(b)) for a, b in regions]


def overlap_regions(
    pcm: bytes, segment: Optional[Callable[[np.ndarray], np.ndarray]] = None
) -> List[Tuple[float, float]]:
    """Where two people speak at once in a take (seconds). Raises when the detector cannot run."""
    samples = pcm_samples(pcm) / 32768.0
    if not samples.size:
        return []
    segment = segment or shared_segmenter()
    starts = list(range(0, max(1, len(samples) - SEG_WINDOW + 1), SEG_HOP))
    if starts[-1] + SEG_WINDOW < len(samples):
        starts.append(starts[-1] + SEG_HOP)  # the padded last window
    padded = np.concatenate([samples, np.zeros(starts[-1] + SEG_WINDOW - len(samples))])
    prob = []
    for i in range(0, len(starts), SEG_BATCH):
        batch = np.stack([padded[s:s + SEG_WINDOW] for s in starts[i:i + SEG_BATCH]])
        prob.extend(_overlap_prob(segment(batch[:, None, :].astype(np.float32))))
    return overlap_regions_from(np.asarray(prob), starts, len(samples))
