// Temporary, fork only: one line per job saying how the two tests did in each run of the suite, and what else failed.
import { existsSync, readdirSync, readFileSync } from "node:fs";

const dir = process.argv[2];
const targets = { upload: "browser file chooser captures", record: "preview bridge reports record-failed" };
const runs = [];
for (const name of readdirSync(dir).filter((file) => file.endsWith(".log")).sort()) {
  const json = `${dir}/${name.replace(/\.log$/, ".json")}`;
  if (!existsSync(json)) {
    runs.push({ run: name, upload: "no-report", record: "no-report", failed: [] });
    continue;
  }
  const report = JSON.parse(readFileSync(json, "utf8"));
  const tests = report.testResults.flatMap((file) => file.assertionResults.map((each) => ({ file: file.name.split("/test/").pop(), ...each })));
  const find = (title) => tests.find((each) => each.title.includes(title));
  runs.push({
    run: name,
    upload: find(targets.upload)?.status ?? "missing",
    uploadMs: Math.round(find(targets.upload)?.duration ?? 0),
    record: find(targets.record)?.status ?? "missing",
    recordMs: Math.round(find(targets.record)?.duration ?? 0),
    failed: tests
      .filter((each) => each.status === "failed")
      .map((each) => {
        const message = each.failureMessages?.[0] ?? "";
        return `${each.file} | ${each.title.slice(0, 70)} | ${message.split("\n")[0].slice(0, 140)} | ${/test\/[\w.-]+\.test\.ts:\d+/.exec(message)?.[0] ?? ""}`;
      }),
  });
}
console.log("TALLY " + JSON.stringify({ variant: process.env.VARIANT, shard: process.env.SHARD, runs }));
