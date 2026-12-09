// Hands-free in screen mode — pure, no CGEvent.
//
// While the user holds LEFT Option on its own, drawing steps aside: the
// overlay and palette fade, and every new press goes to the app underneath
// (PressClassifier.handsFree), so a window or an object can be dragged
// without leaving screen mode. Letting go brings drawing back.
//
// The rule:
//   * on   — left Option goes down with no Command, Control or Shift held;
//   * off  — left Option comes up;
//   * spoiled — another modifier joins, or any key is pressed, while it is
//     held: the user is typing a chord (Option+→ is screen mode's own
//     hotkey, Option+letter types a character), so hands-free turns off
//     and stays off until left Option is released and pressed again.
//
// Right Option is never the key: it is told apart by the device-dependent
// flag bit, so a right-Option chord never turns hands-free on.
//
// Compiled into the helper (main.swift), and into the test binary
// desktop/screen-input.test.js builds.

struct HandsFreeKey {
  /// `kVK_Option` — the left Option key's virtual key code.
  static let leftOptionKeyCode: Int64 = 58
  /// `NX_DEVICELALTKEYMASK` — set in an event's flags while LEFT Option
  /// is down, whatever the right one does.
  static let leftOptionDeviceMask: UInt64 = 0x20

  private var down = false
  private var spoiled = false
  private(set) var active = false

  /// A modifier changed. `leftOption`: left Option is down now;
  /// `otherModifiers`: Command, Control or Shift is down now. Returns the
  /// new state when it changed, nil when it did not.
  mutating func flagsChanged(leftOption: Bool, otherModifiers: Bool) -> Bool? {
    if !leftOption {
      down = false
      spoiled = false
    } else {
      if !down { down = true }
      if otherModifiers { spoiled = true }
    }
    return settle()
  }

  /// A key was pressed (any key: the modifier-only changes arrive as
  /// `flagsChanged`). Returns the new state when it changed.
  mutating func keyDown() -> Bool? {
    if down { spoiled = true }
    return settle()
  }

  private mutating func settle() -> Bool? {
    let next = down && !spoiled
    guard next != active else { return nil }
    active = next
    return next
  }
}
