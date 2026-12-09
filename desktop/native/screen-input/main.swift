// screen-input — the mouse half of screen mode.
//
// Screen mode turns the whole screen into a drawing surface WITHOUT taking
// the screen away from the user: a plain click must still reach whatever
// app is under the cursor, scrolling and hovering must keep working, and
// only a press-and-drag draws. A transparent Electron window cannot make
// that distinction — it either receives the mouse (and blocks every click,
// scroll and hover underneath) or ignores it (and can never see a drag).
//
// This helper sits in front of the window server with a CGEventTap and
// decides, per press, between a click (replayed to the app underneath), a
// stroke (drawn), and a tap on one of our own controls (delivered to the
// app in-process, never through the window server). The rule is
// PressClassifier (PressClassifier.swift); this file is the event tap and
// the protocol around it. Because it lives for the whole take, it also
// takes the take's screenshots (Capture.swift).
//
// Protocol — one JSON object per line.
//   stdin : {"cmd":"controls","rects":[[x,y,w,h],...],"discs":[[cx,cy,r],...]}
//                                                      our controls, global points:
//                                                      the capsule and palette
//                                                      (rects), the strokes'
//                                                      numbers (discs)
//           {"cmd":"front-window","id":n,"exclude":[pid,...],"minSide":pt}
//                                                      where is the front window
//                                                      (FrontWindow.swift)? Windows
//                                                      under minSide are passed over
//           {"cmd":"capture","id":n,"x":..,"y":..,"w":..,"h":..,"display":id,"owner":pid,"out":"/abs/file.png"}
//                                                      a PNG of that rect (global
//                                                      points) at the display's
//                                                      native scale, without the
//                                                      cursor or the owner's
//                                                      overlays (Capture.swift)
//           {"cmd":"capture-warm"}                     fetch the display list now,
//                                                      ahead of the first capture
//           {"cmd":"quit"}
//   stdout: {"t":"ready"}
//           {"t":"start","x":..,"y":..} {"t":"move","x":..,"y":..} {"t":"end","x":..,"y":..}
//           {"t":"tap","x":..,"y":..}                  a press-and-release on a control
//           {"t":"hover","x":..,"y":..}                the pointer, with no press in
//                                                      progress, on a disc — or just
//                                                      off one (once) — after a
//                                                      motion or a new set of discs
//           {"t":"click","x":..,"y":..}                a plain click, replayed to the
//                                                      app underneath; the point is
//                                                      where it was pressed (a press
//                                                      on a control is a tap, never
//                                                      a click)
//           {"t":"press","outcome":"click|stroke|tap|controlDrag|orphanStroke|handedOver",
//            "clicks":n,"drags":n,"echoes":n,"by":name} one line per finished
//                                                      press; `echoes`: replayed
//                                                      events another tap posted
//                                                      back since the last line;
//                                                      `by`: the release's poster
//           {"t":"tap-disabled","reason":"timeout|user-input",
//            "abandoned":"none|stroke|held|control"}   macOS switched the tap
//                                                      off; it is back on and
//                                                      the press it cut is
//                                                      abandoned (see below)
//           {"t":"front-window","id":n,"x":..,"y":..,"w":..,"h":..,"app":"..","title":".."}
//                                                      the answer to that request;
//                                                      no x/y/w/h when there is no
//                                                      front window; app/title only
//                                                      when macOS names them
//           {"t":"capture","id":n,"ok":true|false,"ms":n[,"reason":".."]}  the answer
//                                                      to a capture: written, or
//                                                      why not (the shell then
//                                                      falls back to screencapture);
//                                                      `ms`: request to file written
//           {"t":"hands-free","on":true|false}         left Option held on its
//                                                      own / let go or chorded
//                                                      (HandsFreeKey.swift):
//                                                      new presses go to the app
//           {"t":"error","code":"tap-unavailable"}            then exit 2
//
// Output is written from a serial queue, never from the tap callback
// itself: a callback that waits on a pipe gets the tap disabled by macOS
// for being slow, and events then flow past undrawn.
//
// Coordinates are CGEvent global points: top-left origin of the main
// display, the same space Electron's `screen` module uses on macOS.

import CoreGraphics
import Foundation

// What counts as a stroke is decided here and only here
// (PressClassifier.swift): a press that moves this far.
let dragThreshold: Double = 5.0
// The events this helper re-posts carry `syntheticMarker` and the protocol
// lines go out through `emit` — both from ../shared/LineProtocol.swift.

final class State {
  let lock = NSLock()
  var classifier = PressClassifier(dragThreshold: dragThreshold)
  var handsFreeKey = HandsFreeKey()
  var heldDown: CGEvent? = nil
  var tap: CFMachPort? = nil
}

let state = State()

func emitPoint(_ kind: String, _ p: CGPoint) {
  emit(["t": kind, "x": (p.x * 10).rounded() / 10, "y": (p.y * 10).rounded() / 10])
}

// Which process posted an event (`eventSourceUnixProcessID`), by name:
// the window server for the user's own hardware, an app's name for an
// event an app posted. One syscall per finished press, for its log line.
func posterName(_ event: CGEvent) -> String {
  let pid = pid_t(truncatingIfNeeded: event.getIntegerValueField(.eventSourceUnixProcessID))
  if pid <= 0 { return "pid\(pid)" }
  var buffer = [CChar](repeating: 0, count: 256)
  let length = proc_name(pid, &buffer, UInt32(buffer.count))
  return length > 0 ? String(cString: buffer) : "pid\(pid)"
}

func repost(_ event: CGEvent) {
  event.setIntegerValueField(.eventSourceUserData, value: syntheticMarker)
  event.post(tap: .cgSessionEventTap)
}

// macOS switched the tap off (a late callback, Secure Input) and it is back
// on. Every event while it was off went past the classifier, so the press
// it was in the middle of cannot continue: it is abandoned the one way the
// rule names (PressClassifier.interrupt) and the outcome is reported, so a
// gesture that did not draw is explained in the app's log.
func recoverFromTapDisable(reason: String) {
  if let tap = state.tap { CGEvent.tapEnable(tap: tap, enable: true) }
  let buttonDown = CGEventSource.buttonState(.combinedSessionState, button: .left)
  state.lock.lock()
  let abandoned = state.classifier.interrupt(buttonDown: buttonDown)
  state.lock.unlock()
  let held = state.heldDown
  state.heldDown = nil
  emit(["t": "tap-disabled", "reason": reason, "abandoned": abandoned.name])
  switch abandoned {
  case .none, .controlPress:
    break
  case .stroke(let at):
    emitPoint("end", at)
  case .heldPress(let down):
    // The app never got this press: hand it over. With the button still
    // down the rest of the press passes through to it; with the button up
    // its release already went past the tap, so complete the click.
    guard let held = held else { break }
    repost(held)
    if !down, let up = CGEvent(
      mouseEventSource: nil, mouseType: .leftMouseUp,
      mouseCursorPosition: held.location, mouseButton: .left
    ) {
      up.setIntegerValueField(.mouseEventClickState, value: held.getIntegerValueField(.mouseEventClickState))
      repost(up)
    }
  }
}

// Hands-free: the keyboard half. Key events are only looked at — every one
// passes on untouched, and nothing about them leaves the helper but the
// on/off of the rule (HandsFreeKey.swift).
let chordModifiers: CGEventFlags = [.maskCommand, .maskControl, .maskShift]

func applyHandsFree(_ change: Bool?) {
  guard let on = change else { return }
  state.classifier.handsFree = on
  emit(["t": "hands-free", "on": on])
}

func onKeyboard(_ type: CGEventType, _ event: CGEvent) {
  state.lock.lock()
  defer { state.lock.unlock() }
  if type == .keyDown {
    applyHandsFree(state.handsFreeKey.keyDown())
    return
  }
  let flags = event.flags
  let leftOption = flags.rawValue & HandsFreeKey.leftOptionDeviceMask != 0
  let others = !flags.intersection(chordModifiers).isEmpty
  applyHandsFree(state.handsFreeKey.flagsChanged(leftOption: leftOption, otherModifiers: others))
}

let callback: CGEventTapCallBack = { _, type, event, _ in
  if type == .tapDisabledByTimeout || type == .tapDisabledByUserInput {
    recoverFromTapDisable(reason: type == .tapDisabledByTimeout ? "timeout" : "user-input")
    return Unmanaged.passUnretained(event)
  }
  if event.getIntegerValueField(.eventSourceUserData) == syntheticMarker {
    return Unmanaged.passUnretained(event)
  }
  if type == .flagsChanged || type == .keyDown {
    onKeyboard(type, event)
    return Unmanaged.passUnretained(event)
  }
  let kind: PressClassifier.Kind
  switch type {
  case .leftMouseDown: kind = .down
  case .leftMouseDragged: kind = .dragged
  case .leftMouseUp: kind = .up
  case .mouseMoved: kind = .moved
  default: return Unmanaged.passUnretained(event)
  }
  let p = event.location
  let clicks = event.getIntegerValueField(.mouseEventClickState)
  state.lock.lock()
  let decision = state.classifier.classify(kind, at: p, stamp: event.timestamp)
  let outcome = kind == .up ? state.classifier.lastOutcome : nil
  let drags = state.classifier.drags
  let echoes = outcome != nil ? state.classifier.takeEchoes() : 0
  state.lock.unlock()
  if let outcome = outcome {
    emit([
      "t": "press", "outcome": outcome.rawValue, "clicks": clicks, "drags": drags,
      "echoes": echoes, "by": posterName(event),
    ])
  }
  // Cursor motion is never swallowed (PressClassifier: a held press moving
  // with no button the window server knows of): the stroke is drawn from
  // it, and the event goes on as the hover it is to everyone else.
  let passOn = kind == .moved
  switch decision {
  case .pass:
    return Unmanaged.passUnretained(event)
  case .hover:
    emitPoint("hover", p)
    return Unmanaged.passUnretained(event)
  case .hold:
    if passOn { return Unmanaged.passUnretained(event) }
    if kind == .down { state.heldDown = event.copy() }
    if kind == .up { state.heldDown = nil }  // a drag that wandered off a control
    return nil
  case .replayClick:
    // A click: hand the app underneath the press it never saw, then the
    // release, in order, both marked so this tap lets them through. The
    // shell is told where it was pressed (screen mode's click record).
    if let held = state.heldDown { repost(held) }
    emitPoint("click", state.heldDown?.location ?? p)
    state.heldDown = nil
    if let up = event.copy() { repost(up) }
    return nil
  case .strokeStart(let from):
    state.heldDown = nil
    emitPoint("start", from)
    emitPoint("move", p)
    return passOn ? Unmanaged.passUnretained(event) : nil
  case .strokeMove:
    emitPoint("move", p)
    return passOn ? Unmanaged.passUnretained(event) : nil
  case .strokeEnd:
    emitPoint("end", p)
    return nil
  case .strokeEndPassingUp:
    emitPoint("end", p)
    return Unmanaged.passUnretained(event)
  case .tap(let at):
    state.heldDown = nil
    emitPoint("tap", at)
    return nil
  }
}

let mask: CGEventMask =
  (1 << CGEventType.leftMouseDown.rawValue) |
  (1 << CGEventType.leftMouseDragged.rawValue) |
  (1 << CGEventType.leftMouseUp.rawValue) |
  (1 << CGEventType.mouseMoved.rawValue) |
  (1 << CGEventType.flagsChanged.rawValue) |
  (1 << CGEventType.keyDown.rawValue)

guard let tap = CGEvent.tapCreate(
  tap: .cgSessionEventTap,
  place: .headInsertEventTap,
  options: .defaultTap,
  eventsOfInterest: mask,
  callback: callback,
  userInfo: nil
) else {
  emit(["t": "error", "code": "tap-unavailable"])
  exit(2)
}
state.tap = tap

// The answer to a front-window request, from the stdin thread (the window
// list is safe to read from any thread; the tap callback never waits on it).
func answerFrontWindow(id: Int, exclude: [Int], minSide: Double) {
  var excluded = Set(exclude)
  excluded.insert(Int(getpid()))
  var answer: [String: Any] = ["t": "front-window", "id": id]
  if let w = pickFrontWindow(onScreenWindows(), excluding: excluded, minSide: minSide) {
    answer["x"] = Double(w.bounds.origin.x)
    answer["y"] = Double(w.bounds.origin.y)
    answer["w"] = Double(w.bounds.size.width)
    answer["h"] = Double(w.bounds.size.height)
    if !w.owner.isEmpty { answer["app"] = w.owner }
    if !w.title.isEmpty { answer["title"] = w.title }
  }
  emit(answer)
}

// stdin reader: our controls' rectangles, front-window and capture
// requests, and quit. EOF (the app died or closed the pipe) is a quit
// too — the tap must never outlive its owner, or the user's mouse would
// stay captured.
Thread.detachNewThread {
  while let line = readLine(strippingNewline: true) {
    guard let data = line.data(using: .utf8),
          let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
          let cmd = obj["cmd"] as? String else { continue }
    if cmd == "quit" { break }
    if cmd == "front-window" {
      let id = (obj["id"] as? NSNumber)?.intValue ?? 0
      let exclude = (obj["exclude"] as? [NSNumber])?.map { $0.intValue } ?? []
      let minSide = (obj["minSide"] as? NSNumber)?.doubleValue ?? 0
      answerFrontWindow(id: id, exclude: exclude, minSide: minSide)
      continue
    }
    if cmd == "capture" {
      // Started here, finished on ScreenCaptureKit's queues: the next line
      // is read while the pixels are being taken.
      let received = DispatchTime.now()
      let id = (obj["id"] as? NSNumber)?.intValue ?? 0
      let n = { (key: String) in (obj[key] as? NSNumber)?.doubleValue ?? 0 }
      let display = CGDirectDisplayID(truncatingIfNeeded: (obj["display"] as? NSNumber)?.int64Value ?? 0)
      let owner = pid_t(truncatingIfNeeded: (obj["owner"] as? NSNumber)?.intValue ?? 0)
      guard let out = obj["out"] as? String, out.hasPrefix("/"), n("w") > 0, n("h") > 0 else {
        emit(["t": "capture", "id": id, "ok": false, "ms": 0, "reason": "bad-request"])
        continue
      }
      startCapture(CaptureRequest(
        id: id, rect: CGRect(x: n("x"), y: n("y"), width: n("w"), height: n("h")),
        display: display, owner: owner, out: URL(fileURLWithPath: out), received: received
      ))
      continue
    }
    if cmd == "capture-warm" {
      warmCapture()
      continue
    }
    if cmd == "controls", let rects = obj["rects"] as? [[Double]] {
      let parsed = rects.compactMap { r -> CGRect? in
        r.count == 4 ? CGRect(x: r[0], y: r[1], width: r[2], height: r[3]) : nil
      }
      let discs = ((obj["discs"] as? [[Double]]) ?? []).compactMap { d -> PressClassifier.Disc? in
        d.count == 3 ? PressClassifier.Disc(center: CGPoint(x: d[0], y: d[1]), radius: d[2]) : nil
      }
      // A number can appear under, or vanish from under, a pointer that
      // does not move (a stroke ends there, a stroke is deleted or shot):
      // the hover is decided again at the cursor, now.
      let pointer = CGEvent(source: nil)?.location
      state.lock.lock()
      state.classifier.controls = parsed
      state.classifier.discs = discs
      let report = pointer.map { state.classifier.hover(at: $0) } ?? false
      state.lock.unlock()
      if report, let pointer = pointer { emitPoint("hover", pointer) }
    }
  }
  CGEvent.tapEnable(tap: tap, enable: false)
  exit(0)
}

let source = CFMachPortCreateRunLoopSource(kCFAllocatorDefault, tap, 0)
CFRunLoopAddSource(CFRunLoopGetCurrent(), source, .commonModes)
CGEvent.tapEnable(tap: tap, enable: true)
emit(["t": "ready"])
CFRunLoopRun()
