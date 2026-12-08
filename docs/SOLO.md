# Solo — the contract

With Solo on and the owner's voice learned, the transcript the owner keeps holds the owner's words and
no one else's. Other voices are transcribed and then dropped: the decision is
taken after transcription, on the finished take, never on the audio that goes
to the provider.

## 1. What Solo promises

1.1 **Live audio flows to the provider exactly as without Solo.** Nothing is
gated, masked or delayed. Other people's audio may reach Deepgram.
1.2 **Attribution after transcription.** When a take ends, in the one place both
live transports build the final envelope (`_apply_solo_attribution`, called from
`_apply_live_recovery` for the Deepgram transport and directly by the local
transport), every word of the transcript is kept or dropped by
`voice_attribution.attribute`. Segments left empty go; `text` is rebuilt from
the segments that remain (`join_segment_texts`). Words spoken over by another
voice go too, whoever said them (2.5). A recovered take is attributed
too, because the repair pass runs first.
1.3 **The take on disk is untouched.** Solo never edits a recording; History
still has every voice.
1.4 **Fail open, and say so.** On any failure (the model is missing or cannot be
downloaded, an error in the judge, an unreadable spool, segments without word
times) the transcript is kept whole and the envelope carries
`stats.solo = {removedWords: 0, overlapWords: 0, failed: true}`. The owner never loses a word to
a Solo crash.
1.4a **Solo on, no voice learned yet.** No word can be attributed, so every
word is kept except the ones dropped for overlap (overlap needs no voice, and
the owner wants interruptions dropped; 2.5), and `stats.solo` carries
`unlearned: true`. The stop note then says Solo has not learned the voice yet
and tells the owner to select their own words and press the feedback hotkey,
and that Solo learns over many presses.
1.5 **The verdict is on the envelope.** `stats.solo = {removedWords,
overlapWords, failed}`: `removedWords` were dropped as another voice,
`overlapWords` because two people spoke at once; `overlapFailed: true` is added
when the overlap detector could not run (the take was attributed, overlap kept).
After Stop the pane says "Solo removed N words of other voices and M words
spoken over each other", or that Solo could not tell the voices apart
(`frontend/src/solo-note.ts`). A transcript that
arrives without a verdict while Solo is on (a re-decode of the saved audio)
carries the same warning: only the envelope is filtered.
1.6 **Nothing leaves the machine for the judgement.** The embedder is a local
ONNX file; no API call, no cost.
1.7 **A Solo stop waits for its verdict.** Before the pass runs the backend
announces its budget (`BUDGET_FIXED_SEC` + `BUDGET_SEC_PER_AUDIO_SEC` per second
of take), and with Solo on the renderer honours budgets up to ten minutes
(`UI_TOKENS.finalize.soloEnvelope`) instead of the 11 s ceiling of a plain stop.
A stop that gave up early would fall back to decoding the saved audio, which
holds every voice.

## 2. The judge (`backend/voice_attribution.py`)

2.1 **Spans.** Consecutive words with a gap of at most 0.4 s and a span length of
at most 4 s share one span. A span shorter than 0.6 s is widened to 0.6 s around
its centre; a span with under 0.2 s of audio (a take's edge) is not embedded and
its words follow the nearest span's label.
2.2 **Embeddings.** Each span's audio goes through 3D-Speaker CAM++ English
VoxCeleb (`cam_en_vox`, 512-d, Apache-2.0, plain ONNX; CPU cost about 0.06 s per
audio second at 4 threads). Front end: Kaldi fbank, 80 mel bins, 25 ms window,
10 ms shift, dither 0, input in the int16 range, per-utterance mean subtracted;
ONNX input `x` of shape (1, T, 80); the output is L2-normalised. Checked against
`torchaudio.compliance.kaldi.fbank`: max absolute difference 1e-3 on log-mel
values, cosine 1.0000 between the embeddings of the same clip.
2.3 **Clustering.** Average linkage on cosine distance, merging while the
distance is at most 0.7 (`CLUSTER_DISTANCE`). The owner's anchors are extra items
in the clustering and every cluster that contains an anchor is the owner
(must-link). The threshold is brittle: 0.6 cuts the owner's recall, 0.8 merges
speakers; it moves only with a new measurement.
2.4 **Anchors.** The owner's embeddings (section 3). A word is kept when its
span clusters with an anchor. With no anchor nothing is embedded and every word
but the overlapped ones is kept (1.4a).

2.5 **Overlap is dropped.** Pieces where two people talk at once leave the
transcript entirely, the owner's own overlapped words included (owner decision).
The detector is pyannote segmentation-3.0, the sherpa-onnx ONNX export (MIT),
run on onnxruntime and numpy only: 10 s windows with a hop of 5 s (the last one
padded), input float32 `(N, 1, 160000)` in [-1, 1], output `(N, 589, 7)`
log-softmax with a frame step of 270 samples (16.875 ms). Class 0 is silence,
classes 1-3 one speaker, classes 4-6 pairs; a frame's overlap probability is
`exp(y[..., 4:7]).sum(-1)` averaged over the windows that cover it. A frame is
overlap from 0.3 (`OVERLAP_PROB`), regions are padded by 0.2 s each side, and a
word is dropped when ANY part of it falls in a region. Spans holding such a word
are left out of the clustering, so mixed embeddings do not pull clusters
together. A detector that cannot run costs only the drop (1.5). Parity of the
ONNX output with the measuring run: max probability difference 2e-5 per window.

2.6 **Rejected voices.** The training set also yields `negatives` (embeddings of
voices the owner rejected, newest take first, 120 at most; section 7). They are extra
items in the clustering, like anchors, and a cluster is the owner's iff it holds
more anchors than negatives. They are the in-room counterweight: a measured
cohort of public voices did NOT help, because their channel differs, while the
owner's own rejections share the room's channel. This rule is not measured;
`backend/tests/test_voice_attribution.py` pins the rule itself.

## 3. The voiceprint

3.1 **One voice, learned only by the feedback press, and it is the training
set.** The voice is the set of training takes (7.4): the anchors (the owner's
embeddings, up to 100, `ANCHOR_CAP`) and the negatives (section 2.6, up to 120,
`NEGATIVE_CAP`) are derived from their cached embeddings, newest take first,
and are stored nowhere else. `backend/voice_profiles.py`
(`DATA_DIR/voice_profiles.json`) keeps only `solo` (a flag) and the model mark.
There is no other way to teach it: the owner selects their own words and
presses the feedback hotkey (7.2), with Solo on or off, so a bad take can be
fixed while Solo is off. A voice is learned over many
presses; no single press is expected to be enough, and the Settings card says
so. A take never teaches the voice by itself.
3.2 The first press creates the first training take; it works with none learned
yet.
3.3 **Forget** deletes the whole training set (`DELETE /api/voice`).
`GET /api/voice` answers `{solo, takes, pending, ownerSec, anchors, negatives}`:
the training takes held, those still without embeddings, the seconds of the
owner's voice in the processed ones, and the two derived counts.
`POST /api/voice/solo` takes `{on: bool}`.
3.4 `voice_profiles.json` carries `"model": "cam_en_vox"` and `"version": 5`. A
file of another model (vectors live in another space) or of an older version
(which held the embeddings itself) reads as Solo off; it is not migrated and
not deleted.
3.5 Settings records nothing. It has the Solo switch, the line "Learned from N
of your takes (X s of your voice), newest 10 kept.", the hint "Select your words
and press <the feedback hotkey>. Solo learns your voice over many presses." and
Forget.

## 4. The model files

Both are described by one `ModelSpec` each and fetched by the one
`ensure_model`, on first need into `DATA_DIR/models/`, through the app's HTTP
helper, verified for size and sha256; a mismatch is refused loudly
(`AttributionError`).

* The embedder: `3dspeaker_speech_campplus_sv_en_voxceleb_16k.onnx`, 29,596,979
  bytes, sha256
  `98daf9bcf1c8abf3db374fec4c27a5eda7c58705bb3f180d057b085a72a88bb5`, from the
  sherpa-onnx release `speaker-recongition-models` (sic) on GitHub. Needed at
  the first feedback press, or by a Solo take with the file gone.
* The overlap detector: the release `speaker-segmentation-models` tarball
  `sherpa-onnx-pyannote-segmentation-3-0.tar.bz2` (6,958,444 bytes, sha256
  `24615ee884c897d9d2ba09bb4d30da6bb1b15e685065962db5b02e76e4996488`). Both the
  tarball and its one member `sherpa-onnx-pyannote-segmentation-3-0/model.onnx`
  (5,992,913 bytes, sha256
  `220ad67ca923bef2fa91f2390c786097bf305bceb5e261d4af67b38e938e1079`) are
  verified; only that member is read, copied out by name, so no archive path is
  ever used as a file path. Stored as `pyannote_segmentation_3_0.onnx`.

## 5. Measured

On the eval set (an owner and one other speaker, 16 kHz):

5.1 **Whole-take clustering** of word-span embeddings with the owner's cluster
picked by anchors: about 1% of the other speaker's words leak into the
transcript and about 99% of the owner's clear words are kept, on takes of 60 s
or longer, with about 30 s or more of the owner's anchors. All numbers in this section were
measured with about 30 s of owner anchors; how many feedback presses that is in
use has not been measured.
5.2 **Overlap**, with real large-v3 as the ASR. The other voice 7 dB below the
owner: ASR on the mixture keeps 93.7% of the owner's overlapped words and span
attribution keeps 91.0%. The other voice as loud as the owner or louder (0 and
+6 dB): 50.6% are kept. Word-level re-attribution was worse and is rejected.
Extracting the owner from overlap regions (PS4, re-transcribed) would raise the
hard case to about 65% but needs an overlap detector nobody has built
(`docs/BACKLOG.md`).
5.3 **Real takes, no ground truth.** Anchors from other takes of the same desk
and day; word lists placed every 0.45 s. Takes where the owner speaks
throughout kept 88 of 97 and 117 of 155 words; two takes of mostly other people
kept 18 of 596 and 45 of 686, which matches the share of owner speech an earlier
analysis gave those takes (6% and 19%). Anchors taken from a studio-clean clip of
the owner instead kept 0 of 686: the channel matters (6.7). Cost: 309 s of take
in 3.8 s wall, 14.6 s CPU (4 threads).

5.4 **Overlap drop** (2.5), long takes, attribution plus this rule: the other
voices' words leaking into the transcript fell from 9.4% to 2.9%; the owner's
clear words kept fell from 94.1% to 91.1%; 86-91% of the overlapped words were
removed. The detector costs about 1% of the take's duration in CPU (5 s hop).

5.5 **Why Solo decides after transcription, not before sending.** A filter
that gates the audio before it reaches Deepgram was measured against the
judge with the same CAM++ model, the same press-derived banks (10-15 anchors,
2 negatives) and held-out takes (thresholds tuned on the other half). The
filter was given its best honest version: 1-2 s windows, at most 2 s of
lookahead, five score forms, smoothing, hysteresis, and a streaming overlap
detector. A word counted as sent when half of it passed, which flatters the
filter, since real ASR loses more on chopped audio. Clear words, 95% CI:

| Bank | | Owner kept | Other leaked |
|---|---|---|---|
| 48 s | judge | 89.4% | 3.8% [1.6, 6.2] |
| 48 s | pre-send filter | 89.7% | 6.7% [2.7, 11.9] |
| 32 s | judge | 92.2% | 4.8% [1.6, 9.1] |
| 32 s | pre-send filter | 87.6% | 13.9% [5.5, 23.9] |

Held to the judge's owner recall, the filter leaks 10-15% against 4-5%. Held
to the judge's leak, it keeps 5-15 points fewer owner words. Inside overlap it
cannot tell voices apart and keeps 25-32% of the other voice's words (the
judge 4-5%). It costs about 37% of 4 threads while recording; the judge spends
about 8% of the take's duration once, at stop. Short windows are the reason: CAM++ similarities of 1-2 s
pieces overlap heavily between voices, while the judge clusters whole
ASR-cut spans across the take. One owner, one stranger, 20 synthetic takes.

## 6. Known limits

6.1 **Overlap words are given up.** They used to be kept about half the time
where the other voice was as loud as the owner's (5.2); now they are dropped on
purpose (2.5), at the price in 5.4. Extracting the owner from them is
`docs/BACKLOG.md`.
6.2 **Takes under 60 s are less reliable.** Few spans give the clustering little
to average; a short take can keep a stranger's span or drop the owner's. More
anchors, from more presses (3.1), are what narrow the gap.
6.3 **One owner and one stranger.** The test data held one owner and one
stranger voice; how the threshold behaves with several is not measured.
6.4 **The ASR in the tests was a proxy.** The overlap numbers come from large-v3,
not from Deepgram's live model that transcribes the real take. The limits of
7.4 were measured on synthetic mixes of those two voices, with proxy word times
(words placed at fixed steps), not on live takes.
6.5 **Local assist takes cannot be judged.** The local live transport emits
segments without word times, so with Solo on its envelope carries
`failed: true` and the transcript keeps every voice.
6.6 **A re-decoded saved recording is not filtered.** Re-transcribing from
History decodes the whole room; the audio is the owner's to re-judge.
6.7 **Anchors must come from this microphone.** The feedback press takes them
from the owner's own takes for that reason; a voice taken from another device or
a clean recording will not match the room's channel and can drop the owner.

## 7. The owner's feedback

7.1 **Every live take keeps its words.** After a live take whose envelope has
word times, Solo on or off, the take's word list `{word, start, end}` is filed
as `<stem>.words.json` beside the saved recording (`backend/voice_feedback.py`),
with `verdict` per word (`owner`, `other`, `overlap`) when Solo ran. The words
wait in memory under the live session id from the envelope until the recording
is saved (`_save_recording_audio_source`), and the name is the recording's own
stem, so what finds, renames or deletes a recording's siblings carries the
sidecar (the all-recordings delete moves it aside with the audio and puts it
back when the recording cannot go).

7.2 **The hotkey "this is mine".** The third global hotkey, defined in
`desktop/shortcut-defaults.json` (Control+Alt+Shift+F on Windows and Linux,
Alt+Up on macOS) and configurable beside the others (Settings, Shortcuts).
Pressed on selected text in any app, the desktop copies the selection through
the platform copy keystroke (the tools the paste path uses; macOS needs the
permission the paste already needs), reads the clipboard, puts the user's
clipboard back and asks the backend (`POST /api/voice/feedback`).

7.3 **Matching.** The selection is compared with the training takes first and
then with the sidecars of ALL recordings, newest first, as lower-cased,
punctuation-free tokens with `difflib`'s `SequenceMatcher`; the take holding the
most of the selection wins, and at least 3 words, and half of the selection,
must match. The search stops at the first take that holds the whole selection,
so a recent take costs a read or two and an old one is still found. A sidecar
whose words (a hash of the word texts and times, so a rename of the recording
does not matter) a training take already holds is the same take. No match or no
recording audio is said on the capsule and keeps nothing.

7.4 **The training set (`DATA_DIR/voice_feedback/<id>/`).** A match that is not a
training take yet sets a copy of the take aside at once, so the original may be
renamed, deleted or overwritten: `take.wav`, `words.json` (every word, with
Solo's verdict where there was one), `item.json` (the marks: the indices of the
words the owner marked) and, once processed, `embeddings.npz` (the anchor rows,
the negative rows, the owner seconds, the model mark). A take without valid
embeddings is pending; a take of another model or with a damaged cache is
pending again. A queue item written by an older build, with its legacy `slot`,
is simply a training take.

*Processing.* In the background, one pending take at a time, oldest first, from
the start of the app, so a restart loses nothing. The marked words (overlap
words skipped) are embedded by the span rules of 2.1 and are the take's anchors.
A take that yields no anchors stores no negatives. The rest of that take is
"probably not the owner": its spans are embedded and only those whose cosine
similarity to EVERY owner anchor is below `1 - CLUSTER_DISTANCE` - spans the
clustering would not merge - are its negatives (2.6). When the banks are
derived, a negative that resembles ANY anchor of the other takes too is left
out. Unselected text can be the owner's own misrecognised speech, and what
resembles the owner must not be held against them. A take is never deleted by
processing; an unreadable one is dropped, one that waits on the machine (the
embedder cannot load, the cache will not save) stays pending.

*The cycle (FIFO by take).* The newest `TRAINING_TAKES = 10` takes are kept, and
at most `TRAINING_DISK_MB = 600` of training audio. The oldest take is evicted
while either limit is exceeded; the take just added (or marked again) is never
evicted, and if it alone is over the disk limit it is kept and the log says so.
Why these numbers (measured, `scratchpad/r4`): recall plateaued by about 20-120
s of owner anchors; 100 anchors at about 2.9 s each is about 240 s, headroom for
real-world variety, and 10 takes hold that at the measured average; the bank
size costs under 0.5 s of clustering on a 30-minute take; negatives arrive at
about 1.9 per take, so 120 is ample; 600 MB covers 10 takes of up to about 30
minutes at 32 KB/s. Caveats: one owner and one stranger, synthetic mixes, proxy
word times (6.3, 6.4).

7.5 **Re-marking and the original view.** Bad takes happen, so the owner can
always see a take's ORIGINAL transcript. A recording with a words sidecar has an
"Original" toggle in History's viewer (`GET /api/recordings/<name>/words`, same
auth and path containment as the other recording routes). It shows every word of
the take as ordinary selectable text: words Solo dropped are dimmed, with the
reason (another voice, or overlap) on hover, and words that a training take
marks as the owner's are highlighted. Selecting words there and pressing the
hotkey is how "Solo dropped my words" is fed back, and the press works on any
recording, however old.

A press on a take that is already a training take (matched by the word hash)
unions the new marks into its marks, clears its embeddings, makes it the newest
for the cycle, and the background processing recomputes it. "Reset marks" in
the viewer (shown only when the recording is a training take) removes that
training take (`DELETE /api/voice/training/<id>`); the owner can then select and
press again. The view shows the state as of the toggle: switch Original off and
on to see a fresh press.

7.6 **Not measured.** The matcher, the training set and the negatives rule are covered
by unit tests only; how much the rejections help in a real room has no number
yet.

## 8. Not verified

* How many feedback presses give the quality of section 5 (about 30 s of owner
  anchors) is not measured; the numbers there predate the hotkey-only
  enrolment. The limits of 7.4 rest on synthetic mixes, not on live takes.
* The negatives rule (2.6) and what the rejections add in a real room.
* One owner and one stranger only (6.3), and a proxy ASR for the overlap numbers
  (6.4).
* The Original view and Reset marks have unit tests of their rendering rules and
  markup, not a walk-through in the running app.
* Solo on with nothing learned (1.4a) is covered by unit tests, not by a live
  take.
* The Settings card and the stop note have unit tests of their text, not a
  walk-through in the running app.
