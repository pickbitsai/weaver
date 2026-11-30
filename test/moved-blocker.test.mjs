// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Mark Pickering and PICKBITS LLC. Part of PickBits Weaver.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { extractProse } from "../engine/manuscript.mjs";
import { importPicks } from "../engine/picks.mjs";
import { applyEditsInMemory, repairInputs, repairParagraphs, validateRepairEdits } from "../engine/repair.mjs";
import { gatesApproval, runRulesOnScenes } from "../engine/rules.mjs";
import { makeBook } from "./helpers/book.mjs";

const scene_id = "1-1";
const registerRule = "character-checks/registerShift";
const opening = "“Oren, lift the latch.” Vale said.";
const nextLine = "“The murky water will rise.” Vale said.";
const move = "“Lift the latch.” Oren said.";

function fixture(t, firstLine = opening) {
  const { root, project, paths, bytes } = makeBook(t);
  writeFileSync(paths[0], bytes[0].replace(extractProse(bytes[0]), `${firstLine}\n\n${nextLine}`));
  writeFileSync(join(root, "world-bible", "characters.json"), JSON.stringify({ version: 1,
    characters: ["Vale", "Oren", "Ibis"].map((name) => ({ id: name.toLowerCase(), name, aliases: [], pov: false })) }));
  writeFileSync(join(root, "quality", "character-checks.json"), JSON.stringify({ registerShift: [
    { speaker: "Vale", listener: "Oren", maxWords: 2, gate: true },
    { speaker: "Vale", listener: "Ibis", maxWords: 3, gate: true }
  ] }));
  return { root, project, inputs: repairInputs(root, project, 1) };
}

function edit({ inputs }, paragraph, rule_id, after) {
  const finding = inputs.findings.find((item) => item.rule_id === rule_id && item.scene_id === scene_id && item.paragraph === paragraph);
  assert.ok(finding, `expected ${rule_id} at paragraph ${paragraph}`);
  const before = repairParagraphs(inputs.scenes.find((scene) => scene.id === scene_id).prose)[paragraph - 1];
  return { scene_id, paragraph, before, after, finding_ids: [finding.id], reason: "Revise the dialogue." };
}

function gated({ project }, findings) {
  return findings.filter((finding) => gatesApproval(project, finding));
}

function validate({ root, project, inputs }, edit) {
  return validateRepairEdits(root, project, inputs, { edits: [edit], declined: [] });
}

test("drops a register shift edit that moves the blocker to an untouched paragraph at the same count", (t) => {
  const context = fixture(t);
  const { root, project, inputs } = context;
  const candidate = edit(context, 1, registerRule, move);
  const original = gated(context, inputs.findings);
  const moved = gated(context, runRulesOnScenes(root, project, applyEditsInMemory(inputs.scenes, [candidate])).findings);
  const registerLocations = (findings) => findings.filter((finding) => finding.rule_id === registerRule)
    .map(({ scene_id, paragraph, measurement }) => [scene_id, paragraph, measurement]);
  assert.deepEqual(registerLocations(original), [[scene_id, 1, undefined]]);
  assert.deepEqual(registerLocations(moved), [[scene_id, 2, undefined]]);
  assert.equal(moved.length, original.length);

  const result = validate(context, candidate);
  assert.equal(result.dropped_edits[0]?.why, `worsens a blocking rule: ${registerRule}: this edit would make it flag scene 1-1 paragraph 2 instead. Blocking rules can't be waived by the AI; if this is intended, ask the author to rule on it.`);
  assert.deepEqual(result.edits, []);
  assert.deepEqual(result.remaining_findings.filter((finding) => finding.rule_id === registerRule).map((finding) => finding.paragraph), [1]);
});

test("keeps an edit that clears its register shift finding without moving it", (t) => {
  const context = fixture(t);
  const result = validate(context, edit(context, 1, registerRule, "“Lift.” Vale said."));
  assert.equal(result.edits[0]?.validation, "ready");
  assert.deepEqual(result.dropped_edits, []);
  assert.ok(!result.remaining_findings.some((finding) => finding.rule_id === registerRule));
});

test("keeps an edit when an untouched paragraph has the same blocker count and a different message", (t) => {
  const context = fixture(t, "“Lift the murky latch.” Oren said.");
  const before = gated(context, context.inputs.findings).filter((finding) => finding.rule_id === registerRule);
  assert.deepEqual(before.map((finding) => finding.paragraph), [2]);
  assert.match(before[0].message, /to Oren exceeds 2 words/u);

  const result = validate(context, edit(context, 1, "murky", "“Lift the latch.” Ibis said."));
  assert.equal(result.edits[0]?.validation, "ready");
  assert.deepEqual(result.dropped_edits, []);
  const after = gated(context, result.remaining_findings).filter((finding) => finding.rule_id === registerRule);
  assert.deepEqual(after.map((finding) => finding.paragraph), [2]);
  assert.match(after[0].message, /to Ibis exceeds 3 words/u);
});

test("picks keep B before A in both input orders and leave no blockers", (t) => {
  const context = fixture(t);
  const { root, project } = context;
  const a = { ...edit(context, 1, registerRule, move), decision: "fix", label: "A" };
  const b = { ...edit(context, 2, "murky", "“Water rises.” Vale said."), decision: "fix", label: "B" };
  for (const picks of [[a, b], [b, a]]) {
    const result = importPicks(root, project, { schema: "weaver.picks/v1", made_at: "2026-01-01T00:00:00Z",
      made_by: "Fixture author", picks }, { dryRun: true });
    assert.equal(result.chapters.length, 1);
    const [chapter] = result.chapters;
    assert.deepEqual(chapter.edits.map((item) => item.label), ["B", "A"]);
    assert.deepEqual(chapter.dropped, []);
    assert.deepEqual(chapter.still_blocking, []);
  }
});
