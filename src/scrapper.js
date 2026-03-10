const axios = require("axios");
const cheerio = require("cheerio");

const DEFAULT_REQUEST_TIMEOUT_MS = 20000;
const DEFAULT_MAX_POSTS = 10;
const DEFAULT_MAX_PAGES = 25;
const SCRAPER_MAX_ATTEMPTS = 6;
const SCRAPER_POST_MAX_ATTEMPTS = 3;
const SCRAPER_BASE_BACKOFF_MS = 1200;
const SCRAPER_MAX_BACKOFF_MS = 30000;
const SCRAPER_POST_MAX_BACKOFF_MS = 8000;
const SCRAPER_MIN_DELAY_MS = 250;

const MONTHS = {
  jan: "01",
  feb: "02",
  mar: "03",
  apr: "04",
  may: "05",
  jun: "06",
  jul: "07",
  aug: "08",
  sep: "09",
  oct: "10",
  nov: "11",
  dec: "12",
};

const DEFAULT_FIELD_MAP = {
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
};

let nextScraperRequestAt = 0;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitScraperTurn() {
  const now = Date.now();
  if (now < nextScraperRequestAt) {
    await sleep(nextScraperRequestAt - now);
  }

  nextScraperRequestAt = Date.now() + SCRAPER_MIN_DELAY_MS;
}

function parseRetryAfterMs(value) {
  if (!value) {
    return 0;
  }

  const text = String(value).trim();
  if (/^\d+$/.test(text)) {
    return Number(text) * 1000;
  }

  const parsedDate = Date.parse(text);
  if (Number.isNaN(parsedDate)) {
    return 0;
  }

  return Math.max(0, parsedDate - Date.now());
}

function isRetriableScraperStatus(status) {
  return status === 408 || status === 429 || status === 500 || status === 502 || status === 503 || status === 504;
}

function isRetriableScraperError(error) {
  if (error?.response?.status) {
    return isRetriableScraperStatus(error.response.status);
  }

  const code = String(error?.code || "").toUpperCase();
  if (["ECONNRESET", "ECONNABORTED", "ETIMEDOUT", "EAI_AGAIN", "ENOTFOUND"].includes(code)) {
    return true;
  }

  return /timeout|network error|socket hang up/i.test(String(error?.message || ""));
}

function getScraperBackoffMs(error, attempt, { maxBackoffMs = SCRAPER_MAX_BACKOFF_MS } = {}) {
  const retryAfterMs = parseRetryAfterMs(error?.response?.headers?.["retry-after"]);
  if (retryAfterMs > 0) {
    return Math.min(maxBackoffMs, retryAfterMs);
  }

  const backoff = Math.min(
    maxBackoffMs,
    SCRAPER_BASE_BACKOFF_MS * Math.pow(2, Math.max(0, attempt - 1))
  );
  const jitter = Math.floor(Math.random() * 400);
  return backoff + jitter;
}

function getScraperRequestPolicy(kind = "generic") {
  if (kind === "post") {
    return {
      maxAttempts: SCRAPER_POST_MAX_ATTEMPTS,
      maxBackoffMs: SCRAPER_POST_MAX_BACKOFF_MS,
    };
  }

  return {
    maxAttempts: SCRAPER_MAX_ATTEMPTS,
    maxBackoffMs: SCRAPER_MAX_BACKOFF_MS,
  };
}

function normalizeUrl(rawUrl, { stripQuery = false } = {}) {
  try {
    const url = new URL(rawUrl);
    url.hash = "";
    if (stripQuery) {
      url.search = "";
    }
    return url.toString();
  } catch {
    return null;
  }
}

function resolveUrl(baseUrl, candidate) {
  try {
    return new URL(candidate, baseUrl).toString();
  } catch {
    return null;
  }
}

function isHttpUrl(url) {
  return url.startsWith("http://") || url.startsWith("https://");
}

function compactWhitespace(value) {
  return (value || "").replace(/\s+/g, " ").trim();
}

function uniqueStrings(values) {
  const result = [];
  const seen = new Set();

  values
    .map((value) => compactWhitespace(value))
    .filter(Boolean)
    .forEach((value) => {
      const key = value.toLowerCase();
      if (seen.has(key)) {
        return;
      }
      seen.add(key);
      result.push(value);
    });

  return result;
}

function formatIsoDate(year, month, day) {
  const m = String(month).padStart(2, "0");
  const d = String(day).padStart(2, "0");
  return `${year}-${m}-${d}T00:00:00Z`;
}

function parseDisplayDate(rawDate) {
  const raw = compactWhitespace(rawDate);
  if (!raw) {
    return "";
  }

  const directIso = raw.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (directIso) {
    return formatIsoDate(directIso[1], directIso[2], directIso[3]);
  }

  const cleaned = raw.replace(/\./g, "").replace(/,/g, " ");
  const parts = cleaned.split(/\s+/).filter(Boolean);
  if (parts.length >= 3) {
    const month = MONTHS[parts[0].slice(0, 3).toLowerCase()];
    const day = parts[1];
    const year = parts[2];
    if (month && /^\d{1,2}$/.test(day) && /^\d{4}$/.test(year)) {
      return formatIsoDate(year, month, day);
    }
  }

  const fallback = new Date(raw);
  if (Number.isNaN(fallback.getTime())) {
    return "";
  }

  return formatIsoDate(
    fallback.getUTCFullYear(),
    fallback.getUTCMonth() + 1,
    fallback.getUTCDate()
  );
}

function extractCssUrl(styleText) {
  if (!styleText) {
    return "";
  }
  const match = styleText.match(/url\(([^)]+)\)/i);
  if (!match || !match[1]) {
    return "";
  }
  return match[1].trim().replace(/^['"]|['"]$/g, "");
}

function slugify(value) {
  return (value || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/(^-+|-+$)/g, "")
    .replace(/-{2,}/g, "-");
}

function truncate(value, maxLength) {
  const text = compactWhitespace(value);
  if (!text || !maxLength || text.length <= maxLength) {
    return text;
  }
  return text.slice(0, maxLength).trim();
}

function buildSlugFromUrl(postUrl, title) {
  try {
    const url = new URL(postUrl);
    const segment = url.pathname.split("/").filter(Boolean).pop() || "";
    const withoutId = segment.replace(/--\d+$/, "");
    return slugify(withoutId || title || segment);
  } catch {
    return slugify(title || "");
  }
}

function isArchiveBlogPath(path) {
  if (!path.startsWith("/blog/")) {
    return false;
  }

  if (/^\/blog\/\d{4}$/.test(path)) {
    return true;
  }
  if (/^\/blog\/\d{4}\/\d{1,2}$/.test(path)) {
    return true;
  }
  if (/^\/blog\/\d{4}\/\d{1,2}\/\d{1,2}$/.test(path)) {
    return true;
  }

  const segments = path.split("/").filter(Boolean);
  return segments.length > 1 && segments.slice(1).every((segment) => /^\d+$/.test(segment));
}

function isLikelyBlogPostUrl(rawUrl) {
  try {
    const url = new URL(rawUrl);
    const path = url.pathname.toLowerCase().replace(/\/+$/, "");

    if (!path.startsWith("/blog/")) {
      return false;
    }
    if (path === "/blog") {
      return false;
    }
    if (isArchiveBlogPath(path)) {
      return false;
    }

    const excludedPrefixes = [
      "/blog/category",
      "/blog/tag",
      "/blog/tags",
      "/blog/author",
      "/blog/page",
    ];

    return !excludedPrefixes.some((prefix) => path.startsWith(prefix));
  } catch {
    return false;
  }
}

function getFirstText($, selectors) {
  for (const selector of selectors) {
    const value = compactWhitespace($(selector).first().text());
    if (value) {
      return value;
    }
  }
  return "";
}

function getFirstAttr($, selectors, attrName) {
  for (const selector of selectors) {
    const value = compactWhitespace($(selector).first().attr(attrName));
    if (value) {
      return value;
    }
  }
  return "";
}

function getMetaContents($, key) {
  const values = [];
  $(`meta[property='${key}'], meta[name='${key}']`).each((_, element) => {
    const value = compactWhitespace($(element).attr("content"));
    if (value) {
      values.push(value);
    }
  });
  return uniqueStrings(values);
}

function findBodyContainer($) {
  const selectors = [
    ".blog-detail__content",
    ".blog-article__content",
    "[itemprop='articleBody']",
    "article .entry-content",
    "article .post-content",
    ".entry-content",
    ".post-content",
    "main article",
  ];

  for (const selector of selectors) {
    const candidate = $(selector).first();
    if (!candidate.length) {
      continue;
    }
    if (compactWhitespace(candidate.text()).length >= 80) {
      return candidate;
    }
  }

  return $(".blog-detail__content").first();
}

function cleanBodyHtml($, bodyContainer, pageUrl) {
  if (!bodyContainer || !bodyContainer.length) {
    return "";
  }

  const cleaned = bodyContainer.clone();
  cleaned.find("script, style, noscript, iframe").remove();

  const inlineParentTags = new Set([
    "p",
    "li",
    "span",
    "strong",
    "em",
    "b",
    "i",
    "u",
    "small",
    "h1",
    "h2",
    "h3",
    "h4",
    "h5",
    "h6",
    "td",
    "th",
  ]);

  cleaned.find("a").each((_, element) => {
    const el = $(element);
    const text = compactWhitespace(el.text());
    const href = compactWhitespace(el.attr("href"));
    const fallbackText = text || href || "";
    const parentTag = String(el.parent().prop("tagName") || "").toLowerCase();

    if (!fallbackText) {
      el.remove();
      return;
    }

    if (inlineParentTags.has(parentTag)) {
      el.replaceWith(fallbackText);
      return;
    }

    const paragraph = $("<p></p>");
    paragraph.text(fallbackText);
    el.replaceWith(paragraph);
  });

  cleaned.find("[src]").each((_, element) => {
    const el = $(element);
    const src = compactWhitespace(el.attr("src"));
    if (!src) {
      return;
    }
    if (/^data:/i.test(src)) {
      el.remove();
      return;
    }
    const resolved = resolveUrl(pageUrl, src);
    if (resolved) {
      el.attr("src", resolved);
    }
  });

  return (cleaned.html() || "").trim();
}

async function fetchHtml(url, { kind = "generic" } = {}) {
  let lastError = null;
  const policy = getScraperRequestPolicy(kind);

  for (let attempt = 1; attempt <= policy.maxAttempts; attempt += 1) {
    try {
      await waitScraperTurn();
      const response = await axios.get(url, {
        timeout: DEFAULT_REQUEST_TIMEOUT_MS,
        maxRedirects: 5,
        headers: {
          "User-Agent": "spark-blog-migrate/1.0",
          Accept: "text/html,application/xhtml+xml",
        },
      });
      return response.data;
    } catch (error) {
      lastError = error;
      if (!isRetriableScraperError(error) || attempt >= policy.maxAttempts) {
        break;
      }

      const waitMs = getScraperBackoffMs(error, attempt, {
        maxBackoffMs: policy.maxBackoffMs,
      });
      const status = error?.response?.status || "n/a";
      const message = error?.response?.statusText || error?.message || "Unknown error";
      console.log(
        `[scraper] Request retry for ${url} in ${waitMs}ms (attempt ${attempt}/${policy.maxAttempts}, status ${status}, message: ${message})`
      );
      await sleep(waitMs);
    }
  }

  if (lastError) {
    const status = lastError?.response?.status || "n/a";
    const message = lastError?.response?.statusText || lastError?.message || "Unknown error";
    console.log(
      `[scraper] Giving up ${url} after ${policy.maxAttempts} attempts (status ${status}, message: ${message})`
    );
  }

  throw lastError || new Error("Failed to fetch HTML.");
}

function extractPostLinks($, pageUrl) {
  const links = new Set();
  const pageOrigin = new URL(pageUrl).origin;

  const cardSelectors = [
    ".blog-article__heading-link[href]",
    ".blog-article__cta[href]",
    ".blog-article__image-link[href]",
  ];

  cardSelectors.forEach((selector) => {
    $(selector).each((_, element) => {
      const href = compactWhitespace($(element).attr("href"));
      if (!href) {
        return;
      }
      const resolved = resolveUrl(pageUrl, href);
      if (!resolved || !isHttpUrl(resolved)) {
        return;
      }
      if (new URL(resolved).origin !== pageOrigin) {
        return;
      }
      const normalized = normalizeUrl(resolved, { stripQuery: true });
      if (!normalized || !isLikelyBlogPostUrl(normalized)) {
        return;
      }
      links.add(normalized);
    });
  });

  if (links.size > 0) {
    return [...links];
  }

  $("a[href*='/blog/'][href]").each((_, element) => {
    const href = compactWhitespace($(element).attr("href"));
    if (!href) {
      return;
    }
    const resolved = resolveUrl(pageUrl, href);
    if (!resolved || !isHttpUrl(resolved)) {
      return;
    }
    if (new URL(resolved).origin !== pageOrigin) {
      return;
    }
    const normalized = normalizeUrl(resolved, { stripQuery: true });
    if (!normalized || !isLikelyBlogPostUrl(normalized)) {
      return;
    }
    links.add(normalized);
  });

  return [...links];
}

function extractNextPageLinks($, pageUrl) {
  const links = new Set();
  const pageOrigin = new URL(pageUrl).origin;

  const selectors = [
    ".blog-pagination__link--next[href]",
    "a[rel='next'][href]",
    ".blog-pagination__link[href]",
  ];

  selectors.forEach((selector) => {
    $(selector).each((_, element) => {
      const el = $(element);
      const href = compactWhitespace(el.attr("href"));
      if (!href) {
        return;
      }
      if (el.hasClass("blog-pagination__link--disabled")) {
        return;
      }
      const resolved = resolveUrl(pageUrl, href);
      if (!resolved || !isHttpUrl(resolved)) {
        return;
      }
      const resolvedUrl = new URL(resolved);
      if (resolvedUrl.origin !== pageOrigin) {
        return;
      }
      if (!resolvedUrl.pathname.toLowerCase().startsWith("/blog")) {
        return;
      }
      const normalized = normalizeUrl(resolved);
      if (normalized) {
        links.add(normalized);
      }
    });
  });

  return [...links];
}

async function collectBlogPostUrls({
  sourceUrl,
  maxPosts = DEFAULT_MAX_POSTS,
  maxPages = DEFAULT_MAX_PAGES,
}) {
  const normalizedStart = normalizeUrl(sourceUrl);
  if (!normalizedStart) {
    throw new Error("Invalid source URL.");
  }

  if (isLikelyBlogPostUrl(normalizedStart)) {
    return [normalizeUrl(normalizedStart, { stripQuery: true })];
  }

  const queue = [normalizedStart];
  const visitedPages = new Set();
  const postUrls = new Set();

  while (
    queue.length > 0 &&
    visitedPages.size < maxPages &&
    postUrls.size < maxPosts
  ) {
    const currentPage = queue.shift();
    const normalizedPage = normalizeUrl(currentPage);
    if (!normalizedPage || visitedPages.has(normalizedPage)) {
      continue;
    }

    visitedPages.add(normalizedPage);
    let html;

    try {
      html = await fetchHtml(normalizedPage, { kind: "listing" });
    } catch (error) {
      console.log(`[scraper] Failed to load listing page: ${normalizedPage}`);
      continue;
    }

    const $ = cheerio.load(html);

    extractPostLinks($, normalizedPage).forEach((postUrl) => {
      if (postUrls.size < maxPosts) {
        postUrls.add(postUrl);
      }
    });

    extractNextPageLinks($, normalizedPage).forEach((nextPage) => {
      const normalizedNext = normalizeUrl(nextPage);
      if (normalizedNext && !visitedPages.has(normalizedNext)) {
        queue.push(normalizedNext);
      }
    });
  }

  return [...postUrls].slice(0, maxPosts);
}

async function extractPostData(postUrl) {
  const normalizedInputUrl = normalizeUrl(postUrl);
  if (!normalizedInputUrl) {
    throw new Error("Invalid post URL.");
  }

  const html = await fetchHtml(normalizedInputUrl, { kind: "post" });
  const $ = cheerio.load(html);

  const canonical = getFirstAttr($, ["link[rel='canonical']"], "href");
  const resolvedPostUrl = normalizeUrl(
    resolveUrl(normalizedInputUrl, canonical) || normalizedInputUrl
  );

  const title =
    getFirstText($, [".blog-article__heading", "h1", "article h1"]) ||
    getFirstAttr($, ["meta[property='og:title']"], "content");

  const htmlTitle =
    getFirstText($, ["title"]) ||
    getFirstAttr($, ["meta[property='og:title']"], "content") ||
    title;

  const category =
    getFirstText($, [
      ".blog-article__header-detail--category .blog-article__detail-text",
      ".blog-article__header-detail--category a",
    ]) || getFirstAttr($, ["meta[property='article:section']"], "content");

  const tagValues = [];
  $(".blog-article__tag-list .blog-article__tag").each((_, element) => {
    const value = compactWhitespace($(element).text());
    if (value) {
      tagValues.push(value);
    }
  });
  getMetaContents($, "article:tag").forEach((value) => {
    if (!value.includes(",")) {
      tagValues.push(value);
      return;
    }

    value
      .split(",")
      .map((part) => compactWhitespace(part))
      .filter(Boolean)
      .forEach((part) => tagValues.push(part));
  });
  const tags = uniqueStrings(tagValues);

  let author =
    getFirstText($, [".blog-article__header-detail--author .blog-article__detail-text"]) ||
    getFirstAttr($, ["meta[property='article:author']"], "content");
  author = author.replace(/^by\s+/i, "").trim();

  const rawDate =
    getFirstText($, [".blog-article__header-detail--date .blog-article__detail-text"]) ||
    getFirstAttr($, ["meta[property='article:published_time']"], "content");

  const displayDate = parseDisplayDate(rawDate);

  const bannerStyle = getFirstAttr($, [".blog-detail__banner"], "style");
  const bannerFromStyle = extractCssUrl(bannerStyle);
  const ogImage = getFirstAttr(
    $,
    ["meta[property='og:image']", "meta[name='twitter:image']"],
    "content"
  );
  const imageUrl = resolveUrl(resolvedPostUrl, bannerFromStyle || ogImage) || "";

  const bodyContainer = findBodyContainer($);
  const bodyHtml = cleanBodyHtml($, bodyContainer, resolvedPostUrl);
  const bodyText = compactWhitespace(bodyContainer.text());

  const metaDescription =
    getFirstAttr(
      $,
      ["meta[name='description']", "meta[property='og:description']"],
      "content"
    ) || "";

  const metaKeywords =
    getFirstAttr($, ["meta[name='keywords']"], "content") ||
    tags.join(", ");

  const shortText = truncate(
    getFirstText($, [".blog-article__text"]) ||
      metaDescription ||
      bodyText.slice(0, 240),
    500
  );

  const imageAltTag = truncate(
    getFirstAttr($, [".blog-detail__banner img", ".blog-article__image"], "alt") || title,
    200
  );

  const fullText = bodyHtml || bodyText;

  return {
    sourceUrl: resolvedPostUrl,
    title: truncate(title, 200),
    htmlTitle: truncate(htmlTitle, 200),
    slug: truncate(buildSlugFromUrl(resolvedPostUrl, title), 200),
    fullText,
    shortText,
    bodyHtml: fullText,
    bodyText: bodyText,
    imageAltTag,
    metaDescription: truncate(metaDescription || shortText, 250),
    metaKeywords: truncate(metaKeywords, 250),
    category,
    tags,
    author,
    displayDate,
    imageUrl,
  };
}

function buildSquidexPayload(postData, { locale = "iv", fieldMap = {} } = {}) {
  const mergedFieldMap = { ...DEFAULT_FIELD_MAP, ...(fieldMap || {}) };
  const payload = {};

  const setField = (fieldName, value) => {
    if (!fieldName) {
      return;
    }
    if (value === undefined || value === null) {
      return;
    }
    const normalizedValue = typeof value === "string" ? value.trim() : value;
    if (
      normalizedValue === "" ||
      (Array.isArray(normalizedValue) && normalizedValue.length === 0)
    ) {
      return;
    }
    payload[fieldName] = { [locale]: normalizedValue };
  };

  const sourceValues = {
    title: truncate(postData.title, 200),
    htmlTitle: truncate(postData.htmlTitle || postData.title, 200),
    slug: truncate(postData.slug, 200),
    fullText: postData.fullText || postData.bodyHtml || postData.bodyText,
    body: postData.fullText || postData.bodyHtml || postData.bodyText,
    shortText: truncate(postData.shortText, 500),
    imageAltTag: truncate(postData.imageAltTag || postData.title, 200),
    metaDescription: truncate(postData.metaDescription || postData.shortText, 250),
    metaKeywords: truncate(postData.metaKeywords, 250),
    displayDate: postData.displayDate,
    category: truncate(postData.category, 100),
    tags: uniqueStrings(postData.tags || []),
    author: truncate(postData.author, 100),
    image: Array.isArray(postData.imageAssetIds) ? postData.imageAssetIds : [],
    imageUrl: postData.imageUrl,
    sourceUrl: postData.sourceUrl,
  };

  for (const [sourceKey, fieldName] of Object.entries(mergedFieldMap)) {
    const value = sourceValues[sourceKey];

    if (sourceKey === "tags") {
      if (Array.isArray(value) && value.length > 0) {
        setField(fieldName, value);
      }
      continue;
    }

    if (sourceKey === "image") {
      if (Array.isArray(value) && value.length > 0) {
        setField(fieldName, value);
      }
      continue;
    }

    setField(fieldName, value);
  }

  return payload;
}

function createPreview(postData) {
  return {
    sourceUrl: postData.sourceUrl,
    title: postData.title,
    htmlTitle: postData.htmlTitle,
    slug: postData.slug,
    shortText: postData.shortText,
    metaDescription: postData.metaDescription,
    metaKeywords: postData.metaKeywords,
    imageAltTag: postData.imageAltTag,
    displayDate: postData.displayDate,
    category: postData.category,
    tags: postData.tags,
    author: postData.author,
    imageUrl: postData.imageUrl,
    bodyLength: (postData.bodyHtml || "").length,
  };
}

async function prepareMigrationBatch({
  sourceUrl,
  maxPosts = DEFAULT_MAX_POSTS,
  maxPages = DEFAULT_MAX_PAGES,
  locale = "iv",
  fieldMap = {},
}) {
  const postUrls = await collectBlogPostUrls({
    sourceUrl,
    maxPosts,
    maxPages,
  });

  const posts = [];
  const scrapeErrors = [];

  for (const postUrl of postUrls) {
    try {
      const extracted = await extractPostData(postUrl);
      const payload = buildSquidexPayload(extracted, { locale, fieldMap });
      posts.push({
        sourceUrl: postUrl,
        extracted,
        preview: createPreview(extracted),
        payload,
      });
    } catch (error) {
      scrapeErrors.push({
        sourceUrl: postUrl,
        error: error.message || "Failed to extract post.",
      });
    }
  }

  return {
    sourceUrl,
    discoveredPostCount: postUrls.length,
    preparedCount: posts.length,
    scrapeErrorCount: scrapeErrors.length,
    scrapeErrors,
    posts,
  };
}

async function prepareBatchFromUrls(urls, { locale = "iv", fieldMap = {} } = {}) {
  const posts = [];
  const scrapeErrors = [];

  for (const postUrl of urls) {
    try {
      const extracted = await extractPostData(postUrl);
      const payload = buildSquidexPayload(extracted, { locale, fieldMap });
      posts.push({
        sourceUrl: postUrl,
        extracted,
        preview: createPreview(extracted),
        payload,
      });
    } catch (error) {
      scrapeErrors.push({
        sourceUrl: postUrl,
        error: error.message || "Failed to extract post.",
      });
    }
  }

  return {
    sourceUrl: urls.length > 0 ? new URL(urls[0]).origin : "",
    discoveredPostCount: urls.length,
    preparedCount: posts.length,
    scrapeErrorCount: scrapeErrors.length,
    scrapeErrors,
    posts,
  };
}

module.exports = {
  prepareMigrationBatch,
  prepareBatchFromUrls,
  collectBlogPostUrls,
  extractPostData,
  buildSquidexPayload,
};
