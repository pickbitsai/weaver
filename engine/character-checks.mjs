// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Mark Pickering and PICKBITS LLC. Part of PickBits Weaver.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { countWords, sha256 } from "./manuscript.mjs";
import { namedCharacterIds, readSceneDocument } from "./voice.mjs";

export const CHARACTER_CHECKS_PATH = "quality/character-checks.json";
const SOURCE = "character-checks";
const POSITION = /^b(\d+)c(\d+)$/u;
const WORD = "[\\p{L}\\p{M}\\p{N}_]";
const nonEmpty = (value) => typeof value === "string" && Boolean(value.trim());
const object = (value) => value && typeof value === "object" && !Array.isArray(value);
const integer = (value) => Number.isSafeInteger(value) && value >= 0;
const positive = (value) => integer(value) && value > 0;
const position = (value) => typeof value === "number"
  ? [1, value] : typeof value === "string" ? value.match(POSITION)?.slice(1).map(Number) : undefined;
const validators = {
  text: [nonEmpty, "a non-empty string"],
  string: [(value) => typeof value === "string", "a string"],
  regex: [nonEmpty, "a non-empty regex source string"],
  count: [integer, "a non-negative integer"],
  book: [positive, "a positive integer"],
  position: [(value) => position(value)?.every(positive), 'a positive chapter number or "bNNcNN"'],
  severity: [(value) => ["block", "warn"].includes(value), "block or warn"],
  boolean: [(value) => typeof value === "boolean", "a boolean"],
  kind: [(value) => ["tic", "beat"].includes(value), "tic or beat"]
};
const fields = {
  voice: { name: "text", markers: [{ name: "text", pattern: "regex" }], kind: "kind" },
  dialectSubstitution: { speakers: ["text"], wrong: "regex", right: "text" },
  stutterMechanism: { character: "text" },
  clippedVoice: { character: "text" },
  registerShift: { speaker: "text", listener: "text", maxWords: "count" },
  titleAsAddress: { character: "text", title: "regex", from: "position" },
  mechanicContradiction: { character: "text", mechanic: "regex", banned: ["regex"] },
  secretStated: { character: "text", subjects: ["text"], claims: ["regex"], firstPerson: ["regex"] },
  unwantedDesire: { character: "text", permitted: ["text"], desire: ["regex"] },
  ticRepetition: { character: "text", filler: "regex", tell: "regex", limit: "count" },
  loreViolation: { subjects: ["text"], pattern: "regex", note: "text" },
  arcStages: { character: "text", book: "book", from: "position", to: "position", voice: "text" }
};
const optional = { _source: "string", severity: "severity", gate: "boolean", case_sensitive: "boolean", from: "position", to: "position" };
// A stage may only describe the voice (for reviewers); with no tooEarly patterns it raises nothing.
const typeOptional = { arcStages: { note: "text", tooEarly: [{ pattern: "regex", belongsTo: "text" }] } };

function compile(pattern, sensitive, { whole = false, global = false } = {}) {
  const source = whole ? `(?<!${WORD})(?:${pattern})(?!${WORD})` : pattern;
  return new RegExp(source, `u${sensitive ? "" : "i"}${global ? "g" : ""}`);
}

function validate(value, shape, label, errors, sensitive, optionalFields = {}) {
  if (Array.isArray(shape)) {
    if (!Array.isArray(value)) errors.push(`${label} must be an array`);
    else value.forEach((item, index) => validate(item, shape[0], `${label}[${index}]`, errors, sensitive));
  } else if (object(shape)) {
    if (!object(value)) {
      errors.push(`${label} must be an object`);
      return;
    }
    for (const [key, type] of Object.entries({ ...optionalFields, ...shape })) {
      if (!Object.hasOwn(shape, key) && value[key] === undefined) continue;
      validate(value[key], type, `${label}.${key}`, errors, sensitive);
    }
  } else {
    const [valid, description] = validators[shape];
    if (!valid(value)) errors.push(`${label} must be ${description}`);
    else if (shape === "regex") {
      try { compile(value, sensitive); }
      catch (error) { errors.push(`${label} has an invalid regex: ${error.message}`); }
    }
  }
}

export function loadCharacterChecks(root) {
  const path = join(root, CHARACTER_CHECKS_PATH);
  if (!existsSync(path)) return [];
  let document;
  try { document = JSON.parse(readFileSync(path, "utf8")); }
  catch (error) { throw new Error(`invalid ${CHARACTER_CHECKS_PATH}: ${error.message}`); }
  const entries = [];
  const errors = [];
  if (!object(document)) errors.push("expected an object keyed by check type");
  else for (const [type, list] of Object.entries(document)) {
    if (!Object.hasOwn(fields, type)) errors.push(`unknown check type ${type}`);
    else if (!Array.isArray(list)) errors.push(`${type} must be an array`);
    else list.forEach((entry, index) => {
      validate(entry, fields[type], `${type}[${index}]`, errors, entry?.case_sensitive, { ...optional, ...typeOptional[type] });
      entries.push({ type, entry, index, id: `${SOURCE}/${type}`, severity: entry?.severity ?? "warn" });
    });
  }
  if (errors.length) throw new Error(`invalid ${CHARACTER_CHECKS_PATH}:\n- ${errors.join("\n- ")}`);
  return entries;
}

const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
const namePattern = (name) => compile(escape(name), true, { whole: true });

function characterResolver(characters) {
  return (value) => {
    if (!value) return null;
    const match = value.toLowerCase();
    const exact = characters.find((character) => character.id === match || character.name === value);
    if (exact) return exact;
    const candidates = characters.filter(({ name, aliases }) => [name, ...aliases].some((term) => term.toLowerCase() === match));
    return candidates.length === 1 ? candidates[0] : { id: null, name: value };
  };
}

function sceneContext(root, project, scene, paragraphs, resolve, readPresence, names) {
  const pov = resolve(scene.pov);
  const lines = paragraphs.flatMap((paragraph) => paragraph.lines.map((line) => ({ ...line, paragraph })));
  const narration = paragraphs.flatMap((paragraph) => paragraph.segments.filter((segment) =>
    segment.scope === "narration" && segment.text.trim()).map((segment) => ({ ...segment, paragraph })));
  let listed = [];
  let documented = [];
  if (readPresence) {
    const path = join(root, project.outline_scene_root || "outline/scenes", `${scene.id}.md`);
    const outline = existsSync(path) ? readFileSync(path, "utf8") : "";
    listed = [...outline.matchAll(/^[\t ]*(?:[-*][\t ]+)?(?:\*\*)?(?:characters(?: present)?|present)(?:\*\*)?:(?:\*\*)?[\t ]*([^\r\n]+)/gimu)]
      .flatMap((match) => match[1].split(/[,;]/u).map((name) => resolve(name.trim())?.name));
    const present = readSceneDocument(root, project, scene)?.present;
    documented = Array.isArray(present) ? present.filter((id) => typeof id === "string") : [];
  }
  // Present: listed in the outline or the scene documentation, narrating the scene, or named in it by name or alias.
  return { scene, paragraphs, lines, narration, pov, present: (character) => listed.includes(character.name) ||
    Boolean(character.id && (documented.includes(character.id) || pov?.id === character.id)) ||
    paragraphs.some(({ text }) => names(character, text)) };
}

function applies(type, entry, chapter) {
  const from = position(entry.from);
  const to = position(entry.to);
  return (type !== "arcStages" || entry.book === 1) &&
    (!from || (from[0] === 1 && chapter >= from[1])) &&
    (!to || (to[0] === 1 && chapter <= to[1]));
}

function narrates(scene, character) {
  if (!scene.pov || !character) return false;
  return scene.pov.id && character.id ? scene.pov.id === character.id : scene.pov.name === character.name;
}

function characterText(scene, character) {
  const lines = character.id ? scene.lines.filter(({ speaker }) => speaker === character.id) : [];
  return narrates(scene, character) ? [...lines, ...scene.narration] : lines;
}

function shortQuote(text, match) {
  const start = match ? Math.max(0, match.index - 35) : 0;
  return text.slice(start, start + 120).replace(/\s+/gu, " ").trim();
}

function voiceFindings(entry, scenes, character, find, emit) {
  const groups = new Map();
  for (const scene of scenes) {
    const unit = entry.kind === "tic" ? scene.scene.chapter : scene.scene.id;
    if (!groups.has(unit)) groups.set(unit, []);
    groups.get(unit).push(...characterText(scene, character));
  }
  for (const parts of groups.values()) {
    const first = parts.find((part) => part.speaker) || parts[0];
    if (first && !parts.some(({ text }) => entry.markers.some(({ pattern }) => find(pattern, text)))) {
      emit(first, `${character.name} needs a ${entry.kind} marker (${entry.markers.map(({ name }) => name).join(", ")}).`);
    }
  }
}

function dialogueChecks(type, entry, scene, resolve, find, matches, emit, { names }) {
  switch (type) {
    case "dialectSubstitution": {
      const speakers = new Set(entry.speakers.map(resolve).map(({ name }) => name));
      for (const name of speakers) for (const part of characterText(scene, resolve(name))) {
        for (const match of matches(entry.wrong, part.text, true)) emit(part, `Use "${entry.right}" for ${name}.`, match);
      }
      break;
    }
    case "stutterMechanism":
    case "clippedVoice": {
      const character = resolve(entry.character);
      const lines = scene.lines.filter(({ speaker }) => speaker && speaker === character.id);
      for (const line of lines) {
        if (type === "clippedVoice") {
          for (const match of matches("like\\s+an?|as\\s+if|as\\s+though", line.text, true)) {
            emit(line, `Keep ${character.name}'s line clipped by removing the figurative comparison.`, match);
          }
        } else {
          for (const match of matches("(\\p{L})—\\1\\p{L}+", line.text, true)) {
            emit(line, "Use a hyphen for a repeated letter within a word.", match);
          }
          for (const match of matches("(\\p{L}+(?:['’]\\p{L}+)*)-\\1(?!['’]\\p{L})", line.text, true)) {
            emit(line, "Use an em dash for a repeated whole word.", match);
          }
        }
      }
      break;
    }
    case "registerShift": {
      const speaker = resolve(entry.speaker);
      const listener = resolve(entry.listener);
      if (!scene.present(speaker) || !scene.present(listener)) break;
      for (const [index, line] of scene.lines.entries()) {
        if (!line.speaker || line.speaker !== speaker.id || countWords(line.text) <= entry.maxWords) continue;
        if (names(listener, line.text) || (listener.id && scene.lines[index - 1]?.speaker === listener.id)) {
          emit(line, `${speaker.name}'s line to ${listener.name} exceeds ${entry.maxWords} words.`);
        }
      }
      break;
    }
    case "titleAsAddress": {
      const character = resolve(entry.character);
      if (!scene.present(character)) break;
      for (const line of scene.lines) for (const match of matches(entry.title, line.text, true)) {
        const before = line.text.slice(0, match.index).trimEnd();
        const after = line.text.slice(match.index + match[0].length).trimStart();
        if (!before || /^[.!?]*\s*$/u.test(after) || before.endsWith(",") || /^[,!?]/u.test(after)) {
          emit(line, `Avoid using "${match[0]}" as direct address in a scene with ${character.name}.`, match);
        }
      }
      break;
    }
    case "ticRepetition": {
      const character = resolve(entry.character);
      const parts = characterText(scene, character);
      const fillers = parts.filter((part) => part.speaker && find(entry.filler, part.text));
      const tells = [...new Map(parts.filter((part) => find(entry.tell, part.paragraph.text))
        .map((part) => [part.paragraph.number, part.paragraph])).values()].sort((a, b) => a.number - b.number);
      for (const line of fillers.slice(entry.limit)) emit(line, `${character.name}'s filler exceeds ${entry.limit} lines in this scene.`);
      for (const paragraph of tells.slice(entry.limit)) emit({ paragraph, text: paragraph.text },
        `${character.name}'s tell exceeds ${entry.limit} paragraphs in this scene.`, find(entry.tell, paragraph.text));
      break;
    }
    case "arcStages":
      for (const part of characterText(scene, resolve(entry.character))) for (const { pattern, belongsTo } of entry.tooEarly ?? []) {
        const match = find(pattern, part.text);
        if (match) emit(part, `This belongs to ${belongsTo}. The expected stage voice is ${entry.voice}.${entry.note ? ` ${entry.note}` : ""}`, match);
      }
      break;
  }
}

function paragraphChecks(type, entry, scene, resolve, characters, find, emit, { names, namedIds }) {
  const character = resolve(entry.character);
  const subjects = (entry.subjects || []).map(resolve);
  const permitted = (entry.permitted || []).map(resolve);
  const permittedIds = new Set(permitted.map(({ id }) => id).filter(Boolean));
  const pov = narrates(scene, character);
  for (const paragraph of scene.paragraphs) {
    const { text } = paragraph;
    const named = Boolean(character) && names(character, text);
    const narration = pov ? paragraph.segments.filter((segment) => segment.scope === "narration" && segment.text.trim()) : [];
    const subject = subjects.some((name) => names(name, text));
    // Another registry character, not this one and not permitted, named in the paragraph by name or alias.
    const other = type === "unwantedDesire" && [...namedIds(text)].some((id) => id !== character.id && !permittedIds.has(id));
    const first = (patterns, value = text) => {
      for (const pattern of patterns) {
        const match = find(pattern, value);
        if (match) return match;
      }
    };
    const report = (message, match) => emit({ text, paragraph }, message, match);
    const reportNarration = (message, patterns) => {
      for (const segment of narration) {
        const match = first(patterns, segment.text);
        if (match) {
          emit({ text: segment.text, paragraph }, message, match);
          return;
        }
      }
    };
    switch (type) {
      case "mechanicContradiction": {
        const match = (named || narration.length) && find(entry.mechanic, text) && first(entry.banned);
        if (match) report(`Check the mechanic for ${character.name}.`, match);
        break;
      }
      case "secretStated": {
        const message = `Keep ${character.name}'s secret implicit.`;
        // A subject ("the king", "she") anywhere in the paragraph, in any chapter: another narrator can state the secret too.
        const claim = (named || subject) && first(entry.claims);
        if (claim) report(message, claim);
        else reportNarration(message, entry.firstPerson);
        break;
      }
      case "unwantedDesire": {
        const message = `Check who ${character.name}'s desire is directed toward.`;
        const match = named && other && first(entry.desire);
        if (match) report(message, match);
        else if (!permitted.some((name) => names(name, text))) reportNarration(message, entry.desire);
        break;
      }
      case "loreViolation": {
        const match = subject && find(entry.pattern, text);
        if (match) report(entry.note, match);
        break;
      }
    }
  }
}

export function evaluateCharacterChecks(root, project, checks, scenes, selected, characterChapters, characters, prepare) {
  if (!checks.length) return [];
  const resolve = characterResolver(characters);
  const readPresence = checks.some(({ type }) => ["registerShift", "titleAsAddress"].includes(type));
  const chapterNumbers = new Set([...characterChapters, ...selected.map(({ chapter }) => chapter)]);
  const selectedIds = new Set(selected.map(({ id }) => id));
  // Character names match the registry name or any alias (as speaker attribution does); other names match as written.
  const namedCache = new Map();
  const namedIds = (text) => {
    if (!namedCache.has(text)) namedCache.set(text, namedCharacterIds(text, characters));
    return namedCache.get(text);
  };
  const names = (character, text) => character?.id ? namedIds(text).has(character.id) : Boolean(character?.name) && namePattern(character.name).test(text);
  const matchers = { names, namedIds };
  const contexts = scenes.filter(({ chapter }) => chapterNumbers.has(chapter))
    .map((scene) => sceneContext(root, project, scene, prepare(scene), resolve, readPresence, names));
  const findings = [];
  for (const { type, entry, index, id, severity } of checks) {
    const chapterTic = type === "voice" && entry.kind === "tic";
    const eligible = contexts.filter(({ scene }) => (chapterTic || selectedIds.has(scene.id)) && applies(type, entry, scene.chapter));
    const cache = new Map();
    const patternFor = (pattern, whole, global) => {
      const key = JSON.stringify([pattern, whole, global]);
      if (!cache.has(key)) cache.set(key, compile(pattern, entry.case_sensitive, { whole, global }));
      return cache.get(key);
    };
    const find = (pattern, text) => patternFor(pattern, false, false).exec(text);
    const matches = (pattern, text, whole) => text.matchAll(patternFor(pattern, whole, true));
    const { _source, severity: configuredSeverity, gate, ...conditions } = entry;
    const checkKey = sha256(JSON.stringify(conditions)).slice(0, 12);
    const occurrences = new Map();
    const emit = ({ paragraph, text }, message, match) => {
      const location = `${paragraph.scene.id}:${paragraph.number}`;
      const occurrence = (occurrences.get(location) || 0) + 1;
      occurrences.set(location, occurrence);
      const excerpt = shortQuote(text, match);
      findings.push({
        kind: "rule", source: SOURCE, rule_id: id, severity, scene_id: paragraph.scene.id,
        ...(gate === undefined ? {} : { gate }),
        chapter: paragraph.scene.chapter, paragraph: paragraph.number, excerpt,
        matched_text: match?.[0] ?? excerpt,
        ruling_key: `${id}:${index}:${checkKey}:${occurrence}`,
        message: _source ? `${message} (${_source})` : message,
        ...(chapterTic ? { unit: "chapter" } : {})
      });
    };
    if (type === "voice") voiceFindings(entry, eligible, resolve(entry.name), find, emit);
    else if (["mechanicContradiction", "secretStated", "unwantedDesire", "loreViolation"].includes(type)) {
      for (const scene of eligible) paragraphChecks(type, entry, scene, resolve, characters, find, emit, matchers);
    } else {
      for (const scene of eligible) dialogueChecks(type, entry, scene, resolve, find, matches, emit, matchers);
    }
  }
  return findings;
}
