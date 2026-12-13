<?php
// Runs the mu-plugins under the PHP of a production image (.cicd/wordpress-check.sh):
//   php tests/wordpress/run.php <mu-plugins directory>
// They load the way wp-settings.php loads them, in global scope and file name order, next to the
// stand-ins in wp.php; then every *.test.php here runs its cases. Any warning, notice or
// deprecation fails the run, so a plugin that only works with errors hidden does not pass.

set_error_handler(static function (int $severity, string $message, string $file, int $line): bool {
	throw new ErrorException($message, 0, $severity, $file, $line);
});

require __DIR__ . '/wp.php';

$wp_test_checks = 0;
$wp_test_failures = 0;

function check(string $label, $actual, $expected): void {
	global $wp_test_checks, $wp_test_failures;
	$wp_test_checks++;
	if ($actual !== $expected) {
		$wp_test_failures++;
		fprintf(STDERR, "FAIL %s\n  expected %s\n  actual   %s\n", $label, var_export($expected, true), var_export($actual, true));
	}
}

// wp_get_mu_plugins(): every *.php directly in the directory, sorted by name.
$wp_test_plugins = [];
foreach (scandir($argv[1] ?? '') ?: [] as $wp_test_name) {
	if (str_ends_with($wp_test_name, '.php')) {
		$wp_test_plugins[] = $argv[1] . '/' . $wp_test_name;
	}
}
sort($wp_test_plugins);
if (!$wp_test_plugins) {
	fprintf(STDERR, "no mu-plugins in %s\n", $argv[1] ?? '(no directory given)');
	exit(2);
}
foreach ($wp_test_plugins as $mu_plugin) {
	$_wp_plugin_file = $mu_plugin;
	include_once $mu_plugin;
	$mu_plugin = $_wp_plugin_file;
}
unset($mu_plugin, $_wp_plugin_file);

$wp_test_files = glob(__DIR__ . '/*.test.php') ?: [];
sort($wp_test_files);
foreach ($wp_test_files as $wp_test_file) {
	try {
		(static function (string $file): void {
			require $file;
		})($wp_test_file);
	} catch (Throwable $error) {
		$wp_test_failures++;
		fprintf(STDERR, "FAIL %s: %s: %s at %s:%d\n", basename($wp_test_file), get_class($error), $error->getMessage(), $error->getFile(), $error->getLine());
	}
}
printf("wordpress: %d mu-plugins loaded, %d checks, %d failed\n", count($wp_test_plugins), $wp_test_checks, $wp_test_failures);
exit($wp_test_failures === 0 ? 0 : 1);
