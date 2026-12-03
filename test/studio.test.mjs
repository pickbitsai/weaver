// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Mark Pickering and PICKBITS LLC. Part of PickBits Weaver.
import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Worker } from "node:worker_threads";
import { initializeProject } from "../engine/init.mjs";
import { importBook } from "../engine/import.mjs";
import { recordImportBaseline } from "../engine/changes.mjs";
import { collectFindings } from "../engine/findings.mjs";
import { extractProse } from "../engine/manuscript.mjs";
import { importPicks, picksSummary } from "../engine/picks.mjs";
import { readProject } from "../engine/project.mjs";
import { readProposal, repairParagraphs } from "../engine/repair.mjs";
import { seedCharacters } from "../engine/characters.mjs";
import { startStudio } from "../engine/studio.mjs";
import { first, git as fixtureGit, makeBook } from "./helpers/book.mjs";

const ROOT = resolve(".");
const HOST = join(ROOT, "test", "fixtures", "fake-host.mjs");
const git = (root, ...args) => spawnSync("git", ["-C", root, ...args], { encoding: "utf8" });
const scenePath = (root) => join(root, "manuscript", "chapter-01", "scene-01", "scene.md");

function book(mode = "review-triage") {
  const root = mkdtempSync(join(tmpdir(), "weaver-studio-"));
  initializeProject(root, { projectId: "studio-book", title: "Studio Book", empty: true });
  const source = join(root, "original.md");
  writeFileSync(source, "# Chapter 1\n\nBrask and the sergeant wait at the eastern gate before dawn arrives.\n\n* * *\n\nBrask said, \"Wren carries the lantern toward the courtyard.\"\n");
  const imported = importBook(root, readProject(root), source);
  recordImportBaseline(root, imported.project, imported.record, imported.importPath);
  seedCharacters(root, ["Brask", "Wren"]);
  const registryPath = join(root, "world-bible", "characters.json");
  const registry = JSON.parse(readFileSync(registryPath, "utf8"));
  registry.characters.find((item) => item.id === "brask").aliases = ["the sergeant"];
  writeFileSync(registryPath, `${JSON.stringify(registry, null, 2)}\n`);
  const project = readProject(root);
  project.host = { command: process.execPath, args: [HOST, mode], concurrency: 3, timeout_seconds: 10 };
  writeFileSync(join(root, "project.json"), `${JSON.stringify(project, null, 2)}\n`);
  const rules = { version: 1, rules: [{ id: "gate-phrase", type: "phrase-list", severity: "warn", message: "Check gate phrasing.", phrases: ["eastern gate"] }] };
  writeFileSync(join(root, "quality", "rules.json"), `${JSON.stringify(rules, null, 2)}\n`);
  assert.equal(git(root, "add", "-A").status, 0);
  assert.equal(git(root, "commit", "-qm", "Set up studio fixture").status, 0);
  return root;
}

async function studio(root, options) {
  const server = await startStudio({ root, port: 0, ...options });
  assert.equal(server.address().address, "127.0.0.1");
  const base = `http://127.0.0.1:${server.address().port}`;
  const get = (path) => fetch(`${base}${path}`);
  const post = (path, data, headers = {}) => fetch(`${base}${path}`, { method: "POST", headers: { "Content-Type": "application/json", "X-Weaver-Studio": "1", Origin: base, ...headers }, body: JSON.stringify(data) });
  return { server, base, get, post };
}

async function close(server) {
  await new Promise((ready) => server.close(ready));
  assert.equal(server.listening, false);
}

function picksInput(project, picks = []) {
  return { schema: "weaver.picks/v1", project_id: project.project_id, made_at: "2026-01-02T03:04:05Z", made_by: "Synthetic review", picks };
}

function preparePicks(root, picks, filename = "My picks.json") {
  const file = join(root, filename);
  writeFileSync(file, JSON.stringify(picks));
  const result = spawnSync(process.execPath, [resolve("scripts/weaver.mjs"), "picks", "check", file, "--ready", "--json", "--root", root], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return JSON.parse(result.stdout).ready;
}

function workerScript(source) {
  return new URL("data:text/javascript," + encodeURIComponent(source));
}

async function waitForPicks(app, ready) {
  const deadline = Date.now() + 30_000;
  let status;
  do {
    const response = await app.get("/api/picks/current");
    assert.equal(response.status, 200);
    status = await response.json();
    if (ready(status)) return status;
    await delay(50);
  } while (Date.now() < deadline);
  assert.fail("Timed out waiting for picks status: " + JSON.stringify(status));
}

test("Studio reports progress, keeps newer ready picks during import, and restores the result after restart", async (t) => {
  const { root, project, paths, bytes } = makeBook(t);
  writeFileSync(paths[2], bytes[2].replace("quiet", "murky"));
  fixtureGit(root, "add", "--", paths[2]);
  fixtureGit(root, "commit", "-qm", "Add a finding in chapter two", "-m", "Approved-with: PickBits Weaver");
  const picks = picksInput(project, collectFindings(root, project, { all: true }).findings.map((finding) => {
    const { chapter, paragraph, scene_id, id } = finding;
    const prose = extractProse(readFileSync(chapter === 1 ? paths[0] : paths[2], "utf8"));
    const before = repairParagraphs(prose)[paragraph - 1];
    return { decision: "fix", scene_id, paragraph, before, after: before.replace("murky", "clear"), finding_ids: [id] };
  }));
  const { dry_run, ...expected } = importPicks(root, project, picks, { dryRun: true });
  assert.equal(expected.chapters.length, 2);
  const gate = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
  const release = () => { Atomics.store(gate, 0, 1); Atomics.notify(gate, 0); };
  const recordPath = join(root, ".weaver", "picks", "last-import.json");
  let workerExited;
  const app = await studio(root, {
    createPicksWorker(url, { workerData }) {
      const source = `
        import { parentPort, workerData } from "node:worker_threads";
        const send = parentPort.postMessage.bind(parentPort);
        parentPort.postMessage = (event) => {
          send(event);
          if (event.progress?.index === 1) Atomics.wait(workerData.gate, 0, 0);
        };
        await import(${JSON.stringify(url.href)});
      `;
      const worker = new Worker(workerScript(source), { workerData: { ...workerData, gate } });
      workerExited = new Promise((ready) => worker.once("exit", ready));
      return worker;
    }
  });
  let finished;
  try {
    const ready = preparePicks(root, picks);
    const started = await app.post("/api/picks", { ready: true, sha256: ready.sha256 });
    assert.equal(started.status, 202, await started.clone().text());
    assert.deepEqual(await started.json(), { message: "Import started." });
    const running = await waitForPicks(app, (status) => status.progress || status.state !== "running");
    assert.equal(running.state, "running", JSON.stringify(running));
    assert.deepEqual(running.progress, { chapter: 1, index: 1, total: 2 });
    assert.ok(running.started_at);
    for (const route of ["/api/picks", "/api/approve", "/api/rulings", "/api/reject", "/api/undo",
      "/api/jobs", "/api/state/accept", "/api/proposals/accept", "/api/proposals/reject"]) {
      const response = await app.post(route, route === "/api/picks" ? { picks } : { chapter: 1 });
      assert.equal(response.status, 409, route);
      assert.deepEqual(await response.json(), { error: "A picks import is running. Wait for it to finish." });
    }
    const next = preparePicks(root, picksInput(project), "Next choices.json");
    release();
    finished = await waitForPicks(app, (status) => status.state !== "running");
    assert.equal(finished.state, "done", JSON.stringify(finished));
    assert.equal(finished.started_at, running.started_at);
    assert.deepEqual(finished.progress, { chapter: 2, index: 2, total: 2 });
    assert.equal(finished.message, picksSummary(expected));
    const record = JSON.parse(readFileSync(recordPath, "utf8"));
    assert.equal(record.state, "done");
    assert.equal(record.message, finished.message);
    assert.ok(Number.isFinite(Date.parse(record.finished_at)));
    assert.deepEqual(record.result, expected);
    const picksDir = join(root, ".weaver", "picks");
    assert.equal(JSON.parse(readFileSync(join(picksDir, "ready.json"), "utf8")).sha256, next.sha256);
    assert.equal(JSON.parse(readFileSync(join(picksDir, "ready-imported.json"), "utf8")).sha256, ready.sha256);
    assert.equal((await app.post("/api/picks", { picks: {} })).status, 400);
  } finally {
    release();
    await close(app.server);
    await workerExited;
  }
  const restarted = await studio(root);
  try {
    const restored = await (await restarted.get("/api/picks/current")).json();
    assert.deepEqual(restored, finished);
  } finally { await close(restarted.server); }
});

test("Studio offers the checked file, imports the same proposal, and archives it only after the author uses it", async (t) => {
  const { root, project } = makeBook(t);
  const [finding] = collectFindings(root, project, { all: true }).findings;
  const picks = picksInput(project, [{ decision: "fix", scene_id: finding.scene_id, paragraph: finding.paragraph,
    before: first, after: first.replace("murky", "clear"), finding_ids: [finding.id] }]);
  const dir = join(root, ".weaver", "picks");
  const file = join(dir, "ready.json"), archive = join(dir, "ready-imported.json");
  const app = await studio(root);
  try {
    const original = await (await app.get("/picks")).text();
    assert.doesNotMatch(original, /Ready to import|picks-ready-import|Or choose a different file/u);
    mkdirSync(dir, { recursive: true });
    for (const invalid of ["{", '{"summary":{}}']) {
      writeFileSync(file, invalid);
      const page = await (await app.get("/picks")).text();
      assert.doesNotMatch(page, /Ready to import|picks-ready-import|Or choose a different file/u);
      assert.match(page, /Picks file<\/label>/u);
    }
    const ready = preparePicks(root, picks, "Rill & Wren.json");
    const before = readFileSync(file);
    const originalFileId = statSync(file, { bigint: true }).ino;
    writeFileSync(archive, "Previous import");
    const page = await (await app.get("/picks")).text();
    assert.match(page, /<h2>Ready to import<\/h2>/u);
    assert.match(page, /Rill &amp; Wren\.json, checked <time datetime="\d{4}-\d{2}-\d{2}T[^"]+">\d{4}-\d{2}-\d{2} \d{2}:\d{2}<\/time>: 1 chapter, 1 pick ready\./u);
    assert.ok(page.includes('id="picks-ready-import"'));
    assert.ok(page.indexOf('id="picks-ready-import"') < page.indexOf('<form id="picks-import"'));
    assert.ok(page.includes('data-sha256="' + ready.sha256 + '"'));
    assert.match(page, />Import these picks<\/button>/u);
    assert.match(page, /Or choose a different file/u);
    assert.equal(page.match(/id="picks-note"/gu)?.length, 1);

    const note = "Keep my wording.";
    const direct = await app.post("/api/picks", { picks, note });
    assert.equal(direct.status, 202, await direct.text());
    const directStatus = await waitForPicks(app, (status) => status.state !== "running");
    assert.equal(directStatus.state, "done", directStatus.error);
    const expected = readProposal(root, 1);
    assert.equal(expected.edits.length, 1);
    assert.deepEqual(readFileSync(file), before);
    assert.equal(readFileSync(archive, "utf8"), "Previous import");
    writeFileSync(join(root, ready.file_name), "{}");
    const imported = await app.post("/api/picks", { ready: true, sha256: ready.sha256, note });
    assert.equal(imported.status, 202, await imported.text());
    const finished = await waitForPicks(app, (status) => status.state !== "running");
    assert.equal(finished.state, "done", finished.error);
    const proposal = readProposal(root, 1);
    assert.deepEqual(proposal, { ...expected, created_at: proposal.created_at });
    assert.equal(proposal.note, note);
    assert.equal(existsSync(file), false);
    assert.deepEqual(readFileSync(archive), before);
    assert.equal(statSync(archive, { bigint: true }).ino, originalFileId);
    assert.doesNotMatch(await (await app.get("/picks")).text(), /id="picks-ready-import"/u);
  } finally { await close(app.server); }
});

test("Studio refuses missing or changed ready files before starting an import", async (t) => {
  const { root, project, paths, bytes } = makeBook(t);
  const app = await studio(root, { createPicksWorker: () => assert.fail("Refused picks started a worker") });
  const request = { ready: true, sha256: "0".repeat(64) };
  const head = fixtureGit(root, "rev-parse", "HEAD");
  try {
    const missing = await app.post("/api/picks", request);
    assert.equal(missing.status, 404);
    assert.deepEqual(await missing.json(), { error: "There are no picks ready to import. Ask your AI to get them ready again." });
    preparePicks(root, picksInput(project));
    const file = join(root, ".weaver", "picks", "ready.json");
    const before = readFileSync(file);
    const status = fixtureGit(root, "status", "--porcelain", "--untracked-files=all");
    const changed = await app.post("/api/picks", request);
    assert.equal(changed.status, 409);
    assert.deepEqual(await changed.json(), { error: "The picks ready to import changed since this page loaded. Reload the page." });
    assert.deepEqual(readFileSync(file), before);
    assert.equal((await (await app.get("/api/picks/current")).json()).state, "idle");
    assert.deepEqual(paths.map((path) => readFileSync(path, "utf8")), bytes);
    assert.equal(fixtureGit(root, "rev-parse", "HEAD"), head);
    assert.equal(fixtureGit(root, "status", "--porcelain", "--untracked-files=all"), status);
  } finally { await close(app.server); }
});

test("Studio rejects malformed picks immediately without starting a worker", async (t) => {
  const { root, project } = makeBook(t);
  const app = await studio(root, { createPicksWorker: () => assert.fail("Invalid picks started a worker") });
  try {
    const invalid = await app.post("/api/picks", { picks: picksInput(project, [{ decision: "fix" }]) });
    assert.equal(invalid.status, 400);
    assert.deepEqual(await invalid.json(), { error: "Pick 1 needs one or more finding_ids." });
    assert.deepEqual(await (await app.get("/api/picks/current")).json(),
      { state: "idle", started_at: null, progress: null, message: null, error: null });
    assert.equal(existsSync(join(root, ".weaver", "picks", "last-import.json")), false);
  } finally { await close(app.server); }
});

test("Studio releases the picks write lock when a worker throws or exits without a result", async (t) => {
  const { root, project } = makeBook(t);
  const failures = [
    ['throw new Error("Synthetic worker failure.");', "Synthetic worker failure."],
    ["process.exit(0);", "Picks import worker exited before reporting a result (code 0)."]
  ];
  const app = await studio(root, { createPicksWorker: () => new Worker(workerScript(failures[0][0])) });
  const ready = preparePicks(root, picksInput(project));
  const record = join(root, ".weaver", "picks", "ready.json");
  const before = readFileSync(record);
  try {
    while (failures.length) {
      const started = await app.post("/api/picks", { ready: true, sha256: ready.sha256 });
      assert.equal(started.status, 202);
      await started.json();
      const status = await waitForPicks(app, (current) => current.state !== "running");
      const [, error] = failures.shift();
      assert.equal(status.state, "failed");
      assert.equal(status.error, error);
      assert.deepEqual(readFileSync(record), before);
      assert.equal(existsSync(join(root, ".weaver", "picks", "ready-imported.json")), false);
      assert.equal((await app.post("/api/picks", { picks: {} })).status, 400);
    }
  } finally { await close(app.server); }
});

test("Jobs host selector defaults to the project and passes Codex to the job", async () => {
  const root = book();
  const project = readProject(root);
  project.host = { kind: "codex", args: ["--fixture", "basic", "--fake-mode", "review-triage"], timeout_seconds: 10 };
  writeFileSync(join(root, "project.json"), JSON.stringify(project));
  const app = await studio(root);
  try {
    const html = await (await app.get("/jobs")).text();
    assert.match(html, /id="job-host"/u);
    assert.match(html, /value="codex" selected/u);
    assert.equal((await app.post("/api/jobs", { kind: "review", chapter: 1, host: "invalid" })).status, 400);
    assert.equal((await app.post("/api/jobs", { kind: "review", chapter: 1, host: "codex" })).status, 202);
    let job;
    for (let attempt = 0; attempt < 100; attempt++) {
      job = await (await app.get("/api/jobs/current")).json();
      if (job.state !== "running") break;
      await new Promise((ready) => setTimeout(ready, 100));
    }
    assert.equal(job.host, "codex");
    assert.equal(job.state, "done", JSON.stringify(job));
    assert.ok(existsSync(join(root, ".weaver/codex-call.json")));
  } finally { await close(app.server); rmSync(root, { recursive: true, force: true }); }
});

test("health, local binding, page routes, traversal, and POST protection", async () => {
  const root = book();
  const app = await studio(root);
  try {
    const health = await app.get("/api/health");
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), { service: "pickbits-weaver-studio", generator: "PickBits Weaver 0.3.10", book: "studio-book" });
    for (const route of ["/", "/book", "/book/chapter-01", "/book/chapter-01/scene-01", "/characters", "/characters/brask", "/places", "/threads", "/findings", "/changes", "/history", "/jobs"]) {
      const response = await app.get(route);
      assert.equal(response.status, 200, route);
      const html = await response.text();
      assert.match(html, /Supported setup: yes/u);
      assert.match(html, /Guardrails: on/u);
      assert.match(html, /Claude Code guardrails: on/u);
      assert.match(html, /Codex guardrails: on/u);
      assert.match(html, /Settings not sealed yet/u);
      assert.match(html, /Weaver install unchanged: yes/u);
      assert.doesNotMatch(html, new RegExp(root.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")));
    }
    const scene = await (await app.get("/book/chapter-01/scene-01")).text();
    assert.match(scene, /href="\/characters\/brask">Brask<\/a>/u);
    assert.match(scene, /href="\/characters\/brask">the sergeant<\/a>/u);
    assert.equal((await app.get("/missing")).status, 404);
    assert.equal((await app.get("/%2e%2e/project.json")).status, 404);
    const noHeader = await fetch(`${app.base}/api/approve`, { method: "POST", headers: { Origin: app.base }, body: "{}" });
    assert.equal(noHeader.status, 403);
    assert.equal((await app.post("/api/approve", {}, { Origin: "http://foreign.example" })).status, 403);
    const settingsPath = join(root, ".claude", "settings.json");
    const original = readFileSync(settingsPath, "utf8");
    const settings = JSON.parse(original);
    settings.hooks.PreToolUse = settings.hooks.PreToolUse.filter((entry) => entry.matcher !== "Bash|PowerShell");
    writeFileSync(settingsPath, JSON.stringify(settings));
    const broken = await (await app.get("/")).text();
    assert.match(broken, /Guardrails: off/u);
    assert.match(broken, /a required edit or shell hook is missing/u);
    assert.equal((await app.post("/api/approve", { chapter: 1 })).status, 409);
    writeFileSync(settingsPath, original);
    assert.match(await (await app.get("/")).text(), /Guardrails: on/u);
  } finally { await close(app.server); rmSync(root, { recursive: true, force: true }); }
});

test("approve, reject, undo, progress, and ruling lapse use engine decisions", async (t) => {
  const originalHost = process.env.CLAUDECODE;
  process.env.CLAUDECODE = "1";
  t.after(() => { if (originalHost === undefined) delete process.env.CLAUDECODE; else process.env.CLAUDECODE = originalHost; });
  const root = book();
  const app = await studio(root);
  try {
    const initial = await (await app.get("/findings")).text();
    const finding = initial.match(/id="finding-([a-f0-9]{10})"/u)?.[1];
    assert.ok(finding);
    assert.equal((await app.post("/api/rulings", { id: finding, decision: "allow" })).status, 200);
    assert.doesNotMatch(await (await app.get("/findings")).text(), new RegExp(`id="finding-${finding}"`, "u"));
    const path = scenePath(root);
    const baseline = readFileSync(path, "utf8");
    writeFileSync(path, baseline.replace("the eastern gate", "the quiet eastern gate"));
    assert.match(await (await app.get("/findings")).text(), /an earlier ruling no longer applies because the passage changed/u);
    const before = git(root, "rev-list", "--count", "HEAD").stdout.trim();
    assert.equal((await app.post("/api/approve", { chapter: 1, note: "Reviewed" })).status, 200);
    assert.equal(Number(git(root, "rev-list", "--count", "HEAD").stdout.trim()), Number(before) + 1);
    assert.deepEqual(git(root, "show", "--format=", "--name-only", "HEAD").stdout.trim().split(/\r?\n/u), ["manuscript/chapter-01/scene-01/scene.md"]);
    assert.match(await (await app.get("/")).text(), /1 of 1 chapters approved since import/u);
    assert.equal((await app.post("/api/undo", {})).status, 200);
    assert.match(git(root, "log", "-1", "--format=%s").stdout, /Revert "Approve chapter 1/u);
    writeFileSync(path, readFileSync(path, "utf8").replace("before dawn", "after dusk"));
    assert.equal((await app.post("/api/reject", { chapter: 1 })).status, 200);
    assert.equal(readFileSync(path, "utf8").replace(/\r\n/gu, "\n"), baseline.replace(/\r\n/gu, "\n"));
    assert.equal(existsSync(join(root, ".weaver", "rejected")), true);
  } finally { await close(app.server); rmSync(root, { recursive: true, force: true }); }
});

test("bootstrap facts and threads appear, and review job refuses overlap", async () => {
  const root = book("studio");
  const app = await studio(root);
  try {
    const started = await app.post("/api/jobs", { kind: "review", chapter: 1 });
    assert.equal(started.status, 202);
    assert.equal((await app.post("/api/jobs", { kind: "review", chapter: 1 })).status, 409);
    let job;
    for (let attempt = 0; attempt < 80; attempt++) {
      job = await (await app.get("/api/jobs/current")).json();
      if (job.state !== "running") break;
      await new Promise((ready) => setTimeout(ready, 100));
    }
    assert.equal(job.state, "done", JSON.stringify(job));
    assert.equal(existsSync(join(root, "review", "chapter-01-continuity.json")), true);
    assert.equal((await app.post("/api/jobs", { kind: "bootstrap" })).status, 202);
    for (let attempt = 0; attempt < 80; attempt++) {
      job = await (await app.get("/api/jobs/current")).json();
      if (job.state !== "running") break;
      await new Promise((ready) => setTimeout(ready, 100));
    }
    assert.equal(job.state, "done", JSON.stringify(job));
    const factsPath = join(root, "continuity", "facts.json");
    assert.equal(existsSync(factsPath), true);
    const facts = JSON.parse(readFileSync(factsPath, "utf8"));
    assert.equal(facts.subjects.brask[0].kind, "location");
    assert.match(await (await app.get("/places/eastern-gate")).text(), /Brask/u);
    assert.match(await (await app.get("/threads")).text(), /The lantern journey/u);
    assert.match(await (await app.get("/jobs")).text(), /Accept story state/u);
    assert.equal((await app.post("/api/state/accept", {})).status, 200);
    assert.match(await (await app.get("/jobs")).text(), /2 current, 0 waiting/u);
    const path = scenePath(root);
    writeFileSync(path, readFileSync(path, "utf8").replace("before dawn", "after dusk"));
    for (const route of ["/", "/book", "/book/chapter-01", "/book/chapter-01/scene-01", "/characters/brask", "/places", "/places/eastern-gate", "/threads", "/findings", "/changes", "/history", "/jobs"]) assert.equal((await app.get(route)).status, 200, route);
  } finally { await close(app.server); rmSync(root, { recursive: true, force: true }); }
});

test("studio runs book reviewers, labels their findings by title, and lists all rule scopes", async () => {
  const root = book("studio");
  mkdirSync(join(root, "quality", "reviewers"), { recursive: true });
  writeFileSync(join(root, "quality", "reviewers", "character-audit.md"), "---\nid: character-audit\ntitle: Speaking character audit\nverdicts: [CLEAR, FLAGS]\ncontext: []\nqueue: definite\n---\nAudit every speaker.");
  writeFileSync(join(root, "quality", "reviewers", "broken.md"), "Broken front matter.");
  writeFileSync(join(root, "quality", "rules.json"), JSON.stringify({ version: 1, rules: [{
    id: "house-style", type: "phrase-list", severity: "warn", message: "Check this wording.", phrases: ["lantern"],
    speakers: ["brask"], except_speakers: ["wren"], pov: ["brask"], except_pov: ["wren"]
  }] }));
  const app = await studio(root);
  try {
    assert.equal((await app.post("/api/jobs", { kind: "review", chapter: 1 })).status, 202);
    let job;
    for (let attempt = 0; attempt < 100; attempt++) {
      job = await (await app.get("/api/jobs/current")).json();
      if (job.state !== "running") break;
      await new Promise((ready) => setTimeout(ready, 100));
    }
    assert.equal(job.state, "done", JSON.stringify(job));
    assert.ok(existsSync(join(root, "review", "chapter-01-character-audit.json")));
    const page = await app.get("/findings");
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.match(html, /class="chip">Speaking character audit<\/span>/u);
    assert.match(html, /A definite issue appears in this passage/u);
    const response = await app.get("/rules");
    assert.equal(response.status, 200);
    const rules = await response.text();
    assert.match(rules, /Applies to dialogue by Brask/u);
    assert.match(rules, /Skips dialogue attributed to Wren/u);
    assert.match(rules, /Applies in Brask&#39;s POV chapters/u);
    assert.match(rules, /Skips Wren&#39;s POV chapters/u);
    assert.match(rules, /unattributed dialogue is included/u);
  } finally { await close(app.server); rmSync(root, { recursive: true, force: true }); }
});
