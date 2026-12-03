// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Mark Pickering and PICKBITS LLC. Part of PickBits Weaver.
import { createServer } from "node:http";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { approveChapter, approvalHistory, describePendingChanges, pendingChanges, rejectChapter, undoApproval } from "./changes.mjs";
import { loadCharacters, characterKebabCase } from "./characters.mjs";
import { runDoctor } from "./doctor.mjs";
import { GUARD_CHECK_IDS } from "./guard.mjs";
import { collectFindings } from "./findings.mjs";
import { GENERATOR } from "./identity.mjs";
import { bookGitPrefix } from "./git-paths.mjs";
import { loadScenes } from "./manuscript.mjs";
import { readJson, readProject } from "./project.mjs";
import { parseEscapedProse } from "./prose.mjs";
import { readRulings, saveRuling } from "./rulings.mjs";
import { archiveReadyPicks, picksSummary, readReadyPicks, validatePicks } from "./picks.mjs";
import { writeRecord } from "./records.mjs";
import { acceptNarrativeState, narrativeStateStatus, readFactsLedger, statePath } from "./state.mjs";
import { attributeDialogue } from "./voice.mjs";
import { loadRules, ruleScopeDescription } from "./rules.mjs";
import { acceptProposal, listProposals, rejectProposal } from "./repair.mjs";
import { latestBookRun } from "./run.mjs";
import { startBackgroundBackup, dropGitOverrides, backupNeeded, applyBackupGitEnv } from "./backup.mjs";

const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CLI = join(PACKAGE_ROOT, "scripts", "weaver.mjs");
const ASSETS = new Map([
  ["/studio.css", ["text/css; charset=utf-8", readFileSync(join(PACKAGE_ROOT, "studio", "studio.css"))]],
  ["/studio.js", ["text/javascript; charset=utf-8", readFileSync(join(PACKAGE_ROOT, "studio", "studio.js"))]]
]);
const NAV = [["/", "Home"], ["/book", "Book"], ["/characters", "Characters"], ["/places", "Places"], ["/threads", "Threads"], ["/findings", "Findings"], ["/proposals", "Proposals"], ["/rules", "Rules"], ["/changes", "Changes"], ["/history", "History"], ["/jobs", "Jobs"], ["/report.html", "Download report"]];
export const esc = (value) => String(value ?? "").replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#39;");
const chapterSlug = (number) => `chapter-${String(number).padStart(2, "0")}`;
const sceneSlug = (number) => `scene-${String(number).padStart(2, "0")}`;
const chapterHref = (number) => `/book/${chapterSlug(number)}`;
const sceneHref = (scene) => `${chapterHref(scene.chapter)}/${sceneSlug(scene.scene)}`;
const paragraphs = (prose) => prose.split(/\n\s*\n/u).filter((part) => part.trim());
const list = (items) => items.length ? `<ul>${items.map((item) => `<li>${item}</li>`).join("")}</ul>` : "<p>None yet.</p>";
export const localMessage = (message, root) => String(message || "Something went wrong.").replaceAll(root, "the book folder").replace(/[A-Za-z]:\\[^\s:]+/gu, "a local file");

function gitSubjects(root) {
  let scope;
  try { scope = bookGitPrefix(root) ? ["--", "."] : []; }
  catch { return []; }
  const result = spawnSync("git", ["-C", root, "log", "--reverse", "--format=%s", ...scope], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  return result.status === 0 ? result.stdout.split(/\r?\n/u).filter(Boolean) : [];
}

export function approvalProgress(root, scenes) {
  const subjects = gitSubjects(root);
  let baseline = -1;
  subjects.forEach((subject, index) => { if (/^(?:Import original manuscript|Initialize book)/u.test(subject)) baseline = index; });
  const approved = new Set();
  const approvals = new Map();
  for (const subject of subjects.slice(baseline + 1)) {
    const reverted = /^Revert "(.+)"$/u.exec(subject);
    const match = /^(?:Approve chapter |Repairs accepted, chapter )(\d+)(?::| |$)/u.exec(reverted ? reverted[1] : subject);
    if (match) {
      const chapter = Number(match[1]);
      const count = (approvals.get(chapter) || 0) + (reverted ? -1 : 1);
      approvals.set(chapter, count);
      if (count > 0) approved.add(chapter);
      else approved.delete(chapter);
    }
  }
  return { approved, total: new Set(scenes.map((scene) => scene.chapter)).size };
}

function proseHtml(value, characters) {
  const aliases = characters.flatMap((character) => [character.name, ...character.aliases].map((name) => ({ name, id: character.id })))
    .sort((a, b) => b.name.length - a.name.length);
  const output = [];
  for (const token of parseEscapedProse(value)) {
    const text = token.text;
    const pieces = [];
    let cursor = 0;
    const matches = [];
    for (const alias of aliases) {
      const pattern = new RegExp(`(?<![\\p{L}\\p{N}])${alias.name.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}(?![\\p{L}\\p{N}])`, "giu");
      for (const match of text.matchAll(pattern)) matches.push({ index: match.index, length: match[0].length, id: alias.id });
    }
    matches.sort((a, b) => a.index - b.index || b.length - a.length);
    for (const match of matches) {
      if (match.index < cursor) continue;
      pieces.push(esc(text.slice(cursor, match.index)));
      pieces.push(`<a href="/characters/${esc(match.id)}">${esc(text.slice(match.index, match.index + match.length))}</a>`);
      cursor = match.index + match.length;
    }
    pieces.push(esc(text.slice(cursor)));
    const html = pieces.join("").replaceAll("\n", "<br>");
    output.push(token.italic ? `<em>${html}</em>` : html);
  }
  return output.join("");
}

function sceneReader(scene, characters, findings) {
  return `<section aria-label="Scene ${esc(scene.id)}">${paragraphs(scene.prose).map((part, index) => {
    const relevant = findings.filter((item) => item.scene_id === scene.id && item.paragraph === index + 1);
    return `<p id="p${index + 1}" class="reader-paragraph"><span class="paragraph-number">¶${index + 1}</span> ${proseHtml(part, characters)}${relevant.length ? ` <a class="finding-marker" href="/findings#finding-${esc(relevant[0].id)}" aria-label="${relevant.length} open finding${relevant.length === 1 ? "" : "s"} on paragraph ${index + 1}">● ${relevant.length}</a>` : ""}</p>`;
  }).join("")}</section>`;
}

function statusChips(chapter, pending, findings, approved) {
  const chips = [];
  if (approved.has(chapter)) chips.push("approved");
  if (pending.chapters.some((item) => item.chapter === chapter)) chips.push("changes waiting");
  const queue = findings.chapters.find((item) => item.chapter === chapter);
  if (queue?.findings.length) chips.push("open findings");
  if (queue?.stale_reviews.length) chips.push("review out of date");
  return chips.map((chip) => `<span class="chip">${chip}</span>`).join(" ");
}

export function placeGroups(ledger) {
  const places = new Map();
  for (const [subject, facts] of Object.entries(ledger.subjects || {})) for (const fact of facts) {
    if (fact.kind !== "location") continue;
    const slug = characterKebabCase(String(fact.value).toLocaleLowerCase().replace(/\s+/gu, " ").trim());
    if (!places.has(slug)) places.set(slug, { value: fact.value, entries: [] });
    places.get(slug).entries.push({ ...fact, subject });
  }
  return places;
}

export function threadGroups(root, project, scenes) {
  const threads = new Map();
  for (const scene of scenes) {
    const path = statePath(root, project, scene.id);
    if (!existsSync(path)) continue;
    const text = readFileSync(path, "utf8");
    const section = text.match(/^## Active threads\s*\n([\s\S]*?)(?=^## |$(?![\s\S]))/mu)?.[1] || "";
    for (const line of section.split(/\r?\n/u)) {
      const bullet = /^\s*[-*]\s+(.+)$/u.exec(line);
      if (!bullet || /^\s*(?:none|no active threads|—|-)\s*\.?$/iu.test(bullet[1])) continue;
      const statusMatch = /^(added|advanced|resolved)\s*:\s*(.+)$/iu.exec(bullet[1]);
      const status = statusMatch ? statusMatch[1].toLocaleLowerCase() : "advanced";
      const value = (statusMatch ? statusMatch[2] : bullet[1]).trim();
      const slug = characterKebabCase(value.toLocaleLowerCase().replace(/\s+/gu, " "));
      if (!threads.has(slug)) threads.set(slug, { value, entries: [] });
      threads.get(slug).entries.push({ scene, status });
    }
  }
  return threads;
}

function findingCard(item, { note = false } = {}) {
  const quote = item.quote || item.excerpt || item.line || "";
  return `<article class="card" id="finding-${esc(item.id)}"><h4>${note ? "Note " : ""}${esc(item.id)} <span class="chip">${esc(item.reviewer_title || item.source)}</span></h4><p><a href="/book/${chapterSlug(Number(item.scene_id.split("-")[0]))}/${sceneSlug(Number(item.scene_id.split("-")[1]))}#p${esc(item.paragraph)}">Scene ${esc(item.scene_id)}, ¶${esc(item.paragraph)}</a></p><blockquote>${esc(quote)}</blockquote><p>${esc(item.issue)}</p><p><strong>Suggested repair:</strong> ${esc(item.repair)}</p>${item.ruling ? `<p class="notice">${esc(item.ruling)}</p>` : ""}${note ? "" : `<div class="actions"><button data-action="ruling" data-id="${esc(item.id)}" data-decision="fix">Fix this</button><button data-action="ruling" data-id="${esc(item.id)}" data-decision="intended">It's intended</button><button data-action="ruling" data-id="${esc(item.id)}" data-decision="allow">Allow</button></div>`}</article>`;
}

export function diffWords(before, after) {
  const a = before.match(/\s+|[^\s]+/gu) || [], b = after.match(/\s+|[^\s]+/gu) || [];
  const lengths = Array.from({ length: a.length + 1 }, () => new Uint32Array(b.length + 1));
  for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--) lengths[i][j] = a[i] === b[j] ? lengths[i + 1][j + 1] + 1 : Math.max(lengths[i + 1][j], lengths[i][j + 1]);
  const left = [], right = [];
  let i = 0, j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) { left.push(esc(a[i])); right.push(esc(b[j])); i++; j++; }
    else if (i < a.length && (j === b.length || lengths[i + 1][j] >= lengths[i][j + 1])) left.push(`<del>${esc(a[i++])}</del>`);
    else right.push(`<ins>${esc(b[j++])}</ins>`);
  }
  return { before: left.join(""), after: right.join("") };
}

function changedParagraphs(scene, styleFindings) {
  const before = paragraphs(scene.beforeProse), after = paragraphs(scene.afterProse);
  const rows = [];
  for (let index = 0; index < Math.max(before.length, after.length); index++) {
    if (before[index] === after[index]) continue;
    const diff = diffWords(before[index] || "", after[index] || "");
    const style = styleFindings.filter((item) => item.paragraph === index + 1);
    rows.push(`<div class="change-row"><h3>Scene ${esc(scene.id)}, ¶${index + 1}</h3><div class="columns"><div><strong>Approved text</strong><p>${diff.before}</p></div><div><strong>New text</strong><p>${diff.after}</p></div></div>${style.length ? list(style.map((item) => `${esc(item.source || item.rule_id)}: ${esc(item.issue || item.message)}`)) : ""}</div>`);
  }
  return rows.join("");
}

function picksPage(root, project) {
  let card = "";
  try {
    const ready = readReadyPicks(root)?.record;
    if (ready) {
      validatePicks(ready.picks, project);
      const { chapters_checked, picks_ready } = ready.summary;
      const chapters = `${chapters_checked} ${chapters_checked === 1 ? "chapter" : "chapters"}`;
      const picks = `${picks_ready} ${picks_ready === 1 ? "pick" : "picks"}`;
      // The studio runs on the author's computer, so its local time is the author's.
      const at = new Date(ready.checked_at), two = (n) => String(n).padStart(2, "0");
      const when = `${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())} ${two(at.getHours())}:${two(at.getMinutes())}`;
      card = `<section id="picks-ready"><h2>Ready to import</h2><p>${esc(ready.file_name)}, checked <time datetime="${esc(ready.checked_at)}">${esc(when)}</time>: ${esc(chapters)}, ${esc(picks)} ready.</p><button type="button" id="picks-ready-import" data-sha256="${esc(ready.sha256)}">Import these picks</button></section>`;
    }
  } catch { /* The author can still choose a file if the checked copy is unreadable. */ }
  const note = '<label for="picks-note">Author note (optional)</label><input id="picks-note" type="text" maxlength="1000">';
  return `<h1>Import picks</h1><p>Bring in choices you made in another writing tool. Weaver records the rulings and prepares chapter proposals for you to review and accept.</p>${card ? note + card : ""}<form id="picks-import"><label for="picks-file">${card ? "Or choose a different file" : "Picks file"}</label><input id="picks-file" type="file" accept=".json,application/json" required>${card ? "" : note}<div class="actions"><button type="submit">Import picks</button></div></form><section id="picks-result" hidden><h2>Import result</h2><pre id="picks-summary"></pre><p><a href="/proposals">Open Proposals</a></p></section>`;
}

function pageBody(path, root, project, job) {
  if (path === "/picks") return picksPage(root, project);
  const scenes = loadScenes(root, project), characters = loadCharacters(root).characters;
  const findings = collectFindings(root, project, { all: true });
  const pending = describePendingChanges(root, project);
  const progress = approvalProgress(root, scenes);
  const chapterNumbers = [...new Set(scenes.map((scene) => scene.chapter))];
  if (path === "/rules") return `<h1>Rules</h1>${loadRules(root).rules.map((rule) => `<article class="card"><h2>${esc(rule.id)}</h2><p>${esc(rule.message)}</p><p>${esc(rule.severity)} · ${esc(rule.type)}</p><p>${esc(ruleScopeDescription(rule, characters))}</p></article>`).join("") || "<p>No rules configured.</p>"}`;
  if (path === "/") {
    const toFix = findings.findings.filter((item) => item.ruling === "author wants this fixed").length;
    return `<h1>${esc(project.title)}</h1><p class="byline">${esc(project.author || "Author not listed")}</p><h2>Progress</h2><p>${progress.approved.size} of ${progress.total} chapters approved since import ? <a href="/proposals">${listProposals(root, project, { scenes, collected: findings }).filter((item) => item.status === "ready").length} proposals waiting</a></p><p>Open findings: ${findings.findings.length - toFix} to decide, ${toFix} to fix</p><p><a href="/book">Read the book</a> · <a href="/changes">Review changes</a> · <a href="/picks">Import picks</a></p>`;
  }
  if (path === "/book") return `<h1>Book</h1>${chapterNumbers.map((number) => `<section><h2><a href="${chapterHref(number)}">Chapter ${number}${project.chapters?.[number] ? `: ${esc(project.chapters[number])}` : ""}</a></h2><p>${statusChips(number, pending, findings, progress.approved)}</p>${list(scenes.filter((scene) => scene.chapter === number).map((scene) => `<a href="${sceneHref(scene)}">Scene ${scene.scene}</a>`))}</section>`).join("")}`;
  const sceneRoute = /^\/book\/chapter-(\d+)\/scene-(\d+)$/u.exec(path);
  if (sceneRoute) {
    const scene = scenes.find((item) => item.chapter === Number(sceneRoute[1]) && item.scene === Number(sceneRoute[2]));
    if (!scene) return null;
    return `<p><a href="${chapterHref(scene.chapter)}">Chapter ${scene.chapter}</a></p><h1>Scene ${scene.scene}</h1>${sceneReader(scene, characters, findings.findings)}`;
  }
  const chapterRoute = /^\/book\/chapter-(\d+)$/u.exec(path);
  if (chapterRoute) {
    const number = Number(chapterRoute[1]), selected = scenes.filter((scene) => scene.chapter === number);
    if (!selected.length) return null;
    return `<h1>Chapter ${number}${project.chapters?.[number] ? `: ${esc(project.chapters[number])}` : ""}</h1><p>${statusChips(number, pending, findings, progress.approved)}</p>${selected.map((scene) => `<section><h2><a href="${sceneHref(scene)}">Scene ${scene.scene}</a></h2>${sceneReader(scene, characters, findings.findings)}</section>`).join("")}`;
  }
  if (path === "/characters") return `<h1>Characters</h1>${list(characters.map((item) => `<a href="/characters/${esc(item.id)}">${esc(item.name)}</a>`))}`;
  const characterRoute = /^\/characters\/([a-z0-9]+(?:-[a-z0-9]+)*)$/u.exec(path);
  if (characterRoute) {
    const character = characters.find((item) => item.id === characterRoute[1]);
    if (!character) return null;
    const profilePath = join(root, "world-bible", "voices", `${character.id}.json`);
    const profile = existsSync(profilePath) ? JSON.parse(readFileSync(profilePath, "utf8")) : null;
    const facts = readFactsLedger(root).subjects?.[character.id] || [];
    const speaking = scenes.filter((scene) => attributeDialogue(scene, characters).some((line) => line.speaker === character.id));
    return `<h1>${esc(character.name)}</h1><p>Aliases: ${character.aliases.length ? character.aliases.map(esc).join(", ") : "none"}</p><h2>Voice profile</h2><p>${profile?.enough_evidence ? "Enough evidence" : "Not enough evidence yet"}${profile ? ` (${profile.lines} lines, ${profile.words} words)` : ""}</p>${list((profile?.evidence || []).map((line) => `“${esc(line.text)}” <a href="/book/${chapterSlug(Number(line.scene_id.split("-")[0]))}/${sceneSlug(Number(line.scene_id.split("-")[1]))}#p${line.paragraph}">Scene ${esc(line.scene_id)}, ¶${line.paragraph}</a>`))}<h2>Facts timeline</h2>${list(facts.map((fact) => `<a href="/book/${chapterSlug(Number(fact.scene_id.split("-")[0]))}/${sceneSlug(Number(fact.scene_id.split("-")[1]))}">Scene ${esc(fact.scene_id)}</a> → ${esc(fact.kind)} → ${esc(fact.value)} → “${esc(fact.quote)}”`))}<h2>Scenes they speak in</h2>${list(speaking.map((scene) => `<a href="${sceneHref(scene)}">Scene ${scene.id}</a>`))}`;
  }
  const places = placeGroups(readFactsLedger(root));
  if (path === "/places") return `<h1>Places</h1>${list([...places].map(([slug, place]) => `<a href="/places/${esc(slug)}">${esc(place.value)}</a>`))}`;
  const placeRoute = /^\/places\/([a-z0-9]+(?:-[a-z0-9]+)*)$/u.exec(path);
  if (placeRoute) {
    const place = places.get(placeRoute[1]);
    if (!place) return null;
    return `<h1>${esc(place.value)}</h1><h2>Who is there</h2>${list(place.entries.map((entry) => {
      const character = characters.find((item) => item.id === entry.subject);
      return `${character ? `<a href="/characters/${esc(character.id)}">${esc(character.name)}</a>` : esc(entry.subject)} in <a href="/book/${chapterSlug(Number(entry.scene_id.split("-")[0]))}/${sceneSlug(Number(entry.scene_id.split("-")[1]))}">scene ${esc(entry.scene_id)}</a> · “${esc(entry.quote)}”`;
    }))}`;
  }
  if (path === "/threads") return `<h1>Threads</h1>${[...threadGroups(root, project, scenes)].map(([slug, thread]) => `<section id="${esc(slug)}"><h2>${esc(thread.value)}</h2>${list(thread.entries.map(({ scene, status }) => `${esc(status)} in <a href="${sceneHref(scene)}">scene ${esc(scene.id)}</a>`))}</section>`).join("") || "<p>No active threads recorded yet.</p>"}`;
  if (path === "/findings") return `<h1>Findings</h1>${findings.chapters.map((chapter) => `<section><h2>Chapter ${chapter.chapter}</h2>${chapter.stale_reviews.length ? `<p class="notice">${chapter.stale_reviews.map(esc).join(", ")} review out of date</p>` : ""}${[["Mechanical: style rules", chapter.findings.filter((item) => item.kind === "rule")], ["Voice", chapter.findings.filter((item) => item.kind === "voice")], ["Judgment: triaged", chapter.findings.filter((item) => item.kind === "judgment")]].map(([heading, items]) => `<h3>${heading}</h3>${items.length ? items.map((item) => findingCard(item)).join("") : "<p>None.</p>"}`).join("")}<details><summary>Show notes (${chapter.note_count})</summary>${chapter.notes.map((item) => findingCard(item, { note: true })).join("") || "<p>No notes.</p>"}</details></section>`).join("")}`;
  if (path === "/proposals") {
    const proposals = listProposals(root, project, { scenes, collected: findings });
    return `<h1>Proposals</h1><p>Read each repair and choose which edits to accept.</p><p><a href="/picks">Import picks</a></p><p data-poll="${job?.state === "running" ? "1" : "0"}">${job?.state === "running" ? "A job is running. See Jobs for progress." : ""}</p>${proposals.map((proposal) => `<section id="proposal-${proposal.chapter}"><h2>Chapter ${proposal.chapter} ? ${esc(proposal.status)}</h2>${proposal.status === "no-usable-edits" ? `<p>No usable edits. Read the drop reasons below, then ${proposal.source === "picks" ? "import picks again" : "Ask again"}.</p>` : ""}${proposal.error ? `<p>${esc(proposal.error)}</p>` : ""}${proposal.edits.map((edit) => {
      const diff = diffWords(edit.before, edit.after);
      return `<article class="card"><label><input type="checkbox" data-proposal="${proposal.chapter}" value="${edit.number}" ${proposal.status === "ready" ? "checked" : "disabled"}> Edit ${edit.number}: Scene ${esc(edit.scene_id)}, paragraph ${edit.paragraph}${edit.label ? ` &middot; ${esc(edit.label)}` : ""}</label><div class="columns"><div><strong>Before</strong><p>${diff.before}</p></div><div><strong>After</strong><p>${diff.after}</p></div></div><p>${esc(edit.reason)}</p><p>Word delta: ${edit.word_delta > 0 ? "+" : ""}${edit.word_delta} ? ${esc(edit.validation)}</p><p>Findings: ${edit.finding_ids.map((id) => { const finding = proposal.findings.find((item) => item.id === id); return `${esc(id)} (${esc(finding?.source)}): ${esc(finding?.issue)}`; }).join("; ")}</p><p>Confirmed fixed: ${edit.findings_fixed.map(esc).join(", ") || "none"}${edit.findings_proposed?.length ? ` ? Judgment repairs proposed: ${edit.findings_proposed.map(esc).join(", ")}` : ""}</p></article>`;
    }).join("")}<h3>Declined findings</h3>${list(proposal.declined.map((item) => `${esc(item.finding_id)}: the AI made no edit, because ${esc(item.reason)}`))}<h3>Dropped edits</h3>${list(proposal.dropped_edits.map((item) => `Edit ${item.number}, ${esc(item.scene_id)} paragraph ${item.paragraph}: ${esc(item.why)}`))}${proposal.status !== "accepted" ? `<label for="proposal-note-${proposal.chapter}">Author note (optional)</label><input id="proposal-note-${proposal.chapter}" maxlength="1000"><div class="actions"><button data-action="proposal-accept" data-chapter="${proposal.chapter}" ${proposal.status !== "ready" || !proposal.edits.length ? "disabled" : ""}>Accept selected</button><button data-action="proposal-reject" data-chapter="${proposal.chapter}">Reject</button>${proposal.source === "picks" ? '<a href="/picks">Import picks again</a>' : `<button data-action="proposal-again" data-chapter="${proposal.chapter}">Ask again</button>`}</div>` : ""}</section>`).join("") || "<p>No proposals yet. Use Check whole book on Jobs.</p>"}`;
  }
  if (path === "/changes") {
    const raw = pendingChanges(root, project);
    return `<h1>Changes waiting</h1>${pending.chapters.length ? pending.chapters.map((chapter) => `<section><h2>Chapter ${chapter.chapter}</h2><p>${chapter.scenes_changed} scenes changed · ${chapter.blocking} blocking style findings · ${chapter.warnings} warnings</p>${raw.chapters.find((item) => item.chapter === chapter.chapter).scenes.map((scene) => changedParagraphs(scene, chapter.scenes.find((item) => item.id === scene.id)?.findings || [])).join("")}<label for="note-${chapter.chapter}">Approval note (optional)</label><input id="note-${chapter.chapter}" maxlength="200"><div class="actions"><button data-action="approve" data-chapter="${chapter.chapter}" data-note="note-${chapter.chapter}">Approve chapter ${chapter.chapter}</button><button data-action="reject" data-chapter="${chapter.chapter}">Reject chapter ${chapter.chapter}</button></div></section>`).join("") : "<p>No changes are waiting.</p>"}`;
  }
  if (path === "/history") {
    const approvals = approvalHistory(root);
    const rulings = readRulings(root).entries.map((item) => ({ type: "ruling", date: item.ruled_at, note: `${item.decision} ${item.finding_id}${item.note ? `: ${item.note}` : ""}` }));
    const events = [...approvals, ...rulings].sort((a, b) => String(b.date).localeCompare(String(a.date)));
    return `<h1>History</h1><div class="card"><button id="undo-start" data-action="confirm-undo">Undo last approval</button><div id="undo-confirm" hidden><p>Undo the last approval with a new history entry?</p><button data-action="undo">Yes, undo last approval</button><button data-action="cancel-undo">Cancel</button></div></div>${list(events.map((event) => `<time>${esc(event.date)}</time> · ${esc(event.type)}${event.chapter ? ` · Chapter ${event.chapter}` : ""}${event.note ? ` · ${esc(event.note)}` : ""}`))}`;
  }
  if (path === "/jobs") {
    const state = narrativeStateStatus(root, project);
    return `<h1>Jobs</h1><p>Run a chapter review or build story-so-far state through the configured AI host.</p><label for="job-host">AI host</label><select id="job-host">${["claude", "codex"].map((kind) => `<option value="${kind}"${kind === (project.host?.kind || "claude") ? " selected" : ""}>${kind === "claude" ? "Claude Code" : "Codex"}</option>`).join("")}</select><label for="review-chapter">Chapter</label><select id="review-chapter">${chapterNumbers.map((number) => `<option value="${number}">${number}</option>`).join("")}</select><div class="actions"><button data-action="review-job">Run review</button><button data-action="bootstrap-job">Bootstrap state</button><button data-action="book-job">Check whole book</button></div><section id="job-status" data-poll="${job?.state === "running" ? "1" : "0"}"><h2>Current job</h2>${job ? `<p>${esc(job.kind)} · ${esc(job.state)} · started ${esc(job.started_at)}</p><pre>${esc([...(job.kind === "book" ? (latestBookRun(root)?.units || []).map((unit) => `${unit.unit}: ${unit.status}, ${unit.attempts} attempts`) : []), ...job.log_tail].join("\n"))}</pre>` : "<p>No job has started.</p>"}</section><section><h2>Story state to review</h2><p>${state.current} current, ${state.stale} waiting for acceptance or refresh.</p>${scenes.map((scene) => { const record = state.records.find((item) => item.scene === scene.id); const file = statePath(root, project, scene.id); return `<details><summary>Scene ${esc(scene.id)} · ${record?.current ? "current" : esc(record?.reason || "missing")}</summary>${existsSync(file) ? `<pre>${esc(readFileSync(file, "utf8"))}</pre>` : "<p>No story-state record yet.</p>"}</details>`; }).join("")}<p>After reading the records, accept the story state explicitly. An edited scene makes it and all later scenes stale again.</p><button data-action="accept-state">Accept story state</button></section>`;
  }
  return null;
}

// The setup-check summary shown in the studio footer and in the shareable report.
export function doctorStatus(doctor) {
  const guardChecks = doctor.checks.filter((check) => GUARD_CHECK_IDS.includes(check.id));
  return {
    first: doctor.blocking[0],
    guardOn: !guardChecks.some((check) => check.status === "blocking"),
    guardProblem: (guardChecks.find((check) => check.status === "blocking") || guardChecks.find((check) => check.status === "warning"))?.findings[0],
    integrity: doctor.checks.find((item) => item.id === "install-integrity")?.status === "pass",
    labels: Object.values(doctor.guardrails).map((item) => item.label)
  };
}

function layout(body, root, project) {
  const doctor = runDoctor({ bookRoot: root });
  const { first, guardOn, guardProblem } = doctorStatus(doctor);
  const integrity = doctor.checks.find((item) => item.id === "install-integrity")?.status === "pass";
  const check = doctor.checks.find((item) => item.id === "backup");
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${esc(project.title)} · Weaver Studio</title><link rel="stylesheet" href="/studio.css"><script src="/studio.js" defer></script></head><body><a class="skip" href="#main">Skip to content</a><header><strong>Weaver Studio</strong><nav aria-label="Main navigation">${NAV.map(([href, label]) => `<a href="${href}">${label}</a>`).join("")}</nav></header><main id="main">${body}</main><p id="action-message" role="status" aria-live="polite"></p><footer><h2>Doctor</h2><p>Supported setup: ${doctor.ok ? "yes" : "no"}${first ? ` · ${esc(first.problem)}. ${esc(first.why)} ${esc(first.fix)}` : ""}</p><p>Guardrails: ${guardOn ? "on" : "off"}${guardProblem ? ` &middot; ${esc(guardProblem.problem)}` : ""}</p>${Object.values(doctor.guardrails).map((item) => `<p>${esc(item.label)}</p>`).join("")}<p>Weaver install unchanged: ${integrity ? "yes" : "no"}</p>${check ? `<p>${esc(check.summary)}</p>` : ""}</footer></body></html>`;
}

function send(response, status, type, body) {
  response.writeHead(status, { "content-type": type, "cache-control": "no-store", "x-content-type-options": "nosniff", "content-security-policy": "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; object-src 'none'; frame-ancestors 'none'", "referrer-policy": "no-referrer" });
  response.end(body);
}

function json(response, status, value) { send(response, status, "application/json; charset=utf-8", JSON.stringify(value)); }

function validPost(request, port) {
  const allowed = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
  if (request.headers["x-weaver-studio"] !== "1" || !allowed.has(request.headers.host)) return false;
  if (!request.headers.origin) return true;
  try { const origin = new URL(request.headers.origin); return origin.protocol === "http:" && allowed.has(origin.host) && origin.pathname === "/"; }
  catch { return false; }
}

async function requestJson(request, maxBytes = 8192) {
  if (Number(request.headers["content-length"]) > maxBytes) {
    request.resume();
    throw new Error("Request is too large.");
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > maxBytes) {
      request.resume();
      throw new Error("Request is too large.");
    }
    chunks.push(chunk);
  }
  try { return JSON.parse(size ? Buffer.concat(chunks, size).toString("utf8") : "{}"); } catch { throw new Error("The request must contain valid JSON."); }
}

export async function startStudio({ root = process.cwd(), port = null, createPicksWorker = (url, options) => new Worker(url, options) } = {}) {
  root = resolve(root);
  dropGitOverrides(process.env); // Approvals and backups made from the studio use the book's own Git settings, whoever started it.
  applyBackupGitEnv(process.env); // Git's home and settings folders come from this computer's user account, whoever started the studio.
  const project = readProject(root);
  const selectedPort = port === null ? project.studio_port ?? project.studio?.port ?? 4187 : Number(port);
  if (!Number.isInteger(selectedPort) || selectedPort < 0 || selectedPort > 65535) throw new Error("Studio port must be an integer from 0 to 65535.");
  let currentJob = null;
  const picksRecord = join(root, ".weaver", "picks", "last-import.json");
  const idlePicks = { state: "idle", started_at: null, progress: null, message: null, error: null };
  let currentPicks = null;
  function picksStatus() {
    if (currentPicks) return currentPicks;
    try {
      const { state, started_at, progress, message, error } = readJson(picksRecord);
      return { state, started_at, progress, message, error };
    } catch (error) {
      if (error.code === "ENOENT") return idlePicks;
      return { ...idlePicks, state: "failed", error: localMessage(error.message, root) };
    }
  }
  function picksAreRunning(response) {
    if (currentPicks?.state !== "running") return false;
    json(response, 409, { error: "A picks import is running. Wait for it to finish." });
    return true;
  }
  function startPicks(picks, note, ready) {
    const worker = createPicksWorker(new URL("./picks-worker.mjs", import.meta.url), { workerData: { root, picks, note } });
    const status = { ...idlePicks, state: "running", started_at: new Date().toISOString() };
    currentPicks = status;
    function finish(result, error = null) {
      if (status.state !== "running") return;
      status.state = error ? "failed" : "done";
      status.message = result ? picksSummary(result) : null;
      status.error = error ? localMessage(error, root) : null;
      const finished_at = new Date().toISOString();
      const saveStatus = () => writeRecord(picksRecord, { ...status, finished_at, result });
      try {
        saveStatus();
        if (result && ready) {
          try { archiveReadyPicks(root, ready); }
          catch (error) {
            status.state = "failed";
            status.message = null;
            status.error = localMessage(`Picks were imported. Could not archive the checked file: ${error.message}`, root);
            saveStatus();
          }
        }
      } catch (error) {
        status.state = "failed";
        status.message = null;
        status.error = localMessage(`Could not save picks import status: ${error.message}`, root);
      }
    }
    worker.on("message", ({ progress, result }) => {
      if (progress?.chapter !== undefined) status.progress = progress;
      if (result) finish(result);
    });
    worker.on("error", (error) => finish(null, error.message || "Picks import worker failed."));
    worker.on("exit", (code) => finish(null, `Picks import worker exited before reporting a result (code ${code}).`));
  }
  let boundPort = selectedPort;
  const server = createServer(async (request, response) => {
    const raw = request.url || "";
    if (/(?:^|[\/\\])\.\.(?:[\/\\]|$)/u.test(raw) || /%2e|%2f|%5c|\\/iu.test(raw)) { send(response, 404, "text/plain; charset=utf-8", "Page not found."); return; }
    let path;
    try { path = new URL(raw, `http://127.0.0.1:${boundPort}`).pathname; } catch { send(response, 404, "text/plain; charset=utf-8", "Page not found."); return; }
    if (request.method === "GET") {
      if (path === "/api/health") { json(response, 200, { service: "pickbits-weaver-studio", generator: GENERATOR, book: project.project_id }); return; }
      if (path === "/api/picks/current") { json(response, 200, picksStatus()); return; }
      if (path === "/api/jobs/current") { json(response, 200, currentJob ? { kind: currentJob.kind, host: currentJob.host, started_at: currentJob.started_at, state: currentJob.state, log_tail: currentJob.log_tail.slice(-40), ...(currentJob.kind === "book" ? { run: latestBookRun(root) } : {}) } : { kind: null, started_at: null, state: null, log_tail: [] }); return; }
      if (path === "/report.html") {
        // The whole-book report leaves only for the local studio page (a rebound host name gets nothing).
        if (![`127.0.0.1:${boundPort}`, `localhost:${boundPort}`].includes(request.headers.host)) { send(response, 403, "text/plain; charset=utf-8", "The report is only available from the local studio page."); return; }
        try {
          const { buildReport, reportFileName, reportCsp } = await import("./report.mjs");
          const liveProject = readProject(root);
          const { html } = buildReport(root);
          response.writeHead(200, { "content-type": "text/html; charset=utf-8", "content-disposition": `attachment; filename="${reportFileName(liveProject)}"`, "cache-control": "no-store", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer", "content-security-policy": reportCsp({ header: true }) });
          response.end(html);
        } catch (error) { send(response, 500, "text/plain; charset=utf-8", localMessage(error.message, root)); }
        return;
      }
      if (ASSETS.has(path)) { const [type, data] = ASSETS.get(path); send(response, 200, type, data); return; }
      try { const liveProject = readProject(root); const body = pageBody(path, root, liveProject, currentJob); if (body !== null) send(response, 200, "text/html; charset=utf-8", layout(body, root, liveProject)); else send(response, 404, "text/plain; charset=utf-8", "Page not found."); }
      catch (error) { send(response, 500, "text/plain; charset=utf-8", localMessage(error.message, root)); }
      return;
    }
    if (request.method !== "POST" || !new Set(["/api/picks", "/api/rulings", "/api/approve", "/api/reject", "/api/undo", "/api/jobs", "/api/state/accept", "/api/proposals/accept", "/api/proposals/reject"]).has(path)) { send(response, 404, "text/plain; charset=utf-8", "Page not found."); return; }
    if (!validPost(request, boundPort)) { json(response, 403, { error: "This action is only available from the local studio page." }); return; }
    if (picksAreRunning(response)) { request.resume(); return; }
    try {
      const doctor = runDoctor({ bookRoot: root });
      if (!doctor.ok) { const first = doctor.blocking[0]; json(response, 409, { error: `${first.problem}. ${first.why} ${first.fix}` }); return; }
      const data = await requestJson(request, path === "/api/picks" ? 16 * 1024 * 1024 : undefined);
      if (picksAreRunning(response)) return;
      const liveProject = readProject(root);
      if (currentJob?.state === "running") { json(response, 409, { error: "A job is already running. Wait for it to finish." }); return; }
      if (path === "/api/picks") {
        let ready;
        if (data.ready === true) {
          ready = readReadyPicks(root);
          if (!ready) { json(response, 404, { error: "There are no picks ready to import. Ask your AI to get them ready again." }); return; }
          if (data.sha256 !== ready.record.sha256) { json(response, 409, { error: "The picks ready to import changed since this page loaded. Reload the page." }); return; }
        }
        const picks = validatePicks(ready ? ready.record.picks : data.picks, liveProject);
        startPicks(picks, data.note || "", ready);
        json(response, 202, { message: "Import started." });
      } else if (path === "/api/proposals/accept") {
        const result = acceptProposal(root, liveProject, Number(data.chapter), { edits: data.edits ?? null, note: data.note || "" });
        json(response, 200, { message: result.message });
      } else if (path === "/api/proposals/reject") {
        rejectProposal(root, Number(data.chapter), data.note || "");
        json(response, 200, { message: `Chapter ${data.chapter}: rejected proposal saved for recovery.` });
      } else if (path === "/api/rulings") {
        const finding = collectFindings(root, liveProject, { all: true });
        const selected = [...finding.findings, ...finding.notes].find((item) => item.id === data.id);
        if (!selected) throw new Error(`unknown finding id: ${data.id}`);
        const result = saveRuling(root, liveProject, selected, data.decision, data.note || "");
        json(response, 200, { message: `Ruling ${result.decision} saved.` });
      } else if (path === "/api/approve") {
        const result = approveChapter(root, liveProject, data.chapter, data.note || "");
        json(response, 200, { message: `Chapter ${result.chapter} approved.` });
      } else if (path === "/api/reject") {
        const result = rejectChapter(root, liveProject, data.chapter);
        json(response, 200, { message: `Chapter ${result.chapter} rejected. The rejected text was saved for recovery.` });
      } else if (path === "/api/undo") {
        undoApproval(root);
        json(response, 200, { message: "The most recent approval was reversed." });
      } else if (path === "/api/state/accept") {
        const result = acceptNarrativeState(root, liveProject);
        json(response, 200, { message: `Story state accepted: ${result.current} current scenes.` });
      } else {
        if (currentJob?.state === "running") { json(response, 409, { error: "A job is already running. Wait for it to finish." }); return; }
        const kind = data.kind, chapter = Number(data.chapter);
        if (!["bootstrap", "review", "book", "repair"].includes(kind)) throw new Error("Choose review, bootstrap, book, or repair.");
        if (["review", "repair"].includes(kind) && (!Number.isInteger(chapter) || !loadScenes(root, liveProject).some((scene) => scene.chapter === chapter))) throw new Error("Choose an existing chapter.");
        const args = kind === "book" ? [CLI, "run", "--book", "--run", "--root", root]
          : kind === "repair" ? [CLI, "repair", "--chapter", String(chapter), "--note", String(data.note || ""), "--run", "--root", root]
          : kind === "review" ? [CLI, "review", "--chapter", String(chapter), "--run", "--root", root] : [CLI, "state", "bootstrap", "--run", "--root", root];
        const host = data.host || liveProject.host?.kind || "claude";
        if (!["claude", "codex"].includes(host)) throw new Error("Choose Claude Code or Codex.");
        args.push("--host", host);
        const child = spawn(process.execPath, args, { cwd: root, env: { ...process.env }, stdio: ["ignore", "pipe", "pipe"] });
        currentJob = { kind, host, started_at: new Date().toISOString(), state: "running", log_tail: [], child };
        const job = currentJob;
        const log = (chunk) => { for (const line of chunk.toString("utf8").split(/\r?\n/u)) if (line) job.log_tail.push(localMessage(line, root)); job.log_tail = job.log_tail.slice(-40); };
        child.stdout.on("data", log); child.stderr.on("data", log);
        child.on("error", (error) => { log(`Could not start job: ${error.message}`); job.state = "failed"; });
        child.on("close", (code) => { job.state = code === 0 ? "done" : "failed"; });
        json(response, 202, { message: `${kind === "book" ? "Whole-book check" : kind === "repair" ? `Chapter ${chapter} repair` : kind === "review" ? `Chapter ${chapter} review` : "State bootstrap"} started.` });
      }
    } catch (error) { json(response, 400, { error: localMessage(error.message, root) }); }
  });
  function stopJob() {
    if (currentJob?.state !== "running") return;
    if (process.platform === "win32" && currentJob.child.pid) {
      spawnSync("taskkill", ["/PID", String(currentJob.child.pid), "/T", "/F"], { stdio: "ignore" });
    } else currentJob.child.kill();
  }
  const shutdown = () => { stopJob(); server.close(); };
  try {
    await new Promise((ready, reject) => { server.once("error", reject); server.listen(selectedPort, "127.0.0.1", ready); });
  } catch (error) {
    if (error.code === "EADDRINUSE") throw new Error(`Port ${selectedPort} is already in use. Try weaver studio --port another-number.`);
    throw error;
  }
  boundPort = server.address().port;
  if (backupNeeded(root)) startBackgroundBackup(root, { trigger: "studio" });
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  server.on("close", () => { stopJob(); process.off("SIGINT", shutdown); process.off("SIGTERM", shutdown); });
  return server;
}
