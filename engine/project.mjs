// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Mark Pickering and PICKBITS LLC. Part of PickBits Weaver.
import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join, normalize } from "node:path";

export const PROJECT_FILE = "project.json";
export const PROJECT_ID_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

export function readProject(root) {
  const path = join(root, PROJECT_FILE);
  if (!existsSync(path)) throw new Error(`missing ${PROJECT_FILE} in ${root}`);
  const project = readJson(path);
  const errors = validateProject(project);
  if (errors.length) throw new Error(`invalid ${PROJECT_FILE}:\n- ${errors.join("\n- ")}`);
  return project;
}

export function validateProject(project) {
  const errors = [];
  for (const key of ["project_id", "kind", "title", "source_root", "state_root", "release_root"]) {
    if (!project?.[key]) errors.push(`${key} is required`);
  }
  if (project?.version !== 1) errors.push("version must be 1");
  if (project?.kind !== "book") errors.push("kind must be book");
  if (project?.approve_refuses_on !== undefined &&
    (!Array.isArray(project.approve_refuses_on) || project.approve_refuses_on.some((severity) => !["block", "warn"].includes(severity)))) {
    errors.push("approve_refuses_on must be an array containing only block or warn");
  }
  if (project?.project_id && !PROJECT_ID_PATTERN.test(project.project_id)) {
    errors.push("project_id must use lowercase letters, numbers, and hyphens");
  }
  for (const key of ["source_root", "state_root", "release_root", "reader_state_path", "outline_scene_root"]) {
    const value = project?.[key];
    if (!value) continue;
    if (isAbsolute(value) || normalize(value).split(/[\\/]/).includes("..")) {
      errors.push(`${key} must stay inside the project root`);
    }
  }
  if (project?.host !== undefined) {
    if (!project.host || typeof project.host !== "object" || Array.isArray(project.host)) errors.push("host must be an object");
    else {
      if (project.host.kind !== undefined && !["claude", "codex"].includes(project.host.kind)) errors.push("host.kind must be claude or codex");
      if (project.host.reasoning_effort !== undefined && (typeof project.host.reasoning_effort !== "string" || !/^[a-z]+$/u.test(project.host.reasoning_effort))) errors.push("host.reasoning_effort must name a reasoning level supported by the model");
      if (project.host.command !== undefined && (typeof project.host.command !== "string" || !project.host.command.trim())) errors.push("host.command must be a non-empty string");
      if (project.host.args !== undefined && (!Array.isArray(project.host.args) || project.host.args.some((arg) => typeof arg !== "string"))) errors.push("host.args must be a string array");
      if (project.host.concurrency !== undefined && (!Number.isInteger(project.host.concurrency) || project.host.concurrency < 1 || project.host.concurrency > 4)) errors.push("host.concurrency must be an integer from 1 to 4");
      if (project.host.timeout_seconds !== undefined && (!Number.isInteger(project.host.timeout_seconds) || project.host.timeout_seconds < 1)) errors.push("host.timeout_seconds must be a positive integer");
    }
  }
  if (project?.hosts !== undefined && (!Array.isArray(project.hosts) || project.hosts.some((kind) => !["claude", "codex"].includes(kind)))) errors.push("hosts must be an array containing claude and/or codex");
  if (project?.studio !== undefined) {
    if (!project.studio || typeof project.studio !== "object" || Array.isArray(project.studio)) errors.push("studio must be an object");
    else if (project.studio.port !== undefined && (!Number.isInteger(project.studio.port) || project.studio.port < 1 || project.studio.port > 65535)) errors.push("studio.port must be an integer from 1 to 65535");
  }
  if (project?.repair !== undefined && (!project.repair || typeof project.repair !== "object" || Array.isArray(project.repair))) errors.push("repair must be an object");
  if (project?.repair?.max_growth_words !== undefined && (!Number.isInteger(project.repair.max_growth_words) || project.repair.max_growth_words < 0)) errors.push("repair.max_growth_words must be a non-negative integer");
  if (project?.run?.retry?.delays_seconds !== undefined) {
    const waits = project.run.retry.delays_seconds;
    if (!Array.isArray(waits) || waits.length !== 2 || waits.some((value) => !Number.isFinite(value) || value < 0)) errors.push("run.retry.delays_seconds must contain two non-negative waits");
  }
  return errors;
}
