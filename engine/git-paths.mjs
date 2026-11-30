// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Mark Pickering and PICKBITS LLC. Part of PickBits Weaver.
import { spawnSync } from "node:child_process";

const prefixes = new Map();

export function bookGitPrefix(root) {
  if (prefixes.has(root)) return prefixes.get(root);
  const result = spawnSync("git", ["-C", root, "rev-parse", "--show-prefix"], {
    encoding: "utf8", stdio: ["ignore", "pipe", "pipe"]
  });
  if (result.status !== 0) throw new Error(`could not locate the book in Git: ${(result.stderr || "").trim()}`);
  const prefix = result.stdout.replace(/\r?\n$/u, "");
  prefixes.set(root, prefix);
  return prefix;
}

export function bookStatusRecords(root, output) {
  const prefix = bookGitPrefix(root);
  const records = [];
  const parts = output.split("\0");
  for (let index = 0; index < parts.length; index += 1) {
    const entry = parts[index];
    if (!entry) continue;
    const status = entry.slice(0, 2);
    const paths = [entry.slice(3)];
    if (/[RC]/u.test(status) && parts[index + 1]) paths.push(parts[++index]);
    for (const path of paths) {
      if (path && path.startsWith(prefix)) records.push({ status, path: path.slice(prefix.length).replaceAll("\\", "/") });
    }
  }
  return records;
}
