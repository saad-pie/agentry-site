import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DSH_WORKSPACE_URL, WORKSPACE_PATH } from "../src/workspace-config.js";

const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
const firebaseHosting = JSON.parse(readFileSync(new URL("../firebase.json", import.meta.url), "utf8"));

test("workspace route is mounted at the Agentry-owned path", () => {
  assert.equal(WORKSPACE_PATH, "/workspace");
  assert.match(app, /currentPath === WORKSPACE_PATH/);
});

test("workspace route uses the secure top-level Agentry handoff instead of an iframe", () => {
  assert.equal(DSH_WORKSPACE_URL, "https://saadpie1-qwen-0-8.hf.space");
  assert.match(app, /Your workspace starts here\./);
  assert.match(app, /onClick={handleOpenChat}/);
  assert.doesNotMatch(app, /<iframe[\s\S]*DSH_WORKSPACE_URL/);
});

test("existing top-level DSH authentication bridge remains unchanged", () => {
  assert.match(app, /form\.action = "https:\/\/saadpie1-qwen-0-8\.hf\.space\/api\/auth\/bridge";/);
});


test("Firebase Hosting serves the Agentry SPA for direct workspace URLs", () => {
  const hosting = firebaseHosting.hosting.find((entry) => entry.target === "agentry");
  assert.ok(hosting, "Agentry Firebase Hosting target must exist");
  assert.ok(
    hosting.rewrites.some((rewrite) => rewrite.source === "**" && rewrite.destination === "/index.html"),
    "Firebase catch-all must route /workspace to the React application"
  );
});

test("workspace sign-in returns to the requested workspace path", () => {
  assert.match(app, /next=\$\{encodeURIComponent\(WORKSPACE_PATH\)\}/);
  assert.match(app, /requestedReturnPath === WORKSPACE_PATH/);
});
