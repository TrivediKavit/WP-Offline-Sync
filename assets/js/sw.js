/**
 * WP Offline Sync – Service Worker
 *
 * This Service Worker implements aggressive client-side caching for WordPress sites.
 * It intercepts navigation requests and caches HTML pages in IndexedDB, along with
 * static assets in the Cache API. The SW is served dynamically by PHP with
 * configuration prepended as WP_OFFLINE_SYNC_CONFIG.
 *
 * Key features:
 * - Stale-while-revalidate caching for pages
 * - LRU eviction to manage storage limits
 * - Asset caching with background revalidation
 * - Aggressive prefetching of visible links
 * - Admin interface integration via message passing
 * - Graceful offline fallback
 */

/* global WP_OFFLINE_SYNC_CONFIG */

const IDB_NAME    = WP_OFFLINE_SYNC_CONFIG.idbName;
const IDB_STORE   = WP_OFFLINE_SYNC_CONFIG.idbStore;
const VERSION     = WP_OFFLINE_SYNC_CONFIG.version;
const ASSET_CACHE = WP_OFFLINE_SYNC_CONFIG.assetCacheName;
const BASE_PATH   = WP_OFFLINE_SYNC_CONFIG.siteBasePath; // '/' or '/site1/' for multisite

// ─────────────────────────────────────────────────────────────────────────
// IndexedDB helpers
// A single DB handle is reused across the SW lifetime.
// ─────────────────────────────────────────────────────────────────────────

let _db = null;

/**
 * Get or create the IndexedDB database connection.
 *
 * Creates the database and object store schema if they don't exist.
 * Reuses the connection across the service worker's lifetime.
 *
 * @return {Promise<IDBDatabase>} Database connection promise
 */
function getDB() {
	if ( _db ) return Promise.resolve( _db );

	return new Promise( ( resolve, reject ) => {
		const req = indexedDB.open( IDB_NAME, 1 );

		req.onupgradeneeded = ( evt ) => {
			const db = evt.target.result;
			if ( ! db.objectStoreNames.contains( IDB_STORE ) ) {
				const store = db.createObjectStore( IDB_STORE, { keyPath: 'url' } );
				store.createIndex( 'lastFetched', 'lastFetched', { unique: false } );
			}
		};

		req.onsuccess = ( evt ) => {
			_db = evt.target.result;
			resolve( _db );
		};

		req.onerror = () => reject( req.error );
	} );
}

/**
 * Retrieve a cached page record from IndexedDB.
 *
 * @param {string} url The URL to look up
 * @return {Promise<Object|null>} The cached record or null if not found
 */
async function dbGet( url ) {
	const db = await getDB();
	return new Promise( ( resolve, reject ) => {
		const tx  = db.transaction( IDB_STORE, 'readonly' );
		const req = tx.objectStore( IDB_STORE ).get( url );
		req.onsuccess = () => resolve( req.result || null );
		req.onerror   = () => reject( req.error );
	} );
}

/**
 * Store or update a page record in IndexedDB.
 *
 * @param {Object} record The record to store (must have url key)
 * @return {Promise<void>}
 */
async function dbPut( record ) {
	const db = await getDB();
	return new Promise( ( resolve, reject ) => {
		const tx  = db.transaction( IDB_STORE, 'readwrite' );
		const req = tx.objectStore( IDB_STORE ).put( record );
		req.onsuccess = () => resolve();
		req.onerror   = () => reject( req.error );
	} );
}

/**
 * Delete a cached page record from IndexedDB.
 *
 * @param {string} url The URL to delete
 * @return {Promise<void>}
 */
async function dbDelete( url ) {
	const db = await getDB();
	return new Promise( ( resolve, reject ) => {
		const tx  = db.transaction( IDB_STORE, 'readwrite' );
		const req = tx.objectStore( IDB_STORE ).delete( url );
		req.onsuccess = () => resolve();
		req.onerror   = () => reject( req.error );
	} );
}

/**
 * Retrieve all cached page records from IndexedDB.
 *
 * @return {Promise<Array>} Array of all cached records
 */
async function dbGetAll() {
	const db = await getDB();
	return new Promise( ( resolve, reject ) => {
		const tx  = db.transaction( IDB_STORE, 'readonly' );
		const req = tx.objectStore( IDB_STORE ).getAll();
		req.onsuccess = () => resolve( req.result || [] );
		req.onerror   = () => reject( req.error );
	} );
}

/**
 * Clear all cached page records from IndexedDB.
 *
 * @return {Promise<void>}
 */
async function dbClear() {
	const db = await getDB();
	return new Promise( ( resolve, reject ) => {
		const tx  = db.transaction( IDB_STORE, 'readwrite' );
		const req = tx.objectStore( IDB_STORE ).clear();
		req.onsuccess = () => resolve();
		req.onerror   = () => reject( req.error );
	} );
}

// ─────────────────────────────────────────────────────────────────────────
// FNV-1a 32-bit checksum – fast and good enough for change detection
// ─────────────────────────────────────────────────────────────────────────

/**
 * Calculate FNV-1a 32-bit hash for content change detection.
 *
 * Used to determine if cached content has changed without storing
 * full content diffs. Fast and suitable for HTML change detection.
 *
 * @param {string} str The string to hash
 * @return {string} Hexadecimal hash string
 */
function fnv32a( str ) {
	let h = 0x811c9dc5 >>> 0;
	for ( let i = 0; i < str.length; i++ ) {
		h ^= str.charCodeAt( i );
		h  = Math.imul( h, 0x01000193 ) >>> 0;
	}
	return h.toString( 16 );
}

// ─────────────────────────────────────────────────────────────────────────
// URL helpers
// ─────────────────────────────────────────────────────────────────────────

// WP system path suffixes relative to the site base — e.g. for /site1/ these
// expand to /site1/wp-admin, /site1/wp-login.php, etc.
const SKIP_SUFFIXES = [ 'wp-admin', 'wp-login.php', 'wp-cron.php', 'wp-json' ];

/**
 * Check if a URL is eligible for aggressive caching.
 *
 * Only caches same-origin URLs within this site's scope that don't match
 * WordPress admin/API paths. Path checks are relative to BASE_PATH so the
 * logic works correctly on both single-site and multisite subdirectory installs.
 *
 * @param {string} url The URL to check
 * @return {boolean} True if the URL can be cached
 */
function isCacheable( url ) {
	try {
		const u = new URL( url );
		if ( u.origin !== self.location.origin ) return false;
		// Normalise the pathname by appending a trailing slash before the scope
		// check. Without this, subdirectory roots like /site-1 fail
		// the startsWith test against BASE_PATH (/site-1/).
		const pathname = u.pathname.endsWith( '/' ) ? u.pathname : u.pathname + '/';
		if ( ! pathname.startsWith( BASE_PATH ) ) return false;
		// Skip the SW query-string endpoint itself.
		if ( u.searchParams.get( 'wp_offline_sync_sw' ) ) return false;
		const rel = pathname.slice( BASE_PATH.length );
		return ! SKIP_SUFFIXES.some( ( s ) => rel.startsWith( s ) );
	} catch {
		return false;
	}
}

/**
 * Check if a cached record has expired based on TTL setting.
 *
 * @param {Object} record The cached record with lastFetched timestamp
 * @return {boolean} True if the record is expired
 */
function isExpired( record ) {
	if ( ! WP_OFFLINE_SYNC_CONFIG.ttl ) return false;
	return ( Date.now() - record.lastFetched ) > ( WP_OFFLINE_SYNC_CONFIG.ttl * 1000 );
}

/**
 * Extract page title from HTML content.
 *
 * Searches for <title> tag content, limited to first 50KB and 300 chars
 * to avoid performance issues with malformed HTML.
 *
 * @param {string} html The HTML content to parse
 * @return {string} The extracted title or empty string
 */
function extractTitle( html ) {
	// Cap search length to avoid backtracking on pathological input.
	const m = html.slice( 0, 50000 ).match( /<title[^>]*>([^<]{0,300})<\/title>/i );
	return m ? m[ 1 ].trim() : '';
}

// ─────────────────────────────────────────────────────────────────────────
// Core: fetch from network and update IndexedDB
// ─────────────────────────────────────────────────────────────────────────

/**
 * Fetch a URL and cache it with metadata.
 *
 * Downloads HTML content, calculates a checksum for change detection,
 * and stores both the content and metadata in IndexedDB. Only caches
 * successful HTML responses. Updates timestamps for unchanged content.
 *
 * @param {string} url The URL to fetch and cache
 * @return {Promise<Response>} Response object with cached HTML
 */
async function fetchAndCache( url ) {
	const resp = await fetch( url, {
		credentials: 'same-origin',
		headers: { 'X-WP-Offline-Sync': '1' },
	} );

	// Only cache successful HTML responses.
	if ( ! resp.ok ) return resp;
	const ct = ( resp.headers.get( 'content-type' ) || '' ).toLowerCase().split( ';' )[ 0 ].trim();
	if ( ct !== 'text/html' ) return resp;

	const html     = await resp.text();
	const cs       = fnv32a( html );
	const existing = await dbGet( url );

	if ( ! existing || existing.checksum !== cs ) {
		await dbPut( {
			url,
			html,
			checksum:    cs,
			lastFetched: Date.now(),
			metadata:    { title: extractTitle( html ) },
		} );
	} else {
		// Content unchanged – only refresh the timestamp.
		await dbPut( { ...existing, lastFetched: Date.now() } );
	}

	// Evict before returning so the SW can't terminate with pending IDB deletes.
	await evict().catch( () => {} );

	return new Response( html, {
		status:  200,
		headers: {
			'Content-Type':          'text/html; charset=utf-8',
			'X-WP-Offline-Sync-Hit': 'network',
		},
	} );
}

// ─────────────────────────────────────────────────────────────────────────
// LRU eviction – removes the oldest entries when maxEntries is exceeded
// ─────────────────────────────────────────────────────────────────────────

/**
 * Evict least recently used cache entries when exceeding maxEntries.
 *
 * Sorts all cached entries by lastFetched timestamp and removes the oldest
 * entries until the cache size is within the configured limit.
 *
 * @return {Promise<void>}
 */
async function evict() {
	const all = await dbGetAll();
	const max = WP_OFFLINE_SYNC_CONFIG.maxEntries || 100;
	if ( all.length <= max ) return;

	all.sort( ( a, b ) => a.lastFetched - b.lastFetched );
	const toDelete = all.slice( 0, all.length - max );
	for ( const r of toDelete ) {
		await dbDelete( r.url );
	}
}

// ─────────────────────────────────────────────────────────────────────────
// Asset caching (Cache API – stale-while-revalidate)
// ─────────────────────────────────────────────────────────────────────────

const ASSET_EXT_RE = /\.(css|js|mjs|png|jpe?g|gif|webp|svg|ico|woff2?|ttf|otf|eot)(\?|$)/i;

/**
 * Check if a request is for a cacheable static asset.
 *
 * Matches common static file extensions for CSS, JS, images, and fonts.
 * Only caches same-origin GET requests.
 *
 * @param {Request} request The request to check
 * @return {boolean} True if the request is for a cacheable asset
 */
function isAssetRequest( request ) {
	if ( request.method !== 'GET' ) return false;
	try {
		const u = new URL( request.url );
		// Same-origin only; cross-origin CDN assets stay with the browser cache.
		if ( u.origin !== self.location.origin ) return false;
		return ASSET_EXT_RE.test( u.pathname );
	} catch {
		return false;
	}
}

/**
 * Handle asset requests with stale-while-revalidate caching.
 *
 * Uses the Cache API for static assets (CSS, JS, images, fonts).
 * Serves cached assets immediately while refreshing in background.
 * Evicts oldest assets when exceeding maxAssetEntries limit.
 *
 * @param {Request} request The asset request to handle
 * @return {Promise<Response>} Response with cached or fresh asset
 */
async function handleAsset( request ) {
	const cache  = await caches.open( ASSET_CACHE );
	const cached = await cache.match( request );

	// If a revalidation TTL is configured and the cached copy is still fresh,
	// serve it directly without firing any network request.
	const assetTtl = WP_OFFLINE_SYNC_CONFIG.assetTtl || 0;
	if ( cached && assetTtl > 0 ) {
		const dateHeader = cached.headers.get( 'Date' );
		if ( dateHeader ) {
			const age = Date.now() - new Date( dateHeader ).getTime();
			if ( age < assetTtl * 1000 ) {
				return cached;
			}
		}
	}

	const revalidate = fetch( request ).then( ( resp ) => {
		if ( resp && resp.ok ) {
			cache.put( request, resp.clone() );
			evictAssets().catch( () => {} );
		}
		return resp;
	} ).catch( () => null );

	if ( cached ) {
		// Serve stale immediately, update in background.
		revalidate.catch( () => {} );
		return cached;
	}

	// Cache miss: wait for network.
	const resp = await revalidate;
	return resp || new Response( '', { status: 503 } );
}

/**
 * Evict least recently used asset cache entries.
 *
 * Removes oldest cached assets when exceeding maxAssetEntries limit.
 * Cache API maintains insertion order, so oldest entries are first.
 *
 * @return {Promise<void>}
 */
async function evictAssets() {
	const max   = WP_OFFLINE_SYNC_CONFIG.maxAssetEntries || 200;
	const cache = await caches.open( ASSET_CACHE );
	const keys  = await cache.keys();
	if ( keys.length <= max ) return;
	// Cache API preserves insertion order; oldest entries are first.
	for ( const req of keys.slice( 0, keys.length - max ) ) {
		await cache.delete( req );
	}
}

/**
 * Check whether a cached asset response is still fresh.
 *
 * Uses the standard HTTP `Date` response header (set by the server and
 * preserved verbatim in the Cache API) to determine age. If the header is
 * missing we treat the entry as stale so it gets refreshed.
 *
 * @param {Response|undefined} cached  The cached response, or undefined if absent.
 * @return {boolean}  True when the entry exists and is younger than prefetchTtl.
 */
function isAssetFresh( cached ) {
	if ( ! cached ) return false;
	const dateHeader = cached.headers.get( 'Date' );
	if ( ! dateHeader ) return false;
	const age = Date.now() - new Date( dateHeader ).getTime();
	return age < WP_OFFLINE_SYNC_CONFIG.prefetchTtl * 1000;
}

// ─────────────────────────────────────────────────────────────────────────
// Full precaching from manifest
// Fetches the PHP-generated manifest and downloads every listed URL into
// the appropriate store: assets → Cache API, HTML pages → IndexedDB.
// ─────────────────────────────────────────────────────────────────────────

/**
 * Extract cacheable asset URLs from a raw HTML string.
 *
 * DOMParser is not available in Service Workers, so we use regex instead.
 * Handles:  <link href>, <script src>, <img src/srcset>,
 *           <source src/srcset>, and inline style url(…).
 * Relative URLs are resolved against baseUrl.
 *
 * @param {string} html     Raw HTML markup.
 * @param {string} baseUrl  Absolute URL of the page (for resolving relative paths).
 * @return {string[]}       Deduplicated array of absolute asset URLs.
 */
function extractAssetsFromHtml( html, baseUrl ) {
	const found = new Set();
	const base  = new URL( baseUrl );

	const resolve = ( src ) => {
		if ( ! src || src.startsWith( 'data:' ) || src.startsWith( '#' ) ) return null;
		try {
			return new URL( src, base ).toString();
		} catch {
			return null;
		}
	};

	// srcset="url1 1x, url2 2x"  or  srcset="url1 100w, url2 200w"
	const addSrcset = ( srcset ) => {
		srcset.split( ',' ).forEach( ( part ) => {
			const url = resolve( part.trim().split( /\s+/ )[ 0 ] );
			if ( url ) found.add( url );
		} );
	};

	// <link href="...">: stylesheets, preloads, favicons
	for ( const m of html.matchAll( /<link[^>]+href=["']([^"']+)["'][^>]*>/gi ) ) {
		const url = resolve( m[ 1 ] );
		if ( url ) found.add( url );
	}

	// <script src="...">
	for ( const m of html.matchAll( /<script[^>]+src=["']([^"']+)["'][^>]*>/gi ) ) {
		const url = resolve( m[ 1 ] );
		if ( url ) found.add( url );
	}

	// <img src="..." srcset="...">
	for ( const m of html.matchAll( /<img[^>]+>/gi ) ) {
		const src    = m[ 0 ].match( /\bsrc=["']([^"']+)["']/ );
		const srcset = m[ 0 ].match( /\bsrcset=["']([^"']+)["']/ );
		if ( src ) { const u = resolve( src[ 1 ] ); if ( u ) found.add( u ); }
		if ( srcset ) addSrcset( srcset[ 1 ] );
	}

	// <source src="..." srcset="..."> (picture, video, audio)
	for ( const m of html.matchAll( /<source[^>]+>/gi ) ) {
		const src    = m[ 0 ].match( /\bsrc=["']([^"']+)["']/ );
		const srcset = m[ 0 ].match( /\bsrcset=["']([^"']+)["']/ );
		if ( src ) { const u = resolve( src[ 1 ] ); if ( u ) found.add( u ); }
		if ( srcset ) addSrcset( srcset[ 1 ] );
	}

	// CSS url(…) in inline style attributes
	for ( const m of html.matchAll( /url\(["']?([^"')]+)["']?\)/gi ) ) {
		const url = resolve( m[ 1 ] );
		if ( url ) found.add( url );
	}

	return [ ...found ];
}

/**
 * Download and store every URL listed in the server manifest.
 *
 * Strategy: the manifest contains only page URLs. For each page the SW:
 * 1. Fetches the HTML and stores it in IndexedDB (existing stale-while-revalidate path).
 * 2. Parses the stored markup with extractAssetsFromHtml() to discover referenced
 *    assets (CSS, JS, images, fonts).
 * 3. Caches any discovered asset that isn't already in the Cache API.
 * Individual failures are swallowed so one bad URL cannot abort the whole run.
 *
 * @param {string} manifestUrl  Absolute URL of the manifest endpoint.
 * @return {Promise<void>}
 */
async function precacheFromManifest( manifestUrl ) {
	let manifest;
	try {
		const resp = await fetch( manifestUrl, { credentials: 'same-origin' } );
		if ( ! resp.ok ) return;
		manifest = await resp.json();
	} catch {
		// Network unavailable at install time; skip silently.
		return;
	}

	if ( ! Array.isArray( manifest.urls ) || manifest.urls.length === 0 ) return;

	const assetCache = await caches.open( ASSET_CACHE );

	for ( const url of manifest.urls ) {
		if ( ! isCacheable( url ) ) continue;

		try {
			const pathname = new URL( url ).pathname;

			if ( ASSET_EXT_RE.test( pathname ) ) {
				// Asset URL in a custom manifest: use Cache API directly.
				// (Auto manifests contain only pages; this branch handles custom uploads
				//  that may mix page and asset URLs.)
				const already = await assetCache.match( url );
				if ( ! isAssetFresh( already ) ) {
					const resp = await fetch( url, { credentials: 'same-origin' } );
					if ( resp.ok ) {
						await assetCache.put( url, resp );
					}
				}
			} else {
				// HTML page: store in IndexedDB then extract and cache all assets
				// referenced in the markup (CSS, JS, images, fonts, etc.).
				await fetchAndCache( url );

				if ( WP_OFFLINE_SYNC_CONFIG.cacheAssets ) {
					const record = await dbGet( url );
					if ( record && record.html ) {
						for ( const assetUrl of extractAssetsFromHtml( record.html, url ) ) {
							if ( ! isAssetRequest( new Request( assetUrl ) ) ) continue;
							try {
								const already = await assetCache.match( assetUrl );
								if ( ! isAssetFresh( already ) ) {
									const r = await fetch( assetUrl, { credentials: 'same-origin' } );
									if ( r.ok ) await assetCache.put( assetUrl, r );
								}
							} catch {
								// Skip unresolvable assets silently.
							}
						}
						// Trim asset cache to the configured limit after each page batch.
						await evictAssets().catch( () => {} );
					}
				}
			}
		} catch {
			// One bad URL must not abort the rest of the precache.
		}
	}
}

// ─────────────────────────────────────────────────────────────────────────
// SW lifecycle
// ─────────────────────────────────────────────────────────────────────────

self.addEventListener( 'install', ( e ) => {
	// If a manifest URL is configured, download and cache everything before
	// the SW becomes active. This gives hotel TVs full offline content on
	// first registration without waiting for individual page visits.
	if ( WP_OFFLINE_SYNC_CONFIG.manifestUrl ) {
		e.waitUntil(
			self.skipWaiting().then( () => precacheFromManifest( WP_OFFLINE_SYNC_CONFIG.manifestUrl ) )
		);
	} else {
		self.skipWaiting();
	}
} );

self.addEventListener( 'activate', ( e ) => {
	e.waitUntil(
		Promise.all( [
			self.clients.claim(),
			// Delete stale asset buckets for this site (other sites' buckets are left alone).
			caches.keys().then( ( keys ) =>
				Promise.all(
					keys
						.filter( ( k ) => k !== ASSET_CACHE && k.startsWith( ASSET_CACHE.replace( /-assets$/, '' ) ) )
						.map( ( k ) => caches.delete( k ) )
				)
			),
		] )
	);
} );

// ─────────────────────────────────────────────────────────────────────────
// Fetch interception
// ─────────────────────────────────────────────────────────────────────────

self.addEventListener( 'fetch', ( event ) => {
	if ( ! WP_OFFLINE_SYNC_CONFIG.enabled ) return;

	// If logged-in users are excluded and this user is logged in, pass everything
	// straight to the network without touching any cache.
	if ( WP_OFFLINE_SYNC_CONFIG.excludeLoggedIn && WP_OFFLINE_SYNC_CONFIG.isLoggedIn ) return;

	const { request } = event;

	if ( request.method !== 'GET' ) return;

	if ( request.mode === 'navigate' && isCacheable( request.url ) ) {
		event.respondWith( handleNavigation( request.url ) );
		return;
	}

	if ( WP_OFFLINE_SYNC_CONFIG.cacheAssets && isAssetRequest( request ) ) {
		event.respondWith( handleAsset( request ) );
	}
} );

/**
 * Handle navigation requests with aggressive caching strategy.
 *
 * Implements stale-while-revalidate for cached content, serves from
 * IndexedDB cache immediately while refreshing in background. Falls
 * back to stale content on network errors, or shows offline page.
 *
 * @param {string} url The navigation URL to handle
 * @return {Promise<Response>} Response with cached or fresh HTML
 */
async function handleNavigation( url ) {
	// Try exact URL first; if not found, fall back to the trailing-slash variant.
	// This handles subdirectory multisite URLs where the server canonicalises
	// /site to /site/ via a 301 redirect — if the slash version is already
	// cached the non-slash navigation will still be served from cache.
	let cached = await dbGet( url );
	if ( ! cached ) {
		const alt = url.endsWith( '/' ) ? url.slice( 0, -1 ) : url + '/';
		cached    = await dbGet( alt );
	}
	if ( cached && ! isExpired( cached ) ) {
		// Stale-while-revalidate: serve from cache immediately, refresh in background.
		fetchAndCache( url ).catch( () => {} );
		return new Response( cached.html, {
			status:  200,
			headers: {
				'Content-Type':          'text/html; charset=utf-8',
				'X-Content-Type-Options': 'nosniff',
				'X-WP-Offline-Sync-Hit': 'cache',
			},
		} );
	}

	// Cache miss or stale entry – go to network.
	try {
		return await fetchAndCache( url );
	} catch {
		// Network error – serve stale content if available.
		if ( cached ) {
			return new Response( cached.html, {
				status:  200,
				headers: {
					'Content-Type':          'text/html; charset=utf-8',
					'X-Content-Type-Options': 'nosniff',
					'X-WP-Offline-Sync-Hit': 'stale',
				},
			} );
		}

		// Completely offline with no cache.
		return new Response(
			`<!DOCTYPE html>
<html lang="en">
<head><meta charset="UTF-8"><title>You're offline</title>
<style>body{font-family:sans-serif;max-width:600px;margin:80px auto;text-align:center;color:#333}
h1{font-size:2em;margin-bottom:.5em}a{color:#2271b1}</style></head>
<body>
  <h1>You're offline</h1>
  <p>No cached version of this page is available.</p>
  <p><a href="/">Return to homepage</a></p>
</body></html>`,
			{
				status:  503,
				headers: { 'Content-Type': 'text/html; charset=utf-8' },
			}
		);
	}
}

// ─────────────────────────────────────────────────────────────────────────
// Message handler – used by the admin dashboard and client script
// ─────────────────────────────────────────────────────────────────────────

/**
 * Handle messages from admin dashboard and client scripts.
 *
 * Processes various commands for cache management, prefetching, and
 * service worker control. Supports PING, GET_ENTRIES, DELETE_URL,
 * CLEAR_ALL, DISABLE, and PRECACHE_URLS message types.
 */
self.addEventListener( 'message', async ( event ) => {
	// Reject messages from any origin other than our own.
	if ( event.origin && event.origin !== self.location.origin ) return;

	const msg = event.data || {};

	// Prefer a MessageChannel port for two-way comms; fall back to event.source.
	const port = ( event.ports && event.ports[ 0 ] ) || event.source;
	const reply = ( data ) => { try { port && port.postMessage( data ); } catch {} };

	switch ( msg.type ) {
		case 'PING':
			reply( { type: 'PONG', version: VERSION } );
			break;

		case 'GET_ENTRIES': {
			const entries = await dbGetAll();
			reply( { type: 'ENTRIES', entries } );
			break;
		}

		case 'DELETE_URL':
			if ( msg.url ) await dbDelete( msg.url );
			reply( { type: 'DELETED', url: msg.url } );
			break;

		case 'CLEAR_ALL':
			await dbClear();
			reply( { type: 'CLEARED' } );
			break;

		case 'DISABLE':
			// Clear this site's storage then unregister so the SW stops intercepting.
			// Only delete caches belonging to this site to avoid touching other sites
			// on the same origin in a multisite subdirectory install.
			await dbClear().catch( () => {} );
			await caches.keys().then( ( keys ) =>
				Promise.all( keys.filter( ( k ) => k.startsWith( ASSET_CACHE.replace( /-assets$/, '' ) ) ).map( ( k ) => caches.delete( k ) ) )
			).catch( () => {} );
			reply( { type: 'DISABLED' } );
			await self.registration.unregister();
			break;

		case 'PRECACHE_URLS':
			if ( Array.isArray( msg.urls ) ) {
				// The sender already enforces its own limit, but we cap here too
				// as a safety net in case a custom message is sent directly.
				const MAX_PREFETCH = 30;
				const urls = msg.urls.slice( 0, MAX_PREFETCH );
				const prefetchTtl = WP_OFFLINE_SYNC_CONFIG.prefetchTtl * 1000;
				const assetCache  = WP_OFFLINE_SYNC_CONFIG.prefetchAssets
					? await caches.open( ASSET_CACHE )
					: null;
				for ( const u of urls ) {
					if ( ! isCacheable( u ) ) continue;
					const existing = await dbGet( u );
					if ( existing && ( Date.now() - existing.lastFetched ) < prefetchTtl ) continue;
					await fetchAndCache( u ).catch( () => {} );

					// Optionally cache assets discovered in the page's HTML.
					if ( assetCache && WP_OFFLINE_SYNC_CONFIG.cacheAssets ) {
						const record = await dbGet( u );
						if ( record && record.html ) {
							for ( const assetUrl of extractAssetsFromHtml( record.html, u ) ) {
								if ( ! isAssetRequest( new Request( assetUrl ) ) ) continue;
								try {
									const already = await assetCache.match( assetUrl );
									if ( ! isAssetFresh( already ) ) {
										const r = await fetch( assetUrl, { credentials: 'same-origin' } );
										if ( r.ok ) await assetCache.put( assetUrl, r );
									}
								} catch {
									// Skip unresolvable assets silently.
								}
							}
							await evictAssets().catch( () => {} );
						}
					}
				}
			}
			reply( { type: 'PRECACHED' } );
			break;

		case 'FULL_PRECACHE': {
			// Triggered by the admin dashboard (or any client) to download the
			// entire site to local storage on demand; no page visits required.
			const manifestUrl = msg.manifestUrl || WP_OFFLINE_SYNC_CONFIG.manifestUrl;
			if ( manifestUrl ) {
				await precacheFromManifest( manifestUrl );
			}
			reply( { type: 'FULL_PRECACHED' } );
			break;
		}
	}
} );
