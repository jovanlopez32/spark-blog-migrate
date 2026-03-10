const form = document.getElementById("migrate-form");
const statusEl = document.getElementById("status");
const summaryEl = document.getElementById("summary");
const resultsEl = document.getElementById("results");
const migrateBtn = document.getElementById("migrate-btn");
const fillExampleBtn = document.getElementById("fill-example-btn");
const progressWrapEl = document.getElementById("progress-wrap");
const progressBarEl = document.getElementById("progress-bar");
const progressTextEl = document.getElementById("progress-text");
const progressMetaEl = document.getElementById("progress-meta");

function setStatus(message, kind = "info") {
  const classes = {
    info: "text-neutral-700",
    success: "text-green-700",
    warn: "text-amber-700",
    error: "text-red-700",
  };
  statusEl.textContent = message;
  statusEl.className = `my-6 font-semibold ${classes[kind] || classes.info}`;
}

function escapeHtml(value) {
  return String(value || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/\"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function createClientMigrationId() {
  return `mig-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

function showProgress() {
  progressWrapEl.classList.remove("hidden");
}

function hideProgress() {
  progressWrapEl.classList.add("hidden");
}

function setProgress(percent, label, meta = "") {
  const safePercent = Math.max(0, Math.min(100, Number(percent) || 0));
  progressBarEl.style.width = `${safePercent}%`;
  progressTextEl.textContent = `${Math.round(safePercent)}%`;
  progressMetaEl.textContent = label ? `${label}${meta ? ` ${meta}` : ""}` : meta || "";
}

function extractLiveProgress(report) {
  const summary = report?.summary || {};
  const prepared = Number(summary.preparedCount || report?.posts?.length || 0);
  const completed = Number(summary.completed || 0);
  const processing = Number(summary.processing || 0);
  const success = Number(summary.success || 0);
  const failed = Number(summary.failed || 0);
  const skipped = Number(summary.skipped || 0);

  let percent = 5;
  if (prepared > 0) {
    percent = Math.round((completed / prepared) * 100);
  }

  const status = report?.status || "running";
  if (status === "completed" || status === "completed-with-errors" || status === "aborted-auth" || status === "aborted") {
    percent = 100;
  }

  return {
    percent,
    prepared,
    completed,
    processing,
    success,
    failed,
    skipped,
    status,
  };
}

function startProgressPolling(migrationId) {
  let timer = null;
  let stopped = false;

  const poll = async () => {
    if (stopped) {
      return;
    }

    try {
      const response = await fetch(`/api/migrations/${encodeURIComponent(migrationId)}`);
      if (response.status === 404) {
        setProgress(2, "Preparing migration batch...");
        return;
      }

      if (!response.ok) {
        return;
      }

      const report = await response.json();
      const progress = extractLiveProgress(report);
      const counter =
        progress.prepared > 0
          ? `(${progress.completed}/${progress.prepared} processed)`
          : "(collecting posts...)";

      if (progress.status === "aborted-auth" || progress.status === "aborted") {
        setProgress(100, "Migration aborted", counter);
        return;
      }

      if (progress.status === "completed" || progress.status === "completed-with-errors") {
        setProgress(100, "Migration finished", counter);
        return;
      }

      setProgress(
        Math.max(2, Math.min(99, progress.percent)),
        progress.processing > 0 ? `Migrating posts (${progress.processing} in progress)` : "Migrating posts",
        counter
      );
    } catch {
      // keep last visible progress state
    }
  };

  timer = setInterval(poll, 2000);
  poll();

  return () => {
    stopped = true;
    if (timer) {
      clearInterval(timer);
    }
  };
}

function renderSummary(data) {
  if (!data) {
    summaryEl.innerHTML = "";
    return;
  }

  const discovered = data.discoveredPostCount || 0;
  const prepared = data.preparedCount || 0;
  const scrapeErrors = data.scrapeErrorCount || 0;
  const migrated = data.migratedCount || 0;
  const skipped = data.skippedCount || 0;
  const migrationErrors = data.migrationErrorCount || 0;

  summaryEl.innerHTML = `
    <div class="bg-white border border-neutral-200 rounded-lg p-4">
      <p><strong>Migration ID:</strong> ${escapeHtml(data.migrationId || "-")}</p>
      <p><strong>Posts discovered:</strong> ${discovered}</p>
      <p><strong>Posts prepared:</strong> ${prepared}</p>
      <p><strong>Scrape errors:</strong> ${scrapeErrors}</p>
      <p><strong>Posts migrated:</strong> ${migrated}</p>
      <p><strong>Posts skipped:</strong> ${skipped}</p>
      <p><strong>Migration errors:</strong> ${migrationErrors}</p>
      <p><strong>Completed:</strong> ${migrated + skipped}/${prepared}</p>
      ${data.endpoint ? `<p class="mt-2"><strong>Endpoint:</strong> <code>${escapeHtml(data.endpoint)}</code></p>` : ""}
      ${data.reportPath ? `<p><strong>Report file:</strong> <code>${escapeHtml(data.reportPath)}</code></p>` : ""}
    </div>
  `;
}

function renderCompactResult(data) {
  const prepared = data?.preparedCount || 0;
  const migrated = data?.migratedCount || 0;
  const skipped = data?.skippedCount || 0;
  const failed = data?.migrationErrorCount || 0;

  resultsEl.innerHTML = `
    <div class="bg-white border border-neutral-200 rounded-lg p-4">
      <p><strong>Completed:</strong> ${migrated + skipped}/${prepared}</p>
      <p><strong>Skipped:</strong> ${skipped}</p>
      <p><strong>Failed:</strong> ${failed}</p>
      <p class="mt-2 text-neutral-600">See server console logs and the report file for per-post progress and retries.</p>
    </div>
  `;
}

fillExampleBtn.addEventListener("click", () => {
  document.getElementById("sourceUrl").value =
    "https://www.freedommarinecenter.com/blog";
  document.getElementById("clientId").value = "9019185";
});

const resumeForm = document.getElementById("resume-form");
const resumeBtn = document.getElementById("resume-btn");
const resumeSectionEl = document.getElementById("resume-section");

function showResumeSection(migrationId, clientId) {
  document.getElementById("resumeMigrationId").value = migrationId || "";
  document.getElementById("resumeClientId").value = clientId || "";
  document.getElementById("resumeBearerToken").value = "";
  resumeSectionEl.classList.remove("hidden");
}

function hideResumeSection() {
  resumeSectionEl.classList.add("hidden");
}

async function handleMigrationResponse(data, response) {
  if (!response.ok) {
    throw new Error(data.error || "Unknown error.");
  }

  const effectiveMigrationId = data.migrationId || "";
  const effectiveClientId = data.configuration?.clientId || document.getElementById("clientId").value.trim() || document.getElementById("resumeClientId").value.trim();

  if (data.aborted) {
    setStatus(
      `Migration aborted at ${data.abortAtPost || "unknown position"}: ${data.error || "Authentication failure."}`,
      "error"
    );
    setProgress(100, "Migration aborted", data.abortAtPost ? `(${data.abortAtPost})` : "");
    showResumeSection(effectiveMigrationId, effectiveClientId);
  } else if ((data.migrationErrorCount || 0) > 0) {
    setStatus(
      `Migration finished with errors. Migrated: ${data.migratedCount || 0}, Skipped: ${data.skippedCount || 0}, Failed: ${data.migrationErrorCount || 0}.`,
      "warn"
    );
    setProgress(100, "Migration finished with errors");
    showResumeSection(effectiveMigrationId, effectiveClientId);
  } else {
    setStatus(
      `Migration completed successfully. Migrated: ${data.migratedCount || 0}, Skipped: ${data.skippedCount || 0}.`,
      "success"
    );
    setProgress(100, "Migration completed");
    hideResumeSection();
  }

  renderSummary(data);
  renderCompactResult(data);
}

resumeForm.addEventListener("submit", async (event) => {
  event.preventDefault();

  const migrationId = document.getElementById("resumeMigrationId").value.trim();
  const clientId = document.getElementById("resumeClientId").value.trim();
  const bearerToken = document.getElementById("resumeBearerToken").value.trim();

  if (!migrationId || !clientId || !bearerToken) {
    setStatus("Please provide migration ID, clientId, and bearer token.", "error");
    return;
  }

  resumeBtn.disabled = true;
  migrateBtn.disabled = true;
  hideResumeSection();
  const newMigrationId = `resume-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
  setStatus("Resuming migration. Re-scraping incomplete posts...", "info");
  summaryEl.innerHTML = "";
  resultsEl.innerHTML = "";
  showProgress();
  setProgress(1, "Sending resume request...");
  const stopPolling = startProgressPolling(newMigrationId);

  try {
    const response = await fetch("/api/migrate/resume", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ migrationId, clientId, bearerToken }),
    });

    const data = await response.json();

    if (data.migrationId) {
      stopPolling();
      const stopFinalPolling = startProgressPolling(data.migrationId);
      await handleMigrationResponse(data, response);
      stopFinalPolling();
    } else {
      await handleMigrationResponse(data, response);
    }
  } catch (error) {
    setStatus(error.message || "Unexpected error.", "error");
    setProgress(100, "Resume failed");
  } finally {
    stopPolling();
    resumeBtn.disabled = false;
    migrateBtn.disabled = false;
  }
});

form.addEventListener("submit", async (event) => {
  event.preventDefault();

  const sourceUrl = document.getElementById("sourceUrl").value.trim();
  const clientId = document.getElementById("clientId").value.trim();
  const bearerToken = document.getElementById("bearerToken").value.trim();

  if (!sourceUrl || !clientId || !bearerToken) {
    setStatus("Please provide source URL, clientId, and bearer token.", "error");
    return;
  }

  migrateBtn.disabled = true;
  hideResumeSection();
  const migrationId = createClientMigrationId();
  setStatus("Starting migration. This may take a few minutes...", "info");
  summaryEl.innerHTML = "";
  resultsEl.innerHTML = "";
  showProgress();
  setProgress(1, "Sending migration request...");
  const stopPolling = startProgressPolling(migrationId);

  try {
    const response = await fetch("/api/migrate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sourceUrl, clientId, bearerToken, migrationId }),
    });

    const data = await response.json();
    await handleMigrationResponse(data, response);
  } catch (error) {
    setStatus(error.message || "Unexpected error.", "error");
    setProgress(100, "Migration failed");
  } finally {
    stopPolling();
    migrateBtn.disabled = false;
  }
});
