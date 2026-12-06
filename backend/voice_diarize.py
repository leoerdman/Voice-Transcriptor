"""Who is speaking, decided by comparing voices in the room to each other.

Absolute similarity to an enrolled voice fails across sessions: measured here
2026-11-24, the owner's own windows scored 0.336 against his profile in one
recording and 0.318 for a different speaker in another — a gap of 0.018,
inside the noise. Every threshold built on that number cuts the owner and
keeps the stranger in roughly equal measure, which is exactly what the owner
kept reporting.

The same audio, judged *relatively*, separates perfectly: clustering one
recording's windows into two voices put 100% of each speaker in their own
cluster, and the margin between the two centroids — how much closer a window
is to the voice nearest the enrolment than to the other one — splits them at
+0.38 for the owner against −0.43 for the other speaker, with no overlap.

That is also how a person does it: nobody compares a voice to an absolute
template in their head. They hear the voices of a room against one another,
and the familiar one wins.

So this module keeps the recent windows of a recording, clusters them, and
answers with that margin. It degrades honestly: before there are enough
windows to see two voices it says so, and the caller keeps its old rule.
"""

from __future__ import annotations

from collections import deque
from typing import Any, Callable, Deque, List, Optional, Sequence, Tuple

import numpy as np

from backend.voice_cohort import without_owner

#: How many recent windows the clustering looks at — six seconds at the gate's
#: half-window hop. A minute kept the owner in the buffer for half a minute
#: after he stopped, so a stranger's whole turn was judged against a room that
#: no longer contained him; six seconds lets the buffer turn within one turn.
DEFAULT_WINDOW_LIMIT = 12

#: Below this many windows a two-way split is a coin toss, not a measurement.
MIN_WINDOWS = 6

#: Two centroids this close are one voice, not two: a room with a single
#: speaker must not be split into "owner" and "noise" and have half withheld.
SAME_VOICE_COSINE = 0.75

#: The first windows of a recording are the owner starting to talk. That many
#: make a session-local model he can be compared with straight away, so a
#: stranger who speaks at the fifth second is judged then rather than after the
#: twenty seconds a two-way split would have waited for. Measured on the desk
#: 2026-11-24: from two windows the other voice already peaks at 0.30 against
#: the owner's 0.65, so three is the safe floor.
BOOTSTRAP_WINDOWS = 3

#: Two clusters this close in similarity to the enrolment cannot be told
#: apart by it: the roles stay as they are rather than swapping mid-take.
TIE_MARGIN = 0.06

#: How close a window must sit to a learned track before the room is allowed
#: to say anything about it. Without this floor the session owner was simply
#: whoever dominated the room: measured on the desk 2026-11-25, a take of a
#: voice that scored 0.21-0.25 against the owner's track was held OPEN for
#: 27.7 of its 34.5 seconds, because the gate let the room pick its owner and
#: then asked how close each window was to that pick. His own windows sit at
#: 0.50-0.87 against the same track, so 0.45 is inside the gap and closer to
#: the lower half of it: cutting his own words costs him a sentence, and
#: passing a stranger's words costs him the feature.
TRACK_FLOOR = 0.45

#: The margin a window must reach to count as the owner's own voice. Measured
#: on the desk 2026-11-24: the owner's windows never fell below +0.23 and the
#: other speaker's never rose above −0.23, so zero sits in the middle of a
#: half-unit gap rather than on its edge.
#: Where the gate opens and closes on that similarity. Measured on the desk
#: 2026-11-24 over a mixed take: at 0.50 the owner kept 84% of his windows and
#: the other speaker kept none (his own never rose above 0.419); at 0.45 the
#: owner kept 87% but 7% of the stranger leaked in.
DEFAULT_OPEN_MARGIN = 0.50
DEFAULT_CLOSE_MARGIN = 0.42

#: How far below a track's own close a window may sit while the cohort still
#: calls it the owner. Measured 2026-12-03: the owner's quiet window sat at
#: 0.394 and the stranger's phrase at 0.345, with the track's close at 0.411;
#: half the gap is the margin.
CONFLICT_MARGIN = 0.03

#: How far above the average stranger the OPENING voice must sit before this
#: take follows it as the owner. A per-window z cannot separate the two voices
#: on this desk (equal-error rate 18-23% over every model shipped here), but
#: the mean of the first three windows can: measured 2026-12-03 on the labelled
#: refs, every owner opening sat at z 0.65-1.37 and every other voice at
#: -0.11 to -0.70 against the same track and cohort. Half a spread above the
#: average stranger is inside that gap and deliberately closer to the reject
#: side: silencing the owner is recoverable with one press, transcribing the
#: room is the defect this gate exists to prevent.
BOOT_MIN_Z = 0.5


def _pairs(profile: Any) -> Optional[list]:
    """The ``[(slot, vector), …]`` form, when that is what was handed in."""
    if (
        isinstance(profile, (list, tuple))
        and profile
        and isinstance(profile[0], (tuple, list))
        and len(profile[0]) == 2
    ):
        return list(profile)
    return None


def _as_profiles(profile: Any) -> list[np.ndarray]:
    """One voice or several, as unit vectors.

    Several tracks are versions of the owner's voice — one learned at the desk,
    one in a quiet room — so a window matching any of them is his. That is why
    the gate takes a list instead of a slot: the owner should not have to pick
    the version that happens to fit today's room.
    """
    pairs = _pairs(profile)
    if pairs is not None:
        return [_unit(np.asarray(vector, dtype=np.float64).reshape(-1)) for _, vector in pairs]
    array = np.asarray(profile, dtype=np.float64)
    if array.ndim == 1:
        return [_unit(array.reshape(-1))]
    return [_unit(row.reshape(-1)) for row in array]


def _slots_for(profile: Any, count: int) -> list[int]:
    """The slot each vector belongs to, so a row can be lit by name."""
    pairs = _pairs(profile)
    if pairs is not None:
        return [int(slot) for slot, _ in pairs]
    return list(range(1, count + 1))


def _unit(vector: np.ndarray) -> np.ndarray:
    norm = float(np.linalg.norm(vector))
    return vector / norm if norm > 0.0 else vector


def _kmeans2(matrix: np.ndarray, iterations: int = 25) -> Tuple[np.ndarray, np.ndarray]:
    """Two centroids, deterministic on purpose.

    Seeded from the two windows furthest apart, not at random: a decision that
    flips between runs on the same audio is a decision nobody can trust, and
    the spread of a recording's own windows starts the split where it belongs.
    """
    if len(matrix) < 2:
        return matrix.copy(), np.zeros(len(matrix), dtype=int)
    # The furthest pair from a fixed anchor: cheap, deterministic, and it picks
    # the two ends of the recording rather than two neighbouring windows.
    anchor = matrix[0]
    first = int(np.argmin(matrix @ anchor))
    second = int(np.argmin(matrix @ matrix[first]))
    centroids = np.stack([_unit(matrix[first]), _unit(matrix[second])])
    labels = np.zeros(len(matrix), dtype=int)
    for _ in range(iterations):
        labels = np.argmax(matrix @ centroids.T, axis=1)
        moved = False
        for index in (0, 1):
            members = matrix[labels == index]
            if len(members) == 0:
                continue
            updated = _unit(members.mean(axis=0))
            if not np.allclose(updated, centroids[index], atol=1e-6):
                moved = True
            centroids[index] = updated
        if not moved:
            break
    return centroids, labels


class SessionDiarizer:
    """The recent windows of one recording, and the margin between two voices."""

    def __init__(
        self,
        profile: Sequence[float],
        *,
        window_limit: int = DEFAULT_WINDOW_LIMIT,
        min_windows: int = MIN_WINDOWS,
        same_voice_cosine: float = SAME_VOICE_COSINE,
    ) -> None:
        self._profiles = _as_profiles(profile)
        self._profile = self._profiles[0]
        self._windows: Deque[np.ndarray] = deque(maxlen=max(2, int(window_limit)))
        self._bootstrap: List[np.ndarray] = []
        self._boot_centroid: Optional[np.ndarray] = None
        self._min_windows = max(4, int(min_windows))
        self._same_voice = float(same_voice_cosine)
        self._ready = False
        self._one_voice = False
        self._owner_centroid: Optional[np.ndarray] = None
        self._other_centroid: Optional[np.ndarray] = None
        self._owner_closeness: float = 0.0
        self._closeness_gap: float = 0.0
        #: A voice the owner claimed by hand for this recording. It outranks
        #: everything inferred: when the room holds two voices and neither the
        #: enrolment nor the majority can say which one is his, one press can.
        self._claimed: Optional[np.ndarray] = None

    @property
    def ready(self) -> bool:
        """Whether the split is a measurement rather than a guess."""
        return self._ready

    def claim_recent(self, count: int = 8) -> bool:
        """Fix this recording's owner to the voice of the last windows heard.

        The windows the gate has already embedded are the honest source for
        this: they are the same audio, through the same pipeline, at the same
        level as every decision it will make — while a spool file on disk is
        written with a lag and was empty at the moment the owner pressed.
        Returns False when too little has been heard to mean anything.
        """
        windows = list(self.recent_windows(count))
        if not windows:
            return False
        centre = np.stack(windows).mean(axis=0)
        self.set_owner(centre)
        return True

    def set_owner(self, vector: Sequence[float] | np.ndarray) -> None:
        """Fix this recording's owner to a voice the person claimed by hand."""
        self._claimed = _unit(np.asarray(vector, dtype=np.float64).reshape(-1))

    @property
    def claimed(self) -> bool:
        """Whether the owner was claimed rather than inferred."""
        return self._claimed is not None

    @property
    def one_voice(self) -> bool:
        """True when the windows hold a single speaker, not two."""
        return self._one_voice

    @property
    def bootstrapped(self) -> bool:
        """Whether the opening seconds have given a session reference at all.

        Three windows, not one: a single 2 s window is one utterance of a
        variable voice, and judging the take from it refused the owner on
        his own recording (measured 2026-12-03). The gate holds the audio
        until the third one arrives.
        """
        return len(self._bootstrap) >= BOOTSTRAP_WINDOWS and self._boot_centroid is not None

    @property
    def boot_centroid(self) -> Optional[np.ndarray]:
        """The voice that opened the recording, as a unit direction."""
        return self._boot_centroid

    def boot_similarity(self, vector: np.ndarray) -> Optional[float]:
        """How close this window is to the voice that opened the recording.

        The person who presses Record and starts talking is the one this
        desk is for. A persistent track learned in another session cannot
        make that call here: measured 2026-12-03 on the labelled refs, the
        stored profile scored its own owner at 0.20-0.22 and an unrelated
        voice at 0.12-0.16, an equal-error rate of 18-23% over every model
        this machine has. The take's own first seconds are the same
        microphone, the same room and the same channel, which is the one
        comparison that does not move. A manual claim still outranks it.
        """
        if self._boot_centroid is None:
            return None
        unit = _unit(np.asarray(vector, dtype=np.float64).reshape(-1))
        return float(np.dot(unit, self._boot_centroid))

    def observe(self, vector: np.ndarray) -> None:
        """Take one window's direction into the rolling picture."""
        unit_vector = _unit(np.asarray(vector, dtype=np.float64).reshape(-1))
        self._windows.append(unit_vector)
        if len(self._bootstrap) < BOOTSTRAP_WINDOWS:
            self._bootstrap.append(unit_vector)
            self._boot_centroid = _unit(np.stack(self._bootstrap).mean(axis=0))
        if len(self._windows) < self._min_windows:
            self._ready = False
            return
        matrix = np.stack(self._windows)
        centroids, _ = _kmeans2(matrix)
        # The take's own opening voice is the anchor once it exists. The
        # enrolled track is a weak cross-session ruler on this desk (18-23%
        # equal error); the opening seconds are the same microphone and the
        # same room, and the reference drifts with the recording rather than
        # with a profile learned on another day.
        if self._boot_centroid is not None:
            closeness = [float(np.dot(centroid, self._boot_centroid)) for centroid in centroids]
        else:
            # Every version of the owner's voice counts: a track learned in a
            # quiet room and one learned at the desk are the same person, and
            # a cluster that matches either of them is his.
            closeness = [
                max(float(np.dot(centroid, profile)) for profile in self._profiles)
                for centroid in centroids
            ]
        owner = int(np.argmax(closeness))
        # A tie is not a decision. When both voices sit equally far from the
        # enrolled profile — which is what a profile from another room gives —
        # the split keeps the roles it already had instead of flipping them:
        # a recording whose first voice was the neighbour had the owner cut out
        # of it while the neighbour's words went through.
        if self._ready and self._owner_centroid is not None:
            if abs(closeness[0] - closeness[1]) < TIE_MARGIN:
                keep = int(np.argmax([float(np.dot(c, self._owner_centroid)) for c in centroids]))
                owner = keep
        other = 1 - owner
        self._owner_centroid = centroids[owner]
        self._other_centroid = centroids[other]
        self._ready = True
        self._owner_closeness = closeness[owner]
        self._closeness_gap = abs(closeness[0] - closeness[1])
        self._one_voice = float(np.dot(centroids[owner], centroids[other])) >= self._same_voice

    def margin(self, vector: np.ndarray) -> Optional[float]:
        """How much closer this window is to the owner's voice than to the other.

        ``None`` until the picture is a measurement: an answer invented before
        two voices have been heard is the failure this whole module replaces.
        """
        if not self._ready or self._owner_centroid is None or self._other_centroid is None:
            return None
        unit = _unit(np.asarray(vector, dtype=np.float64).reshape(-1))
        return float(np.dot(unit, self._owner_centroid) - np.dot(unit, self._other_centroid))

    def owner_similarity(self, vector: np.ndarray) -> Optional[float]:
        """How close this window is to the voice this session calls the owner's.

        Before two voices have been heard there is no split to trust, but there
        is something better than nothing: the opening seconds of the recording,
        which are the owner starting to talk. That is a session-local model, so
        it already separates by the same margin the full split does — which is
        what lets a stranger who speaks at the fifth second be judged then,
        instead of twenty seconds later.
        """
        unit = _unit(np.asarray(vector, dtype=np.float64).reshape(-1))
        if self._claimed is not None:
            # A claimed voice outranks everything inferred: it is the one fact
            # no guess on this desk has produced reliably.
            return float(np.dot(unit, self._claimed))
        if self._one_voice and self._boot_centroid is not None:
            # A room with one voice must not be split into "owner" and
            # "noise": both centroids are that same voice, and scoring a
            # window against only one of them refused the owner's own
            # later sentences (measured 2026-12-03: 43% kept on a clean
            # single-speaker take). But the one voice in the recent
            # buffer is not necessarily the opening voice — after the
            # owner stops and somebody else speaks alone, the buffer holds
            # the other person. So the recent centre is checked against
            # the opening voice first: if it is the same person, score
            # against that centre (which keeps his quiet sentences); if it
            # is not, score against the opening voice (which refuses him).
            centre = _unit(np.stack(self._windows).mean(axis=0))
            if float(np.dot(centre, self._boot_centroid)) >= 0.42:
                return float(np.dot(unit, centre))
            return float(np.dot(unit, self._boot_centroid))
        if self._owner_centroid is not None:
            return float(np.dot(unit, self._owner_centroid))
        if self._boot_centroid is not None:
            return float(np.dot(unit, self._boot_centroid))
        return None

    def recent_windows(self, count: int) -> List[np.ndarray]:
        """The last ``count`` windows, oldest first."""
        if count <= 0:
            return []
        return list(self._windows)[-count:]
    def snapshot(self) -> dict:
        """The state, for a report or a test."""
        return {
            "ready": self._ready,
            "one_voice": self._one_voice,
            "windows": len(self._windows),
        }


class DiarizedScorer:
    """``bytes -> Optional[float]`` for the gate, with the room as its scale.

    Returns a similarity in [0, 1] where 0.5 is "as close to the owner's voice
    as to the other one": the margin, shifted. The gate's thresholds then mean
    the same thing in every room, because the scale is the room's own spread
    instead of a number somebody measured on another desk.

    Before the picture is ready the score falls back to the plain cosine to the
    enrolled profile — the old rule, which is wrong across sessions but never
    wilder than the enrolment it came from.
    """

    def __init__(
        self,
        embedder,
        profile: Sequence[float],
        *,
        window_limit: int = DEFAULT_WINDOW_LIMIT,
        open_margin: float = DEFAULT_OPEN_MARGIN,
        close_margin: float = DEFAULT_CLOSE_MARGIN,
        closes: Optional[dict[int, float]] = None,
        prototypes: Optional[dict[int, Sequence[Sequence[float]]]] = None,
        cohort: Optional[np.ndarray] = None,
        voiced: Optional[Callable[[bytes], bool]] = None,
    ) -> None:
        self._embedder = embedder
        # Only the OPENING reference needs a voice test: a press before the
        # owner speaks must not make the room his template. Once the take
        # has its opening voice, every window is scored — a level test that
        # called the far speaker "silence" let his whole turn through
        # (measured 2026-12-03: 184 of 184 hops kept while unvoiced).
        self._voiced = voiced
        self._profiles = _as_profiles(profile)
        self._track_slots = _slots_for(profile, len(self._profiles))
        self._diarizer = SessionDiarizer([*self._profiles], window_limit=window_limit)
        self.open_margin = float(open_margin)
        self.close_margin = float(close_margin)
        #: How close a window must sit to a track before the room may say
        #: anything about it, per slot. Each track brings its own number from its
        #: own take (``voice_profiles.thresholds_from_floor``); TRACK_FLOOR is
        #: only the answer for a track that predates that derivation.
        self._closes: dict[int, float] = dict(closes or {})
        #: Several ways each voice sounds, so a noisy window is scored against
        #: the nearest of them instead of against an average of all of them.
        #: The ruler: other people's voices, so a score reads as "how many
        #: spreads above the average stranger" instead of a bare cosine. Empty
        #: until enough non-owner audio has been collected.
        self._cohort = cohort if cohort is not None and getattr(cohort, "size", 0) else None
        self._prototypes: dict[int, list[np.ndarray]] = {
            slot: [_unit(np.asarray(item, dtype=np.float64).reshape(-1)) for item in items]
            for slot, items in (prototypes or {}).items()
        }
        if self._cohort is not None:
            owner_vectors = list(self._profiles)
            for items in self._prototypes.values():
                owner_vectors.extend(items)
            self._cohort = without_owner(self._cohort, owner_vectors)
        self._last_margin: Optional[float] = None
        #: Whether the take's opening voice was judged the enrolled owner.
        #: Computed once from the fixed boot centroid, never per window.
        self._boot_owner: Optional[bool] = None
        #: Score against every learned track, by slot, for the last window:
        #: the card draws these as the tracks matching right now.
        self.last_tracks: dict[int, float] = {}

    def claim_recent(self, count: int = 8) -> bool:
        """Fix this recording's owner to the voice of the last windows heard.

        The windows the gate has already embedded are the honest source for
        this: they are the same audio, through the same pipeline, at the same
        level as every decision it will make — while a spool file on disk is
        written with a lag and was empty at the moment the owner pressed.
        Returns False when too little has been heard to mean anything.
        """
        windows = list(self._diarizer.recent_windows(count))
        if not windows:
            return False
        centre = np.stack(windows).mean(axis=0)
        self._diarizer.set_owner(centre)
        return True
    def set_owner(self, vector: Sequence[float] | np.ndarray) -> None:
        """Take a voice the owner claimed by hand as this recording's reference.

        Everything else here infers the owner, and on this desk inference has
        failed every time it mattered: the first speaker of a recording was the
        neighbour, the majority speaker of another was the neighbour, and the
        enrolled profile could not tell the two voices apart across takes
        (0.29 for the owner against 0.35 for the stranger). One press during
        the recording settles it, and a settled reference separates by 0.4.
        """
        self._diarizer.set_owner(vector)

    @property
    def claimed(self) -> bool:
        return self._diarizer.claimed

    @property
    def diarizer(self) -> SessionDiarizer:
        return self._diarizer

    @property
    def last_margin(self) -> Optional[float]:
        return self._last_margin

    @property
    def ready_for_verdict(self) -> bool:
        """Whether the take has an opening reference to judge a window by."""
        return self._diarizer.bootstrapped

    def _boot_is_owner(self) -> bool:
        """Whether the take's opening voice is plausibly the enrolled owner.

        The verdict is made once, on the mean of the first three windows,
        and it is a z against the same cohort every other score uses. With
        no cohort there is no ruler to ask, so the opening voice is taken
        as the owner — the manual claim is still the only way to overrule
        that, and it is what the pane offers.
        """
        if self._boot_owner is None:
            boot = self._diarizer.boot_centroid
            if boot is None:
                self._boot_owner = False
            elif self._cohort is None:
                self._boot_owner = True
            else:
                slot, _best = self._best_profile(boot)
                index = self._track_slots.index(slot) if slot in self._track_slots else 0
                track = self._profiles[index]
                # The cohort is read against the TRACK, not against the
                # trial. That is the AS-Norm this ruler was built for:
                # how much closer this opening voice is to the enrolled
                # owner than the average stranger is. Read the other way
                # (cohort against the trial) the same ruler put the owner
                # at -0.22 and a stranger at +0.24, and the take closed on
                # its own owner.
                against = self._cohort @ track
                spread = float(against.std())
                if spread <= 1e-9:
                    self._boot_owner = True
                else:
                    z = (float(boot @ track) - float(against.mean())) / spread
                    self._boot_owner = z >= BOOT_MIN_Z
        return bool(self._boot_owner)

    def __call__(self, window: bytes) -> Optional[float]:
        vector = self._embedder.embed(window)
        if vector is None:
            return None
        if (
            not self._diarizer.bootstrapped
            and self._diarizer.claimed is None
            and self._voiced is not None
            and not self._voiced(window)
        ):
            # Before the opening reference exists, a window of room is not
            # a voice and must not become the template.
            return None
        self._diarizer.observe(vector)
        # Nobody in this room is a version of the owner: the gate has nothing to
        # keep and everything is a stranger. The room's own scale cannot decide
        # this - it would make whoever dominates the room the owner, which is how
        # a being that scored 0.21 against the track stayed open for 27.7 of 34.5
        # seconds (measured 2026-11-25). The absolute cosine to the tracks is the
        # one measure that does not move with who else is talking.
        best_slot, best = self._best_profile(vector)
        if self._diarizer.claimed:
            # A claim is a fixed reference and needs no opening seconds: the
            # press can come on the first window (the tuner uses the same
            # path with the slot's profile as the claim).
            similarity = self._diarizer.owner_similarity(vector)
            if similarity is not None:
                self._last_margin = similarity
                return float(np.clip(similarity, 0.0, 1.0))
        # Three windows make the take's opening reference; before that a
        # verdict would be one utterance's opinion of a whole recording.
        # No judgement is not a refusal: those hops leave untouched.
        if not self._diarizer.bootstrapped:
            return None
        if self._diarizer.bootstrapped:
            # The recording's own first voice, before any cross-session
            # ruler gets a vote: on this desk the stored profile cannot
            # tell the owner from the other speaker, and the room's
            # clustering can flip roles mid-take. A claim above still wins.
            if not self._boot_is_owner():
                # The opening voice is not the enrolled owner: this take
                # is somebody else's, and following it would transcribe
                # the room. A hard zero, not ``best``: the raw track score
                # can cross ``open_at`` for a single window (measured
                # 2026-12-03: a rejected 309 s take still opened seven
                # times at 0.52 and delivered the room's words). One press
                # of "That is me" overrides this for the rest of the take.
                self._last_margin = 0.0
                return 0.0
            # `owner_similarity` is the running session centroid once the
            # split exists, and the opening voice before that. Anchoring the
            # split to the opening voice (above) is what keeps a long take
            # from drifting off its owner.
            similarity = self._diarizer.owner_similarity(vector)
            if similarity is not None:
                self._last_margin = similarity
                return float(np.clip(similarity, 0.0, 1.0))
        if self._cohort is not None:
            # The cohort is the identifier: with a ruler the score is comparable
            # across rooms and noise levels, and the room's own clustering adds
            # nothing but its own guesswork.
            from backend.voice_cohort import pair_from_z, score_from_z, zscore

            index = self._track_slots.index(best_slot) if best_slot in self._track_slots else 0
            z = zscore(vector, self._profiles[index], self._cohort)
            if z is None:
                return best
            self._last_margin = z
            score = score_from_z(z)
            open_at, _ = pair_from_z()
            track_close = self._closes.get(best_slot, TRACK_FLOOR)
            if score > open_at and best < track_close - CONFLICT_MARGIN:
                # The cohort says owner while the track says far below any
                # owner window: two rulers disagree, and a guess at identity
                # is the one outcome the owner ruled out.
                self._last_margin = best
                return best
            return score
        if best < self._closes.get(best_slot, TRACK_FLOOR):
            self._last_margin = None
            return best
        margin = self._diarizer.margin(vector)
        if margin is None:
            return self._best_profile_similarity(vector)
        self._last_margin = margin
        # The score is closeness to the VOICE THIS ROOM CALLS THE OWNER'S, not
        # a margin between two moving centroids: a margin changes when the
        # other speaker leaves or arrives, and a gate whose scale moves with
        # the room measures the room, not the voice. Measured on the desk
        # 2026-11-24 with a session-owned centroid: his windows sat at 0.700
        # (10th percentile 0.647) and the other speaker's at 0.345 (90th 0.470)
        # — no overlap at all, where the cross-session cosine gave 0.018.
        similarity = self._diarizer.owner_similarity(vector)
        if similarity is None:
            return self._best_profile_similarity(vector)
        return float(np.clip(similarity, 0.0, 1.0))


    def _best_profile(self, vector: np.ndarray) -> tuple[int, float]:
        """The closest of the owner's versions, by slot - every track counts."""
        unit = _unit(np.asarray(vector, dtype=np.float64).reshape(-1))
        scores = {}
        for slot, profile in zip(self._track_slots, self._profiles):
            best = float(np.dot(unit, profile))
            for prototype in self._prototypes.get(slot, ()):
                best = max(best, float(np.dot(unit, prototype)))
            scores[slot] = best
        # Kept for the card: these are the rows that light up while a take runs.
        self.last_tracks = scores
        if not scores:
            return (0, 0.0)
        slot = max(scores, key=lambda key: scores[key])
        return (slot, scores[slot])

    def _best_profile_similarity(self, vector: np.ndarray) -> float:
        """The closest of the owner's versions, as one number."""
        return self._best_profile(vector)[1]

#: The z a window needs against the enrolled track to open, and the z below
#: which it closes. A z is "how much closer to the track than the average
#: stranger", so the pair travels with the microphone. Measured 2026-12-03
#: with a clean same-channel track on the labelled refs: the owner's windows
#: sat at z 0.66-2.45 and an unrelated voice at -0.92..0.83.
TRACK_OPEN_Z = 1.0
#: No shrug band: a window that is not clearly the track is not forwarded.
#: Measured 2026-12-03: with a 0.5 close the other voice kept 73% of its
#: audio through the 0.5-1.0 band; with the band removed, 17.7%.
TRACK_CLOSE_Z = TRACK_OPEN_Z


class TrackScorer:
    """Score every window against the enrolled voice, with the cohort as ruler.

    This is the gate the owner asked for: not "who is talking in this room",
    but "is this the voice I recorded". The track is the reference; the cohort
    of other voices supplies the scale, so the verdict does not move with the
    microphone or the day. A manual claim replaces the track for the rest of
    the take, with the same ruler read against the claim.
    """

    def __init__(self, embedder, tracks, *, prototypes=None, cohort=None):
        self._embedder = embedder
        self._tracks = [
            (int(slot), _unit(np.asarray(vector, dtype=np.float64).reshape(-1)))
            for slot, vector in tracks
        ]
        self._prototypes = {}
        for slot, items in (prototypes or {}).items():
            self._prototypes[int(slot)] = [
                _unit(np.asarray(item, dtype=np.float64).reshape(-1)) for item in items
            ]
        self._cohort = cohort if cohort is not None and len(cohort) else None
        self._claimed: Optional[np.ndarray] = None
        self._rulers: dict[Any, tuple[float, float]] = {}
        self.last_tracks: dict[int, float] = {}
        self.open_margin = DEFAULT_OPEN_MARGIN
        self.close_margin = DEFAULT_CLOSE_MARGIN
        self._last_margin: Optional[float] = None

    def set_owner(self, vector: Sequence[float] | np.ndarray) -> None:
        """Take a voice the owner claimed as this recording's reference."""
        self._claimed = _unit(np.asarray(vector, dtype=np.float64).reshape(-1))

    @property
    def claimed(self) -> bool:
        return self._claimed is not None

    @property
    def ready_for_verdict(self) -> bool:
        return True

    @property
    def last_margin(self) -> Optional[float]:
        return self._last_margin

    def __call__(self, window: bytes) -> Optional[float]:
        vector = self._embedder.embed(window)
        if vector is None:
            return None
        if self._claimed is not None:
            raw = float(np.dot(vector, self._claimed))
            self.last_tracks = {
                slot: float(np.dot(vector, track)) for slot, track in self._tracks
            }
            score = self._z(raw, self._claimed, "claim")
        else:
            scores: dict[int, float] = {}
            best = -1e9
            best_ref: Optional[np.ndarray] = None
            best_slot: Any = "track"
            for slot, track in self._tracks:
                raw = float(np.dot(vector, track))
                for prototype in self._prototypes.get(slot, ()):
                    raw = max(raw, float(np.dot(vector, prototype)))
                scores[slot] = raw
                if raw > best:
                    best, best_ref, best_slot = raw, track, slot
            self.last_tracks = scores
            if best_ref is None:
                self._last_margin = -1.0
                return -1.0
            score = self._z(best, best_ref, best_slot)
        self._last_margin = score
        return float(score)

    def _z(self, raw: float, reference: np.ndarray, key: Any) -> float:
        if self._cohort is None:
            return raw
        ruler = self._rulers.get(key)
        if ruler is None:
            against = self._cohort @ reference
            ruler = (float(against.mean()), float(against.std()))
            self._rulers[key] = ruler
        mean, spread = ruler
        if spread <= 1e-9:
            return raw
        return (raw - mean) / spread


__all__ = [
    "DEFAULT_CLOSE_MARGIN",
    "DEFAULT_OPEN_MARGIN",
    "DEFAULT_WINDOW_LIMIT",
    "DiarizedScorer",
    "MIN_WINDOWS",
    "SAME_VOICE_COSINE",
    "TRACK_CLOSE_Z",
    "TRACK_FLOOR",
    "TRACK_OPEN_Z",
    "SessionDiarizer",
    "TrackScorer",
]
