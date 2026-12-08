"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const { WIN_FRONT_HELPER_SCRIPT, winFrontHelperArgs } = require("./win-front-helper");

test("the helper program is not fed through stdin", () => {
  const args = winFrontHelperArgs();
  assert.ok(args.includes("-EncodedCommand"));
  assert.ok(!args.includes("-"), "stdin must carry requests only");
  const encoded = args[args.indexOf("-EncodedCommand") + 1];
  assert.equal(Buffer.from(encoded, "base64").toString("utf16le"), WIN_FRONT_HELPER_SCRIPT);
});

test("main.js starts the helper with winFrontHelperArgs and writes only requests to stdin", () => {
  const src = fs.readFileSync(path.join(__dirname, "main.js"), "utf8");
  assert.match(src, /spawn\("powershell", winFrontHelperArgs\(\)/);
  assert.ok(!src.includes("WIN_FRONT_HELPER_SCRIPT + "), "the program must not be written to stdin");
});

test("a FRONT request written immediately after spawn is answered", { skip: process.platform !== "win32" }, async () => {
  const child = spawn("powershell", winFrontHelperArgs(), { stdio: ["pipe", "pipe", "pipe"] });
  child.stderr.resume();
  child.stdout.setEncoding("utf8");
  try {
    const line = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("no answer to the first FRONT")), 15000);
      let buf = "";
      child.stdout.on("data", (d) => {
        buf += d;
        const i = buf.indexOf("\n");
        if (i >= 0) { clearTimeout(timer); resolve(buf.slice(0, i).trim()); }
      });
      child.stdin.write("FRONT\n");
    });
    assert.ok(line.startsWith("RESULT:"));
    JSON.parse(line.slice("RESULT:".length));
  } finally {
    child.kill();
  }
});
