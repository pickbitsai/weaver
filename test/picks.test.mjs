// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Mark Pickering and PICKBITS LLC. Part of PickBits Weaver.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { approvalHistory } from "../engine/changes.mjs";
import { collectFindings } from "../engine/findings.mjs";
import { extractProse } from "../engine/manuscript.mjs";
import { importPicks, picksSummary } from "../engine/picks.mjs";
import { acceptProposal, proposalIsStale, proposalSummary, readProposal, repairInputs, repairParagraphs } from "../engine/repair.mjs";
import { readRulings, saveRuling } from "../engine/rulings.mjs";
import { startStudio } from "../engine/studio.mjs";
import { first, git, last, makeBook } from "./helpers/book.mjs";
import { authorEnv } from "./helpers/env.mjs";

function picksFile(context, picks, extra = {}) {
  return { schema: "weaver.picks/v1", project_id: context.project.project_id, made_at: "2026-01-02T03:04:05Z",
    made_by: "Synthetic review", picks, ...extra };
}

function findings(context) {
  return collectFindings(context.root, context.project, { all: true }).findings;
}

function fix(finding, before, after = before.replace("murky", "clear"), label = "Chosen option") {
  return { decision: "fix", scene_id: finding.scene_id, paragraph: finding.paragraph, before, after, finding_ids: [finding.id], label };
}

function firstChapterPicks(context) {
  const [a, b] = findings(context);
  return [fix(a, first), fix(b, last)];
}

function changeProse(context, index, prose) {
  const path = context.paths[index];
  const raw = readFileSync(path, "utf8");
  writeFileSync(path, raw.replace(extractProse(raw), () => prose));
  git(context.root, "add", "--", path);
  git(context.root, "commit", "-qm", "Synthetic fixture prose", "-m", "Approved-with: PickBits Weaver");
}

function twoChapters(t) {
  const context = makeBook(t);
  const before = "A murky hill rises through rain.";
  changeProse(context, 2, before);
  return { ...context, picks: [...firstChapterPicks(context), fix(findings(context).find((item) => item.scene_id === "2-1"), before)] };
}

function cli(root, args, env = authorEnv()) {
  return spawnSync(process.execPath, [resolve("scripts/weaver.mjs"), ...args, "--root", root], { encoding: "utf8", env });
}

test("a fix pick saves a ruling and a ready proposal, and author acceptance applies exactly the picked text", (t) => {
  const context = makeBook(t);
  const { root, project, paths, bytes } = context;
  const picks = firstChapterPicks(context);
  const result = importPicks(root, project, picksFile(context, picks), { note: "Use these options." });
  assert.deepEqual(result.rulings, { saved: { fix: 2, intended: 0, allow: 0 }, already_recorded: 0 });
  assert.equal(result.chapters[0].status, "ready");
  assert.deepEqual(result.chapters[0].still_blocking, []);
  assert.equal(readFileSync(paths[0], "utf8"), bytes[0]);
  const record = readProposal(root, 1);
  assert.equal(record.note, "Use these options.");
  assert.equal(record.source, "picks");
  assert.equal(record.packet_id, null);
  assert.equal(record.picks_sha256, result.picks_sha256);
  assert.equal(record.edits[0].label, picks[0].label);
  assert.match(proposalSummary(record), /Import the picks file again: weaver picks import <file>/u);
  const approval = acceptProposal(root, project, 1);
  assert.equal(approvalHistory(root).find((entry) => entry.type === "approval").id, approval.id);
  const paragraphs = repairParagraphs(extractProse(readFileSync(paths[0], "utf8")));
  for (const pick of picks) assert.equal(paragraphs[pick.paragraph - 1], pick.after);
});

test("a blocking finding in another scene of the chapter still refuses acceptance", (t) => {
  const context = makeBook(t);
  const { root, project, paths, bytes } = context;
  changeProse(context, 1, "The forbidden bridge creaks.");
  const result = importPicks(root, project, picksFile(context, firstChapterPicks(context)));
  assert.equal(result.chapters[0].ready, 2);
  assert.throws(() => acceptProposal(root, project, 1), /Blocking findings would remain:[\s\S]*forbidden, scene 1-2/u);
  assert.equal(readFileSync(paths[0], "utf8"), bytes[0]);
});

test("an intended pick clears a warn finding that would otherwise gate acceptance", (t) => {
  const context = makeBook(t, { severity: "warn" });
  const { root, project } = context;
  project.approve_refuses_on = ["warn"];
  const [edit, warning] = firstChapterPicks(context);
  importPicks(root, project, picksFile(context, [edit]));
  assert.throws(() => acceptProposal(root, project, 1), /Blocking findings would remain:[\s\S]*paragraph 3/u);
  const result = importPicks(root, project, picksFile(context, [edit, { decision: "intended", finding_ids: warning.finding_ids }]));
  assert.equal(result.rulings.saved.intended, 1);
  assert.deepEqual(result.chapters[0].still_blocking, []);
  assert.ok(acceptProposal(root, project, 1).id);
});

test("accepting chapter A leaves chapter B's picks proposal fresh and acceptable", (t) => {
  const context = twoChapters(t);
  const { root, project, picks } = context;
  importPicks(root, project, picksFile(context, picks));
  assert.ok(acceptProposal(root, project, 1).id);
  assert.equal(proposalIsStale(readProposal(root, 2), repairInputs(root, project, 2)), false);
  assert.ok(acceptProposal(root, project, 2).id);
});

test("picks progress reports rulings and every checked chapter without changing the result", (t) => {
  const context = twoChapters(t);
  const { root, project, picks } = context;
  const input = picksFile(context, picks);
  const progress = [];
  const result = importPicks(root, project, input, { dryRun: true, onProgress: (event) => progress.push(event) });
  assert.deepEqual(progress, [
    { stage: "rulings" },
    { chapter: 1, index: 1, total: 2 },
    { chapter: 2, index: 2, total: 2 }
  ]);
  assert.deepEqual(result, importPicks(root, project, input, { dryRun: true }));
});

test("saving a ruling on chapter A leaves chapter B's picks proposal fresh and acceptable", (t) => {
  const context = twoChapters(t);
  const { root, project, picks } = context;
  importPicks(root, project, picksFile(context, picks));
  saveRuling(root, project, findings(context)[0], "allow");
  assert.equal(proposalIsStale(readProposal(root, 1), repairInputs(root, project, 1)), true);
  assert.equal(proposalIsStale(readProposal(root, 2), repairInputs(root, project, 2)), false);
  assert.ok(acceptProposal(root, project, 2).id);
});

test("re-import makes no rulings commit or duplicate entries and reports picks already in the book", (t) => {
  const context = makeBook(t);
  const { root, project } = context;
  const picks = firstChapterPicks(context);
  const file = picksFile(context, picks);
  const firstImport = importPicks(root, project, file);
  const ledgerHead = git(root, "rev-parse", "HEAD");
  const reordered = { picks, made_by: file.made_by, made_at: file.made_at, project_id: file.project_id, schema: file.schema, unrelated: true };
  const preview = importPicks(root, project, reordered, { dryRun: true });
  const secondImport = importPicks(root, project, JSON.stringify(reordered, null, 2));
  assert.equal(secondImport.picks_sha256, firstImport.picks_sha256);
  assert.equal(secondImport.rulings.already_recorded, 2);
  assert.deepEqual(preview.rulings, secondImport.rulings);
  assert.equal(git(root, "rev-parse", "HEAD"), ledgerHead);
  acceptProposal(root, project, 1);
  const approvalHead = git(root, "rev-parse", "HEAD");
  const thirdImport = importPicks(root, project, file);
  assert.equal(git(root, "rev-parse", "HEAD"), approvalHead);
  assert.equal(readRulings(root).entries.length, 2);
  assert.deepEqual(thirdImport.already_in_book, picks.map(({ label, scene_id, paragraph }) => ({ label, scene_id, paragraph })));
  assert.deepEqual(thirdImport.chapters, []);
});

test("rate-limit edits are retried in passing order but shortening alone is dropped", (t) => {
  const context = makeBook(t);
  const { root, project } = context;
  const firstParagraph = "One — two — three — four — five leaves around the old gate.";
  const secondParagraph = "Six leaves — beside the stone wall where the light falls.";
  changeProse(context, 0, firstParagraph + "\n\n" + secondParagraph);
  writeFileSync(join(root, "quality", "rules.json"), JSON.stringify({ version: 1, rules: [
    { id: "dash-rate", type: "count-per-words", severity: "block", text: "—", max: 2, per_words: 30,
      unit: "scene", scope: "narration", message: "Use fewer dashes." }
  ] }));
  const finding = findings(context)[0];
  const shorter = { ...fix(finding, secondParagraph, "Six leaves — by the wall.", "Shorten"), paragraph: 2 };
  const fewer = fix(finding, firstParagraph, firstParagraph.replaceAll(" —", ","), "Remove dashes");
  const alone = importPicks(root, project, picksFile(context, [shorter]));
  assert.equal(alone.chapters[0].status, "no-usable-edits");
  assert.match(alone.chapters[0].dropped[0].why, /worsens a blocking rule/u);
  const together = importPicks(root, project, picksFile(context, [shorter, fewer]));
  assert.deepEqual(together.chapters[0].dropped, []);
  assert.deepEqual(readProposal(root, 1).edits.map((edit) => edit.label), ["Remove dashes", "Shorten"]);
  assert.ok(acceptProposal(root, project, 1).id);
});

test("changed passages and unknown finding IDs are explained, omissions echoed, and another project refused", (t) => {
  const context = makeBook(t);
  const { root, project } = context;
  const [firstPick, lastPick] = firstChapterPicks(context);
  firstPick.before += " This was changed in review.";
  lastPick.finding_ids.push("unknown");
  const not_imported = [{ label: "New ending", kind: "idea answer" }, { label: "Chapter title", kind: "typed change" }];
  const file = picksFile(context, [firstPick, lastPick, { decision: "allow", label: "Old finding", finding_ids: ["closed"] }], { not_imported });
  assert.throws(() => importPicks(root, project, { ...file, project_id: "other" }), /project_id does not match/u);
  const result = importPicks(root, project, file);
  assert.match(result.skipped[0].why, /passage has changed/u);
  assert.deepEqual(result.skipped[1].finding_ids, ["unknown"]);
  assert.deepEqual(result.skipped[2].finding_ids, ["closed"]);
  assert.deepEqual(readProposal(root, 1).edits[0].finding_ids, lastPick.finding_ids.slice(0, 1));
  assert.deepEqual(result.not_imported, not_imported);
  for (const item of not_imported) assert.ok(picksSummary(result).includes(item.label));
});

test("malformed picks fail with field-specific errors before any ruling is written", (t) => {
  const context = makeBook(t);
  const { root, project } = context;
  const [pick] = firstChapterPicks(context);
  const head = git(root, "rev-parse", "HEAD");
  assert.throws(() => importPicks(root, project, { schema: "old" }), /schema/u);
  for (const field of ["scene_id", "paragraph", "before", "after", "finding_ids"]) {
    assert.throws(() => importPicks(root, project, picksFile(context, [pick, { ...pick, [field]: undefined }])), new RegExp("Pick 2.*" + field, "u"));
  }
  for (const after of ["", "One.\n\nTwo.", "One.\n---\nTwo."]) {
    assert.throws(() => importPicks(root, project, picksFile(context, [{ ...pick, after }])), /after.*non-empty paragraph/u);
  }
  assert.equal(git(root, "rev-parse", "HEAD"), head);
});

test("all fix, intended and allow rulings enter one Git commit", (t) => {
  const context = twoChapters(t);
  const { root, project, picks } = context;
  const [edit, intended, allowed] = picks;
  const count = Number(git(root, "rev-list", "--count", "HEAD"));
  const result = importPicks(root, project, picksFile(context, [edit,
    { decision: "intended", finding_ids: intended.finding_ids, note: "Keep the voice." },
    { decision: "allow", finding_ids: allowed.finding_ids }
  ]));
  assert.deepEqual(result.rulings.saved, { fix: 1, intended: 1, allow: 1 });
  assert.equal(Number(git(root, "rev-list", "--count", "HEAD")), count + 1);
  assert.equal(git(root, "log", "-1", "--format=%s"), "Rulings from picks: 3 (fix 1, intended 1, allow 1)");
  assert.match(git(root, "log", "-1", "--format=%B"), /Approved-with: PickBits Weaver 0\.3\.10/u);
  assert.equal(git(root, "show", "--format=", "--name-only", "HEAD"), "continuity/rulings.json");
});

test("a failed ruling commit leaves picks available for a clean retry", (t) => {
  const context = makeBook(t);
  const { root, project } = context;
  const file = picksFile(context, firstChapterPicks(context));
  git(root, "config", "gpg.format", "openpgp");
  git(root, "config", "commit.gpgsign", "true");
  git(root, "config", "gpg.program", join(root, "missing-gpg"));
  assert.throws(() => importPicks(root, project, file), /could not save ruling commit/u);
  assert.deepEqual(readRulings(root).entries, []);
  assert.equal(git(root, "status", "--porcelain"), "");
  assert.equal(readProposal(root, 1), null);
  git(root, "config", "commit.gpgsign", "false");
  assert.equal(importPicks(root, project, file).rulings.saved.fix, 2);
});

test("still_blocking is exactly the list of findings that proposal acceptance refuses on", (t) => {
  const context = makeBook(t);
  const { root, project } = context;
  changeProse(context, 1, "The forbidden bridge creaks.");
  const result = importPicks(root, project, picksFile(context, firstChapterPicks(context).slice(0, 1)));
  const blockers = result.chapters[0].still_blocking;
  assert.equal(blockers.length, 2);
  assert.throws(() => acceptProposal(root, project, 1), (error) => {
    const lines = error.message.split("\n").filter((line) => line.startsWith("- "));
    assert.deepEqual(lines, blockers.map((item) =>
      "- " + item.finding_id + " " + item.rule_id + ", scene " + item.scene_id + " paragraph " + item.paragraph + ": " + item.message));
    return true;
  });
});

test("picks check previews the exact import without writing rulings, proposals, or Git history", (t) => {
  const context = makeBook(t, { severity: "warn" });
  const { root, project } = context;
  changeProse(context, 1, "A forbidden trail.\n\nA forbidden gate.\n\nA forbidden tower.");
  const [edit, unpicked, intended, allowed, remaining] = findings(context);
  saveRuling(root, project, unpicked, "fix");
  const input = picksFile(context, [
    fix(edit, first),
    fix(edit, first, first.replace("murky", "bright"), "Another fix"),
    { decision: "intended", finding_ids: [intended.id] },
    { decision: "allow", finding_ids: [allowed.id] }
  ]);
  const rulingPath = join(root, "continuity", "rulings.json");
  const proposalsPath = join(root, ".weaver", "proposals");
  const before = readFileSync(rulingPath);
  const head = git(root, "rev-parse", "HEAD");
  assert.equal(existsSync(proposalsPath), false);
  const preview = importPicks(root, project, input, { dryRun: true });
  assert.equal(preview.dry_run, true);
  assert.deepEqual(readFileSync(rulingPath), before);
  assert.equal(existsSync(proposalsPath), false);
  assert.equal(git(root, "rev-parse", "HEAD"), head);
  const imported = importPicks(root, project, input);
  assert.deepEqual(preview.chapters, imported.chapters);
  assert.deepEqual(preview.rulings, imported.rulings);
  assert.deepEqual(preview.rulings.saved, { fix: 1, intended: 1, allow: 1 });
  assert.equal(preview.chapters[0].ready, 1);
  assert.equal(preview.chapters[0].dropped.length, 1);
  assert.deepEqual(preview.chapters[0].still_blocking.map((item) => item.finding_id), [remaining.id]);
});

test("the CLI previews picks under an AI host and reserves import for the author", (t) => {
  const context = makeBook(t);
  const { root } = context;
  mkdirSync(join(root, ".weaver"), { recursive: true });
  const file = join(root, ".weaver", "picks.json");
  writeFileSync(file, JSON.stringify(picksFile(context, firstChapterPicks(context))));
  const aiEnv = { ...authorEnv(), CODEX_THREAD_ID: "synthetic" };
  const preview = cli(root, ["picks", "check", file, "--json"], aiEnv);
  assert.equal(preview.status, 0, preview.stderr || preview.stdout);
  assert.equal(JSON.parse(preview.stdout).dry_run, true);
  const plain = cli(root, ["picks", "check", file], aiEnv);
  assert.equal(plain.status, 0, plain.stderr || plain.stdout);
  assert.match(plain.stdout, /^Preview only: nothing was saved\.\nRulings an import would save:/u);
  assert.match(plain.stdout, /To import, the author runs weaver picks import <file> or uses Import picks on the studio page\.\n$/u);
  assert.equal(existsSync(join(root, ".weaver", "picks", "ready.json")), false);
  const args = ["picks", "import", file, "--json"];
  const refused = cli(root, args, aiEnv);
  assert.equal(refused.status, 1);
  assert.match(JSON.parse(refused.stdout).why, /only lets the author/u);
  assert.equal(readProposal(root, 1), null);
  const accepted = cli(root, args);
  assert.equal(accepted.status, 0, accepted.stderr || accepted.stdout);
  assert.equal(accepted.stderr, "Checking chapter 1 (1 of 1)…\n");
  assert.equal(JSON.parse(accepted.stdout).chapters[0].ready, 2);
});

test("picks check --ready saves the exact checked file and leaves the book and Git unchanged", (t) => {
  const context = makeBook(t);
  const { root, paths, bytes } = context;
  const [finding] = findings(context);
  const picks = picksFile(context, [
    { ...fix(finding, first), finding_ids: [finding.id, "closed"] },
    fix(finding, first, first.replace("murky", "bright"), "Another option"),
    fix(finding, "A passage from an earlier draft."),
    { decision: "allow", finding_ids: ["closed"] },
    fix(finding, first, first)
  ], { review_title: "Rill’s choices" });
  const file = join(root, "My choices.json");
  const source = Buffer.from(JSON.stringify(picks, null, 2).replaceAll("\n", "\r\n") + "\r\n");
  writeFileSync(file, source);
  const head = git(root, "rev-parse", "HEAD");
  const status = git(root, "status", "--porcelain", "--untracked-files=all");
  const args = ["picks", "check", file, "--ready"];
  const ai = { ...authorEnv(), CODEX_THREAD_ID: "synthetic" };
  const plain = cli(root, args, ai);
  assert.equal(plain.status, 0, plain.stderr || plain.stdout);
  assert.ok(plain.stdout.endsWith("Ready to import: on the author page, open Import picks and click Import these picks.\n"));
  const checked = cli(root, [...args, "--json"], ai);
  assert.equal(checked.status, 0, checked.stderr || checked.stdout);
  const { ready, dry_run } = JSON.parse(checked.stdout);
  assert.equal(dry_run, true);
  const record = JSON.parse(readFileSync(join(root, ".weaver", "picks", "ready.json"), "utf8"));
  assert.equal(record.schema, "https://pickbits.ai/schemas/weaver/picks-ready-1.json");
  assert.equal(record.generator, "PickBits Weaver 0.3.10");
  assert.equal(record.checked_at, new Date(record.checked_at).toISOString());
  assert.equal(record.file_name, "My choices.json");
  assert.equal(record.sha256, createHash("sha256").update(source).digest("hex"));
  assert.deepEqual(ready, { file_name: record.file_name, sha256: record.sha256, checked_at: record.checked_at });
  assert.deepEqual(record.picks, picks);
  assert.deepEqual(record.summary, { chapters_checked: 1, picks_ready: 1, picks_refused: 3, chapters_still_blocking: 1 });
  assert.deepEqual(paths.map((path) => readFileSync(path, "utf8")), bytes);
  assert.equal(readProposal(root, 1), null);
  assert.equal(git(root, "rev-parse", "HEAD"), head);
  assert.equal(git(root, "status", "--porcelain", "--untracked-files=all"), status);
});

test("invalid picks never create or replace a ready file", (t) => {
  const { root } = makeBook(t);
  const file = join(root, "choices.json");
  const dir = join(root, ".weaver", "picks");
  writeFileSync(file, "{");
  const args = ["picks", "check", file, "--ready"];
  assert.notEqual(cli(root, args).status, 0);
  assert.equal(existsSync(dir), false);
  mkdirSync(dir, { recursive: true });
  const record = join(dir, "ready.json");
  const before = Buffer.from('{"previous":"keep these bytes"}\r\n');
  writeFileSync(record, before);
  for (const invalid of ["{", JSON.stringify({ picks: [] })]) {
    writeFileSync(file, invalid);
    assert.notEqual(cli(root, args).status, 0);
    assert.deepEqual(readFileSync(record), before);
  }
});

test("CLI picks check writes chapter progress to stderr and preserves JSON stdout", (t) => {
  const context = twoChapters(t);
  const { root, project, picks } = context;
  const input = picksFile(context, picks);
  const file = join(root, "picks.json");
  writeFileSync(file, JSON.stringify(input));
  const expected = importPicks(root, project, input, { dryRun: true });
  const preview = cli(root, ["picks", "check", file, "--json"]);
  assert.equal(preview.status, 0, preview.stderr || preview.stdout);
  assert.equal(preview.stderr, "Checking chapter 1 (1 of 2)…\nChecking chapter 2 (2 of 2)…\n");
  assert.equal(preview.stdout, JSON.stringify(expected, null, 2) + "\n");
});

test("doctor catches pre-0.3.7 guard files and hooks install restores the new rules", (t) => {
  const { root } = makeBook(t);
  const settingsPath = join(root, ".claude", "settings.json");
  const rulesPath = join(root, ".codex", "rules", "weaver.rules");
  const settings = JSON.parse(readFileSync(settingsPath, "utf8"));
  settings.permissions.deny = settings.permissions.deny.filter((rule) => !rule.includes(" picks"));
  writeFileSync(settingsPath, JSON.stringify(settings));
  writeFileSync(rulesPath, readFileSync(rulesPath, "utf8").split(/\r?\n/u).filter((rule) => !rule.includes('"picks"')).join("\n"));
  const old = cli(root, ["doctor", "--json"]);
  assert.equal(old.status, 1, old.stderr || old.stdout);
  const guard = JSON.parse(old.stdout).blocking.find((entry) => entry.id === "guardrails-installed");
  assert.match(guard.problem, /an author permission rule is missing/u);
  assert.match(guard.fix, /weaver hooks install/u);
  const installed = cli(root, ["hooks", "install"]);
  assert.equal(installed.status, 0, installed.stderr || installed.stdout);
  const checked = cli(root, ["doctor", "--json"]);
  assert.equal(checked.status, 0, checked.stderr || checked.stdout);
  assert.match(readFileSync(rulesPath, "utf8"), /"picks","import"\], decision="forbidden"/u);
});

test("Studio accepts a picks body over 1 MiB only on its picks route and shows import again", async (t) => {
  const context = makeBook(t);
  const { root } = context;
  const server = await startStudio({ root, port: 0 });
  t.after(() => new Promise((done) => {
    server.close(done);
    server.closeAllConnections();
  }));
  const base = "http://127.0.0.1:" + server.address().port;
  const picks = picksFile(context, firstChapterPicks(context), { other_page_data: "x".repeat(1024 * 1024) });
  const body = JSON.stringify({ picks, note: "Imported from the studio." });
  const post = (path, origin = base) => fetch(base + path, { method: "POST",
    headers: { "Content-Type": "application/json", "X-Weaver-Studio": "1", Origin: origin }, body });
  const form = await (await fetch(base + "/picks")).text();
  assert.match(form, /type="file"[^>]*required/u);
  assert.match(form, /type="submit">Import picks/u);
  assert.match(form, /href="\/proposals"/u);
  assert.match(await (await fetch(base)).text(), /href="\/picks"/u);
  const foreign = await post("/api/picks", "http://other.invalid");
  assert.equal(foreign.status, 403);
  assert.match((await foreign.json()).error, /only available from the local studio page/u);
  const imported = await post("/api/picks");
  assert.equal(imported.status, 202);
  assert.deepEqual(await imported.json(), { message: "Import started." });
  const deadline = Date.now() + 30_000;
  let report;
  do {
    report = await (await fetch(base + "/api/picks/current")).json();
    if (report.state !== "running") break;
    await delay(50);
  } while (Date.now() < deadline);
  assert.equal(report.state, "done", JSON.stringify(report));
  assert.match(report.message, /Chapter 1: 2 edits ready/u);
  assert.equal(readProposal(root, 1).note, "Imported from the studio.");
  const oversized = await post("/api/rulings");
  assert.equal(oversized.status, 400);
  assert.match((await oversized.json()).error, /Request is too large/u);
  const proposals = await (await fetch(base + "/proposals")).text();
  assert.match(proposals, /href="\/picks">Import picks again/u);
  assert.match(proposals, /Chosen option/u);
  assert.doesNotMatch(proposals, /Ask again/u);
});
