import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomInt } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { createDeck } from "../engine/registry.mjs";
import { createVerifierStore } from "../engine/view-access.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
// Keep this fixture's front door and consecutive workers below ephemeral ports,
// away from the startup fixture's dynamically allocated worker range.
const childPortRange = async () => {
  for (let attempt = 0; attempt < 10; attempt++) {
    const first = randomInt(2000, 4000) * 10, servers = [];
    try {
      for (let i = 0; i < 10; i++) {
        const server = net.createServer(); servers.push(server);
        server.listen(first + i, "127.0.0.1"); await once(server, "listening");
      }
      return first;
    } catch (error) { if (error.code !== "EADDRINUSE") throw error; }
    finally { await Promise.all(servers.map(server => new Promise(resolve => server.close(resolve)))); }
  }
  throw new Error("could not reserve a child port range");
};
const fixture = async (publicHost = true) => {
  const root = mkdtempSync(path.join(tmpdir(), "decks-public-slug-"));
  const theme = path.join(root, "themes", "starter");
  mkdirSync(theme, { recursive: true });
  for (const [name, body] of Object.entries({
    "theme.css": ".slide { width:1280px; height:720px; }", "tokens.css": ":root {}",
    "GUIDANCE.md": "# Fixture", "guidance.json": '{"rules":[]}',
  })) writeFileSync(path.join(theme, name), body);
  const make = (name, fields) => {
    const deck = createDeck({ contentRoot: root, name,
      owner: { id: "local:owner@example.com", email: "owner@example.com", name: "owner", type: "human" } });
    const file = path.join(root, "decks", deck.deckId, "deck.json");
    const manifest = { ...JSON.parse(readFileSync(file, "utf8")), ...fields };
    // Two independent slides exercise native navigation, not a mocked viewer.
    manifest.slides = ["title", "second"];
    const slides = path.join(root, "decks", deck.deckId, "slides");
    writeFileSync(path.join(slides, "second.html"), readFileSync(path.join(slides, "title.html")));
    writeFileSync(file, JSON.stringify(manifest));
    return deck;
  };
  const open = make("open-talk", { public: true, publicSlug: "public-talk", publicAccess: "open" });
  const gated = make("gated-talk", { public: true, publicSlug: "gated-talk" });
  const privateDeck = make("private-talk", { public: false, publicSlug: "private-talk", publicAccess: "open" });
  make("collision-a", { public: true, publicSlug: "collision", publicAccess: "open" });
  make("collision-b", { public: true, publicSlug: "collision", publicAccess: "open" });
  make("reserved", { public: true, publicSlug: "healthz", publicAccess: "open" });
  const port = await childPortRange(), childPort = port + 1;
  const child = spawn(process.execPath, ["engine/host.mjs"], {
    cwd: ROOT, env: { ...process.env, DECKS_CONTENT_ROOT: root, DECKS_HOST: "127.0.0.1",
      PORT: String(port), DECKS_CHILD_PORT_START: String(childPort),
      DECKS_PUBLIC_VIEW_ONLY: String(publicHost), DECKS_VIEW_PASSWORD: "fixture-global-password",
      DECKS_IAP_ENABLED: "true", DECKS_PUBLIC_ORIGIN: `http://127.0.0.1:${port}` },
    stdio: ["ignore", "pipe", "pipe"], detached: process.platform !== "win32",
  });
  let log = ""; child.stdout.on("data", data => { log += data; }); child.stderr.on("data", data => { log += data; });
  const base = `http://127.0.0.1:${port}`;
  const close = async () => {
    const exited = child.exitCode === null && child.signalCode === null ? once(child, "exit") : null;
    try { process.platform === "win32" ? child.kill("SIGTERM") : process.kill(-child.pid, "SIGTERM"); } catch {}
    if (exited) await exited;
    rmSync(root, { recursive: true, force: true });
  };
  try {
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      try { if ((await fetch(base + "/healthz", { signal: AbortSignal.timeout(500) })).ok)
        return { root, base, open, gated, privateDeck, close }; } catch {}
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    throw new Error(`host failed to start:\n${log}`);
  } catch (error) { await close(); throw error; }
};

test("public aliases retain routing, private boundaries and per-document gates", async () => {
  const f = await fixture();
  try {
    for (const route of ["/public-talk", "/public-talk/?slide=2&lang=ja", `/d/${f.open.documentId}`]) {
      const page = await fetch(f.base + route, { headers: { cookie: `decks_document=${f.gated.documentId}` } });
      assert.equal(page.status, 200);
      const html = await page.text();
      assert.match(html, /id="stage"/);
      assert.doesNotMatch(html, /name="password"|Open edit mode/);
      assert.match(page.headers.get("set-cookie"), new RegExp(f.open.documentId));
    }
    const asset = `/decks/${f.open.deckId}/slides/title.html`;
    assert.equal((await fetch(f.base + asset)).status, 200);
    assert.equal((await fetch(f.base + "/engine/i18n.js", {
      headers: { referer: f.base + "/public-talk/" },
    })).status, 200, "alias referrer selects the correct document without a cookie");
    const locked = await fetch(f.base + "/gated-talk");
    assert.match(await locked.text(), /name="password"/);
    assert.equal((await fetch(f.base + `/decks/${f.gated.deckId}/slides/title.html`)).status, 401);
    assert.equal((await fetch(f.base + `/d/${f.privateDeck.documentId}`)).status, 404);
    assert.doesNotMatch(await (await fetch(f.base + "/private-talk")).text(), /id="stage"/);
    assert.equal((await fetch(f.base + "/collision")).status, 404);
    assert.equal((await (await fetch(f.base + "/healthz")).json()).ok, true);
    for (const route of [`/decks/${f.open.deckId}/deck.json`, `/decks/${f.open.deckId}/.history/access.json`, "/api/state"]) {
      assert.notEqual((await fetch(f.base + route, { headers: { referer: f.base + "/public-talk" } })).status, 200);
    }
    assert.equal((await fetch(f.base + "/api/decks", { method: "POST" })).status, 403);
    // A subsequently owner-set verifier takes precedence over explicit openness.
    createVerifierStore(path.join(f.root, "decks", f.open.deckId), f.open.documentId).set("fixture-owner-password");
    assert.match(await (await fetch(f.base + "/public-talk")).text(), /name="password"/);
    assert.equal((await fetch(f.base + asset)).status, 401);
  } finally { await f.close(); }
});

test("public aliases and open access cannot bypass private host identity", async () => {
  const f = await fixture(false);
  try {
    for (const route of ["/public-talk", `/d/${f.open.documentId}`]) {
      const response = await fetch(f.base + route, { redirect: "manual" });
      assert.notEqual(response.status, 200);
      assert.doesNotMatch(await response.text(), /id="stage"/);
    }
  } finally { await f.close(); }
});

test("native public viewer keeps slide links, swipe, language and fullscreen", {
  skip: process.env.DECKS_TEST_PUBLIC_BROWSER !== "true",
}, async () => {
  const { chromium } = await import("@playwright/test");
  const f = await fixture();
  let browser;
  try {
    browser = await chromium.launch({ channel: "chrome", headless: true });
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, locale: "ja-JP" });
    const page = await context.newPage();
    const errors = []; page.on("pageerror", error => errors.push(error.message));
    await page.goto(f.base + "/public-talk/?slide=2&lang=en");
    await page.locator("iframe.active").waitFor();
    assert.equal(await page.locator("iframe.active").getAttribute("title"), "Slide 2 of 2");
    await page.keyboard.press("ArrowLeft");
    await page.waitForURL("**/public-talk/?mode=present&slide=1&lang=en");
    const active = page.frames().find(frame => frame.url().includes("/title.html"));
    await active.waitForFunction(() => typeof window.setI18nLocale === "function");
    await active.evaluate(() => {
      const start = new Event("touchstart"), end = new Event("touchend");
      Object.defineProperty(start, "touches", { value: [{ clientX: 300, clientY: 200 }] });
      Object.defineProperty(end, "changedTouches", { value: [{ clientX: 100, clientY: 205 }] });
      document.dispatchEvent(start); document.dispatchEvent(end);
    });
    await page.waitForURL("**/public-talk/?mode=present&slide=2&lang=en");
    await page.locator("#locale").click();
    await page.waitForURL("**/public-talk/?mode=present&slide=2&lang=ja");
    await page.reload();
    assert.equal(await page.locator("iframe.active").getAttribute("title"), "Slide 2 of 2");
    await page.locator("#full").click();
    await page.waitForFunction(() => !!document.fullscreenElement);
    await page.evaluate(() => document.exitFullscreen());
    await page.setViewportSize({ width: 1440, height: 900 });
    const bounds = await page.locator("#stage").boundingBox();
    assert(bounds.x >= -1 && bounds.y >= -1 && bounds.x + bounds.width <= 1441);
    assert.deepEqual(errors, []);
    await context.close();
  } finally { if (browser) await browser.close(); await f.close(); }
});
