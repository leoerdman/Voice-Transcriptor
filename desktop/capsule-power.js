"use strict";

// Keep rapid dictations responsive while releasing the renderer after a pause.
// Rebuilding the window previously took 110–380 ms on a cold press.
const CAPSULE_IDLE_MS = 120_000;

function createCapsulePower({ log = () => { } } = {}) {
  let releaseTimer = null;

  function cancelRelease() {
    clearTimeout(releaseTimer);
    releaseTimer = null;
  }

  function setThrottling(win, on) {
    try {
      win.webContents.setBackgroundThrottling(on);
      return true;
    } catch (e) {
      log(`[recording-capsule] throttling=${on} failed: ${e?.message || e}`);
      return false;
    }
  }
  return {
    cancelRelease,
    awake(win) {
      cancelRelease();
      if (!win || win.isDestroyed()) return;
      setThrottling(win, false);
    },
    sleep(win) {
      if (!win || win.isDestroyed()) return;
      try { win.hide(); } catch { }
      setThrottling(win, true);
      if (releaseTimer) return;
      releaseTimer = setTimeout(() => {
        releaseTimer = null;
        if (!win.isDestroyed() && !win.isVisible()) win.destroy();
      }, CAPSULE_IDLE_MS);
      releaseTimer.unref();
    },
  };
}

/** The one log line per recording: hotkey press to capsule on screen. */
function capsulePressMetricLine({ pressedAt, now, status }) {
  const pressed = Number(pressedAt || 0);
  if (!(pressed > 0)) return "";
  return `[recording-capsule] press_to_capsule_visible_ms=${Math.max(0, now - pressed)} status="${status}"`;
}

module.exports = { CAPSULE_IDLE_MS, createCapsulePower, capsulePressMetricLine };
