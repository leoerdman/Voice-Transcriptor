"""Target-speaker extraction: the owner's voice out of the room, live.

PS4 (Ning et al. 2026, Apache-2.0, huggingface.co/TaurenMountain/PS4) is a BSRNN
conditioned on a 192-dim ECAPA embedding of an enrolment clip. It ships as two
ONNX graphs built by ``backend/tools/export_tse_onnx.py``; STFT and log-mel run
here in numpy, so the backend needs only numpy and onnxruntime.

Streaming: the separator is bidirectional, so every ``BLOCK_MS`` of output is cut
from a run over ``LEFT_MS`` of history + the block + ``RIGHT_MS`` of lookahead
(the delay). Bytes in == bytes out, same order. Without an embedding the stream
passes untouched, so the owner can press "That is me" on a live take.
"""

from __future__ import annotations

import math
import threading
from collections import deque
from concurrent.futures import ThreadPoolExecutor
from functools import lru_cache
from pathlib import Path
from typing import List, Optional

import numpy as np

from backend.audio_constants import LIVE_SAMPLE_RATE_HZ

RATE = LIVE_SAMPLE_RATE_HZ
N_FFT = 512
HOP = 128
N_MELS = 80
_FRAME = 320  # 20 ms

ENCODER_FILE = "tse_ps4_encoder.onnx"
SEPARATOR_FILE = "tse_ps4_separator.onnx"

#: Separator cost is ~0.8 s of CPU-time per second of audio it is run on (ORT, 4 threads, i7-13650HX
#: shared with other work), linear in length, so every second of context is paid again per block.
#: 2 s blocks keep the context share at 1.75x; block + RIGHT_MS is the 2.5 s latency budget.
BLOCK_MS = 2000
#: SI-SDR of a +6 dB overlap was 0.00 / -0.38 / -0.01 dB for 1000+2000+1000 / 500+1500+500 / 1000+2000+500 ms
#: (left+block+right), i.e. context barely matters; with none, Leo at the mic was kept 5 dB louder (-15 vs -20 dB).
LEFT_MS = 1000
RIGHT_MS = 500
#: Block runs in parallel, one onnxruntime session each (a shared one serialises them). 40 s of speech took
#: 1.4x real time with 1 worker (4 threads, 40% background load), 1.6x with 3 workers x 3 threads while
#: the machine was ~80% busy (3.8x with 1 worker then): the stream keeps up only if the cores are free.
WORKERS = 3
#: A block whose voiced frames come out this far below the input is not the owner. Owner blocks measured
#: +2 dB (median); Leo at the mic -14 to -21 dB; Leo in the room is the model's failure mode and sits
#: anywhere from -21 to +2 dB, so no threshold removes him; -10 never cut owner speech more than -6 did.
RESIDUE_DB = -10.0
#: A run whose input is quieter than this carries nothing to extract.
SILENCE_DBFS = -60.0


def model_dir() -> Path:
    """Where the app keeps the ONNX files it ships beside itself."""
    return Path(__file__).resolve().parent.parent / "models"


def models_present(directory: Optional[Path] = None) -> bool:
    base = Path(directory) if directory is not None else model_dir()
    return (base / ENCODER_FILE).is_file() and (base / SEPARATOR_FILE).is_file()


# ---------------------------------------------------------------- front end


def _periodic(kind: str, n: int) -> np.ndarray:
    """torch.hann_window / torch.hamming_window with periodic=True."""
    k = np.arange(n, dtype=np.float64)
    if kind == "hann":
        w = 0.5 - 0.5 * np.cos(2.0 * np.pi * k / n)
    else:
        w = 0.54 - 0.46 * np.cos(2.0 * np.pi * k / n)
    return w.astype(np.float32)


def _frames(x: np.ndarray, window: np.ndarray) -> np.ndarray:
    """torch.stft framing with center=True and reflect padding."""
    pad = N_FFT // 2
    if x.size <= pad:
        # reflect needs more samples than the pad; such audio is too short to
        # carry a voice, and zero padding keeps the shapes the callers expect.
        padded = np.pad(x, (pad, pad))
    else:
        padded = np.pad(x, (pad, pad), mode="reflect")
    count = 1 + (padded.size - N_FFT) // HOP
    idx = np.arange(N_FFT)[None, :] + HOP * np.arange(count)[:, None]
    return padded[idx] * window


def stft(x: np.ndarray) -> np.ndarray:
    """(T,) float -> (2, 257, F) real/imag, as torch.stft(..., hann, center)."""
    spec = np.fft.rfft(_frames(np.asarray(x, dtype=np.float32), _periodic("hann", N_FFT)), axis=1)
    return np.stack([spec.real.T, spec.imag.T]).astype(np.float32)


def istft(spec: np.ndarray, length: int) -> np.ndarray:
    """(2, 257, F) -> (length,) float, as torch.istft(..., hann, center)."""
    window = _periodic("hann", N_FFT)
    frames = np.fft.irfft(spec[0].T + 1j * spec[1].T, n=N_FFT, axis=1) * window
    count = frames.shape[0]
    total = N_FFT + HOP * (count - 1)
    out = np.zeros(total, dtype=np.float64)
    norm = np.zeros(total, dtype=np.float64)
    sq = window.astype(np.float64) ** 2
    for i in range(count):
        out[i * HOP : i * HOP + N_FFT] += frames[i]
        norm[i * HOP : i * HOP + N_FFT] += sq
    out = np.where(norm > 1e-11, out / np.maximum(norm, 1e-11), 0.0)
    start = N_FFT // 2
    out = out[start : start + length]
    if out.size < length:
        out = np.pad(out, (0, length - out.size))
    return out.astype(np.float32)


@lru_cache(maxsize=1)
def _mel_bank() -> np.ndarray:
    """torchaudio.functional.melscale_fbanks(257, 20, 8000, 80, 16000), htk."""
    freqs = np.linspace(0.0, RATE // 2, N_FFT // 2 + 1)
    hz2mel = lambda f: 2595.0 * np.log10(1.0 + np.asarray(f) / 700.0)  # noqa: E731
    mel2hz = lambda m: 700.0 * (10.0 ** (np.asarray(m) / 2595.0) - 1.0)  # noqa: E731
    points = mel2hz(np.linspace(hz2mel(20.0), hz2mel(RATE / 2.0), N_MELS + 2))
    diff = points[1:] - points[:-1]
    slopes = points[None, :] - freqs[:, None]
    down = -slopes[:, :-2] / diff[:-1]
    up = slopes[:, 2:] / diff[1:]
    return np.maximum(0.0, np.minimum(down, up)).astype(np.float32)  # (257, 80)


def encoder_features(x: np.ndarray) -> np.ndarray:
    """The encoder's own input: pre-emphasis, hamming log-mel, mean removed.

    (T,) float -> (frames, 80), as PS4's ``preEmphasis`` + ``MelSpectrogram``.
    """
    x = np.asarray(x, dtype=np.float32)
    if x.size < 2:
        return np.empty((0, N_MELS), dtype=np.float32)
    shifted = np.concatenate([[x[1]], x[:-1]])  # reflect pad (1, 0)
    y = x - 0.97 * shifted
    spec = np.fft.rfft(_frames(y, _periodic("hamming", N_FFT)), axis=1)
    power = (spec.real**2 + spec.imag**2).astype(np.float32)
    feats = np.log(power @ _mel_bank() + 1e-8)
    feats -= feats.mean(axis=0, keepdims=True)
    return feats.astype(np.float32)


def pcm_to_float(pcm: bytes) -> np.ndarray:
    usable = len(pcm) - (len(pcm) % 2)
    return np.frombuffer(bytes(pcm[:usable]), dtype="<i2").astype(np.float32) / 32768.0


def float_to_pcm(x: np.ndarray) -> bytes:
    return (np.clip(x, -1.0, 1.0) * 32767.0).round().astype("<i2").tobytes()


def _db(x: np.ndarray) -> float:
    return 10.0 * math.log10(float(np.mean(np.square(x, dtype=np.float64))) + 1e-12) if x.size else -120.0


def _kept_db(mixture: np.ndarray, block: np.ndarray, voiced: np.ndarray) -> float:
    """Energy of ``block`` against ``mixture`` over the voiced frames, in dB."""
    keep = lambda x: x[: voiced.size * _FRAME].reshape(-1, _FRAME)[voiced]  # noqa: E731
    return _db(keep(block)) - _db(keep(mixture))


# ---------------------------------------------------------------- the nets


def _session(path: Path, threads: int):
    import onnxruntime as ort

    options = ort.SessionOptions()
    options.intra_op_num_threads = max(1, int(threads))
    options.inter_op_num_threads = 1
    options.log_severity_level = 3
    return ort.InferenceSession(str(path), options, providers=["CPUExecutionProvider"])


class TargetSpeakerModel:
    """The two ONNX graphs, loaded on first use and dropped by ``close``."""

    def __init__(self, directory: Optional[Path] = None, *, threads: int = 4) -> None:
        self._dir = Path(directory) if directory is not None else model_dir()
        self._threads = threads
        self._encoder = None
        self._local = threading.local()  # one separator session per thread: sharing one serialises the runs

    def close(self) -> None:
        self._encoder = None
        self._local = threading.local()

    def embed(self, audio: np.ndarray) -> Optional[np.ndarray]:
        """Owner audio (float, 16 kHz) -> the 192-dim voiceprint PS4 is conditioned on.

        The audio is peak-normalised first, as the model was trained.
        """
        x = np.asarray(audio, dtype=np.float32)
        peak = float(np.abs(x).max()) if x.size else 0.0
        if peak <= 0.0 or x.size < RATE:
            return None
        feats = encoder_features(x / peak)
        if self._encoder is None:
            self._encoder = _session(self._dir / ENCODER_FILE, self._threads)
        out = self._encoder.run(None, {"feats": feats[None]})[0][0]
        vector = np.asarray(out, dtype=np.float32)
        return vector if np.all(np.isfinite(vector)) else None

    def extract(self, mixture: np.ndarray, embedding: np.ndarray) -> np.ndarray:
        """Mixture (float) -> the owner's part of it, same length and scale."""
        x = np.asarray(mixture, dtype=np.float32)
        if x.size == 0:
            return x
        peak = float(np.abs(x).max())
        if peak <= 0.0:
            return np.zeros_like(x)
        if getattr(self._local, "separator", None) is None:
            self._local.separator = _session(self._dir / SEPARATOR_FILE, self._threads)
        spec = stft(x / peak)
        est = self._local.separator.run(
            None,
            {"spec": spec[None], "embedding": np.asarray(embedding, dtype=np.float32)[None]},
        )[0][0]
        return istft(est, x.size) * peak


# ---------------------------------------------------------------- streaming


def _ms(ms: int) -> int:
    return int(ms) * RATE // 1000


def _voiced(x: np.ndarray) -> np.ndarray:
    """Per 20 ms frame: is there more than -50 dBFS in it?"""
    n = x.size // _FRAME
    energy = np.mean(np.square(x[: n * _FRAME].reshape(n, _FRAME), dtype=np.float64), axis=1)
    return 10.0 * np.log10(energy + 1e-12) > -50.0


class VoiceExtractor:
    """The owner's voice out of a live stream; every byte in is a byte out, in order."""

    def __init__(
        self,
        model: TargetSpeakerModel,
        embedding: Optional[np.ndarray],
        *,
        block_ms: int = BLOCK_MS,
        left_ms: int = LEFT_MS,
        right_ms: int = RIGHT_MS,
        residue_db: float = RESIDUE_DB,
        workers: int = WORKERS,
    ) -> None:
        self._model = model
        self._embedding = None if embedding is None else np.asarray(embedding, dtype=np.float32)
        self._block, self._left, self._right = _ms(block_ms), _ms(left_ms), _ms(right_ms)
        self._residue_db = float(residue_db)
        self._input = np.zeros(0, dtype=np.float32)  # from the oldest sample still needed as left context
        self._start = 0  # absolute index of self._input[0]
        self._emitted = 0  # absolute index of the next output sample
        self._odd = b""
        self._jobs: deque = deque()
        self._pool = ThreadPoolExecutor(workers)
        self._withheld_bytes = 0
        self._state = "idle"
        self._recent = bytearray()

    @property
    def state(self) -> str:
        return self._state

    @property
    def withheld_bytes(self) -> int:
        """Bytes of voiced input that left as silence: somebody else's speech."""
        return self._withheld_bytes

    @property
    def has_owner(self) -> bool:
        return self._embedding is not None

    def heard_seconds(self) -> float:
        return len(self._recent) / float(RATE * 2)

    def recent_audio(self, seconds: float) -> bytes:
        keep = int(max(0.0, seconds) * RATE) * 2
        return bytes(self._recent[-keep:]) if keep > 0 else b""

    def claim_audio(self, seconds: float) -> bytes:
        """The loudest ``seconds`` of the last 30 s: where the owner just spoke, not the room after."""
        keep = int(max(0.0, seconds) * RATE) * 2
        scan = bytes(self._recent[-30 * RATE * 2 :])
        frame = RATE // 2
        x = np.frombuffer(scan, dtype="<i2").astype(np.float64)
        count, window = x.size // frame, max(1, keep // 2 // frame)
        if keep <= 0 or len(scan) <= keep or count <= window:
            return scan[-keep:] if keep > 0 else b""
        energy = np.square(x[: count * frame]).reshape(count, frame).sum(axis=1)
        first = int(np.argmax(np.convolve(energy, np.ones(window), mode="valid"))) * frame * 2
        return scan[first : first + keep]

    def embed(self, pcm: bytes) -> Optional[np.ndarray]:
        """The voiceprint of a press (PCM16LE), to hand back to ``claim``."""
        return self._model.embed(pcm_to_float(pcm))

    def claim(self, embedding: np.ndarray) -> None:
        """The owner said "that is me": extract that voice from here on."""
        self._embedding = np.asarray(embedding, dtype=np.float32)

    def feed(self, data: bytes) -> List[bytes]:
        data = self._odd + data
        cut = len(data) - len(data) % 2
        self._odd, data = data[cut:], data[:cut]
        self._recent += data
        del self._recent[: max(0, len(self._recent) - 120 * RATE * 2)]
        self._input = np.concatenate([self._input, pcm_to_float(data)])
        if self._embedding is None:  # nobody enrolled yet: the stream passes, its history kept as context
            self._emitted = self._start + self._input.size
            drop = max(0, self._emitted - self._left - self._start)
            self._input, self._start = self._input[drop:], self._start + drop
            return [data] if data else []
        while self._start + self._input.size >= self._emitted + self._block + self._right:
            self._submit(self._block)
        return self._collect(wait=False)

    def flush(self) -> List[bytes]:
        """Everything still held, extracted with the context there is."""
        while self._emitted < self._start + self._input.size:
            self._submit(min(self._block, self._start + self._input.size - self._emitted))
        out = self._collect(wait=True) + [self._odd]
        self._odd = b""
        return [b for b in out if b]

    def _submit(self, size: int) -> None:
        """Start one block's run; blocks overlap in time, and leave in order."""
        lo = max(self._start, self._emitted - self._left)
        segment = self._input[lo - self._start : self._emitted + size + self._right - self._start]
        at = self._emitted - lo
        job = None
        if self._embedding is not None and _db(segment) >= SILENCE_DBFS:
            job = self._pool.submit(self._model.extract, segment, self._embedding)
        self._jobs.append((job, segment, at, size))
        self._emitted += size
        drop = max(0, self._emitted - self._left - self._start)
        self._input, self._start = self._input[drop:], self._start + drop

    def _collect(self, wait: bool) -> List[bytes]:
        out = []
        while self._jobs and (wait or self._jobs[0][0] is None or self._jobs[0][0].done()):
            out.append(self._finish(*self._jobs.popleft()))
        return out

    def _finish(self, job, segment: np.ndarray, at: int, size: int) -> bytes:
        mixture = segment[at : at + size]
        voiced = _voiced(mixture)
        block = np.zeros(size, dtype=np.float32)
        if job is None:  # silence: nothing to extract
            return float_to_pcm(block)
        extracted = job.result()
        block = extracted[at : at + size].copy()
        if voiced.any() and _kept_db(mixture, block, voiced) < self._residue_db:
            self._withheld_bytes += int(voiced.sum()) * _FRAME * 2
            self._state, block[:] = "closed", 0.0
        elif voiced.any():
            self._state = "open"
        return float_to_pcm(block)


