"use strict";

// Solo's "this is mine" press (docs/SOLO.md section 7): read the text the
// user has selected in whatever app is in front, and hand it to the backend,
// which finds the recording it came from.
//
// The selection is read the way a user would move it: the platform's copy
// keystroke, then the clipboard. The clipboard is emptied first, so a press
// with nothing selected reads as nothing instead of as whatever was copied
// last, and the caller restores the user's clipboard afterwards through the
// same lease the paste path uses (desktop/clipboard-lease.js). The keystroke
// is sent by the tools the paste path already relies on (System Events on
// macOS, WScript.Shell SendKeys on Windows, xdotool on Linux), so macOS asks
// for the permission the paste already needs.
//
// Pure of Electron: the clipboard, the command runner and the HTTP module are
// injected (desktop/selection-feedback.test.js).

/** How long the clipboard gets to receive the copy, and how often it is looked at. */
const COPY_WAIT_MS = 600;
const COPY_POLL_MS = 25;
/** The backend answers from the sidecars of the newest recordings; this is generous. */
const REQUEST_TIMEOUT_MS = 15000;

/**
 * The command that sends the platform's copy keystroke, or null where there
 * is no tool for it. `key code 8` is "c" (the paste path sends `key code 9`).
 */
function copyCommand(platform) {
  if (platform === "darwin") {
    return {
      cmd: "osascript",
      args: ["-e", 'tell application "System Events" to key code 8 using command down'],
    };
  }
  if (platform === "win32") {
    return {
      cmd: "powershell",
      args: [
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-Command",
        "(New-Object -ComObject WScript.Shell).SendKeys('^c')",
      ],
    };
  }
  if (platform === "linux") {
    return { cmd: "xdotool", args: ["key", "--clearmodifiers", "ctrl+c"] };
  }
  return null;
}

/**
 * Copy the front app's selection and read it back.
 *
 * @param {{platform: string, clipboard: {clear: Function, readText: Function}, runCommand: Function, sleep: Function}} deps
 * @returns {Promise<{ok: boolean, text: string, reason?: string}>}
 */
async function readSelectedText({ platform, clipboard, runCommand, sleep }) {
  const command = copyCommand(platform);
  if (!command) return { ok: false, text: "", reason: "unsupported-platform" };
  clipboard.clear();
  const sent = await runCommand(command.cmd, command.args, { timeoutMs: 4000 });
  if (!sent.ok) return { ok: false, text: "", reason: String(sent.stderr || "copy-failed").trim() || "copy-failed" };
  for (let waited = 0; waited <= COPY_WAIT_MS; waited += COPY_POLL_MS) {
    const text = String(clipboard.readText() || "");
    if (text.trim()) return { ok: true, text };
    await sleep(COPY_POLL_MS);
  }
  return { ok: true, text: "" };
}

/**
 * Ask the backend to learn from the selection.
 *
 * @returns {Promise<{queued: boolean, words?: number, reason?: string}>}
 */
function postSelection({ http, baseUrl, token, selection }) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({ selection });
    const req = http.request(
      `${baseUrl}/api/voice/feedback`,
      {
        method: "POST",
        timeout: REQUEST_TIMEOUT_MS,
        headers: {
          "content-type": "application/json",
          "content-length": Buffer.byteLength(body),
          "x-api-token": token,
        },
      },
      (res) => {
        let data = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => { data += chunk; });
        res.on("end", () => {
          if (res.statusCode !== 200) return reject(new Error(`backend answered ${res.statusCode}`));
          try { resolve(JSON.parse(data)); } catch (e) { reject(e); }
        });
      },
    );
    req.on("timeout", () => req.destroy(new Error("backend did not answer in time")));
    req.on("error", reject);
    req.end(body);
  });
}

/** The words the capsule shows for what the backend answered. */
function feedbackStatusText(answer) {
  if (answer && answer.queued) {
    const n = Number(answer.words) || 0;
    return `Mine: ${n} ${n === 1 ? "word" : "words"}`;
  }
  return "No Match";
}

module.exports = {
  copyCommand,
  readSelectedText,
  postSelection,
  feedbackStatusText,
};
