// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Mark Pickering and PICKBITS LLC. Part of PickBits Weaver.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { approveChapter } from "../engine/changes.mjs";
import { collectFindings } from "../engine/findings.mjs";
import { initializeProject } from "../engine/init.mjs";
import { readProject } from "../engine/project.mjs";
import { acceptProposal, buildRepairPacket, readProposal, repairInputs, submitRepairPacket } from "../engine/repair.mjs";
import { runRules, runRulesForScene } from "../engine/rules.mjs";
import { saveRuling } from "../engine/rulings.mjs";
import { git } from "./helpers/book.mjs";
import { authorEnv } from "./helpers/env.mjs";

const speak = (text, name = "Mira") => `“${text}” ${name} said.`;
const chapter = (chapter, prose, pov) => ({ chapter, prose, pov });
const sceneText = (prose, pov) => `# Scene\n\n${pov ? `**POV:** ${pov}\n\n` : ""}---\n\n${prose}\n\n---\n\n**Words:** 0\n`;
const cli = (root, ...args) => spawnSync(process.execPath, [resolve("scripts/weaver.mjs"), ...args, "--root", root], {
  encoding: "utf8", env: authorEnv()
});

function fixture(t, checks, scenes, { commit = false, aliases = {} } = {}) {
  const root = mkdtempSync(join(tmpdir(), "weaver-character-checks-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const project = commit
    ? (initializeProject(root, { projectId: "character-check-fixture", title: "Synthetic Fixture", empty: true }), readProject(root))
    : { source_root: "manuscript" };
  const quality = join(root, "quality");
  mkdirSync(join(root, "world-bible"), { recursive: true });
  mkdirSync(quality, { recursive: true });
  const configure = (document) => writeFileSync(join(quality, "character-checks.json"), JSON.stringify(document));
  writeFileSync(join(quality, "rules.json"), JSON.stringify({ version: 1, rules: [] }));
  writeFileSync(join(root, "world-bible", "characters.json"), JSON.stringify({
    version: 1, characters: ["Mira", "Neri", "Sela"].map((name) => ({ id: name.toLowerCase(), name, aliases: aliases[name] ?? [], pov: name === "Mira" }))
  }));
  const paths = scenes.map(({ prose, pov, chapter = 1, scene = 1, present }) => {
    const path = join(root, "manuscript", `chapter-${chapter}`, `scene-${scene}`, "scene.md");
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, sceneText(prose, pov));
    if (present) {
      const outline = join(root, "outline", "scenes", `${chapter}-${scene}.md`);
      mkdirSync(dirname(outline), { recursive: true });
      writeFileSync(outline, `- **Present:** ${present}\n`);
    }
    return path;
  });
  configure(checks);
  if (commit) {
    git(root, "add", "-A");
    git(root, "commit", "-qm", "Synthetic baseline", "-m", "Imported-with: PickBits Weaver 0.3.1");
  }
  return { root, project, configure, paths };
}

const cases = [
  ["voice", { name: "Mira", markers: [{ name: "reed", pattern: "\\breed\\b" }], kind: "tic" },
    chapter(1, `I check the gate.\n\n${speak("Ready.")}\n\n${speak("Reed.", "Neri")}`, "Mira"),
    chapter(2, `${speak("Ready.")}\n\nI hear a REED.`, "Mira"), [2]],
  ["dialectSubstitution", { speakers: ["mira"], wrong: "reckon", right: "think" },
    chapter(1, `${speak("Reckon, reckon.")}\n\nI reckon so.`, "Mira"),
    chapter(2, `${speak("Reckon.", "Neri")}\n\nI reckoned so.`, "Mira"), [1, 1, 2]],
  ["stutterMechanism", { character: "Mira" }, chapter(1, speak("b—but I-I saw it.")),
    chapter(2, `${speak("b-but I—I saw it.")}\n\n${speak("b—but I-I saw it.", "Neri")}`), [1, 1]],
  ["clippedVoice", { character: "Mira" }, chapter(1, speak("LIKE AN owl, as if asleep.")),
    chapter(2, `${speak("Dislike apples.")}\n\nI wait as though asleep.`, "Mira"), [1, 1]],
  ["registerShift", { speaker: "Mira", listener: "Neri", maxWords: 3 },
    chapter(1, `${speak("Go.", "Neri")}\n\n${speak("I would rather stay today.")}\n\n${speak("Neri, let us wait here.")}`),
    chapter(2, `${speak("Go.", "Neri")}\n\n${speak("I will go.")}\n\n${speak("I would rather stay today.")}`), [2, 3]],
  ["titleAsAddress", { character: "Neri", title: "warden", from: "b01c01" },
    chapter(1, `Neri waited.\n\n${speak("Ready, Warden?")}\n\n${speak("Warden!")}`),
    chapter(2, `Neri waited.\n\n${speak("The warden walked away.")}`), [2, 3]],
  ["mechanicContradiction", { character: "Mira", mechanic: "signal", banned: ["rain"] },
    chapter(1, "Mira sends a signal through rain.\n\nI send a signal through rain.", "Mira"),
    chapter(2, "mirabelle saw a signal through rain.\n\nI send a signal through rain."), [1, 2]],
  ["secretStated", { character: "Mira", subjects: ["seal"], claims: ["forged"], firstPerson: ["I forged"] },
    chapter(1, "The seal was forged.\n\nI forged it.", "Mira"),
    chapter(2, `The seal was intact.\n\n${speak("I forged it.", "Neri")}`, "Mira"), [1, 2]],
  ["unwantedDesire", { character: "Mira", permitted: ["neri"], desire: ["long(?:s|ed)?"] },
    chapter(1, "Mira longs for Sela.\n\nI longed to stay.", "Mira"),
    chapter(2, `Mira longs for Neri.\n\n${speak("I longed to stay.", "Sela")}`, "Mira"), [1, 2]],
  ["ticRepetition", { character: "Mira", filler: "\\bwell\\b", tell: "drums", limit: 1 },
    chapter(1, `${speak("Well, yes.")} Mira drums.\n\n${speak("Well, go.")} Mira drums.`),
    chapter(2, `${speak("Well, yes.")} Mira drums.\n\n${speak("Well, go.", "Neri")} Neri drums.`), [2, 2]],
  ["loreViolation", { subjects: ["Beacon"], pattern: "whistl", note: "Use the established signal." },
    chapter(1, "The Beacon whistles."), chapter(2, "The beacon whistles. Beacons whistle."), [1]],
  ["arcStages", { character: "Mira", book: 1, from: "b01c01", to: 1, voice: "tentative", note: "Keep the doubt.",
    tooEarly: [{ pattern: "certain", belongsTo: "resolve" }] },
    chapter(1, `${speak("I am certain.")}\n\nI felt certain.`, "Mira"),
    chapter(2, `${speak("I am certain.")}\n\nI felt certain.`, "Mira"), [1, 2]]
];

for (const [type, entry, positive, negative, paragraphs] of cases) {
  test(`${type} flags only the expected synthetic passages`, (t) => {
    const { root, project } = fixture(t, { [type]: [{ ...entry, _source: "Fixture note" }] }, [positive, negative]);
    const { findings } = runRules(root, project);
    assert.deepEqual(findings.map(({ paragraph }) => paragraph), paragraphs);
    for (const finding of findings) {
      assert.equal(finding.scene_id, "1-1");
      assert.equal(finding.kind, "rule");
      assert.equal(finding.source, "character-checks");
      assert.equal(finding.rule_id, `character-checks/${type}`);
      assert.equal(finding.severity, "warn");
      assert.ok(finding.quote && finding.quote.length <= 120);
      assert.match(finding.message, /Fixture note/u);
    }
    assert.equal(new Set(findings.map(({ id }) => id)).size, findings.length);
    if (type === "arcStages") assert.match(findings[0].message, /belongs to resolve.*tentative/u);
    if (type === "dialectSubstitution") assert.match(findings[0].message, /think/u);
    if (type === "loreViolation") assert.match(findings[0].message, /established signal/u);
  });
}

test("an arc stage that only describes the voice is valid and raises nothing", (t) => {
  const stage = { character: "Mira", book: 1, from: 1, to: 1, voice: "tentative" };
  const { root, project } = fixture(t, { arcStages: [stage] }, [speak("I am certain now.")]);
  assert.deepEqual(runRules(root, project).findings, []);
});

test("voice tics see the full chapter, while beats use one scene each", (t) => {
  const entry = { name: "Mira", markers: [{ name: "reed", pattern: "reed" }] };
  const { root, project, configure } = fixture(t, { voice: [{ ...entry, kind: "tic" }, { ...entry, kind: "beat" }] }, [
    { scene: 1, prose: speak("Ready.") },
    { scene: 2, prose: speak("Reed.") },
    { chapter: 2, prose: "I take a step.", pov: "Mira" },
    { chapter: 3, prose: speak("Ready.", "Neri") }
  ]);
  assert.deepEqual(runRules(root, project, { sceneIds: ["1-1"] }).findings.map(({ unit }) => unit), [undefined]);
  assert.deepEqual(runRules(root, project).findings.map(({ scene_id, unit }) => [scene_id, unit]),
    [["2-1", "chapter"], ["1-1", undefined], ["2-1", undefined]]);
  configure({ voice: [{ ...entry, kind: "tic", from: "b02c01" }] });
  assert.deepEqual(runRules(root, project).findings, []);
});

test("presence may come from the scene outline and case-sensitive patterns still use whole words", (t) => {
  const { root, project } = fixture(t, {
    titleAsAddress: [{ character: "Neri", title: "Warden", from: 1, to: "b01c01", case_sensitive: true }]
  }, [
    { present: "neri", prose: speak("Warden, move. warden! Wardens!") },
    { scene: 2, prose: speak("Warden, move.") },
    { chapter: 2, present: "Neri", prose: speak("Warden, move.") }
  ]);
  assert.deepEqual(runRules(root, project).findings.map(({ scene_id, matched_text }) => [scene_id, matched_text]), [["1-1", "Warden"]]);
});

test("names match registry aliases, and presence also comes from the narrator and the scene documentation", (t) => {
  // Before 0.3.5 the checks matched only the registry name, so a book that calls her "Nee" or never names its narrator was missed.
  const { root, project } = fixture(t, {
    titleAsAddress: [{ character: "Neri", title: "Warden", from: 1 }],
    loreViolation: [{ subjects: ["Neri"], pattern: "rose again", note: "Final." }],
    unwantedDesire: [{ character: "Mira", permitted: ["Neri"], desire: ["longs"] }],
    secretStated: [{ character: "Mira", subjects: ["the old one"], claims: ["ageless"], firstPerson: ["I am ageless"] }]
  }, [
    { prose: `Nee waited.\n\n${speak("Ready, Warden?", "Sela")}` },
    { scene: 2, pov: "Neri", prose: speak("Warden, move.", "Sela") },
    { scene: 3, prose: speak("Warden, move.", "Sela") },
    { scene: 4, prose: speak("Warden, move.", "Sela") },
    { chapter: 2, pov: "Sela", prose: "Nee rose again.\n\nCaptain longs for Neri Sela.\n\nSela knew the old one was ageless." }
  ], { aliases: { Mira: ["Captain"], Neri: ["Nee", "Neri Sela"] } });
  mkdirSync(join(root, "scene-docs"), { recursive: true });
  writeFileSync(join(root, "scene-docs", "1-3.json"), JSON.stringify({ sceneId: "1-3", present: ["neri"] }));
  const found = runRules(root, project).findings.map(({ rule_id, scene_id, paragraph }) => `${rule_id.split("/")[1]} ${scene_id}:${paragraph}`);
  // Alias, narrator and scene documentation each make Neri present; 1-4 has none of them. "Sela" inside the permitted
  // "Neri Sela" is not another person. The secret is caught in Sela's chapter, not only in Mira's own.
  assert.deepEqual(found.sort(), ["loreViolation 2-1:1", "secretStated 2-1:3", "titleAsAddress 1-1:2", "titleAsAddress 1-2:1", "titleAsAddress 1-3:1"]);
});

test("planted hit disappears when its check is disabled", (t) => {
  const [type, entry, positive] = cases.find(([name]) => name === "loreViolation");
  const { root, project, configure } = fixture(t, { [type]: [entry] }, [positive]);
  assert.equal(runRules(root, project).findings.length, 1);
  configure({ [type]: [] });
  assert.deepEqual(runRules(root, project).findings, []);
});

test("doctor identifies malformed regex, missing fields and unknown check types", (t) => {
  const { root } = fixture(t, { voice: [{ name: "Mira", markers: [{ name: "reed", pattern: "(" }], kind: "tic" }],
    registerShift: [{ speaker: "Mira", gate: "false" }], mystery: [] }, [{ prose: "A gate shuts." }], { commit: true });
  const result = cli(root, "doctor", "--json");
  const report = JSON.parse(result.stdout);
  const finding = report.blocking.find(({ id }) => id === "character-checks");
  assert.equal(result.status, 1);
  assert.match(finding.problem, /voice\[0\]\.markers\[0\]\.pattern has an invalid regex/u);
  assert.match(finding.problem, /registerShift\[0\]\.listener/u);
  assert.match(finding.problem, /registerShift\[0\]\.gate/u);
  assert.match(finding.problem, /unknown check type mystery/u);
});

test("rules CLI, repair targeting and acceptance share character findings", async (t) => {
  const checks = { dialectSubstitution: [{ speakers: ["Mira"], wrong: "reckon", right: "think", gate: true }] };
  const before = speak("I reckon.");
  const after = speak("I think.");
  const { root, project } = fixture(t, checks, [{ prose: before }], { commit: true });
  const cliResult = cli(root, "rules", "--json");
  assert.equal(cliResult.status, 0, cliResult.stderr);
  const [finding] = JSON.parse(cliResult.stdout).findings;
  assert.equal(finding.id, collectFindings(root, project).findings[0].id);
  const inputs = repairInputs(root, project, 1);
  assert.equal(inputs.findings[0].id, finding.id);
  const packet = buildRepairPacket(root, project, 1, { inputs });
  assert.ok(packet.prompt.includes(JSON.stringify(finding.message)));
  const answer = { edits: [{ scene_id: "1-1", paragraph: 1, finding_ids: [finding.id], before, after, reason: "Use the preferred word." }], declined: [] };
  const submission = await submitRepairPacket(root, project, packet, "```json\n" + JSON.stringify(answer) + "\n```");
  assert.equal(submission.ok, true, JSON.stringify(submission.errors));
  const approval = acceptProposal(root, project, 1);
  assert.equal(readProposal(root, 1).approval, approval.id);
  assert.equal(readProposal(root, 1).status, "accepted");
  assert.deepEqual(runRules(root, project).findings, []);
});

test("rulings target individual occurrences and blocking findings gate approval", (t) => {
  const { root, project, paths } = fixture(t, {
    dialectSubstitution: [{ speakers: ["Mira"], wrong: "reckon", right: "think", severity: "block" }]
  }, [{ prose: speak("I think.") }], { commit: true });
  writeFileSync(paths[0], sceneText(speak("Reckon, reckon.")));
  const [first, second] = runRules(root, project).findings;
  assert.notEqual(first.id, second.id);
  assert.throws(() => approveChapter(root, project, 1), /blocking style findings/u);
  saveRuling(root, project, first, "allow");
  assert.deepEqual(runRules(root, project).findings.map(({ id }) => id), [second.id]);
  saveRuling(root, project, second, "intended");
  assert.deepEqual(runRules(root, project).allowed_blocking, [first.id, second.id]);
  writeFileSync(paths[0], sceneText(speak("Reckon, reckon, now.")));
  assert.match(runRules(root, project).findings[0].ruling, /passage changed/u);
  assert.throws(() => approveChapter(root, project, 1), /blocking style findings/u);
});

test("removing a chapter tic in a later scene blocks approval at the first line", (t) => {
  const { root, project, paths } = fixture(t, { voice: [{ name: "Mira", markers: [{ name: "reed", pattern: "reed" }],
    kind: "tic", severity: "block" }] }, [{ prose: speak("Ready.") }, { scene: 2, prose: speak("Reed.") }], { commit: true });
  assert.deepEqual(runRules(root, project).findings, []);
  writeFileSync(paths[1], readFileSync(paths[1], "utf8").replace("Reed", "Wait"));
  assert.throws(() => approveChapter(root, project, 1), /character-checks\/voice, scene 1-1 paragraph 1/u);
});

for (const { label, severities, gate, intended, refused } of [
  { label: "the default project treats warnings as advisory" },
  { label: "the project can gate warnings", severities: ["block", "warn"], refused: true },
  { label: "gate false overrides the project", severities: ["block", "warn"], gate: false },
  { label: "an intended ruling clears a gated warning", severities: ["block", "warn"], intended: true }
]) {
  test(`character-check approval and proposal acceptance: ${label}`, async (t) => {
    const checks = {
      voice: [{ name: "Mira", markers: [{ name: "reed", pattern: "reed" }], kind: "tic", ...(gate === undefined ? {} : { gate }) }],
      dialectSubstitution: [
        { speakers: ["Mira"], wrong: "slip", right: "fall", gate: true },
        { speakers: ["Mira"], wrong: "fall", right: "tumble", severity: "block", gate: false }
      ]
    };
    const warningLine = speak("Ready.");
    const before = speak("I slip.");
    const after = speak("I fall.");
    const setup = () => {
      const book = fixture(t, checks, [{ prose: warningLine }, { scene: 2, prose: before }], { commit: true });
      const { root, project } = book;
      if (severities) project.approve_refuses_on = severities;
      const finding = runRules(root, project).findings.find(({ unit }) => unit === "chapter");
      assert.equal(finding.severity, "warn");
      assert.equal(finding.gate, gate);
      if (intended) saveRuling(root, project, finding, "intended");
      return { ...book, finding };
    };
    const verify = (action, finding) => {
      if (!refused) {
        assert.ok(action().id);
        return;
      }
      assert.throws(action, (error) => {
        assert.ok(error.message.includes(`${finding.id} ${finding.rule_id}, scene 1-1 paragraph 1: ${finding.message}`));
        assert.match(error.message, /an allow or intended ruling/u);
        return true;
      });
    };

    const approval = setup();
    writeFileSync(approval.paths[1], sceneText(after));
    verify(() => approveChapter(approval.root, approval.project, 1), approval.finding);

    const { root, project, paths, finding } = setup();
    const inputs = repairInputs(root, project, 1);
    const packet = buildRepairPacket(root, project, 1, { inputs });
    const target = inputs.findings.find(({ scene_id }) => scene_id === "1-2");
    const answer = { edits: [{ scene_id: "1-2", paragraph: 1, finding_ids: [target.id], before, after, reason: "Use the preferred word." }],
      declined: inputs.findings.filter(({ id }) => id !== target.id).map(({ id }) => ({ finding_id: id, reason: "Keep the first line." })) };
    const submission = await submitRepairPacket(root, project, packet, "```json\n" + JSON.stringify(answer) + "\n```");
    assert.equal(submission.ok, true, JSON.stringify(submission.errors));
    verify(() => acceptProposal(root, project, 1), finding);
    assert.ok(readFileSync(paths[1], "utf8").includes(refused ? before : after));
  });
}

test("character checks prefer the documented speaker within their configured chapter range", (t) => {
  const prose = speak("I reckon.", "Neri");
  const { root, project, paths } = fixture(t, {
    dialectSubstitution: [{ speakers: ["Mira"], wrong: "reckon", right: "think", from: "b01c02", to: 2 }]
  }, [chapter(1, prose), chapter(2, prose), chapter(3, prose)]);
  assert.deepEqual(runRules(root, project).findings, []);
  const docs = join(root, "scene-docs");
  mkdirSync(docs);
  for (const chapter of [1, 2, 3]) {
    const sceneId = `${chapter}-1`;
    const path = chapter === 2 ? join(dirname(paths[1]), "attribution.json") : join(docs, `${sceneId}.json`);
    writeFileSync(path, JSON.stringify({
      sceneId, spans: [{ paragraph: 1, text: "I reckon.", speaker: "mira" }]
    }));
  }
  assert.deepEqual(runRules(root, project).findings.map(({ scene_id }) => scene_id), ["2-1"]);
  const preview = runRulesForScene(root, project, "2-1", sceneText(prose), { path: paths[1] });
  assert.deepEqual(preview.findings.map(({ scene_id }) => scene_id), ["2-1"]);
});
