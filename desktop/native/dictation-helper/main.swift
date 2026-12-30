// dictation-helper — the desktop shell's fast path to the rest of macOS,
// alive for as long as the app is.
//
// A dictation ends in a paste, and every paste used to start two external
// processes (a JXA modifier poll, an osascript ⌘V) and two `lsappinfo`
// lookups — ~400 ms of process launches on the path the user is waiting
// on. This helper is started once with the app and does that work
// in-process: the clipboard (snapshot, write, restore by change count —
// ClipboardLedger.swift), the frontmost app, the modifier wait and ⌘V
// through CGEventPost (Paste.swift) on the key the keyboard layout reads
// as ⌘V (KeyLayout.swift). It also catches the shell's hotkeys
// with an event tap of its own (HotkeyTap.swift), so a press reaches the
// shell straight from the key-down, stamped with its real instant.
//
// It is a second target of the native package beside screen-input, not a
// mode of it: screen mode's mouse tap swallows clicks and must die with
// screen mode, while this one lives for the whole session — one process
// per lifetime, shared code in ../shared.
//
// Protocol — one JSON object per line (../shared/LineProtocol.swift).
// Every request carries an "id" that its answer repeats.
//   stdin : {"cmd":"permissions","id":n}
//           {"cmd":"front-app","id":n}
//           {"cmd":"paste-key","id":n}                the key the current
//                                                    layout's ⌘ table calls V
//           {"cmd":"clipboard-prepare","id":n}       snapshot the clipboard now
//                                                    (the recording's start)
//           {"cmd":"paste","id":n,"text":"..","pid":n,"verify":bool,
//            "releaseDeadlineMs":n,"pollMs":n,"settleMs":n,"gapMs":n,
//            "keyboardOnly":bool,                 explicit paste-last
//            "file":"/abs/path"}                     optional: paste this file
//                                                    (Finder's Copy form) instead
//                                                    of the text; never verified
//                                                    (a field shows no file text)
//           {"cmd":"clipboard-restore","id":n,"changeCount":n}
//           {"cmd":"clipboard-keep","id":n}          a failed paste: keep the transcript
//           {"cmd":"hotkeys","id":n,"chords":[{"chord":"record","keyCode":n,"mods":["cmd","alt","ctrl","shift"]}]}
//                                                    arm the tap with this table; [] disarms it
//           {"cmd":"input-latency","id":n}           what Core Audio says each input device
//                                                    lags the room by (InputLatency.swift)
//           {"cmd":"quit"}
//   stdout: {"t":"ready","pid":n,"accessibility":b,"postEvents":b,"listenEvents":b}
//           {"t":"permissions","id":n,"accessibility":b,"postEvents":b,"listenEvents":b}
//           {"t":"front-app","id":n,"pid":n,"bundleId":"..","name":".."}   no pid: none
//           {"t":"paste-key","id":n,"code":n,"layout":".."}   KeyLayout.swift's
//                                                    answer, so the AppleScript
//                                                    fallback presses the same key
//           {"t":"clipboard-prepare","id":n,"changeCount":n,"ms":x}
//           {"t":"paste","id":n,"ok":b,"sent":b,"reason":"..","reverted":b,"changeCount":n,
//            "source":"prepared|carried|fresh","front":{..},"modifiers":{"cleared":b,"flags":n,"waitedMs":n},
//            "key":{"code":n,"layout":".."},                 the key pressed as ⌘V (KeyLayout.swift)
//            "verification":"verified|unverified|unreadable|skipped","ms":{..}}
//           {"t":"clipboard-restore","id":n,"result":"restored|user-changed|superseded|nothing"}
//           {"t":"paste-read","request":n,"changeCount":n,"result":"read|kept|replaced|write-failed","reason":"..","readMs":n}
//           {"t":"clipboard-keep","id":n}
//           {"t":"hotkeys","id":n,"active":b,"secureInput":b,"reason":".."}
//           {"t":"input-latency","id":n,"devices":[{"name":"..","transport":"built-in|bluetooth|usb|virtual|aggregate|other",
//            "latencyMs":x,"sampleRate":x,"deviceFrames":n,"safetyFrames":n,"bufferFrames":n,"streamFrames":n}]}
//   events (no id):
//           {"t":"hotkey","chord":"..","pressedAt":epochMs,"ageMs":x,"clock":"event|callback"}
//           {"t":"tap-disabled","reason":"timeout|user-input","reenabled":b}
//           {"t":"secure-input","on":b}
//
// Commands run one at a time, in order, on one queue — except `hotkeys`,
// which is answered at once even while a paste is waiting out its
// modifier deadline.
//
// Hotkey refusals ("active": false): no-chords, not-trusted,
// tap-create-failed, tap-not-enabled, bad-chords.
//
// Paste failure reasons: empty-text, not-trusted, front-mismatch,
// clipboard-write-failed, post-failed. A paste that does not post leaves
// the user's clipboard in place — its own write, or an earlier paste's
// still waiting for its restore, is put back first ("reverted": true) —
// so the shell's fallback snapshots what the user had.

import AppKit
import CoreGraphics
import Foundation

// The paste path and the hotkey tap are latency-critical: App Nap must
// never throttle this process while the app is idle in the background.
let activity = ProcessInfo.processInfo.beginActivity(
  options: [.userInitiatedAllowingIdleSystemSleep, .latencyCritical],
  reason: "Transcriptor paste and hotkey helper"
)

// Touched only from the command queue, one request at a time.
var ledger = ClipboardLedger()
var pasteGate = PasteSettleGate()
// All mutations run on commandQueue. An old timer cannot release a
// later provider, and no snapshot reads our own outstanding promise.
var pendingOffer: (offer: PasteOffer, count: Int, id: Int)?

func finishPendingOffer(_ reason: String) {
  guard let pending = pendingOffer else { return }
  pendingOffer = nil
  let result = systemPasteboard.finishOffer(pending.offer, count: pending.count)
  emit(["t": "paste-read", "request": pending.id, "changeCount": pending.count,
        "result": result, "reason": reason, "readMs": pending.offer.readMs ?? -1])
}

func elapsedMs(_ since: UInt64) -> Int {
  Int(((DispatchTime.now().uptimeNanoseconds - since) + 500_000) / 1_000_000)
}

func intField(_ obj: [String: Any], _ key: String, _ fallback: Int) -> Int {
  (obj[key] as? NSNumber)?.intValue ?? fallback
}

/// Puts the user's clipboard back after OUR write, before anyone else's.
func revertWrite(_ written: Int) -> Bool {
  let verdict = ledger.restore(expected: written, current: systemPasteboard.changeCount)
  if case .restore(let snapshot) = verdict { return systemPasteboard.write(snapshot) }
  return false
}

/// A paste that will not post hands over to the shell's fallback with the
/// user's clipboard in place: an earlier paste of ours whose restore is
/// still pending is restored now, so the fallback's own snapshot is the
/// user's content and never our transcript.
func handOver() -> Bool {
  guard let ours = ledger.ourWrite else { return false }
  return revertWrite(ours)
}

func handlePaste(_ obj: [String: Any], id: Int) {
  let started = DispatchTime.now().uptimeNanoseconds
  var ms: [String: Int] = [:]
  var answer: [String: Any] = ["t": "paste", "id": id, "ok": false, "sent": false, "reverted": false]
  func finish(_ reason: String) {
    ms["total"] = elapsedMs(started)
    answer["reason"] = reason
    answer["ms"] = ms
    emit(answer)
  }
  pasteGate.wait()
  ms["settle"] = elapsedMs(started)
  let text = obj["text"] as? String ?? ""
  if text.isEmpty { return finish("empty-text") }
  let expectedPid = Int32(truncatingIfNeeded: intField(obj, "pid", 0))
  let file = (obj["file"] as? String).flatMap { $0.hasPrefix("/") ? URL(fileURLWithPath: $0) : nil }
  if obj["file"] != nil && file == nil { return finish("bad-file") }
  if let file = file, !FileManager.default.isReadableFile(atPath: file.path) { return finish("file-missing") }
  let verify = file == nil && ((obj["verify"] as? Bool) ?? false)

  guard Permissions.canPost else {
    answer["reverted"] = handOver()
    return finish("not-trusted")
  }
  var step = DispatchTime.now().uptimeNanoseconds
  let front = FrontApp.current()
  ms["front"] = elapsedMs(step)
  if let front = front { answer["front"] = front.json }
  if expectedPid > 0 && front?.pid != expectedPid {
    answer["reverted"] = handOver()
    return finish("front-mismatch")
  }

  step = DispatchTime.now().uptimeNanoseconds
  guard let pid = front?.pid else { return finish("focus-changed") }
  let electron = file == nil && isElectronTarget(pid)
  finishPendingOffer("next-paste")
  let initialCount = systemPasteboard.changeCount
  let source = ledger.beginWrite(currentCount: initialCount, capture: systemPasteboard.snapshot)
  answer["source"] = source.rawValue
  ms["snapshot"] = elapsedMs(step)
  step = DispatchTime.now().uptimeNanoseconds
  let write: Int?
  guard systemPasteboard.changeCount == initialCount else {
    ledger.keep()
    return finish("clipboard-changed")
  }
  // Explicit paste-last bypasses both menu dispatch and lazy delivery.
  let keyboardOnly = obj["keyboardOnly"] as? Bool ?? false
  let offer = electron && !keyboardOnly && PasteOffer.canServe ? PasteOffer(text) : nil
  if let file = file { write = systemPasteboard.writeFile(file) }
  else { write = systemPasteboard.writeText(text, offer: offer, replacing: initialCount) }
  guard let written = write else {
    ledger.keep()
    return finish(systemPasteboard.changeCount == initialCount ? "clipboard-write-failed" : "clipboard-changed")
  }
  if let offer = offer {
    pendingOffer = (offer, written, id)
  }
  defer {
    // Give a posted action two full seconds after dispatch. Blocked
    // attempts need ordinary clipboard data immediately for recovery.
    if pendingOffer?.id == id {
      if answer["sent"] as? Bool == true {
        commandQueue.asyncAfter(deadline: .now() + 2) {
          if pendingOffer?.id == id { finishPendingOffer("deadline") }
        }
      } else {
        finishPendingOffer("blocked")
      }
    }
  }
  let checkText = file == nil && offer == nil ? text : nil
  ledger.didWrite(count: written)
  answer["changeCount"] = written
  ms["write"] = elapsedMs(step)

  step = DispatchTime.now().uptimeNanoseconds
  let mods = awaitModifierRelease(
    deadlineMs: max(0, intField(obj, "releaseDeadlineMs", 0)),
    pollMs: intField(obj, "pollMs", 10)
  )
  ms["modifiers"] = elapsedMs(step)
  answer["modifiers"] = ["cleared": mods.cleared, "flags": mods.flags, "waitedMs": mods.waitedMs]
  guard mods.cleared else { return finish("modifiers-held") }

  step = DispatchTime.now().uptimeNanoseconds
  if electron {
    answer["webAX"] = requestWebAccessibility(pid).rawValue
  }
  let menu = electron && !keyboardOnly ? electronPasteCommand(pid) : nil
  answer["electron"] = electron
  answer["menuAvailable"] = menu != nil
  let field = electron && !keyboardOnly
    ? awaitElectronField(read: { focusedField(pid: pid) }, stillFront: { FrontApp.current()?.pid == pid })
    : focusedField(pid: pid)
  let expectation = verify ? field.flatMap { PasteExpectation(field: $0, text: text) } : nil
  if verify { ms["verifyBefore"] = elapsedMs(step) }

  step = DispatchTime.now().uptimeNanoseconds
  let pasteKey = PasteKey.current
  answer["key"] = ["code": Int(pasteKey.code), "layout": pasteKey.layout]
  let focus = PasteFocus.compare(field, focusedField(pid: pid), equal: { CFEqual($0, $1) })
  answer["focus"] = focus.rawValue
  guard focus != .changed, FrontApp.current()?.pid == pid else {
    return finish("focus-changed")
  }
  guard systemPasteboard.stillOwns(written, text: checkText) else {
    return finish("clipboard-changed")
  }
  answer["readBeforeDispatch"] = offer?.readMs != nil
  let dispatched = dispatchPaste(focus: focus, menu: menu.map { item in
    { AXUIElementPerformAction(item, kAXPressAction as CFString) }
  }) {
    guard FrontApp.current()?.pid == pid,
          systemPasteboard.stillOwns(written, text: checkText) else { return false }
    return postCommandV(vKey: pasteKey.code, gapMs: max(0, intField(obj, "gapMs", 15)))
  }
  answer["route"] = dispatched.route
  if let error = dispatched.error { answer["menuStatus"] = error.rawValue }
  guard dispatched.sent else {
    if FrontApp.current()?.pid != pid { return finish("focus-changed") }
    if systemPasteboard.changeCount != written { return finish("clipboard-changed") }
    answer["reverted"] = revertWrite(written)
    return finish("post-failed")
  }
  answer["sent"] = true
  ms["post"] = elapsedMs(step)

  pasteGate.posted(at: DispatchTime.now().uptimeNanoseconds, milliseconds: intField(obj, "settleMs", 100))
  let postedAt = DispatchTime.now().uptimeNanoseconds
  if !verify {
    answer["verification"] = "skipped"
  } else if let expectation = expectation, let field = field {
    step = DispatchTime.now().uptimeNanoseconds
    answer["verification"] = expectation.verify(field: field, pid: pid)
    ms["verifyAfter"] = elapsedMs(step)
  } else {
    answer["verification"] = "unreadable"
  }
  if let offer = offer {
    // AX verification normally covers this interval. With no AX field,
    // allow the asynchronous provider the same time on the main run loop.
    while offer.readMs == nil && elapsedMs(postedAt) < 300 &&
          systemPasteboard.changeCount == written {
      usleep(5_000)
    }
    answer["readMs"] = offer.readMs ?? -1
    if offer.readMs == nil && answer["verification"] as? String != "verified" {
      return finish(systemPasteboard.changeCount == written ? "paste-unread" : "clipboard-changed")
    }
    if offer.readMs != nil { finishPendingOffer("dispatch") }
  }
  answer["ok"] = true
  finish("sent")
}

func handle(_ obj: [String: Any], cmd: String) {
  let id = intField(obj, "id", 0)
  switch cmd {
  case "permissions":
    var answer = Permissions.refresh()
    answer["t"] = "permissions"
    answer["id"] = id
    emit(answer)
  case "front-app":
    var answer: [String: Any] = ["t": "front-app", "id": id]
    if let front = FrontApp.current() { answer.merge(front.json) { $1 } }
    emit(answer)
  case "paste-key":
    let key = PasteKey.current
    emit(["t": "paste-key", "id": id, "code": Int(key.code), "layout": key.layout])
  case "clipboard-prepare":
    let started = DispatchTime.now().uptimeNanoseconds
    pasteGate.wait()
    finishPendingOffer("next-recording")
    let snapshot = systemPasteboard.snapshot()
    ledger.prepare(snapshot)
    if let front = FrontApp.current(), isElectronTarget(front.pid) {
      _ = requestWebAccessibility(front.pid)
    }
    emit(["t": "clipboard-prepare", "id": id, "changeCount": snapshot.changeCount, "ms": elapsedMs(started)])
  case "paste":
    handlePaste(obj, id: id)
  case "clipboard-restore":
    pasteGate.wait()
    let expected = intField(obj, "changeCount", -1)
    let verdict = ledger.restore(expected: expected, current: systemPasteboard.changeCount)
    if case .restore(let snapshot) = verdict { systemPasteboard.write(snapshot) }
    emit(["t": "clipboard-restore", "id": id, "result": verdict.name])
  case "clipboard-keep":
    ledger.keep()
    emit(["t": "clipboard-keep", "id": id])
  case "input-latency":
    emit(["t": "input-latency", "id": id, "devices": InputLatency.inputDevices().map { $0.json }])
  case "hotkeys":
    guard let chords = HotkeyChord.parseList(obj["chords"]) else {
      emit(["t": "hotkeys", "id": id, "active": false, "reason": "bad-chords"])
      return
    }
    var answer = HotkeyTap.shared.configure(chords)
    answer["t"] = "hotkeys"
    answer["id"] = id
    emit(answer)
  default:
    break
  }
}

// The paste key is read before the first request can arrive; the main
// run loop below then delivers each input-source change.
PasteKey.watch()

var ready = Permissions.refresh()
ready["t"] = "ready"
ready["pid"] = Int(getpid())
emit(ready)
// stdin: requests, run one at a time, in order, on the command queue;
// `hotkeys` is answered from the reader itself, never behind a paste. EOF
// (the app died or closed the pipe) is a quit — the keyboard tap must
// never outlive its owner.
let commandQueue = DispatchQueue(label: "dictation-helper.commands", qos: .userInitiated)
Thread.detachNewThread {
  while let line = readLine(strippingNewline: true) {
    guard let data = line.data(using: .utf8),
          let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
          let cmd = obj["cmd"] as? String else { continue }
    if cmd == "quit" { break }
    if cmd == "hotkeys" {
      handle(obj, cmd: cmd)
      continue
    }
    commandQueue.async { handle(obj, cmd: cmd) }
  }
  commandQueue.sync { finishPendingOffer("shutdown") }
  outputQueue.sync {}
  exit(0)
}

// The main run loop keeps NSWorkspace's frontmost app current and
// delivers the input-source changes the paste key follows.
withExtendedLifetime(activity) { CFRunLoopRun() }
