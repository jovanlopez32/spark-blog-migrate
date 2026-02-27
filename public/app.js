const form = document.getElementById("migrate-form");
const statusEl = document.getElementById("status");
const summaryEl = document.getElementById("summary");
const resultsEl = document.getElementById("results");
const migrateBtn = document.getElementById("migrate-btn");
const fillExampleBtn = document.getElementById("fill-example-btn");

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
  setStatus("Starting migration. This may take a few minutes...", "info");
  summaryEl.innerHTML = "";
  resultsEl.innerHTML = "";

  try {
    const response = await fetch("/api/migrate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sourceUrl, clientId, bearerToken }),
    });

    const data = await response.json();
    if (!response.ok) {
      throw new Error(data.error || "Unknown error.");
    }

    if ((data.migrationErrorCount || 0) > 0) {
      setStatus(
        `Migration finished with errors. Migrated: ${data.migratedCount || 0}, Skipped: ${data.skippedCount || 0}, Failed: ${data.migrationErrorCount || 0}.`,
        "warn"
      );
    } else {
      setStatus(
        `Migration completed successfully. Migrated: ${data.migratedCount || 0}, Skipped: ${data.skippedCount || 0}.`,
        "success"
      );
    }

    renderSummary(data);
    renderCompactResult(data);
  } catch (error) {
    setStatus(error.message || "Unexpected error.", "error");
  } finally {
    migrateBtn.disabled = false;
  }
});
