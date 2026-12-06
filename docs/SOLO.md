# Solo — the contract

With a voice enabled, the provider gets the owner's voice extracted from the
room, not a gated copy of the room. Section 5 says how far that holds.

## 1. What Solo promises

1.1 **Extracted, not judged.** `backend/voice_extract.py` runs PS4 (a
target-speaker network conditioned on the owner's embedding) on the live
stream and keeps the part of it that is the owner. Near voices are removed;
far-field voices and overlap are not reliably (5.4, 5.5).
1.2 **Same bytes out as in.** The forwarded copy has the take's length and
order, so `bytes_sent` and every provider offset stay on the take's timeline.
1.3 **The take on disk is untouched.** Solo never edits a recording; History
still has every word.
1.4 **Fail closed.** A block whose voiced frames come out more than 10 dB
below the input (`RESIDUE_DB`) is the room's residue and is zeroed; a gate that
falls behind withholds what it cannot process (`MaskWorker.degraded`).
1.5 **No owner yet means passthrough until "That is me".** With the models
present every take gets an extractor; with no voice enabled it forwards the
stream untouched, so the first press can make the first voice. The press
switches it to extraction from that moment on.
1.6 **No models is no object.** `recording_voice_mask()` is `None` and the
receive loop runs the bytes it always ran; with a voice enabled that is a
warning, the take is forwarded unmasked, nothing else breaks.
1.7 **The transcript is built from the forwarded copy.** The finalize-time
recovery reads the gate's own output (the solo spool), never the unfiltered
take, or the room would come back.
1.8 **One call site.** `_forward_pcm` -> `MaskWorker` -> `VoiceExtractor`,
in both live transports.
1.9 **Nothing leaves the machine.** No API call, no cost.

## 2. The voiceprint

2.1 Made by one act: the owner presses **That is me** during a take. The press
takes the clearest 10 s of the last 30 (`claim_audio`), embeds them with the PS4
encoder and hands the embedding to the running extractor, so it applies at once.
Two seconds is the floor (`CLAIM_MIN_SECONDS`).
2.2 Saving the claim (`/api/voice/claim/save`) writes the press's audio as
`voice_profiles/slot{n}-{UTC}.wav` (16 kHz mono PCM16) and stores
`{name, vector, capture}` with the PS4 embedding as `vector`, then enables the
slot. A full store (7) refuses with 409.
2.3 `voice_profiles.json` carries `"model": "ps4"`. A file without it (CAM++
vectors from the old gate are also 192-d, in another space) reads as no
profiles; the owner presses once more.
2.4 Settings records nothing; it switches and removes.

## 3. The model

PS4 (Ning et al. 2026, Apache-2.0): BSRNN conditioned on an ECAPA embedding,
two ONNX graphs in `models/` (gitignored): `tse_ps4_encoder.onnx`,
`tse_ps4_separator.onnx`. Export from the checkpoint with the plugin venv:

    python -I backend/tools/export_tse_onnx.py <checkpoint.pt> [--out models]

STFT, iSTFT and log-mel run in numpy; the runtime needs only onnxruntime.
`voice_extract.models_present()` is the one test of whether Solo can run.

## 4. Latency

The separator is bidirectional, so each 2 s block is cut from a run over 1 s of
history, the block and 0.5 s of lookahead (`BLOCK_MS`, `LEFT_MS`, `RIGHT_MS`),
three blocks at a time (`WORKERS`). Block plus lookahead, 2.5 s, is the delay
at steady state when the CPU keeps up; see 5.3 for when it does not.

## 5. Measured

Owner's labelled refs on this desk (`owner*`, `leo*`, 16 kHz), streaming path,
ONNX, enrolment from 10 s of a room take as the press would take it.

5.1 **Parity.** `TargetSpeakerModel` end to end vs PS4's own `inference.py`
model: 2.3e-6 (output peak 0.77). ONNX vs torch: encoder 4.6e-6, separator 4.4e-5 (spectrum scale
10); numpy log-mel vs torch 3.8e-4; istft(stft(x)) 6e-8.
5.2 **Energy kept on voiced frames / share zeroed, at `RESIDUE_DB` -10:**
owner +0.3 dB / 38% (the zeroed share is his pauses); owner in the room
+0.7 dB / 38%; Leo at the mic -21.4 dB / 98%; Leo in the room -3.1, -12.0,
-19.0 dB / 52%, 94%, 91% on the three room refs. Whisper-small words, in -> out:
owner 16 -> 12, owner in the room 44 -> 29, Leo 17 -> 2, Leo in the room
49 -> 24, 19 -> 1, 33 -> 2.
5.3 **Speed: not real time on this CPU under load.** The separator costs about
0.8 s per second of audio it runs over (onnxruntime, 4 threads, i7-13650HX);
with context every block pays 1.75x. Measured real-time factor 1.4 (1 worker,
~40% background load) to 1.6 (3 workers, ~80% load); no unloaded figure was
obtained. A stream that falls behind degrades and withholds (1.4).
5.4 **Overlap.** Owner and Leo in the room summed: SI-SDR of the owner went
+0.1 -> -2.5 dB at equal level, -5.8 -> 0.0 dB with Leo 6 dB louder. Separation of
two speakers talking at once is not achieved.
5.5 **Known failure: Leo in the room.** The model scores far-field Leo as the
owner on about half of one ref; no threshold removes him without cutting the
owner. Enrolment from a different microphone condition (clean mic vs room) cut
the owner in the room to a -15 dB median: enrol from the live stream.

## 6. Superseded

The cosine gate (CAM++ score per 2 s window, cohort z, threshold tuner) leaked
the room and cut the owner (18-23% equal error across sessions on this desk)
and was removed; its history is in git.
