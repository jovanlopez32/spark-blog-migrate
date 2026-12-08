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

// Room58 sites publish posts as "/news-article/{id}/{slug}" (JSON-LD uses "/news/...").
function isRoom58PostPath(path) {
  return /^\/(news-article|news)\/\d+\/[^/]+$/.test(path);
}

function isLikelyBlogPostUrl(rawUrl) {
  try {
    const url = new URL(rawUrl);
    const path = url.pathname.toLowerCase().replace(/\/+$/, "");

    if (isRoom58PostPath(path)) {
      return true;
    }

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

const LINK_MATCH_STOPWORDS = new Set([
  "the",
  "a",
  "an",
  "and",
  "or",
  "of",
  "for",
  "with",
  "your",
  "you",
  "to",
  "in",
  "on",
  "at",
  "check",
  "out",
  "our",
  "learn",
  "more",
  "near",
  "default",
  "asp",
  "aspx",
  "php",
  "html",
  "htm",
  "page",
  "id",
  "pg",
  "www",
  "com",
]);

function decodeXmlEntities(value) {
  return String(value || "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'");
}

function hostKey(hostname) {
  return String(hostname || "").toLowerCase().replace(/^www\./, "");
}

function tokenizeUrlText(value) {
  if (!value) {
    return [];
  }

  let text = String(value);
  try {
    text = decodeURIComponent(text);
  } catch {
    // keep raw text when it has malformed escapes
  }
  // Split camelCase segments like "xInventoryDetail" before lowercasing.
  text = text.replace(/([a-z0-9])([A-Z])/g, "$1 $2");

  const tokens = [];
  text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .forEach((raw) => {
      if (!raw || raw.length < 2 || /^\d+$/.test(raw) || LINK_MATCH_STOPWORDS.has(raw)) {
        return;
      }
      tokens.push(raw);
      // Legacy custom pages use an "x" prefix ("xevents" -> "events").
      if (raw.length >= 5 && raw.startsWith("x")) {
        tokens.push(raw.slice(1));
      }
    });

  return tokens;
}

function joinAdjacentTokens(tokens) {
  const pairs = [];
  for (let i = 0; i + 1 < tokens.length; i += 1) {
    pairs.push(tokens[i] + tokens[i + 1]);
  }
  return pairs;
}

function getLiveUrlTokenGroups(url) {
  // Old-platform URLs look like "/{seo-words}--{page-name}"; the part after the
  // last "--" identifies the page, so its words weigh more in the match.
  const path = url.pathname;
  const sepIndex = path.lastIndexOf("--");
  let primary = sepIndex >= 0 ? tokenizeUrlText(path.slice(sepIndex + 2)) : tokenizeUrlText(path);
  let secondary = sepIndex >= 0 ? tokenizeUrlText(path.slice(0, sepIndex)) : [];

  // Only query VALUES carry meaning ("?make=yamaha" -> "yamaha"); param names
  // like "make"/"subcategory" would create false matches.
  const query = tokenizeUrlText([...url.searchParams.values()].join(" "));

  if (primary.length === 0) {
    primary = secondary.length > 0 ? secondary : query;
    secondary = secondary.length > 0 ? query : [];
  } else {
    secondary = secondary.concat(query);
  }

  const primaryPairs = joinAdjacentTokens(primary);
  const secondaryPairs = joinAdjacentTokens(secondary);

  return {
    primary: [...new Set(primary)],
    secondary: [...new Set(secondary)],
    primaryPairs: [...new Set(primaryPairs)],
    secondaryPairs: [...new Set(secondaryPairs)],
  };
}

function scoreTokenAgainst(token, targetTokens) {
  let best = 0;
  for (const target of targetTokens) {
    if (target === token) {
      return 1;
    }
    if (
      token.length >= 4 &&
      target.length >= 4 &&
      (target.includes(token) || token.includes(target))
    ) {
      best = Math.max(best, 0.6);
    }
  }
  return best;
}

function buildTargetLinkIndex(targetPaths) {
  return (targetPaths || [])
    .map((targetPath) => ({
      path: targetPath,
      tokens: tokenizeUrlText(targetPath),
    }))
    .filter((entry) => entry.tokens.length > 0);
}

function matchLiveUrlToTarget(rawUrl, targetIndex) {
  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    return { matched: false, to: null, method: "invalid-url", score: 0 };
  }

  const path = url.pathname.replace(/\/+$/, "") || "/";
  const lowerPath = path.toLowerCase();

  if (lowerPath === "/") {
    return { matched: true, to: "/", method: "home", score: 0 };
  }

  // Soro-embedded blogs deep-link posts as "/--blogs?post={slug}".
  if (/[-/]blogs?$/.test(lowerPath)) {
    const soroSlug = slugify(url.searchParams.get("post") || "");
    return {
      matched: true,
      to: soroSlug ? `/blog/${soroSlug}` : "/blog",
      method: soroSlug ? "blog-post" : "blog-index",
      score: 0,
    };
  }

  // Room58 news listing and articles map onto the migrated blog.
  if (lowerPath === "/latest-news") {
    return { matched: true, to: "/blog", method: "blog-index", score: 0 };
  }

  // Blog URLs migrate with us: posts keep their slug, everything else goes to /blog.
  if (
    lowerPath === "/blog" ||
    lowerPath.startsWith("/blog/") ||
    isRoom58PostPath(lowerPath)
  ) {
    if (isLikelyBlogPostUrl(rawUrl)) {
      const slug = buildSlugFromUrl(rawUrl, "");
      return {
        matched: true,
        to: slug ? `/blog/${slug}` : "/blog",
        method: "blog-post",
        score: 0,
      };
    }
    return { matched: true, to: "/blog", method: "blog-index", score: 0 };
  }

  const exact = targetIndex.find((entry) => entry.path.toLowerCase() === lowerPath);
  if (exact) {
    return { matched: true, to: exact.path, method: "exact-path", score: 0 };
  }

  const groups = getLiveUrlTokenGroups(url);
  const allLiveTokens = [
    ...groups.primary,
    ...groups.secondary,
    ...groups.primaryPairs,
    ...groups.secondaryPairs,
  ];
  let best = null;

  for (const entry of targetIndex) {
    let primaryScore = 0;
    let secondaryScore = 0;

    groups.primary.forEach((token) => {
      primaryScore += 2 * scoreTokenAgainst(token, entry.tokens);
    });
    groups.primaryPairs.forEach((pair) => {
      primaryScore += entry.tokens.includes(pair) ? 2 : 0;
    });
    groups.secondary.forEach((token) => {
      secondaryScore += scoreTokenAgainst(token, entry.tokens);
    });
    groups.secondaryPairs.forEach((pair) => {
      secondaryScore += entry.tokens.includes(pair) ? 1 : 0;
    });

    const score = primaryScore + secondaryScore;
    if (score < 1) {
      continue;
    }

    // Prefer precise targets: every target word the live URL does not mention
    // makes the candidate less likely ("/services" over "/hours-red-wing-service").
    const unmatchedTargetTokens = entry.tokens.filter(
      (token) => scoreTokenAgainst(token, allLiveTokens) === 0
    ).length;
    const rank = score - 0.5 * unmatchedTargetTokens;

    const candidate = { entry, score, primaryScore, rank };
    if (!best) {
      best = candidate;
      continue;
    }

    const bestHasPrimary = best.primaryScore > 0;
    const candidateHasPrimary = candidate.primaryScore > 0;

    if (
      (candidateHasPrimary && !bestHasPrimary) ||
      (candidateHasPrimary === bestHasPrimary &&
        (candidate.rank > best.rank ||
          (candidate.rank === best.rank && entry.tokens.length < best.entry.tokens.length) ||
          (candidate.rank === best.rank &&
            entry.tokens.length === best.entry.tokens.length &&
            entry.path.length < best.entry.path.length)))
    ) {
      best = candidate;
    }
  }

  if (best) {
    return { matched: true, to: best.entry.path, method: "word-match", score: best.rank };
  }

  return { matched: false, to: null, method: "no-match", score: 0 };
}

async function fetchLiveSitemapUrls(sourceUrl) {
  let origin;
  try {
    origin = new URL(sourceUrl).origin;
  } catch {
    return [];
  }

  // Old Spark sites serve /content/sitemap.xml; Room58 sites serve /sitemap.xml.
  for (const sitemapUrl of [`${origin}/content/sitemap.xml`, `${origin}/sitemap.xml`]) {
    try {
      const xml = await fetchHtml(sitemapUrl, {
        kind: "post",
        accept: "application/xml,text/xml,*/*",
      });
      const urls = [];
      const locRegex = /<loc>\s*([^<]+?)\s*<\/loc>/gi;
      let match;
      while ((match = locRegex.exec(String(xml))) !== null) {
        urls.push(decodeXmlEntities(match[1]));
      }
      if (urls.length > 0) {
        return uniqueStrings(urls);
      }
    } catch (error) {
      console.log(`[scraper] Failed to load live sitemap ${sitemapUrl}: ${error.message || error}`);
    }
  }

  return [];
}

async function fetchTargetSitemapPaths(targetSiteUrl) {
  let origin;
  try {
    origin = new URL(targetSiteUrl).origin;
  } catch {
    return [];
  }

  const sitemapUrl = `${origin}/sitemap`;

  try {
    const html = await fetchHtml(sitemapUrl, { kind: "post" });
    const $ = cheerio.load(html);
    const paths = new Set();
    const originHost = hostKey(new URL(origin).hostname);

    $("a[href]").each((_, element) => {
      const href = compactWhitespace($(element).attr("href"));
      if (!href || href.startsWith("#") || /^(mailto:|tel:|javascript:)/i.test(href)) {
        return;
      }

      const resolved = resolveUrl(sitemapUrl, href);
      if (!resolved || !isHttpUrl(resolved)) {
        return;
      }

      let url;
      try {
        url = new URL(resolved);
      } catch {
        return;
      }

      if (hostKey(url.hostname) !== originHost) {
        return;
      }

      const path = url.pathname.replace(/\/+$/, "") || "/";
      if (path === "/" || path.toLowerCase() === "/sitemap") {
        return;
      }

      paths.add(path + (url.search || ""));
    });

    return [...paths];
  } catch (error) {
    console.log(`[scraper] Failed to load target sitemap ${sitemapUrl}: ${error.message || error}`);
    return [];
  }
}

function createLinkRewriter({ liveSiteUrl, targetPaths }) {
  let liveHost = "";
  try {
    liveHost = hostKey(new URL(liveSiteUrl).hostname);
  } catch {
    liveHost = "";
  }

  const targetIndex = buildTargetLinkIndex(targetPaths);
  const mappings = new Map();

  const isLiveSiteUrl = (absoluteUrl) => {
    if (!liveHost) {
      return false;
    }
    try {
      return hostKey(new URL(absoluteUrl).hostname) === liveHost;
    } catch {
      return false;
    }
  };

  const rewrite = (rawUrl, source = "content") => {
    const key = normalizeUrl(rawUrl) || String(rawUrl);
    if (mappings.has(key)) {
      return mappings.get(key);
    }

    // Sitemaps sometimes list external (or malformed) URLs; never remap those.
    const match = isLiveSiteUrl(rawUrl)
      ? matchLiveUrlToTarget(rawUrl, targetIndex)
      : { matched: false, to: null, method: "external-url", score: 0 };
    const entry = {
      from: key,
      to: match.matched ? match.to : null,
      matched: match.matched,
      method: match.method,
      score: Math.round((match.score || 0) * 10) / 10,
      source,
    };
    mappings.set(key, entry);
    return entry;
  };

  return {
    isLiveSiteUrl,
    rewrite,
    hasTargets: targetIndex.length > 0,
    getMappings: () => [...mappings.values()],
  };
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

function getJsonLdDatePublished($) {
  let found = "";
  $("script[type='application/ld+json']").each((_, element) => {
    if (found) {
      return;
    }
    try {
      const data = JSON.parse($(element).text());
      const entries = Array.isArray(data) ? data : [data];
      const article = entries.find((entry) => entry && entry.datePublished);
      found = article ? compactWhitespace(article.datePublished) : "";
    } catch {
      // ignore malformed JSON-LD
    }
  });
  return found;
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

// Room58 bodies are page-builder rows full of layout wrappers and inline <style>;
// rebuild them as plain content: text blocks keep their HTML, image blocks become <img>.
// Rows with more than one column keep a minimal grid markup (PB-row > PB-block--* PB-span-N)
// so the new site can style the layout; editor-only classes are dropped.
function flattenPageBuilderBody($, container, title) {
  const flat = $("<div></div>");
  const titleKey = compactWhitespace(title).toLowerCase();

  const renderBlock = (block) => {
    if (block.hasClass("PB-block--text")) {
      const content = block.find(".PB-block--text-content").first();
      const text = compactWhitespace(content.text());
      if (!text) {
        return null;
      }
      // The first block usually repeats the post title as an <h1>.
      if (titleKey && text.toLowerCase() === titleKey && flat.children().length === 0) {
        return null;
      }
      return { type: "text", html: content.html() };
    }

    if (block.hasClass("PB-block--image")) {
      const img = block.find("img").first();
      const src =
        compactWhitespace(img.attr("src")) ||
        compactWhitespace(img.attr("data-src")) ||
        compactWhitespace(block.find("source[srcset]").first().attr("srcset")).split(/\s+/)[0];
      if (!src) {
        return null;
      }
      const imgTag = $("<img>").attr("src", src).attr("alt", compactWhitespace(img.attr("alt")));
      const link = compactWhitespace(block.find("a[href]").first().attr("href"));
      return { type: "image", html: link ? $("<a></a>").attr("href", link).append(imgTag) : imgTag };
    }

    return null;
  };

  const getSpanClass = (block) => (String(block.attr("class") || "").match(/\bPB-span-\d+\b/) || [])[0];

  const rows = container.find(".PB-row");
  const groups = rows.length
    ? rows.toArray().map((row) => $(row).find(".PB-block").toArray())
    : container.find(".PB-block").toArray().map((block) => [block]);

  for (const group of groups) {
    const items = [];
    for (const element of group) {
      const block = $(element);
      const rendered = renderBlock(block);
      if (rendered) {
        items.push({ ...rendered, span: getSpanClass(block) });
      }
    }

    if (items.length > 1) {
      const row = $('<div class="PB-row"></div>');
      for (const item of items) {
        const classes = [`PB-block--${item.type}`, item.span].filter(Boolean).join(" ");
        row.append($("<div></div>").attr("class", classes).append(item.html));
      }
      flat.append(row);
    } else if (items.length === 1) {
      flat.append(items[0].html);
    }
  }

  return flat;
}

function findBodyContainer($, { title = "" } = {}) {
  const pageBuilder = $("article#PB-wrapper").first();
  if (pageBuilder.length && pageBuilder.find(".PB-block").length) {
    return flattenPageBuilderBody($, pageBuilder, title);
  }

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

function cleanBodyHtml($, bodyContainer, pageUrl, linkRewriter = null) {
  if (!bodyContainer || !bodyContainer.length) {
    return "";
  }

  const cleaned = bodyContainer.clone();
  cleaned.find("script, style, noscript, iframe").remove();

  cleaned.find("a").each((_, element) => {
    const el = $(element);
    const text = compactWhitespace(el.text());
    const href = compactWhitespace(el.attr("href"));

    if (!href) {
      if (text) {
        el.replaceWith(text);
      } else if (!el.children().length) {
        el.remove();
      }
      return;
    }

    if (/^(mailto:|tel:)/i.test(href)) {
      return;
    }

    if (/^(javascript:|#)/i.test(href)) {
      el.replaceWith(text || "");
      return;
    }

    const resolved = resolveUrl(pageUrl, href);
    if (!resolved || !isHttpUrl(resolved)) {
      el.replaceWith(text || "");
      return;
    }

    // Internal links get remapped to the new site (relative path). When no match
    // is found — or no target sitemap is available — the original absolute link
    // to the live site is kept. External links are kept untouched.
    if (linkRewriter && linkRewriter.isLiveSiteUrl(resolved)) {
      const mapping = linkRewriter.rewrite(resolved, "content");
      el.attr("href", mapping.matched ? mapping.to : resolved);
      return;
    }

    el.attr("href", resolved);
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

async function fetchHtml(url, { kind = "generic", accept = "text/html,application/xhtml+xml" } = {}) {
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
          Accept: accept,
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

function extractCardExcerpt($, element) {
  const card = $(element).closest(".blog-article");
  if (card.length) {
    return compactWhitespace(card.find(".blog-article__text").first().text());
  }

  const room58Card = $(element).closest(".newsList-item");
  if (room58Card.length) {
    return compactWhitespace(room58Card.find(".newsList-item-content > p").first().text());
  }

  return "";
}

function extractPostLinks($, pageUrl, excerptByUrl = null) {
  const links = new Set();
  const pageOrigin = new URL(pageUrl).origin;

  const collectFrom = (selector) => {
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

      // Listing cards hold the real preview text; detail pages don't have it.
      if (excerptByUrl && !excerptByUrl.get(normalized)) {
        const excerpt = extractCardExcerpt($, element);
        if (excerpt) {
          excerptByUrl.set(normalized, excerpt);
        }
      }
    });
  };

  const cardSelectors = [
    ".blog-article__heading-link[href]",
    ".blog-article__cta[href]",
    ".blog-article__image-link[href]",
    ".newsList-item-content-link[href]",
    ".newsList-item header a[href]",
    ".newsList-item-img[href]",
  ];

  cardSelectors.forEach(collectFrom);

  if (links.size > 0) {
    return [...links];
  }

  collectFrom("a[href*='/blog/'][href]");
  collectFrom("a[href*='/news-article/'][href]");

  return [...links];
}

function extractNextPageLinks($, pageUrl) {
  const links = new Set();
  const pageOrigin = new URL(pageUrl).origin;
  const pagePath = new URL(pageUrl).pathname.toLowerCase();

  const selectors = [
    ".blog-pagination__link--next[href]",
    "a[rel='next'][href]",
    ".blog-pagination__link[href]",
    "nav.pagination a[href]",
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
      const resolvedPath = resolvedUrl.pathname.toLowerCase();
      if (!resolvedPath.startsWith("/blog") && resolvedPath !== pagePath) {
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

async function collectBlogPostCards({
  sourceUrl,
  maxPosts = DEFAULT_MAX_POSTS,
  maxPages = DEFAULT_MAX_PAGES,
}) {
  const normalizedStart = normalizeUrl(sourceUrl);
  if (!normalizedStart) {
    throw new Error("Invalid source URL.");
  }

  const excerptByUrl = new Map();

  if (isLikelyBlogPostUrl(normalizedStart)) {
    return {
      postUrls: [normalizeUrl(normalizedStart, { stripQuery: true })],
      excerptByUrl,
    };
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

    extractPostLinks($, normalizedPage, excerptByUrl).forEach((postUrl) => {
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

  return {
    postUrls: [...postUrls].slice(0, maxPosts),
    excerptByUrl,
  };
}

async function collectBlogPostUrls(options) {
  const { postUrls } = await collectBlogPostCards(options);
  return postUrls;
}

async function extractPostData(postUrl, { listingExcerpt = "", linkRewriter = null } = {}) {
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
    getFirstText($, [".blog-article__heading", ".mainContent-header h1", "h1", "article h1"]) ||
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
    getFirstText($, [
      ".blog-article__header-detail--author .blog-article__detail-text",
      ".mainContent-header address.author",
    ]) || getFirstAttr($, ["meta[property='article:author']"], "content");
  author = author.replace(/^by\s+/i, "").trim();

  const rawDate =
    getFirstText($, [".blog-article__header-detail--date .blog-article__detail-text"]) ||
    getFirstAttr($, ["meta[property='article:published_time']"], "content") ||
    getFirstAttr($, [".mainContent-header time[datetime]"], "datetime") ||
    getJsonLdDatePublished($);

  const displayDate = parseDisplayDate(rawDate);

  const bannerStyle = getFirstAttr($, [".blog-detail__banner"], "style");
  const bannerFromStyle = extractCssUrl(bannerStyle);
  const ogImage = getFirstAttr(
    $,
    ["meta[property='og:image']", "meta[name='twitter:image']"],
    "content"
  );
  const imageUrl = resolveUrl(resolvedPostUrl, bannerFromStyle || ogImage) || "";

  const bodyContainer = findBodyContainer($, { title });
  const bodyHtml = cleanBodyHtml($, bodyContainer, resolvedPostUrl, linkRewriter);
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

  // The real per-post summary lives on the listing cards; the detail page's meta
  // description is a site-wide generic text, so it is only the last resort.
  const shortText = truncate(
    compactWhitespace(listingExcerpt) ||
      getFirstText($, [".blog-article__text"]) ||
      compactWhitespace(bodyContainer.find("p").first().text()) ||
      bodyText.slice(0, 240) ||
      metaDescription,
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

// Soro (app.trysoro.com) blogs render client-side from an embed script: the
// script inlines the article list and each body is fetched from its API.
function findSoroEmbedUrl($, pageUrl) {
  const src = getFirstAttr($, ["script[src*='trysoro.com/api/embed/']"], "src");
  return src ? resolveUrl(pageUrl, src) : null;
}

function readSoroScriptVar(script, name) {
  const match = script.match(new RegExp(`var\\s+${name}\\s*=\\s*(.+?);?\\s*$`, "m"));
  if (!match) {
    return null;
  }
  try {
    return JSON.parse(match[1].trim().replace(/;$/, "").replace(/^'(.*)'$/, '"$1"'));
  } catch {
    return null;
  }
}

async function loadSoroBlog(embedUrl) {
  const script = String(
    await fetchHtml(embedUrl, { kind: "listing", accept: "application/javascript,*/*" })
  );
  const articles = readSoroScriptVar(script, "SORO_ARTICLES");
  if (!Array.isArray(articles)) {
    throw new Error(`Could not read the article list from Soro embed ${embedUrl}`);
  }

  const token = readSoroScriptVar(script, "SORO_TOKEN") || new URL(embedUrl).pathname.split("/").pop();
  const apiBase = readSoroScriptVar(script, "SORO_API_BASE") || new URL(embedUrl).origin;
  return { articles, token, apiBase };
}

async function extractSoroPostData(article, { soro, listingUrl, linkRewriter = null }) {
  let content = article.content;
  if (!content) {
    const response = await fetchHtml(`${soro.apiBase}/api/embed/${soro.token}/article/${article.id}`, {
      kind: "post",
      accept: "application/json",
    });
    content = (typeof response === "string" ? JSON.parse(response) : response)?.content || "";
  }

  const sourceUrl = new URL(listingUrl);
  sourceUrl.search = "";
  sourceUrl.searchParams.set("post", article.slug);

  const $ = cheerio.load(`<div id="soro-body">${content}</div>`);
  const bodyContainer = $("#soro-body");
  const bodyHtml = cleanBodyHtml($, bodyContainer, sourceUrl.toString(), linkRewriter);
  const bodyText = compactWhitespace(bodyContainer.text());
  const title = compactWhitespace(article.title);
  const shortText = truncate(
    compactWhitespace(article.excerpt) || compactWhitespace(bodyContainer.find("p").first().text()),
    500
  );

  return {
    sourceUrl: sourceUrl.toString(),
    title: truncate(title, 200),
    htmlTitle: truncate(title, 200),
    slug: truncate(slugify(article.slug || title), 200),
    fullText: bodyHtml || bodyText,
    shortText,
    bodyHtml: bodyHtml || bodyText,
    bodyText,
    imageAltTag: truncate(title, 200),
    metaDescription: truncate(shortText, 250),
    metaKeywords: "",
    category: "",
    tags: [],
    author: "",
    displayDate: parseDisplayDate(article.isoDate || article.date),
    imageUrl: article.image || "",
  };
}

async function prepareSoroPosts({ embedUrl, listingUrl, maxPosts, locale, fieldMap, linkRewriter }) {
  const soro = await loadSoroBlog(embedUrl);
  const articles = soro.articles.slice(0, maxPosts);
  console.log(`[scraper] Soro blog detected (${embedUrl}): ${soro.articles.length} articles`);

  const posts = [];
  const scrapeErrors = [];
  for (const article of articles) {
    try {
      const extracted = await extractSoroPostData(article, { soro, listingUrl, linkRewriter });
      posts.push({
        sourceUrl: extracted.sourceUrl,
        extracted,
        preview: createPreview(extracted),
        payload: buildSquidexPayload(extracted, { locale, fieldMap }),
      });
    } catch (error) {
      scrapeErrors.push({
        sourceUrl: `${listingUrl}?post=${article.slug}`,
        error: error.message || "Failed to extract Soro article.",
      });
    }
  }

  return { discoveredPostCount: articles.length, posts, scrapeErrors };
}

async function detectSoroEmbedUrl(sourceUrl) {
  try {
    const html = await fetchHtml(sourceUrl, { kind: "listing" });
    return findSoroEmbedUrl(cheerio.load(html), sourceUrl);
  } catch {
    return null;
  }
}

async function prepareMigrationBatch({
  sourceUrl,
  targetSiteUrl = "",
  maxPosts = DEFAULT_MAX_POSTS,
  maxPages = DEFAULT_MAX_PAGES,
  locale = "iv",
  fieldMap = {},
}) {
  let linkRewriter = null;
  let liveSitemapUrlCount = 0;
  let targetPathCount = 0;

  if (targetSiteUrl) {
    const liveSitemapUrls = await fetchLiveSitemapUrls(normalizeUrl(sourceUrl) || sourceUrl);
    const targetPaths = await fetchTargetSitemapPaths(normalizeUrl(targetSiteUrl) || targetSiteUrl);

    liveSitemapUrlCount = liveSitemapUrls.length;
    targetPathCount = targetPaths.length;
    linkRewriter = createLinkRewriter({ liveSiteUrl: sourceUrl, targetPaths });

    // Pre-map every live-sitemap URL so the report carries the full collection,
    // even for pages never linked from a post body.
    liveSitemapUrls.forEach((liveUrl) => linkRewriter.rewrite(liveUrl, "sitemap"));
  }

  const soroEmbedUrl = await detectSoroEmbedUrl(normalizeUrl(sourceUrl) || sourceUrl);
  const soroBatch = soroEmbedUrl
    ? await prepareSoroPosts({
        embedUrl: soroEmbedUrl,
        listingUrl: normalizeUrl(sourceUrl, { stripQuery: true }) || sourceUrl,
        maxPosts,
        locale,
        fieldMap,
        linkRewriter,
      })
    : null;

  const { postUrls, excerptByUrl } = soroBatch
    ? { postUrls: [], excerptByUrl: new Map() }
    : await collectBlogPostCards({ sourceUrl, maxPosts, maxPages });

  const posts = soroBatch ? soroBatch.posts : [];
  const scrapeErrors = soroBatch ? soroBatch.scrapeErrors : [];

  for (const postUrl of postUrls) {
    try {
      const extracted = await extractPostData(postUrl, {
        listingExcerpt: excerptByUrl.get(postUrl) || "",
        linkRewriter,
      });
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

  let linkMapping = null;
  if (linkRewriter) {
    const mappings = linkRewriter.getMappings();
    linkMapping = {
      targetSiteUrl,
      liveSitemapUrlCount,
      targetPathCount,
      matchedCount: mappings.filter((entry) => entry.matched).length,
      unmatchedCount: mappings.filter((entry) => !entry.matched).length,
      mappings,
    };
  }

  return {
    sourceUrl,
    targetSiteUrl,
    discoveredPostCount: soroBatch ? soroBatch.discoveredPostCount : postUrls.length,
    preparedCount: posts.length,
    scrapeErrorCount: scrapeErrors.length,
    scrapeErrors,
    linkMapping,
    posts,
  };
}

module.exports = {
  prepareMigrationBatch,
  collectBlogPostUrls,
  extractPostData,
  buildSquidexPayload,
  fetchLiveSitemapUrls,
  fetchTargetSitemapPaths,
  createLinkRewriter,
  matchLiveUrlToTarget,
  buildTargetLinkIndex,
};
