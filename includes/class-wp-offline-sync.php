<?php
defined( 'ABSPATH' ) || exit;

/**
 * Main WP Offline Sync class.
 *
 * This class handles the core functionality of the plugin including:
 * - Service Worker registration and serving
 * - Client-side script enqueuing
 * - Plugin activation/deactivation
 * - Rewrite rule management
 *
 * @since  0.0.1
 * @package WP_Offline_Sync
 */
class WP_Offline_Sync {

	/**
	 * Singleton instance.
	 *
	 * @since  0.0.1
	 * @var    WP_Offline_Sync|null
	 */
	private static $instance = null;

	/**
	 * Get singleton instance.
	 *
	 * @since  0.0.1
	 * @return WP_Offline_Sync
	 */
	public static function instance() {
		if ( null === self::$instance ) {
			self::$instance = new self();
		}
		return self::$instance;
	}

	/**
	 * Constructor.
	 *
	 * Initializes hooks and loads admin class if in admin.
	 *
	 * @since 0.0.1
	 */
	private function __construct() {
		add_filter( 'query_vars',         [ $this, 'add_query_vars' ] );
		add_action( 'template_redirect',  [ $this, 'serve_sw' ], 0 );
		add_action( 'wp_enqueue_scripts', [ $this, 'enqueue_client' ] );

		// Manifest endpoint; always active so the SW can fetch it during install.
		new WP_Offline_Sync_Manifest();

		if ( is_admin() ) {
			new WP_Offline_Sync_Admin();
		}
	}

	// -------------------------------------------------------------------------
	// Activation / Deactivation
	// -------------------------------------------------------------------------

	/**
	 * Plugin activation callback.
	 *
	 * Sets default options and registers the service worker rewrite rule.
	 *
	 * @since 0.0.1
	 */
	public static function activate() {
		update_option( 'wp_offline_sync_enabled',           0 );
		update_option( 'wp_offline_sync_ttl',               3600 );
		update_option( 'wp_offline_sync_prefetch',          0 );
		update_option( 'wp_offline_sync_prefetch_ttl',      900 );
		update_option( 'wp_offline_sync_prefetch_assets',   0 );
		update_option( 'wp_offline_sync_max_entries',       100 );
		update_option( 'wp_offline_sync_cache_assets',      0 );
		update_option( 'wp_offline_sync_max_asset_entries', 200 );
		update_option( 'wp_offline_sync_asset_ttl',         3600 );
		update_option( 'wp_offline_sync_exclude_logged_in', 1 );
		// 'auto' = auto-generated manifest, 'custom' = uploaded file, 'disabled' = no manifest/precache.
		update_option( 'wp_offline_sync_manifest_mode',     'auto' );
	}

	/**
	 * Plugin deactivation callback.
	 *
	 * @since 0.0.1
	 */
	public static function deactivate() {
		// Nothing to clean up — the plugin uses query vars, not rewrite rules.
	}

	// -------------------------------------------------------------------------
	// Service Worker routing
	// -------------------------------------------------------------------------

	/**
	 * Add custom query vars for the service worker.
	 *
	 * @since  0.0.1
	 * @param  array $vars Query variables array.
	 * @return array
	 */
	public function add_query_vars( $vars ) {
		$vars[] = 'wp_offline_sync_sw';
		return $vars;
	}

	/**
	 * Serve the service worker JavaScript file.
	 *
	 * Handles the request for the service worker, injects configuration,
	 * and serves the SW with proper headers and caching.
	 *
	 * @since 0.0.1
	 */
	public function serve_sw() {
		if ( ! get_query_var( 'wp_offline_sync_sw' ) ) {
			return;
		}

		$file = WP_OFFLINE_SYNC_DIR . 'assets/js/sw.js';
		if ( ! file_exists( $file ) || ! is_file( $file ) || ! is_readable( $file ) ) {
			status_header( 404 );
			exit;
		}

		$home_path = wp_parse_url( home_url(), PHP_URL_PATH );
		$sw_scope  = trailingslashit( $home_path ?: '/' );
		$blog_id   = get_current_blog_id();

		$config = [
			'version'         => WP_OFFLINE_SYNC_VERSION,
			'enabled'         => (bool) get_option( 'wp_offline_sync_enabled', 0 ),
			'ttl'             => (int)  get_option( 'wp_offline_sync_ttl', 3600 ),
			'prefetchTtl'     => (int)  get_option( 'wp_offline_sync_prefetch_ttl', 900 ),
			'prefetchAssets'  => (bool) get_option( 'wp_offline_sync_prefetch_assets', 0 ),
			'maxEntries'      => (int)  get_option( 'wp_offline_sync_max_entries', 100 ),
			'cacheAssets'     => (bool) get_option( 'wp_offline_sync_cache_assets', 0 ),
			'maxAssetEntries' => (int)  get_option( 'wp_offline_sync_max_asset_entries', 200 ),
			'assetTtl'        => (int)  get_option( 'wp_offline_sync_asset_ttl', 3600 ),
			'excludeLoggedIn' => (bool) get_option( 'wp_offline_sync_exclude_logged_in', 1 ),
			'isLoggedIn'      => is_user_logged_in(),
			'idbName'         => 'wp-offline-sync-' . $blog_id,
			'idbStore'        => 'pages',
			'siteBasePath'    => $sw_scope,
			'assetCacheName'  => 'wp-offline-sync-' . $blog_id . '-assets',
		];

		$exclude_logged_in = (bool) get_option( 'wp_offline_sync_exclude_logged_in', 1 );
		$is_logged_in      = is_user_logged_in();

		// Only pass manifestUrl when precaching is active; the SW skips install precache when it's null.
		// Also suppress it for logged-in users when excludeLoggedIn is on so the SW doesn't
		// kick off a full site precache when an admin loads the dashboard.
		$manifest_mode = get_option( 'wp_offline_sync_manifest_mode', 'auto' );
		if ( 'disabled' !== $manifest_mode && ! ( $exclude_logged_in && $is_logged_in ) ) {
			$config['manifestUrl'] = rest_url( 'wp-offline-sync/v1/manifest' );
		}

		// Discard any buffered output so only the SW JS is sent.
		while ( ob_get_level() > 0 ) {
			ob_end_clean();
		}

		// JSON_HEX_TAG prevents </script> injection if a config value ever contains HTML.
		$encoded_config = wp_json_encode( $config, JSON_HEX_TAG | JSON_HEX_AMP );

		// ETag based on config + file contents; only reinstalls the SW when something actually changes.
		$etag           = '"' . md5( $encoded_config . filemtime( $file ) ) . '"';
		$if_none_match  = isset( $_SERVER['HTTP_IF_NONE_MATCH'] ) ? trim( wp_unslash( $_SERVER['HTTP_IF_NONE_MATCH'] ) ) : '';

		// Allow the SW to be registered with a scope that matches both the
		// trailing-slash form (/site/) and the bare form (/site). We permit
		// the parent path so the browser accepts either registration scope.
		$sw_allowed = $sw_scope === '/' ? '/' : untrailingslashit( $sw_scope );

		header( 'Content-Type: application/javascript; charset=utf-8' );
		header( 'Service-Worker-Allowed: ' . $sw_allowed );
		header( 'Cache-Control: no-cache' );
		header( 'ETag: ' . $etag );

		if ( $if_none_match === $etag ) {
			status_header( 304 );
			exit;
		}

		// Read the service worker file via WP_Filesystem (VIP-approved file I/O).
		global $wp_filesystem;
		if ( empty( $wp_filesystem ) ) {
			require_once ABSPATH . 'wp-admin/includes/file.php';
			WP_Filesystem();
		}

		$sw_contents = $wp_filesystem->get_contents( $file );
		if ( false === $sw_contents ) {
			status_header( 500 );
			exit;
		}

		// phpcs:ignore WordPress.Security.EscapeOutput.OutputNotEscaped -- serving raw JS, not HTML
		echo 'const WP_OFFLINE_SYNC_CONFIG = ' . $encoded_config . ";\n" . $sw_contents;
		exit;
	}

	// -------------------------------------------------------------------------
	// Frontend script
	// -------------------------------------------------------------------------

	/**
	 * Enqueue the client-side JavaScript.
	 *
	 * Registers the service worker and provides configuration to the frontend.
	 *
	 * @since 0.0.1
	 */
	public function enqueue_client() {
		if ( ! get_option( 'wp_offline_sync_enabled', 0 ) ) {
			return;
		}

		// Skip SW registration for authenticated users when the option is set.
		if ( get_option( 'wp_offline_sync_exclude_logged_in', 1 ) && is_user_logged_in() ) {
			return;
		}

		wp_enqueue_script(
			'wp-offline-sync-client',
			WP_OFFLINE_SYNC_URL . 'assets/js/client.js',
			[],
			WP_OFFLINE_SYNC_VERSION,
			true
		);

		$home_path = wp_parse_url( home_url(), PHP_URL_PATH );
		$sw_scope  = trailingslashit( $home_path ?: '/' );

		// Register with the unslashed scope so the SW intercepts both
		// /site and /site/ navigations. For the root site, keep '/'.
		$register_scope = $sw_scope === '/' ? '/' : untrailingslashit( $sw_scope );

		wp_localize_script(
			'wp-offline-sync-client',
			'WP_OFFLINE_SYNC',
			[
				// Query-string URL bypasses nginx static-file rules that would 404 a .js path.
				'swUrl'              => home_url( '/?wp_offline_sync_sw=1' ),
				'swScope'            => $register_scope,
				'enabled'            => true,
				'aggressivePrefetch' => max( 0, (int) get_option( 'wp_offline_sync_prefetch', 0 ) ),
			]
		);
	}
}
