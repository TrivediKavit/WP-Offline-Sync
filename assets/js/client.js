/**
 * WP Offline Sync – Frontend client JavaScript
 *
 * Handles Service Worker registration and optional aggressive prefetching
 * of visible links in the viewport. This script runs on every frontend page
 * when the plugin is enabled and the user is not logged in.
 */

/* global WP_OFFLINE_SYNC */

( function () {
	'use strict';

	/**
	 * Early exit if Service Workers are not supported or plugin is disabled.
	 *
	 * Service Workers require HTTPS (or localhost/127.0.0.1 for development).
	 * The plugin can also be disabled via settings or for logged-in users.
	 */
	if ( ! ( 'serviceWorker' in navigator ) ) return;
	if ( typeof WP_OFFLINE_SYNC === 'undefined' || ! WP_OFFLINE_SYNC.enabled ) return;

	/**
	 * Register the Service Worker and set up prefetching if enabled.
	 *
	 * The Service Worker handles caching logic, but client-side prefetching
	 * is initiated here to aggressively cache visible links on page load.
	 */
	navigator.serviceWorker
		.register( WP_OFFLINE_SYNC.swUrl, { scope: WP_OFFLINE_SYNC.swScope } )
		.then( function ( reg ) {
			/**
			 * Skip prefetching if aggressive prefetch is disabled in settings.
			 *
			 * Prefetching can be resource-intensive, so it's optional.
			 */
			var prefetchLimit = parseInt( WP_OFFLINE_SYNC.aggressivePrefetch, 10 ) || 0;
			if ( prefetchLimit <= 0 ) return;

			/**
			 * Set up aggressive prefetching after page load.
			 *
			 * Waits for the page to fully load, then scans for visible links
			 * and tells the Service Worker to cache them in the background.
			 */
			window.addEventListener( 'load', function () {
				/**
				 * Wait for Service Worker to be ready before prefetching.
				 *
				 * The SW might still be installing on first visit, so we wait
				 * for the 'ready' promise to ensure it's active.
				 */
				navigator.serviceWorker.ready.then( function ( readyReg ) {
					var sw = readyReg.active;
					if ( ! sw ) return;

					/**
					 * Collect up to the configured limit of same-origin links.
					 *
					 * Deduplicates URLs, excludes WordPress admin/system paths,
					 * and focuses on content pages that benefit from caching.
					 */
					var seen = Object.create( null );
					var urls = [];

					var links = document.querySelectorAll( 'a[href]' );
					for ( var i = 0; i < links.length; i++ ) {
						try {
							var u = new URL( links[ i ].href );

							// Strip the fragment; #section links point to the same
							// page document, so dedupe and cache by the bare URL.
							u.hash = '';
							var canonical = u.toString();

							if ( seen[ canonical ] ) continue;
							seen[ canonical ] = true;

							/**
							 * Only prefetch same-origin URLs within this site's scope.
							 *
							 * Path checks are relative to swScope so that WP admin paths
							 * like /site1/wp-admin/ are correctly excluded on multisite
							 * subdirectory installs.
							 */
							var base = WP_OFFLINE_SYNC.swScope;
							var rel  = u.pathname.startsWith( base ) ? u.pathname.slice( base.length ) : null;
							if (
								u.origin === location.origin &&
								rel !== null &&
								rel.indexOf( 'wp-admin' )    !== 0 &&
								rel.indexOf( 'wp-login.php' ) !== 0 &&
								rel.indexOf( 'wp-cron.php' )  !== 0 &&
								rel.indexOf( 'wp-json' )      !== 0
							) {
								urls.push( canonical );
							}
						} catch ( e ) {
							// Invalid URLs are silently ignored
						}

						// Stop once we have enough URLs.
						if ( urls.length >= prefetchLimit ) break;
					}

					/**
					 * Send collected URLs to Service Worker for background caching.
					 *
					 * The SW will fetch and cache these URLs if they haven't been
					 * cached recently (based on prefetch TTL setting).
					 */
					if ( urls.length ) {
						sw.postMessage( { type: 'PRECACHE_URLS', urls: urls } );
					}
				} );
			} );
		} )
		.catch( function ( err ) {
			/**
			 * Handle Service Worker registration failures gracefully.
			 *
			 * SW registration can fail due to network issues, security restrictions,
			 * or browser bugs. The page continues to work normally without caching.
			 */
			if ( window.console && console.warn ) {
				console.warn( '[WP Offline Sync] Service Worker registration failed:', err );
			}
		} );
} )();
