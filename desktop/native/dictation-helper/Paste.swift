// The native paste: the general pasteboard, the frontmost app, the user's
// modifier keys, ⌘V through CGEventPost and the accessibility read that
// verifies it where the target exposes one.
//
// It replaces, per paste, a JXA process that polled the modifier flags
// (~240 ms to start) and an osascript "key code 9" / Edit › Paste (~157 ms)
// — the shell keeps those as its fallback (desktop/main.js).

import AppKit
import ApplicationServices
import CoreGraphics
import Foundation

// MARK: - Pasteboard

/// The pasteboard reads and writes the paste needs. The helper uses the
/// general pasteboard (`systemPasteboard`); the tests use a private named
/// one, so a round trip is checked without touching the user's clipboard.
struct PasteboardIO {
  let board: NSPasteboard

  var changeCount: Int { board.changeCount }

  func stillOwns(_ count: Int, text: String?) -> Bool {
    guard changeCount == count else { return false }
    if let text = text, board.string(forType: .string) != text { return false }
    return changeCount == count
  }

  func snapshot() -> PasteboardSnapshot {
    let count = board.changeCount
    let items = (board.pasteboardItems ?? []).map { item -> PasteboardSnapshot.Item in
      PasteboardSnapshot.Item(entries: item.types.compactMap { type in
        item.data(forType: type).map { PasteboardSnapshot.Entry(type: type.rawValue, data: $0) }
      })
    }
    return PasteboardSnapshot(items: items, changeCount: count)
  }

  /// Puts a snapshot back exactly: an empty one clears the pasteboard.
  @discardableResult
  func write(_ snapshot: PasteboardSnapshot) -> Bool {
    board.clearContents()
    let items = snapshot.items.compactMap { saved -> NSPasteboardItem? in
      guard !saved.entries.isEmpty else { return nil }
      let item = NSPasteboardItem()
      for entry in saved.entries {
        item.setData(entry.data, forType: NSPasteboard.PasteboardType(entry.type))
      }
      return item
    }
    return items.isEmpty ? true : board.writeObjects(items)
  }

  /// The transcript, as plain text; returns the count the write made.
  func writeText(_ text: String) -> Int? {
    board.clearContents()
    guard board.setString(text, forType: .string) else { return nil }
    return board.changeCount
  }

  /// A file, the way Finder's Copy puts one: its URL (`public.file-url`)
  /// with its name as the plain text, so a composer that takes files
  /// attaches it and a plain field gets the name. Returns the count the
  /// write made.
  func writeFile(_ url: URL) -> Int? {
    board.clearContents()
    guard board.writeObjects([url as NSURL]) else { return nil }
    return board.changeCount
  }
}

let systemPasteboard = PasteboardIO(board: NSPasteboard.general)

// MARK: - Frontmost app

struct FrontApp {
  var pid: Int32
  var bundleId: String
  var name: String

  var json: [String: Any] { ["pid": Int(pid), "bundleId": bundleId, "name": name] }

  /// LaunchServices' front app, kept current by the main run loop the
  /// helper runs (NSWorkspace updates it from its notifications).
  static func current() -> FrontApp? {
    guard let app = NSWorkspace.shared.frontmostApplication else { return nil }
    return FrontApp(
      pid: app.processIdentifier,
      bundleId: app.bundleIdentifier ?? "",
      name: app.localizedName ?? ""
    )
  }
}

// MARK: - Permissions

/// Accessibility is what CGEventPost into another app and an active
/// keyboard tap both need. Read once and again when the shell asks (its
/// capability probe), never per paste — except while it is missing, when
/// a paste re-reads it so a grant made a second ago is used at once.
enum Permissions {
  private static let lock = NSLock()
  private static var cachedPost: Bool? = nil

  static func refresh() -> [String: Any] {
    let post = CGPreflightPostEventAccess()
    lock.lock(); cachedPost = post; lock.unlock()
    return [
      "accessibility": AXIsProcessTrusted(),
      "postEvents": post,
      "listenEvents": CGPreflightListenEventAccess(),
    ]
  }

  static var canPost: Bool {
    lock.lock()
    let cached = cachedPost
    lock.unlock()
    if cached == true { return true }
    return refresh()["postEvents"] as? Bool ?? false
  }
}

// MARK: - Modifier keys

let modifierMask: CGEventFlags = [.maskCommand, .maskAlternate, .maskControl, .maskShift, .maskSecondaryFn]

/// Waits until the user's own modifier keys are up (the paste-last hotkey
/// fires while its chord is still held, and ⌘V would reach the target as
/// ⌘⌥⇧V), polling the combined session state; reports held keys at the deadline.
func awaitModifierRelease(deadlineMs: Int, pollMs: Int) -> (cleared: Bool, flags: UInt64, waitedMs: Int) {
  let started = DispatchTime.now().uptimeNanoseconds
  let interval = UInt32(max(1, pollMs)) * 1000
  while true {
    let flags = CGEventSource.flagsState(.combinedSessionState).intersection(modifierMask)
    let waited = Int((DispatchTime.now().uptimeNanoseconds - started) / 1_000_000)
    if flags.isEmpty { return (true, 0, waited) }
    if waited >= deadlineMs { return (false, flags.rawValue, waited) }
    usleep(interval)
  }
}

// MARK: - ⌘V

let commandKeyCode: CGKeyCode = 55

/// ⌘V as four events — ⌘ down, V down, V up, ⌘ up — from a private event
/// source, so the user's physical keys never leak into their flags, each
/// marked as ours so the helper's own keyboard tap lets it through.
/// `vKey` is the key the current layout reads as ⌘V (KeyLayout.swift
/// PasteKey). The AppleScript fallback asks the same PasteKey for that
/// code (`paste-key`) instead of spelling a position: only when no
/// helper answers does it press the QWERTY position `qwertyVKeyCode`.
func postCommandV(vKey: CGKeyCode, gapMs: Int) -> Bool {
  let source = CGEventSource(stateID: .privateState)
  let specs: [(CGKeyCode, Bool, CGEventFlags)] = [
    (commandKeyCode, true, .maskCommand),
    (vKey, true, .maskCommand),
    (vKey, false, .maskCommand),
    (commandKeyCode, false, []),
  ]
  var events: [CGEvent] = []
  for (key, down, flags) in specs {
    guard let event = CGEvent(keyboardEventSource: source, virtualKey: key, keyDown: down) else { return false }
    event.flags = flags
    event.setIntegerValueField(.eventSourceUserData, value: syntheticMarker)
    events.append(event)
  }
  for (index, event) in events.enumerated() {
    if index > 0 && gapMs > 0 { usleep(UInt32(gapMs) * 1000) }
    event.post(tap: .cghidEventTap)
  }
  return true
}

// MARK: - Verification

// Keep the AX identity across the chord. Comparing unrelated fields
// can report a coincidental length match after focus moved.
func focusedField() -> AXUIElement? {
  let system = AXUIElementCreateSystemWide()
  AXUIElementSetMessagingTimeout(system, 0.25)
  var focused: CFTypeRef?
  guard AXUIElementCopyAttributeValue(system, kAXFocusedUIElementAttribute as CFString, &focused) == .success,
        let element = focused, CFGetTypeID(element) == AXUIElementGetTypeID() else { return nil }
  let field = element as! AXUIElement
  AXUIElementSetMessagingTimeout(field, 0.25)
  return field
}

func matchesFocus(_ original: AXUIElement?, pid: Int32) -> Bool {
  guard let current = focusedField() else { return original == nil }
  var owner: pid_t = 0
  guard let original = original, CFEqual(original, current),
        AXUIElementGetPid(current, &owner) == .success else { return false }
  return owner == pid
}

func fieldText(_ field: AXUIElement) -> String? {
  var value: CFTypeRef?
  guard AXUIElementCopyAttributeValue(field, kAXValueAttribute as CFString, &value) == .success else { return nil }
  return value as? String
}

struct PasteExpectation {
  let before: String
  let text: String
  let expected: String?

  init(before: String, text: String, selection: NSRange?) {
    self.before = before
    self.text = text
    expected = selection.map { (before as NSString).replacingCharacters(in: $0, with: text) }
  }

  init?(field: AXUIElement, text: String) {
    guard let before = fieldText(field) else { return nil }
    let size = before.utf16.count
    var raw: CFTypeRef?
    var range = CFRange()
    var selection: NSRange?
    if AXUIElementCopyAttributeValue(field, kAXSelectedTextRangeAttribute as CFString, &raw) == .success,
       let raw = raw, CFGetTypeID(raw) == AXValueGetTypeID(),
       AXValueGetValue(raw as! AXValue, .cfRange, &range),
       range.location >= 0, range.location <= size, range.length >= 0, range.length <= size - range.location {
      selection = NSRange(location: range.location, length: range.length)
    }
    self.init(before: before, text: text, selection: selection)
  }

  func matches(_ actual: String) -> Bool {
    guard before != actual else { return false }
    if let expected = expected { return expected == actual }
    // Without a caret offset, require an insertion that preserves both
    // sides of the old value. Equal length alone could be another paste.
    let old = before as NSString
    let new = actual as NSString
    guard new.length == old.length + text.utf16.count else { return false }
    var start = 0
    while start < old.length && old.character(at: start) == new.character(at: start) { start += 1 }
    var end = old.length
    while end > 0 && old.character(at: end - 1) == new.character(at: end - 1 + text.utf16.count) { end -= 1 }
    guard end <= start else { return false }
    let region = NSRange(location: end, length: start - end + text.utf16.count)
    return new.range(of: text, options: .literal, range: region).location != NSNotFound
  }

  func verify(field: AXUIElement, pid: Int32) -> String {
    for attempt in 0..<8 {
      if attempt > 0 { usleep(25_000) }
      guard matchesFocus(field, pid: pid) else { return "unverified" }
      guard let actual = fieldText(field) else { return "unreadable" }
      if matches(actual) { return "verified" }
    }
    return "unverified"
  }
}
