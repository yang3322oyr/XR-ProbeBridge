#!/usr/bin/env node
"use strict";

// Render the canonical vector artwork (media/icon.svg) to the committed VS Code
// extension icon (media/icon.png). Requires the development-only renderer:
// run `npm install` once, then `npm run icon`.

const fs = require("node:fs");
const path = require("node:path");

let Resvg;
try {
  ({ Resvg } = require("@resvg/resvg-js"));
} catch {
  console.error("Missing @resvg/resvg-js. Run `npm install` in this project, then `npm run icon` again.");
  process.exit(1);
}

const projectRoot = path.resolve(__dirname, "..");
const source = path.join(projectRoot, "media", "icon.svg");
const destination = path.join(projectRoot, "media", "icon.png");

const svg = fs.readFileSync(source);
const rendered = new Resvg(svg, { fitTo: { mode: "original" } }).render();
if (rendered.width !== 834 || rendered.height !== 834) {
  throw new Error(`Unexpected icon dimensions: ${rendered.width}x${rendered.height}`);
}
fs.writeFileSync(destination, rendered.asPng());
console.log(`Rendered ${source} -> ${destination} (${rendered.width}x${rendered.height})`);
