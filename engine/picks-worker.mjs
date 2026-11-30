// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Mark Pickering and PICKBITS LLC. Part of PickBits Weaver.
import { parentPort, workerData } from "node:worker_threads";
import { importPicks } from "./picks.mjs";
import { readProject } from "./project.mjs";

const { root, picks, note } = workerData;
const result = importPicks(root, readProject(root), picks, {
  note,
  onProgress: (progress) => parentPort.postMessage({ progress })
});
parentPort.postMessage({ result });
