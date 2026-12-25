import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { WORKSPACE_PATH } from "../src/workspace-config.js";

const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
const firebaseHosting = JSON.parse(readFileSync(new URL("../firebase.json", import.meta.url), "utf8"));

test("workspace route is mounted at the Agentry-owned path", () => {
  assert.equal(WORKSPACE_PATH, "/workspace");
  assert.match(app, /currentPath === WORKSPACE_PATH/);
});

test("workspace route authenticates the Agentry user before mounting the Cloud Run DSH proxy", () => {
  assert.ok(app.includes("credentials: 'include'"));
  assert.ok(app.includes("/api/auth/dsh-assertion"));
  assert.ok(app.includes("VITE_DSH_PROXY_ORIGIN"));
  assert.ok(app.includes("fetch(`${DSH_PROXY_ORIGIN}/api/auth/bridge`"));
  assert.ok(app.includes("setWorkspaceAuthenticatedUid(user.uid)"));
  assert.ok(app.includes("workspaceAuthStatus === 'ready' && workspaceAuthenticatedUid === currentUser?.uid"));
  assert.ok(app.includes("src={`${DSH_PROXY_ORIGIN}/`}"));
  assert.ok(app.includes('title="Agentry DeepSeek Harness workspace"'));
  assert.ok(app.includes("allowFullScreen"));
  assert.ok(!app.includes("Your workspace starts here."));
});

test("Chat actions stay on the Agentry workspace route", () => {
  assert.match(app, /navigateTo\(WORKSPACE_PATH\)/);
  assert.doesNotMatch(app, /form\.action = "https:\/\/saadpie1-qwen-0-8\.hf\.space\/api\/auth\/bridge";/);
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
