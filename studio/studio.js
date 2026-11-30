// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Mark Pickering and PICKBITS LLC. Part of PickBits Weaver.
const message = document.getElementById("action-message");
async function refresh() {
  const response = await fetch(location.pathname, { cache: "no-store" });
  if (!response.ok) return;
  const next = new DOMParser().parseFromString(await response.text(), "text/html");
  document.getElementById("main").replaceWith(next.getElementById("main"));
  document.querySelector("footer").replaceWith(next.querySelector("footer"));
  if (document.querySelector("[data-poll='1']")) schedulePoll();
}
async function post(route, data) {
  try {
    if (route === "/api/jobs" && document.getElementById("job-host")) data.host = document.getElementById("job-host").value;
    const response = await fetch(route, { method: "POST", headers: { "Content-Type": "application/json", "X-Weaver-Studio": "1" }, body: JSON.stringify(data) });
    const result = await response.json();
    if (route === "/api/picks" && response.ok) {
      const summary = document.getElementById("picks-summary");
      summary.textContent = result.message;
      document.getElementById("picks-result").hidden = false;
      message.textContent = "Picks import finished.";
      summary.scrollIntoView({ block: "start" });
      return;
    }
    message.textContent = result.error || result.message || "The action finished.";
    if (response.ok) await refresh();
  } catch { message.textContent = "The local studio did not respond. Reload the page and try again."; }
  message.scrollIntoView({ block: "nearest" });
}
document.addEventListener("submit", async (event) => {
  if (event.target.id !== "picks-import") return;
  event.preventDefault();
  const button = event.target.querySelector("button");
  const file = document.getElementById("picks-file").files[0];
  if (!file) return;
  const note = document.getElementById("picks-note").value;
  button.disabled = true;
  document.getElementById("picks-result").hidden = true;
  message.textContent = "Importing picks…";
  try {
    const picks = JSON.parse(await file.text());
    await post("/api/picks", { picks, note });
  } catch {
    message.textContent = "Choose a picks file containing valid JSON.";
  } finally {
    button.disabled = false;
  }
});
document.addEventListener("click", (event) => {
  const button = event.target.closest("button[data-action]");
  if (!button) return;
  const action = button.dataset.action;
  if (action === "confirm-undo") { document.getElementById("undo-confirm").hidden = false; button.hidden = true; return; }
  if (action === "cancel-undo") { document.getElementById("undo-confirm").hidden = true; document.getElementById("undo-start").hidden = false; return; }
  if (action === "ruling") post("/api/rulings", { id: button.dataset.id, decision: button.dataset.decision });
  if (action === "approve") post("/api/approve", { chapter: Number(button.dataset.chapter), note: document.getElementById(button.dataset.note).value });
  if (action === "reject") post("/api/reject", { chapter: Number(button.dataset.chapter) });
  if (action === "undo") post("/api/undo", {});
  if (action === "accept-state") post("/api/state/accept", {});
  if (action === "review-job") post("/api/jobs", { kind: "review", chapter: Number(document.getElementById("review-chapter").value) });
  if (action === "book-job") post("/api/jobs", { kind: "book" });
  if (action.startsWith("proposal-")) {
    const chapter = Number(button.dataset.chapter);
    const note = document.getElementById(`proposal-note-${chapter}`).value;
    if (action === "proposal-again") post("/api/jobs", { kind: "repair", chapter, note });
    if (action === "proposal-reject") post("/api/proposals/reject", { chapter, note });
    if (action === "proposal-accept") {
      const edits = [...document.querySelectorAll(`input[data-proposal="${chapter}"]:checked`)].map((input) => Number(input.value));
      post("/api/proposals/accept", { chapter, edits, note });
    }
  }
  if (action === "bootstrap-job") post("/api/jobs", { kind: "bootstrap" });
});
let pollTimer;
function schedulePoll() {
  clearTimeout(pollTimer);
  pollTimer = setTimeout(async () => {
    try {
      const response = await fetch("/api/jobs/current", { cache: "no-store" });
      if (response.ok) await refresh();
    } catch { message.textContent = "Job status is unavailable. Reload the page to reconnect."; }
  }, 2000);
}
if (document.querySelector("[data-poll='1']")) schedulePoll();
