// Screen mode's screenshot, taken in this long-lived helper.
//
// A shot used to spawn /usr/sbin/screencapture per image: a new process,
// its own Screen Recording check and its own capture stack every time —
// a median of 167 ms, a p90 of 587 ms and, on the first shot after an
// install, 7.8 s (main.log, 2026-12). The helper runs for the whole take,
// so the expensive part — ScreenCaptureKit's list of displays and apps —
// is fetched once, ahead of the first shot (`capture-warm`), and a shot is
// then one SCScreenshotManager call: the pixels of the moment it was asked.
//
// What is captured: the rectangle asked for, in global points (top-left
// origin of the main display, as everywhere in this protocol), cut to the
// display that holds it, at that display's native pixel scale, without the
// cursor, written as a PNG. Screen mode's own surfaces are never in it:
// every one of them is content-protected (NSWindow.sharingType = .none,
// which screencapture relied on), and the filter also leaves out every
// window of the app that asked (`owner`) except its ordinary layer-0
// windows — the overlays, palette and capsule sit above layer 0, so they
// stay out even on a system that captured content-protected windows.
//
// Any failure is answered, never hidden: the shell then falls back to
// screencapture for that image. A display or app missing from the cached
// list, or a capture that fails, refreshes the list once and tries again.
//
// The work runs on the stdin thread and ScreenCaptureKit's own queues,
// never on the event tap's thread.

import CoreGraphics
import Foundation
import ImageIO
import ScreenCaptureKit

struct CaptureRequest {
  let id: Int
  /// Global points.
  let rect: CGRect
  /// The display the shell planned the image on (CGDirectDisplayID); 0: find it by the rect.
  let display: CGDirectDisplayID
  /// The app whose overlays must never be in the image (Transcriptor).
  let owner: pid_t
  let out: URL
  let received: DispatchTime
}

/// The display to capture `rect` from: the one named, if it still holds
/// part of the rect; otherwise the one holding the largest part of it.
func pickCaptureDisplay(_ displays: [(id: CGDirectDisplayID, bounds: CGRect)], rect: CGRect, named: CGDirectDisplayID) -> CGDirectDisplayID? {
  if named != 0, let d = displays.first(where: { $0.id == named }), d.bounds.intersects(rect) {
    return d.id
  }
  var best: (id: CGDirectDisplayID, area: CGFloat)? = nil
  for d in displays {
    let part = d.bounds.intersection(rect)
    if part.isNull || part.width <= 0 || part.height <= 0 { continue }
    let area = part.width * part.height
    if best == nil || area > best!.area { best = (d.id, area) }
  }
  return best?.id
}

func writePNG(_ image: CGImage, to url: URL) -> Bool {
  guard let destination = CGImageDestinationCreateWithURL(url as CFURL, "public.png" as CFString, 1, nil) else {
    return false
  }
  CGImageDestinationAddImage(destination, image, nil)
  return CGImageDestinationFinalize(destination)
}

func elapsedMs(since start: DispatchTime) -> Int {
  Int((DispatchTime.now().uptimeNanoseconds - start.uptimeNanoseconds) / 1_000_000)
}

func answerCapture(_ request: CaptureRequest, failure reason: String?) {
  var answer: [String: Any] = ["t": "capture", "id": request.id, "ok": reason == nil, "ms": elapsedMs(since: request.received)]
  if let reason = reason { answer["reason"] = reason }
  emit(answer)
}

/// An error, as a short code for the log: its domain and number, never a
/// message that could carry a path.
func errorCode(_ error: Error?) -> String {
  guard let error = error as NSError? else { return "unknown" }
  return "\(error.domain)#\(error.code)"
}

@available(macOS 14.0, *)
final class ScreenCapturer {
  private let lock = NSLock()
  private var content: SCShareableContent? = nil
  /// Callers waiting on the refresh in flight; nil when none is.
  private var waiting: [(SCShareableContent?, String?) -> Void]? = nil

  /// Fetch the list now, so the next shot does not. Without Screen
  /// Recording there is nothing to fetch, and asking would only prompt.
  func warm() {
    guard CGPreflightScreenCaptureAccess() else { return }
    refresh { _, _ in }
  }

  private func refresh(_ done: @escaping (SCShareableContent?, String?) -> Void) {
    lock.lock()
    if waiting != nil {
      waiting!.append(done)
      lock.unlock()
      return
    }
    waiting = [done]
    lock.unlock()
    SCShareableContent.getExcludingDesktopWindows(false, onScreenWindowsOnly: true) { content, error in
      self.lock.lock()
      if let content = content { self.content = content }
      let callers = self.waiting ?? []
      self.waiting = nil
      self.lock.unlock()
      let reason = content == nil ? "content-unavailable:\(errorCode(error))" : nil
      for caller in callers { caller(content, reason) }
    }
  }

  func capture(_ request: CaptureRequest) {
    guard CGPreflightScreenCaptureAccess() else {
      answerCapture(request, failure: "no-screen-recording")
      return
    }
    lock.lock()
    let cached = content
    lock.unlock()
    if let cached = cached {
      attempt(request, with: cached, retried: false)
    } else {
      refresh { content, reason in
        guard let content = content else { return answerCapture(request, failure: reason) }
        self.attempt(request, with: content, retried: true)
      }
    }
  }

  private func again(_ request: CaptureRequest, after reason: String, retried: Bool) {
    if retried { return answerCapture(request, failure: reason) }
    refresh { content, refreshFailure in
      guard let content = content else { return answerCapture(request, failure: refreshFailure ?? reason) }
      self.attempt(request, with: content, retried: true)
    }
  }

  private func attempt(_ request: CaptureRequest, with content: SCShareableContent, retried: Bool) {
    let listed = content.displays.map { (id: $0.displayID, bounds: CGDisplayBounds($0.displayID)) }
    guard let displayID = pickCaptureDisplay(listed, rect: request.rect, named: request.display),
          let display = content.displays.first(where: { $0.displayID == displayID }) else {
      return again(request, after: "no-display", retried: retried)
    }
    guard let app = content.applications.first(where: { $0.processID == request.owner }) else {
      // The owner's overlays are on screen while a shot is asked for, so a
      // list without the owner is out of date.
      return again(request, after: "owner-not-listed", retried: retried)
    }
    let ordinary = content.windows.filter { $0.owningApplication?.processID == request.owner && $0.windowLayer == 0 }
    let filter = SCContentFilter(display: display, excludingApplications: [app], exceptingWindows: ordinary)

    let bounds = CGDisplayBounds(displayID)
    let part = bounds.intersection(request.rect)
    let scale = CGFloat(filter.pointPixelScale)
    let config = SCStreamConfiguration()
    config.sourceRect = CGRect(x: part.minX - bounds.minX, y: part.minY - bounds.minY, width: part.width, height: part.height)
    config.width = max(1, Int((part.width * scale).rounded()))
    config.height = max(1, Int((part.height * scale).rounded()))
    config.scalesToFit = false
    config.showsCursor = false
    config.captureResolution = .best

    SCScreenshotManager.captureImage(contentFilter: filter, configuration: config) { image, error in
      guard let image = image else {
        return self.again(request, after: "capture-failed:\(errorCode(error))", retried: retried)
      }
      answerCapture(request, failure: writePNG(image, to: request.out) ? nil : "write-failed")
    }
  }
}

/// The helper's one capturer, or nil before macOS 14 (no SCScreenshotManager:
/// every capture is answered "unsupported-os" and screencapture takes it).
let screenCapturer: AnyObject? = {
  if #available(macOS 14.0, *) { return ScreenCapturer() }
  return nil
}()

func warmCapture() {
  if #available(macOS 14.0, *), let capturer = screenCapturer as? ScreenCapturer { capturer.warm() }
}

func startCapture(_ request: CaptureRequest) {
  if #available(macOS 14.0, *), let capturer = screenCapturer as? ScreenCapturer {
    capturer.capture(request)
    return
  }
  answerCapture(request, failure: "unsupported-os")
}
