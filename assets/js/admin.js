/**
 * WP Offline Sync – Admin dashboard JavaScript
 *
 * Provides a comprehensive admin interface for managing the browser caching system.
 * Reads/writes IndexedDB directly (same origin, same DB as the SW).
 * Settings are saved via wp-admin AJAX (no REST API).
 *
 * Features:
 * - Cache inspector: View, delete cached pages
 * - Metrics dashboard: Storage usage, cache statistics
 * - Settings management: Configure caching behavior
 * - Service Worker status monitoring
 */

/* global WP_OFFLINE_SYNC_ADMIN */

( function () {
	'use strict';

	var cfg = window.WP_OFFLINE_SYNC_ADMIN;
	if ( ! cfg ) return;

	// ─────────────────────────────────────────────────────────────────────────
	// IndexedDB helpers – mirrors sw.js schema exactly
	// ─────────────────────────────────────────────────────────────────────────

	var _db = null;

	/**
	 * Opens the IndexedDB database for cached pages.
	 *
	 * Creates the database and object store if they don't exist,
	 * matching the schema used by the service worker.
	 *
	 * @return {Promise<IDBDatabase>} Promise resolving to the database instance
	 */
	function openDB() {
		if ( _db ) return Promise.resolve( _db );
		return new Promise( function ( resolve, reject ) {
			var req = indexedDB.open( cfg.idbName, 1 );
			req.onupgradeneeded = function ( e ) {
				var db = e.target.result;
				if ( ! db.objectStoreNames.contains( cfg.idbStore ) ) {
					var store = db.createObjectStore( cfg.idbStore, { keyPath: 'url' } );
					store.createIndex( 'lastFetched', 'lastFetched', { unique: false } );
				}
			};
			req.onsuccess = function ( e ) {
				_db = e.target.result;
				resolve( _db );
			};
			req.onerror = function () { reject( req.error ); };
		} );
	}

	/**
	 * Retrieves all cached page entries from IndexedDB.
	 *
	 * @return {Promise<Array>} Array of cached page objects
	 */
	async function dbGetAll() {
		const db = await openDB();
		return new Promise( ( resolve, reject ) => {
			const tx  = db.transaction( cfg.idbStore, 'readonly' );
			const req = tx.objectStore( cfg.idbStore ).getAll();
			req.onsuccess = () => resolve( req.result || [] );
			req.onerror   = () => reject( req.error );
		} );
	}

	/**
	 * Deletes a specific cached page entry.
	 *
	 * @param {string} url The URL of the page to delete
	 * @return {Promise<void>}
	 */
	async function dbDelete( url ) {
		const db = await openDB();
		return new Promise( ( resolve, reject ) => {
			const tx  = db.transaction( cfg.idbStore, 'readwrite' );
			const req = tx.objectStore( cfg.idbStore ).delete( url );
			req.onsuccess = () => resolve();
			req.onerror   = () => reject( req.error );
		} );
	}

	/**
	 * Clears all cached page entries from the database.
	 *
	 * @return {Promise<void>}
	 */
	async function dbClear() {
		const db = await openDB();
		return new Promise( ( resolve, reject ) => {
			const tx  = db.transaction( cfg.idbStore, 'readwrite' );
			const req = tx.objectStore( cfg.idbStore ).clear();
			req.onsuccess = () => resolve();
			req.onerror   = () => reject( req.error );
		} );
	}

	// ─────────────────────────────────────────────────────────────────────────
	// Utility functions
	// ─────────────────────────────────────────────────────────────────────────

	/**
	 * Formats byte sizes into human-readable strings.
	 *
	 * @param {number} bytes Number of bytes
	 * @return {string} Formatted size string (e.g., "1.2 KB")
	 */
	function formatBytes( bytes ) {
		if ( bytes < 1024 )    return bytes + ' B';
		if ( bytes < 1048576 ) return ( bytes / 1024 ).toFixed( 1 ) + ' KB';
		return ( bytes / 1048576 ).toFixed( 2 ) + ' MB';
	}

	/**
	 * Formats timestamps into localized date strings.
	 *
	 * @param {number} ts Unix timestamp in milliseconds
	 * @return {string} Localized date/time string
	 */
	function formatDate( ts ) {
		return new Date( ts ).toLocaleString();
	}

	/**
	 * Calculates the byte size of a string using Blob API.
	 *
	 * @param {string} str The string to measure
	 * @return {number} Size in bytes
	 */
	function byteSize( str ) {
		return new Blob( [ str || '' ] ).size;
	}

	/**
	 * Sets the text content of an element by ID.
	 *
	 * @param {string} id Element ID
	 * @param {string} val Text content to set
	 */
	function setText( id, val ) {
		var el = document.getElementById( id );
		if ( el ) el.textContent = val;
	}

	/**
	 * Sets the value of a form element by ID.
	 *
	 * @param {string} id Element ID
	 * @param {string} val Value to set
	 */
	function setValue( id, val ) {
		var el = document.getElementById( id );
		if ( el ) el.value = val;
	}

	/**
	 * Sets the checked state of a checkbox by ID.
	 *
	 * @param {string} id Element ID
	 * @param {boolean} checked Whether the checkbox should be checked
	 */
	function setChecked( id, checked ) {
		var el = document.getElementById( id );
		if ( el ) el.checked = !! checked;
	}

	// ─────────────────────────────────────────────────────────────────────────
	// Status badge and Service Worker management
	// ─────────────────────────────────────────────────────────────────────────

	/**
	 * Updates the status badge showing Service Worker state.
	 *
	 * Checks if Service Workers are supported and registered,
	 * attempts registration if needed, and updates the UI accordingly.
	 */
	function updateStatusBadge() {
		var badge   = document.getElementById( 'wp-offline-sync-status-badge' );
		var notice  = document.getElementById( 'wp-offline-sync-https-notice' );
		if ( ! badge ) return;

		// Service Workers are restricted to secure contexts by the browser.
		// That means HTTPS, or HTTP on localhost / 127.0.0.1 only.
		var isSecureContext = (
			location.protocol === 'https:' ||
			location.hostname  === 'localhost' ||
			location.hostname  === '127.0.0.1'
		);

		if ( ! ( 'serviceWorker' in navigator ) ) {
			if ( ! isSecureContext ) {
				badge.textContent = 'Service Worker: Requires HTTPS';
				badge.className   = 'wp-offline-sync-badge badge-warning';
				if ( notice ) notice.hidden = false;
			} else {
				badge.textContent = 'Service Worker: Not Supported';
				badge.className   = 'wp-offline-sync-badge badge-error';
			}
			return;
		}

		navigator.serviceWorker.getRegistration( '/' ).then( function ( reg ) {
			if ( reg && ( reg.active || reg.installing || reg.waiting ) ) {
				badge.textContent = 'Service Worker: Active';
				badge.className   = 'wp-offline-sync-badge badge-success';
				return;
			}

			// No SW registered yet (user hasn't visited the frontend).
			// Register from the admin page; valid because the SW file is at the
			// root and Service-Worker-Allowed: / permits scope "/".
			badge.textContent = 'Service Worker: Registering…';
			badge.className   = 'wp-offline-sync-badge badge-warning';

			navigator.serviceWorker.register( cfg.swUrl, { scope: cfg.swScope } )
				.then( function () {
					badge.textContent = 'Service Worker: Active';
						badge.className   = 'wp-offline-sync-badge badge-success';
				} )
				.catch( function ( err ) {
					badge.textContent = 'Service Worker: Registration Failed';
						badge.className   = 'wp-offline-sync-badge badge-error';
						// Surface the real error so it's easy to debug in DevTools.
						var hint = document.getElementById( 'wp-offline-sync-https-notice' );
					if ( hint ) {
						hint.querySelector( 'p' ).textContent = 'Service Worker registration failed: ' + err.message;
						hint.hidden = false;
					}
				} );
		} ).catch( function () {
			badge.textContent = 'Service Worker: Unknown';
			badge.className   = 'wp-offline-sync-badge badge-warning';
		} );
	}

	// ─────────────────────────────────────────────────────────────────────────
	// Tab navigation
	// ─────────────────────────────────────────────────────────────────────────

	/**
	 * Initializes tab navigation functionality.
	 *
	 * Sets up click handlers for tab switching and loads metrics when
	 * the metrics tab becomes active.
	 */
	function initTabs() {
		var tabs   = document.querySelectorAll( '.wp-offline-sync-tab' );
		var panels = document.querySelectorAll( '.wp-offline-sync-panel' );

		function activateTab( tabName ) {
			var matched = false;

			tabs.forEach( function ( t ) {
				var isMatch = t.dataset.tab === tabName;
				t.classList.toggle( 'active', isMatch );
				if ( isMatch ) matched = true;
			} );

			// Fall back to the first available tab if the requested one isn't in the DOM.
			if ( ! matched && tabs.length ) {
				tabs[ 0 ].classList.add( 'active' );
				tabName = tabs[ 0 ].dataset.tab;
			}

			panels.forEach( function ( p ) {
				p.classList.toggle( 'active', p.dataset.panel === tabName );
			} );

			if ( tabName === 'metrics' ) loadMetrics();
			if ( tabName === 'cache'   ) loadCacheEntries();
		}

		// Read query params once at load time; reuse in click handlers to avoid
		// repeated window.location access. Tab value is validated against the
		// server-rendered tab allowlist before use and is never written to the DOM.
		var tabNames     = Array.from( tabs ).map( function ( t ) { return t.dataset.tab; } );
		var searchParams = new URLSearchParams( window.location.search ); // phpcs:ignore WordPressVIPMinimum.JS.Window.location -- read-only; value validated against server-rendered allowlist, never output to DOM.
		var rawTab       = /^[a-z-]+$/.test( searchParams.get( 'tab' ) || '' ) ? searchParams.get( 'tab' ) : '';
		var initTab      = tabNames.indexOf( rawTab ) !== -1 ? rawTab : ( tabNames[ 0 ] || 'settings' );
		activateTab( initTab );

		tabs.forEach( function ( tab ) {
			tab.addEventListener( 'click', function () {
				activateTab( tab.dataset.tab );

				// Update the URL without a page reload.
				// tab.dataset.tab is a server-rendered attribute value, not user input.
				// searchParams holds the already-captured current query string.
				searchParams.set( 'tab', tab.dataset.tab );
				window.history.replaceState( null, '', '?' + searchParams.toString() );
			} );
		} );
	}

	// ─────────────────────────────────────────────────────────────────────────
	// Cache Inspector
	// ─────────────────────────────────────────────────────────────────────────

	/**
	 * Loads and displays all cached page entries in a table.
	 *
	 * Fetches entries from IndexedDB, sorts by recency, and renders
	 * them with view/delete actions.
	 */
	function loadCacheEntries() {
		var wrap    = document.getElementById( 'wp-offline-sync-cache-table-wrap' );
		var countEl = document.getElementById( 'wp-offline-sync-entry-count' );
		if ( ! wrap ) return;

		wrap.textContent = '';
		var loadingP = document.createElement( 'p' );
		loadingP.className   = 'wp-offline-sync-loading';
		loadingP.textContent = 'Loading\u2026';
		wrap.appendChild( loadingP );

		dbGetAll().then( function ( entries ) {
			countEl.textContent = entries.length + ' entr' + ( entries.length === 1 ? 'y' : 'ies' );

			wrap.textContent = '';

			if ( ! entries.length ) {
				var emptyP = document.createElement( 'p' );
				emptyP.className   = 'wp-offline-sync-empty';
				emptyP.textContent = 'No pages cached yet. Browse your site to populate the cache.';
				wrap.appendChild( emptyP );
				return;
			}

			entries.sort( function ( a, b ) { return b.lastFetched - a.lastFetched; } );

			var table = document.createElement( 'table' );
			table.className = 'wp-list-table widefat fixed striped wp-offline-sync-table';

			var thead = document.createElement( 'thead' );
			var hRow  = document.createElement( 'tr' );
			[ [ 'col-title', 'Page' ], [ 'col-size', 'Size' ], [ 'col-date', 'Last Fetched' ], [ 'col-actions', 'Actions' ] ].forEach( function ( pair ) {
				var th = document.createElement( 'th' );
				th.className   = pair[ 0 ];
				th.textContent = pair[ 1 ];
				hRow.appendChild( th );
			} );
			thead.appendChild( hRow );
			table.appendChild( thead );

			var tbody = document.createElement( 'tbody' );
			entries.forEach( function ( e ) {
				var size = byteSize( e.html );
				var url  = e.url;
				var row  = document.createElement( 'tr' );

				// Title cell
				var tdTitle = document.createElement( 'td' );
				tdTitle.className = 'col-title';
				var a = document.createElement( 'a' );
				a.href        = url;
				a.target      = '_blank';
				a.rel         = 'noopener';
				a.textContent = ( e.metadata && e.metadata.title ) ? e.metadata.title : '(no title)';
				var small = document.createElement( 'small' );
				small.className   = 'url-path';
				small.textContent = url;
				tdTitle.appendChild( a );
				tdTitle.appendChild( document.createElement( 'br' ) );
				tdTitle.appendChild( small );
				row.appendChild( tdTitle );

				// Size cell
				var tdSize = document.createElement( 'td' );
				tdSize.className   = 'col-size';
				tdSize.textContent = formatBytes( size );
				row.appendChild( tdSize );

				// Date cell
				var tdDate = document.createElement( 'td' );
				tdDate.className   = 'col-date';
				tdDate.textContent = formatDate( e.lastFetched );
				row.appendChild( tdDate );

				// Actions cell
				var tdAct  = document.createElement( 'td' );
				tdAct.className = 'col-actions';
				var btnView = document.createElement( 'button' );
				btnView.className    = 'button button-small btn-view';
				btnView.dataset.url  = url;
				btnView.textContent  = 'View';
				var btnDel = document.createElement( 'button' );
				btnDel.className    = 'button button-small btn-delete';
				btnDel.dataset.url  = url;
				btnDel.textContent  = 'Delete';
				tdAct.appendChild( btnView );
				tdAct.appendChild( document.createTextNode( ' ' ) );
				tdAct.appendChild( btnDel );
				row.appendChild( tdAct );

				tbody.appendChild( row );
			} );
			table.appendChild( tbody );
			wrap.appendChild( table );

			wrap.querySelectorAll( '.btn-delete' ).forEach( function ( btn ) {
				btn.addEventListener( 'click', function () {
					var url = btn.dataset.url;
					if ( ! confirm( 'Delete cached page?\n' + url ) ) return;
					dbDelete( url ).then( loadCacheEntries );
				} );
			} );

			wrap.querySelectorAll( '.btn-view' ).forEach( function ( btn ) {
				btn.addEventListener( 'click', function () {
					openHtmlModal( btn.dataset.url, entries );
				} );
			} );

		} ).catch( function ( err ) {
			wrap.textContent = '';
			var errP = document.createElement( 'p' );
			errP.className   = 'wp-offline-sync-error';
			errP.textContent = 'Error loading cache: ' + String( err );
			wrap.appendChild( errP );
		} );
	}

	/**
	 * Opens a modal displaying detailed information about a cached page.
	 *
	 * Shows metadata, checksum, timestamps, and a preview of the HTML content.
	 *
	 * @param {string} url The URL of the cached page
	 * @param {Array} entries Array of all cached entries to find the target
	 */
	function openHtmlModal( url, entries ) {
		var entry = null;
		for ( var i = 0; i < entries.length; i++ ) {
			if ( entries[ i ].url === url ) { entry = entries[ i ]; break; }
		}
		if ( ! entry ) return;

		var modal = document.getElementById( 'wp-offline-sync-modal' );
		var title = document.getElementById( 'wp-offline-sync-modal-title' );
		var body  = document.getElementById( 'wp-offline-sync-modal-body' );

		title.textContent = ( entry.metadata && entry.metadata.title ) ? entry.metadata.title : url;

		var preview   = ( entry.html || '' ).substring( 0, 8000 );
		var truncated = entry.html && entry.html.length > 8000;

		body.textContent = '';

		// Build <dl> metadata list
		var dl = document.createElement( 'dl' );
		dl.className = 'wp-offline-sync-meta';

		var dtUrl = document.createElement( 'dt' );
		dtUrl.textContent = 'URL';
		var ddUrl = document.createElement( 'dd' );
		var urlLink = document.createElement( 'a' );
		urlLink.href        = url;
		urlLink.target      = '_blank';
		urlLink.rel         = 'noopener';
		urlLink.textContent = url;
		ddUrl.appendChild( urlLink );
		dl.appendChild( dtUrl );
		dl.appendChild( ddUrl );

		var dtCheck = document.createElement( 'dt' );
		dtCheck.textContent = 'Checksum';
		var ddCheck = document.createElement( 'dd' );
		var codeEl = document.createElement( 'code' );
		codeEl.textContent = entry.checksum || 'n/a';
		ddCheck.appendChild( codeEl );
		dl.appendChild( dtCheck );
		dl.appendChild( ddCheck );

		var dtFetched = document.createElement( 'dt' );
		dtFetched.textContent = 'Last Fetched';
		var ddFetched = document.createElement( 'dd' );
		ddFetched.textContent = formatDate( entry.lastFetched );
		dl.appendChild( dtFetched );
		dl.appendChild( ddFetched );

		var dtSize = document.createElement( 'dt' );
		dtSize.textContent = 'Cached Size';
		var ddSize = document.createElement( 'dd' );
		ddSize.textContent = formatBytes( byteSize( entry.html ) );
		dl.appendChild( dtSize );
		dl.appendChild( ddSize );

		body.appendChild( dl );

		// Build <details> with raw HTML snapshot
		var details = document.createElement( 'details' );
		var summary = document.createElement( 'summary' );
		summary.textContent = 'Raw HTML snapshot';
		details.appendChild( summary );
		var pre = document.createElement( 'pre' );
		pre.className   = 'wp-offline-sync-html-preview';
		pre.textContent = preview + ( truncated ? '\n\n\u2026 (truncated \u2013 showing first 8 KB)' : '' );
		details.appendChild( pre );
		body.appendChild( details );

		modal.hidden = false;
	}

	// ─────────────────────────────────────────────────────────────────────────
	// Metrics panel
	// ─────────────────────────────────────────────────────────────────────────

	/**
	 * Retrieves information about the active asset cache.
	 *
	 * Finds the current asset cache bucket and returns its metadata.
	 *
	 * @return {Promise<Object>} Object with count, keys, and cacheName properties
	 */
	async function getAssetCacheInfo() {
		if ( ! ( 'caches' in window ) ) return { count: 0, keys: [] };
		try {
			const names = await caches.keys();
			const name  = names.find( ( n ) => n === cfg.assetCacheName );
			if ( ! name ) return { count: 0, keys: [] };
			const cache = await caches.open( name );
			const keys  = await cache.keys();
			return { count: keys.length, keys, cacheName: name };
		} catch {
			return { count: 0, keys: [] };
		}
	}

	/**
	 * Calculates sizes of cached assets using Content-Length headers.
	 *
	 * @param {Object} cacheInfo Cache information from getAssetCacheInfo()
	 * @return {Promise<Array>} Array of objects with url and size properties
	 */
	async function getAssetSizes( cacheInfo ) {
		if ( ! cacheInfo.cacheName || ! cacheInfo.keys.length ) return [];
		try {
			const cache = await caches.open( cacheInfo.cacheName );
			return Promise.all(
				cacheInfo.keys.map( async ( req ) => {
					const resp = await cache.match( req );
					const cl   = resp && resp.headers.get( 'content-length' );
					return { url: req.url, size: cl ? parseInt( cl, 10 ) : 0 };
				} )
			);
		} catch {
			return [];
		}
	}

	/**
	 * Loads and displays cache metrics and statistics.
	 *
	 * Calculates storage usage, entry counts, and renders size distribution charts.
	 */
	async function loadMetrics() {
		const sizesEl = document.getElementById( 'wp-offline-sync-url-sizes' );

		const [ entries, assetInfo ] = await Promise.all( [ dbGetAll(), getAssetCacheInfo() ] );

		// ── Page metrics ──────────────────────────────────────────
		const pageBytes = entries.reduce( ( acc, e ) => acc + byteSize( e.html ), 0 );
		let oldest = null, newest = null;
		entries.forEach( ( e ) => {
			if ( oldest === null || e.lastFetched < oldest ) oldest = e.lastFetched;
			if ( newest === null || e.lastFetched > newest ) newest = e.lastFetched;
		} );

		setText( 'metric-total-pages', entries.length );
		setText( 'metric-storage',     formatBytes( pageBytes ) );
		setText( 'metric-oldest',      oldest ? formatDate( oldest ) : 'n/a' );
		setText( 'metric-newest',      newest ? formatDate( newest ) : 'n/a' );

		// ── Asset count ───────────────────────────────────────────
		setText( 'metric-total-assets',  assetInfo.count );
		setText( 'metric-asset-storage', assetInfo.count ? 'Loading…' : 'n/a' );

		// ── Top pages by size ─────────────────────────────────────
		const sortedPages = entries.slice()
			.sort( ( a, b ) => byteSize( b.html ) - byteSize( a.html ) )
			.slice( 0, 20 );

		// ── Asset sizes (Content-Length headers) ──────────────────
		const assetSizes      = await getAssetSizes( assetInfo );
		const totalAssetBytes = assetSizes.reduce( ( acc, a ) => acc + a.size, 0 );
		setText( 'metric-asset-storage', totalAssetBytes ? formatBytes( totalAssetBytes ) : 'n/a' );

		const sortedAssets = assetSizes
			.filter( ( a ) => a.size > 0 )
			.sort( ( a, b ) => b.size - a.size )
			.slice( 0, 20 );

		renderSizeLists( sizesEl, sortedPages, sortedAssets );
	}

	/**
	 * Renders visual lists showing top pages/assets by cache size.
	 *
	 * @param {Element} el Container element to render into
	 * @param {Array} pages Array of page entries sorted by size
	 * @param {Array} assets Array of asset entries sorted by size
	 */
	function renderSizeLists( el, pages, assets ) {
		if ( ! el ) return;

		el.textContent = '';

		// Pages list
		if ( pages.length ) {
			var maxPg = byteSize( pages[ 0 ].html ) || 1;

			var h3Pages = document.createElement( 'h3' );
			h3Pages.textContent = 'Top Pages by Cache Size';
			el.appendChild( h3Pages );

			var ulPages = document.createElement( 'ul' );
			ulPages.className = 'wp-offline-sync-size-list';

			pages.forEach( function ( e ) {
				var sz  = byteSize( e.html );
				var pct = Math.round( ( sz / maxPg ) * 100 );
				var lbl = ( e.metadata && e.metadata.title ) ? e.metadata.title : e.url;

				var li = document.createElement( 'li' );

				var spanLabel = document.createElement( 'span' );
				spanLabel.className   = 'size-label';
				spanLabel.title       = e.url;
				spanLabel.textContent = lbl;
				li.appendChild( spanLabel );

				var divWrap = document.createElement( 'div' );
				divWrap.className = 'size-bar-wrap';
				var divBar = document.createElement( 'div' );
				divBar.className      = 'size-bar';
				divBar.style.width    = pct + '%';
				divWrap.appendChild( divBar );
				li.appendChild( divWrap );

				var spanVal = document.createElement( 'span' );
				spanVal.className   = 'size-val';
				spanVal.textContent = formatBytes( sz );
				li.appendChild( spanVal );

				ulPages.appendChild( li );
			} );

			el.appendChild( ulPages );
		}

		// Assets list
		if ( assets.length ) {
			var maxAss = assets[ 0 ].size || 1;

			var h3Assets = document.createElement( 'h3' );
			h3Assets.textContent = 'Top Assets by Cache Size';
			el.appendChild( h3Assets );

			var ulAssets = document.createElement( 'ul' );
			ulAssets.className = 'wp-offline-sync-size-list wp-offline-sync-size-list--assets';

			assets.forEach( function ( a ) {
				var pct  = Math.round( ( a.size / maxAss ) * 100 );
				var name = a.url.split( '/' ).pop().split( '?' )[ 0 ] || a.url;

				var li = document.createElement( 'li' );

				var spanLabel = document.createElement( 'span' );
				spanLabel.className   = 'size-label';
				spanLabel.title       = a.url;
				spanLabel.textContent = name;
				li.appendChild( spanLabel );

				var divWrap = document.createElement( 'div' );
				divWrap.className = 'size-bar-wrap';
				var divBar = document.createElement( 'div' );
				divBar.className      = 'size-bar size-bar--asset';
				divBar.style.width    = pct + '%';
				divWrap.appendChild( divBar );
				li.appendChild( divWrap );

				var spanVal = document.createElement( 'span' );
				spanVal.className   = 'size-val';
				spanVal.textContent = formatBytes( a.size );
				li.appendChild( spanVal );

				ulAssets.appendChild( li );
			} );

			el.appendChild( ulAssets );
		}
	}

	// ─────────────────────────────────────────────────────────────────────────
	// Settings management
	// ─────────────────────────────────────────────────────────────────────────

	/**
	 * Enables or disables all settings other than the master toggle,
	 * and updates the status badge to reflect the new caching state.
	 *
	 * @param {HTMLInputElement} enabledEl The #setting-enabled checkbox element
	 */
	function syncEnabledDependents( enabledEl ) {
		var isEnabled = enabledEl.checked;
		var allSettings = [
			'setting-ttl', 'setting-prefetch', 'setting-prefetch-ttl',
			'setting-prefetch-assets', 'setting-max-entries', 'setting-cache-assets',
			'setting-max-asset-entries', 'setting-asset-ttl', 'setting-exclude-logged-in',
		];
		allSettings.forEach( function ( id ) {
			var el = document.getElementById( id );
			if ( ! el ) return;
			el.disabled = ! isEnabled;
			var row = el.closest( 'tr' );
			if ( row ) row.style.opacity = isEnabled ? '' : '0.4';
		} );

		// When re-enabling, restore the asset-dependents sub-state.
		if ( isEnabled ) {
			var cacheAssetsEl = document.getElementById( 'setting-cache-assets' );
			if ( cacheAssetsEl ) syncAssetDependents( cacheAssetsEl );
		}

		// Update the status badge immediately.
		var badge = document.getElementById( 'wp-offline-sync-status-badge' );
		if ( badge ) {
			if ( ! isEnabled ) {
				badge.textContent = 'Service Worker: Disabled';
				badge.className   = 'wp-offline-sync-badge badge-warning';
			} else {
				updateStatusBadge();
			}
		}
	}

	/**
	 * Enables or disables the prefetch-assets, max-asset-entries, and asset-ttl
	 * fields based on whether the Cache Assets toggle is on.
	 *
	 * @param {HTMLInputElement} cacheAssetsEl The #setting-cache-assets checkbox element
	 */
	function syncAssetDependents( cacheAssetsEl ) {
		var enabled = cacheAssetsEl.checked;
		var dependents = [ 'setting-max-asset-entries', 'setting-asset-ttl', 'setting-prefetch-assets' ];
		dependents.forEach( function ( id ) {
			var el = document.getElementById( id );
			if ( ! el ) return;
			el.disabled = ! enabled;
			var row = el.closest( 'tr' );
			if ( row ) row.style.opacity = enabled ? '' : '0.4';
		} );
	}

	/**
	 * Initializes the settings form with current values and event handlers.
	 *
	 * Loads saved settings into form fields and sets up form submission
	 * to save changes via AJAX.
	 */
	function initSettings() {
		var s = cfg.settings;
		setChecked( 'setting-enabled',            s.enabled );
		setValue(   'setting-ttl',                 s.ttl );
		setValue(   'setting-prefetch',            s.prefetch );
		setValue(   'setting-prefetch-ttl',        s.prefetchTtl );
		setChecked( 'setting-prefetch-assets',     s.prefetchAssets );
		setValue(   'setting-max-entries',         s.maxEntries );
		setChecked( 'setting-cache-assets',        s.cacheAssets );
		setValue(   'setting-max-asset-entries',   s.maxAssetEntries );
		setValue(   'setting-asset-ttl',           s.assetTtl );
		setChecked( 'setting-exclude-logged-in',   s.excludeLoggedIn );

		var form = document.getElementById( 'wp-offline-sync-settings-form' );
		if ( ! form ) return;

		var cacheAssetsEl = form.querySelector( '#setting-cache-assets' );
		if ( cacheAssetsEl ) {
			syncAssetDependents( cacheAssetsEl );
			cacheAssetsEl.addEventListener( 'change', function () {
				syncAssetDependents( cacheAssetsEl );
			} );
		}

		// Wire the master toggle — runs last so it overrides asset sub-state.
		var enabledEl = form.querySelector( '#setting-enabled' );
		if ( enabledEl ) {
			syncEnabledDependents( enabledEl );
			enabledEl.addEventListener( 'change', function () {
				syncEnabledDependents( enabledEl );
			} );
		}

		form.addEventListener( 'submit', function ( e ) {
			e.preventDefault();

			var body = new URLSearchParams();
			body.set( 'action',         'wp_offline_sync_save_settings' );
			body.set( 'nonce',          cfg.nonce );
			body.set( 'enabled',          form.querySelector( '#setting-enabled' ).checked            ? '1' : '0' );
			body.set( 'ttl',              form.querySelector( '#setting-ttl' ).value );
			body.set( 'prefetch',         form.querySelector( '#setting-prefetch' ).value );
			body.set( 'prefetchTtl',      form.querySelector( '#setting-prefetch-ttl' ).value );
			body.set( 'prefetchAssets',   form.querySelector( '#setting-prefetch-assets' ).checked   ? '1' : '0' );
			body.set( 'maxEntries',       form.querySelector( '#setting-max-entries' ).value );
			body.set( 'cacheAssets',      form.querySelector( '#setting-cache-assets' ).checked       ? '1' : '0' );
			body.set( 'maxAssetEntries',  form.querySelector( '#setting-max-asset-entries' ).value );
			body.set( 'assetTtl',         form.querySelector( '#setting-asset-ttl' ).value );
			body.set( 'excludeLoggedIn',  form.querySelector( '#setting-exclude-logged-in' ).checked  ? '1' : '0' );
			var statusEl = document.getElementById( 'wp-offline-sync-save-status' );
			statusEl.textContent = 'Saving…';
			statusEl.className   = '';

			fetch( cfg.ajaxUrl, {
				method:  'POST',
				headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
				body:    body.toString(),
			} )
				.then( function ( r ) { return r.json(); } )
				.then( function ( resp ) {
					if ( resp.success ) {
						statusEl.textContent = '✓ Saved';
						statusEl.className   = 'wp-offline-sync-save-ok';

						var isEnabled = form.querySelector( '#setting-enabled' ).checked;
						if ( isEnabled ) {
							// Re-register if just turned on.
							updateStatusBadge();
						} else if ( 'serviceWorker' in navigator ) {
							// Disable: tell the SW to clear storage and unregister.
							navigator.serviceWorker.getRegistration( '/' ).then( function ( reg ) {
								if ( reg && reg.active ) {
									reg.active.postMessage( { type: 'DISABLE' } );
								}
								updateStatusBadge();
							} );
						}
					} else {
						statusEl.textContent = '✗ Error saving settings';
						statusEl.className   = 'wp-offline-sync-save-error';
					}
					setTimeout( function () { statusEl.textContent = ''; }, 3000 );
				} )
				.catch( function () {
					statusEl.textContent = '✗ Network error';
					statusEl.className   = 'wp-offline-sync-save-error';
				} );
		} );
	}

	// ─────────────────────────────────────────────────────────────────────────
	// Toolbar controls
	// ─────────────────────────────────────────────────────────────────────────

	/**
	 * Initializes toolbar control buttons (refresh, clear all).
	 *
	 * Sets up event handlers for cache management actions.
	 */
	function initControls() {
		var clearBtn = document.getElementById( 'wp-offline-sync-clear-all' );
		if ( clearBtn ) {
			clearBtn.addEventListener( 'click', function () {
				if ( ! confirm( 'Clear ALL cached pages? This cannot be undone.' ) ) return;
				dbClear().then( loadCacheEntries );
			} );
		}

		var refreshBtn = document.getElementById( 'wp-offline-sync-refresh-cache' );
		if ( refreshBtn ) {
			refreshBtn.addEventListener( 'click', loadCacheEntries );
		}
	}

	// ─────────────────────────────────────────────────────────────────────────
	// Modal management
	// ─────────────────────────────────────────────────────────────────────────

	/**
	 * Initializes the modal dialog for viewing cached page details.
	 *
	 * Sets up close button, backdrop click, and escape key handlers.
	 */
	function initModal() {
		var modal    = document.getElementById( 'wp-offline-sync-modal' );
		var closeBtn = document.querySelector( '.wp-offline-sync-modal-close' );
		if ( ! modal || ! closeBtn ) return;

		closeBtn.addEventListener( 'click', function () { modal.hidden = true; } );

		modal.addEventListener( 'click', function ( e ) {
			if ( e.target === modal ) modal.hidden = true;
		} );

		document.addEventListener( 'keydown', function ( e ) {
			if ( e.key === 'Escape' && ! modal.hidden ) modal.hidden = true;
		} );
	}

	// ─────────────────────────────────────────────────────────────────────────
	// Manifest upload tab
	// ─────────────────────────────────────────────────────────────────────────

	/**
	 * Parse a manifest file's text content into a plain array of URL strings.
	 *
	 * Accepts three formats:
	 *   1. JSON array:  ["https://...", ...]
	 *   2. JSON object: { "urls": ["https://...", ...] }  (our manifest shape)
	 *   3. Plain text:  one absolute URL per line
	 *
	 * @param {string} text Raw file contents.
	 * @return {Array|null} Array of URL strings, or null if unparseable.
	 */
	function parseManifestFile( text ) {
		text = text.trim();

		if ( text.charAt( 0 ) === '[' || text.charAt( 0 ) === '{' ) {
			try {
				var parsed = JSON.parse( text );

				if ( Array.isArray( parsed ) ) {
					return parsed.filter( function ( u ) { return typeof u === 'string' && u; } );
				}

				if ( parsed && Array.isArray( parsed.urls ) ) {
					return parsed.urls.filter( function ( u ) { return typeof u === 'string' && u; } );
				}

				return null;
			} catch ( e ) {
				return null;
			}
		}

		// Plain text: one URL per line.
		var lines = text.split( /\r?\n/ );
		var urls  = [];
		for ( var i = 0; i < lines.length; i++ ) {
			var line = lines[ i ].trim();
			if ( line && line.indexOf( 'http' ) === 0 ) {
				urls.push( line );
			}
		}
		return urls.length ? urls : null;
	}

	/**
	 * Show or hide the "Custom manifest active" notice in the Manifest tab.
	 *
	 * @param {number} count Number of URLs in the active custom manifest. Pass 0 to hide.
	 */
	function updateManifestNotice( count ) {
		var notice  = document.getElementById( 'wp-offline-sync-manifest-custom-notice' );
		var countEl = document.getElementById( 'wp-offline-sync-manifest-url-count' );
		if ( ! notice ) return;
		if ( count > 0 ) {
			if ( countEl ) countEl.textContent = count;
			notice.hidden = false;
		} else {
			notice.hidden = true;
		}
	}

	/**
	 * Initialise the Manifest tab: file parsing, upload, and clear actions.
	 */
	function initManifestTab() {
		var fileInput    = document.getElementById( 'wp-offline-sync-manifest-file' );
		var uploadBtn    = document.getElementById( 'wp-offline-sync-manifest-upload-btn' );
		var clearBtn     = document.getElementById( 'wp-offline-sync-manifest-clear-btn' );
		var parseStatus  = document.getElementById( 'wp-offline-sync-manifest-parse-status' );
		var actionStatus = document.getElementById( 'wp-offline-sync-manifest-action-status' );

		if ( ! fileInput ) return;

		// Seed notice from PHP-localized data; no round trip needed.
		updateManifestNotice( cfg.hasCustomManifest ? cfg.customManifestCount : 0 );

		// ── Manifest Mode radio + save ────────────────────────────────────────
		var modeRadio = document.querySelector( '#setting-manifest-' + ( cfg.settings.manifestMode || 'auto' ) );
		if ( modeRadio ) modeRadio.checked = true;

		function syncUploadSection() {
			var checked = document.querySelector( 'input[name="manifestMode"]:checked' );
			var isCustom = checked && checked.value === 'custom';
			var section  = document.getElementById( 'wp-offline-sync-manifest-upload-section' );

			if ( section ) {
				section.style.opacity       = isCustom ? '' : '0.4';
				section.style.pointerEvents = isCustom ? '' : 'none';
			}

			// Keep uploadBtn disabled until a file is parsed (even when custom is active).
			if ( ! isCustom && uploadBtn ) uploadBtn.disabled = true;
		}

		// Run once on load, then on every radio change.
		syncUploadSection();
		document.querySelectorAll( 'input[name="manifestMode"]' ).forEach( function ( radio ) {
			radio.addEventListener( 'change', syncUploadSection );
		} );

		var modeSaveBtn  = document.getElementById( 'wp-offline-sync-manifest-mode-save-btn' );
		var modeStatusEl = document.getElementById( 'wp-offline-sync-manifest-mode-status' );

		if ( modeSaveBtn ) {
			modeSaveBtn.addEventListener( 'click', function () {
				var checked = document.querySelector( 'input[name="manifestMode"]:checked' );
				if ( ! checked ) return;

				var body = new URLSearchParams();
				body.set( 'action',       'wp_offline_sync_save_settings' );
				body.set( 'nonce',        cfg.nonce );
				body.set( 'manifestMode', checked.value );

				modeStatusEl.textContent = 'Saving…';
				modeStatusEl.className   = '';

				fetch( cfg.ajaxUrl, {
					method:  'POST',
					headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
					body:    body.toString(),
				} )
					.then( function ( r ) { return r.json(); } )
					.then( function ( resp ) {
						modeStatusEl.textContent = resp.success ? '✓ Saved' : '✗ Error saving';
						modeStatusEl.className   = resp.success ? 'wp-offline-sync-save-ok' : 'wp-offline-sync-save-error';
						setTimeout( function () { modeStatusEl.textContent = ''; }, 3000 );
					} )
					.catch( function () {
						modeStatusEl.textContent = '✗ Network error';
						modeStatusEl.className   = 'wp-offline-sync-save-error';
					} );
			} );
		}

		var parsedUrls = [];

		// ── File input ──────────────────────────────────────────────────────
		fileInput.addEventListener( 'change', function () {
			var file = fileInput.files[ 0 ];
			if ( ! file ) return;

			var reader = new FileReader();
			reader.onload = function ( e ) {
				parsedUrls = parseManifestFile( e.target.result );

				if ( parsedUrls === null ) {
					parseStatus.textContent = 'Could not parse file. Check the accepted formats below.';
					parseStatus.className   = 'wp-offline-sync-save-error';
					uploadBtn.disabled      = true;
				} else if ( parsedUrls.length === 0 ) {
					parseStatus.textContent = 'File parsed but no URLs found.';
					parseStatus.className   = 'wp-offline-sync-save-error';
					uploadBtn.disabled      = true;
				} else {
					parseStatus.textContent = '✓ Parsed ' + parsedUrls.length + ' URL' + ( parsedUrls.length !== 1 ? 's' : '' ) + '. Ready to upload.';
					parseStatus.className   = 'wp-offline-sync-save-ok';
					uploadBtn.disabled      = false;
				}
			};
			reader.readAsText( file );
		} );

		// ── Upload button ────────────────────────────────────────────────────
		uploadBtn.addEventListener( 'click', function () {
			if ( ! parsedUrls || ! parsedUrls.length ) return;

			actionStatus.textContent = 'Uploading…';
			actionStatus.className   = '';
			uploadBtn.disabled       = true;

			var body = new URLSearchParams();
			body.set( 'action', 'wp_offline_sync_upload_manifest' );
			body.set( 'nonce',  cfg.nonce );
			body.set( 'urls',   JSON.stringify( parsedUrls ) );

			fetch( cfg.ajaxUrl, {
				method:  'POST',
				headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
				body:    body.toString(),
			} )
				.then( function ( r ) { return r.json(); } )
				.then( function ( resp ) {
					if ( resp.success ) {
						actionStatus.textContent = '✓ Custom manifest activated (' + resp.data.count + ' URLs).';
						actionStatus.className   = 'wp-offline-sync-save-ok';
						updateManifestNotice( resp.data.count );
					} else {
						actionStatus.textContent = '✗ ' + ( resp.data || 'Error saving manifest.' );
						actionStatus.className   = 'wp-offline-sync-save-error';
						uploadBtn.disabled       = false;
					}
					setTimeout( function () { actionStatus.textContent = ''; }, 4000 );
				} )
				.catch( function () {
					actionStatus.textContent = '✗ Network error.';
					actionStatus.className   = 'wp-offline-sync-save-error';
					uploadBtn.disabled       = false;
				} );
		} );

		// ── Clear button ─────────────────────────────────────────────────────
		clearBtn.addEventListener( 'click', function () {
			if ( ! confirm( 'Remove custom manifest and revert to the auto-generated list?' ) ) return;

			actionStatus.textContent = 'Clearing…';
			actionStatus.className   = '';

			var body = new URLSearchParams();
			body.set( 'action', 'wp_offline_sync_clear_manifest' );
			body.set( 'nonce',  cfg.nonce );

			fetch( cfg.ajaxUrl, {
				method:  'POST',
				headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
				body:    body.toString(),
			} )
				.then( function ( r ) { return r.json(); } )
				.then( function ( resp ) {
					if ( resp.success ) {
						actionStatus.textContent = '✓ Reverted to auto-generated manifest.';
						actionStatus.className   = 'wp-offline-sync-save-ok';
						updateManifestNotice( 0 );
						parsedUrls              = [];
						uploadBtn.disabled      = true;
						parseStatus.textContent = '';
						fileInput.value         = '';
					} else {
						actionStatus.textContent = '✗ Error clearing manifest.';
						actionStatus.className   = 'wp-offline-sync-save-error';
					}
					setTimeout( function () { actionStatus.textContent = ''; }, 4000 );
				} )
				.catch( function () {
					actionStatus.textContent = '✗ Network error.';
					actionStatus.className   = 'wp-offline-sync-save-error';
				} );
		} );
	}

	// ─────────────────────────────────────────────────────────────────────────
	// Application bootstrap
	// ─────────────────────────────────────────────────────────────────────────

	/**
	 * Initializes the entire admin interface when DOM is ready.
	 *
	 * Sets up all components: status badge, tabs, settings, controls, modal.
	 */
	function init() {
		initTabs();
		initSettings(); // calls syncEnabledDependents, which handles badge for both enabled/disabled
		initControls();
		initModal();
		initManifestTab();
	}

	document.addEventListener( 'DOMContentLoaded', init );

} )();
