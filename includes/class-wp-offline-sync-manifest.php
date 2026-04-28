<?php
defined( 'ABSPATH' ) || exit;

/**
 * Class WP_Offline_Sync_Manifest
 *
 * REST API manifest endpoint for WP Offline Sync.
 *
 * Provides a cacheable JSON manifest of all public WordPress URLs
 * (pages, posts, taxonomy archives, theme assets, and media) so the
 * Service Worker can precache the entire site for full offline support.
 *
 * Endpoint: GET /wp-json/wp-offline-sync/v1/manifest
 *
 * Responsibilities:
 * - Registers REST endpoint for manifest
 * - Builds and caches manifest of URLs for SW precaching
 * - Handles custom/auto/disabled manifest modes
 * - Busts cache on content/theme changes
 *
 * @since   0.0.2
 * @package WP_Offline_Sync
 */
class WP_Offline_Sync_Manifest {

	/**
	 * Transient key used to cache the built manifest.
	 *
	 * @since 0.0.2
	 * @var string
	 */
	const TRANSIENT_KEY = 'wp_offline_sync_manifest';

	/**
	 * Option name that stores an admin-uploaded custom manifest URL list.
	 *
	 * When this option is non-empty the REST endpoint serves its contents
	 * instead of building the manifest automatically.
	 *
	 * @since 0.0.2
	 * @var string
	 */
	const OPTION_CUSTOM = 'wp_offline_sync_custom_manifest';

	/**
	 * How long (seconds) the built manifest is cached via transients.
	 *
	 * @since 0.0.2
	 * @var int
	 */
	const TRANSIENT_TTL = 300; // 5 minutes

	/**

	 * Constructor.
	 *
	 * Registers the REST route and cache-busting hooks.
	 *
	 * @since 0.0.2
	 */
	public function __construct() {
		add_action( 'rest_api_init', [ $this, 'register_routes' ] );

		// Bust the transient whenever content changes so the SW gets a fresh manifest.
		add_action( 'save_post',    [ $this, 'bust_cache' ] );
		add_action( 'delete_post',  [ $this, 'bust_cache' ] );
		add_action( 'switch_theme', [ $this, 'bust_cache' ] );
	}

	// -------------------------------------------------------------------------
	// REST route
	// -------------------------------------------------------------------------

	/**
	 * Register the /manifest REST route.
	 *
	 * @since 0.0.2
	 * @return void
	 */
	public function register_routes() {
		register_rest_route(
			'wp-offline-sync/v1',
			'/manifest',
			[
				'methods'             => WP_REST_Server::READABLE,
				'callback'            => [ $this, 'get_manifest' ],
				'permission_callback' => '__return_true', // Public; URLs are already public.
				'args'                => [
					'bust' => [
						'type'              => 'boolean',
						'default'           => false,
						'sanitize_callback' => 'rest_sanitize_boolean',
					],
				],
			]
		);
	}

	// -------------------------------------------------------------------------
	// Endpoint callback
	// -------------------------------------------------------------------------

	/**
	 * Handle GET /wp-json/wp-offline-sync/v1/manifest.
	 *
	 * Returns a JSON object with a flat array of all cacheable URLs.
	 * Results are transient-cached and only rebuilt when content changes
	 * or the ?bust=true query parameter is passed.
	 *
	 * @since  0.0.2
	 * @param  WP_REST_Request $request Incoming REST request.
	 * @return WP_REST_Response|WP_Error
	 */
	public function get_manifest( WP_REST_Request $request ) {
		if ( $request->get_param( 'bust' ) ) {
			$this->bust_cache();
		}

		$mode = get_option( 'wp_offline_sync_manifest_mode', 'auto' );

		try {
			// Disabled mode: return an empty manifest so the SW has nothing to precache.
			if ( 'disabled' === $mode ) {
				return rest_ensure_response( [
					'version'   => WP_OFFLINE_SYNC_VERSION,
					'generated' => time(),
					'count'     => 0,
					'urls'      => [],
					'source'    => 'disabled',
				] );
			}

			// Custom mode: serve the admin-uploaded URL list.
			if ( 'custom' === $mode ) {
				$custom = get_option( self::OPTION_CUSTOM, [] );
				$custom = is_array( $custom ) ? $custom : [];
				return rest_ensure_response( [
					'version'   => WP_OFFLINE_SYNC_VERSION,
					'generated' => time(),
					'count'     => count( $custom ),
					'urls'      => $custom,
					'source'    => 'custom',
				] );
			}

			// Auto mode: build from WordPress content (transient-cached).
			$cached = get_transient( self::TRANSIENT_KEY );
			if ( false !== $cached ) {
				return rest_ensure_response( $cached );
			}

			$manifest = $this->build_manifest();
			set_transient( self::TRANSIENT_KEY, $manifest, self::TRANSIENT_TTL );

			return rest_ensure_response( $manifest );
		} catch ( Exception $e ) {
			error_log( '[WP Offline Sync] Manifest generation failed: ' . $e->getMessage() );
			return new WP_Error(
				'manifest_generation_failed',
				__( 'Manifest build failed: ' , 'wp-offline-sync' ) . $e->getMessage() . __( ' Try reducing the number of URLs or check server resources.', 'wp-offline-sync' ),
				[ 'status' => 500 ]
			);
		}
	}

	// -------------------------------------------------------------------------
	// Cache management
	// -------------------------------------------------------------------------

	/**
	 * Delete the cached manifest transient.
	 *
	 * Called automatically on post save/delete and theme switch.
	 *
	 * @since 0.0.2
	 * @return void
	 */
	public function bust_cache() {
		delete_transient( self::TRANSIENT_KEY );
	}

	// -------------------------------------------------------------------------
	// Manifest builder
	// -------------------------------------------------------------------------

	/**
	 * Build the full manifest array.
	 *
	 * Collects all same-origin URLs: HTML pages/archives, theme assets,
	 * enqueued scripts/styles, and media library images. Deduplicates
	 * and sorts the resulting list before returning.
	 *
	 * @since  0.0.2
	 * @return array {
	 *     @type string $version   Plugin version string.
	 *     @type int    $generated Unix timestamp of when this manifest was built.
	 *     @type int    $count     Number of URLs in the manifest.
	 *     @type array  $urls      Flat list of absolute URLs to precache.
	 * }
	 */
	private function build_manifest() {
		// Respect Max Page Cache Entries so we don't schedule more fetches than the SW can hold.
		$max_pages = max( 1, (int) get_option( 'wp_offline_sync_max_entries', 100 ) );

		$parsed = wp_parse_url( home_url() );
		$origin = $parsed['scheme'] . '://' . $parsed['host'];
		if ( ! empty( $parsed['port'] ) ) {
			$origin .= ':' . $parsed['port'];
		}

		$same_origin = function ( $url ) use ( $origin ) {
			return $url && ( strpos( $url, $origin ) === 0 );
		};

		// Only page URLs go in the manifest.
		// The SW fetches each page, parses its markup, and discovers + caches
		// all referenced assets (CSS, JS, images, fonts) automatically.
		$page_urls = array_values(
			array_unique(
				array_filter(
					array_merge(
						$this->get_page_urls( $max_pages ),
						$this->get_taxonomy_urls()
					),
					$same_origin
				)
			)
		);
		sort( $page_urls );
		$page_urls = array_slice( $page_urls, 0, $max_pages );

		return [
			'version'   => WP_OFFLINE_SYNC_VERSION,
			'generated' => time(),
			'count'     => count( $page_urls ),
			'urls'      => $page_urls,
			'source'    => 'auto',
		];
	}

	// -------------------------------------------------------------------------
	// URL collectors
	// -------------------------------------------------------------------------

	/**
	 * Get the permalink for every published, publicly-accessible post/page.
	 *
	 * Includes all public custom post types. The home/blog URL is always
	 * added as the root document.
	 *
	 * @since  0.0.2
	 * @param int $limit Maximum number of URLs to return.
	 * @return array List of page URLs.
	 */
	private function get_page_urls( $limit = 100 ) {
		$urls = [ home_url( '/' ) ];

		$post_types = get_post_types( [ 'public' => true ], 'names' );
		unset( $post_types['attachment'] ); // Handled separately via media.

		$posts = get_posts( [
			'post_type'      => array_values( $post_types ),
			'post_status'    => 'publish',
			'posts_per_page' => max( 1, $limit ),
			'no_found_rows'  => true,
			'fields'         => 'ids',
		] );

		foreach ( $posts as $id ) {
			$link = get_permalink( $id );
			if ( $link ) {
				$urls[] = $link;
			}
		}

		return $urls;
	}

	/**
	 * Get archive URLs for all public taxonomy terms.
	 *
	 * @since  0.0.2
	 * @return array
	 */
	private function get_taxonomy_urls() {
		$urls       = [];
		$taxonomies = get_taxonomies( [ 'public' => true ], 'names' );

		foreach ( $taxonomies as $taxonomy ) {
			$terms = get_terms( [ 'taxonomy' => $taxonomy, 'hide_empty' => true ] );
			if ( is_wp_error( $terms ) ) {
				continue;
			}
			foreach ( $terms as $term ) {
				$link = get_term_link( $term );
				if ( ! is_wp_error( $link ) ) {
					$urls[] = $link;
				}
			}
		}

		return $urls;
	}
}
