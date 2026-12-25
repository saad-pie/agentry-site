import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DSH_WORKSPACE_URL, WORKSPACE_PATH } from "../src/workspace-config.js";

const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
const vercel = JSON.parse(readFileSync(new URL("../vercel.json", import.meta.url), "utf8"));

test("workspace route is mounted at the Agentry-owned path", () => {
  assert.equal(WORKSPACE_PATH, "/workspace");
  assert.match(app, /currentPath === WORKSPACE_PATH/);
});

test("workspace route embeds the existing DSH runtime with a standalone fallback", () => {
  assert.equal(DSH_WORKSPACE_URL, "https://saadpie1-qwen-0-8.hf.space");
  assert.match(app, /title="Agentry workspace preview"/);
  assert.match(app, /src={DSH_WORKSPACE_URL}/);
  assert.match(app, /href={DSH_WORKSPACE_URL}[\s\S]*target="_blank"[\s\S]*rel="noopener noreferrer"/);
});

test("existing top-level DSH authentication bridge remains unchanged", () => {
  assert.match(app, /form\.action = "https:\/\/saadpie1-qwen-0-8\.hf\.space\/api\/auth\/bridge";/);
});

test("Vercel serves the SPA entry point for direct workspace URLs", () => {
  assert.ok(vercel.rewrites.some((rewrite) => rewrite.source === "/workspace" && rewrite.destination === "/index.html"));
});
