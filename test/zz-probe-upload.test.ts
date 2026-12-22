// Temporary probe, never committed: when does the page finish reading uploaded files, relative to the upload call returning?
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { expect, test } from "vitest";
import { EngineClient } from "../packages/client/src/index.ts";
import { projectModule, startEngine } from "../packages/engine/src/index.ts";
import { browserModule } from "../packages/engine/src/browser/module.ts";

const ROUNDS = Number(process.env.PROBE_ROUNDS ?? 10);

test("probe: upload returns before the page has read the files?", async () => {
  const home = realpathSync(mkdtempSync(path.join(os.tmpdir(), "omg-probe-upload-")));
  const game = path.join(home, "game");
  mkdirSync(game, { recursive: true });
  writeFileSync(path.join(game, "ohmygame.json"), "{}");
  writeFileSync(path.join(game, "index.html"), "<h1>hi</h1>");
  const site = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(`<!doctype html><title>Upload Probe</title>
      <input id="single" type="file" />
      <button onclick="document.getElementById('single').click()">Pick Single</button>
      <input id="multi" type="file" multiple />
      <button onclick="document.getElementById('multi').click()">Pick Multi</button>
      <input id="dir" type="file" webkitdirectory />
      <button onclick="document.getElementById('dir').click()">Pick Folder</button>
      <p id="out">none</p>
      <p id="timing">T:0:0</p>
      <script>
        async function report(files) {
          const startedAt = Date.now();
          const list = [];
          for (const f of files) list.push((f.webkitRelativePath || f.name) + ':' + await f.text());
          document.getElementById('out').textContent = list.sort().join('|');
          document.getElementById('timing').textContent = 'T:' + startedAt + ':' + Date.now();
        }
        for (const id of ['single', 'multi', 'dir']) document.getElementById(id).addEventListener('change', (e) => report(e.target.files));
      </script>`);
  });
  await new Promise<void>((resolve) => site.listen(0, "127.0.0.1", () => resolve()));
  const { port } = site.address() as { port: number };
  const engine = await startEngine({ home: path.join(home, "browser-home"), modules: [projectModule(), browserModule()] });
  const client = new EngineClient({ url: engine.url, token: engine.token, cwd: game });
  const stage = async (name: string, body: string): Promise<string> => {
    const response = await fetch(`${engine.url}/v1/uploads?${new URLSearchParams({ name })}`, { method: "PUT", headers: { authorization: `Bearer ${engine.token}` }, body });
    expect(response.status).toBe(200);
    return ((await response.json()) as { path: string }).path;
  };
  const chooser = async (): Promise<{ id: string; pageId: string }> => {
    for (let i = 0; i < 100; i++) {
      const state = (await client.run("browser_state", {})).data as { fileChooser?: { id: string; pageId: string } };
      if (state.fileChooser) return state.fileChooser;
      await delay(20);
    }
    throw new Error("no chooser");
  };
  const rows: Record<string, unknown>[] = [];
  try {
    const opened = await client.run("browser_open", { url: `http://127.0.0.1:${port}/` });
    const ref = (label: string) => new RegExp(`button "${label}" \\[ref=(e\\d+)\\]`).exec(opened.text)![1]!;
    const kinds = [
      { kind: "single", button: "Pick Single", files: (r: number) => [{ name: `one-${r}.txt`, body: `one-${r}` }] },
      { kind: "multi", button: "Pick Multi", files: (r: number) => [{ name: `a-${r}.txt`, body: `a-${r}` }, { name: `b-${r}.txt`, body: `b-${r}` }] },
      { kind: "dir", button: "Pick Folder", files: (r: number) => [{ name: `index-${r}.html`, body: `<h1>${r}</h1>`, relativePath: `dist/index-${r}.html` }, { name: `game-${r}.js`, body: `console.log(${r})`, relativePath: `dist/src/game-${r}.js` }] },
    ];
    for (let round = 0; round < ROUNDS; round++) {
      for (const each of kinds) {
        await client.run("browser_act", { action: "click", ref: ref(each.button) });
        const fc = await chooser();
        const files = each.files(round);
        const uploads = [];
        for (const file of files) uploads.push({ path: await stage(file.name, file.body), name: file.name, ...("relativePath" in file ? { relativePath: file.relativePath } : {}) });
        const marker = files[0]!.body;
        await client.run("browser_input", { type: "upload", chooserId: fc.id, pageId: fc.pageId, uploads });
        const returnedAt = Date.now();
        const first = await client.run("browser_look", {});
        const firstLookAt = Date.now();
        let seen = first;
        let polls = 0;
        while (!seen.text.includes(marker) && polls < 400) {
          await delay(5);
          seen = await client.run("browser_look", {});
          polls++;
        }
        const timing = /T:(\d+):(\d+)/.exec(seen.text)!;
        rows.push({
          round,
          kind: each.kind,
          firstLookHadIt: first.text.includes(marker),
          pageReadMs: Number(timing[2]) - Number(timing[1]),
          pageDoneAfterUploadReturnedMs: Number(timing[2]) - returnedAt,
          firstLookAfterReturnMs: firstLookAt - returnedAt,
          polls,
        });
      }
    }
  } finally {
    await engine.close();
    site.close();
    rmSync(home, { recursive: true, force: true, maxRetries: 20 });
  }
  console.log("PROBE_UPLOAD " + JSON.stringify(rows));
}, 300_000);
