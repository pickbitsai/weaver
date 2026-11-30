// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Mark Pickering and PICKBITS LLC. Part of PickBits Weaver.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { ensureIdentity } from "./changes.mjs";
import { GENERATOR, SCHEMA_BASE } from "./identity.mjs";
import { loadScenes, sha256 } from "./manuscript.mjs";
import { readerText } from "./prose.mjs";
import { backupAfterCommit } from "./backup.mjs";
import { writeRecord, writeTextRecord } from "./records.mjs";

export const LAPSE_NOTE = "an earlier ruling no longer applies because the passage changed";
const RULINGS_FILE = join("continuity", "rulings.json");

export function findingId(kind, source, sceneId, paragraph, quote) {
  const normalized = String(quote || "").replace(/[\u201c\u201d]/gu, '"').replace(/[\u2018\u2019]/gu, "'").replace(/\s+/gu, " ").trim().toLocaleLowerCase();
  return sha256([kind, source, sceneId, paragraph, normalized].join(" | ")).slice(0, 10);
}

export function passageText(scenes, sceneId, paragraph) {
  const scene = scenes.find((item) => item.id === sceneId);
  const prose = scene?.prose.split(/\n\s*\n/u).filter((item) => item.trim())[Number(paragraph) - 1];
  return prose === undefined ? null : readerText(prose);
}

export function readRulings(root) {
  const path = join(root, RULINGS_FILE);
  if (!existsSync(path)) return { $schema: `${SCHEMA_BASE}rulings-1.json`, generator: GENERATOR, entries: [] };
  const document = JSON.parse(readFileSync(path, "utf8"));
  if (!Array.isArray(document.entries)) throw new Error("invalid continuity/rulings.json: entries must be an array");
  return document;
}

export function applyRulings(root, project, findings, { kind, sourceOf, quoteOf, scenes = loadScenes(root, project), rulings = readRulings(root).entries } = {}) {
  const visible = [];
  const allowed_blocking = [];
  for (const finding of findings) {
    const source = sourceOf(finding);
    const quote = quoteOf(finding);
    const id = findingId(kind, finding.ruling_key ?? source, finding.scene_id, finding.paragraph, quote);
    const passage = passageText(scenes, finding.scene_id, finding.paragraph);
    const passageHash = passage === null ? null : sha256(passage);
    const ruling = [...rulings].reverse().find((item) => item.finding_id === id);
    const earlier = ruling || [...rulings].reverse().find((item) => item.kind === kind && item.source === source && item.ruling_key === finding.ruling_key && item.scene_id === finding.scene_id && item.paragraph === finding.paragraph);
    const active = ruling && ruling.passage_sha256 === passageHash;
    if (active && ["allow", "intended"].includes(ruling.decision)) {
      if (finding.severity === "block") allowed_blocking.push(id);
      continue;
    }
    const item = { ...finding, id, kind, source, quote };
    if (active && ruling.decision === "fix") item.ruling = "author wants this fixed";
    if (earlier && earlier.passage_sha256 !== passageHash) item.ruling = LAPSE_NOTE;
    visible.push(item);
  }
  return { findings: visible, allowed_blocking };
}

export function rulingStatuses(root, project, activeFindings) {
  const scenes = loadScenes(root, project);
  const active = new Set(activeFindings.map((item) => item.id));
  return readRulings(root).entries.map((entry) => {
    const passage = passageText(scenes, entry.scene_id, entry.paragraph);
    const changed = passage === null || sha256(passage) !== entry.passage_sha256;
    const status = entry.decision === "fix" && !active.has(entry.finding_id) ? "resolved"
      : changed ? "lapsed" : ["allow", "intended"].includes(entry.decision) || active.has(entry.finding_id) ? "active" : "resolved";
    return { ...entry, status };
  });
}

export function saveRuling(root, project, finding, decision, note = "") {
  const result = saveRulings(root, project, [{ finding, decision, note }], {
    subject: `Ruling: ${decision} ${finding.id}`
  });
  return result.entries[0];
}

export function saveRulings(root, project, items, { subject, dryRun = false } = {}) {
  const saved = { fix: 0, intended: 0, allow: 0 };
  let already_recorded = 0;
  if (!items.length) return { saved, already_recorded, entries: [] };
  const scenes = loadScenes(root, project);
  const document = readRulings(root);
  const entries = items.map(({ finding, decision, note = "" }) => {
    if (!["fix", "allow", "intended"].includes(decision)) throw new Error("decision must be fix, allow, or intended");
    const passage = passageText(scenes, finding.scene_id, finding.paragraph);
    if (passage === null) throw new Error(`finding ${finding.id} has no current passage`);
    const passageHash = sha256(passage);
    const existing = document.entries.findLast((entry) => entry.finding_id === finding.id
      && entry.decision === decision && entry.passage_sha256 === passageHash);
    if (existing) {
      already_recorded++;
      return existing;
    }
    const entry = {
      finding_id: finding.id, kind: finding.kind, source: finding.source,
      ...(finding.ruling_key ? { ruling_key: finding.ruling_key } : {}),
      scene_id: finding.scene_id, paragraph: finding.paragraph, passage_sha256: passageHash,
      decision, note: String(note), ruled_at: new Date().toISOString(), generator: GENERATOR
    };
    document.entries.push(entry);
    saved[decision]++;
    return entry;
  });
  const total = items.length - already_recorded;
  if (!total) return { saved, already_recorded, entries };
  const result = { saved, already_recorded, entries, rulings: document.entries };
  if (dryRun) return result;
  subject ??= `Rulings from picks: ${total} (fix ${saved.fix}, intended ${saved.intended}, allow ${saved.allow})`;
  const path = join(root, RULINGS_FILE);
  ensureIdentity(root, project);
  const gitPath = RULINGS_FILE.replaceAll("\\", "/");
  const git = (args, input) => spawnSync("git", ["-C", root, ...args], { encoding: "utf8", input });
  const index = git(["ls-files", "--stage", "--full-name", "-z", "--", gitPath]);
  if (index.status !== 0) throw new Error("could not read the staged rulings");
  const previous = existsSync(path) ? readFileSync(path) : null;
  writeRecord(path, document);
  const stage = git(["add", "--", gitPath]);
  const commit = stage.status === 0 ? git(["commit", "--only", "-m", subject, "-m", `Approved-with: ${GENERATOR}`, "--", gitPath]) : null;
  if (commit?.status !== 0) {
    // Failed commits must leave no uncommitted rulings that a re-import would count as saved.
    if (previous === null) unlinkSync(path);
    else writeTextRecord(path, previous);
    let restored;
    if (index.stdout) {
      const top = git(["rev-parse", "--show-toplevel"]);
      restored = top.status === 0 ? git(["-C", top.stdout.trimEnd(), "update-index", "-z", "--index-info"], index.stdout) : top;
    } else {
      restored = git(["update-index", "--force-remove", "--", gitPath]);
    }
    const failure = commit || stage;
    const action = commit ? "save ruling commit" : "stage ruling";
    const recovery = restored.status === 0 ? "" : " The previous Git staging could not be restored.";
    throw new Error(`could not ${action}: ${(failure.stderr || failure.stdout || "").trim()}${recovery}`);
  }
  backupAfterCommit(root);
  return result;
}
