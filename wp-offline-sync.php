<?php
/**
 * WP Offline Sync - Client-Side Caching Plugin
 *
 * This plugin implements client-side caching using Service Workers, IndexedDB, and the CacheStorage API
 * to provide near-instant page loads and offline resilience. It caches pages, assets, and
 * implements prefetching strategies to improve user experience.
 *
 * Features:
 * - Service Worker-based caching with configurable TTL
 * - IndexedDB storage for page content
 * - Optional Link prefetching of visible links
 * - Asset caching via CacheStorage API (images, CSS, JS, fonts)
 * - Admin interface for cache inspection and settings
 * - Offline fallback support
 *
 * @package    WP_Offline_Sync
 * @since      0.0.1
 * @author     Kavit Trivedi
 * @license    GPL-2.0+
 *
 * Plugin Name:       WP Offline Sync
 * Description:       Browser-side caching via Service Workers, IndexedDB, and CacheStorage API for near-instant page loads and offline resilience.
 * Version:           0.0.1
 * Author:            Kavit Trivedi
 */

defined( 'ABSPATH' ) || exit;

/**
 * Plugin version constant.
 *
 * @since 0.0.1
 */
define( 'WP_OFFLINE_SYNC_VERSION', '0.0.1' );

/**
 * Plugin main file path.
 *
 * @since 0.0.1
 */
define( 'WP_OFFLINE_SYNC_FILE',    __FILE__ );

/**
 * Plugin directory path.
 *
 * @since 0.0.1
 */
define( 'WP_OFFLINE_SYNC_DIR',     plugin_dir_path( __FILE__ ) );

/**
 * Plugin directory URL.
 *
 * @since 0.0.1
 */
define( 'WP_OFFLINE_SYNC_URL',     plugin_dir_url( __FILE__ ) );

// Include core classes
require_once WP_OFFLINE_SYNC_DIR . 'includes/class-wp-offline-sync.php';
require_once WP_OFFLINE_SYNC_DIR . 'includes/class-wp-offline-sync-admin.php';
require_once WP_OFFLINE_SYNC_DIR . 'includes/class-wp-offline-sync-manifest.php';

/**
 * Plugin activation hook.
 *
 * Sets default options and registers rewrite rules for the service worker.
 *
 * @since 0.0.1
 */
register_activation_hook( __FILE__, [ 'WP_Offline_Sync', 'activate' ] );

/**
 * Plugin deactivation hook.
 *
 * Flushes rewrite rules.
 *
 * @since 0.0.1
 */
register_deactivation_hook( __FILE__, [ 'WP_Offline_Sync', 'deactivate' ] );

/**
 * Initialize the plugin on plugins_loaded.
 *
 * @since 0.0.1
 */
add_action( 'plugins_loaded', [ 'WP_Offline_Sync', 'instance' ] );
