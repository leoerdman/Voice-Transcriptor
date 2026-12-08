"use strict";

// SSOT for "how does a child process's text output get decoded".
//
// Every child is read as UTF-8, and PowerShell - whose default is the
// system OEM code page (CP866 / CP1251 / CP932 / ...) - is made to emit
// it. (A `cscript //U` branch used to live here for the Windows VBS paste;
// that paste is gone, see ./windows-paste-fallback.)

/** `powershell`/`pwsh` are made to emit UTF-8 with this prelude. */
const POWERSHELL_UTF8_PRELUDE =
  "$OutputEncoding=[Console]::OutputEncoding=[System.Text.Encoding]::UTF8;";

/**
 * PowerShell writes stdout in the system OEM code page (CP866 / CP1251 /
 * CP932 / …) unless told otherwise, which turns Cyrillic and CJK window
 * titles into mojibake. Returns args with the UTF-8 prelude prepended to
 * the `-Command` script; any other command line is returned untouched
 * (same array identity, so callers can tell nothing changed).
 */
function withUtf8OutputPrelude(cmd, args = []) {
  const base = String(cmd || "").toLowerCase().replace(/\.exe$/, "");
  if (base !== "powershell" && base !== "pwsh") return args;
  const cmdIdx = args.findIndex((a) => String(a || "").toLowerCase() === "-command");
  if (cmdIdx < 0 || cmdIdx + 1 >= args.length) return args;
  const script = args[cmdIdx + 1];
  if (typeof script !== "string" || script.startsWith(POWERSHELL_UTF8_PRELUDE)) return args;
  const next = args.slice();
  next[cmdIdx + 1] = POWERSHELL_UTF8_PRELUDE + script;
  return next;
}

/**
 * A child's stdout/stderr arrives in pipe-sized chunks, not lines. A
 * chunk can hold several records, or end in the middle of one.
 *
 * The backend's stderr used to be logged one chunk per main.log line,
 * whitespace collapsed: two records written in the same millisecond
 * (the `[multi]` and `[ru]` readings, say) came out glued into one
 * line, a record split across two chunks came out as two half-lines,
 * and a burst over the length cap lost its tail. Splitting on the
 * record separator, here, gives every record its own timestamped line.
 *
 * `push` takes decoded text (`stream.setEncoding` keeps multi-byte
 * characters whole across chunks); `flush` emits a final record that
 * had no trailing newline — call it on the stream's `end`. A line
 * longer than `maxLineChars` without a newline is emitted rather than
 * buffered without bound.
 *
 * @param {(line: string) => void} onLine  receives each non-blank line,
 *   trailing whitespace (`\r` included) removed, indentation kept
 * @param {{maxLineChars?: number}} [options]
 */
function createLineSplitter(onLine, { maxLineChars = 64 * 1024 } = {}) {
  let buffer = "";
  const emit = (line) => {
    const text = line.replace(/\s+$/, "");
    if (text.trim()) onLine(text);
  };
  return {
    push(chunk) {
      buffer += String(chunk == null ? "" : chunk);
      let idx;
      while ((idx = buffer.indexOf("\n")) >= 0) {
        emit(buffer.slice(0, idx));
        buffer = buffer.slice(idx + 1);
      }
      if (buffer.length > maxLineChars) {
        emit(buffer);
        buffer = "";
      }
    },
    flush() {
      const rest = buffer;
      buffer = "";
      emit(rest);
    },
  };
}

module.exports = {
  POWERSHELL_UTF8_PRELUDE,
  createLineSplitter,
  withUtf8OutputPrelude,
};
