const express = require("express");
const axios = require("axios");
const FormData = require("form-data");
const cheerio = require("cheerio");
const fs = require("fs");
const path = require("path");
const { prepareMigrationBatch, prepareBatchFromUrls } = require("./scrapper");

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
const AUTH_FAILURE_STATUSES = new Set([401, 403]);
const ASSET_METHOD_STATUSES = new Set([404, 405, 501]);
const ASSET_PRECHECK_HARD_DISABLE_STATUSES = new Set([404, 501]);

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

function normalizeMigrationId(raw) {
  if (typeof raw !== "string") {
    return "";
  }

  const value = raw.trim();
  if (!value) {
    return "";
  }

  if (!/^[a-zA-Z0-9-_]{6,80}$/.test(value)) {
    return "";
  }

  return value;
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

function isAuthFailure(parsedError) {
  if (!parsedError) {
    return false;
  }

  return AUTH_FAILURE_STATUSES.has(parsedError.status || 0);
}

function isLikelyAssetEndpointError(parsedError) {
  if (!parsedError) {
    return false;
  }

  return ASSET_METHOD_STATUSES.has(parsedError.status || 0);
}

function isScriptSyntaxPayloadError(parsedError) {
  if (!parsedError || (parsedError.status || 0) !== 400) {
    return false;
  }

  const text = `${String(parsedError.message || "").toLowerCase()} ${safeJsonString(
    parsedError.details
  )}`;

  return (
    text.includes("failed to execute script") &&
    (text.includes("unexpected token") || text.includes("javascript error"))
  );
}

function deepClone(value) {
  return JSON.parse(JSON.stringify(value || {}));
}

function sanitizeTextForScript(value) {
  if (typeof value !== "string") {
    return value;
  }

  return value
    .replace(/\u2018/g, "'")
    .replace(/\u2019/g, "'")
    .replace(/\u2028/g, " ")
    .replace(/\u2029/g, " ")
    .replace(/'/g, "&#39;");
}

function sanitizeHtmlForScript(html) {
  const wrapperId = "__sanitize_html_root__";
  const $ = cheerio.load(`<div id="${wrapperId}"></div>`);
  const root = $(`#${wrapperId}`);
  root.html(html || "");

  root.find("script, style, iframe, object, embed").remove();
  root.find("*").each((_, element) => {
    const el = $(element);
    Object.keys(element.attribs || {}).forEach((attrName) => {
      const attr = String(attrName || "").toLowerCase();
      if (
        attr === "style" ||
        attr === "class" ||
        attr === "id" ||
        attr.startsWith("data-") ||
        attr.startsWith("on")
      ) {
        el.removeAttr(attrName);
      }
    });
  });

  return sanitizeTextForScript(root.html() || "");
}

function sanitizePayloadStrings(payload) {
  const output = deepClone(payload);

  for (const fieldName of Object.keys(output)) {
    const localized = output[fieldName];
    if (!localized || typeof localized !== "object") {
      continue;
    }

    for (const localeKey of Object.keys(localized)) {
      const localeValue = localized[localeKey];
      if (typeof localeValue === "string") {
        localized[localeKey] = sanitizeTextForScript(localeValue);
      } else if (Array.isArray(localeValue)) {
        localized[localeKey] = localeValue.map((item) =>
          typeof item === "string" ? sanitizeTextForScript(item) : item
        );
      }
    }
  }

  return output;
}

function buildMinimalPayload({
  payload,
  fieldMap,
  imageFieldName,
}) {
  const minimal = {};
  const requiredSourceKeys = ["title", "slug", "shortText", "displayDate"];

  requiredSourceKeys.forEach((sourceKey) => {
    const fieldName = String(fieldMap?.[sourceKey] || "").trim();
    if (fieldName && payload[fieldName]) {
      minimal[fieldName] = deepClone(payload[fieldName]);
    }
  });

  if (imageFieldName && payload[imageFieldName]) {
    minimal[imageFieldName] = deepClone(payload[imageFieldName]);
  }

  return minimal;
}

function buildContentPayloadVariants({
  payload,
  bodyFieldName,
  locale,
  fieldMap,
  imageFieldName,
}) {
  const original = deepClone(payload);
  const variants = [{ label: "original", payload: original }];

  if (bodyFieldName && original[bodyFieldName]?.[locale]) {
    const sanitizedRichText = sanitizePayloadStrings(original);
    sanitizedRichText[bodyFieldName][locale] = sanitizeHtmlForScript(
      sanitizedRichText[bodyFieldName][locale]
    );
    variants.push({
      label: "sanitized-richtext",
      payload: sanitizedRichText,
    });

    const withoutBody = deepClone(sanitizedRichText);
    delete withoutBody[bodyFieldName];
    variants.push({
      label: "without-body",
      payload: withoutBody,
    });
  }

  const minimal = sanitizePayloadStrings(
    buildMinimalPayload({
      payload: original,
      fieldMap,
      imageFieldName,
    })
  );

  if (Object.keys(minimal).length > 0) {
    variants.push({
      label: "minimal-required",
      payload: minimal,
    });
  }

  const uniqueByLabel = new Map();
  variants.forEach((variant) => uniqueByLabel.set(variant.label, variant));
  return [...uniqueByLabel.values()];
}

async function postContentToSquidex({
  migrationId,
  endpoint,
  payload,
  bearerToken,
  cmsPacer,
}) {
  return withRetries({
    migrationId,
    label: "Content create",
    request: async () => {
      await cmsPacer();
      return axios.post(endpoint, payload, {
        timeout: REQUEST_POLICY.requestTimeoutMs,
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${bearerToken}`,
        },
      });
    },
  });
}

async function createContentWithFallback({
  migrationId,
  endpoint,
  payload,
  bearerToken,
  cmsPacer,
  bodyFieldName,
  locale,
  fieldMap,
  imageFieldName,
}) {
  const variants = buildContentPayloadVariants({
    payload,
    bodyFieldName,
    locale,
    fieldMap,
    imageFieldName,
  });

  let lastError = null;

  for (let i = 0; i < variants.length; i += 1) {
    const variant = variants[i];

    try {
      const response = await postContentToSquidex({
        migrationId,
        endpoint,
        payload: variant.payload,
        bearerToken,
        cmsPacer,
      });

      if (i > 0) {
        log("WARN", migrationId, "Content create succeeded with fallback payload", {
          variant: variant.label,
        });
      }

      return {
        response,
        variant: variant.label,
      };
    } catch (error) {
      lastError = error;
      const parsed = extractAxiosError(error);

      if (isAuthFailure(parsed)) {
        throw error;
      }

      if (!isScriptSyntaxPayloadError(parsed)) {
        throw error;
      }

      const hasNext = i + 1 < variants.length;
      log("WARN", migrationId, "Content create script error", {
        variant: variant.label,
        status: parsed.status,
        message: parsed.message,
        willRetryWithFallback: hasNext,
      });

      if (!hasNext) {
        throw error;
      }
    }
  }

  throw lastError || new Error("Failed to create content with fallback payloads.");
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
  const endpointErrors = [];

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
      const parsed = extractAxiosError(error);
      endpointErrors.push({
        endpoint,
        status: parsed.status,
        message: parsed.message,
      });

      if (isAuthFailure(parsed)) {
        error.assetEndpointErrors = endpointErrors;
        throw error;
      }

      lastError = error;
    }
  }

  if (lastError) {
    lastError.assetEndpointErrors = endpointErrors;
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
  const endpointErrors = [];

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
      const parsed = extractAxiosError(error);
      endpointErrors.push({
        endpoint,
        status: parsed.status,
        message: parsed.message,
      });

      if (isAuthFailure(parsed)) {
        error.assetEndpointErrors = endpointErrors;
        throw error;
      }

      lastError = error;
    }
  }

  if (lastError) {
    lastError.assetEndpointErrors = endpointErrors;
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

      if (isAuthFailure(parsed)) {
        throw error;
      }

      warnings.push(
        `Body image upload failed (${parsed.status || "n/a"}): ${parsed.message}. Original image URL was kept.`
      );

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

async function probeEndpointWithHead({ url, bearerToken, cmsPacer }) {
  await cmsPacer();

  const headResponse = await axios.head(url, {
    timeout: REQUEST_POLICY.requestTimeoutMs,
    validateStatus: () => true,
    headers: {
      Authorization: `Bearer ${bearerToken}`,
    },
  });

  let optionsStatus = null;
  let allow = null;

  if (headResponse.status === 405) {
    await cmsPacer();
    const optionsResponse = await axios.options(url, {
      timeout: REQUEST_POLICY.requestTimeoutMs,
      validateStatus: () => true,
      headers: {
        Authorization: `Bearer ${bearerToken}`,
      },
    });

    optionsStatus = optionsResponse.status;
    allow = optionsResponse.headers?.allow || optionsResponse.headers?.Allow || null;
  }

  return {
    url,
    status: headResponse.status,
    optionsStatus,
    allow,
  };
}

async function runPreflightChecks({
  migrationId,
  endpoint,
  cmsBaseUrl,
  clientId,
  bearerToken,
  cmsPacer,
}) {
  const contentProbe = await probeEndpointWithHead({
    url: endpoint,
    bearerToken,
    cmsPacer,
  });

  if (isAuthFailure(contentProbe)) {
    const error = new Error(
      "Content endpoint authentication failed in preflight (401/403). Check clientId/token and scopes."
    );
    error.status = contentProbe.status;
    throw error;
  }

  const assetEndpoints = buildAssetEndpointCandidates(cmsBaseUrl, clientId);
  const assetProbes = [];

  for (const url of assetEndpoints) {
    try {
      const probe = await probeEndpointWithHead({
        url,
        bearerToken,
        cmsPacer,
      });
      assetProbes.push(probe);
    } catch (error) {
      assetProbes.push({
        url,
        status: null,
        error: error.message || "Unknown error.",
      });
    }
  }

  let disableAssetUploads = false;
  let disableReason = "";

  const probeStatuses = assetProbes
    .flatMap((probe) => [probe.status, probe.optionsStatus])
    .filter((status) => typeof status === "number");

  if (probeStatuses.some((status) => AUTH_FAILURE_STATUSES.has(status))) {
    disableAssetUploads = true;
    disableReason = "Asset endpoint authentication failed (401/403).";
  } else {
    const hardDisableStatuses = probeStatuses.filter((status) =>
      ASSET_PRECHECK_HARD_DISABLE_STATUSES.has(status)
    );
    const hasAnyPositiveSignal = assetProbes.some((probe) => {
      if (typeof probe.allow === "string" && probe.allow.toUpperCase().includes("POST")) {
        return true;
      }
      if ([200, 201, 202, 204].includes(probe.status) || [200, 201, 202, 204].includes(probe.optionsStatus)) {
        return true;
      }
      return false;
    });

    if (
      probeStatuses.length > 0 &&
      !hasAnyPositiveSignal &&
      hardDisableStatuses.length > 0 &&
      hardDisableStatuses.length === probeStatuses.length
    ) {
      disableAssetUploads = true;
      disableReason =
        "Asset endpoints appear unavailable for uploads in preflight (404/501).";
    }
  }

  log("INFO", migrationId, "Preflight checks completed", {
    contentProbe,
    assetProbes,
    disableAssetUploads,
    disableReason: disableReason || null,
  });

  return {
    disableAssetUploads,
    disableReason,
    contentProbe,
    assetProbes,
  };
}

async function runMigrationLoop({
  migrationId,
  batch,
  endpoint,
  normalizedClientId,
  normalizedBearerToken,
  preflight,
  report,
  reportPath,
  cmsPacer,
  sourceImagePacer,
}) {
  const migrationResults = [];
  const imageFieldName = String(FIXED_CONFIG.fieldMap.image || "").trim();
  const bodyFieldName = String(FIXED_CONFIG.fieldMap.fullText || "").trim();
  const imageCache = new Map();
  let authAbort = null;
  let assetUploadsDisabled = preflight.disableAssetUploads;
  let assetUploadsDisableReason =
    preflight.disableReason || "CMS asset endpoint rejected upload requests.";
  let assetEndpointErrorCount = 0;

  report.status = "running";
  report.endpoint = endpoint;
  report.configuration = FIXED_CONFIG;
  report.summary = {
    ...report.summary,
    discoveredPostCount: batch.discoveredPostCount,
    preparedCount: batch.preparedCount,
    scrapeErrorCount: batch.scrapeErrorCount,
  };
  report.scrapeErrors = batch.scrapeErrors;
  report.posts = batch.posts.map((post, index) => ({
    index: index + 1,
    sourceUrl: post.sourceUrl,
    slug: post.preview?.slug || "",
    title: post.preview?.title || "",
    status: "pending",
    attempts: 0,
    warnings: [],
    startedAt: null,
    endedAt: null,
  }));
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

      if (assetUploadsDisabled) {
        warnings.push({
          type: "image-upload",
          message: `Asset uploads are disabled for this migration run. Reason: ${assetUploadsDisableReason}`,
          status: null,
        });
      } else if (FIXED_CONFIG.uploadImages && imageFieldName && post.extracted?.imageUrl) {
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
          assetEndpointErrorCount = 0;
        } catch (assetError) {
          const parsedAssetError = extractAxiosError(assetError);

          if (isAuthFailure(parsedAssetError)) {
            throw assetError;
          }

          if (isLikelyAssetEndpointError(parsedAssetError)) {
            assetEndpointErrorCount += 1;
            if (assetEndpointErrorCount >= 3 && !assetUploadsDisabled) {
              assetUploadsDisabled = true;
              assetUploadsDisableReason = "CMS asset endpoint rejected upload requests.";
              log("WARN", migrationId, "Disabling asset uploads for this run", {
                reason: assetUploadsDisableReason,
                status: parsedAssetError.status,
                endpointErrors: assetError.assetEndpointErrors || null,
              });
            }
          }

          warnings.push({
            type: "image-upload",
            message: parsedAssetError.message,
            status: parsedAssetError.status,
          });

          log("WARN", migrationId, `Image upload failed for post ${progress}`, {
            status: parsedAssetError.status,
            message: parsedAssetError.message,
            endpointErrors: assetError.assetEndpointErrors || null,
          });
        }
      }

      if (!assetUploadsDisabled && bodyFieldName && payload[bodyFieldName]?.[FIXED_CONFIG.locale]) {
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
      } else if (assetUploadsDisabled && bodyFieldName && payload[bodyFieldName]?.[FIXED_CONFIG.locale]) {
        warnings.push({
          type: "body-image-upload",
          message: `Body image uploads were skipped. Reason: ${assetUploadsDisableReason}`,
          status: null,
        });
      }

      const contentCreate = await createContentWithFallback({
        migrationId,
        endpoint,
        payload,
        bearerToken: normalizedBearerToken,
        cmsPacer,
        bodyFieldName,
        locale: FIXED_CONFIG.locale,
        fieldMap: FIXED_CONFIG.fieldMap,
        imageFieldName,
      });
      const response = contentCreate.response;
      const payloadVariant = contentCreate.variant || "original";

      if (payloadVariant !== "original") {
        warnings.push({
          type: "content-fallback",
          message: `Content was created using fallback payload variant: ${payloadVariant}`,
          status: response.status,
        });
      }

      migrationResults.push({
        sourceUrl: post.sourceUrl,
        ok: true,
        status: response.status,
        cmsContentId: response.data?.id || null,
        uploadedAssetId,
        payloadVariant,
        warnings,
      });
      reportEntry.status = "success";
      reportEntry.endedAt = new Date().toISOString();
      reportEntry.result = {
        status: response.status,
        cmsContentId: response.data?.id || null,
        uploadedAssetId,
        payloadVariant,
        warningCount: warnings.length,
      };
      reportEntry.warnings = warnings;
      persistReport(reportPath, report);

      log("INFO", migrationId, `Post migrated ${progress}`, {
        status: response.status,
        cmsContentId: response.data?.id || null,
        payloadVariant,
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
        details: parsedError.details || null,
      });

      if (isAuthFailure(parsedError)) {
        authAbort = {
          status: parsedError.status || 401,
          message:
            "Authentication to Squidex failed (401/403). Verify clientId/token scopes or token expiration and retry.",
          postIndex: index + 1,
          postTotal: batch.posts.length,
          sourceUrl: post.sourceUrl,
          details: parsedError.details || null,
        };

        report.summary.abortReason = authAbort.message;
        report.summary.abortAtPost = `${authAbort.postIndex}/${authAbort.postTotal}`;
        persistReport(reportPath, report);

        log("ERROR", migrationId, "Aborting migration due authentication failure", {
          status: authAbort.status,
          atPost: report.summary.abortAtPost,
          sourceUrl: authAbort.sourceUrl,
        });

        break;
      }
    }
  }

  const migratedCount = migrationResults.filter((x) => x.ok && !x.skipped).length;
  const skippedCount = migrationResults.filter((x) => x.skipped).length;
  const migrationErrorCount = migrationResults.filter((x) => !x.ok).length;

  report.status = authAbort
    ? "aborted-auth"
    : migrationErrorCount > 0
      ? "completed-with-errors"
      : "completed";
  report.endedAt = new Date().toISOString();
  report.summary.migratedCount = migratedCount;
  report.summary.skippedCount = skippedCount;
  report.summary.migrationErrorCount = migrationErrorCount;
  report.summary.assetUploadsDisabled = assetUploadsDisabled;
  report.summary.assetUploadsDisableReason = assetUploadsDisabled
    ? assetUploadsDisableReason
    : null;
  persistReport(reportPath, report);

  return {
    migrationResults,
    migratedCount,
    skippedCount,
    migrationErrorCount,
    authAbort,
    assetUploadsDisabled,
    assetUploadsDisableReason,
  };
}

app.post("/api/migrate", async (req, res) => {
  const { sourceUrl, clientId, bearerToken, migrationId: requestedMigrationId } = req.body || {};
  const migrationId = normalizeMigrationId(requestedMigrationId) || createMigrationId();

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
    report = {
      migrationId,
      status: "initializing",
      startedAt: new Date().toISOString(),
      sourceUrl: normalizedSourceUrl,
      endpoint: null,
      configuration: FIXED_CONFIG,
      summary: {
        discoveredPostCount: 0,
        preparedCount: 0,
        scrapeErrorCount: 0,
      },
      scrapeErrors: [],
      posts: [],
    };
    persistReport(reportPath, report);
    const endpoint = buildSquidexEndpoint(
      FIXED_CONFIG.cmsBaseUrl,
      normalizedClientId,
      FIXED_CONFIG.schemaName,
      FIXED_CONFIG.publish
    );

    log("INFO", migrationId, "Target endpoint resolved", { endpoint });

    const preflight = await runPreflightChecks({
      migrationId,
      endpoint,
      cmsBaseUrl: FIXED_CONFIG.cmsBaseUrl,
      clientId: normalizedClientId,
      bearerToken: normalizedBearerToken,
      cmsPacer,
    });

    log("INFO", migrationId, "Starting scrape batch", {
      maxPosts: FIXED_CONFIG.maxPosts,
      maxPages: FIXED_CONFIG.maxPages,
      locale: FIXED_CONFIG.locale,
      schemaName: FIXED_CONFIG.schemaName,
      reportPath,
      requestPolicy: REQUEST_POLICY,
      assetUploadsDisabledByPreflight: preflight.disableAssetUploads,
      assetDisableReason: preflight.disableReason || null,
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

    const loopResult = await runMigrationLoop({
      migrationId,
      batch,
      endpoint,
      normalizedClientId,
      normalizedBearerToken,
      preflight,
      report,
      reportPath,
      cmsPacer,
      sourceImagePacer,
    });

    const { migratedCount, skippedCount, migrationErrorCount, authAbort, assetUploadsDisabled, assetUploadsDisableReason } = loopResult;

    log(authAbort ? "ERROR" : "INFO", migrationId, authAbort ? "Migration aborted" : "Migration finished", {
      discoveredPostCount: batch.discoveredPostCount,
      preparedCount: batch.preparedCount,
      migratedCount,
      skippedCount,
      migrationErrorCount,
      scrapeErrorCount: batch.scrapeErrorCount,
      aborted: Boolean(authAbort),
      abortReason: authAbort?.message || null,
      assetUploadsDisabled,
      assetUploadsDisableReason: assetUploadsDisabled ? assetUploadsDisableReason : null,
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
      aborted: Boolean(authAbort),
      error: authAbort?.message || null,
      abortStatus: authAbort?.status || null,
      abortAtPost: authAbort ? `${authAbort.postIndex}/${authAbort.postTotal}` : null,
      assetUploadsDisabled,
      assetUploadsDisableReason: assetUploadsDisabled ? assetUploadsDisableReason : null,
      reportPath,
    });
  } catch (error) {
    if (reportPath && report) {
      report.status = "aborted";
      report.endedAt = new Date().toISOString();
      report.summary.abortReason = error.message || "Unexpected error.";
      persistReport(reportPath, report);
    }

    const status = AUTH_FAILURE_STATUSES.has(error.status || 0) ? error.status : 500;

    log("ERROR", migrationId, "Unhandled migration error", {
      status,
      message: error.message || "Unexpected error",
      stack: error.stack || null,
    });

    return res.status(status).json({
      error: error.message || "Unexpected error.",
      migrationId,
      reportPath: reportPath || null,
    });
  }
});

app.post("/api/migrate/resume", async (req, res) => {
  const { migrationId: originalMigrationId, clientId, bearerToken } = req.body || {};

  const normalizedOriginalId = normalizeMigrationId(originalMigrationId);
  if (!normalizedOriginalId) {
    return res.status(400).json({ error: "A valid previous migrationId is required." });
  }

  const normalizedClientId =
    typeof clientId === "string" || typeof clientId === "number"
      ? String(clientId).trim()
      : "";
  const normalizedBearerToken = normalizeBearerToken(bearerToken);

  if (!normalizedClientId || !normalizedBearerToken) {
    return res.status(400).json({ error: "Both clientId and bearerToken are required." });
  }

  const originalReportPath = getReportPath(normalizedOriginalId);
  if (!fs.existsSync(originalReportPath)) {
    return res.status(404).json({ error: `No report found for migrationId: ${normalizedOriginalId}` });
  }

  let originalReport;
  try {
    originalReport = JSON.parse(fs.readFileSync(originalReportPath, "utf8"));
  } catch (error) {
    return res.status(500).json({ error: "Unable to read original migration report." });
  }

  const incompletePosts = (originalReport.posts || []).filter(
    (p) => p.status === "pending" || p.status === "failed" || p.status === "processing"
  );

  if (incompletePosts.length === 0) {
    return res.status(400).json({
      error: "No pending, failed, or processing posts found in the original migration. Nothing to resume.",
      originalMigrationId: normalizedOriginalId,
    });
  }

  const incompleteUrls = incompletePosts
    .map((p) => p.sourceUrl)
    .filter(Boolean);

  if (incompleteUrls.length === 0) {
    return res.status(400).json({ error: "Incomplete posts have no source URLs to re-scrape." });
  }

  const migrationId = `resume-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
  let reportPath = "";
  let report = null;

  log("INFO", migrationId, "Resume migration request received", {
    originalMigrationId: normalizedOriginalId,
    incompletePostCount: incompleteUrls.length,
    clientId: normalizedClientId,
  });

  try {
    ensureReportsDirectory();
    reportPath = getReportPath(migrationId);
    const cmsPacer = createRequestPacer(REQUEST_POLICY.cmsMinDelayMs);
    const sourceImagePacer = createRequestPacer(REQUEST_POLICY.sourceImageMinDelayMs);

    report = {
      migrationId,
      resumedFrom: normalizedOriginalId,
      status: "initializing",
      startedAt: new Date().toISOString(),
      sourceUrl: originalReport.sourceUrl || "",
      endpoint: null,
      configuration: FIXED_CONFIG,
      summary: {
        discoveredPostCount: 0,
        preparedCount: 0,
        scrapeErrorCount: 0,
      },
      scrapeErrors: [],
      posts: [],
    };
    persistReport(reportPath, report);

    const endpoint = buildSquidexEndpoint(
      FIXED_CONFIG.cmsBaseUrl,
      normalizedClientId,
      FIXED_CONFIG.schemaName,
      FIXED_CONFIG.publish
    );

    log("INFO", migrationId, "Target endpoint resolved", { endpoint });

    const preflight = await runPreflightChecks({
      migrationId,
      endpoint,
      cmsBaseUrl: FIXED_CONFIG.cmsBaseUrl,
      clientId: normalizedClientId,
      bearerToken: normalizedBearerToken,
      cmsPacer,
    });

    log("INFO", migrationId, "Re-scraping incomplete posts", {
      urlCount: incompleteUrls.length,
    });

    const batch = await prepareBatchFromUrls(incompleteUrls, {
      locale: FIXED_CONFIG.locale,
      fieldMap: FIXED_CONFIG.fieldMap,
    });

    log("INFO", migrationId, "Re-scrape completed", {
      discoveredPostCount: batch.discoveredPostCount,
      preparedCount: batch.preparedCount,
      scrapeErrorCount: batch.scrapeErrorCount,
    });

    const loopResult = await runMigrationLoop({
      migrationId,
      batch,
      endpoint,
      normalizedClientId,
      normalizedBearerToken,
      preflight,
      report,
      reportPath,
      cmsPacer,
      sourceImagePacer,
    });

    const { migratedCount, skippedCount, migrationErrorCount, authAbort, assetUploadsDisabled, assetUploadsDisableReason } = loopResult;

    log(authAbort ? "ERROR" : "INFO", migrationId, authAbort ? "Resume migration aborted" : "Resume migration finished", {
      originalMigrationId: normalizedOriginalId,
      preparedCount: batch.preparedCount,
      migratedCount,
      skippedCount,
      migrationErrorCount,
      aborted: Boolean(authAbort),
      reportPath,
    });

    return res.json({
      migrationId,
      resumedFrom: normalizedOriginalId,
      endpoint,
      configuration: FIXED_CONFIG,
      discoveredPostCount: batch.discoveredPostCount,
      preparedCount: batch.preparedCount,
      scrapeErrorCount: batch.scrapeErrorCount,
      scrapeErrors: batch.scrapeErrors,
      migratedCount,
      skippedCount,
      migrationErrorCount,
      aborted: Boolean(authAbort),
      error: authAbort?.message || null,
      abortStatus: authAbort?.status || null,
      abortAtPost: authAbort ? `${authAbort.postIndex}/${authAbort.postTotal}` : null,
      assetUploadsDisabled,
      assetUploadsDisableReason: assetUploadsDisabled ? assetUploadsDisableReason : null,
      reportPath,
    });
  } catch (error) {
    if (reportPath && report) {
      report.status = "aborted";
      report.endedAt = new Date().toISOString();
      report.summary.abortReason = error.message || "Unexpected error.";
      persistReport(reportPath, report);
    }

    const status = AUTH_FAILURE_STATUSES.has(error.status || 0) ? error.status : 500;

    log("ERROR", migrationId, "Unhandled resume migration error", {
      status,
      message: error.message || "Unexpected error",
      stack: error.stack || null,
    });

    return res.status(status).json({
      error: error.message || "Unexpected error.",
      migrationId,
      resumedFrom: normalizedOriginalId,
      reportPath: reportPath || null,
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
    return res.json({
      migrationId,
      status: "initializing",
      summary: {
        discoveredPostCount: 0,
        preparedCount: 0,
        scrapeErrorCount: 0,
        pending: 0,
        processing: 0,
        success: 0,
        failed: 0,
        skipped: 0,
        completed: 0,
        remaining: 0,
      },
      posts: [],
    });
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
