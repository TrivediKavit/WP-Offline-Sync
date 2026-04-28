<?php
defined( 'ABSPATH' ) || exit;

/**
 * Class WP_Offline_Sync_Admin
 *
 * Handles the WordPress admin menu, settings page, AJAX endpoints,
 * and asset enqueuing for the admin interface of WP Offline Sync.
 *
 * Responsibilities:
 * - Registers admin menu and settings page
 * - Enqueues admin assets
 * - Handles AJAX endpoints for settings and manifest management
 * - Renders the admin UI
 *
 * @since  0.0.1
 * @package WP_Offline_Sync
 */
class WP_Offline_Sync_Admin {

	/**
	 * Maps JavaScript camelCase setting keys to WordPress option names.
	 *
	 * @since  0.0.1
	 * @var    array
	 */
	private static $option_map = [
		'enabled'         => 'wp_offline_sync_enabled',
		'ttl'             => 'wp_offline_sync_ttl',
		'prefetch'        => 'wp_offline_sync_prefetch',
		'prefetchTtl'     => 'wp_offline_sync_prefetch_ttl',
		'prefetchAssets'  => 'wp_offline_sync_prefetch_assets',
		'maxEntries'      => 'wp_offline_sync_max_entries',
		'cacheAssets'     => 'wp_offline_sync_cache_assets',
		'maxAssetEntries' => 'wp_offline_sync_max_asset_entries',
		'assetTtl'        => 'wp_offline_sync_asset_ttl',
		'excludeLoggedIn' => 'wp_offline_sync_exclude_logged_in',
		'manifestMode'    => 'wp_offline_sync_manifest_mode',
	];

	/**
	 * Constructor.
	 *
	 * Registers admin hooks for menu, assets, and AJAX endpoints.
	 *
	 * @since 0.0.1
	 */
	public function __construct() {
		add_action( 'admin_menu',            [ $this, 'add_menu' ] );
		add_action( 'admin_enqueue_scripts', [ $this, 'enqueue_assets' ] );
		add_action( 'wp_ajax_wp_offline_sync_save_settings',    [ $this, 'ajax_save_settings' ] );
		add_action( 'wp_ajax_wp_offline_sync_get_settings',     [ $this, 'ajax_get_settings' ] );
		add_action( 'wp_ajax_wp_offline_sync_upload_manifest',  [ $this, 'ajax_upload_manifest' ] );
		add_action( 'wp_ajax_wp_offline_sync_clear_manifest',   [ $this, 'ajax_clear_manifest' ] );
	}

	// -------------------------------------------------------------------------
	// Menu
	// -------------------------------------------------------------------------

	/**
	 * Add the admin menu page for WP Offline Sync.
	 *
	 * @since 0.0.1
	 * @return void
	 */
	public function add_menu() {
		add_menu_page(
			__( 'WP Offline Sync', 'wp-offline-sync' ),
			__( 'Offline Sync', 'wp-offline-sync' ),
			'manage_options',
			'wp-offline-sync',
			[ $this, 'render_page' ],
			'dashicons-performance',
			80
		);
	}

	// -------------------------------------------------------------------------
	// Assets
	// -------------------------------------------------------------------------

	/**
	 * Enqueue admin assets.
	 *
	 * Loads CSS and JS for the admin page, and localizes configuration.
	 *
	 * @since  0.0.1
	 * @param  string $hook Current admin page hook.
	 * @return void
	 */
	public function enqueue_assets( $hook ) {
		if ( 'toplevel_page_wp-offline-sync' !== $hook ) {
			return;
		}

		wp_enqueue_style(
			'wp-offline-sync-admin',
			WP_OFFLINE_SYNC_URL . 'assets/css/admin.css',
			[],
			WP_OFFLINE_SYNC_VERSION
		);

		wp_enqueue_script(
			'wp-offline-sync-admin',
			WP_OFFLINE_SYNC_URL . 'assets/js/admin.js',
			[],
			WP_OFFLINE_SYNC_VERSION,
			true
		);

		$home_path      = wp_parse_url( home_url(), PHP_URL_PATH );
		$sw_scope       = trailingslashit( $home_path ?: '/' );
		$register_scope = $sw_scope === '/' ? '/' : untrailingslashit( $sw_scope );
		$blog_id        = get_current_blog_id();

		wp_localize_script(
			'wp-offline-sync-admin',
			'WP_OFFLINE_SYNC_ADMIN',
			[
				'ajaxUrl'             => admin_url( 'admin-ajax.php' ),
				'nonce'               => wp_create_nonce( 'wp_offline_sync_admin' ),
				'swUrl'               => home_url( '/?wp_offline_sync_sw=1' ),
				'swScope'             => $register_scope,
				'idbName'             => 'wp-offline-sync-' . $blog_id,
				'idbStore'            => 'pages',
				'assetCacheName'      => 'wp-offline-sync-' . $blog_id . '-assets',
				'manifestUrl'         => rest_url( 'wp-offline-sync/v1/manifest' ),
				'hasCustomManifest'   => ! empty( get_option( WP_Offline_Sync_Manifest::OPTION_CUSTOM ) ),
				'customManifestCount' => count( (array) get_option( WP_Offline_Sync_Manifest::OPTION_CUSTOM, [] ) ),
				'settings'            => $this->get_settings_array(),
			]
		);
	}

	// -------------------------------------------------------------------------
	// Admin page HTML
	// -------------------------------------------------------------------------

	/**
	 * Render the admin page HTML.
	 *
	 * Outputs the complete admin interface with tabs for cache inspection,
	 * metrics, and settings.
	 *
	 * @since 0.0.1
	 * @return void
	 */
	public function render_page() {
		// phpcs:ignore WordPress.Security.NonceVerification.Recommended -- read-only display flag, no state change.
		$is_debug = isset( $_GET['debug'] ) && 'true' === $_GET['debug'];
		?>
		<div class="wrap wp-offline-sync-wrap" id="wp-offline-sync-app">
			<h1 class="wp-heading-inline">
				<span class="dashicons dashicons-performance"></span>
				<?php esc_html_e( 'WP Offline Sync', 'wp-offline-sync' ); ?>
			</h1>
			<span id="wp-offline-sync-status-badge" class="wp-offline-sync-badge">Service Worker: Loading…</span>

			<div id="wp-offline-sync-https-notice" class="notice notice-warning inline" hidden>
				<p>
					<strong><?php esc_html_e( 'HTTPS required', 'wp-offline-sync' ); ?></strong>
					&mdash;
					<?php
					printf(
						/* translators: %s: current site URL */
						esc_html__( 'Service Workers only run on secure origins. Your site (%s) is served over plain HTTP. Enable SSL on your local environment or use https:// to activate WP Offline Sync.', 'wp-offline-sync' ),
						'<code>' . esc_html( home_url() ) . '</code>'
					);
					?>
				</p>
			</div>

			<nav class="wp-offline-sync-tabs" role="tablist">
				<button class="wp-offline-sync-tab active" data-tab="settings" role="tab">
					<?php esc_html_e( 'Settings', 'wp-offline-sync' ); ?>
				</button>
				<button class="wp-offline-sync-tab" data-tab="manifest" role="tab">
					<?php esc_html_e( 'Manifest', 'wp-offline-sync' ); ?>
				</button>
				<?php if ( $is_debug ) : ?>
				<button class="wp-offline-sync-tab" data-tab="cache" role="tab">
					<?php esc_html_e( 'Cache Inspector', 'wp-offline-sync' ); ?>
				</button>
				<button class="wp-offline-sync-tab" data-tab="metrics" role="tab">
					<?php esc_html_e( 'Metrics', 'wp-offline-sync' ); ?>
				</button>
				<?php endif; ?>
			</nav>

		<!-- ── Settings ─────────────────────────────────────── -->
			<div class="wp-offline-sync-panel active" data-panel="settings">
				<form id="wp-offline-sync-settings-form">

					<h3><?php esc_html_e( 'Page Cache', 'wp-offline-sync' ); ?></h3>
					<table class="form-table" role="presentation">
						<tr>
							<th scope="row"><?php esc_html_e( 'Caching Enabled', 'wp-offline-sync' ); ?></th>
							<td>
								<label class="wp-offline-sync-toggle">
									<input type="checkbox" name="enabled" id="setting-enabled">
									<span class="wp-offline-sync-toggle-slider"></span>
								</label>
							</td>
						</tr>
						<tr>
							<th scope="row"><?php esc_html_e( 'Page Cache TTL (seconds)', 'wp-offline-sync' ); ?></th>
							<td>
								<input type="number" name="ttl" id="setting-ttl" class="small-text" min="60" max="86400">
								<p class="description">
									<?php esc_html_e( 'How long before a cached page is considered stale. Default: 3600 (1 hour).', 'wp-offline-sync' ); ?>
								</p>
							</td>
						</tr>
						<tr>
							<th scope="row"><?php esc_html_e( 'Prefetch Links (max)', 'wp-offline-sync' ); ?></th>
							<td>
								<input type="number" name="prefetch" id="setting-prefetch" class="small-text" min="0" max="30" value="<?php echo esc_attr( max( 0, (int) get_option( 'wp_offline_sync_prefetch', 0 ) ) ); ?>">
								<p class="description">
									<?php esc_html_e( 'After each page load, the Service Worker silently fetches and caches up to this many visible links in the background (0 = disabled, max 30). Default: 0 (disabled).', 'wp-offline-sync' ); ?>
									<br>
									<?php esc_html_e( 'Unlike the Manifest (which precaches a fixed URL list during Service Worker installation), link prefetching is dynamic. It caches pages the visitor is likely to navigate to next, based on what links are on the current page.', 'wp-offline-sync' ); ?>
								</p>
							</td>
						</tr>
						<tr>
							<th scope="row"><?php esc_html_e( 'Prefetch TTL (seconds)', 'wp-offline-sync' ); ?></th>
							<td>
								<input type="number" name="prefetchTtl" id="setting-prefetch-ttl" class="small-text" min="60" max="86400">
								<p class="description">
									<?php esc_html_e( 'Skip prefetching a page that was already cached within this window. Default: 900 (15 min).', 'wp-offline-sync' ); ?>
								</p>
							</td>
						</tr>
						<tr>
							<th scope="row"><?php esc_html_e( 'Max Page Cache Entries', 'wp-offline-sync' ); ?></th>
							<td>
								<input type="number" name="maxEntries" id="setting-max-entries" class="small-text" min="10" max="500">
								<p class="description">
									<?php esc_html_e( 'LRU eviction removes the oldest entries when this limit is reached.', 'wp-offline-sync' ); ?>
								</p>
							</td>
						</tr>
						<tr>
							<th scope="row"><?php esc_html_e( 'Exclude Logged-in Users', 'wp-offline-sync' ); ?></th>
							<td>
								<label class="wp-offline-sync-toggle">
									<input type="checkbox" name="excludeLoggedIn" id="setting-exclude-logged-in">
									<span class="wp-offline-sync-toggle-slider"></span>
								</label>
								<p class="description">
									<?php esc_html_e( 'Disable the Service Worker for authenticated users. Recommended for membership sites.', 'wp-offline-sync' ); ?>
								</p>
							</td>
						</tr>
					</table>

					<hr style="margin:24px 0;">
				<h3><?php esc_html_e( 'Asset Cache', 'wp-offline-sync' ); ?></h3>
					<table class="form-table" role="presentation">
						<tr>
							<th scope="row"><?php esc_html_e( 'Cache Assets', 'wp-offline-sync' ); ?></th>
							<td>
								<label class="wp-offline-sync-toggle">
									<input type="checkbox" name="cacheAssets" id="setting-cache-assets">
									<span class="wp-offline-sync-toggle-slider"></span>
								</label>
								<p class="description">
									<?php esc_html_e( 'Cache same-origin images, CSS, JS, and fonts using stale-while-revalidate.', 'wp-offline-sync' ); ?>
								</p>
							</td>
						</tr>
						<tr>
							<th scope="row"><?php esc_html_e( 'Prefetch Assets', 'wp-offline-sync' ); ?></th>
							<td>
								<label class="wp-offline-sync-toggle">
									<input type="checkbox" name="prefetchAssets" id="setting-prefetch-assets">
									<span class="wp-offline-sync-toggle-slider"></span>
								</label>
								<p class="description">
									<?php esc_html_e( 'Also cache page assets (images, CSS, JS) when prefetching links. Requires Cache Assets to be enabled and Prefetch Links to be greater than 0.', 'wp-offline-sync' ); ?>
								</p>
							</td>
						</tr>
						<tr>
							<th scope="row"><?php esc_html_e( 'Max Asset Cache Entries', 'wp-offline-sync' ); ?></th>
							<td>
								<input type="number" name="maxAssetEntries" id="setting-max-asset-entries" class="small-text" min="10" max="1000">
								<p class="description">
									<?php esc_html_e( 'Max number of asset files to cache. Oldest entries are removed first. Default: 200.', 'wp-offline-sync' ); ?>
								</p>
							</td>
						</tr>
						<tr>
							<th scope="row"><?php esc_html_e( 'Asset Cache TTL (seconds)', 'wp-offline-sync' ); ?></th>
							<td>
								<input type="number" name="assetTtl" id="setting-asset-ttl" class="small-text" min="0" max="86400" value="<?php echo esc_attr( max( 0, (int) get_option( 'wp_offline_sync_asset_ttl', 3600 ) ) ); ?>">
								<p class="description">
									<?php esc_html_e( 'Skip revalidating a cached asset if it was fetched within this many seconds (0 = always revalidate). Default: 3600 (1 hour).', 'wp-offline-sync' ); ?>
								</p>
							</td>
						</tr>
					</table>
					<p class="submit">
						<button type="submit" class="button button-primary">
							<?php esc_html_e( 'Save Settings', 'wp-offline-sync' ); ?>
						</button>
						<span id="wp-offline-sync-save-status"></span>
					</p>
				</form>
			</div>

			<!-- ── Manifest ─────────────────────────────────────── -->
			<div class="wp-offline-sync-panel" data-panel="manifest">

				<h3><?php esc_html_e( 'Manifest Mode', 'wp-offline-sync' ); ?></h3>
				<fieldset style="margin-bottom:8px;">
					<label style="display:block;margin-bottom:6px;">
						<input type="radio" name="manifestMode" id="setting-manifest-auto" value="auto">
						<strong><?php esc_html_e( 'Auto-generated', 'wp-offline-sync' ); ?></strong>
						&mdash; <?php esc_html_e( 'Build the manifest automatically from published WordPress pages and taxonomy archives.', 'wp-offline-sync' ); ?>
					</label>
					<label style="display:block;margin-bottom:6px;">
						<input type="radio" name="manifestMode" id="setting-manifest-custom" value="custom">
						<strong><?php esc_html_e( 'Custom', 'wp-offline-sync' ); ?></strong>
						&mdash; <?php esc_html_e( 'Use only the URLs from the file uploaded below.', 'wp-offline-sync' ); ?>
					</label>
					<label style="display:block;">
						<input type="radio" name="manifestMode" id="setting-manifest-disabled" value="disabled">
						<strong><?php esc_html_e( 'Disabled', 'wp-offline-sync' ); ?></strong>
						&mdash; <?php esc_html_e( 'No precaching. Pages are cached only as they are visited.', 'wp-offline-sync' ); ?>
					</label>
				</fieldset>
				<p class="submit" style="margin-top:8px;">
					<button id="wp-offline-sync-manifest-mode-save-btn" class="button button-primary">
						<?php esc_html_e( 'Save Mode', 'wp-offline-sync' ); ?>
					</button>
					<span id="wp-offline-sync-manifest-mode-status" style="margin-left:10px;"></span>
				</p>

				<hr style="margin:24px 0;">

				<div id="wp-offline-sync-manifest-custom-notice" <?php echo empty( get_option( WP_Offline_Sync_Manifest::OPTION_CUSTOM ) ) ? 'hidden' : ''; ?>>
					<div class="notice notice-info inline" style="margin:0 0 16px;">
						<p>
							<strong><?php esc_html_e( 'Custom manifest active', 'wp-offline-sync' ); ?></strong>
							&mdash;
							<span id="wp-offline-sync-manifest-url-count"><?php echo esc_html( count( (array) get_option( WP_Offline_Sync_Manifest::OPTION_CUSTOM, [] ) ) ); ?></span>
							<?php esc_html_e( 'URLs loaded. The Service Worker will precache these instead of the auto-generated list.', 'wp-offline-sync' ); ?>
						</p>
					</div>
				</div>

				<div id="wp-offline-sync-manifest-upload-section">
				<h3><?php esc_html_e( 'Upload Custom Manifest', 'wp-offline-sync' ); ?></h3>
				<p><?php esc_html_e( 'Upload a file containing the URLs you want the Service Worker to precache. Once activated, this list replaces the auto-generated manifest until you clear it.', 'wp-offline-sync' ); ?></p>

				<div class="wp-offline-sync-manifest-upload-area">
					<input type="file" id="wp-offline-sync-manifest-file" accept=".json,.txt" style="margin-bottom:8px;display:block;">
					<p id="wp-offline-sync-manifest-parse-status" style="margin:4px 0 12px;"></p>
				</div>

				<p class="submit" style="margin-top:0;">
					<button id="wp-offline-sync-manifest-upload-btn" class="button button-primary" disabled>
						<?php esc_html_e( 'Upload &amp; Activate', 'wp-offline-sync' ); ?>
					</button>
					<button id="wp-offline-sync-manifest-clear-btn" class="button button-secondary" style="margin-left:8px;">
						<?php esc_html_e( 'Revert to Auto-generated Manifest', 'wp-offline-sync' ); ?>
					</button>
					<span id="wp-offline-sync-manifest-action-status" style="margin-left:12px;"></span>
				</p>
				</div><!-- #wp-offline-sync-manifest-upload-section -->

				<hr style="margin:24px 0;">

				<h3><?php esc_html_e( 'Accepted File Formats', 'wp-offline-sync' ); ?></h3>
				<ul style="list-style:disc;margin-left:20px;">
					<li><?php esc_html_e( 'JSON array:', 'wp-offline-sync' ); ?> <code>["https://example.com/", "https://example.com/about/"]</code></li>
					<li><?php esc_html_e( 'JSON object (manifest shape):', 'wp-offline-sync' ); ?> <code>{"urls": ["https://example.com/", ...]}</code></li>
					<li><?php esc_html_e( 'Plain text: one absolute URL per line.', 'wp-offline-sync' ); ?></li>
				</ul>

				<hr style="margin:24px 0;">

				<h3><?php esc_html_e( 'Auto-generated Manifest Preview', 'wp-offline-sync' ); ?></h3>
				<p>
					<?php esc_html_e( 'You can inspect or download the current auto-generated manifest at:', 'wp-offline-sync' ); ?>
					<br>
					<a href="<?php echo esc_url( rest_url( 'wp-offline-sync/v1/manifest' ) ); ?>" target="_blank" rel="noopener">
						<?php echo esc_html( rest_url( 'wp-offline-sync/v1/manifest' ) ); ?>
					</a>
				</p>
				<p>
					<a href="<?php echo esc_url( add_query_arg( 'bust', 'true', rest_url( 'wp-offline-sync/v1/manifest' ) ) ); ?>" target="_blank" rel="noopener" class="button button-secondary">
						<?php esc_html_e( 'Force Rebuild', 'wp-offline-sync' ); ?>
					</a>
				</p>
			</div>

			<?php if ( $is_debug ) : ?>
			<!-- ── Cache Inspector ──────────────────────────────── -->
			<div class="wp-offline-sync-panel" data-panel="cache">
				<div class="wp-offline-sync-toolbar">
					<button id="wp-offline-sync-refresh-cache" class="button button-secondary">
						&#8635; <?php esc_html_e( 'Refresh', 'wp-offline-sync' ); ?>
					</button>
					<button id="wp-offline-sync-clear-all" class="button button-secondary button-danger">
						<?php esc_html_e( 'Clear All Cache', 'wp-offline-sync' ); ?>
					</button>
					<span id="wp-offline-sync-entry-count" class="wp-offline-sync-count"></span>
				</div>
				<div id="wp-offline-sync-cache-table-wrap">
					<p class="wp-offline-sync-loading"><?php esc_html_e( 'Loading cache entries…', 'wp-offline-sync' ); ?></p>
				</div>
			</div>

			<!-- ── Metrics ──────────────────────────────────────── -->
			<div class="wp-offline-sync-panel" data-panel="metrics">
				<div class="wp-offline-sync-metrics-grid">
					<div class="wp-offline-sync-metric-card">
						<span class="metric-label"><?php esc_html_e( 'Cached Pages', 'wp-offline-sync' ); ?></span>
						<span class="metric-value" id="metric-total-pages">...</span>
					</div>
					<div class="wp-offline-sync-metric-card">
						<span class="metric-label"><?php esc_html_e( 'Page Storage', 'wp-offline-sync' ); ?></span>
						<span class="metric-value" id="metric-storage">...</span>
					</div>
					<div class="wp-offline-sync-metric-card">
						<span class="metric-label"><?php esc_html_e( 'Cached Assets', 'wp-offline-sync' ); ?></span>
						<span class="metric-value" id="metric-total-assets">...</span>
					</div>
					<div class="wp-offline-sync-metric-card">
						<span class="metric-label"><?php esc_html_e( 'Asset Storage', 'wp-offline-sync' ); ?></span>
						<span class="metric-value" id="metric-asset-storage">...</span>
					</div>
					<div class="wp-offline-sync-metric-card">
						<span class="metric-label"><?php esc_html_e( 'Oldest Entry', 'wp-offline-sync' ); ?></span>
						<span class="metric-value" id="metric-oldest">...</span>
					</div>
					<div class="wp-offline-sync-metric-card">
						<span class="metric-label"><?php esc_html_e( 'Newest Entry', 'wp-offline-sync' ); ?></span>
						<span class="metric-value" id="metric-newest">...</span>
					</div>
				</div>
				<div id="wp-offline-sync-url-sizes"></div>
			</div>
			<?php endif; ?>

			<!-- ── URL Detail Modal ─────────────────────────────── -->
			<div id="wp-offline-sync-modal" class="wp-offline-sync-modal" hidden>
				<div class="wp-offline-sync-modal-content">
					<button class="wp-offline-sync-modal-close" aria-label="<?php esc_attr_e( 'Close', 'wp-offline-sync' ); ?>">&times;</button>
					<h2 id="wp-offline-sync-modal-title"></h2>
					<div id="wp-offline-sync-modal-body"></div>
				</div>
			</div>
		</div>
		<?php
	}

	// -------------------------------------------------------------------------
	// AJAX handlers
	// -------------------------------------------------------------------------

	/**
	 * AJAX handler for saving settings.
	 *
	 * Validates and saves plugin settings from the admin interface.
	 *
	 * @since 0.0.1
	 * @return void
	 */
	public function ajax_save_settings() {
		check_ajax_referer( 'wp_offline_sync_admin', 'nonce' );

		if ( ! current_user_can( 'manage_options' ) ) {
			error_log( '[WP Offline Sync] Unauthorized settings save attempt by user ID: ' . get_current_user_id() );
			wp_send_json_error( [
				'error' => 'Unauthorized',
				'message' => __( 'You do not have permission to save settings. Please contact your site administrator.', 'wp-offline-sync' ),
			], 403 );
		}

		$saved = [];

		foreach ( self::$option_map as $key => $option ) {
			if ( ! isset( $_POST[ $key ] ) ) {
				continue;
			}

			$raw = sanitize_text_field( wp_unslash( $_POST[ $key ] ) );

			switch ( $key ) {
				case 'enabled':
				case 'cacheAssets':
				case 'excludeLoggedIn':
					$value = (int) filter_var( $raw, FILTER_VALIDATE_BOOLEAN );
					break;
				case 'prefetch':
					$value = max( 0, min( 30, (int) $raw ) );
					break;
				case 'ttl':
				case 'prefetchTtl':
					$value = max( 60, min( 86400, (int) $raw ) );
					break;
				case 'maxEntries':
					$value = max( 10, min( 500, (int) $raw ) );
					break;
				case 'maxAssetEntries':
					$value = max( 10, min( 1000, (int) $raw ) );
					break;
				case 'assetTtl':
					$value = max( 0, min( 86400, (int) $raw ) );
					break;
				case 'prefetchAssets':
					$value = (int) filter_var( $raw, FILTER_VALIDATE_BOOLEAN );
					break;
				case 'manifestMode':
					$value = in_array( $raw, [ 'auto', 'custom', 'disabled' ], true ) ? $raw : 'auto';
					break;
				default:
					continue 2;
			}

			update_option( $option, $value );
			$saved[ $key ] = $value;
		}

		wp_send_json_success( $saved );
	}

	/**
	 * AJAX handler for getting settings.
	 *
	 * Returns current plugin settings for the admin interface.
	 *
	 * @since 0.0.1
	 * @return void
	 */
	public function ajax_get_settings() {
		check_ajax_referer( 'wp_offline_sync_admin', 'nonce' );

		if ( ! current_user_can( 'manage_options' ) ) {
			error_log( '[WP Offline Sync] Unauthorized settings fetch attempt by user ID: ' . get_current_user_id() );
			wp_send_json_error( [
				'error' => 'Unauthorized',
				'message' => __( 'You do not have permission to view settings. Please contact your site administrator.', 'wp-offline-sync' ),
			], 403 );
		}

		wp_send_json_success( $this->get_settings_array() );
	}

	/**
	 * AJAX handler for uploading a custom manifest.
	 *
	 * Accepts a JSON-encoded array of URLs, validates each one, and saves
	 * the result to the custom manifest option. Once saved, the REST
	 * endpoint will serve these URLs instead of the auto-generated list.
	 *
	 * @since 0.0.2
	 * @return void
	 */
	public function ajax_upload_manifest() {
		check_ajax_referer( 'wp_offline_sync_admin', 'nonce' );

		if ( ! current_user_can( 'manage_options' ) ) {
			error_log( '[WP Offline Sync] Unauthorized manifest upload attempt by user ID: ' . get_current_user_id() );
			wp_send_json_error( [
				'error' => 'Unauthorized',
				'message' => __( 'You do not have permission to upload a manifest. Please contact your site administrator.', 'wp-offline-sync' ),
			], 403 );
		}

		$raw     = isset( $_POST['urls'] ) ? wp_unslash( $_POST['urls'] ) : '';
		$decoded = json_decode( $raw, true );

		if ( ! is_array( $decoded ) ) {
			error_log( '[WP Offline Sync] Manifest upload failed: invalid JSON array. User ID: ' . get_current_user_id() );
			wp_send_json_error( [
				'error' => 'InvalidFormat',
				'message' => __( 'Manifest upload failed: invalid file format. Please upload a valid JSON array of URLs.', 'wp-offline-sync' ),
			], 400 );
		}

		// Validate and sanitize every URL in the list.
		$urls = [];
		foreach ( $decoded as $url ) {
			$url = esc_url_raw( trim( (string) $url ) );
			if ( $url && filter_var( $url, FILTER_VALIDATE_URL ) ) {
				$urls[] = $url;
			}
		}

		$urls = array_values( array_unique( $urls ) );

		if ( empty( $urls ) ) {
			error_log( '[WP Offline Sync] Manifest upload failed: no valid URLs found. User ID: ' . get_current_user_id() );
			wp_send_json_error( [
				'error' => 'NoValidUrls',
				'message' => __( 'Manifest upload failed: no valid URLs found in the uploaded file.', 'wp-offline-sync' ),
			], 400 );
		}

		update_option( WP_Offline_Sync_Manifest::OPTION_CUSTOM, $urls );
		// Bust the auto-generated transient so it's fresh if they revert later.
		delete_transient( WP_Offline_Sync_Manifest::TRANSIENT_KEY );

		wp_send_json_success( [ 'count' => count( $urls ) ] );
	}

	/**
	 * AJAX handler for clearing the custom manifest.
	 *
	 * Removes the uploaded custom manifest so the REST endpoint reverts
	 * to the auto-generated URL list.
	 *
	 * @since 0.0.2
	 * @return void
	 */
	public function ajax_clear_manifest() {
		check_ajax_referer( 'wp_offline_sync_admin', 'nonce' );

		if ( ! current_user_can( 'manage_options' ) ) {
			error_log( '[WP Offline Sync] Unauthorized manifest clear attempt by user ID: ' . get_current_user_id() );
			wp_send_json_error( [
				'error' => 'Unauthorized',
				'message' => __( 'You do not have permission to clear the manifest. Please contact your site administrator.', 'wp-offline-sync' ),
			], 403 );
		}

		delete_option( WP_Offline_Sync_Manifest::OPTION_CUSTOM );
		delete_transient( WP_Offline_Sync_Manifest::TRANSIENT_KEY );

		wp_send_json_success();
	}

	// -------------------------------------------------------------------------
	// Helpers
	// -------------------------------------------------------------------------

	/**
	 * Get settings array for JavaScript localization.
	 *
	 * @since  0.0.1
	 * @return array Settings array with camelCase keys.
	 */
	private function get_settings_array() {
		return [
			'enabled'         => (bool)   get_option( 'wp_offline_sync_enabled', 0 ),
			'ttl'             => (int)    get_option( 'wp_offline_sync_ttl', 3600 ),
			'prefetch'        => max( 0, (int) get_option( 'wp_offline_sync_prefetch', 0 ) ),
			'prefetchTtl'     => (int)    get_option( 'wp_offline_sync_prefetch_ttl', 900 ),
			'prefetchAssets'  => (bool)   get_option( 'wp_offline_sync_prefetch_assets', 0 ),
			'maxEntries'      => (int)    get_option( 'wp_offline_sync_max_entries', 100 ),
			'cacheAssets'     => (bool)   get_option( 'wp_offline_sync_cache_assets', 0 ),
			'maxAssetEntries' => (int)    get_option( 'wp_offline_sync_max_asset_entries', 200 ),
			'assetTtl'        => (int)    get_option( 'wp_offline_sync_asset_ttl', 3600 ),
			'excludeLoggedIn' => (bool)   get_option( 'wp_offline_sync_exclude_logged_in', 1 ),
			'manifestMode'    => (string) get_option( 'wp_offline_sync_manifest_mode', 'auto' ),
		];
	}
}
