# Backlog

Work that is written down and **not planned**. Nothing here has a date, an
owner, or a byte of implementation in this tree; a line leaves this file only
when it is picked up, and then it is planned like any other change.

## Partners while paused

- **The want.** Connect the people in the room to a take that is held, so a
  conversation is joined instead of started over.
- **State.** Not planned. Nothing of it exists: the live socket takes one
  client (`backend/main.py`, `/ws/transcribe`), there is no join, invite, room
  or participant route anywhere, and `docs/SOLO.md` decides which voices are
  *kept in a transcript* — never who may connect.
- **Would touch.** The recording FSM (`desktop/recording-status.js`), the live
  socket contract, and Solo's end-of-take attribution.

## Recording pause

- **The want.** Hold a take instead of stopping it: one recording, resumed
  where it was left.
- **State.** Not planned. The FSM has no `PAUSED` member
  (`desktop/recording-status.js`); auto-stop on silence ends a take
  (`README.md:25`), and nothing suspends one.
- **Would touch.** The FSM, the final envelope
  (`contracts/live-final-envelope.json`), and the renderer's one recording
  state line.

## Solo: extract the owner from overlapped speech

- **The want.** Words said while another voice talks over the owner survive
  Solo's attribution more often. Measured with real large-v3 on the eval set:
  with the other voice 7 dB below the owner, ASR on the mixture keeps 93.7% of
  the owner's overlapped words and span attribution keeps 91.0%; with the other
  voice as loud as the owner or louder (0 / +6 dB) only 50.6% are kept.
  Word-level re-attribution was worse and is rejected.
- **State.** Not planned. Overlap is now detected and dropped
  (`docs/SOLO.md` 2.5), the owner's overlapped words with it. PS4
  target-speaker extraction on those regions, re-transcribed, would raise the
  hard case to about 65% and win them back.
- **Would touch.** `backend/voice_attribution.py` and `_apply_solo_attribution`
  in `backend/main.py`.
