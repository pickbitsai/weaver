// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Mark Pickering and PICKBITS LLC. Part of PickBits Weaver.
import { collectFindings } from "./findings.mjs";
import { loadScenes, sha256 } from "./manuscript.mjs";
import { repairInputs, repairParagraphs, saveProposal, validateRepairEdits } from "./repair.mjs";
import { gatesApproval } from "./rules.mjs";
import { saveRulings } from "./rulings.mjs";

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const hasText = (value) => typeof value === "string" && value.trim().length > 0;
const isoTime = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/iu;

export function validatePicks(input, project) {
  if (typeof input === "string") {
    try { input = JSON.parse(input); }
    catch { throw new Error("The picks file must contain valid JSON."); }
  }
  if (!isObject(input) || input.schema !== "weaver.picks/v1") throw new Error('The picks file must have schema "weaver.picks/v1".');
  const { schema, project_id, made_at, made_by, picks, not_imported } = input;
  if (project_id !== undefined && project_id !== project.project_id) throw new Error("The picks file project_id does not match this book.");
  if (typeof made_at !== "string" || !isoTime.test(made_at) || !Number.isFinite(Date.parse(made_at))) throw new Error("The picks file needs made_at as an ISO date and time.");
  if (!hasText(made_by)) throw new Error("The picks file needs made_by as text.");
  if (!Array.isArray(picks)) throw new Error("The picks file needs a picks array.");
  for (const [index, pick] of picks.entries()) {
    const where = "Pick " + (index + 1);
    if (!isObject(pick) || !["fix", "intended", "allow"].includes(pick.decision)) throw new Error(where + " needs a decision of fix, intended, or allow.");
    if (!Array.isArray(pick.finding_ids) || !pick.finding_ids.length || !pick.finding_ids.every(hasText)) throw new Error(where + " needs one or more finding_ids.");
    const optional = pick.decision === "fix" ? ["label", "reason"] : ["label", "note"];
    for (const key of optional) {
      if (pick[key] !== undefined && typeof pick[key] !== "string") throw new Error(where + " has a " + key + " that is not text.");
    }
    if (pick.decision === "fix") {
      if (typeof pick.scene_id !== "string" || !/^\d+-\d+$/u.test(pick.scene_id)) throw new Error(where + " needs a scene_id such as 3-1.");
      if (!Number.isInteger(pick.paragraph) || pick.paragraph < 1) throw new Error(where + " needs a positive paragraph number.");
      if (!hasText(pick.before)) throw new Error(where + " needs the exact current paragraph as before.");
      if (!hasText(pick.after) || /\r|\n\s*\n|^\s*---\s*$/mu.test(pick.after) || pick.after !== pick.after.trim()) {
        throw new Error(where + " needs after to be one non-empty paragraph without blank lines, scene separators, or surrounding whitespace.");
      }
    }
  }
  if (not_imported !== undefined && (!Array.isArray(not_imported) || !not_imported.every((item) =>
    isObject(item) && typeof item.label === "string" && typeof item.kind === "string"))) {
    throw new Error("not_imported must be an array of items with a text label and kind.");
  }
  return { schema, project_id, made_at, made_by, picks, not_imported };
}

function canonicalJson(input) {
  return JSON.stringify(input, (_key, value) => isObject(value)
    ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, value[key]]))
    : value);
}

function validateInPassingOrder(root, project, inputs, edits, rulings) {
  let checked = validateRepairEdits(root, project, inputs, { edits, declined: [] }, { rulings });
  const dropped = [];
  // Keep the passing prefix first so a reduction can make a previously unsafe edit safe.
  while (checked.edits.length) {
    const retry = checked.dropped_edits.filter((edit) => edit.why.startsWith("worsens a blocking rule:"));
    if (!retry.length) break;
    const next = validateRepairEdits(root, project, inputs, { edits: [...checked.edits, ...retry], declined: [] }, { rulings });
    if (next.edits.length <= checked.edits.length) break;
    dropped.push(...checked.dropped_edits.filter((edit) => !retry.includes(edit)));
    checked = next;
  }
  checked.dropped_edits = [...checked.dropped_edits, ...dropped]
    .map((edit, index) => ({ ...edit, number: checked.edits.length + index + 1 }));
  return checked;
}

export function importPicks(root, project, input, { note = "", dryRun = false, onProgress } = {}) {
  const file = validatePicks(input, project);
  const picks_sha256 = sha256(canonicalJson(file));
  const collected = collectFindings(root, project, { all: true });
  const active = new Map([...collected.findings, ...collected.notes].map((finding) => [finding.id, finding]));
  const scenes = loadScenes(root, project);
  const sceneById = new Map(scenes.map((scene) => [scene.id, { ...scene, paragraphs: repairParagraphs(scene.prose) }]));
  const already_in_book = [], skipped = [], items = [];
  const chapterEdits = new Map();
  for (const [index, pick] of file.picks.entries()) {
    const { decision, scene_id, paragraph, before, after, finding_ids } = pick;
    const label = pick.label || "Pick " + (index + 1);
    const scene = sceneById.get(scene_id);
    if (decision === "fix") {
      const current = scene?.paragraphs[paragraph - 1];
      if (current === after) { already_in_book.push({ label, scene_id, paragraph }); continue; }
      if (current !== before) {
        skipped.push({ label, why: "the passage has changed since these picks were made", finding_ids });
        continue;
      }
    }
    const ids = [...new Set(finding_ids)];
    const open = ids.filter((id) => active.has(id));
    const inactive = ids.filter((id) => !active.has(id));
    if (inactive.length) {
      skipped.push({ label, why: decision === "fix" && !open.length ? "none of its findings are open any more" : "these findings are no longer open", finding_ids: inactive });
    }
    if (!open.length) continue;
    const reason = pick.reason || pick.label || "Chosen by the author";
    for (const id of open) items.push({ finding: active.get(id), decision, note: decision === "fix" ? reason : pick.note });
    if (decision === "fix") {
      if (!chapterEdits.has(scene.chapter)) chapterEdits.set(scene.chapter, []);
      chapterEdits.get(scene.chapter).push({ scene_id, paragraph, finding_ids: open, before, after, reason, label });
    }
  }

  onProgress?.({ stage: "rulings" });
  const { saved, already_recorded, rulings } = saveRulings(root, project, items, { dryRun });
  const chapters = [];
  // Repair inputs reflect the new rulings, including findings cleared by intended or allow.
  const snapshot = chapterEdits.size ? { scenes, rulings, collected: rulings
    ? collectFindings(root, project, { all: true, rulings }) : collected } : null;
  for (const [chapter, edits] of chapterEdits) {
    onProgress?.({ chapter, index: chapters.length + 1, total: chapterEdits.size });
    const inputs = repairInputs(root, project, chapter, snapshot);
    const checked = validateInPassingOrder(root, project, inputs, edits, rulings);
    const ready = checked.edits.length;
    const status = ready ? "ready" : "no-usable-edits";
    if (!dryRun) saveProposal(root, { chapter, chapter_prose_sha256: inputs.hashes.chapter_prose, inputs: inputs.hashes,
      created_at: new Date().toISOString(), note, findings: inputs.findings, ...checked, status,
      source: "picks", packet_id: null, picks_sha256 });
    const still_blocking = checked.remaining_findings.filter((finding) => gatesApproval(project, finding))
      .map(({ id, rule_id, source, scene_id, paragraph, message }) => ({
        finding_id: id, rule_id: rule_id ?? source, scene_id, paragraph, message
      }));
    chapters.push({ chapter, status, ready,
      edits: checked.edits.map(({ number, label, scene_id, paragraph }) => ({ number, label, scene_id, paragraph })),
      dropped: checked.dropped_edits.map(({ label, scene_id, paragraph, why }) => ({ label, scene_id, paragraph, why })),
      still_blocking });
  }
  return { ...(dryRun ? { dry_run: true } : {}), picks_sha256, rulings: { saved, already_recorded }, chapters, already_in_book, skipped, not_imported: file.not_imported ?? [] };
}

export function picksSummary(result) {
  const { saved, already_recorded } = result.rulings;
  const lines = [
    ...(result.dry_run ? ["Preview only: nothing was saved."] : []),
    (result.dry_run ? "Rulings an import would save: " : "Rulings saved: ") + saved.fix + " fix, " + saved.intended + " intended, " + saved.allow + " allow. Already recorded: " + already_recorded + "."
  ];
  for (const { chapter, ready, dropped, still_blocking } of result.chapters) {
    lines.push("Chapter " + chapter + ": " + ready + " edits ready, " + dropped.length + " dropped, " + still_blocking.length + " findings would still block approval");
    for (const edit of dropped) lines.push("  Dropped " + edit.label + " (scene " + edit.scene_id + ", paragraph " + edit.paragraph + "): " + edit.why);
    for (const finding of still_blocking) lines.push("  " + finding.finding_id + " " + finding.rule_id + ", scene " + finding.scene_id + " paragraph " + finding.paragraph + ": " + finding.message);
  }
  for (const item of result.skipped) lines.push("Skipped " + item.label + ": " + item.why + " (" + item.finding_ids.join(", ") + ")");
  lines.push("Already in the book: " + result.already_in_book.length);
  for (const item of result.not_imported) lines.push("Not imported: " + item.label + " (" + item.kind + ")");
  lines.push("Accept each chapter on the studio's Proposals page, or with weaver proposal accept --chapter N.");
  if (result.dry_run) lines.push("To import, the author runs weaver picks import <file> or uses Import picks on the studio page.");
  return lines.join("\n");
}
