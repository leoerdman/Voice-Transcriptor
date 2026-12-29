"use strict";

/**
 * Screen mode — the Electron half.
 *
 * Owns, for the length of one screen-mode recording:
 *
 *   * one transparent overlay window per display — a canvas the strokes
 *     are drawn on, and nothing else: no frame around the screen (the
 *     capsule and the palette already say screen mode is on; user,
 *     2026-11-21). The overlays never
 *     receive the mouse (`setIgnoreMouseEvents(true)`): clicks, scrolls and
 *     hovers reach the apps underneath as if the overlay were not there;
 *   * the tool palette — a small floating pill above the capsule: the
 *     rectangle (every take starts with it) and the pen, then the colours;
 *   * the native mouse helper (`runtime/bin/screen-input`, source
 *     desktop/native/screen-input/) — a CGEventTap that passes a
 *     plain click through (and reports where it was: with the take's
 *     "record clicks" setting on, the next screenshot shows a ring there)
 *     and turns a press-and-drag into a stroke. A press on our own
 *     controls — the capsule, the palette, and the number beside each
 *     stroke still on the screen — is a tap it delivers here instead: a
 *     tap on a number deletes that stroke, and the pointer resting on a
 *     number turns its digit into a cross (see `onHover`);
 *   * the session's staging directory, where every screenshot and
 *     `events.json` are written. Nothing here deletes a session except a
 *     discarded take's: on save the backend moves the folder beside the
 *     recording and owns it from then on (backend/screen_sessions.py).
 *
 * Event-driven, no polling: our controls' rectangles (sent to the helper)
 * and the palette are re-laid-out when main moves the capsule
 * (`refreshLayout`), the numbers' circles whenever the strokes on the
 * screen change (`sendControls`), overlays
 * follow displays being added, removed or rearranged, and a renderer that
 * dies or reloads mid-take ends the session through main's webContents
 * hooks (`finish`), not through a timer asking whether it is still alive.
 *
 * The rules — session record, stroke positions, manifest — are
 * ./screen-mode.js. This module is the I/O around them.
 *
 * Screenshots: `screencapture -x -R` of the front window of the front app
 * (asked of the helper when the shot begins) when every stroke touches
 * it — no menu bar, no Dock — or else of each display that has strokes
 * (or the display under the cursor when none does); ./screen-mode.js
 * (planShot) decides which. The overlays, the palette and the capsule are
 * excluded from our own captures, so the capture is the screen
 * itself; the strokes and their numbers are then painted onto it at the
 * image's own pixel scale by the overlay that drew them, and the agent's
 * cheap copies (a downscaled preview, a close-up per stroke) are cut from
 * that picture. Which strokes
 * a shot holds is decided once, when the capture begins: a stroke that
 * finishes while the images are being made is not in them, stays on the
 * screen and belongs to the next shot. A display that could not be
 * captured keeps its strokes pending too — a shot never claims a stroke
 * its images do not show.
 *
 * Starting is all or nothing: `start` answers ok only once the helper
 * reports its tap is live and at least one overlay is on screen; anything
 * less is torn down and reported (`onWarning`) instead of a palette
 * that draws nothing. What the user SEES is one moment: the overlays, the
 * palette and the capsule in its screen shape are prepared hidden and
 * shown together (./screen-surfaces.js) — without waiting for the helper,
 * which comes up alongside; drawing begins when it is ready. Every session id that ended — finished, or asked to
 * finish before it ever started — is remembered, so a `start` that loses
 * the race to its own stop is refused instead of opening a take nobody
 * will finish.
 */

const {
  BADGE_LINE_GAP,
  SCREEN_MODE,
  badgeAt,
  beginStroke,
  createScreenSession,
  cropFileName,
  deleteStroke,
  endStroke,
  extendStroke,
  fitWithin,
  frontName,
  lineCasingColor,
  liveBadges,
  numberBadgeCenter,
  pendingClicks,
  pendingStrokes,
  planShot,
  previewFileName,
  recordClick,
  recordShot,
  regionHolding,
  screenSessionManifest,
  shotFileName,
  strokeCropRect,
  unshotStrokes,
} = require("./screen-mode");
const { PRESENTER_STATE, SCREEN_SURFACE, createSurfacePresenter } = require("./screen-surfaces");
const { floatingWindowOptions, spanAllWorkspaces } = require("./floating-window");

const OVERLAY_PARTITION = "screen-mode-overlay";
const PALETTE = Object.freeze({ dot: 18, tool: 22, divider: 1, gap: 8, padX: 10, height: 30, marginAboveCapsule: 8 });

/**
 * Screen mode's stacking order, on macOS's "screen-saver" window level:
 * the overlays (0) under the palette (1) under the capsule (2), so the
 * controls stay clickable above the drawing surface. Owned here (DX-12);
 * main.js lifts the capsule with ``capsule`` instead of retyping 2.
 */
const SCREEN_MODE_LAYERS = Object.freeze({ level: "screen-saver", overlay: 0, palette: 1, capsule: 2 });

/**
 * Where the palette goes: centred just above the capsule, or — when the
 * capsule is not on screen — where it WOULD be above the capsule's place
 * at the bottom of the work area. The capsule's geometry is main's
 * (RECORDING_STATUS_CAPSULE), injected as ``capsuleLayout``; this used to
 * be the literal 54 (= bottomMargin 16 + height 30 + margin 8), which a
 * change to the capsule would have silently left behind (DX-12).
 *
 * @param {{x:number,y:number,width:number,height:number}|null} capsule  the capsule's bounds, when shown
 * @param {{x:number,y:number,width:number,height:number}} workArea      fallback display's work area
 * @param {{width:number,height:number}} size                            the palette's size
 * @param {{bottomMargin:number,height:number}} capsuleLayout
 */
function paletteBoundsFor({ capsule, workArea, size, capsuleLayout }) {
  if (capsule) {
    return {
      x: Math.round(capsule.x + (capsule.width - size.width) / 2),
      y: Math.round(capsule.y - size.height - PALETTE.marginAboveCapsule),
      ...size,
    };
  }
  const wa = workArea;
  const capsuleTop = wa.y + wa.height - capsuleLayout.bottomMargin - capsuleLayout.height;
  return {
    x: Math.round(wa.x + (wa.width - size.width) / 2),
    y: Math.round(capsuleTop - PALETTE.marginAboveCapsule - size.height),
    ...size,
  };
}
// The helper prints `ready` right after macOS hands it the event tap; a
// helper that has said nothing by then is not going to draw anything.
const HELPER_READY_TIMEOUT_MS = 5000;
// How long the picture may wait for its slowest surface (a window whose
// page never loads). An overlay not ready by then fails the start; a capsule
// or palette not ready by then is left out of the picture.
const SURFACES_READY_TIMEOUT_MS = 3000;
const PNG_DATA_URL_PREFIX = "data:image/png;base64,";
const JPEG_DATA_URL_PREFIX = "data:image/jpeg;base64,";
// The helper reads the window list in a few milliseconds; a shot does not
// wait longer than this for it before falling back to the display.
const FRONT_WINDOW_TIMEOUT_MS = 400;
// The helper takes an image in tens of milliseconds (one ScreenCaptureKit
// call); past this bound the shot stops waiting and screencapture takes it.
const CAPTURE_TIMEOUT_MS = 1500;

/**
 * Every warning the controller raises through `deps.onWarning`. Main shows
 * each one to the user from ONE copy table keyed by these values
 * (./screen-mode-warnings.js), whose test requires copy for every kind
 * here — a kind raised with no copy was a warning nobody saw (D1).
 */
const SCREEN_MODE_WARNING = Object.freeze({
  /** A start failed for a reason other than the two below. */
  START_FAILED: "start-failed",
  /** The helper exited 2: no Accessibility grant, so nothing can draw. */
  ACCESSIBILITY: "accessibility",
  /** Screen Recording is not granted: captures would show the wallpaper. */
  SCREEN_RECORDING: "screen-recording",
  /** The mouse helper died mid-take: nothing draws from then on. */
  HELPER: "helper",
  /** No overlay loaded, so the screen take cannot be shown. */
  OVERLAY: "overlay",
  /** A screenshot could not be taken; its strokes stay for the next one. */
  CAPTURE_FAILED: "capture-failed",
});

/**
 * What `start(id)` answers, as `{ ok, outcome, id?, error? }`. `ok` is
 * true exactly for STARTED.
 *
 *   STARTED  the session is live (overlays up, helper tapping).
 *   ENDED    the take already ended — its stop reached the controller
 *            first. A normal outcome of a quick stop, not a failure: no
 *            warning, nothing to tell the renderer (D3).
 *   FAILED   the start failed; the controller has already warned the
 *            user (it is the one owner of that notification — D2) and the
 *            take goes on as a voice take.
 */
const SCREEN_START_OUTCOME = Object.freeze({
  STARTED: "started",
  ENDED: "ended",
  FAILED: "failed",
});

function overlayHtml() {
  const badge = SCREEN_MODE.badge;
  return `<!doctype html>
<html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; script-src 'unsafe-inline'; style-src 'unsafe-inline'">
<style>
  html, body { margin: 0; width: 100%; height: 100%; overflow: hidden; background: transparent; }
  #flash { position: fixed; inset: 0; background: #fff; opacity: 0; pointer-events: none; }
  canvas { position: fixed; inset: 0; width: 100%; height: 100%; }
</style></head>
<body>
<canvas id="cv"></canvas><div id="flash"></div>
<script>
  const cv = document.getElementById("cv");
  const ctx = cv.getContext("2d");
  const LINE = ${SCREEN_MODE.strokeWidth};
  const BADGE_R = ${badge.radius};
  const BADGE_DIGIT = ${JSON.stringify(badge.digitColor)};
  const BADGE_GAP = ${BADGE_LINE_GAP};
  const BADGE = ${JSON.stringify(badge)};
  const BADGE_FONT = (scale) => ${JSON.stringify(`${badge.fontWeight} `)} + (${badge.fontSize} * scale) + ${JSON.stringify(`px ${badge.fontFamily}`)};
  const CASING = ${JSON.stringify(SCREEN_MODE.casing)};
  const PEN_FRAME = ${JSON.stringify(SCREEN_MODE.penFrame)};
  const PREVIEW = ${JSON.stringify(SCREEN_MODE.preview)};
  const CLICK = ${JSON.stringify(SCREEN_MODE.clickMark)};
  // One rule for where a number goes, how big a copy is and what edge a
  // line gets, shared with desktop/screen-mode.js (embedded from there,
  // not retyped).
  const numberBadgeCenter = ${numberBadgeCenter.toString()};
  const fitWithin = ${fitWithin.toString()};
  const lineCasingColor = ${lineCasingColor.toString()};
  let origin = { x: 0, y: 0 };
  const strokes = new Map();
  function resize() {
    const dpr = window.devicePixelRatio || 1;
    cv.width = Math.round(innerWidth * dpr);
    cv.height = Math.round(innerHeight * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    redraw();
  }
  // Points are relative to this display; (ox, oy) is the corner of the
  // area being painted (0, 0 on the screen, the captured area's corner in
  // an image) and \`scale\` its pixels per point. The path is laid once
  // and stroked: its dark edge first where the colour has one (white
  // only), then the line itself.
  function drawStroke(c, s, scale, ox, oy) {
    if (!s.points.length) return;
    const X = (p) => (p[0] - ox) * scale;
    const Y = (p) => (p[1] - oy) * scale;
    const casing = lineCasingColor(s.color, CASING);
    c.save();
    c.lineCap = "round";
    c.lineJoin = "round";
    c.beginPath();
    const p0 = s.points[0];
    const last = s.points[s.points.length - 1];
    if (s.tool !== "rect" && s.points.length === 1) {
      if (casing) {
        c.arc(X(p0), Y(p0), (LINE / 2 + CASING.width) * scale, 0, Math.PI * 2);
        c.fillStyle = casing;
        c.fill();
        c.beginPath();
      }
      c.arc(X(p0), Y(p0), LINE * scale / 2, 0, Math.PI * 2);
      c.fillStyle = s.color;
      c.fill();
      c.restore();
      return;
    }
    c.moveTo(X(p0), Y(p0));
    if (s.tool === "rect") {
      c.lineTo(X(last), Y(p0));
      c.lineTo(X(last), Y(last));
      c.lineTo(X(p0), Y(last));
      c.closePath();
    } else {
      for (let i = 1; i < s.points.length - 1; i += 1) {
        const a = s.points[i], b = s.points[i + 1];
        c.quadraticCurveTo(X(a), Y(a), X([(a[0] + b[0]) / 2, (a[1] + b[1]) / 2]), Y([(a[0] + b[0]) / 2, (a[1] + b[1]) / 2]));
      }
      c.lineTo(X(last), Y(last));
    }
    if (casing) {
      c.lineWidth = (LINE + 2 * CASING.width) * scale;
      c.strokeStyle = casing;
      c.stroke();
    }
    c.lineWidth = LINE * scale;
    c.strokeStyle = s.color;
    c.stroke();
    c.restore();
  }
  // A pen stroke's dashed frame, in the picture only (SCREEN_MODE.penFrame):
  // its box plus a pad, in its colour over the same edge as its line.
  function drawPenFrame(c, s, scale, ox, oy) {
    if (s.tool === "rect" || s.points.length < 2) return;
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const p of s.points) {
      if (p[0] < x0) x0 = p[0];
      if (p[1] < y0) y0 = p[1];
      if (p[0] > x1) x1 = p[0];
      if (p[1] > y1) y1 = p[1];
    }
    if (Math.max(x1 - x0, y1 - y0) <= PEN_FRAME.minSide) return;
    const pad = PEN_FRAME.pad;
    c.save();
    c.beginPath();
    c.rect((x0 - pad - ox) * scale, (y0 - pad - oy) * scale, (x1 - x0 + 2 * pad) * scale, (y1 - y0 + 2 * pad) * scale);
    c.setLineDash(PEN_FRAME.dash.map((d) => d * scale));
    const casing = lineCasingColor(s.color, CASING);
    if (casing) {
      c.lineWidth = (PEN_FRAME.width + 2 * CASING.width) * scale;
      c.strokeStyle = casing;
      c.stroke();
    }
    c.lineWidth = PEN_FRAME.width * scale;
    c.strokeStyle = s.color;
    c.stroke();
    c.restore();
  }
  // The stroke's number in a circle of its colour, placed inside \`view\`
  // (display points) by the shared rule, with a thin double edge — light
  // inside, dark outside; \`crossed\`: a cross in place of the digit — the
  // pointer is on it, and a tap deletes the stroke. \`grow\` (>= 1, images
  // only) enlarges the disc and its digit, never the gap to the line.
  function drawBadge(c, s, scale, view, ox, oy, crossed, grow = 1) {
    if (!s.points.length || !s.n) return;
    const r = BADGE_R * grow;
    const at = numberBadgeCenter(s.tool, s.points, view, r + BADGE.outline, BADGE_GAP - BADGE.outline);
    const x = (at.x - ox) * scale;
    const y = (at.y - oy) * scale;
    const ring = BADGE.outline * scale;
    c.save();
    c.beginPath();
    c.arc(x, y, r * scale, 0, Math.PI * 2);
    c.fillStyle = s.color;
    c.fill();
    c.beginPath();
    c.arc(x, y, r * scale - ring / 2, 0, Math.PI * 2);
    c.lineWidth = ring;
    c.strokeStyle = BADGE.innerRingColor;
    c.stroke();
    c.beginPath();
    c.arc(x, y, r * scale + ring / 2, 0, Math.PI * 2);
    c.strokeStyle = BADGE.outerRingColor;
    c.stroke();
    c.fillStyle = BADGE_DIGIT;
    c.font = BADGE_FONT(scale * grow);
    c.textAlign = "center";
    c.textBaseline = "middle";
    // "middle" centres the em box; digits sit half a point below it.
    c.fillText(crossed ? "\\u00d7" : String(s.n), x, y + 0.5 * scale * grow);
    c.restore();
  }
  // A click's ring, no number: a dark ring inside a light halo (p in
  // display points).
  function drawClick(c, p, scale, ox, oy) {
    const x = (p.x - ox) * scale;
    const y = (p.y - oy) * scale;
    c.save();
    c.beginPath();
    c.arc(x, y, CLICK.radius * scale, 0, Math.PI * 2);
    c.lineWidth = CLICK.halo * scale;
    c.strokeStyle = CLICK.haloColor;
    c.stroke();
    c.lineWidth = CLICK.ring * scale;
    c.strokeStyle = CLICK.ringColor;
    c.stroke();
    c.restore();
  }
  // The stroke whose number shows a cross (the pointer is on it), or 0.
  let hovered = 0;
  // Each number is kept inside the display its stroke was drawn on (the
  // stroke's own \`view\`), the same view the controller hit-tests it in;
  // on any other display's overlay it is simply off the canvas. Numbers
  // are drawn in number order, so the one on top is the one a press on
  // two overlapping circles hits (the higher number).
  function redraw() {
    ctx.clearRect(0, 0, innerWidth, innerHeight);
    for (const s of strokes.values()) drawStroke(ctx, s, 1, 0, 0);
    const numbered = [...strokes].sort((a, b) => a[1].n - b[1].n);
    for (const [id, s] of numbered) drawBadge(ctx, s, 1, s.view, 0, 0, id === hovered);
  }
  window.__setOrigin = (x, y) => { origin = { x, y }; return true; };
  // ops: ["b", id, color, gx, gy, tool, n, view] begin (\`view\`: the
  // global bounds of the display it is drawn on), ["m", id, gx, gy] move,
  // ["n", id, n] the stroke's number changed, ["x", id] the stroke was
  // deleted, ["h", id] the number under the pointer (0: none). Points are
  // kept relative to the display they were drawn on, as it was then. A
  // rectangle is its two corners: a move replaces the second.
  window.__apply = (ops) => {
    for (const op of ops) {
      if (op[0] === "b") {
        const v = op[7];
        strokes.set(op[1], {
          color: op[2], tool: op[5], n: op[6],
          points: [[op[3] - origin.x, op[4] - origin.y]],
          view: { x: v.x - origin.x, y: v.y - origin.y, width: v.width, height: v.height },
        });
      } else if (op[0] === "x") {
        strokes.delete(op[1]);
      } else if (op[0] === "h") {
        hovered = op[1];
      } else if (op[0] === "m") {
        const s = strokes.get(op[1]);
        if (!s) continue;
        const p = [op[2] - origin.x, op[3] - origin.y];
        if (s.tool === "rect") s.points = [s.points[0], p];
        else s.points.push(p);
      } else if (op[0] === "n") {
        const s = strokes.get(op[1]);
        if (s) s.n = op[2];
      }
    }
    redraw();
    return true;
  };
  // A shot names the strokes it holds; nothing else is touched, so a
  // stroke still being drawn keeps what it has drawn and keeps drawing.
  // A shot takes its strokes off the screen the moment it is asked for
  // (__detach) and keeps their data for the image (__render) until it
  // is done: dropped once the image holds them (__drop), put back on the
  // screen when the capture failed (__restore).
  const detached = new Map();
  window.__hasStrokes = (ids) => ids.some((id) => strokes.has(id));
  window.__detach = (ids) => {
    for (const id of ids) {
      const s = strokes.get(id);
      if (s) { detached.set(id, s); strokes.delete(id); }
    }
    redraw();
    return true;
  };
  window.__drop = (ids) => { for (const id of ids) detached.delete(id); return true; };
  window.__restore = (ids) => {
    for (const id of ids) {
      const s = detached.get(id);
      if (s) { strokes.set(id, s); detached.delete(id); }
    }
    redraw();
    return true;
  };
  // The "shot taken" flash: one animation that owns both ends. It used to
  // set opacity .35 and start the fade to 0 on the next animation frame —
  // but that frame's callback runs BEFORE the frame is painted, so both
  // writes usually landed in one style pass, the transition began at 0,
  // and nothing showed; it flashed only when a paint happened to fall in
  // between (user, 2026-11-20: "the white flash does not always show").
  // A flash still running is cut and started again.
  let flashAnimation = null;
  window.__flash = () => {
    const f = document.getElementById("flash");
    if (flashAnimation) flashAnimation.cancel();
    flashAnimation = f.animate(
      [{ opacity: 0.4 }, { opacity: 0.4, offset: 0.25 }, { opacity: 0 }],
      { duration: 320, easing: "ease-out" },
    );
    return true;
  };
  function jpeg(source, sx, sy, sw, sh, size, quality) {
    const out = document.createElement("canvas");
    out.width = size.width;
    out.height = size.height;
    const c = out.getContext("2d");
    c.imageSmoothingQuality = "high";
    c.drawImage(source, sx, sy, sw, sh, 0, 0, size.width, size.height);
    return out.toDataURL("image/jpeg", quality);
  }
  // A capture of \`region\` (display points, relative to this display) at
  // the capture's own pixel scale: the strokes \`ids\` and their numbers
  // are painted in (numbers kept inside the captured area), and a ring at
  // each of \`opts.clicks\` (display points), then the
  // agent's cheap copies are cut from that picture — the downscaled
  // preview (when \`opts.preview\`) and one close-up per \`crops\` entry
  // ({id, x, y, width, height}: points relative to the region).
  // Answers { image: PNG data URL (null when nothing was painted), preview, crops: {id: JPEG} }.
  window.__render = (dataUrl, ids, region, crops, opts) => new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      const scale = img.naturalWidth / Math.max(1, region.width);
      const out = document.createElement("canvas");
      out.width = img.naturalWidth;
      out.height = img.naturalHeight;
      const c = out.getContext("2d");
      c.drawImage(img, 0, 0);
      const painted = ids.map((id) => detached.get(id) || strokes.get(id)).filter(Boolean);
      // The image is read at its preview's size: a disc whose digit would
      // fall under BADGE.minPreviewFontPx there is drawn bigger.
      const read = fitWithin(out.width, out.height, PREVIEW.maxSide, PREVIEW.maxPixels);
      const grow = Math.max(1, BADGE.minPreviewFontPx / (BADGE.fontSize * scale * (read.width / out.width)));
      for (const s of painted) drawStroke(c, s, scale, region.x, region.y);
      for (const s of painted) drawPenFrame(c, s, scale, region.x, region.y);
      for (const s of painted) drawBadge(c, s, scale, region, region.x, region.y, false, grow);
      const clicks = opts.clicks || [];
      for (const p of clicks) drawClick(c, p, scale, region.x, region.y);
      const drawn = painted.length > 0 || clicks.length > 0;
      const result = { image: drawn ? out.toDataURL("image/png") : null, preview: null, crops: {} };
      if (opts.preview) {
        const size = fitWithin(out.width, out.height, opts.preview.maxSide, opts.preview.maxPixels);
        result.preview = jpeg(out, 0, 0, out.width, out.height, size, opts.preview.quality);
      }
      for (const crop of crops) {
        const sx = Math.max(0, Math.round(crop.x * scale));
        const sy = Math.max(0, Math.round(crop.y * scale));
        const sw = Math.max(1, Math.min(out.width - sx, Math.round(crop.width * scale)));
        const sh = Math.max(1, Math.min(out.height - sy, Math.round(crop.height * scale)));
        result.crops[crop.id] = jpeg(out, sx, sy, sw, sh, fitWithin(sw, sh, opts.crop.maxSide, 0), opts.crop.quality);
      }
      resolve(result);
    };
    img.onerror = () => reject(new Error("capture image failed to load"));
    img.src = dataUrl;
  });
  addEventListener("resize", resize);
  resize();
</script></body></html>`;
}

const TOOL_ICONS = Object.freeze({
  rect: '<svg viewBox="0 0 14 14" aria-hidden="true"><rect x="2" y="3" width="10" height="8" rx="1.2" fill="none" stroke="currentColor" stroke-width="1.7"/></svg>',
  pen: '<svg viewBox="0 0 14 14" aria-hidden="true"><path d="M2 10.5c1.6-4.2 3.2-4.6 4.4-2.2s2.6 1.8 5.6-4.8" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg>',
});

const TOOL_LABELS = Object.freeze({ rect: "Rectangle", pen: "Pen" });

function paletteHtml(colors, selected, tools, selectedTool) {
  const toolButtons = tools
    .map((t) => `<button class="tool${t === selectedTool ? " sel" : ""}" data-t="${t}" aria-label="${TOOL_LABELS[t]}">${TOOL_ICONS[t]}</button>`)
    .join("");
  const dots = colors
    .map((c) => `<button class="dot${c === selected ? " sel" : ""}" data-c="${c}" style="background:${c}" aria-label="${c}"></button>`)
    .join("");
  return `<!doctype html>
<html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'">
<style>
  * { box-sizing: border-box; }
  html, body { margin: 0; height: 100%; background: transparent; overflow: hidden; -webkit-user-select: none; }
  body { display: flex; align-items: center; justify-content: center; }
  #pill { height: ${PALETTE.height}px; display: flex; align-items: center; gap: ${PALETTE.gap}px; padding: 0 ${PALETTE.padX}px;
    border-radius: 999px; background: #121212; border: 1px solid rgba(255,255,255,.16); box-shadow: inset 0 1px 0 rgba(255,255,255,.10); }
  .dot { width: ${PALETTE.dot}px; height: ${PALETTE.dot}px; border-radius: 50%; border: 2px solid rgba(255,255,255,.18); padding: 0; cursor: pointer; outline: none; }
  .tool { width: ${PALETTE.tool}px; height: ${PALETTE.tool}px; border-radius: 50%; border: 2px solid rgba(255,255,255,.18); padding: 0;
    background: #262626; color: rgba(255,255,255,.72); display: flex; align-items: center; justify-content: center; cursor: pointer; outline: none; }
  .tool svg { width: 12px; height: 12px; display: block; pointer-events: none; }
  .sep { width: ${PALETTE.divider}px; height: 16px; background: rgba(255,255,255,.18); flex: none; }
  .dot.sel, .tool.sel { border-color: #fff; box-shadow: 0 0 0 2px rgba(255,255,255,.25); }
  .tool.sel { color: #fff; }
</style></head>
<body><div id="pill">${toolButtons}<span class="sep"></span>${dots}</div>
<script>
  // A tap on a button reaches this page only as the helper's tap, which
  // the controller resolves to the tool or colour itself (\`deliverTap\`).
  window.__select = (c) => {
    for (const b of document.querySelectorAll(".dot")) b.classList.toggle("sel", b.dataset.c === c);
    return true;
  };
  window.__selectTool = (t) => {
    for (const b of document.querySelectorAll(".tool")) b.classList.toggle("sel", b.dataset.t === t);
    return true;
  };
</script></body></html>`;
}

/**
 * The palette's size: the tools, a divider, the colours — every item
 * spaced by the gap — inside the padding and a 1 px border each side.
 */
function paletteSize(colorCount, toolCount) {
  const items = toolCount + 1 + colorCount;
  return {
    width:
      PALETTE.padX * 2 + toolCount * PALETTE.tool + PALETTE.divider +
      colorCount * PALETTE.dot + (items - 1) * PALETTE.gap + 2,
    height: PALETTE.height,
  };
}

/**
 * @param {object} deps
 * @param {typeof import("electron").BrowserWindow} deps.BrowserWindow
 * @param {import("electron").Screen} deps.screen
 * @param {typeof import("node:child_process")} deps.childProcess
 * @param {typeof import("node:fs")} deps.fs
 * @param {typeof import("node:path")} deps.path
 * @param {() => string} deps.helperPath       absolute path of the native helper
 * @param {() => string} deps.stagingRoot      directory the sessions are staged in
 * @param {(line: string) => void} deps.log
 * @param {() => (import("electron").BrowserWindow|null)} deps.capsuleWindow  the capsule, when it is on screen
 * @param {{bottomMargin: number, height: number}} deps.capsuleLayout  the capsule's placement (main's RECORDING_STATUS_CAPSULE)
 * @param {(active: boolean) => void} deps.onActiveChange   capsule restyle / raise
 * @param {(warning: string) => void} deps.onWarning
 * @param {() => Promise<boolean>} [deps.prepareCapsule]  resolves true once the capsule is
 *   painted in its screen shape and kept hidden for the shared showing (false: main shows it
 *   its own way)
 * @param {() => void} [deps.showCapsule]  show that prepared capsule, now
 * @param {() => string} [deps.screenCaptureAccess]  macOS media access status for "screen"
 * @param {(bounds: object, outFile: string) => Promise<void>} [deps.captureRegion]  replaces the whole
 *   capture — the helper's and screencapture's (tests)
 * @param {string} [deps.platform]  replaces process.platform (tests)
 */
function createScreenModeController(deps) {
  const { BrowserWindow, screen, childProcess, fs, path, log } = deps;
  let session = null;
  let lastManifest = null;
  let overlays = new Map(); // displayId -> { win, bounds, ready, ops: [] }
  const captureHolds = new WeakMap();
  let palette = null;
  let helper = null;
  let helperBuffer = "";
  let lastControlsKey = "";
  let displayListeners = null;
  let flushScheduled = false;
  let chain = Promise.resolve();
  // Main was told the session is on (`onActiveChange(true)`); only then is
  // it told it is off.
  let announced = false;
  // Pending helper start: settles on the helper's `ready`, or fails on its
  // exit/error before it.
  let helperStart = null;
  // Every session id that ended or was asked to end. A `start` of one of
  // these lost the race to its own stop and must not open a take.
  const endedIds = new Set();
  // The session's surfaces have been shown (one moment, ./screen-surfaces).
  // Until then every window is created hidden; afterwards a window created
  // for the session (a display plugged in) shows as soon as it is ready.
  let presented = false;
  // The strokes a shot in progress has taken off the screen: their numbers
  // are no longer there to tap, though the strokes are pending until the
  // shot is recorded.
  let offScreen = new Set();
  // The stroke whose number shows a cross on the overlays, or 0.
  let hoveredId = 0;
  // Left Option is held (the helper's `hands-free`): presses go to the
  // apps underneath, and the overlays and palette fade so the user sees
  // what they are dragging.
  let handsFree = false;

  function serialize(fn) {
    const next = chain.then(fn, fn);
    chain = next.catch(() => { });
    return next;
  }

  function isSupported() {
    if ((deps.platform || process.platform) !== "darwin") return false;
    try {
      return fs.existsSync(deps.helperPath());
    } catch {
      return false;
    }
  }

  function isActive() {
    return !!session;
  }

  // ── overlays ──────────────────────────────────────────────────────────
  async function createOverlay(display) {
    const bounds = display.bounds;
    const w = new BrowserWindow({
      x: bounds.x,
      y: bounds.y,
      width: bounds.width,
      height: bounds.height,
      frame: false,
      transparent: true,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      closable: false,
      fullscreenable: false,
      focusable: false,
      skipTaskbar: true,
      ...floatingWindowOptions(),
      hasShadow: false,
      show: false,
      enableLargerThanScreen: true,
      alwaysOnTop: true,
      title: "Transcriptor Screen Mode",
      backgroundColor: "#00000000",
      webPreferences: {
        partition: OVERLAY_PARTITION,
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true,
        devTools: false,
        backgroundThrottling: false,
      },
    });
    const entry = { win: w, bounds, ready: false, ops: strokeReplayOps() };
    overlays.set(display.id, entry);
    // A page that dies under the take (./window-liveness) is replaced by a
    // fresh overlay for the same display, which gets the take's strokes
    // replayed from the session record.
    deps.watchWindow?.(w, {
      name: `screen-overlay:${display.id}`,
      restore: () => replaceOverlay(display.id, w),
      recreate: () => replaceOverlay(display.id, w),
    });
    try {
      // An overlay that took the mouse would block the whole display.
      required("setIgnoreMouseEvents", () => w.setIgnoreMouseEvents(true));
      optional("overlay setAlwaysOnTop", () => w.setAlwaysOnTop(true, SCREEN_MODE_LAYERS.level, SCREEN_MODE_LAYERS.overlay));
      optional("overlay spanAllWorkspaces", () => spanAllWorkspaces(w));
      await w.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(overlayHtml())}`);
      if (w.isDestroyed()) throw new Error("overlay window was destroyed while loading");
      // The display bounds again: macOS may have nudged the window off the
      // menu bar while it was created.
      optional("overlay setBounds", () => w.setBounds(bounds, false));
      await w.webContents.executeJavaScript(`window.__setOrigin(${bounds.x}, ${bounds.y})`, true);
    } catch (e) {
      if (overlays.get(display.id) === entry) destroyOverlay(display.id);
      throw e;
    }
    entry.ready = true;
    applyHandsFreeLook(w);
    if (presented) w.showInactive();
  }

  function required(what, fn) {
    try {
      fn();
    } catch (e) {
      throw new Error(`${what} failed: ${e?.message || e}`);
    }
  }

  function optional(what, fn) {
    try {
      fn();
    } catch (e) {
      log(`[screen-mode] ${what} failed: ${e?.message || e}`);
    }
  }

  // The ops that draw the strokes still on the screen, for an overlay that
  // starts empty while the take is running.
  function strokeReplayOps() {
    if (!session) return [];
    const ops = [];
    for (const s of pendingStrokes(session)) {
      if (offScreen.has(s.id) || !s.points.length) continue;
      const [x0, y0] = s.points[0];
      ops.push(["b", s.id, s.color, x0, y0, s.tool, s.n, s.displayBounds]);
      for (const [x, y] of s.points.slice(1)) ops.push(["m", s.id, x, y]);
    }
    return ops;
  }

  function replaceOverlay(displayId, lost) {
    const entry = overlays.get(displayId);
    if (!entry || entry.win !== lost) return Promise.resolve();
    destroyOverlay(displayId);
    if (!session) return Promise.resolve();
    const display = screen.getAllDisplays().find((d) => d.id === displayId);
    if (!display) return Promise.resolve();
    return createOverlay(display).then(() => scheduleFlush());
  }

  function replacePalette(lost) {
    if (palette !== lost) return Promise.resolve();
    try { if (!lost.isDestroyed()) lost.destroy(); } catch { }
    palette = null;
    if (!session) return Promise.resolve();
    return createPalette();
  }

  function destroyOverlay(displayId) {
    const entry = overlays.get(displayId);
    overlays.delete(displayId);
    try { if (entry && !entry.win.isDestroyed()) entry.win.destroy(); } catch { }
  }

  // Displays come and go during a take (a projector plugged in, a lid
  // closed, the arrangement changed). Every display gets an overlay; a
  // stroke already on a display that leaves stays in the session record.
  function watchDisplays() {
    const added = (_e, display) => {
      if (!session || overlays.has(display.id)) return;
      createOverlay(display).catch((e) => log(`[screen-mode] overlay for new display failed: ${e?.message || e}`));
    };
    const removed = (_e, display) => destroyOverlay(display.id);
    const changed = (_e, display) => {
      const entry = overlays.get(display.id);
      if (!entry || entry.win.isDestroyed()) return;
      entry.bounds = display.bounds;
      try { entry.win.setBounds(display.bounds, false); } catch { }
      overlayCall(entry, `window.__setOrigin(${display.bounds.x}, ${display.bounds.y})`);
      refreshLayout();
    };
    screen.on("display-added", added);
    screen.on("display-removed", removed);
    screen.on("display-metrics-changed", changed);
    displayListeners = { added, removed, changed };
  }

  function unwatchDisplays() {
    if (!displayListeners) return;
    screen.removeListener("display-added", displayListeners.added);
    screen.removeListener("display-removed", displayListeners.removed);
    screen.removeListener("display-metrics-changed", displayListeners.changed);
    displayListeners = null;
  }

  function queueOp(op) {
    for (const entry of overlays.values()) entry.ops.push(op);
    scheduleFlush();
  }

  function scheduleFlush() {
    if (flushScheduled) return;
    flushScheduled = true;
    setTimeout(flushOps, 16);
  }

  function flushOps() {
    flushScheduled = false;
    for (const entry of overlays.values()) {
      if (!entry.ready || !entry.ops.length || entry.win.isDestroyed()) continue;
      const ops = entry.ops;
      entry.ops = [];
      entry.win.webContents.executeJavaScript(`window.__apply(${JSON.stringify(ops)})`, true).catch(() => { });
    }
  }

  // An overlay call whose answer the caller needs: rejects instead of
  // answering null.
  function overlayEval(entry, js) {
    if (!entry || !entry.ready || entry.win.isDestroyed()) {
      return Promise.reject(new Error("no overlay on this display"));
    }
    return entry.win.webContents.executeJavaScript(js, true);
  }

  function overlayCall(entry, js) {
    if (!entry || !entry.ready || entry.win.isDestroyed()) return Promise.resolve(null);
    return entry.win.webContents.executeJavaScript(js, true).catch((e) => {
      log(`[screen-mode] overlay call failed: ${e?.message || e}`);
      return null;
    });
  }

  // ── palette ───────────────────────────────────────────────────────────
  function visibleWindow(w) {
    return w && !w.isDestroyed() && w.isVisible() ? w : null;
  }

  // Our own controls, as the helper must know them: presses on these are
  // taps delivered in-process (`deliverTap`), never clicks through the
  // window server.
  function controlWindows() {
    return [visibleWindow(deps.capsuleWindow()), visibleWindow(palette)].filter(Boolean);
  }

  // The capsule's place, visible or prepared hidden for the shared showing:
  // the palette is placed above it before either is shown.
  function capsuleBounds() {
    const w = deps.capsuleWindow();
    return w && !w.isDestroyed() ? w.getBounds() : null;
  }

  function paletteBounds() {
    const capsule = capsuleBounds();
    return paletteBoundsFor({
      capsule,
      workArea: capsule ? null : screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea,
      size: paletteSize(SCREEN_MODE.colors.length, SCREEN_MODE.tools.length),
      capsuleLayout: deps.capsuleLayout,
    });
  }

  async function createPalette() {
    const w = new BrowserWindow({
      ...paletteBounds(),
      frame: false,
      transparent: true,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      closable: false,
      fullscreenable: false,
      focusable: false,
      skipTaskbar: true,
      ...floatingWindowOptions(),
      hasShadow: false,
      show: false,
      alwaysOnTop: true,
      title: "Transcriptor Screen Colors",
      backgroundColor: "#00000000",
      webPreferences: {
        partition: OVERLAY_PARTITION,
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true,
        devTools: false,
      },
    });
    try {
    } catch (e) {
      w.destroy();
      throw e;
    }
    palette = w;
    applyHandsFreeLook(w);
    deps.watchWindow?.(w, {
      name: "screen-palette",
      restore: () => replacePalette(w),
      recreate: () => replacePalette(w),
    });
    optional("palette setAlwaysOnTop", () => w.setAlwaysOnTop(true, SCREEN_MODE_LAYERS.level, SCREEN_MODE_LAYERS.palette));
    optional("palette spanAllWorkspaces", () => spanAllWorkspaces(w));
    const html = paletteHtml(
      SCREEN_MODE.colors,
      session ? session.color : SCREEN_MODE.colors[0],
      SCREEN_MODE.tools,
      session ? session.tool : SCREEN_MODE.tools[0],
    );
    await w.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
    if (w.isDestroyed()) throw new Error("palette window was destroyed while loading");
    if (presented) w.showInactive();
    refreshLayout();
  }

  /**
   * The one moment the take becomes visible: main is told the session is
   * on (capsule layer, screen button, screenshot hotkey), then the capsule,
   * every ready overlay and the palette are shown back to back, with no
   * await between them.
   */
  function presentSurfaces(ready, pressedAt) {
    presented = true;
    announced = true;
    deps.onActiveChange(true);
    const showCapsule = ready.includes(SCREEN_SURFACE.CAPSULE) && typeof deps.showCapsule === "function";
    if (showCapsule) deps.showCapsule();
    let shownOverlays = 0;
    for (const entry of overlays.values()) {
      if (!entry.ready || entry.win.isDestroyed()) continue;
      entry.win.showInactive();
      shownOverlays += 1;
    }
    const showPalette = ready.includes(SCREEN_SURFACE.PALETTE) && palette && !palette.isDestroyed();
    if (showPalette) {
      try { palette.setBounds(paletteBounds(), false); } catch { }
      palette.showInactive();
    }
    refreshLayout();
    log(
      `[screen-mode] surfaces visible press_to_visible_ms=${Math.max(0, Date.now() - pressedAt)} ` +
      `capsule=${showCapsule ? 1 : 0} overlays=${shownOverlays} palette=${showPalette ? 1 : 0}`,
    );
  }

  function setColor(color) {
    if (!session || !SCREEN_MODE.colors.includes(color)) return;
    session.color = color;
    if (palette && !palette.isDestroyed()) {
      palette.webContents.executeJavaScript(`window.__select(${JSON.stringify(color)})`, true).catch(() => { });
    }
  }

  // The tool for the next stroke (a stroke being drawn keeps its own).
  function setTool(tool) {
    if (!session || !SCREEN_MODE.tools.includes(tool) || session.tool === tool) return;
    session.tool = tool;
    log(`[screen-mode] tool ${tool}`);
    if (palette && !palette.isDestroyed()) {
      palette.webContents.executeJavaScript(`window.__selectTool(${JSON.stringify(tool)})`, true).catch(() => { });
    }
  }

  // Called by main whenever it moves or resizes the capsule, and here
  // when the palette or the helper appears: the helper must always know
  // where our own controls are.
  function refreshLayout() {
    if (!session) return;
    if (palette && !palette.isDestroyed()) {
      try { palette.setBounds(paletteBounds(), false); } catch { }
    }
    sendControls();
  }

  // The numbers a press or the pointer can hit, now (./screen-mode.js,
  // liveBadges: the same rule and numbers the overlay draws them with).
  function badges() {
    return session ? liveBadges(session, offScreen) : [];
  }

  // The helper's copy of our controls: the capsule's and palette's
  // rectangles and the numbers' circles. Sent whenever either changes —
  // the capsule moves, a stroke ends, is deleted or leaves with a shot.
  function sendControls() {
    if (!session || !helper) return;
    const rects = controlWindows().map((w) => {
      const b = w.getBounds();
      return [b.x, b.y, b.width, b.height];
    });
    const discs = badges().map((b) => [b.x, b.y, b.radius]);
    const key = JSON.stringify([rects, discs]);
    if (key === lastControlsKey) return;
    lastControlsKey = key;
    sendHelper({ cmd: "controls", rects, discs });
  }

  function controlWindowAt(x, y) {
    return controlWindows().find((w) => {
      const b = w.getBounds();
      return x >= b.x && x < b.x + b.width && y >= b.y && y < b.y + b.height;
    }) || null;
  }

  // The number a point hits: the capsule and the palette lie above the
  // overlays, so a point on one of them hits no number underneath.
  function badgeUnder(x, y) {
    return controlWindowAt(x, y) ? null : badgeAt(badges(), x, y);
  }

  function setHovered(id) {
    if (id === hoveredId) return;
    hoveredId = id;
    queueOp(["h", id]);
  }

  /**
   * The pointer is on a number, or has just left one: that number shows a
   * cross while the pointer is on it.
   *
   * Why the helper reports the pointer, and not Electron's
   * `setIgnoreMouseEvents(true, { forward: true })` on the overlays: the
   * helper's event tap already sees every pointer motion, and decides
   * whether a press is ours from the very circles it hover-tests (the
   * ones `sendControls` hands it), so a cross can only show where a press
   * would delete. Forwarding would make each overlay's page receive every
   * motion over its whole display for the whole take, and decide the
   * hover in the page — a second decider, apart from the one that makes
   * the press a tap, free to disagree with it. The helper speaks only
   * when the pointer is on a number or leaves one, and after the numbers
   * change under a still pointer — no polling.
   */
  function onHover(x, y) {
    if (handsFree) return;
    const badge = badgeUnder(x, y);
    setHovered(badge ? badge.id : 0);
  }

  // ── hands-free ────────────────────────────────────────────────────────
  // The helper decides when left Option is held on its own (HandsFreeKey)
  // and stops drawing there; this side only shows it.
  function applyHandsFreeLook(w) {
    if (!w || w.isDestroyed()) return;
    try { w.setOpacity(handsFree ? SCREEN_MODE.handsFreeOpacity : 1); } catch { }
  }

  function setHandsFree(on) {
    if (on === handsFree) return;
    handsFree = on;
    for (const entry of overlays.values()) applyHandsFreeLook(entry.win);
    applyHandsFreeLook(palette);
    if (on) setHovered(0);
    log(`[screen-mode] hands-free ${on ? "on" : "off"}`);
  }

  /**
   * A tap the helper took on one of our controls. The window server never
   * sees it, so the app is never activated and its main window never
   * comes forward.
   *   * On the palette: the tool or the colour under the point is read
   *     back and selected here — the palette page has no channel of its
   *     own to the main process.
   *   * On the capsule: whatever is at that point inside its page is
   *     clicked, and the page's own click handlers do the rest — the same
   *     handlers a real click runs.
   *   * On a stroke's number: that stroke is deleted.
   */
  function deliverTap(x, y) {
    const target = controlWindowAt(x, y);
    if (!target) {
      const badge = badgeAt(badges(), x, y);
      if (badge) deleteByNumber(badge.id);
      return;
    }
    const b = target.getBounds();
    const localX = x - b.x;
    const localY = y - b.y;
    if (target === palette) {
      target.webContents.executeJavaScript(
        `(() => {
          const el = document.elementFromPoint(${localX}, ${localY});
          if (!el) return null;
          const tool = el.closest(".tool");
          if (tool) return { tool: tool.dataset.t };
          const dot = el.closest(".dot");
          return dot ? { color: dot.dataset.c } : null;
        })()`,
        true,
      ).then((hit) => {
        if (hit && hit.tool) setTool(hit.tool);
        else if (hit && hit.color) setColor(hit.color);
      }, (e) => log(`[screen-mode] palette tap failed: ${e?.message || e}`));
      return;
    }
    target.webContents.executeJavaScript(
      `(() => {
        const el = document.elementFromPoint(${localX}, ${localY});
        if (!el) return false;
        el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, clientX: ${localX}, clientY: ${localY} }));
        return true;
      })()`,
      true,
    ).catch((e) => log(`[screen-mode] tap delivery failed: ${e?.message || e}`));
  }

  // Through the same queue as shots: a shot asked for before the tap has
  // already decided which strokes it holds, and a stroke it took is in
  // that picture, no longer on the screen to delete.
  function deleteByNumber(id) {
    serialize(() => {
      if (!session) return;
      const stroke = deleteStroke(session, id);
      if (!stroke) return;
      if (hoveredId === id) setHovered(0);
      // The others keep their numbers (screen-mode.js, beginStroke): only
      // the deleted one leaves the screen.
      queueOp(["x", id]);
      const left = unshotStrokes(session);
      sendControls();
      log(`[screen-mode] stroke ${stroke.n} deleted by its number; ${left.length} left on the screen`);
    });
  }

  // ── native helper ─────────────────────────────────────────────────────
  function sendHelper(obj) {
    if (!helper || !helper.stdin || helper.stdin.destroyed) return;
    try { helper.stdin.write(`${JSON.stringify(obj)}\n`); } catch { }
  }

  /**
   * Spawn the helper and wait for its `ready` (the tap is live). Rejects
   * when it fails to spawn, exits first (exit 2: no Accessibility grant,
   * `err.warning = "accessibility"`) or stays silent past the bound. After
   * `ready`, a helper that dies or errors mid-take is reported, not just
   * logged: from then on nothing draws.
   */
  function startHelper() {
    const bin = deps.helperPath();
    const child = childProcess.spawn(bin, [], { stdio: ["pipe", "pipe", "pipe"] });
    helper = child;
    helperBuffer = "";
    lastControlsKey = "";
    const started = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        settle(new Error(`helper did not report ready within ${HELPER_READY_TIMEOUT_MS} ms`));
      }, HELPER_READY_TIMEOUT_MS);
      timer.unref?.();
      function settle(error) {
        if (helperStart !== pending) return;
        helperStart = null;
        clearTimeout(timer);
        if (error) reject(error);
        else resolve();
      }
      const pending = { child, settle };
      helperStart = pending;
    });
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      helperBuffer += chunk;
      let idx;
      while ((idx = helperBuffer.indexOf("\n")) >= 0) {
        const line = helperBuffer.slice(0, idx);
        helperBuffer = helperBuffer.slice(idx + 1);
        if (line.trim()) onHelperLine(line);
      }
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (d) => log(`[screen-mode] helper stderr: ${String(d).trim()}`));
    child.on("error", (e) => {
      log(`[screen-mode] helper failed: ${e?.message || e}`);
      if (helperStart && helperStart.child === child) {
        helperStart.settle(new Error(`helper failed to start: ${e?.message || e}`));
        return;
      }
      if (helper === child) {
        helper = null;
        deps.onWarning(SCREEN_MODE_WARNING.HELPER);
      }
    });
    child.on("exit", (code, signal) => {
      log(`[screen-mode] helper exited code=${code} signal=${signal || ""}`);
      if (helperStart && helperStart.child === child) {
        const error = new Error(`helper exited before it was ready (code=${code} signal=${signal || ""})`);
        if (code === 2) error.warning = SCREEN_MODE_WARNING.ACCESSIBILITY;
        helperStart.settle(error);
        return;
      }
      // stopHelper() lets go of the child before it exits: that exit is ours.
      if (helper !== child) return;
      helper = null;
      deps.onWarning(SCREEN_MODE_WARNING.HELPER);
    });
    return started;
  }

  function stopHelper() {
    const child = helper;
    helper = null;
    if (!child) return;
    if (helperStart && helperStart.child === child) helperStart.settle(new Error("helper stopped before it was ready"));
    try { child.stdin.write(`${JSON.stringify({ cmd: "quit" })}\n`); } catch { }
    try { child.stdin.end(); } catch { }
    setTimeout(() => {
      try { if (child.exitCode === null) child.kill("SIGKILL"); } catch { }
    }, 1000).unref?.();
  }

  // A run of identical press lines is logged once, then counted: a
  // gesture that turns into a burst of presses (2026-11-20: ~20,800
  // "press outcome=click" lines in five seconds, a re-posting loop now
  // closed in the helper) is still on record with its size, without
  // rotating the whole log away. The count is written when the run ends:
  // a different press, any other helper line, or the session's end.
  let pressRun = { line: "", repeats: 0 };
  function logPress(line) {
    if (line === pressRun.line) {
      pressRun.repeats += 1;
      return;
    }
    flushPressRepeats();
    log(line);
    pressRun = { line, repeats: 0 };
  }
  function flushPressRepeats() {
    if (pressRun.repeats) log(`${pressRun.line} (x${pressRun.repeats} more, identical)`);
    pressRun = { line: "", repeats: 0 };
  }

  function onHelperLine(line) {
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    if (!session) return;
    const t = msg.t;
    if (t !== "press") flushPressRepeats();
    if (t === "ready") {
      log("[screen-mode] mouse helper ready");
      if (helperStart) helperStart.settle(null);
      refreshLayout();
      return;
    }
    if (t === "error") {
      log(`[screen-mode] helper error ${msg.code}`);
      return;
    }
    if (t === "press") {
      // One line per finished press: what the hardware sent, who posted
      // it and what the rule made of it — the record any "this gesture
      // did not draw" report is diagnosed from.
      logPress(`[screen-mode] press outcome=${msg.outcome} clicks=${msg.clicks} drags=${msg.drags} echoes=${msg.echoes ?? 0} by=${msg.by ?? "?"}`);
      return;
    }
    if (t === "front-window" || t === "capture") {
      answerHelperRequest(msg);
      return;
    }
    if (t === "hands-free") {
      setHandsFree(msg.on === true);
      return;
    }
    if (t === "tap-disabled") {
      // macOS switched the tap off and the helper switched it back on; the
      // press it cut was abandoned (a stroke ended, a held press handed to
      // the app). The other half of the "did not draw" record.
      log(`[screen-mode] tap disabled reason=${msg.reason} abandoned=${msg.abandoned}`);
      return;
    }
    const x = Number(msg.x);
    const y = Number(msg.y);
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    if (t === "tap") {
      deliverTap(x, y);
    } else if (t === "hover") {
      onHover(x, y);
    } else if (t === "click") {
      recordClick(session, { x, y });
    } else if (t === "start") {
      const display = screen.getDisplayNearestPoint({ x: Math.round(x), y: Math.round(y) });
      const stroke = beginStroke(session, { x, y, displayId: display.id, displayBounds: display.bounds });
      queueOp(["b", stroke.id, stroke.color, x, y, stroke.tool, stroke.n, stroke.displayBounds]);
    } else if (t === "move") {
      const stroke = extendStroke(session, { x, y });
      if (stroke) queueOp(["m", stroke.id, x, y]);
    } else if (t === "end") {
      const stroke = endStroke(session, { x, y });
      if (stroke) {
        queueOp(["m", stroke.id, x, y]);
        // Its number can be tapped from now on.
        sendControls();
      }
    }
  }

  // ── requests the helper answers ───────────────────────────────────────
  // A request carries an id and its answer the same id (main.swift's
  // protocol). An answer that does not come within the request's bound
  // settles it with null and is dropped when it comes later — after
  // `onLate`, if the request named one, has seen it.
  const helperRequests = new Map(); // id -> settle(answer | null)
  const lateAnswers = new Map(); // id -> onLate(answer | null)
  let nextHelperRequest = 1;

  function askHelper(fields, timeoutMs, onLate = null) {
    if (!helper) return Promise.resolve(null);
    const id = nextHelperRequest++;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (!helperRequests.delete(id)) return;
        log(`[screen-mode] helper ${fields.cmd}: no answer within ${timeoutMs} ms`);
        if (onLate) lateAnswers.set(id, onLate);
        resolve(null);
      }, timeoutMs);
      timer.unref?.();
      helperRequests.set(id, (answer) => {
        clearTimeout(timer);
        resolve(answer);
      });
      sendHelper({ ...fields, id });
    });
  }

  function answerHelperRequest(msg) {
    const id = Number(msg.id);
    const settle = helperRequests.get(id);
    if (settle) {
      helperRequests.delete(id);
      settle(msg);
      return;
    }
    const late = lateAnswers.get(id);
    if (late) {
      lateAnswers.delete(id);
      late(msg);
    }
  }

  function dropHelperRequests() {
    for (const settle of helperRequests.values()) settle(null);
    helperRequests.clear();
    for (const late of lateAnswers.values()) late(null);
    lateAnswers.clear();
  }

  // ── the front window ──────────────────────────────────────────────────
  // Asked of the helper (FrontWindow.swift: the frontmost ordinary window
  // not owned by Transcriptor, with its app and title) when a shot begins.
  // A helper that does not answer in time means "no front window": the
  // shot is the display, and names no app.
  async function queryFrontWindow() {
    const msg = await askHelper(
      { cmd: "front-window", exclude: [process.pid], minSide: SCREEN_MODE.minWindowSide },
      FRONT_WINDOW_TIMEOUT_MS,
    );
    if (!msg) return null;
    const [x, y, width, height] = [msg.x, msg.y, msg.w, msg.h].map(Number);
    const found = [x, y, width, height].every(Number.isFinite) && width > 0 && height > 0;
    return found ? { x, y, width, height, app: frontName(msg.app), title: frontName(msg.title) } : null;
  }

  // ── capture ───────────────────────────────────────────────────────────
  // The helper takes the image (Capture.swift: ScreenCaptureKit, its
  // display list fetched ahead of the first shot): the pixels of the moment
  // the shot was asked for, with no process to start. Whatever it cannot
  // do — no helper, no answer in time, a failure it names — screencapture
  // does, as it did for every shot before.
  //
  // The helper writes beside the image (`.part`) and the image takes that
  // name only on its "ok": an answer that comes after the fallback has
  // written the image must not replace it (by then, perhaps, with the
  // strokes painted into it). A late file is removed when its answer comes.
  async function captureRegion(bounds, outFile, displayId) {
    if (typeof deps.captureRegion === "function") {
      await deps.captureRegion(bounds, outFile);
      return { via: "injected" };
    }
    const native = await captureWithHelper(bounds, outFile, displayId);
    if (native.ok) return { via: "helper", ms: native.ms };
    log(`[screen-mode] native capture failed (${native.reason}); screencapture takes the image`);
    // Capture.swift filters our own windows. Only the command-line fallback
    // needs window protection. Concurrent displays share the controls.
    const held = [];
    try {
      for (const w of [overlays.get(displayId)?.win, palette, deps.capsuleWindow()]) {
        if (!w || w.isDestroyed()) continue;
        const count = captureHolds.get(w) || 0;
        if (!count) w.setContentProtection(true);
        captureHolds.set(w, count + 1);
        held.push(w);
      }
      await captureWithScreencapture(bounds, outFile);
      return { via: "screencapture" };
    } finally {
      for (const w of held) {
        const count = captureHolds.get(w) - 1;
        if (count) captureHolds.set(w, count);
        else {
          captureHolds.delete(w);
          if (!w.isDestroyed()) optional("restore screen sharing", () => w.setContentProtection(false));
        }
      }
    }
  }

  async function captureWithHelper(bounds, outFile, displayId) {
    if (!helper) return { ok: false, reason: "no-helper" };
    const part = `${outFile}.part`;
    const removePart = () => { try { fs.rmSync(part, { force: true }); } catch { } };
    const msg = await askHelper(
      {
        cmd: "capture",
        x: bounds.x,
        y: bounds.y,
        w: bounds.width,
        h: bounds.height,
        display: Number(displayId) || 0,
        owner: process.pid,
        out: part,
      },
      CAPTURE_TIMEOUT_MS,
      removePart,
    );
    if (!msg) {
      removePart();
      return { ok: false, reason: "no-answer" };
    }
    if (msg.ok !== true) {
      removePart();
      return { ok: false, reason: String(msg.reason || "unknown") };
    }
    try {
      fs.renameSync(part, outFile);
    } catch (e) {
      removePart();
      return { ok: false, reason: `no-file:${e?.code || "error"}` };
    }
    return { ok: true, ms: Number(msg.ms) };
  }

  function captureWithScreencapture(bounds, outFile) {
    return new Promise((resolve, reject) => {
      const region = `${bounds.x},${bounds.y},${bounds.width},${bounds.height}`;
      childProcess.execFile(
        "/usr/sbin/screencapture",
        ["-x", "-t", "png", "-R", region, outFile],
        { timeout: 15000 },
        (err) => {
          if (err) return reject(err);
          if (!fs.existsSync(outFile)) return reject(new Error("screencapture wrote no file"));
          resolve();
        },
      );
    });
  }

  function decodeDataUrl(value, prefix, what) {
    if (typeof value !== "string" || !value.startsWith(prefix)) throw new Error(`the overlay returned no ${what}`);
    return Buffer.from(value.slice(prefix.length), "base64");
  }

  // Whatever way a shot ends, the strokes it took off the screen are then
  // either in it (recorded) or back on the screen (pending): the helper's
  // numbers follow.
  async function takeShotNow(reason) {
    try {
      return await shoot(reason);
    } finally {
      offScreen = new Set();
      sendControls();
    }
  }

  async function shoot(reason) {
    if (!session) return null;
    flushOps();
    // The strokes this shot holds, decided once, now: helper lines keep
    // arriving while the images are made, and a stroke that finishes
    // during the awaits below is in none of them.
    const pending = pendingStrokes(session);
    const clicksPending = pendingClicks(session);
    const at = Date.now();
    // What the shot captures — the front window, or whole displays — is
    // decided once too (./screen-mode.js, planShot).
    const frontWindow = await queryFrontWindow();
    if (!session) return null;
    const allDisplays = screen.getAllDisplays();
    const plan = planShot({
      strokes: pending,
      frontWindow,
      displays: allDisplays,
      cursorDisplayId: screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).id,
    });
    const index = session.shots.length + 1;
    // The order the user sees (2026-11-20, after trying the reverse): the
    // shot is taken FIRST, with the strokes still on the screen, and the
    // moment the capture is done they vanish with the flash. Taking them
    // off before the capture left the screen empty for the ~0.7 s the
    // shot took — "it cleared, then nothing, then it saved". The capture
    // never shows the strokes either way (our capture
    // excludes the overlays); they are painted into the image from their
    // data, which the overlay keeps aside after `__detach`.
    //
    // 1. capture every area at once;
    const captureStarted = Date.now();
    const targets = plan.map((target) => {
      const display = allDisplays.find((d) => d.id === target.displayId) || null;
      if (!display || !target.region) return { ...target, display: null, file: "" };
      const ordinal = allDisplays.indexOf(display) + 1;
      return { ...target, display, file: path.join(session.dir, shotFileName(index, ordinal, plan.length)) };
    });
    const failures = [];
    const vias = new Set();
    let nativeMs = 0;
    const raw = await Promise.all(targets.map(async (target) => {
      if (!target.display) {
        failures.push(`display ${target.displayId} is gone`);
        return false;
      }
      try {
        const how = await captureRegion(target.region, target.file, target.displayId);
        vias.add(how.via);
        if (Number.isFinite(how.ms)) nativeMs = Math.max(nativeMs, how.ms);
        return true;
      } catch (e) {
        failures.push(`display ${target.displayId}: ${e?.message || e}`);
        fs.rmSync(target.file, { force: true });
        return false;
      }
    }));
    const captureMs = Date.now() - captureStarted;
    const grabbed = targets.filter((_, i) => raw[i]);
    // 2. the captured strokes leave the screen, now, and the flash says
    //    so in the same instant (each overlay runs the two in order; the
    //    flash does not wait for every overlay to have detached);
    const grabbedIds = grabbed.flatMap((target) => target.strokeIds);
    let detached = null;
    if (grabbedIds.length) {
      offScreen = new Set(grabbedIds);
      sendControls();
      detached = Promise.all([...overlays.values()].map((entry) => overlayCall(entry, `window.__detach(${JSON.stringify(grabbedIds)})`)));
    }
    if (grabbed.length) {
      for (const entry of overlays.values()) overlayCall(entry, "window.__flash()");
    }
    if (detached) await detached;
    // 3. and are painted, with their numbers, into the images that hold
    //    them; the agent's cheap copies are cut from those images: the
    //    preview of the first image, a close-up per stroke.
    const composeStarted = Date.now();
    const files = [];
    const regions = {};
    const crops = {};
    let preview = "";
    const capturedRegions = [];
    for (const target of grabbed) {
      const wantPreview = target === targets[0];
      const entry = overlays.get(target.displayId);
      const strokesHere = pending.filter((s) => target.strokeIds.includes(s.id));
      const clicksHere = clicksPending.filter((c) => regionHolding([target.region], c.x, c.y));
      try {
        if (strokesHere.length || clicksHere.length || (wantPreview && entry)) {
          const origin = entry ? entry.bounds : target.display.bounds;
          const region = {
            x: target.region.x - origin.x,
            y: target.region.y - origin.y,
            width: target.region.width,
            height: target.region.height,
          };
          const cropRects = strokesHere
            .map((s) => ({ id: s.id, rect: strokeCropRect(s, target.region) }))
            .filter((c) => c.rect)
            .map((c) => ({ id: c.id, ...c.rect }));
          const png = fs.readFileSync(target.file).toString("base64");
          let rendered;
          try {
            rendered = await overlayEval(
              entry,
              `window.__render(${JSON.stringify(`${PNG_DATA_URL_PREFIX}${png}`)}, ${JSON.stringify(target.strokeIds)}, ` +
              `${JSON.stringify(region)}, ${JSON.stringify(cropRects)}, ` +
              `${JSON.stringify({
                preview: wantPreview ? SCREEN_MODE.preview : null,
                crop: SCREEN_MODE.crop,
                clicks: clicksHere.map((c) => ({ x: c.x - origin.x, y: c.y - origin.y })),
              })})`,
            );
          } catch (e) {
            // The strokes are part of the image: without them painted in,
            // this file is not the shot the strokes are said to be in. A
            // shot with no strokes keeps its capture, without a preview
            // (and without its click rings: a click is context, not a mark).
            if (strokesHere.length) throw e;
            log(`[screen-mode] preview of shot ${index} failed: ${e?.message || e}`);
            rendered = null;
          }
          if (rendered) {
            if (strokesHere.length || clicksHere.length) {
              fs.writeFileSync(target.file, decodeDataUrl(rendered.image, PNG_DATA_URL_PREFIX, "image"));
            }
            if (wantPreview) {
              try {
                const file = path.join(session.dir, previewFileName(index));
                fs.writeFileSync(file, decodeDataUrl(rendered.preview, JPEG_DATA_URL_PREFIX, "preview"));
                preview = file;
              } catch (e) {
                log(`[screen-mode] preview of shot ${index} not written: ${e?.message || e}`);
              }
            }
            for (const s of strokesHere) {
              if (!rendered.crops || !rendered.crops[s.id]) continue;
              try {
                const file = path.join(session.dir, cropFileName(index, s.n));
                fs.writeFileSync(file, decodeDataUrl(rendered.crops[s.id], JPEG_DATA_URL_PREFIX, "close-up"));
                crops[s.id] = file;
              } catch (e) {
                log(`[screen-mode] close-up ${s.n} of shot ${index} not written: ${e?.message || e}`);
              }
            }
          }
        }
        for (const s of strokesHere) regions[s.id] = target.region;
        capturedRegions.push(target.region);
        files.push(target.file);
      } catch (e) {
        failures.push(`display ${target.displayId}: ${e?.message || e}`);
        fs.rmSync(target.file, { force: true });
        for (const s of strokesHere) {
          if (crops[s.id]) fs.rmSync(crops[s.id], { force: true });
          delete crops[s.id];
        }
      }
    }
    // One plan, one area: a window shot is one image; a display shot is
    // every display it names.
    const area = plan[0].area;
    if (grabbed.length) {
      log(
        `[screen-mode] shot captured (${reason}) displays=${grabbed.length} area=${area} capture_ms=${captureMs} ` +
        `via=${[...vias].sort().join("+")}${vias.has("helper") ? ` native_ms=${nativeMs}` : ""} ` +
        `strokes_off=${grabbedIds.length} compose_ms=${Date.now() - composeStarted}`,
      );
    }
    if (failures.length) {
      // No screenshot is claimed for an area that was not captured: its
      // strokes stay pending and on the screen for the next shot.
      log(`[screen-mode] capture failed (${reason}): ${failures.join("; ")}`);
      deps.onWarning(SCREEN_MODE_WARNING.CAPTURE_FAILED);
    }
    const taken = pending.filter((s) => regions[s.id]).map((s) => s.id);
    const kept = pending.filter((s) => !taken.includes(s.id)).map((s) => s.id);
    // Only the strokes the shot took are gone for good; those of an area
    // that was not captured come back on the screen, pending for the next
    // shot. Queued ops are kept: they belong to strokes still being drawn
    // or begun since.
    for (const entry of overlays.values()) {
      if (taken.length) overlayCall(entry, `window.__drop(${JSON.stringify(taken)})`);
      if (kept.length) overlayCall(entry, `window.__restore(${JSON.stringify(kept)})`);
    }
    if (!files.length) {
      if (preview) fs.rmSync(preview, { force: true });
      return null;
    }
    // Every click pending when the capture began is this shot's; it is
    // placed in the captured area that holds it, if any.
    const clicks = Object.fromEntries(clicksPending.map((c) => [c.id, regionHolding(capturedRegions, c.x, c.y)]));
    const shot = recordShot(session, {
      at, files, strokeIds: taken, reason, area, preview, regions, crops, clicks,
      app: frontWindow ? frontWindow.app : "",
      title: frontWindow ? frontWindow.title : "",
    });
    // The screen is clean: what is still on it is numbered from 1 again.
    for (const s of unshotStrokes(session)) queueOp(["n", s.id, s.n]);
    writeEvents();
    log(
      `[screen-mode] shot ${shot.index} reason=${reason} area=${area} files=${files.length} ` +
      `strokes=${shot.strokeIds.length} clicks=${clicksPending.length} preview=${preview ? 1 : 0} closeups=${Object.keys(crops).length} ` +
      // Whether the heading can say where it was taken (never the names: a title is the user's).
      `app=${shot.app ? 1 : 0} title=${shot.title ? 1 : 0}`,
    );
    return { index: shot.index, files };
  }

  function writeEvents() {
    if (!session) return;
    lastManifest = screenSessionManifest(session);
    try {
      fs.writeFileSync(path.join(session.dir, SCREEN_MODE.eventsFileName), `${JSON.stringify(lastManifest, null, 2)}\n`);
    } catch (e) {
      log(`[screen-mode] events.json write failed: ${e?.message || e}`);
    }
  }

  // ── lifecycle ─────────────────────────────────────────────────────────
  function startFailed(id, error, warning = SCREEN_MODE_WARNING.START_FAILED) {
    log(`[screen-mode] start ${id} failed: ${error}`);
    deps.onWarning(warning);
    return { ok: false, outcome: SCREEN_START_OUTCOME.FAILED, error };
  }

  async function startNow(id, pressedAt, recordClicks) {
    if (endedIds.has(id)) {
      // Its stop got here first (the renderer finished the take while main
      // was still on its way to start it): nobody will ever finish it.
      // This is the one place "this take already ended" is decided.
      log(`[screen-mode] start ${id} refused: that take already ended`);
      return { ok: false, outcome: SCREEN_START_OUTCOME.ENDED };
    }
    if (session) {
      if (session.id === id) return { ok: true, outcome: SCREEN_START_OUTCOME.STARTED, id };
      // A new take while an old session is still up: the old take's
      // recording is over (main starts a session only for a confirmed new
      // recording), so its session is closed — screenshots kept staged —
      // instead of answering the new id with the old one.
      log(`[screen-mode] start ${id} while ${session.id} is live; finishing ${session.id}`);
      await finishNow({ id: session.id });
    }
    if (!isSupported()) return startFailed(id, "unsupported");
    const dir = path.join(deps.stagingRoot(), id);
    let expiry = null;
    try {
      fs.mkdirSync(dir, { recursive: true });
      session = createScreenSession({ id, dir, recordClicks });
      lastManifest = null;
      watchDisplays();
      // The surfaces and the helper come up side by side. The surfaces are
      // shown together the moment the last of them is ready; the helper's
      // `ready` is awaited only for the answer (drawing starts with it).
      const presenter = createSurfacePresenter({
        required: [SCREEN_SURFACE.OVERLAYS],
        optional: [SCREEN_SURFACE.CAPSULE, SCREEN_SURFACE.PALETTE],
        present: (ready) => {
          try {
            presentSurfaces(ready, pressedAt);
          } catch (e) {
            log(`[screen-mode] showing the surfaces failed: ${e?.message || e}`);
          }
        },
      });
      // Surfaces still loading at the deadline. Named in the log and in the
      // start failure: once the start fails, teardown destroys those
      // windows mid-load and their loads reject with ERR_FAILED — the
      // consequence, which the log used to present as the cause
      // (2026-11-23, a start during a 5 s system stall).
      let lateSurfaces = [];
      const startedSession = session;
      const abandoned = () => session !== startedSession;
      expiry = setTimeout(() => {
        lateSurfaces = presenter.expire();
        if (lateSurfaces.length) {
          log(`[screen-mode] not ready within ${SURFACES_READY_TIMEOUT_MS} ms: ${lateSurfaces.join(",")}`);
        }
      }, SURFACES_READY_TIMEOUT_MS);
      expiry.unref?.();
      let helperError = null;
      const helperDone = startHelper().catch((e) => {
        helperError = e;
        // A helper that cannot tap means a take that cannot draw: nothing
        // is shown rather than surfaces that are taken down again.
        presenter.abort();
      });
      const prepareCapsule = typeof deps.prepareCapsule === "function" ? deps.prepareCapsule() : Promise.resolve(false);
      Promise.resolve(prepareCapsule).then(
        (ok) => presenter.settle(SCREEN_SURFACE.CAPSULE, ok === true),
        () => presenter.settle(SCREEN_SURFACE.CAPSULE, false),
      );
      Promise.allSettled(screen.getAllDisplays().map((d) => createOverlay(d))).then((results) => {
        for (const r of results) {
          if (r.status !== "rejected") continue;
          log(abandoned()
            ? `[screen-mode] overlay load abandoned (the start had already failed): ${r.reason?.message || r.reason}`
            : `[screen-mode] overlay failed: ${r.reason?.message || r.reason}`);
        }
        presenter.settle(SCREEN_SURFACE.OVERLAYS, [...overlays.values()].some((entry) => entry.ready));
      });
      // Without a palette the take still draws, in the default colour.
      createPalette().then(
        () => presenter.settle(SCREEN_SURFACE.PALETTE, true),
        (e) => {
          log(abandoned()
            ? `[screen-mode] palette load abandoned (the start had already failed): ${e?.message || e}`
            : `[screen-mode] palette failed: ${e?.message || e}`);
          presenter.settle(SCREEN_SURFACE.PALETTE, false);
        },
      );
      const shown = await presenter.done;
      clearTimeout(expiry);
      if (shown === PRESENTER_STATE.FAILED) {
        const overlayFailure = lateSurfaces.includes(SCREEN_SURFACE.OVERLAYS)
          ? `the overlay was not ready within ${SURFACES_READY_TIMEOUT_MS} ms`
          : "no overlay could be shown";
        throw Object.assign(new Error(overlayFailure), { warning: SCREEN_MODE_WARNING.OVERLAY });
      }
      await helperDone;
      if (helperError) throw helperError;
    } catch (e) {
      clearTimeout(expiry);
      teardown();
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { }
      return startFailed(id, e?.message || String(e), e?.warning || SCREEN_MODE_WARNING.START_FAILED);
    }
    // Without Screen Recording, macOS does not fail a capture: it returns
    // the wallpaper with no windows on it. Say so up front — for every
    // state but "granted" ("not-determined" included) — instead of saving
    // screenshots of nothing.
    const captureAccess = typeof deps.screenCaptureAccess === "function" ? deps.screenCaptureAccess() : "granted";
    if (captureAccess !== "granted") {
      log(`[screen-mode] screen recording access=${captureAccess || "unknown"}`);
      deps.onWarning(SCREEN_MODE_WARNING.SCREEN_RECORDING);
    }
    refreshLayout();
    // The helper fetches its display list now, with the surfaces up, so
    // the first shot is one capture call (Capture.swift).
    sendHelper({ cmd: "capture-warm" });
    writeEvents();
    log(`[screen-mode] started ${id} displays=${overlays.size} clicks=${session.recordClicks ? "on" : "off"}`);
    return { ok: true, outcome: SCREEN_START_OUTCOME.STARTED, id };
  }

  function teardown() {
    dropHelperRequests();
    unwatchDisplays();
    stopHelper();
    flushPressRepeats();
    for (const entry of overlays.values()) {
      try { if (!entry.win.isDestroyed()) entry.win.destroy(); } catch { }
    }
    overlays = new Map();
    if (palette && !palette.isDestroyed()) {
      try { palette.destroy(); } catch { }
    }
    palette = null;
    session = null;
    presented = false;
    offScreen = new Set();
    hoveredId = 0;
    handsFree = false;
    if (announced) {
      announced = false;
      deps.onActiveChange(false);
    }
  }

  /**
   * `endsTake`: the renderer's take is stopping (its stopLive). It has one
   * take and main one session, so a live session under another id belongs
   * to no take at all — left alone, nobody would ever end it and its
   * drawings and palette would stay on the screen (2026-11-21). It is
   * ended with this take and its manifest handed back, named in the log.
   */
  async function finishNow({ id = "", discard = false, endsTake = false } = {}) {
    // Whatever state it finds, this id has ended: a start for it that is
    // still on its way must not open it again.
    if (id) endedIds.add(id);
    if (!session) {
      return lastManifest && (!id || lastManifest.id === id)
        ? { ok: true, manifest: lastManifest }
        : { ok: false, error: "no-session" };
    }
    let adoptedId = "";
    if (id && session.id !== id) {
      if (!endsTake) return { ok: false, error: "session-mismatch" };
      adoptedId = session.id;
      log(`[screen-mode] take ${id} stops while ${adoptedId} is live; no other take owns it — ending it with this one`);
    }
    endedIds.add(session.id);
    const dir = session.dir;
    session.endedAt = Date.now();
    if (!discard && pendingStrokes(session).length) {
      await takeShotNow("stop");
    }
    if (!discard) writeEvents();
    const manifest = discard ? null : lastManifest;
    teardown();
    if (discard) {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { }
      lastManifest = null;
      log(`[screen-mode] discarded ${id || dir}`);
      return { ok: true, manifest: null };
    }
    log(`[screen-mode] finished ${manifest?.id} events=${manifest?.events?.length || 0}`);
    return adoptedId ? { ok: true, manifest, adoptedId } : { ok: true, manifest };
  }

  // Never rejects: whatever goes wrong on the way is a FAILED start the
  // user has been warned about, so main has one answer to read.
  /**
   * @param {string} id  the take's screen session id
   * @param {{pressedAt?: number, recordClicks?: boolean}} [opts]  `pressedAt`:
   *   when the user pressed the key — the "surfaces visible" log line
   *   measures press → everything on screen; `recordClicks`: the take's
   *   "record clicks" setting, as the renderer reported it with the take
   */
  const start = (id, opts = {}) => serialize(async () => {
    const pressedAt = Number(opts?.pressedAt) > 0 ? Number(opts.pressedAt) : Date.now();
    try {
      return await startNow(id, pressedAt, opts?.recordClicks === true);
    } catch (e) {
      teardown();
      return startFailed(id, e?.message || String(e));
    }
  });
  // One press, one shot. A shot asked for while another is in flight —
  // queued or being taken — is that shot: the press joins it and gets its
  // result. Each press used to queue a shot of its own, so a user pressing
  // again while a slow capture kept them waiting got a burst of shots and
  // flashes once it came through (2026-12: 9 shots 0.15–1 s apart). The
  // joined presses are logged once, when the shot settles.
  let shotInFlight = null;
  const takeShot = (reason) => {
    if (shotInFlight) {
      shotInFlight.joined += 1;
      return shotInFlight.promise;
    }
    const flight = { joined: 0, promise: null };
    shotInFlight = flight;
    flight.promise = serialize(() => takeShotNow(reason)).finally(() => {
      if (shotInFlight === flight) shotInFlight = null;
      if (flight.joined) log(`[screen-mode] shot (${reason}): ${flight.joined} more press(es) during it joined it`);
    });
    return flight.promise;
  };
  const finish = (opts) => serialize(() => finishNow(opts));

  return { isSupported, isActive, start, takeShot, finish, teardown, refreshLayout };
}

module.exports = {
  SCREEN_MODE_WARNING,
  SCREEN_START_OUTCOME,
  createScreenModeController,
  overlayHtml,
  paletteHtml,
  paletteSize,
  paletteBoundsFor,
  SCREEN_MODE_LAYERS,
};
