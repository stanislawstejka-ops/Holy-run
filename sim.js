// Loads the game rules straight out of game.html, so client and server never drift apart.
"use strict";
const fs = require("fs"), path = require("path"), vm = require("vm");

function between(src, start, end) {
  const a = src.indexOf(start), b = src.indexOf(end, a);
  if (a < 0 || b < 0) throw new Error(`game.html: cannot find the section starting "${start}"`);
  return src.slice(a, b);
}

module.exports = function loadSim(file = path.join(__dirname, "game.html")) {
  const src = fs.readFileSync(file, "utf8");
  const code =
    '"use strict";\n' +
    between(src, "const GY=", "/* ---------- sound") +
    between(src, "/* ---------- simulation", "/* ---------- networking") +
    ";({newGame,step,command,snapshot,end,H})";
  return vm.runInNewContext(code, {}, { filename: "game-rules" });
};
