const express = require("express");
const axios = require("axios");
const FormData = require("form-data");
const cheerio = require("cheerio");
const fs = require("fs");
const path = require("path");
const { prepareMigrationBatch } = require("./scrapper");

const app = express();
const PORT = process.env.PORT || 3000;
const MAX_DURATION_MS = 3 * 60 * 60 * 1000;
const REPORTS_DIR = path.join(__dirname, "..", "migration-runs");

const REQUEST_POLICY = {
  cmsMinDelayMs: 700,
  sourceImageMinDelayMs: 400,
  maxAttempts: 6,
  baseBackoffMs: 1500,
  maxBackoffMs: 45000,
  requestTimeoutMs: 45000,
};

const FIXED_CONFIG = {
  cmsBaseUrl: "https://squidex-rsp.ari.production.ldv-svcs.live",
  schemaName: "blog",
  locale: "iv",
  publish: true,
  uploadImages: true,
  maxPosts: 2000,
  maxPages: 300,
  fieldMap: {
    title: "title",
    htmlTitle: "htmlTitle",
    slug: "slug",
    fullText: "fullText",
    shortText: "shortText",
    image: "image",
    imageAltTag: "imageAltTag",
    metaDescription: "metaDescription",
    metaKeywords: "metaKeywords",
    displayDate: "displayDate",
    category: "category",
    tags: "tags",
    author: "author",
  },
};

app.use(express.json({ limit: "5mb" }));
app.use(express.static(path.join(__dirname, "..", "public")));

function createMigrationId() {
  return `mig-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

function log(level, migrationId, message, meta = null) {
  const ts = new Date().toISOString();
  const idPart = migrationId ? ` [${migrationId}]` : "";
  const base = `[${ts}] [${level}]${idPart} ${message}`;

  if (meta && Object.keys(meta).length > 0) {
    console.log(`${base} ${JSON.stringify(meta)}`);
    return;
  }

  console.log(base);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseRetryAfterMs(value) {
  if (!value) {
    return 0;
  }

  const text = String(value).trim();
  if (!text) {
    return 0;
  }

  if (/^\d+$/.test(text)) {
    return Math.max(0, Number(text) * 1000);
  }

  const parsedDate = Date.parse(text);
  if (Number.isNaN(parsedDate)) {
    return 0;
  }

  return Math.max(0, parsedDate - Date.now());
}

function isRetriableStatus(status) {
  return status === 408 || status === 429 || status === 500 || status === 502 || status === 503 || status === 504;
}

function isRetriableError(error) {
  if (!error) {
    return false;
  }

  if (error.response?.status) {
    return isRetriableStatus(error.response.status);
  }

  const code = String(error.code || "").toUpperCase();
  if (["ECONNRESET", "ECONNABORTED", "ETIMEDOUT", "EAI_AGAIN", "ENOTFOUND", "ECONNREFUSED"].includes(code)) {
    return true;
  }

  return /timeout|network error|socket hang up/i.test(String(error.message || ""));
}

function computeRetryDelayMs(error, attempt) {
  const retryAfter = parseRetryAfterMs(error?.response?.headers?.["retry-after"]);
  if (retryAfter > 0) {
    return Math.min(REQUEST_POLICY.maxBackoffMs, retryAfter);
  }

  const expBackoff = Math.min(
    REQUEST_POLICY.maxBackoffMs,
    REQUEST_POLICY.baseBackoffMs * Math.pow(2, Math.max(0, attempt - 1))
  );
  const jitter = Math.floor(Math.random() * 500);
  return expBackoff + jitter;
}

function createRequestPacer(minDelayMs) {
  let nextAllowedAt = 0;

  return async () => {
    if (!minDelayMs || minDelayMs <= 0) {
      return;
    }

    const now = Date.now();
    if (now < nextAllowedAt) {
      await sleep(nextAllowedAt - now);
    }

    nextAllowedAt = Date.now() + minDelayMs;
  };
}

async function withRetries({ migrationId, label, request, maxAttempts = REQUEST_POLICY.maxAttempts }) {
  let lastError = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      return await request(attempt);
    } catch (error) {
      lastError = error;
      if (!isRetriableError(error) || attempt >= maxAttempts) {
        break;
      }

      const waitMs = computeRetryDelayMs(error, attempt);
      const parsed = extractAxiosError(error);

      log("WARN", migrationId, `${label} failed, retrying`, {
        attempt,
        maxAttempts,
        waitMs,
        status: parsed.status,
        message: parsed.message,
      });

      await sleep(waitMs);
    }
  }

  throw lastError;
}

function ensureReportsDirectory() {
  if (!fs.existsSync(REPORTS_DIR)) {
    fs.mkdirSync(REPORTS_DIR, { recursive: true });
  }
}

function getReportPath(migrationId) {
  return path.join(REPORTS_DIR, `${migrationId}.json`);
}

function countByStatus(items, status) {
  return items.filter((item) => item.status === status).length;
}

function summarizeReportPosts(posts) {
  return {
    pending: countByStatus(posts, "pending"),
    processing: countByStatus(posts, "processing"),
    success: countByStatus(posts, "success"),
    failed: countByStatus(posts, "failed"),
    skipped: countByStatus(posts, "skipped"),
  };
}

function persistReport(reportPath, report) {
  const postSummary = summarizeReportPosts(report.posts);
  const completed = postSummary.success + postSummary.failed + postSummary.skipped;

  const output = {
    ...report,
    summary: {
      ...report.summary,
      ...postSummary,
      completed,
      remaining: Math.max(0, report.posts.length - completed),
    },
    updatedAt: new Date().toISOString(),
  };

  fs.writeFileSync(reportPath, JSON.stringify(output, null, 2), "utf8");
}

function safeJsonString(value) {
  try {
    return JSON.stringify(value || {}).toLowerCase();
  } catch {
    return "";
  }
}

function isDuplicateSlugError(parsedError) {
  if (!parsedError || ![400, 409].includes(parsedError.status || 0)) {
    return false;
  }

  const text = `${String(parsedError.message || "").toLowerCase()} ${safeJsonString(
    parsedError.details
  )}`;

  return (
    text.includes("slug") &&
    (text.includes("already exists") ||
      text.includes("alreadyexist") ||
      text.includes("must be unique") ||
      text.includes("has already been taken") ||
      text.includes("is unique"))
  );
}

function normalizeStartUrl(raw) {
  if (!raw) return "";
  const trimmed = raw.trim();
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  return `http://${trimmed}`;
}

function resolveUrl(baseUrl, rawUrl) {
  try {
    return new URL(rawUrl, baseUrl).toString();
  } catch {
    return "";
  }
}

function normalizeBearerToken(rawToken) {
  if (typeof rawToken !== "string") {
    return "";
  }

  return rawToken
    .trim()
    .replace(/^Bearer\s+/i, "")
    .replace(/^\"+|\"+$/g, "")
    .trim();
}

function buildSquidexEndpoint(cmsBaseUrl, clientId, schemaName, publish) {
  const normalizedBase = normalizeStartUrl(cmsBaseUrl);
  if (!normalizedBase) {
    throw new Error("Invalid CMS base URL.");
  }

  const url = new URL(normalizedBase);
  const cleanPath = url.pathname.replace(/\/+$/g, "");

  if (/\/api\/content$/i.test(cleanPath)) {
    url.pathname = `${cleanPath}/${encodeURIComponent(clientId)}/${encodeURIComponent(
      schemaName
    )}`;
  } else {
    url.pathname = `${cleanPath}/api/content/${encodeURIComponent(
      clientId
    )}/${encodeURIComponent(schemaName)}`;
  }

  url.searchParams.set("publish", publish ? "true" : "false");
  return url.toString();
}

function buildAssetEndpointCandidates(cmsBaseUrl, clientId) {
  const normalizedBase = normalizeStartUrl(cmsBaseUrl);
  if (!normalizedBase) {
    throw new Error("Invalid CMS base URL.");
  }

  const baseUrl = new URL(normalizedBase);
  const cleanPath = baseUrl.pathname.replace(/\/+$/g, "");
  const appId = encodeURIComponent(clientId);

  const toAbsolute = (pathname) => {
    const target = new URL(baseUrl.toString());
    target.pathname = pathname;
    target.search = "";
    return target.toString();
  };

  return [
    toAbsolute(`${cleanPath}/api/apps/${appId}/assets`),
    toAbsolute(`${cleanPath}/api/assets/${appId}`),
  ];
}

function buildAssetPublicUrl(cmsBaseUrl, assetId) {
  const normalizedBase = normalizeStartUrl(cmsBaseUrl);
  if (!normalizedBase) {
    throw new Error("Invalid CMS base URL.");
  }

  const url = new URL(normalizedBase);
  const cleanPath = url.pathname.replace(/\/+$/g, "");
  url.pathname = `${cleanPath}/api/assets/${encodeURIComponent(assetId)}`;
  url.search = "";
  return url.toString();
}

function getFileNameFromImageUrl(imageUrl, fallbackBase = "featured-image") {
  try {
    const parsed = new URL(imageUrl);
    const fileName = parsed.pathname.split("/").filter(Boolean).pop() || "";
    if (fileName.includes(".")) {
      return fileName.slice(0, 200);
    }
  } catch {
    // ignored
  }

  return `${fallbackBase}.jpg`;
}

async function uploadAssetUsingRemoteUrl({
  migrationId,
  endpoints,
  imageUrl,
  assetName,
  bearerToken,
  cmsPacer,
}) {
  let lastError = null;

  for (const endpoint of endpoints) {
    try {
      const response = await withRetries({
        migrationId,
        label: "Asset upload by remote URL",
        request: async () => {
          await cmsPacer();
          const form = new FormData();
          form.append("url", imageUrl);
          form.append("name", assetName);

          return axios.post(endpoint, form, {
            timeout: REQUEST_POLICY.requestTimeoutMs,
            headers: {
              ...form.getHeaders(),
              Authorization: `Bearer ${bearerToken}`,
            },
          });
        },
      });

      if (response.data?.id) {
        return {
          id: response.data.id,
          endpoint,
          mode: "url",
          response: response.data,
        };
      }
    } catch (error) {
      lastError = error;
    }
  }

  if (lastError) {
    throw lastError;
  }

  throw new Error("Unable to upload asset using URL.");
}

async function uploadAssetUsingBinary({
  migrationId,
  endpoints,
  imageUrl,
  assetName,
  bearerToken,
  cmsPacer,
  sourceImagePacer,
}) {
  const imageResponse = await withRetries({
    migrationId,
    label: "Source image download",
    request: async () => {
      await sourceImagePacer();
      return axios.get(imageUrl, {
        timeout: REQUEST_POLICY.requestTimeoutMs,
        responseType: "arraybuffer",
      });
    },
  });
  const buffer = Buffer.from(imageResponse.data);
  const contentType = imageResponse.headers["content-type"] || "application/octet-stream";
  let lastError = null;

  for (const endpoint of endpoints) {
    try {
      const response = await withRetries({
        migrationId,
        label: "Asset upload by binary",
        request: async () => {
          await cmsPacer();
          const form = new FormData();
          form.append("file", buffer, {
            filename: assetName,
            contentType,
          });
          form.append("name", assetName);

          return axios.post(endpoint, form, {
            timeout: REQUEST_POLICY.requestTimeoutMs,
            maxBodyLength: Infinity,
            headers: {
              ...form.getHeaders(),
              Authorization: `Bearer ${bearerToken}`,
            },
          });
        },
      });

      if (response.data?.id) {
        return {
          id: response.data.id,
          endpoint,
          mode: "file",
          response: response.data,
        };
      }
    } catch (error) {
      lastError = error;
    }
  }

  if (lastError) {
    throw lastError;
  }

  throw new Error("Unable to upload asset binary.");
}

async function uploadAssetFromImageUrl({
  migrationId,
  cmsBaseUrl,
  clientId,
  imageUrl,
  assetName,
  bearerToken,
  cmsPacer,
  sourceImagePacer,
}) {
  const endpoints = buildAssetEndpointCandidates(cmsBaseUrl, clientId);

  try {
    return await uploadAssetUsingRemoteUrl({
      migrationId,
      endpoints,
      imageUrl,
      assetName,
      bearerToken,
      cmsPacer,
    });
  } catch (errorUrlUpload) {
    try {
      return await uploadAssetUsingBinary({
        migrationId,
        endpoints,
        imageUrl,
        assetName,
        bearerToken,
        cmsPacer,
        sourceImagePacer,
      });
    } catch (errorBinaryUpload) {
      throw errorBinaryUpload || errorUrlUpload;
    }
  }
}

async function uploadAssetBinaryOnlyFromImageUrl({
  migrationId,
  cmsBaseUrl,
  clientId,
  imageUrl,
  assetName,
  bearerToken,
  cmsPacer,
  sourceImagePacer,
}) {
  const endpoints = buildAssetEndpointCandidates(cmsBaseUrl, clientId);
  return uploadAssetUsingBinary({
    migrationId,
    endpoints,
    imageUrl,
    assetName,
    bearerToken,
    cmsPacer,
    sourceImagePacer,
  });
}

async function replaceBodyImagesWithUploadedAssets({
  migrationId,
  progress,
  htmlValue,
  postSourceUrl,
  cmsBaseUrl,
  clientId,
  bearerToken,
  imageCache,
  cmsPacer,
  sourceImagePacer,
}) {
  const bodyRootId = "__migrate_body_root__";
  const $ = cheerio.load(`<div id="${bodyRootId}"></div>`);
  const bodyRoot = $(`#${bodyRootId}`);
  bodyRoot.html(htmlValue || "");

  const warnings = [];
  let uploadedCount = 0;
  let removedCount = 0;
  let reusedCount = 0;

  const images = bodyRoot.find("img[src]").toArray();

  for (let i = 0; i < images.length; i += 1) {
    const node = images[i];
    const el = $(node);
    const src = (el.attr("src") || "").trim();

    if (!src || /^data:/i.test(src)) {
      el.remove();
      removedCount += 1;
      continue;
    }

    const resolvedSrc = resolveUrl(postSourceUrl, src);
    if (!resolvedSrc) {
      el.remove();
      removedCount += 1;
      warnings.push(`Invalid image URL in body: ${src}`);
      continue;
    }

    if (imageCache.has(resolvedSrc)) {
      const cachedAssetId = imageCache.get(resolvedSrc);
      el.attr("src", buildAssetPublicUrl(cmsBaseUrl, cachedAssetId));
      reusedCount += 1;
      continue;
    }

    try {
      const upload = await uploadAssetBinaryOnlyFromImageUrl({
        migrationId,
        cmsBaseUrl,
        clientId,
        imageUrl: resolvedSrc,
        assetName: getFileNameFromImageUrl(
          resolvedSrc,
          `body-image-${progress.replace("/", "-")}-${i + 1}`
        ),
        bearerToken,
        cmsPacer,
        sourceImagePacer,
      });

      imageCache.set(resolvedSrc, upload.id);
      el.attr("src", buildAssetPublicUrl(cmsBaseUrl, upload.id));
      uploadedCount += 1;
    } catch (error) {
      const parsed = extractAxiosError(error);
      el.remove();
      removedCount += 1;
      warnings.push(`Body image upload failed (${parsed.status || "n/a"}): ${parsed.message}`);

      log("WARN", migrationId, `Body image upload failed for post ${progress}`, {
        imageUrl: resolvedSrc,
        status: parsed.status,
        message: parsed.message,
      });
    }
  }

  return {
    html: bodyRoot.html() || "",
    uploadedCount,
    removedCount,
    reusedCount,
    warnings,
  };
}

function extractAxiosError(error) {
  if (!error) {
    return { status: null, message: "Unknown error.", details: null };
  }

  if (error.response) {
    return {
      status: error.response.status,
      message:
        error.response.data?.message ||
        error.response.data?.error ||
        error.response.statusText ||
        "CMS request failed.",
      details: error.response.data || null,
    };
  }

  return {
    status: null,
    message: error.message || "Network error.",
    details: null,
  };
}

app.post("/api/migrate", async (req, res) => {
  const migrationId = createMigrationId();
  const { sourceUrl, clientId, bearerToken } = req.body || {};

  const normalizedSourceUrl = normalizeStartUrl(sourceUrl);
  const normalizedClientId =
    typeof clientId === "string" || typeof clientId === "number"
      ? String(clientId).trim()
      : "";
  const normalizedBearerToken = normalizeBearerToken(bearerToken);

  log("INFO", migrationId, "Migration request received", {
    sourceUrl: normalizedSourceUrl,
    clientId: normalizedClientId,
  });

  if (!normalizedSourceUrl) {
    log("WARN", migrationId, "Validation failed: sourceUrl is missing.");
    return res.status(400).json({ error: "Live blog URL is required." });
  }

  if (!normalizedClientId || !normalizedBearerToken) {
    log("WARN", migrationId, "Validation failed: clientId or bearerToken is missing.");
    return res.status(400).json({
      error: "Both clientId and bearerToken are required.",
    });
  }

  let reportPath = "";
  let report = null;

  try {
    ensureReportsDirectory();
    reportPath = getReportPath(migrationId);
    const cmsPacer = createRequestPacer(REQUEST_POLICY.cmsMinDelayMs);
    const sourceImagePacer = createRequestPacer(REQUEST_POLICY.sourceImageMinDelayMs);

    log("INFO", migrationId, "Starting scrape batch", {
      maxPosts: FIXED_CONFIG.maxPosts,
      maxPages: FIXED_CONFIG.maxPages,
      locale: FIXED_CONFIG.locale,
      schemaName: FIXED_CONFIG.schemaName,
      reportPath,
      requestPolicy: REQUEST_POLICY,
    });

    const batch = await prepareMigrationBatch({
      sourceUrl: normalizedSourceUrl,
      maxPosts: FIXED_CONFIG.maxPosts,
      maxPages: FIXED_CONFIG.maxPages,
      locale: FIXED_CONFIG.locale,
      fieldMap: FIXED_CONFIG.fieldMap,
    });

    log("INFO", migrationId, "Scrape completed", {
      discoveredPostCount: batch.discoveredPostCount,
      preparedCount: batch.preparedCount,
      scrapeErrorCount: batch.scrapeErrorCount,
    });

    if (batch.scrapeErrorCount > 0) {
      batch.scrapeErrors.forEach((scrapeError) => {
        log("WARN", migrationId, "Scrape error", scrapeError);
      });
    }

    const endpoint = buildSquidexEndpoint(
      FIXED_CONFIG.cmsBaseUrl,
      normalizedClientId,
      FIXED_CONFIG.schemaName,
      FIXED_CONFIG.publish
    );

    log("INFO", migrationId, "Target endpoint resolved", { endpoint });

    const migrationResults = [];
    const imageFieldName = String(FIXED_CONFIG.fieldMap.image || "").trim();
    const bodyFieldName = String(FIXED_CONFIG.fieldMap.fullText || "").trim();
    const imageCache = new Map();
    report = {
      migrationId,
      status: "running",
      startedAt: new Date().toISOString(),
      sourceUrl: normalizedSourceUrl,
      endpoint,
      configuration: FIXED_CONFIG,
      summary: {
        discoveredPostCount: batch.discoveredPostCount,
        preparedCount: batch.preparedCount,
        scrapeErrorCount: batch.scrapeErrorCount,
      },
      scrapeErrors: batch.scrapeErrors,
      posts: batch.posts.map((post, index) => ({
        index: index + 1,
        sourceUrl: post.sourceUrl,
        slug: post.preview?.slug || "",
        title: post.preview?.title || "",
        status: "pending",
        attempts: 0,
        warnings: [],
        startedAt: null,
        endedAt: null,
      })),
    };
    persistReport(reportPath, report);

    for (let index = 0; index < batch.posts.length; index += 1) {
      const post = batch.posts[index];
      const progress = `${index + 1}/${batch.posts.length}`;
      const reportEntry = report.posts[index];

      reportEntry.status = "processing";
      reportEntry.attempts += 1;
      reportEntry.startedAt = new Date().toISOString();
      persistReport(reportPath, report);

      try {
        log("INFO", migrationId, `Processing post ${progress}`, {
          sourceUrl: post.sourceUrl,
          slug: post.preview?.slug,
          title: post.preview?.title,
        });

        const payload = JSON.parse(JSON.stringify(post.payload || {}));
        const warnings = [];
        let uploadedAssetId = null;

        if (FIXED_CONFIG.uploadImages && imageFieldName && post.extracted?.imageUrl) {
          try {
            log("INFO", migrationId, `Uploading featured image for post ${progress}`, {
              imageUrl: post.extracted.imageUrl,
            });

            const assetUpload = await uploadAssetFromImageUrl({
              migrationId,
              cmsBaseUrl: FIXED_CONFIG.cmsBaseUrl,
              clientId: normalizedClientId,
              imageUrl: post.extracted.imageUrl,
              assetName: getFileNameFromImageUrl(
                post.extracted.imageUrl,
                post.preview?.slug || "featured-image"
              ),
              bearerToken: normalizedBearerToken,
              cmsPacer,
              sourceImagePacer,
            });

            uploadedAssetId = assetUpload.id;
            payload[imageFieldName] = { [FIXED_CONFIG.locale]: [uploadedAssetId] };

            log("INFO", migrationId, `Image uploaded for post ${progress}`, {
              uploadedAssetId,
              uploadMode: assetUpload.mode,
              uploadEndpoint: assetUpload.endpoint,
            });
          } catch (assetError) {
            const parsedAssetError = extractAxiosError(assetError);
            warnings.push({
              type: "image-upload",
              message: parsedAssetError.message,
              status: parsedAssetError.status,
            });

            log("WARN", migrationId, `Image upload failed for post ${progress}`, {
              status: parsedAssetError.status,
              message: parsedAssetError.message,
            });
          }
        }

        if (bodyFieldName && payload[bodyFieldName]?.[FIXED_CONFIG.locale]) {
          const originalBodyHtml = payload[bodyFieldName][FIXED_CONFIG.locale];
          const bodyImageResult = await replaceBodyImagesWithUploadedAssets({
            migrationId,
            progress,
            htmlValue: originalBodyHtml,
            postSourceUrl: post.sourceUrl,
            cmsBaseUrl: FIXED_CONFIG.cmsBaseUrl,
            clientId: normalizedClientId,
            bearerToken: normalizedBearerToken,
            imageCache,
            cmsPacer,
            sourceImagePacer,
          });

          payload[bodyFieldName][FIXED_CONFIG.locale] = bodyImageResult.html;
          warnings.push(...bodyImageResult.warnings);

          log("INFO", migrationId, `Body image processing completed for post ${progress}`, {
            uploadedCount: bodyImageResult.uploadedCount,
            removedCount: bodyImageResult.removedCount,
            reusedCount: bodyImageResult.reusedCount,
          });
        }

        const response = await withRetries({
          migrationId,
          label: "Content create",
          request: async () => {
            await cmsPacer();
            return axios.post(endpoint, payload, {
              timeout: REQUEST_POLICY.requestTimeoutMs,
              headers: {
                "Content-Type": "application/json",
                Authorization: `Bearer ${normalizedBearerToken}`,
              },
            });
          },
        });

        migrationResults.push({
          sourceUrl: post.sourceUrl,
          ok: true,
          status: response.status,
          cmsContentId: response.data?.id || null,
          uploadedAssetId,
          warnings,
        });
        reportEntry.status = "success";
        reportEntry.endedAt = new Date().toISOString();
        reportEntry.result = {
          status: response.status,
          cmsContentId: response.data?.id || null,
          uploadedAssetId,
          warningCount: warnings.length,
        };
        reportEntry.warnings = warnings;
        persistReport(reportPath, report);

        log("INFO", migrationId, `Post migrated ${progress}`, {
          status: response.status,
          cmsContentId: response.data?.id || null,
          warnings: warnings.length,
        });
      } catch (error) {
        const parsedError = extractAxiosError(error);
        const isDuplicate = isDuplicateSlugError(parsedError);

        if (isDuplicate) {
          migrationResults.push({
            sourceUrl: post.sourceUrl,
            ok: true,
            skipped: true,
            status: parsedError.status,
            message: parsedError.message,
          });

          reportEntry.status = "skipped";
          reportEntry.endedAt = new Date().toISOString();
          reportEntry.result = {
            status: parsedError.status,
            message: parsedError.message,
            reason: "slug-already-exists",
          };
          persistReport(reportPath, report);

          log("WARN", migrationId, `Post skipped because slug already exists ${progress}`, {
            sourceUrl: post.sourceUrl,
            status: parsedError.status,
            message: parsedError.message,
          });

          continue;
        }

        migrationResults.push({
          sourceUrl: post.sourceUrl,
          ok: false,
          status: parsedError.status,
          message: parsedError.message,
        });
        reportEntry.status = "failed";
        reportEntry.endedAt = new Date().toISOString();
        reportEntry.result = {
          status: parsedError.status,
          message: parsedError.message,
        };
        persistReport(reportPath, report);

        log("ERROR", migrationId, `Post migration failed ${progress}`, {
          sourceUrl: post.sourceUrl,
          status: parsedError.status,
          message: parsedError.message,
        });
      }
    }

    const migratedCount = migrationResults.filter((x) => x.ok && !x.skipped).length;
    const skippedCount = migrationResults.filter((x) => x.skipped).length;
    const migrationErrorCount = migrationResults.filter((x) => !x.ok).length;

    report.status = migrationErrorCount > 0 ? "completed-with-errors" : "completed";
    report.endedAt = new Date().toISOString();
    report.summary.migratedCount = migratedCount;
    report.summary.skippedCount = skippedCount;
    report.summary.migrationErrorCount = migrationErrorCount;
    persistReport(reportPath, report);

    log("INFO", migrationId, "Migration finished", {
      discoveredPostCount: batch.discoveredPostCount,
      preparedCount: batch.preparedCount,
      migratedCount,
      skippedCount,
      migrationErrorCount,
      scrapeErrorCount: batch.scrapeErrorCount,
      reportPath,
    });

    return res.json({
      migrationId,
      endpoint,
      configuration: FIXED_CONFIG,
      discoveredPostCount: batch.discoveredPostCount,
      preparedCount: batch.preparedCount,
      scrapeErrorCount: batch.scrapeErrorCount,
      scrapeErrors: batch.scrapeErrors,
      migratedCount,
      skippedCount,
      migrationErrorCount,
      reportPath,
    });
  } catch (error) {
    if (reportPath && report) {
      report.status = "aborted";
      report.endedAt = new Date().toISOString();
      report.summary.abortReason = error.message || "Unexpected error.";
      persistReport(reportPath, report);
    }

    log("ERROR", migrationId, "Unhandled migration error", {
      message: error.message || "Unexpected error",
      stack: error.stack || null,
    });

    return res.status(500).json({
      error: error.message || "Unexpected error.",
      migrationId,
    });
  }
});

app.get("/api/migrations/:migrationId", (req, res) => {
  const migrationId = String(req.params.migrationId || "")
    .trim()
    .replace(/[^a-zA-Z0-9-_]/g, "");

  if (!migrationId) {
    return res.status(400).json({ error: "migrationId is required." });
  }

  const reportPath = getReportPath(migrationId);
  if (!fs.existsSync(reportPath)) {
    return res.status(404).json({ error: "Migration report not found.", migrationId });
  }

  try {
    const data = fs.readFileSync(reportPath, "utf8");
    return res.json(JSON.parse(data));
  } catch (error) {
    return res.status(500).json({
      error: "Unable to read migration report.",
      migrationId,
    });
  }
});

app.get(/.*/, (_, res) => {
  res.sendFile(path.join(__dirname, "..", "public", "index.html"));
});

ensureReportsDirectory();

const server = app.listen(PORT, () => {
  console.log(`Server listening on http://localhost:${PORT}`);
});

server.setTimeout(MAX_DURATION_MS + 5000);
