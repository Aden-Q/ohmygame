// Temporary probe, never committed upstream: after how long does a recording that has an audio track hold audio that
// decodes? Each sequence is a browser just launched that first makes the test's video-only recording, as the test does.
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "vitest";
import type { Page } from "playwright-core";
import { EngineClient } from "../packages/client/src/index.ts";
import { previewModule, projectModule, startEngine } from "../packages/engine/src/index.ts";
import { closeBrowser, launchBrowser } from "../packages/engine/src/preview/browser.ts";

const ROUNDS = Number(process.env.PROBE_ROUNDS ?? 2);
const STOP_AFTER = [0, 50, 100, 200, 450];

const HOST_STUB = `
  window.__messages = [];
  window.__chunks = [];
  window.__nextAudioContextMode = null;
  const NativeAudioContext = window.AudioContext;
  window.__NativeAudioContext = NativeAudioContext;
  const nativeState = (ctx) => Object.getOwnPropertyDescriptor(BaseAudioContext.prototype, "state").get.call(ctx);
  window.MediaRecorder = class extends window.MediaRecorder {
    constructor(stream, ...rest) {
      super(stream, ...rest);
      window.__recorder = this;
      window.__recorderTracks = stream.getTracks().map((t) => t.kind + ":" + t.readyState + (t.muted ? ":muted" : ""));
    }
  };
  window.AudioContext = class extends NativeAudioContext {
    constructor(...args) {
      super(...args);
      const mode = window.__nextAudioContextMode;
      if (mode) {
        window.__nextAudioContextMode = null;
        const born = performance.now();
        const probe = { mode, native0: nativeState(this) };
        if (mode === "delayed") {
          window.__mixerCtx = this;
          window.__mixerProbe = probe;
        }
        let ready = false;
        Object.defineProperty(this, "state", { configurable: true, get: () => (ready ? "running" : "suspended") });
        const rawResume = super.resume.bind(this);
        this.resume =
          mode === "blocked"
            ? () => new Promise(() => {})
            : async () => {
                probe.nativeAtResume = nativeState(this);
                await new Promise((resolve) => setTimeout(resolve, 25));
                const before = performance.now();
                await rawResume();
                probe.rawResumeMs = Math.round(performance.now() - before);
                probe.readyAt = Math.round(performance.now() - born);
                ready = true;
              };
      }
    }
  };
  window.__omgHost = {
    post(msg) {
      if (msg.ohmygame === "record-data" && msg.data instanceof Blob) window.__chunks.push(msg.data);
      window.__messages.push({ type: msg.ohmygame, reason: msg.reason, size: msg.data?.size ?? 0 });
    },
  };
  const peakOf = (decoded) => {
    const ch = decoded.getChannelData(0);
    let peak = 0;
    for (let i = 0; i < ch.length; i++) peak = Math.max(peak, Math.abs(ch[i]));
    return { peak: Math.round(peak * 1000) / 1000, seconds: Math.round(decoded.duration * 1000) / 1000 };
  };
  // As the test decodes: a real AudioContext.
  window.__decodeNative = async () => {
    const ac = new NativeAudioContext();
    try {
      return peakOf(await ac.decodeAudioData(await new Blob(window.__chunks).arrayBuffer()));
    } catch (error) {
      return { error: String((error && error.message) || error) };
    } finally {
      await ac.close();
    }
  };
  // Asks the recorder for what it has every 30 ms until that decodes to something audible.
  window.__untilAudible = async (limitMs) => {
    const began = performance.now();
    let polls = 0;
    let firstData = -1;
    let firstDecode = -1;
    for (;;) {
      polls++;
      if (window.__recorder.state === "recording") window.__recorder.requestData();
      await new Promise((resolve) => setTimeout(resolve, 30));
      const now = Math.round(performance.now() - began);
      if (window.__chunks.length) {
        if (firstData < 0) firstData = now;
        let decoded;
        try {
          decoded = peakOf(await new OfflineAudioContext(1, 1, 48000).decodeAudioData(await new Blob(window.__chunks).arrayBuffer()));
        } catch {}
        if (decoded && firstDecode < 0) firstDecode = now;
        if (decoded && decoded.peak > 0.1) return { audibleAfterMs: Math.round(performance.now() - began), polls, firstData, firstDecode };
      }
      if (now > limitMs) return { audibleAfterMs: -1, polls, firstData, firstDecode };
    }
  };
`;

const START = `dispatchEvent(new CustomEvent("omg-host", { detail: { ohmygame: "record", action: "start" } }))`;
const STOP = `dispatchEvent(new CustomEvent("omg-host", { detail: { ohmygame: "record", action: "stop" } }))`;
const ENDED = `window.__messages.some((m) => m.type === "record-stopped" || m.type === "record-failed")`;

// The test's first recording: video only, stopped after 300 ms.
const videoOnlyFirst = async (page: Page) => {
  await page.evaluate(`window.__nextAudioContextMode = "blocked"`);
  await page.evaluate(START);
  await page.waitForFunction(`window.__messages.some((m) => m.type === "record-started")`);
  await page.waitForTimeout(300);
  await page.evaluate(STOP);
  await page.waitForFunction(ENDED);
};

// The test's second recording, up to where it waits: late AudioContexts after the recording started.
const startWithLateAudio = async (page: Page) => {
  await page.evaluate(`(() => { window.__messages.length = 0; window.__chunks.length = 0; window.__nextAudioContextMode = "delayed"; })()`);
  const startedAt = Date.now();
  await page.evaluate(START);
  await page.waitForFunction(`window.__messages.some((m) => m.type === "record-started")`);
  const startMs = Date.now() - startedAt;
  await page.evaluate(`window.__stopLate = window.startLateAudio()`);
  return startMs;
};

const stopAndRead = async (page: Page) => {
  const mixerMsAtStop = await page.evaluate<number>(`(() => { const ms = Math.round(window.__mixerCtx.currentTime * 1000); ${STOP}; return ms; })()`);
  await page.waitForFunction(ENDED);
  await page.evaluate(`window.__stopLate && window.__stopLate()`);
  const read = await page.evaluate<object>(`(async () => ({
    tracks: window.__recorderTracks,
    mimeType: window.__recorder.mimeType,
    chunks: window.__chunks.map((b) => b.size),
    failed: window.__messages.some((m) => m.type === "record-failed"),
    mixer: window.__mixerProbe,
    decode: await window.__decodeNative(),
  }))()`);
  return { mixerMsAtStop, ...read };
};

test("probe: when a recording with an audio track holds audio that decodes", async () => {
  const out = process.env.PROBE_OUT;
  const home = realpathSync(mkdtempSync(path.join(os.tmpdir(), "omg-probe-audio-")));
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
  window.startLateAudio = () => {
    const a1 = new AudioContext();
    const osc1 = a1.createOscillator();
    const g1 = a1.createGain();
    g1.gain.value = 0.35;
    osc1.connect(g1);
    g1.connect(a1.destination);
    osc1.start();
    const a2 = new AudioContext();
    const osc2 = a2.createOscillator();
    const g2 = a2.createGain();
    g2.gain.value = 0.2;
    osc2.connect(g2);
    g2.connect(a2.destination);
    osc2.start();
    return () => { osc1.stop(); osc2.stop(); a1.close(); a2.close(); };
  };
</script>`,
  );
  const engine = await startEngine({ home, modules: [projectModule(), previewModule()] });
  const client = new EngineClient({ url: engine.url, token: engine.token, cwd: game });
  const preview = (await client.run("preview", {})).data as { url: string };
  const note = (line: object) => {
    const text = JSON.stringify({ probe: "audio", platform: process.platform, cpus: os.cpus().length, run: process.env.PROBE_RUN, ...line });
    if (out) appendFileSync(out, text + "\n");
    else console.log("PROBE_AUDIO " + text);
  };
  const fresh = async <T>(body: (page: Page) => Promise<T>) => {
    const browser = await launchBrowser();
    try {
      const page = await browser.newPage();
      await page.addInitScript(HOST_STUB);
      await page.goto(preview.url, { waitUntil: "load" });
      await videoOnlyFirst(page);
      return await body(page);
    } finally {
      await closeBrowser(browser);
    }
  };
  try {
    for (let round = 0; round < ROUNDS; round++) {
      // 1. Stopped after a fixed time, as the test does with 450 ms.
      for (const stopAfter of STOP_AFTER) {
        note(
          await fresh(async (page) => {
            const startMs = await startWithLateAudio(page);
            await page.waitForTimeout(stopAfter);
            return { seq: "fixed", stopAfter, startMs, ...(await stopAndRead(page)) };
          }),
        );
      }
      // 2. Stopped once what the recorder has decodes to something audible.
      note(
        await fresh(async (page) => {
          const startMs = await startWithLateAudio(page);
          const waited = await page.evaluate<object>(`window.__untilAudible(15000)`);
          return { seq: "audible", startMs, ...waited, ...(await stopAndRead(page)) };
        }),
      );
    }
  } finally {
    await engine.close();
    rmSync(home, { recursive: true, force: true, maxRetries: 20 });
  }
}, 600_000);
