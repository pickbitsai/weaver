// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Mark Pickering and PICKBITS LLC. Part of PickBits Weaver.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";
import { extractProse } from "../engine/manuscript.mjs";
import { first, git, last, makeBook } from "./helpers/book.mjs";
import { authorEnv } from "./helpers/env.mjs";

const CLI = resolve("scripts/weaver.mjs");
const SCENE = "manuscript/chapter-01/scene-01/scene.md";
const RULINGS = "continuity/rulings.json";

function cli(root, ...args) {
  return spawnSync(process.execPath, [CLI, ...args, "--root", root], { encoding: "utf8", env: authorEnv() });
}

function run(root, ...args) {
  const result = cli(root, ...args);
  assert.equal(result.status, 0, [args.join(" "), result.error, result.stderr, result.stdout].filter(Boolean).join("\n"));
  return result.stdout;
}

const commitPaths = (repo) => git(repo, "diff-tree", "--no-commit-id", "--name-only", "-r", "HEAD").split("\n");
const read = (path) => readFileSync(path, "utf8");

test("book CLI commands work from a subfolder of an existing Git work tree", (t) => {
  const { root, repo, project } = makeBook(t, { subfolder: "book-1", severity: "warn" });
  assert.equal(existsSync(join(root, ".git")), false);
  assert.equal(git(root, "rev-parse", "--show-prefix"), "book-1/");
  assert.deepEqual(git(repo, "log", "--format=%s", "--reverse").split("\n"), ["Save outer project", "Import original manuscript: synthetic"]);
  writeFileSync(join(root, "project.json"), JSON.stringify({ ...project, require_current_state_for_release: false }));
  const report = join(repo, "report.html");
  for (const args of [
    ["check"], ["rules", "--scene", "1-1"], ["findings", "--chapter", "1"],
    ["changes"], ["voices", "check"], ["status"], ["report", "--out", report]
  ]) run(root, ...args);
  assert.match(read(report), /Synthetic Book/u);
});

test("doctor reports only unapproved book history and names dirty settings relative to the book", (t) => {
  const { root, repo, paths, bytes } = makeBook(t, { subfolder: "drafts/book-1" });
  const outside = join(repo, "README.md");
  writeFileSync(outside, "Rill's updated notes\n");
  git(repo, "commit", "-qm", "Update outer notes", "--", "README.md");
  run(root, "doctor", "--json");
  writeFileSync(paths[0], bytes[0].replace("silver", "bronze"));
  git(root, "commit", "-qm", "Edit without approval", "--", SCENE);
  const sha = git(root, "rev-parse", "--short=7", "HEAD");
  writeFileSync(outside, "Rill's latest notes\n");
  git(repo, "commit", "-qm", "Import outer notes", "-m", "Imported-with: PickBits Weaver", "--", "README.md");
  const rules = join(root, "quality", "rules.json");
  writeFileSync(rules, read(rules) + "\n");
  const result = cli(root, "doctor", "--json");
  assert.equal(result.status, 1, result.stderr || result.stdout);
  const { blocking, warnings } = JSON.parse(result.stdout);
  assert.deepEqual(blocking.find(({ id }) => id === "approved-history")?.commits, [{ sha, subject: "Edit without approval" }]);
  assert.deepEqual(warnings.find(({ id }) => id === "protected-files-clean")?.paths, ["quality/rules.json"]);
});

test("approve and undo commit only book paths with outside edits and intervening history", (t) => {
  const { root, repo, paths, bytes } = makeBook(t, { subfolder: "book-1", severity: "warn" });
  const outside = join(repo, "README.md");
  writeFileSync(outside, "Rill's draft notes\n");
  git(repo, "add", "--", "README.md");
  writeFileSync(paths[0], bytes[0].replace("silver", "beautiful silver"));
  const pending = JSON.parse(run(root, "changes", "--json"));
  assert.deepEqual(pending.files, [SCENE]);
  const [scene] = pending.chapters[0].scenes;
  assert.equal(scene.path, SCENE);
  assert.equal(scene.words_delta, 1);
  run(root, "approve", "--chapter", "1");
  const approval = git(root, "rev-parse", "--short=7", "HEAD");
  assert.deepEqual(commitPaths(repo), [`book-1/${SCENE}`]);
  assert.equal(git(repo, "diff", "--cached", "--name-only"), "README.md");
  git(repo, "commit", "-qm", "Approve chapter 99: Outer notes", "--", "README.md");
  writeFileSync(outside, "Rill's next draft\n");
  writeFileSync(join(repo, "tools", "x.mjs"), "export const notes = [1];\n");
  git(repo, "add", "--", "tools/x.mjs");
  const dirty = git(repo, "status", "--porcelain=v1", "-z");
  assert.deepEqual(JSON.parse(run(root, "history", "--json")).map(({ id }) => id), [approval]);
  run(root, "undo");
  assert.deepEqual(commitPaths(repo), [`book-1/${SCENE}`]);
  assert.equal(extractProse(read(paths[0])), extractProse(bytes[0]));
  assert.equal(git(repo, "status", "--porcelain=v1", "-z"), dirty);
  assert.equal(read(outside), "Rill's next draft\n");
  const history = JSON.parse(run(root, "history", "--json"));
  assert.deepEqual(history.map(({ type }) => type).sort(), ["approval", "undo"]);
  assert.match(cli(root, "undo").stderr, /There is no approval to undo/u);
});

test("picks preview, import, chapter acceptance and re-import work with dirty outer files", (t) => {
  const { root, repo, project, paths, bytes } = makeBook(t, { subfolder: "book-1" });
  const before = "A murky hill rises through rain.";
  writeFileSync(paths[2], bytes[2].replace(extractProse(bytes[2]), before));
  git(root, "commit", "-qm", "Synthetic fixture prose", "-m", "Approved-with: PickBits Weaver", "--", "manuscript");
  const findings = [1, 2].flatMap((chapter) => JSON.parse(run(root, "findings", "--chapter", String(chapter), "--json")).findings);
  const picks = [first, last, before].map((passage, index) => {
    const { id, scene_id, paragraph } = findings[index];
    return { decision: "fix", scene_id, paragraph, before: passage, after: passage.replace("murky", "clear"), finding_ids: [id], label: `Option ${index + 1}` };
  });
  const file = join(repo, "picks.json");
  writeFileSync(file, JSON.stringify({
    schema: "weaver.picks/v1", project_id: project.project_id, made_at: "2026-01-02T03:04:05Z", made_by: "Synthetic review", picks
  }));
  writeFileSync(join(repo, "README.md"), "Rill's draft notes\n");
  git(repo, "add", "--", "README.md");
  const dirty = git(repo, "status", "--porcelain=v1", "-z");
  const original = git(repo, "rev-parse", "HEAD");
  const preview = JSON.parse(run(root, "picks", "check", file, "--json"));
  assert.equal(preview.dry_run, true);
  assert.equal(git(repo, "rev-parse", "HEAD"), original);
  const imported = JSON.parse(run(root, "picks", "import", file, "--json"));
  assert.deepEqual(preview.chapters, imported.chapters);
  assert.deepEqual(imported.chapters.map(({ ready }) => ready), [2, 1]);
  assert.deepEqual(commitPaths(repo), [`book-1/${RULINGS}`]);
  run(root, "proposal", "accept", "--chapter", "1");
  assert.deepEqual(commitPaths(repo), [`book-1/${SCENE}`]);
  run(root, "proposal", "accept", "--chapter", "2");
  assert.deepEqual(commitPaths(repo), ["book-1/manuscript/chapter-02/scene-01/scene.md"]);
  const accepted = git(repo, "rev-parse", "HEAD");
  const again = JSON.parse(run(root, "picks", "import", file, "--json"));
  assert.deepEqual(again.already_in_book, picks.map(({ label, scene_id, paragraph }) => ({ label, scene_id, paragraph })));
  assert.deepEqual(again.chapters, []);
  assert.equal(git(repo, "rev-parse", "HEAD"), accepted);
  assert.equal(git(repo, "status", "--porcelain=v1", "-z", "--", "README.md", "picks.json"), dirty);
});

test("a CLI ruling commits only the nested book's ledger", (t) => {
  const { root, repo } = makeBook(t, { subfolder: "book-1" });
  const { findings: [finding, next] } = JSON.parse(run(root, "findings", "--chapter", "1", "--json"));
  const outside = join(repo, "README.md");
  writeFileSync(outside, "Rill's draft notes\n");
  git(repo, "add", "--", "README.md");
  run(root, "rule", finding.id, "--decision", "allow");
  assert.deepEqual(commitPaths(repo), [`book-1/${RULINGS}`]);
  const ledger = read(join(root, RULINGS));
  const { entries: [ruling] } = JSON.parse(ledger);
  assert.equal(ruling.finding_id, finding.id);
  assert.equal(ruling.decision, "allow");
  assert.equal(git(repo, "diff", "--cached", "--name-only"), "README.md");
  const index = git(repo, "ls-files", "--stage");
  git(repo, "config", "gpg.format", "openpgp");
  git(repo, "config", "commit.gpgsign", "true");
  git(repo, "config", "gpg.program", join(repo, "missing-gpg"));
  const failed = cli(root, "rule", next.id, "--decision", "allow");
  assert.equal(failed.status, 1, failed.stderr || failed.stdout);
  assert.match(failed.stderr, /could not save ruling commit/u);
  assert.equal(read(join(root, RULINGS)), ledger);
  assert.equal(git(repo, "ls-files", "--stage"), index);
});
