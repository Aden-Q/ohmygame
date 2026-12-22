// Temporary probe, never committed upstream: how soon does a recording have data, in a browser just launched (as the
// test's first recording is) and in one that has recorded before?
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "vitest";
import { EngineClient } from "../packages/client/src/index.ts";
import { previewModule, projectModule, startEngine } from "../packages/engine/src/index.ts";
import { closeBrowser, launchBrowser } from "../packages/engine/src/preview/browser.ts";

const ROUNDS = Number(process.env.PROBE_ROUNDS ?? 6);

const HOST_STUB = `
  window.__messages = [];
  window.__nextAudioContextMode = null;
  const NativeAudioContext = window.AudioContext;
  if (NativeAudioContext) {
    window.AudioContext = class extends NativeAudioContext {
      constructor(...args) {
        super(...args);
        if (window.__nextAudioContextMode) {
          window.__nextAudioContextMode = null;
          Object.defineProperty(this, "state", { configurable: true, get: () => "suspended" });
          this.resume = () => new Promise(() => {});
        }
      }
    };
  }
  const NativeMediaRecorder = window.MediaRecorder;
  window.MediaRecorder = class extends NativeMediaRecorder {
    constructor(...args) {
      super(...args);
      window.__recorder = this;
    }
  };
  window.__omgHost = {
    post(msg) {
      window.__messages.push({ type: msg.ohmygame, mimeType: msg.mimeType, size: msg.data?.size ?? 0 });
    },
  };
`;

// ms from MediaRecorder.start() until requestData() first returns bytes, with the bridge's own settings, four times in one page.
const FIRST_BYTES = `(async () => {
  const types = ["video/mp4;codecs=avc1.42E01E,mp4a.40.2", "video/mp4", "video/webm;codecs=vp9,opus", "video/webm;codecs=vp8,opus", "video/webm"];
  const mimeType = types.find((type) => MediaRecorder.isTypeSupported(type));
  const ms = [];
  for (let i = 0; i < 4; i++) {
    const stream = document.getElementById("c").captureStream(30);
    const recorder = new MediaRecorder(stream, { ...(mimeType ? { mimeType } : {}), videoBitsPerSecond: 4000000 });
    ms.push(await new Promise((resolve) => {
      let startedAt = 0;
      let timer;
      const giveUp = setTimeout(() => { clearInterval(timer); resolve(-1); }, 15000);
      recorder.ondataavailable = (event) => {
        if (event.data && event.data.size) { clearInterval(timer); clearTimeout(giveUp); resolve(Math.round(performance.now() - startedAt)); }
      };
      recorder.start(1000);
      startedAt = performance.now();
      timer = setInterval(() => { if (recorder.state === "recording") recorder.requestData(); }, 10);
    }));
    if (recorder.state !== "inactive") recorder.stop();
    for (const track of stream.getTracks()) track.stop();
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return { mimeType, ms };
})()`;

test("probe: how soon a recording has data, cold and warm", async () => {
  const home = realpathSync(mkdtempSync(path.join(os.tmpdir(), "omg-probe-record-")));
  const game = path.join(home, "game");
  mkdirSync(game, { recursive: true });
  writeFileSync(path.join(game, "ohmygame.json"), "{}");
  writeFileSync(
    path.join(game, "index.html"),
    `<!doctype html><canvas id="c" width="160" height="120"></canvas>
<script>
  const c = document.getElementById("c");
  const ctx = c.getContext("2d");
  let tick = 0;
  setInterval(() => { ctx.fillStyle = tick++ % 2 ? "#4af" : "#f84"; ctx.fillRect(0, 0, 160, 120); }, 30);
</script>`,
  );
  const engine = await startEngine({ home, modules: [projectModule(), previewModule()] });
  const client = new EngineClient({ url: engine.url, token: engine.token, cwd: game });
  const preview = (await client.run("preview", {})).data as { url: string };
  const firstBytes: unknown[] = [];
  const asTheTest: unknown[] = [];
  const asTheFix: unknown[] = [];
  try {
    for (let round = 0; round < ROUNDS; round++) {
      // 1. A browser just launched: first-bytes latency of four recorders in a row (the first is cold).
      let browser = await launchBrowser();
      try {
        const page = await browser.newPage();
        await page.goto(preview.url, { waitUntil: "load" });
        firstBytes.push(await page.evaluate(FIRST_BYTES));
      } finally {
        await closeBrowser(browser);
      }
      // 2. As the test does it: a browser just launched, video only, start, 300 ms, stop; then the same again, warm.
      browser = await launchBrowser();
      try {
        const page = await browser.newPage();
        await page.addInitScript(HOST_STUB);
        await page.goto(preview.url, { waitUntil: "load" });
        const bytes: number[] = [];
        for (let i = 0; i < 3; i++) {
          await page.evaluate(`(() => { window.__messages.length = 0; window.__nextAudioContextMode = "blocked"; })()`);
          await page.evaluate(`dispatchEvent(new CustomEvent("omg-host", { detail: { ohmygame: "record", action: "start" } }))`);
          await page.waitForFunction(`window.__messages.some((m) => m.type === "record-started")`);
          await page.waitForTimeout(300);
          await page.evaluate(`dispatchEvent(new CustomEvent("omg-host", { detail: { ohmygame: "record", action: "stop" } }))`);
          await page.waitForFunction(`window.__messages.some((m) => m.type === "record-stopped" || m.type === "record-failed")`);
          const messages = await page.evaluate<{ type: string; size: number }[]>(`window.__messages`);
          bytes.push(messages.filter((m) => m.type === "record-data").reduce((sum, m) => sum + m.size, 0));
        }
        asTheTest.push(bytes);
      } finally {
        await closeBrowser(browser);
      }
      // 3. As the fix does it: a browser just launched, video only, start, ask the recorder until it has something, stop.
      browser = await launchBrowser();
      try {
        const page = await browser.newPage();
        await page.addInitScript(HOST_STUB);
        await page.goto(preview.url, { waitUntil: "load" });
        await page.evaluate(`(() => { window.__messages.length = 0; window.__nextAudioContextMode = "blocked"; })()`);
        await page.evaluate(`dispatchEvent(new CustomEvent("omg-host", { detail: { ohmygame: "record", action: "start" } }))`);
        await page.waitForFunction(`window.__messages.some((m) => m.type === "record-started")`);
        const startedAt = Date.now();
        await page.waitForFunction(`(window.__recorder.requestData(), window.__messages.some((m) => m.type === "record-data" && m.size > 0))`);
        const waitedMs = Date.now() - startedAt;
        await page.evaluate(`dispatchEvent(new CustomEvent("omg-host", { detail: { ohmygame: "record", action: "stop" } }))`);
        await page.waitForFunction(`window.__messages.some((m) => m.type === "record-stopped" || m.type === "record-failed")`);
        const messages = await page.evaluate<{ type: string; size: number }[]>(`window.__messages`);
        asTheFix.push({ waitedMs, bytes: messages.filter((m) => m.type === "record-data").reduce((sum, m) => sum + m.size, 0), failed: messages.some((m) => m.type === "record-failed") });
      } finally {
        await closeBrowser(browser);
      }
    }
  } finally {
    await engine.close();
    rmSync(home, { recursive: true, force: true, maxRetries: 20 });
  }
  console.log("PROBE_RECORD " + JSON.stringify({ platform: process.platform, arch: process.arch, cpus: os.cpus().length, firstBytes, bytesAfter300ms: asTheTest, asTheFix }));
}, 600_000);
