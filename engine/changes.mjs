// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Mark Pickering and PICKBITS LLC. Part of PickBits Weaver.
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, join, relative, resolve } from "node:path";
import { countWords, extractProse, loadScenes } from "./manuscript.mjs";
import { requireApprovalRules, runRules, runRulesOnScenes } from "./rules.mjs";
import { GENERATOR } from "./identity.mjs";
import { buildVoiceProfiles, runVoiceCheck } from "./voice.mjs";
import { backupAfterCommit } from "./backup.mjs";
import { loadCharacterChecks } from "./character-checks.mjs";
import { bookGitPrefix, bookStatusRecords } from "./git-paths.mjs";

const SCENE_PATH = /^chapter-(\d+)\/scene-(\d+)\/scene\.md$/u;

function git(root, args, options = {}) {
  return spawnSync("git", ["-C", root, ...args], {
    encoding: "utf8",
    ...options
  });
}

function hasHead(root) {
  return git(root, ["rev-parse", "--verify", "HEAD"], { stdio: ["ignore", "pipe", "ignore"] }).status === 0;
}

function statusRecords(root, pathspec) {
  const result = git(root, ["status", "--porcelain=v1", "-z", "-uall", "--", pathspec], { stdio: ["ignore", "pipe", "pipe"] });
  if (result.status !== 0) throw new Error(`could not read the book's Git changes: ${(result.stderr || "").trim()}`);
  return bookStatusRecords(root, result.stdout);
}

function sceneRecord(path, status, root, project, headExists) {
  const sourceRelative = relative(resolve(root, project.source_root), resolve(root, path)).replaceAll("\\", "/");
  const match = SCENE_PATH.exec(sourceRelative);
  if (!match) return null;
  const relativePath = join(project.source_root, sourceRelative).replaceAll("\\", "/");
  const absolute = resolve(root, relativePath);
  const beforeText = headExists ? gitShow(root, relativePath) : null;
  const afterText = existsSync(absolute) ? readFileSync(absolute, "utf8") : null;
  const beforeProse = beforeText === null ? "" : extractProse(beforeText, relativePath);
  const afterProse = afterText === null ? "" : extractProse(afterText, relativePath);
  const before = countWords(beforeProse);
  const after = countWords(afterProse);
  return {
    id: `${Number(match[1])}-${Number(match[2])}`,
    chapter: Number(match[1]),
    scene: Number(match[2]),
    path: relativePath,
    absolute,
    status,
    before,
    after,
    delta: after - before,
    beforeProse,
    afterProse,
    deleted: afterText === null,
    untracked: status.trim() === "??"
  };
}

function gitShow(root, path) {
  const result = git(root, ["show", `HEAD:./${path}`], { stdio: ["ignore", "pipe", "ignore"] });
  return result.status === 0 ? result.stdout : null;
}

export function pendingChanges(root, project) {
  const headExists = hasHead(root);
  const records = statusRecords(root, project.source_root);
  const scenes = records
    .map((record) => sceneRecord(record.path, record.status, root, project, headExists))
    .filter(Boolean)
    .sort((a, b) => a.chapter - b.chapter || a.scene - b.scene || a.path.localeCompare(b.path));
  const unique = new Map();
  for (const scene of scenes) unique.set(scene.path, scene);
  const changedScenes = [...unique.values()];
  const chapters = new Map();
  for (const scene of changedScenes) {
    if (!chapters.has(scene.chapter)) chapters.set(scene.chapter, []);
    chapters.get(scene.chapter).push(scene);
  }
  return {
    headExists,
    files: records.map((record) => record.path),
    scenes: changedScenes,
    chapters: [...chapters.entries()].sort((a, b) => a[0] - b[0]).map(([chapter, chapterScenes]) => ({ chapter, scenes: chapterScenes }))
  };
}

function chapterFindings(root, project, pending) {
  if (!pending.scenes.length) return new Map();
  const available = pending.scenes.filter((scene) => !scene.deleted).map((scene) => scene.id);
  const characterChapters = [...new Set(pending.scenes.map(({ chapter }) => chapter))];
  const hasTics = !available.length && loadCharacterChecks(root).some(({ type, entry }) => type === "voice" && entry.kind === "tic");
  if (!available.length && !hasTics) return new Map();
  let result;
  try {
    result = runRules(root, project, { sceneIds: available, characterChapters });
  } catch (error) {
    if (!available.length && error.message === "no canonical scenes found") return new Map();
    throw error;
  }
  const voice = available.length ? runVoiceCheck(root, project, { sceneIds: available }) : { findings: [] };
  const byScene = new Map();
  for (const finding of result.findings) {
    if (!byScene.has(finding.scene_id)) byScene.set(finding.scene_id, []);
    byScene.get(finding.scene_id).push(finding);
  }
  for (const finding of voice.findings) {
    if (!byScene.has(finding.scene_id)) byScene.set(finding.scene_id, []);
    byScene.get(finding.scene_id).push(finding);
  }
  return byScene;
}

export function describePendingChanges(root, project) {
  const pending = pendingChanges(root, project);
  const findings = chapterFindings(root, project, pending);
  const chapters = pending.chapters.map(({ chapter, scenes }) => {
    const changed = scenes.map((scene) => ({
      id: scene.id,
      chapter: scene.chapter,
      scene: scene.scene,
      path: scene.path,
      status: scene.status,
      words_before: scene.before,
      words_after: scene.after,
      words_delta: scene.delta,
      findings: findings.get(scene.id) || []
    }));
    const chapterFindings = [...findings.values()].flat().filter((finding) => finding.unit === "chapter" &&
      finding.chapter === chapter && !scenes.some(({ id }) => id === finding.scene_id));
    const allFindings = [...changed.flatMap((scene) => scene.findings), ...chapterFindings];
    const added = changed.reduce((sum, scene) => sum + Math.max(scene.words_delta, 0), 0);
    const removed = changed.reduce((sum, scene) => sum + Math.max(-scene.words_delta, 0), 0);
    return {
      chapter,
      scenes_changed: changed.length,
      words_before: changed.reduce((sum, scene) => sum + scene.words_before, 0),
      words_after: changed.reduce((sum, scene) => sum + scene.words_after, 0),
      words_added: added,
      words_removed: removed,
      blocking: allFindings.filter((finding) => finding.severity === "block").length,
      warnings: allFindings.filter((finding) => finding.severity === "warn").length,
      voice_warnings: allFindings.filter((finding) => finding.type === "voice").length,
      scenes: changed,
      ...(chapterFindings.length ? { chapter_findings: chapterFindings } : {})
    };
  });
  return { pending: chapters.length > 0, chapters, files: pending.files };
}

export function otherPendingChapters(root, project, chapter) {
  return pendingChanges(root, project).chapters
    .map((entry) => entry.chapter)
    .filter((value) => value !== Number(chapter));
}

function writeFooter(path, words) {
  const original = readFileSync(path, "utf8");
  const eol = original.includes("\r\n") ? "\r\n" : "\n";
  const raw = original.replace(/\r\n/g, "\n");
  const lines = raw.split("\n");
  const separators = lines.flatMap((line, index) => line.trim() === "---" ? [index] : []);
  if (separators.length < 2) throw new Error(`${path}: expected metadata and footer separators`);
  const footerStart = separators.at(-1) + 1;
  const footer = lines.slice(footerStart).join("\n");
  const updatedFooter = /\*\*Words:\*\*\s*\d+/u.test(footer)
    ? footer.replace(/\*\*Words:\*\*\s*\d+/u, `**Words:** ${words}`)
    : `\n**Words:** ${words}${footer}`;
  if (updatedFooter !== footer) {
    lines.splice(footerStart, lines.length - footerStart, ...updatedFooter.split("\n"));
    writeFileSync(path, lines.join(eol));
  }
}

export function ensureIdentity(root, project) {
  const name = git(root, ["config", "--get", "user.name"], { stdio: ["ignore", "pipe", "ignore"] });
  const email = git(root, ["config", "--get", "user.email"], { stdio: ["ignore", "pipe", "ignore"] });
  if (name.status !== 0 || !name.stdout.trim()) {
    const result = git(root, ["config", "--local", "user.name", project.author?.trim() || "Author"], { stdio: ["ignore", "pipe", "pipe"] });
    if (result.status !== 0) throw new Error("could not set the book's local Git author name");
  }
  if (email.status !== 0 || !email.stdout.trim()) {
    const result = git(root, ["config", "--local", "user.email", "author@weaver.local"], { stdio: ["ignore", "pipe", "pipe"] });
    if (result.status !== 0) throw new Error("could not set the book's local Git author email");
  }
}

function formatChapter(chapter) {
  return `Chapter ${chapter}`;
}

export function approveChapter(root, project, chapter = null, note = "", { subject: customSubject } = {}) {
  const pending = pendingChanges(root, project);
  if (!pending.scenes.length) throw new Error("There are no scene changes waiting for approval.");
  const chapters = pending.chapters.map((entry) => entry.chapter);
  if (chapters.length > 1 && chapter === null) throw new Error("Changes are waiting in more than one chapter. Choose one chapter at a time with --chapter.");
  const selectedChapter = chapter === null ? chapters[0] : Number(chapter);
  if (!Number.isInteger(selectedChapter) || !chapters.includes(selectedChapter)) throw new Error(`${formatChapter(chapter)} has no scene changes waiting for approval.`);
  const selected = pending.chapters.find((entry) => entry.chapter === selectedChapter).scenes;
  const scenes = loadScenes(root, project, { allowEmpty: true }).filter((scene) => scene.chapter === selectedChapter);
  const rules = runRulesOnScenes(root, project, scenes);
  requireApprovalRules(project, rules.findings, `Approval stopped because Chapter ${selectedChapter} has blocking style findings`);
  for (const scene of selected) {
    if (!scene.deleted) writeFooter(scene.absolute, countWords(extractProse(readFileSync(scene.absolute, "utf8"), scene.path)));
  }
  ensureIdentity(root, project);
  const paths = selected.map((scene) => scene.path);
  const add = git(root, ["add", "--all", "--", ...paths], { stdio: ["ignore", "pipe", "pipe"] });
  if (add.status !== 0) throw new Error(`could not stage the chapter changes: ${(add.stderr || "").trim()}`);
  const subject = customSubject || `Approve chapter ${selectedChapter}${note?.trim() ? `: ${note.trim()}` : ""}`;
  const commit = git(root, ["commit", "--only", "-m", subject, "-m", `Approved-with: ${GENERATOR}`, "--", ...paths], { stdio: ["ignore", "pipe", "pipe"] });
  if (commit.status !== 0) throw new Error(`could not save the approval: ${(commit.stderr || commit.stdout || "").trim()}`);
  const sha = git(root, ["rev-parse", "--short", "HEAD"], { stdio: ["ignore", "pipe", "pipe"] });
  if (sha.status !== 0) throw new Error("approval was saved, but its id could not be read from Git");
  backupAfterCommit(root);
  const voices = buildVoiceProfiles(root, project);
  return { chapter: selectedChapter, id: sha.stdout.trim(), paths, message: subject, voice_profiles: voices.profiles.length, allowed_blocking: rules.allowed_blocking };
}

// An imported book is the author's existing work: it is the starting point, not a pending change.
// Commit it as the baseline so repairs are reviewed against the original, chapter by chapter.
export function recordImportBaseline(root, project, record, importPath) {
  ensureIdentity(root, project);
  const paths = [project.source_root, "project.json", relative(root, importPath).replaceAll("\\", "/")];
  const add = git(root, ["add", "--all", "--", ...paths], { stdio: ["ignore", "pipe", "pipe"] });
  if (add.status !== 0) throw new Error(`could not stage the imported book: ${(add.stderr || "").trim()}`);
  const subject = `Import original manuscript: ${record.source?.file || "source"}`;
  const commit = git(root, ["commit", "-m", subject, "-m", `Imported-with: ${GENERATOR}`, "--", ...paths], { stdio: ["ignore", "pipe", "pipe"] });
  if (commit.status !== 0) throw new Error(`could not save the imported book as the starting point: ${(commit.stderr || commit.stdout || "").trim()}`);
  const sha = git(root, ["rev-parse", "--short", "HEAD"], { stdio: ["ignore", "pipe", "pipe"] });
  backupAfterCommit(root);
  const voices = buildVoiceProfiles(root, project);
  return { id: sha.stdout.trim(), voice_profiles: voices.profiles.length };
}

export function rejectChapter(root, project, chapter = null) {
  const pending = pendingChanges(root, project);
  if (!pending.scenes.length) throw new Error("There are no scene changes waiting for rejection.");
  const chapters = pending.chapters.map((entry) => entry.chapter);
  if (chapters.length > 1 && chapter === null) throw new Error("Changes are waiting in more than one chapter. Choose one chapter at a time with --chapter.");
  const selectedChapter = chapter === null ? chapters[0] : Number(chapter);
  if (!Number.isInteger(selectedChapter) || !chapters.includes(selectedChapter)) throw new Error(`${formatChapter(chapter)} has no scene changes waiting for rejection.`);
  const selected = pending.chapters.find((entry) => entry.chapter === selectedChapter).scenes;
  const createdAt = new Date().toISOString();
  const rejectedBase = join(root, ".weaver", "rejected");
  const timestampBase = createdAt.replaceAll(":", "-");
  let timestamp = timestampBase;
  let suffix = 2;
  while (existsSync(join(rejectedBase, timestamp))) timestamp = `${timestampBase}-${suffix++}`;
  const rejectedRoot = join(rejectedBase, timestamp);
  const deleted = [];
  mkdirSync(rejectedRoot, { recursive: true });
  const restore = [];
  for (const scene of selected) {
    const destination = join(rejectedRoot, scene.path);
    if (scene.deleted) {
      deleted.push(scene.path);
      restore.push(scene.path);
    } else if (scene.untracked) {
      mkdirSync(dirname(destination), { recursive: true });
      renameSync(scene.absolute, destination);
    } else {
      mkdirSync(dirname(destination), { recursive: true });
      copyFileSync(scene.absolute, destination);
      restore.push(scene.path);
    }
  }
  writeFileSync(join(rejectedRoot, "manifest.json"), `${JSON.stringify({ chapter: selectedChapter, created_at: createdAt, files: selected.map((scene) => scene.path), deleted }, null, 2)}\n`);
  if (restore.length) {
    const result = git(root, ["restore", "--source=HEAD", "--staged", "--worktree", "--", ...restore], { stdio: ["ignore", "pipe", "pipe"] });
    if (result.status !== 0) throw new Error(`could not restore the rejected chapter: ${(result.stderr || "").trim()}`);
  }
  return { chapter: selectedChapter, path: relative(root, rejectedRoot).replaceAll("\\", "/"), files: selected.map((scene) => scene.path) };
}

function reverseBookChanges(root, sha) {
  const names = git(root, ["diff-tree", "--relative", "--no-commit-id", "--name-only", "--no-renames", "-r", "-z", sha, "--", "."]);
  const paths = names.stdout?.split("\0").filter(Boolean);
  if (names.status !== 0 || !paths?.length) throw new Error("Could not read the files changed by this approval.");
  // Apply the book's reverse patch from the repository root, where Git reads patch paths.
  const top = git(root, ["rev-parse", "--show-toplevel"]);
  const patch = git(root, ["diff", "--binary", "--no-relative", "--no-renames", "--no-ext-diff", "--no-textconv",
    "--no-color", "--src-prefix=a/", "--dst-prefix=b/", sha, `${sha}^`, "--", "."], { encoding: "buffer", maxBuffer: 32 * 1024 * 1024 });
  if (top.status !== 0 || patch.status !== 0) throw new Error("Could not read the files changed by this approval.");
  const result = git(top.stdout.trimEnd(), ["apply", "--index", "--whitespace=nowarn"], { input: patch.stdout });
  if (result.status !== 0) throw new Error("Undo could not be completed because Git found a conflict. Nothing was changed.");
  return ["--", ...paths];
}

export function undoApproval(root) {
  // Weaver's own working files (repair packets, proposals) are not book changes, so they never block an undo.
  if (statusRecords(root, ".").some(({ path }) => !path.startsWith(".weaver/"))) throw new Error("There are pending changes. Approve or reject them first.");
  const nested = Boolean(bookGitPrefix(root));
  const scope = nested ? ["--", "."] : [];
  const log = git(root, ["log", "--format=%H%x00%s%x00%b%x1e", "--all", ...scope], { stdio: ["ignore", "pipe", "pipe"] });
  if (log.status !== 0) throw new Error("could not read the book's approval history");
  const entries = log.stdout.split("\x1e").map((record) => record.replace(/^\s+/u, "")).filter(Boolean).map((record) => {
    const [sha, subject, body = ""] = record.split("\0");
    return { sha, subject, body };
  });
  // Each undo steps back one more approval: one a later undo already reverted is skipped.
  const reverted = new Set(entries.flatMap(({ body }) => [...body.matchAll(/This reverts commit ([0-9a-f]{40})/gu)].map((match) => match[1])));
  const approval = entries.find((entry) => approvalDetails(entry.subject) && !reverted.has(entry.sha));
  if (!approval) throw new Error("There is no approval to undo.");
  let paths = [];
  if (nested) {
    paths = reverseBookChanges(root, approval.sha);
  } else {
    const result = git(root, ["revert", "--no-commit", approval.sha], { stdio: ["ignore", "pipe", "pipe"] });
    if (result.status !== 0) {
      git(root, ["revert", "--abort"], { stdio: ["ignore", "pipe", "ignore"] });
      throw new Error("Undo could not be completed because Git found a conflict. Nothing was changed.");
    }
  }
  const commit = git(root, ["--literal-pathspecs", "commit", "-m", `Revert "${approval.subject}"`, "-m", `This reverts commit ${approval.sha}.`, "-m", `Approved-with: ${GENERATOR}`, ...paths], { stdio: ["ignore", "pipe", "pipe"] });
  if (commit.status !== 0) throw new Error("The undo is ready, but could not be saved to the book's history.");
  const sha = git(root, ["rev-parse", "--short", "HEAD"], { stdio: ["ignore", "pipe", "pipe"] });
  backupAfterCommit(root);
  return { id: sha.stdout.trim(), approval: approval.sha.slice(0, 7) };
}

function approvalDetails(subject) {
  if (/^Accept story state through /u.test(subject)) return { chapter: null, note: subject };
  const match = /^(?:Approve chapter |Repairs accepted, chapter )(\d+)(?: \(\d+ of \d+ edits\))?(?:: (.*))?$/u.exec(subject);
  return match ? { chapter: Number(match[1]), note: match[2] || "" } : null;
}

export function approvalHistory(root) {
  const scope = bookGitPrefix(root) ? ["--", "."] : [];
  const log = git(root, ["log", "--format=%H%x00%aI%x00%s", "--all", ...scope], { stdio: ["ignore", "pipe", "pipe"] });
  if (log.status !== 0) throw new Error("could not read the book's approval history");
  const history = [];
  for (const line of log.stdout.split("\n").filter(Boolean)) {
    const [sha, date, subject] = line.split("\0");
    const approval = approvalDetails(subject);
    const undone = /^Revert "(.+)"$/u.exec(subject);
    if (approval) history.push({ type: "approval", date, chapter: approval.chapter, note: approval.note, id: sha.slice(0, 7) });
    else if (undone && approvalDetails(undone[1])) {
      const details = approvalDetails(undone[1]);
      history.push({ type: "undo", date, chapter: details.chapter, note: details.note, id: sha.slice(0, 7) });
    }
  }
  const rejectedRoot = join(root, ".weaver", "rejected");
  if (existsSync(rejectedRoot)) {
    for (const entry of readdirSync(rejectedRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const manifestPath = join(rejectedRoot, entry.name, "manifest.json");
      if (!existsSync(manifestPath)) continue;
      try {
        const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
        history.push({
          type: "rejection",
          date: manifest.created_at || entry.name,
          chapter: manifest.chapter,
          note: `Rejected text saved in .weaver/rejected/${entry.name}`,
          id: entry.name.slice(-7)
        });
      } catch {
        // A damaged rejection record should not hide the Git approval history.
      }
    }
  }
  return history.sort((a, b) => String(b.date).localeCompare(String(a.date)));
}
