'use strict';
/**
 * The one place a bench script reaches the native `roaring` package. The repository does not install it, so a bench
 * that measures the native library calls this, and it resolves only where the live check's throwaway install is made
 * visible: `ORACLE_ROARING_FROM` set to the folder holding `roaring`, and `use-roaring-from.cjs` preloaded
 * (`NODE_OPTIONS=--require scripts/oracle/use-roaring-from.cjs`, which `live-check.cjs` sets for every bench it runs).
 *
 * Keeping the require here, in the one folder that is allowed to name `roaring`, is what lets `tests/arch` hold every
 * other file under `tests/`, `bench/` and `scripts/` to "imports no `roaring`".
 */

/** The `roaring` module, or a stop with the way to take native figures when this process cannot resolve it. */
function loadNativeRoaring(who) {
  try {
    return require('roaring');
  } catch (err) {
    if (err && err.code === 'MODULE_NOT_FOUND') {
      console.error(
        `${who}: this run measures the native \`roaring\` package, which the repository does not install. ` +
          'Take native figures through the live check (scripts/oracle/README.md): it installs the pinned package in a ' +
          'throwaway folder and runs a bench against it.',
      );
      process.exit(2);
    }
    throw err;
  }
}

/** The installed `roaring` package's version, or `undefined` where it does not resolve. */
function nativeRoaringVersion() {
  try {
    return require('roaring/package.json').version;
  } catch {
    return undefined;
  }
}

module.exports = { loadNativeRoaring, nativeRoaringVersion };
