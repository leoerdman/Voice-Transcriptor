# Solo — the contract as it stands

Solo keeps only the owner's voice and withholds the rest. This file is the
contract the code is checked against; the design that came before it — three
settings slots with a six-second press, a room-derived scale, hand-picked
threshold pairs — is kept in `docs/archive/SOLO_FIRST_DESIGN.md` for the record
and is **not** a description of what runs. Read it as history, never as spec.

## 1. What Solo promises

1.1 **Only the owner's voice reaches the provider.** A window that is not his is
zeroed in the forwarded copy; the take on disk keeps every byte, and the byte
count stands.
1.2 **The take is untouched.** Solo never edits, trims or re-encodes a
recording. What it refused is still there, and History still has it.
1.3 **A refusal is never silent.** The pane says what was withheld and how much.
1.4 **Off is no object at all** — not a filter that copies. With Solo off the
receive loop runs exactly the bytes it always ran.
1.5 **No API call, no cost, no text.** The decision is a cosine between
embeddings computed here.
1.6 **Nothing is inferred about a person.** A track is created by an act of the
owner's, and by nothing else.
1.7 **The transcript is built from the forwarded copy.** 1.2 keeps the room in
the take, so the take is never what a repair pass decodes: the finalize-time
recovery reads the gate's own output, and a stop that never received an
envelope delivers the gated live reading instead of re-transcribing the saved
audio. Zeroing the wire and then restoring the room from disk is the same
failure at one remove.

## 2. How a track is made

2.1 A track comes from **one take**: the owner presses *That is me* while
recording, the press keeps the seconds the gate itself was handed, and a name is
asked straight after. Measured 2026-12-03 on the labelled refs: the same voice
through the take's channel agrees with itself at 0.58–0.65, and a track stored
from a later session scored its own owner at only 0.20–0.22 while an unrelated
voice sat at 0.12–0.16. A stored track is therefore a weak cross-session ruler,
not an identity.
2.2 **Two seconds is the floor** (`CLAIM_MIN_SECONDS`). The button counts them
itself, from the moment the take starts, and says how many it has.
2.3 **Settings records nothing.** Seven rows, one switch and one Remove each. An
empty row says where a track comes from.
2.4 **A full store refuses the save** (409) instead of overwriting a track.
2.5 A track is stored with **the numbers its own take measured**: `self_floor`
(how alike the voice's own windows are) and `level_db` (the level it spoke at).
A track written without them cannot be switched on, so the press never writes
zeros.

## 3. How the gate decides

3.1 **The reference is the enrolled voice.** Every window is scored by its
cosine to the track the owner saved, read as a z against the cohort of other
voices: "closer to my recorded voice than the average stranger is". The track
decides; the cohort only fixes the scale, so a microphone or a day cannot move
the line. This is the gate the owner asked for: not who is talking in the room,
but whether this is the voice he recorded.
3.2 **A claim replaces the track** for the rest of the take, and the name step
makes that voice the enabled track. The press keeps the clearest ten seconds of
the **last thirty**, not the loudest ten seconds anywhere in the take: a press
after speaking must not pull an earlier neighbour.
3.3 **No shrug band.** `TRACK_OPEN_Z` and `TRACK_CLOSE_Z` are both 1.0: a window
that is not clearly the track is not forwarded. Measured 2026-12-03 on the
labelled refs: with a 0.5 close the other voice kept 73% of its audio through
the 0.5?1.0 band; without the band, 17.7%.
3.4 **Every window is judged.** The session level test is not a skip test: a
voice across the room is exactly what it calls unvoiced. Skipping those hops
forwarded 184 of 184 of the other speaker's hops while the scorer was refusing
him at 0.2?0.3 (measured 2026-12-03).
3.5 **A hop in a refused window is zeroed whether or not the level test calls it
voiced.** Zeroing room tone costs nothing; forwarding a refused turn costs the
feature.
3.6 **Every learned track counts, but not its prototypes.** A window that
matches any saved version is the owner's. The prototypes are not used as
identity: a prototype from a take that held the room is a second way to say
"the room is him" ? measured 2026-12-03, the other voice kept 73% with them
against 17.7% without.
3.7 **A track is a model of a voice, not of a room.** The enabled track was
learned from a take that already held other voices: today's 269 s conversation
scored z 1.29 against it (75% of windows at z ? 1), while the owner's own older
recordings scored 0.10?0.30. It must be re-learned from a clean sample on the
dictation microphone; with such a track the same conversation is refused.

## 4. Measured, on this desk

4.1 Cross-session identity with a stored track is weak on every model shipped
here: on the seven labelled refs the equal-error rate was 18?23% (CAM++ zh_en
advanced, WeSpeaker CAM++/ResNet34, ERes2Net, TitaNet). The stored profile
scored its own owner at 0.20?0.22 and an unrelated voice at 0.12?0.16. A hard
per-window threshold cannot be made from that.
4.2 With a **clean same-channel track**, the cohort z separates: the owner's
windows sat at 0.66?2.45 and an unrelated voice at ?0.92 to 0.83.
4.3 Same clean track, live gate on the labelled refs: the 269 s conversation
kept 6.2% of its audio (was 98.6% with the room-trained track and the
opening-voice rule), the owner's own take 100%, another owner take 91.9%, the
other voice 17.7% (was 73%). The remaining leak is the opening two seconds and
the one-second tail at every turn.
4.4 These numbers move with the microphone and the room. They are the record of
one desk on one day, not constants: measure again before trusting them
elsewhere.
