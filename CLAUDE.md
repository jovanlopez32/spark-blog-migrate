# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

Blog-to-Squidex migration tool. Scrapes blog posts from a live website and imports them into a Squidex CMS instance via its API. Provides a web UI for triggering migrations and monitoring progress.

## Commands

- **Start (production):** `npm start` — runs `node src/server.js`
- **Start (development):** `npm run start:dev` — runs with nodemon for auto-reload
- **No test suite configured**

The server runs on `http://localhost:3000` by default (configurable via `PORT` env var).

## Architecture

### Two-phase pipeline: Scrape → Migrate

1. **Scrape phase** (`src/scrapper.js`): Crawls a blog listing page, paginates to discover post URLs, then extracts structured data (title, body HTML, metadata, images) from each post using Cheerio. Returns a batch of posts with Squidex-ready payloads.

2. **Migrate phase** (`src/server.js`): Takes the scraped batch and pushes each post to Squidex CMS via its REST API — creates content entries, uploads images as assets, and publishes. Handles auth (Bearer token + clientId), retries with exponential backoff, duplicate detection (by slug), and asset pre-checking.

### Key files

- `src/server.js` — Express server with API endpoints (`POST /api/migrate`, `GET /api/migrations/:id`). Contains all CMS interaction logic: content creation, image upload, asset management, and migration orchestration. Hardcoded CMS config (`FIXED_CONFIG`) points to the production Squidex instance.
- `src/scrapper.js` — Web scraper module. Exports `prepareMigrationBatch`, `collectBlogPostUrls`, `extractPostData`, `buildSquidexPayload`. Handles rate-limiting, retry logic, HTML parsing, and field mapping.
- `public/index.html` + `public/app.js` — Browser UI. Uses Tailwind CSS (via CDN browser build). Polls `/api/migrations/:id` every 2s for live progress updates.
- `migration-runs/` — JSON report files generated per migration run, persisted to disk.

### Request policies and retry behavior

Both scraper and CMS interactions use exponential backoff with jitter. Key constants are defined at the top of each file. Auth failures (401/403) cause immediate migration abort.
