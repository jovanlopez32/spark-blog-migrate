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
const migrationsListEl = document.getElementById("migrations-list");
const refreshMigrationsBtn = document.getElementById("refresh-migrations");
const resumeBannerEl = document.getElementById("resume-banner");
const resumeIdEl = document.getElementById("resume-id");
const cancelResumeBtn = document.getElementById("cancel-resume");
const sourceUrlEl = document.getElementById("sourceUrl");
const targetSiteUrlEl = document.getElementById("targetSiteUrl");
const clientIdEl = document.getElementById("clientId");
const bearerTokenEl = document.getElementById("bearerToken");

let resumeMigrationId = null;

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

function formatDateTime(iso) {
  if (!iso) {
    return "-";
  }
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return "-";
  }
  return date.toLocaleString();
}

function hostOf(url) {
  try {
    return new URL(url).host;
  } catch {
    return url || "";
  }
}

function statusMeta(status) {
  const map = {
    completed: { label: "Completada", classes: "bg-green-100 text-green-800" },
    "completed-with-errors": { label: "Con errores", classes: "bg-amber-100 text-amber-800" },
    "aborted-auth": { label: "Token expirado", classes: "bg-red-100 text-red-800" },
    aborted: { label: "Detenida", classes: "bg-red-100 text-red-800" },
    running: { label: "En curso", classes: "bg-blue-100 text-blue-800" },
    initializing: { label: "Iniciando", classes: "bg-neutral-100 text-neutral-700" },
  };
  return map[status] || { label: status || "Desconocido", classes: "bg-neutral-100 text-neutral-700" };
}

function renderMigrations(runs) {
  if (!Array.isArray(runs) || runs.length === 0) {
    migrationsListEl.innerHTML = `<p class="text-xs text-neutral-400">No hay migraciones todavía.</p>`;
    return;
  }

  migrationsListEl.innerHTML = runs
    .map((run) => {
      const meta = statusMeta(run.status);
      const s = run.summary || {};
      const done = Number(s.completed || 0);
      const prepared = Number(s.preparedCount || 0);
      const isSelected = resumeMigrationId && run.migrationId === resumeMigrationId;

      const resumeBtn = run.resumable
        ? `<button type="button" data-resume-id="${escapeHtml(run.migrationId)}"
             class="flex-1 text-xs bg-neutral-800 text-neutral-100 px-2 py-1.5 rounded-md cursor-pointer hover:bg-neutral-600 transition">
             Continuar
           </button>`
        : "";

      const deleteBtn = `<button type="button" data-delete-id="${escapeHtml(run.migrationId)}"
             class="${run.resumable ? "" : "flex-1 "}text-xs bg-white border border-red-300 text-red-700 px-2 py-1.5 rounded-md cursor-pointer hover:bg-red-50 transition">
             Eliminar
           </button>`;

      return `
        <div class="border ${isSelected ? "border-neutral-800 ring-1 ring-neutral-800" : "border-neutral-200"} rounded-lg p-3 bg-white">
          <div class="flex items-center justify-between gap-2">
            <span class="text-[11px] font-medium px-2 py-0.5 rounded-full ${meta.classes}">${escapeHtml(meta.label)}</span>
            <span class="text-xs text-neutral-600">${done}/${prepared}</span>
          </div>
          <p class="mt-1.5 text-xs font-mono text-neutral-800 break-all">${escapeHtml(run.migrationId)}</p>
          <p class="mt-1 text-[11px] text-neutral-500">${escapeHtml(hostOf(run.sourceUrl))}</p>
          <p class="mt-1 text-[11px] text-neutral-500">Inicio: ${escapeHtml(formatDateTime(run.startedAt))}</p>
          <p class="text-[11px] text-neutral-400">Actualizada: ${escapeHtml(formatDateTime(run.updatedAt))}</p>
          <div class="mt-2 flex gap-2">
            ${resumeBtn}
            ${deleteBtn}
          </div>
        </div>
      `;
    })
    .join("");

  migrationsListEl.querySelectorAll("[data-resume-id]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const id = btn.getAttribute("data-resume-id");
      const run = runs.find((item) => item.migrationId === id);
      if (run) {
        enterResumeMode(run);
      }
    });
  });

  migrationsListEl.querySelectorAll("[data-delete-id]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const id = btn.getAttribute("data-delete-id");
      deleteMigration(id);
    });
  });
}

async function deleteMigration(migrationId) {
  if (!migrationId) {
    return;
  }
  if (!window.confirm(`¿Eliminar el archivo de la migración ${migrationId}? Esta acción no se puede deshacer.`)) {
    return;
  }

  try {
    const response = await fetch(`/api/migrations/${encodeURIComponent(migrationId)}`, {
      method: "DELETE",
    });
    if (!response.ok) {
      const data = await response.json().catch(() => ({}));
      setStatus(data.error || "No se pudo eliminar la migración.", "error");
      return;
    }

    // If we just deleted the run being resumed, drop resume mode.
    if (resumeMigrationId === migrationId) {
      exitResumeMode();
    }
    setStatus(`Migración ${migrationId} eliminada.`, "info");
    loadMigrations();
  } catch {
    setStatus("Error de red al eliminar la migración.", "error");
  }
}

async function loadMigrations() {
  try {
    const response = await fetch("/api/migrations");
    if (!response.ok) {
      return;
    }
    const data = await response.json();
    renderMigrations(data.runs || []);
  } catch {
    // keep the last rendered list on transient errors
  }
}

function enterResumeMode(run) {
  resumeMigrationId = run.migrationId;
  sourceUrlEl.value = run.sourceUrl || "";
  targetSiteUrlEl.value = run.targetSiteUrl || "";
  clientIdEl.value = run.clientId || "";
  bearerTokenEl.value = "";

  resumeIdEl.textContent = run.migrationId;
  resumeBannerEl.classList.remove("hidden");
  migrateBtn.textContent = "Continuar migración";

  bearerTokenEl.focus();
  resumeBannerEl.scrollIntoView({ behavior: "smooth", block: "center" });
  setStatus(`Reanudando ${run.migrationId}. Ingresa el token y presiona "Continuar migración".`, "info");
  loadMigrations();
}

function exitResumeMode() {
  resumeMigrationId = null;
  resumeBannerEl.classList.add("hidden");
  migrateBtn.textContent = "Run Migration";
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
      ${
        data.targetSiteUrl
          ? `<p><strong>Links remapped:</strong> ${data.linkMatchedCount || 0} matched, ${data.linkUnmatchedCount || 0} kept as original (see <code>linkMapping</code> in the report file)</p>`
          : ""
      }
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
    "https://www.rivervalleymarine.com/blog";
  document.getElementById("targetSiteUrl").value =
    "https://2v2j2d28.dealerspike-clients.com";
  document.getElementById("clientId").value = "9019185";
});

form.addEventListener("submit", async (event) => {
  event.preventDefault();

  const sourceUrl = document.getElementById("sourceUrl").value.trim();
  const targetSiteUrl = document.getElementById("targetSiteUrl").value.trim();
  const clientId = document.getElementById("clientId").value.trim();
  const bearerToken = document.getElementById("bearerToken").value.trim();

  if (!sourceUrl || !targetSiteUrl || !clientId || !bearerToken) {
    setStatus("Please provide source URL, new site URL, clientId, and bearer token.", "error");
    return;
  }

  migrateBtn.disabled = true;
  const isResume = Boolean(resumeMigrationId);
  const migrationId = resumeMigrationId || createClientMigrationId();
  setStatus(
    isResume
      ? `Reanudando migración ${migrationId}. Continuando con los posts pendientes...`
      : "Starting migration. This may take a few minutes...",
    "info"
  );
  summaryEl.innerHTML = "";
  resultsEl.innerHTML = "";
  showProgress();
  setProgress(1, isResume ? "Reanudando migración..." : "Sending migration request...");
  const stopPolling = startProgressPolling(migrationId);

  try {
    const response = await fetch("/api/migrate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sourceUrl, targetSiteUrl, clientId, bearerToken, migrationId, resume: isResume }),
    });

    const data = await response.json();
    if (!response.ok) {
      throw new Error(data.error || "Unknown error.");
    }

    if (data.aborted) {
      setStatus(
        `Migration aborted at ${data.abortAtPost || "unknown position"}: ${data.error || "Authentication failure."}`,
        "error"
      );
      setProgress(100, "Migration aborted", data.abortAtPost ? `(${data.abortAtPost})` : "");
    } else if ((data.migrationErrorCount || 0) > 0) {
      setStatus(
        `Migration finished with errors. Migrated: ${data.migratedCount || 0}, Skipped: ${data.skippedCount || 0}, Failed: ${data.migrationErrorCount || 0}.`,
        "warn"
      );
      setProgress(100, "Migration finished with errors");
    } else {
      setStatus(
        `Migration completed successfully. Migrated: ${data.migratedCount || 0}, Skipped: ${data.skippedCount || 0}.`,
        "success"
      );
      setProgress(100, "Migration completed");
    }

    renderSummary(data);
    renderCompactResult(data);
  } catch (error) {
    setStatus(error.message || "Unexpected error.", "error");
    setProgress(100, "Migration failed");
  } finally {
    stopPolling();
    migrateBtn.disabled = false;
    exitResumeMode();
    loadMigrations();
  }
});

refreshMigrationsBtn.addEventListener("click", loadMigrations);
cancelResumeBtn.addEventListener("click", () => {
  exitResumeMode();
  setStatus("Reanudación cancelada.", "info");
});

loadMigrations();
setInterval(loadMigrations, 5000);
