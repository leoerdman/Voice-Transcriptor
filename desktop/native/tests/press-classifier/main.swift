// Drives PressClassifier through the press sequences a mouse and a
// trackpad really produce. Built and run by desktop/screen-input.test.js;
// prints one "ok <name>" per case and exits non-zero on the first failure.

import CoreGraphics
import Foundation

typealias D = PressClassifier.Decision

typealias Step = (PressClassifier.Kind, Double, Double, D)

func fail(_ message: String) -> Never {
  FileHandle.standardError.write("FAIL \(message)\n".data(using: .utf8)!)
  exit(1)
}

// Every hardware event has a timestamp of its own; the suite hands each
// step a fresh one, the way the window server does.
var clock: UInt64 = 1_000_000

func play(_ name: String, _ c: inout PressClassifier, _ steps: [Step]) {
  for (i, step) in steps.enumerated() {
    clock += 1_000
    let got = c.classify(step.0, at: CGPoint(x: step.1, y: step.2), stamp: clock)
    if got != step.3 { fail("\(name) step \(i): expected \(step.3), got \(got)") }
  }
}

func run(_ name: String, controls: [CGRect] = [], discs: [PressClassifier.Disc] = [], _ steps: [Step]) {
  var c = PressClassifier(dragThreshold: 5)
  c.controls = controls
  c.discs = discs
  play(name, &c, steps)
  print("ok \(name)")
}

/// macOS switches the tap off after `before` and back on: `interrupt`
/// must report `abandoned`, and `after` must classify from that state.
func runInterrupted(
  _ name: String, controls: [CGRect] = [], _ before: [Step],
  buttonDown: Bool, abandoned: PressClassifier.Abandoned, after: [Step],
  outcome: PressClassifier.Outcome? = nil
) {
  var c = PressClassifier(dragThreshold: 5)
  c.controls = controls
  play(name, &c, before)
  let got = c.interrupt(buttonDown: buttonDown)
  if got != abandoned { fail("\(name) interrupt: expected \(abandoned), got \(got)") }
  play(name + " (after)", &c, after)
  if let outcome = outcome, c.lastOutcome != outcome {
    fail("\(name): expected outcome \(outcome), got \(String(describing: c.lastOutcome))")
  }
  print("ok \(name)")
}

// BetterTouchTool's double-tap-and-drag (system tap-drag off): the second
// press is POSTED by BTT, this helper holds it, so the window server never
// knows the button is down and the finger's movement arrives as plain
// `mouseMoved` — 2026-11-20 15:36, four presses logged `click drags=0`.
run("a posted press that moves as mouseMoved draws", [
  (.down, 200, 200, .hold),
  (.up, 200, 200, .replayClick),
  (.down, 200, 200, .hold),
  (.moved, 202, 201, .hold),
  (.moved, 220, 200, .strokeStart(from: CGPoint(x: 200, y: 200))),
  (.moved, 260, 230, .strokeMove),
  (.dragged, 270, 235, .strokeMove),
  (.up, 270, 235, .strokeEnd),
])

run("hover with no press held passes, and does not start a stroke", [
  (.moved, 100, 100, .pass),
  (.moved, 160, 140, .pass),
  (.down, 160, 140, .hold),
  (.up, 160, 140, .replayClick),
  (.moved, 200, 200, .pass),
])

run("a held press that only hovers under the threshold is still a click", [
  (.down, 100, 100, .hold),
  (.moved, 102, 101, .hold),
  (.up, 102, 101, .replayClick),
])

run("a click is replayed to the app underneath", [
  (.down, 100, 100, .hold),
  (.up, 100, 100, .replayClick),
])

run("a jitter under the threshold is still a click", [
  (.down, 100, 100, .hold),
  (.dragged, 102, 101, .hold),
  (.up, 102, 101, .replayClick),
])

run("press and drag is a stroke from the press point", [
  (.down, 100, 100, .hold),
  (.dragged, 103, 100, .hold),
  (.dragged, 110, 100, .strokeStart(from: CGPoint(x: 100, y: 100))),
  (.dragged, 140, 120, .strokeMove),
  (.up, 150, 120, .strokeEnd),
])

// Trackpad tap-to-click "double-tap and drag": tap (down/up), then a
// second press that is held and moves. The first tap reaches the app as a
// click; the second press draws.
run("double-tap and drag draws", [
  (.down, 200, 200, .hold),
  (.up, 200, 200, .replayClick),
  (.down, 200, 200, .hold),
  (.dragged, 220, 210, .strokeStart(from: CGPoint(x: 200, y: 200))),
  (.dragged, 260, 230, .strokeMove),
  (.up, 260, 230, .strokeEnd),
])

run("a double-click without moving stays two clicks", [
  (.down, 50, 50, .hold),
  (.up, 50, 50, .replayClick),
  (.down, 50, 50, .hold),
  (.up, 50, 50, .replayClick),
])

let capsule = CGRect(x: 600, y: 900, width: 134, height: 30)

// The capsule's screen button, tapped: never delivered through the window
// server (which would activate the app and raise its main window).
run("a press on our own control is a tap delivered in-process", controls: [capsule], [
  (.down, 720, 915, .hold),
  (.up, 720, 915, .tap(at: CGPoint(x: 720, y: 915))),
  (.down, 100, 100, .hold),
  (.up, 100, 100, .replayClick),
])

run("a jitter on a control is still a tap", controls: [capsule], [
  (.down, 720, 915, .hold),
  (.dragged, 722, 916, .hold),
  (.up, 722, 916, .tap(at: CGPoint(x: 720, y: 915))),
])

run("a press that wanders off a control taps nothing", controls: [capsule], [
  (.down, 720, 915, .hold),
  (.dragged, 720, 700, .hold),
  (.up, 720, 700, .hold),
])

run("a drag that ends on a control is still a stroke", controls: [capsule], [
  (.down, 100, 100, .hold),
  (.dragged, 300, 500, .strokeStart(from: CGPoint(x: 100, y: 100))),
  (.dragged, 610, 910, .strokeMove),
  (.up, 610, 910, .strokeEnd),
])

// A stroke's number on the screen: a press on it deletes the stroke in the
// shell, so it is a tap like the palette's — never a click the app
// underneath gets, never the start of a stroke.
let number = PressClassifier.Disc(center: CGPoint(x: 400, y: 300), radius: 10)

run("a press on a stroke's number is a tap, not a click", discs: [number], [
  (.down, 404, 303, .hold),
  (.up, 404, 303, .tap(at: CGPoint(x: 404, y: 303))),
])

run("a press on a stroke's number that moves never draws", discs: [number], [
  (.down, 400, 300, .hold),
  (.dragged, 450, 340, .hold),
  (.moved, 480, 360, .hold),
  (.up, 480, 360, .hold),
])

// The corner of the number's bounding square is outside its circle.
run("a press just outside a number's circle is a click", discs: [number], [
  (.down, 408, 308, .hold),
  (.up, 408, 308, .replayClick),
])

run("hover is reported on a number and once on leaving it", discs: [number], [
  (.moved, 300, 300, .pass),
  (.moved, 395, 300, .hover),
  (.moved, 401, 301, .hover),
  (.moved, 430, 300, .hover),
  (.moved, 460, 300, .pass),
])

run("no hover is reported while a press is in progress", discs: [number], [
  (.down, 300, 300, .hold),
  (.moved, 302, 300, .hold),
  (.dragged, 400, 300, .strokeStart(from: CGPoint(x: 300, y: 300))),
  (.moved, 400, 301, .strokeMove),
  (.up, 400, 301, .strokeEnd),
  (.moved, 401, 301, .hover),
])

// The helper asks again when the shell sends new discs: a stroke that
// ends, or is deleted, under a pointer that does not move.
do {
  let name = "a number appearing or vanishing under a still pointer is reported"
  var c = PressClassifier(dragThreshold: 5)
  let still = CGPoint(x: 400, y: 300)
  if c.hover(at: still) { fail("\(name): reported with no number there") }
  c.discs = [number]
  if !c.hover(at: still) { fail("\(name): a number under the pointer was not reported") }
  c.discs = []
  if !c.hover(at: still) { fail("\(name): the number leaving was not reported") }
  if c.hover(at: still) { fail("\(name): reported again with nothing to change") }
  print("ok \(name)")
}

// A trackpad drag whose press this tap never saw as its own (drag lock,
// three-finger drag, a double-tap-drag that starts with the movement).
run("a drag with no press seen still draws, and its release passes on", [
  (.dragged, 300, 300, .strokeStart(from: CGPoint(x: 300, y: 300))),
  (.dragged, 340, 320, .strokeMove),
  (.up, 340, 320, .strokeEndPassingUp),
])

// Another app's event tap (BetterTouchTool on the user's Mac keeps a
// modifying one on left-button events at the session level) can take the
// click this helper replays and post it again with its OWN user data in
// place of this helper's marker. The press comes back carrying the
// replayed events' timestamps. Classified as a new press, it was held and
// replayed again — a loop that logged ~20,800 "press outcome=click" lines
// in two bursts of one take (2026-11-20 14:55) and warped the cursor back
// to the press point on every round. A replayed event is recognised by
// its timestamp and passes; the press in progress is untouched.
do {
  let name = "a replayed click that comes back re-posted is passed, not pressed again"
  var c = PressClassifier(dragThreshold: 5)
  let downAt: UInt64 = 7_000_000
  let upAt: UInt64 = 7_050_000
  func step(_ kind: PressClassifier.Kind, _ x: Double, _ stamp: UInt64, _ want: D) {
    let got = c.classify(kind, at: CGPoint(x: x, y: 100), stamp: stamp)
    if got != want { fail("\(name): \(kind) at \(x) stamp \(stamp): expected \(want), got \(got)") }
  }
  step(.down, 100, downAt, .hold)
  step(.up, 100, upAt, .replayClick)
  if c.lastOutcome != .click { fail("\(name): the click itself has no outcome") }
  // The echo, several rounds of it: nothing is held, nothing replayed,
  // and no press is reported for it.
  for _ in 0..<3 {
    step(.down, 100, downAt, .pass)
    step(.up, 100, upAt, .pass)
    if c.lastOutcome != nil { fail("\(name): the echo reported an outcome") }
  }
  // The user's own next press — the hold of a double-tap-and-drag —
  // draws one stroke, and an echo arriving in the middle of it neither
  // ends it nor starts another.
  step(.down, 100, 7_200_000, .hold)
  step(.dragged, 130, 7_210_000, .strokeStart(from: CGPoint(x: 100, y: 100)))
  step(.up, 100, upAt, .pass)
  step(.down, 100, downAt, .pass)
  step(.dragged, 160, 7_220_000, .strokeMove)
  step(.up, 160, 7_230_000, .strokeEnd)
  if c.lastOutcome != .stroke { fail("\(name): expected one stroke, got \(String(describing: c.lastOutcome))") }
  // Every echo is counted for the helper's log line, once.
  let echoes = c.takeEchoes()
  if echoes != 8 { fail("\(name): expected 8 echoes counted, got \(echoes)") }
  if c.takeEchoes() != 0 { fail("\(name): echoes counted twice") }
  print("ok \(name)")
}

run("a release with no press seen passes", [
  (.up, 1, 1, .pass),
])

// The helper reports `lastOutcome` on every release it sees. A stray
// release after a finished press ends no press, so it has no outcome —
// it used to repeat the previous press's ("press outcome=click" x13 in
// one millisecond in the user's log).
do {
  let name = "a stray release after a click reports no second outcome"
  var c = PressClassifier(dragThreshold: 5)
  play(name, &c, [(.down, 100, 100, .hold), (.up, 100, 100, .replayClick)])
  if c.lastOutcome != .click { fail("\(name): the click itself has no outcome") }
  play(name, &c, [(.up, 100, 100, .pass), (.up, 100, 100, .pass)])
  if c.lastOutcome != nil { fail("\(name): expected no outcome, got \(String(describing: c.lastOutcome))") }
  print("ok \(name)")
}

// macOS switched the tap off in the middle of a stroke (a late callback,
// Secure Input). The stroke ends at its last point, and the next press —
// a trackpad double-tap-and-drag — draws from a clean state instead of
// inheriting the dead stroke's phase.
runInterrupted("a tap switched off mid-stroke ends the stroke and the next drag draws", [
  (.down, 100, 100, .hold),
  (.dragged, 120, 100, .strokeStart(from: CGPoint(x: 100, y: 100))),
  (.dragged, 150, 110, .strokeMove),
], buttonDown: false, abandoned: .stroke(at: CGPoint(x: 150, y: 110)), after: [
  (.down, 200, 200, .hold),
  (.up, 200, 200, .replayClick),
  (.down, 200, 200, .hold),
  (.dragged, 220, 210, .strokeStart(from: CGPoint(x: 200, y: 200))),
  (.up, 230, 210, .strokeEnd),
])

// The release went past the switched-off tap: nothing of the old press is
// left, and a drag that follows is a fresh stroke of its own.
runInterrupted("a held press whose release went past the tap is handed over", [
  (.down, 100, 100, .hold),
], buttonDown: false, abandoned: .heldPress(buttonDown: false), after: [
  (.dragged, 300, 300, .strokeStart(from: CGPoint(x: 300, y: 300))),
  (.up, 300, 300, .strokeEndPassingUp),
])

// The button is still down: the replayed press belongs to the app now, so
// the rest of it passes through untouched.
runInterrupted("a held press still down passes through to its release", [
  (.down, 100, 100, .hold),
], buttonDown: true, abandoned: .heldPress(buttonDown: true), after: [
  (.dragged, 140, 100, .pass),
  (.up, 140, 100, .pass),
], outcome: .handedOver)

runInterrupted("a press on a control cut by the tap taps nothing", controls: [capsule], [
  (.down, 720, 915, .hold),
], buttonDown: false, abandoned: .controlPress, after: [
  (.up, 720, 915, .pass),
])

runInterrupted("an idle tap switched off abandons nothing", [], buttonDown: false, abandoned: .none, after: [
  (.down, 10, 10, .hold),
  (.up, 10, 10, .replayClick),
])

// ── hands-free (left Option held) ───────────────────────────────────────

func runHandsFree(_ name: String, controls: [CGRect] = [], discs: [PressClassifier.Disc] = [],
                  _ steps: [Step], outcome: PressClassifier.Outcome? = nil) {
  var c = PressClassifier(dragThreshold: 5)
  c.controls = controls
  c.discs = discs
  c.handsFree = true
  play(name, &c, steps)
  if let outcome = outcome, c.lastOutcome != outcome {
    fail("\(name): expected outcome \(outcome), got \(String(describing: c.lastOutcome))")
  }
  print("ok \(name)")
}

runHandsFree("hands-free: a press and drag is the app's, not a stroke", [
  (.down, 100, 100, .pass),
  (.dragged, 200, 180, .pass),
  (.moved, 210, 190, .pass),
  (.up, 210, 190, .pass),
], outcome: .passedThrough)

runHandsFree("hands-free: a stroke's number is not a control", discs: [PressClassifier.Disc(center: CGPoint(x: 50, y: 50), radius: 12)], [
  (.moved, 50, 50, .pass),
  (.down, 50, 50, .pass),
  (.up, 50, 50, .pass),
], outcome: .passedThrough)

runHandsFree("hands-free: the capsule and palette still tap", controls: [CGRect(x: 700, y: 900, width: 80, height: 30)], [
  (.down, 720, 915, .hold),
  (.up, 720, 915, .tap(at: CGPoint(x: 720, y: 915))),
])

runHandsFree("hands-free: a drag with no press seen passes", [
  (.dragged, 300, 300, .pass),
  (.up, 300, 300, .pass),
])

do {
  let name = "hands-free: a press begun before it keeps drawing, the next press passes"
  var c = PressClassifier(dragThreshold: 5)
  play(name, &c, [(.down, 100, 100, .hold), (.dragged, 140, 100, .strokeStart(from: CGPoint(x: 100, y: 100)))])
  c.handsFree = true
  play(name, &c, [(.dragged, 160, 100, .strokeMove), (.up, 160, 100, .strokeEnd), (.down, 10, 10, .pass)])
  print("ok \(name)")
}

do {
  let name = "hands-free: a press made hands-free stays the app's after Option is let go"
  var c = PressClassifier(dragThreshold: 5)
  c.handsFree = true
  play(name, &c, [(.down, 100, 100, .pass)])
  c.handsFree = false
  play(name, &c, [(.dragged, 200, 100, .pass), (.up, 200, 100, .pass), (.down, 10, 10, .hold)])
  print("ok \(name)")
}

do {
  let name = "hands-free: a hover on a number is cleared once"
  var c = PressClassifier(dragThreshold: 5)
  c.discs = [PressClassifier.Disc(center: CGPoint(x: 50, y: 50), radius: 12)]
  play(name, &c, [(.moved, 50, 50, .hover)])
  c.handsFree = true
  play(name, &c, [(.moved, 51, 50, .hover), (.moved, 52, 50, .pass)])
  print("ok \(name)")
}

// HandsFreeKey: left Option alone turns it on; a chord spoils the hold.
func expectKey(_ name: String, _ got: Bool?, _ want: Bool?) {
  if got != want { fail("\(name): expected \(String(describing: want)), got \(String(describing: got))") }
}

do {
  let name = "left Option alone turns hands-free on and its release off"
  var k = HandsFreeKey()
  expectKey(name, k.flagsChanged(leftOption: true, otherModifiers: false), true)
  expectKey(name, k.flagsChanged(leftOption: true, otherModifiers: false), nil)
  expectKey(name, k.flagsChanged(leftOption: false, otherModifiers: false), false)
  print("ok \(name)")
}

do {
  let name = "a key pressed while Option is held spoils the hold until it is pressed again"
  var k = HandsFreeKey()
  expectKey(name, k.flagsChanged(leftOption: true, otherModifiers: false), true)
  expectKey(name, k.keyDown(), false)
  expectKey(name, k.keyDown(), nil)
  expectKey(name, k.flagsChanged(leftOption: false, otherModifiers: false), nil)
  expectKey(name, k.flagsChanged(leftOption: true, otherModifiers: false), true)
  print("ok \(name)")
}

do {
  let name = "Option with Command, Control or Shift is a chord, never hands-free"
  var k = HandsFreeKey()
  expectKey(name, k.flagsChanged(leftOption: true, otherModifiers: true), nil)
  expectKey(name, k.flagsChanged(leftOption: true, otherModifiers: false), nil)
  var j = HandsFreeKey()
  expectKey(name, j.flagsChanged(leftOption: true, otherModifiers: false), true)
  expectKey(name, j.flagsChanged(leftOption: true, otherModifiers: true), false)
  print("ok \(name)")
}

do {
  let name = "keys typed without left Option change nothing"
  var k = HandsFreeKey()
  expectKey(name, k.keyDown(), nil)
  expectKey(name, k.flagsChanged(leftOption: false, otherModifiers: true), nil)
  print("ok \(name)")
}
