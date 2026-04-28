# WP Offline Sync

**Version:** 0.0.1  
**Author:** Kavit Trivedi  
**License:** GPL-2.0+  
**Requires WordPress:** 5.9+  
**Requires PHP:** 7.4+

## Overview

WP Offline Sync is a WordPress plugin that delivers near-instant page loads and offline resilience by caching your site's HTML pages and optionally, static assets directly in the visitor's browser. It uses the modern **Service Worker API**, **IndexedDB**, and the **CacheStorage API** to build a persistent, intelligent client-side cache that works entirely without a server-side caching layer.

## How It Works

### Service Worker

When a visitor loads your site for the first time, WP Offline Sync registers a Service Worker (`/?wp_offline_sync_sw=1`) scoped to the site's base path. For single sites and subdomain multisite installs this is `/` (the domain root). For subdirectory multisite installs this is the subsite path without a trailing slash (e.g. `/site-1`), which ensures the Service Worker intercepts both the bare subdirectory URL (`/site-1`) and all URLs beneath it (`/site-1/`). The Service Worker intercepts every subsequent navigation request and asset request, serving responses from the local cache when possible and fetching from the network in the background to keep the cache fresh.

The Service Worker is served via a query-string URL (`/?wp_offline_sync_sw=1`) rather than a pretty path like `/wp-offline-sync-sw.js`. This ensures the request always passes through PHP/WordPress on nginx servers, which would otherwise try to serve `.js` files as static files and return a 404. The SW file is generated dynamically by PHP and prepended with a `WP_OFFLINE_SYNC_CONFIG` JavaScript object containing the current plugin settings (TTL, max entries, etc.). An **ETag** header is computed from the config and the file's modification time, so the Service Worker is only re-installed when something actually changes.

### Page Caching (IndexedDB - Stale-While-Revalidate)

HTML page responses are stored in **IndexedDB** under the database name `wp-offline-sync`, in an object store called `pages`. Each record contains:

- `url` - the full page URL (used as the primary key)
- `html` - the full HTML string of the page
- `checksum` - an FNV-1a 32-bit hash used to detect whether content has actually changed
- `lastFetched` - Unix timestamp of the last network fetch
- `metadata.title` - the page `<title>` extracted from the HTML

**Stale-while-revalidate strategy:** When a cached page is requested and it is not yet expired (within the configured TTL), the cached HTML is served instantly while a background network fetch silently refreshes the cache. If the cache entry is stale or missing, the network is hit directly and the response is stored for the next visit.

**Offline fallback:** If the user is completely offline and no cached version exists, a friendly offline page is shown.

### Asset Caching (Cache API - Stale-While-Revalidate)

Same-origin static assets (CSS, JavaScript, images, fonts, and more) are cached using the browser's **Cache API** in a bucket named `wp-offline-sync-assets`. The same stale-while-revalidate pattern applies: cached assets are served immediately while the network revalidates them in the background.

When the Service Worker prefetches or serves an HTML page, it parses the HTML to discover referenced assets (`<link href>`, `<script src>`, `<img src/srcset>`, `<source src/srcset>`, and CSS `url(...)`) and caches them automatically. Asset freshness is determined by reading the HTTP `Date` header preserved in the cached response; assets younger than the configured Prefetch TTL are skipped.

### Prefetch Manifest

The plugin exposes a REST endpoint at `/wp-json/wp-offline-sync/v1/manifest` that returns a JSON list of all published page URLs. The Service Worker fetches this manifest during installation and precaches every page in the list, along with the assets discovered by parsing each page's HTML.

The Manifest tab in the admin dashboard lets you choose between three manifest modes:

- **Auto** - the manifest is generated automatically from all published WordPress pages
- **Custom** - upload a plain-text or JSON file containing a specific list of URLs to precache
- **Disabled** - skip manifest-based precaching entirely (the Service Worker still caches pages on demand as users visit them)

### Link Prefetching

After each page load, the client script scans the links on the page and sends up to a configurable number of internal URLs to the Service Worker via `postMessage`. The Service Worker then pre-fetches and caches those pages in the background so they load instantly when the user navigates to them.

The prefetch limit is a numeric value (0-30). Setting it to `0` disables prefetching entirely. The Service Worker enforces a hard cap of 30 URLs per prefetch batch regardless of the configured value.

A separate **Prefetch TTL** (in seconds) prevents redundant re-fetching of URLs that were already cached recently. Both the page HTML and its discovered assets are skipped if they fall within this window.

### LRU Eviction

Both the page cache (IndexedDB) and the asset cache (Cache API) enforce configurable maximum entry limits. When the limit is exceeded, the **oldest entries are evicted first** (Least Recently Used), keeping the cache lean and within browser storage budgets.

## Admin Dashboard

The plugin adds an **Offline Sync** menu item to the WordPress admin sidebar. The dashboard has four tabs displayed in the following order: **Settings**, **Manifest**, **Cache Inspector**, and **Metrics**.

### Tab Navigation

Each tab updates the page URL with a `?tab=<name>` query parameter (e.g. `?tab=settings`) using `history.replaceState`, so the active tab is preserved on page refresh and can be linked to directly.

### Settings

The default tab. All settings are saved via WordPress AJAX (no page reload required). Available options:

**Page Cache**

| Setting | Description | Default |
|---|---|---|
| **Caching Enabled** | Master toggle. Disabling unregisters the Service Worker and clears all cache. | Off |
| **Page Cache TTL (seconds)** | How long before a cached page is considered stale and must be re-fetched. | 3600 (1 hour) |
| **Prefetch Links (max)** | Number of links to prefetch and cache after each page load (0 = disabled, max 30). | 0 (disabled) |
| **Prefetch TTL (seconds)** | Skip prefetching a URL that was already cached within this window. Applies to both pages and their assets. | 900 (15 min) |
| **Max Page Cache Entries** | Maximum number of HTML pages to keep in IndexedDB. Oldest entries are removed first. | 100 |
| **Exclude Logged-in Users** | Skip Service Worker registration for authenticated users. Recommended for membership sites. | On |

**Asset Cache**

| Setting | Description | Default |
|---|---|---|
| **Cache Assets** | Cache same-origin CSS, JS, images, and fonts using stale-while-revalidate. | Off |
| **Prefetch Assets** | Also cache page assets (images, CSS, JS) when prefetching links. Requires Cache Assets to be enabled and Prefetch Links to be greater than 0. | Off |
| **Max Asset Cache Entries** | Maximum number of asset files to keep in the Cache API bucket. | 200 |
| **Asset Cache TTL (seconds)** | Skip revalidating a cached asset if it was fetched within this many seconds (0 = always revalidate). | 3600 (1 hour) |

### Manifest

Controls which URLs are precached by the Service Worker during installation.

**Manifest Mode** (choose one):

- **Auto** - automatically generates a manifest from all published WordPress pages
- **Custom** - upload a `.txt` or `.json` file containing specific URLs (one per line, or a JSON array)
- **Disabled** - no precaching; the Service Worker only caches pages as users visit them

The Manifest tab also shows the current manifest URL for reference and lets you preview the generated manifest output.

### Cache Inspector

Only visible when the admin page URL includes `?debug=true` (e.g. `wp-admin/admin.php?page=wp-offline-sync&debug=true`).

Displays a live table of all pages currently stored in the browser's IndexedDB cache, including:

- Page title and URL
- Cached size
- Last fetched timestamp
- Per-entry **Delete** and **View** actions (View shows a raw HTML snapshot in a modal)
- **Clear All Cache** button to wipe the entire page cache
- **Refresh** button to reload the table

### Metrics

Only visible when the admin page URL includes `?debug=true`.

Shows aggregate statistics about the current cache state:

- Total number of cached pages and their combined storage size
- Total number of cached assets and their combined storage size (read from `Content-Length` response headers)
- Oldest and newest cache entry timestamps
- Bar-chart lists of the top 20 pages and top 20 assets by cached size

## Requirements

- **HTTPS** (or `localhost` / `127.0.0.1`) - Service Workers are restricted to secure contexts by the browser
- WordPress 5.9 or later
- PHP 7.4 or later
- A modern browser that supports Service Workers and IndexedDB (all major browsers since 2018)

---

## File Structure

```
wp-offline-sync/
├── wp-offline-sync.php                    # Plugin bootstrap, constants, hooks
├── index.php                              # Silence is golden
├── includes/
│   ├── class-wp-offline-sync.php          # Core class: SW routing, frontend enqueue
│   ├── class-wp-offline-sync-admin.php    # Admin dashboard, AJAX handlers, settings
│   └── class-wp-offline-sync-manifest.php # REST manifest endpoint
└── assets/
    ├── css/
    │   └── admin.css                      # Admin dashboard styles
    └── js/
        ├── client.js                      # Frontend: SW registration + prefetch
        ├── sw.js                          # Service Worker: caching logic
        └── admin.js                       # Admin dashboard: IndexedDB UI + settings form
```

---

## Constants

| Constant | Description |
|---|---|
| `WP_OFFLINE_SYNC_VERSION` | Current plugin version string |
| `WP_OFFLINE_SYNC_FILE` | Absolute path to the main plugin file |
| `WP_OFFLINE_SYNC_DIR` | Absolute path to the plugin directory (trailing slash) |
| `WP_OFFLINE_SYNC_URL` | URL to the plugin directory (trailing slash) |

---

## Security

- All AJAX endpoints are protected with **WordPress nonces** (`wp_offline_sync_admin`) and a `manage_options` capability check.
- Service Worker config is encoded with `JSON_HEX_TAG | JSON_HEX_AMP` to prevent HTML injection.
- Service Worker messages and fetch requests are restricted to same-origin only.
- The Service Worker file is served with `Cache-Control: no-cache` and an **ETag** to prevent stale SW installs without requiring a hard reload.
- All admin-facing user input is sanitised with `sanitize_text_field` and clamped to valid ranges before being written to `wp_options`.
- Uploaded manifest URLs are individually validated with `esc_url_raw` and `FILTER_VALIDATE_URL`; duplicates are removed before the list is stored.
- The `?debug=true` query parameter used to reveal the Cache Inspector and Metrics tabs is read-only and causes no state change (nonce verification is explicitly skipped for this flag only).
