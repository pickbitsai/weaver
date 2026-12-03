#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Mark Pickering and PICKBITS LLC. Part of PickBits Weaver.
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { runDoctor } from "../engine/doctor.mjs";
import { initializeProject } from "../engine/init.mjs";
import { loadScenes, manuscriptHash } from "../engine/manuscript.mjs";
import { readProject } from "../engine/project.mjs";
import { buildRelease, runQualityChecks } from "../engine/release.mjs";
import { DEFAULT_CHAPTER_PATTERN, importBook } from "../engine/import.mjs";
import { exportBook } from "../engine/export.mjs";
import { acceptNarrativeState, bootstrapState, buildFactsLedger, buildGroundingPacket, buildStatePacket, narrativeStateStatus, readPacket, submitStatePacket } from "../engine/state.mjs";
import { GENERATOR } from "../engine/identity.mjs";
import { installHooks, runHook } from "../engine/hooks.mjs";
import { runRules } from "../engine/rules.mjs";
import { approveChapter, approvalHistory, describePendingChanges, pendingChanges, recordImportBaseline, rejectChapter, undoApproval } from "../engine/changes.mjs";
import { seedCharacters } from "../engine/characters.mjs";
import { buildVoiceProfiles, runVoiceCheck } from "../engine/voice.mjs";
import { collectFindings } from "../engine/findings.mjs";
import { runReview, submitReviewPacket } from "../engine/review.mjs";
import { reviewerWarnings } from "../engine/reviewers.mjs";
import { rulingStatuses, saveRuling } from "../engine/rulings.mjs";
import { startStudio } from "../engine/studio.mjs";
import { authorCommandRefusal, sealBookSettings, AI_HOST_ENV } from "../engine/guard.mjs";
import { setupBackup, backupNow, backupStatus, formatBackupStatus } from "../engine/backup.mjs";
import { acceptProposal, rejectProposal, listProposals, repairChapter, submitRepairPacket, proposalSummary } from "../engine/repair.mjs";
import { runBook } from "../engine/run.mjs";
import { savedAnswerNote } from "../engine/packets.mjs";
import { withHost } from "../engine/host.mjs";
import { writeReport } from "../engine/report.mjs";
import { importPicksFile, picksSummary } from "../engine/picks.mjs";

const argv = process.argv.slice(2);
const command = argv.shift() || "help";

function option(name, fallback = null) {
  const equals = argv.find((arg) => arg.startsWith(`${name}=`));
  if (equals) return equals.slice(name.length + 1);
  const index = argv.indexOf(name);
  return index >= 0 ? argv[index + 1] : fallback;
}

function positional(index = 0) {
  const values = argv.filter((arg, current) => {
    if (arg.startsWith("--")) return false;
    if (current > 0 && argv[current - 1].startsWith("--") && !argv[current - 1].includes("=")) return false;
    return true;
  });
  return values[index];
}

function projectContext() {
  const root = resolve(option("--root", process.cwd()));
  return { root, project: withHost(readProject(root), option("--host")) };
}

function print(value) {
  process.stdout.write(`${typeof value === "string" ? value : JSON.stringify(value, null, 2)}\n`);
}

function pendingSummary(report) {
  if (!report.pending) return "No scene changes are waiting for approval.";
  return report.chapters.map((chapter) => {
    const findingLabel = `${chapter.blocking} blocking style finding${chapter.blocking === 1 ? "" : "s"}`;
    return `Chapter ${chapter.chapter}: ${chapter.scenes_changed} scene${chapter.scenes_changed === 1 ? "" : "s"} changed, +${chapter.words_added} / −${chapter.words_removed} words, ${findingLabel}, ${chapter.queued_judgments || 0} queued judgment(s)`;
  }).join("\n");
}

function importedPovNames(root, project) {
  const names = [];
  const sourcePov = project.source_book?.pov;
  if (typeof sourcePov === "string") names.push(sourcePov);
  if (Array.isArray(sourcePov)) names.push(...sourcePov);
  const scenesRoot = resolve(root, project.source_root);
  function walk(directory) {
    if (!existsSync(directory)) return;
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = resolve(directory, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile() && entry.name === "scene.md") {
        const pov = readFileSync(path, "utf8").match(/^\*\*POV:\*\*\s*(.+?)\s*$/mu)?.[1];
        if (pov) names.push(pov);
      }
    }
  }
  walk(scenesRoot);
  return names;
}

function voiceFindingText(finding) {
  const evidence = finding.evidence.map((line) => `  - ${line.text} [${line.scene_id}, paragraph ${line.paragraph}]`).join("\n");
  const sounds = finding.maybe_sounds_like
    ? `\n  Maybe sounds like ${finding.maybe_sounds_like.character}:\n${finding.maybe_sounds_like.evidence.map((line) => `  - ${line.text} [${line.scene_id}, paragraph ${line.paragraph}]`).join("\n")}`
    : "";
  const reasons = finding.reasons?.length ? `\n  Reasons:\n${finding.reasons.map((reason) => `  - ${reason}`).join("\n")}` : "";
  return `voice warn: ${finding.scene_id}, paragraph ${finding.paragraph}, ${finding.speaker}: ${finding.reason}${reasons}\n  Line: ${finding.line}\n  Typical lines:\n${evidence}${sounds}`;
}

function importOmissionsSummary(notImported = {}) {
  const comments = Number(notImported.comments || 0);
  const footnotes = Number(notImported.footnotes || 0) + Number(notImported.endnotes || 0);
  const plural = (count, singular) => `${count} ${singular}${count === 1 ? "" : "s"}`;
  return `Not imported: ${plural(comments, "comment")}, ${plural(footnotes, "footnote")}.`;
}

function doctorReport(root) {
  return runDoctor({ bookRoot: root });
}

function warnAboutDoctor(root) {
  const report = doctorReport(root);
  for (const finding of report.blocking) {
    process.stderr.write(`Warning: ${finding.problem}. ${finding.why} ${finding.fix}\n`);
  }
}

function refuseIfDoctorBlocks(root, command, { allowHookInstall = false, allowSeal = false } = {}) {
  const report = doctorReport(root);
  const blocking = report.blocking.filter((finding) => !(allowHookInstall && ["hooks-installed", "guardrails-installed"].includes(finding.id))
    && !(allowSeal && finding.id === "book-settings-sealed"));
  if (!blocking.length) return false;
  const [first, ...rest] = blocking;
  print({
    error: first.problem,
    command,
    why: first.why,
    fix: first.fix,
    other_blocking: rest.map((finding) => finding.problem)
  });
  return true;
}

try {
  const root = resolve(option("--root", process.cwd()));
  const picksAction = command === "picks" ? positional() : null;
  const authorCommand = command === "picks" ? `picks ${picksAction}`
    : ["guard", "backup"].includes(command) ? `${command} ${argv[0]}` : command;
  const refusal = authorCommandRefusal(authorCommand);
  if (refusal) {
    if (argv.includes("--json")) print(refusal);
    else print(`error: ${refusal.error}\nwhy: ${refusal.why}\nfix: ${refusal.fix}`);
    process.exitCode = 1;
  } else if (command === "doctor") {
    const report = doctorReport(root);
    if (argv.includes("--json")) print(report);
    else {
      print(report.generator);
      for (const check of report.checks) {
        const symbol = check.status === "blocking" ? "✗" : check.status === "warning" ? "!" : "✓";
        print(`${symbol} ${check.title}`);
        for (const finding of check.findings) {
          if (check.status !== "pass") {
            print(`  ${finding.problem}`);
            print(`  Why: ${finding.why}`);
            print(`  Fix: ${finding.fix}`);
            if (finding.paths?.length) print(`  Files: ${finding.paths.join(", ")}`);
          }
        }
      }
    }
    if (!report.ok) process.exitCode = 1;
  } else if (command === "init") {
    const target = positional();
    if (!target) throw new Error("usage: weaver init <directory> [--id book-id] [--title \"Book Title\"]");
    const destination = initializeProject(target, {
      projectId: option("--id", "untitled-book"),
      title: option("--title", "Untitled Book"),
      empty: argv.includes("--empty")
    });
    print(destination);
    const gitCheck = doctorReport(destination).checks.find((check) => check.id === "git-available");
    if (gitCheck?.status === "blocking") {
      process.stderr.write("Git is required before Weaver can approve state or create a release.\n");
    }
  } else if (command === "status") {
    warnAboutDoctor(root);
    const { project } = projectContext();
    const scenes = loadScenes(root, project);
    const state = narrativeStateStatus(root, project);
    print({
      project_id: project.project_id,
      title: project.title,
      scenes: scenes.length,
      chapters: new Set(scenes.map((scene) => scene.chapter)).size,
      words: scenes.reduce((sum, scene) => sum + scene.words, 0),
      manuscript_sha256: manuscriptHash(scenes),
      narrative_state: {
        current: state.current,
        stale: state.stale,
        first_stale: state.first_stale
      }
    });
  } else if (command === "studio") {
    const suppliedPort = option("--port");
    if (suppliedPort !== null && (!/^\d+$/u.test(suppliedPort) || Number(suppliedPort) > 65535)) throw new Error("usage: weaver studio [--root directory] [--port N]");
    const server = await startStudio({ root, port: suppliedPort === null ? null : Number(suppliedPort) });
    print(`Weaver Studio is ready at http://127.0.0.1:${server.address().port}/`);
  } else if (command === "report") {
    const out = option("--out");
    if (!out) throw new Error("usage: weaver report --out <file.html> [--chapters 1-5] [--sections summary,findings,proposals,canon,state,rules] [--root directory] [--json]");
    const chapters = option("--chapters"), sections = option("--sections");
    const result = writeReport(root, out, { chapters: chapters === undefined ? "" : chapters, sections: sections === undefined ? "" : sections });
    for (const warning of result.warnings) process.stderr.write(`Warning: ${warning}\n`);
    for (const finding of result.doctor.blocking || []) process.stderr.write(`Warning: ${finding.problem}. ${finding.why} ${finding.fix}\n`);
    if (argv.includes("--json")) print({ out: result.out, bytes: result.bytes, chapters: result.chapters, sections: result.sections, warnings: result.warnings });
    else print(`Report saved: ${result.out} (${(result.bytes / 1024).toFixed(1)} KB)\nIt contains manuscript excerpts. Share it only with people you trust.`);
  } else if (command === "check") {
    warnAboutDoctor(root);
    const { project } = projectContext();
    const checks = runQualityChecks(root, project);
    const report = {
      ok: checks.ok,
      issues: checks.issues,
      warnings: reviewerWarnings(root),
      scenes: checks.scenes.length,
      words: checks.scenes.reduce((sum, scene) => sum + scene.words, 0),
      critical_path: checks.criticalPath,
      unapproved_high_similarity_duplicates: checks.unapprovedDuplicates,
        narrative_state: checks.state,
        rules: { blocking: checks.rules.blocking, warnings: checks.rules.warnings },
        voices: { warnings: checks.voices.warnings, stale_profiles: checks.voices.stale_profiles }
    };
    report.allowed_blocking = checks.allowed_blocking;
    if (checks.allowed_blocking.length) report.blocking_finding_audit = `${checks.allowed_blocking.length} blocking finding(s) allowed by author rulings: ${checks.allowed_blocking.join(", ")}`;
    print(report);
    if (!checks.ok) process.exitCode = 1;
  } else if (command === "rules") {
    warnAboutDoctor(root);
    const { project } = projectContext();
    const selectedScene = option("--scene");
    const result = runRules(root, project, { sceneIds: selectedScene ? [selectedScene] : null });
    if (argv.includes("--json")) print(result);
    else if (!result.findings.length) print("No style rule findings.");
    else {
      let currentScene = null;
      let currentRule = null;
      for (const finding of result.findings) {
        if (finding.scene_id !== currentScene) {
          currentScene = finding.scene_id;
          currentRule = null;
          print(`Scene ${finding.scene_id}`);
        }
        if (finding.rule_id !== currentRule) {
          currentRule = finding.rule_id;
          print(`  ${finding.rule_id}`);
        }
        print(`    ${finding.severity}: paragraph ${finding.paragraph}: ${finding.excerpt} — ${finding.message}`);
      }
      print(`\n${result.blocking} blocking, ${result.warnings} warning(s); ${result.rules_checked} rule(s) checked.`);
    }
    if (result.blocking) process.exitCode = 1;
  } else if (command === "changes") {
    const { project } = projectContext();
    const report = describePendingChanges(root, project);
    const judgments = collectFindings(root, project);
    for (const entry of report.chapters) entry.queued_judgments = judgments.chapters.find((item) => item.chapter === entry.chapter)?.counts.queued_judgments || 0;
    if (argv.includes("--json")) print(report);
    else print(pendingSummary(report));
  } else if (command === "approve") {
    if (refuseIfDoctorBlocks(root, command)) process.exitCode = 1;
    else {
      const { project } = projectContext();
      const chapterOption = option("--chapter");
      const result = approveChapter(root, project, chapterOption == null ? null : Number(chapterOption), option("--note", ""));
      print(`Approval ${result.id}: Chapter ${result.chapter} approved.`);
      if (result.allowed_blocking.length) print(`${result.allowed_blocking.length} blocking finding(s) allowed by author rulings: ${result.allowed_blocking.join(", ")}`);
    }
  } else if (command === "reject") {
    if (refuseIfDoctorBlocks(root, command)) process.exitCode = 1;
    else {
      const { project } = projectContext();
      const chapterOption = option("--chapter");
      const result = rejectChapter(root, project, chapterOption == null ? null : Number(chapterOption));
      print(`Rejected Chapter ${result.chapter}. The rejected text was saved in ${result.path}.`);
    }
  } else if (command === "undo") {
    if (refuseIfDoctorBlocks(root, command)) process.exitCode = 1;
    else {
      const result = undoApproval(root);
      print(`Undo ${result.id}: the most recent approval was reversed.`);
    }
  } else if (command === "history") {
    const history = approvalHistory(root);
    if (argv.includes("--json")) print(history);
    else if (!history.length) print("No approvals or undos yet.");
    else print(history.map((entry) => `${entry.date} Chapter ${entry.chapter}: ${entry.note || "(no note)"} (${entry.type === "approval" ? "Approval" : entry.type === "undo" ? "Undo" : "Rejection"} ${entry.id})`).join("\n"));
  } else if (command === "hooks" && positional() === "install") {
    if (refuseIfDoctorBlocks(root, command, { allowHookInstall: true })) process.exitCode = 1;
    else {
      const result = installHooks(root, { host: option("--host", "both"), userRules: argv.includes("--user-rules") });
      for (const item of result.hosts) print(`${item.changed ? (item.created ? "Created" : "Updated") : "Already installed"} ${item.path}`);
      if (result.hosts.some((item) => item.host === "codex")) print("In Codex, trust this book folder, then open /hooks and review and trust the Weaver hooks. Restart Codex to load the command rules.");
    }
  } else if (command === "guard" && argv[0] === "seal") {
    if (refuseIfDoctorBlocks(root, authorCommand, { allowSeal: true })) process.exitCode = 1;
    else {
      const { project } = projectContext();
      const result = sealBookSettings(root, project);
      print(argv.includes("--json") ? result : "Book settings sealed and saved in the author's history.");
    }
  } else if (command === "hook" && ["pre", "post", "shell"].includes(positional())) {
    // Hook processes are intentionally fail-open: malformed input and broken books never stop an edit.
    try {
      const payload = JSON.parse(readFileSync(0, "utf8"));
      const output = runHook(positional(), payload);
      if (output) print(output);
    } catch {
      // A broken guard must never stop an author's edit.
    }
  } else if (command === "state:status") {
    warnAboutDoctor(root);
    const { project } = projectContext();
    print(narrativeStateStatus(root, project));
  } else if (command === "state" && positional() === "bootstrap") {
    if (refuseIfDoctorBlocks(root, command)) process.exitCode = 1;
    else {
      const { project } = projectContext();
      await bootstrapState(root, project, { through: option("--through"), run: argv.includes("--run") });
    }
  } else if (command === "packet" && positional() === "state") {
    if (refuseIfDoctorBlocks(root, command)) process.exitCode = 1;
    else {
      const { project } = projectContext();
      const sceneId = option("--scene");
      if (!sceneId) throw new Error("usage: weaver packet state --scene <scene-id> [--root directory]");
      const packet = buildStatePacket(root, project, sceneId);
      print(`Packet ${packet.id}\n\n${packet.prompt}`);
    }
  } else if (command === "submit") {
    if (refuseIfDoctorBlocks(root, command)) process.exitCode = 1;
    else {
      const packetId = positional();
      const answerPath = option("--file");
      if (!packetId || !answerPath) throw new Error("usage: weaver submit <packet-id> --file <answer> [--root directory]");
      const { project } = projectContext();
      const packet = readPacket(root, packetId);
      const answer = readFileSync(resolve(answerPath), "utf8");
      const options = { answerPath: resolve(answerPath) };
      const result = packet.kind === "REPAIR"
        ? await submitRepairPacket(root, project, packet, answer, options)
        : packet.kind === "REVIEW"
        ? await submitReviewPacket(root, project, packet, answer, options)
        : await submitStatePacket(root, project, packetId, answer, options);
      if (!result.ok) {
        const file = result.answer_file || result.record?.answer_file;
        print(`Packet ${packetId}: answer invalid after repair: ${result.errors[0]}${savedAnswerNote(root, file)}`);
        process.exitCode = 1;
      } else if (packet.kind === "REPAIR") print(proposalSummary(result.record, root));
      else if (packet.kind === "REVIEW") {
        print(`Chapter ${result.record.chapter} ${result.record.lens}: recorded (${result.record.findings.length} findings, ${result.record.dropped_findings} dropped)`);
        for (const warning of result.record.warnings || []) print(`Chapter ${result.record.chapter} ${result.record.lens}: warning: ${warning}`);
      }
      else print(`Scene ${result.scene_id}: recorded (${result.facts} facts)`);
    }
  } else if (command === "review") {
    if (refuseIfDoctorBlocks(root, command)) process.exitCode = 1;
    else {
      const { project } = projectContext();
      const chapter = Number(option("--chapter"));
      if (!Number.isInteger(chapter) || chapter < 1) throw new Error("usage: weaver review --chapter N [--lenses id,id] [--run]");
      const lenses = option("--lenses")?.split(",").map((item) => item.trim()) || undefined;
      await runReview(root, project, { chapter, lenses, run: argv.includes("--run") });
    }
  } else if (command === "repair") {
    if (refuseIfDoctorBlocks(root, command)) process.exitCode = 1;
    else {
      const { project } = projectContext();
      const result = await repairChapter(root, project, { chapter: Number(option("--chapter")), run: argv.includes("--run"), note: option("--note", ""), ...(argv.includes("--json") ? { onProgress: () => {} } : {}) });
      if (argv.includes("--json")) print(result);
      if (result.status === "failed") process.exitCode = 1;
    }
  } else if (command === "picks") {
    const file = positional(1);
    const dryRun = picksAction === "check";
    const ready = argv.includes("--ready");
    if (!file || (!dryRun && (picksAction !== "import" || ready))) throw new Error("usage: weaver picks check <file> [--ready] [--json] [--root directory]\n       weaver picks import <file> [--note text] [--json] [--root directory]");
    if (!dryRun && refuseIfDoctorBlocks(root, command)) process.exitCode = 1;
    else {
      const { project } = projectContext();
      const result = importPicksFile(root, project, file, {
        note: option("--note", ""), dryRun, ready,
        onProgress: ({ chapter, index, total }) => {
          if (chapter !== undefined) process.stderr.write(`Checking chapter ${chapter} (${index} of ${total})…\n`);
        }
      });
      print(argv.includes("--json") ? result : picksSummary(result));
    }
  } else if (command === "proposals") {
    const { project } = projectContext();
    const records = listProposals(root, project);
    print(argv.includes("--json") ? records : records.map((record) => proposalSummary(record, root)).join("\n") || "No proposals yet.");
  } else if (command === "proposal") {
    if (refuseIfDoctorBlocks(root, command)) process.exitCode = 1;
    else {
      const { project } = projectContext();
      const chapter = Number(option("--chapter"));
      if (positional() === "accept") {
        const result = acceptProposal(root, project, chapter, { edits: option("--edits")?.split(",").map(Number) ?? null, note: option("--note", "") });
        print(`Approval ${result.id}: ${result.message}`);
      } else if (positional() === "reject") {
        const result = rejectProposal(root, chapter, option("--note", ""));
        print(`Chapter ${chapter}: rejected proposal saved in ${result.path}`);
      } else throw new Error("usage: weaver proposal accept|reject --chapter N [--edits 1,3] [--note text]");
    }
  } else if (command === "run") {
    if (!argv.includes("--book")) throw new Error("usage: weaver run --book [--through-chapter N] [--run] [--json]");
    if (refuseIfDoctorBlocks(root, command)) process.exitCode = 1;
    else {
      const { project } = projectContext();
      const result = await runBook(root, project, { throughChapter: option("--through-chapter"), run: argv.includes("--run"), ...(argv.includes("--json") ? { onProgress: () => {} } : {}) });
      print(argv.includes("--json") ? result : `Book run finished: ${result.summary.chapters_checked} chapters checked, ${result.summary.scenes_recorded} scenes recorded, ${result.summary.reviews_run} reviews run, ${result.summary.proposals_ready} proposals ready, ${result.summary.no_usable_edits.length} with no usable edits, ${result.summary.proposals_declined} declined, ${result.summary.nothing_to_repair} with nothing to repair, ${result.summary.failures.length} failures, ${result.summary.total_seconds.toFixed(1)} seconds.\nRun record: ${result.path}`);
      if (!argv.includes("--json")) for (const proposal of result.summary.no_usable_edits) print(proposalSummary({ ...proposal, edits: [], declined: [] }));
      if (result.summary.failures.length) {
        if (!argv.includes("--json")) for (const failure of result.summary.failures) print(`${failure.unit}: ${failure.error}${savedAnswerNote(root, failure.answer_file)}`);
        process.exitCode = 1;
      }
    }
  } else if (command === "findings") {
    const { project } = projectContext();
    const chapter = option("--chapter");
    const result = collectFindings(root, project, { chapter: chapter === null ? null : Number(chapter), all: argv.includes("--all"), toFix: argv.includes("--to-fix") });
    if (argv.includes("--json")) print(result);
    else {
      for (const entry of result.chapters) {
        const counts = entry.counts;
        print(`Chapter ${entry.chapter}: ${counts.definite_contradictions} definite contradiction(s), ${counts.style_breaks} style break(s), ${counts.critic_issues} critic issue(s), ${entry.note_count} notes (see --all)`);
        for (const [id, count] of Object.entries(counts.book_reviewers)) print(`  ${id}: ${count} issue(s)`);
        for (const lens of entry.stale_reviews) print(`  ${lens} review out of date, run weaver review --chapter ${entry.chapter}`);
        for (const item of entry.findings) print(`  ${item.id} ${item.source}, ${item.scene_id} paragraph ${item.paragraph}: ${item.quote}\n    ${item.issue}\n    Suggested repair: ${item.repair}${item.ruling ? `\n    ${item.ruling}` : ""}`);
        if (argv.includes("--all")) for (const item of entry.notes) print(`  note ${item.id} ${item.source}, ${item.scene_id} paragraph ${item.paragraph}: ${item.issue}`);
      }
    }
  } else if (command === "rule") {
    if (refuseIfDoctorBlocks(root, command)) process.exitCode = 1;
    else {
      const { project } = projectContext();
      const id = positional();
      const decision = option("--decision");
      if (!id || !decision) throw new Error("usage: weaver rule <finding-id> --decision fix|allow|intended [--note text]");
      const collected = collectFindings(root, project, { all: true });
      const finding = [...collected.findings, ...collected.notes].find((item) => item.id === id);
      if (!finding) throw new Error(`unknown finding id: ${id}`);
      const entry = saveRuling(root, project, finding, decision, option("--note", ""));
      print(`Ruling ${entry.decision} ${entry.finding_id} saved.`);
    }
  } else if (command === "rulings") {
    const { project } = projectContext();
    const active = collectFindings(root, project, { all: true });
    const result = rulingStatuses(root, project, [...active.findings, ...active.notes]);
    if (argv.includes("--json")) print(result);
    else if (!result.length) print("No author rulings.");
    else for (const item of result) print(`${item.finding_id} ${item.decision}: ${item.status}${item.note ? ` — ${item.note}` : ""}`);
  } else if (command === "facts" && positional() === "build") {
    if (refuseIfDoctorBlocks(root, command)) process.exitCode = 1;
    else {
      const { project } = projectContext();
      const ledger = buildFactsLedger(root, project);
      print(`Facts ledger built: ${Object.keys(ledger.subjects).length} subject(s).`);
    }
  } else if (command === "state:accept") {
    if (refuseIfDoctorBlocks(root, command)) process.exitCode = 1;
    else {
      const { project } = projectContext();
      print(acceptNarrativeState(root, project, option("--through")));
    }
  } else if (command === "grounding") {
    const sceneId = positional();
    if (!sceneId) throw new Error("usage: weaver grounding <scene-id> [--root directory] [--output file]");
    const output = option("--output");
    if (output && refuseIfDoctorBlocks(root, "grounding --output")) process.exitCode = 1;
    else {
      if (!output) warnAboutDoctor(root);
      const { project } = projectContext();
      const packet = buildGroundingPacket(root, project, sceneId);
      if (output) {
        const path = resolve(root, output);
        if (existsSync(path)) throw new Error(`refusing to overwrite grounding packet: ${path}`);
        writeFileSync(path, packet);
        print(path);
      } else print(packet);
    }
  } else if (command === "release") {
    const releaseId = option("--id");
    if (refuseIfDoctorBlocks(root, command)) process.exitCode = 1;
    else {
      const { project } = projectContext();
      if (!releaseId) throw new Error("usage: weaver release --id beta-01 [--root directory] [--force]");
      print(buildRelease(root, project, releaseId, { force: argv.includes("--force") }));
    }
  } else if (command === "import") {
    const source = positional();
    if (!source) throw new Error("usage: weaver import <source> [--root directory] [--pov title|none] [--chapter-pattern regex]");
    if (refuseIfDoctorBlocks(root, command)) process.exitCode = 1;
    else {
      const { project } = projectContext();
      const result = importBook(root, project, source, {
        povRule: option("--pov", "title"),
        chapterPattern: option("--chapter-pattern", DEFAULT_CHAPTER_PATTERN)
      });
      const baseline = recordImportBaseline(root, result.project, result.record, result.importPath);
      if (argv.includes("--json")) print({ ...result.record, baseline });
      else {
        print(`Imported ${result.record.totals.chapters} chapter(s), ${result.record.totals.scenes} scene(s), ${result.record.totals.words} word(s).`);
        print(importOmissionsSummary(result.record.not_imported));
        for (const chapter of result.record.chapters) print(`Chapter ${chapter.number}: ${chapter.title || "(untitled)"} — POV ${chapter.pov || "(none)"}`);
        print(`Saved your original as the starting point (Approval ${baseline.id}). Repairs are reviewed against it, one chapter at a time.`);
      }
    }
  } else if (command === "export") {
    if (refuseIfDoctorBlocks(root, command)) process.exitCode = 1;
    else {
      const { project } = projectContext();
      print(exportBook(root, project, option("--format"), option("--out")));
    }
  } else if (command === "characters" && positional() === "seed") {
    if (refuseIfDoctorBlocks(root, command)) process.exitCode = 1;
    else {
      const { project } = projectContext();
      const result = seedCharacters(root, importedPovNames(root, project));
      if (argv.includes("--json")) print(result);
      else print(result.added.length
        ? `Added ${result.added.length} character entr${result.added.length === 1 ? "y" : "ies"} to ${result.path}.`
        : `No new POV characters found; registry unchanged at ${result.path}.`);
    }
  } else if (command === "voices" && positional() === "build") {
    if (refuseIfDoctorBlocks(root, command)) process.exitCode = 1;
    else {
      const { project } = projectContext();
      const result = buildVoiceProfiles(root, project);
      if (argv.includes("--json")) print(result);
      else print(`Built ${result.profiles.length} voice profile(s) from manuscript ${result.manuscript_sha256}.`);
    }
  } else if (command === "voices" && positional() === "check") {
    const { project } = projectContext();
    const selectedScene = option("--scene");
    const pending = argv.includes("--pending") ? pendingChanges(root, project) : null;
    const result = runVoiceCheck(root, project, {
      sceneIds: selectedScene ? [selectedScene] : null,
      pendingScenes: pending?.scenes || null
    });
    if (argv.includes("--json")) print(result);
    else {
      for (const name of result.stale_profiles) print(`Warning: voice profiles are out of date, run weaver voices build (${name}).`);
      for (const note of result.notes) print(`Note: ${note.scene_id}, paragraph ${note.paragraph}, ${note.speaker}: ${note.message}`);
      if (!result.findings.length && !result.notes.length) print("No voice warnings.");
      for (const finding of result.findings) print(voiceFindingText(finding));
      print(`\n${result.warnings} voice warning(s).`);
    }
  } else if (command === "backup" && argv[0] === "setup") {
    const remote = option("--remote");
    if (!remote) throw new Error("usage: weaver backup setup --remote <git-url> [--root directory]");
    if (!existsSync(resolve(root, "project.json"))) throw new Error("This folder isn't a Weaver book (there's no project.json in it), so Weaver didn't set up a backup. Run the command in your book folder, or add --root <your book folder>.");
    const result = setupBackup(root, { remote });
    if (argv.includes("--json")) print(result);
    else print(result.ok ? `Backup set up: your book's history is now copied to ${result.remote_url}. Weaver backs it up after every author decision.`
      : `The backup address is saved, but the first backup didn't go through: ${result.attempt.error}\nFix: ${result.attempt.fix}`);
    if (!result.ok) process.exitCode = 1;
  } else if (command === "backup" && argv[0] === "status") {
    const status = backupStatus(root);
    print(argv.includes("--json") ? status : formatBackupStatus(status));
  } else if (command === "backup" && argv[0] === "now") {
    const interactive = Boolean(process.stdin.isTTY) && !AI_HOST_ENV.some((name) => Object.keys(process.env).some((key) => key.toUpperCase() === name && process.env[key] !== undefined));
    const result = backupNow(root, { interactive });
    if (argv.includes("--json")) print(result);
    else print(result.ok ? `Backed up: commit ${result.attempt.commit.slice(0, 7)} on ${result.attempt.branch} is in your backup.`
      : `Backup failed: ${result.attempt?.error || result.error}\nFix: ${result.attempt?.fix || result.fix}`);
    if (!result.ok) process.exitCode = 1;
  } else if (command === "backup") {
    throw new Error("usage: weaver backup setup --remote <git-url> | weaver backup status [--json] | weaver backup now [--json]. Put setup, status or now right after `weaver backup`.");
  } else if (command === "version" || command === "--version") {
    print(GENERATOR);
  } else if (command === "help") {
    warnAboutDoctor(root);
    print(`${GENERATOR}: provenance-aware book pipeline

Usage:
  weaver init <directory> [--id book-id] [--title "Book Title"] [--empty]
  weaver doctor [--root directory] [--json]
  weaver studio [--root directory] [--port N]
  weaver report --out <file.html> [--chapters 1-5] [--sections summary,findings,proposals,canon,state,rules] [--root directory] [--json]
  weaver status [--root directory]
  weaver check [--root directory]
  weaver rules [--root directory] [--scene scene-id] [--json]
  weaver characters seed [--root directory] [--json]
  weaver voices build [--root directory] [--json]
  weaver voices check [--scene scene-id | --pending] [--root directory] [--json]
  weaver review --chapter N [--lenses id,id] [--run] [--root directory]
  weaver repair --chapter N [--run] [--note text]
  weaver proposals [--json]
  weaver proposal accept|reject --chapter N [--edits 1,3] [--note text]
  weaver picks check <file> [--ready] [--json] [--root directory]
  weaver picks import <file> [--note text] [--json] [--root directory]
  weaver run --book [--through-chapter N] [--run] [--json]
  weaver findings [--chapter N] [--all] [--to-fix] [--json] [--root directory]
  weaver rule <finding-id> --decision fix|allow|intended [--note text] [--root directory]
  weaver rulings [--json] [--root directory]
  weaver changes [--root directory] [--json]
  weaver approve [--chapter number] [--note "text"] [--root directory]
  weaver reject [--chapter number] [--root directory]
  weaver undo [--root directory]
  weaver history [--root directory] [--json]
  weaver backup setup --remote <git-url> [--root directory] [--json]
  weaver backup status [--root directory] [--json]
  weaver backup now [--root directory] [--json]
  # Packet commands accept --host claude|codex (run, review, repair, state bootstrap).
  weaver hooks install [--host claude|codex|both] [--user-rules] [--root directory]
  weaver guard seal [--root directory] [--json]
  weaver state:status [--root directory]
  weaver state bootstrap [--through scene-id] [--run] [--root directory]
  weaver state:accept [--root directory] [--through scene-id]
  weaver packet state --scene scene-id [--root directory]
  weaver submit packet-id --file answer [--root directory]
  weaver facts build [--root directory]
  weaver grounding <scene-id> [--root directory] [--output file]
  weaver release --id beta-01 [--root directory] [--force]
  weaver import <source> [--root directory] [--pov title|none] [--chapter-pattern regex] [--json]
  weaver export --format md|docx --out <file> [--root directory]`);
  } else {
    print(`${GENERATOR}: provenance-aware book pipeline

Usage:
  weaver init <directory> [--id book-id] [--title "Book Title"] [--empty]
  weaver doctor [--root directory] [--json]
  weaver studio [--root directory] [--port N]
  weaver report --out <file.html> [--chapters 1-5] [--sections summary,findings,proposals,canon,state,rules] [--root directory] [--json]
  weaver status [--root directory]
  weaver check [--root directory]
  weaver rules [--root directory] [--scene scene-id] [--json]
  weaver characters seed [--root directory] [--json]
  weaver voices build [--root directory] [--json]
  weaver voices check [--scene scene-id | --pending] [--root directory] [--json]
  weaver review --chapter N [--lenses id,id] [--run] [--root directory]
  weaver repair --chapter N [--run] [--note text]
  weaver proposals [--json]
  weaver proposal accept|reject --chapter N [--edits 1,3] [--note text]
  weaver picks check <file> [--ready] [--json] [--root directory]
  weaver picks import <file> [--note text] [--json] [--root directory]
  weaver run --book [--through-chapter N] [--run] [--json]
  weaver findings [--chapter N] [--all] [--to-fix] [--json] [--root directory]
  weaver rule <finding-id> --decision fix|allow|intended [--note text] [--root directory]
  weaver rulings [--json] [--root directory]
  weaver changes [--root directory] [--json]
  weaver approve [--chapter number] [--note "text"] [--root directory]
  weaver reject [--chapter number] [--root directory]
  weaver undo [--root directory]
  weaver history [--root directory] [--json]
  weaver backup setup --remote <git-url> [--root directory] [--json]
  weaver backup status [--root directory] [--json]
  weaver backup now [--root directory] [--json]
  # Packet commands accept --host claude|codex (run, review, repair, state bootstrap).
  weaver hooks install [--host claude|codex|both] [--user-rules] [--root directory]
  weaver guard seal [--root directory] [--json]
  weaver state:status [--root directory]
  weaver state bootstrap [--through scene-id] [--run] [--root directory]
  weaver state:accept [--root directory] [--through scene-id]
  weaver packet state --scene scene-id [--root directory]
  weaver submit packet-id --file answer [--root directory]
  weaver facts build [--root directory]
  weaver grounding <scene-id> [--root directory] [--output file]
  weaver release --id beta-01 [--root directory] [--force]
  weaver import <source> [--root directory] [--pov title|none] [--chapter-pattern regex] [--json]
  weaver export --format md|docx --out <file> [--root directory]`);
  }
} catch (error) {
  // Authors read this output: say what went wrong in plain words, never a stack trace.
  process.stderr.write(`${error.message || error}\n`);
  process.exitCode = 1;
}
