'use strict';
/**
 * A Node preload (`node --require`, or `NODE_OPTIONS=--require`) that makes `require('roaring')` resolve from one
 * folder: the one `ORACLE_ROARING_FROM` names, which holds its own `node_modules` with `roaring` installed.
 *
 * The live check installs `roaring` in a throwaway folder and runs the native speed bench against it. The bench loads
 * `roaring` by its bare name from several places (a bundled test helper, child processes), so one hook, inherited by
 * every child through `NODE_OPTIONS`, is what makes all of them see the throwaway copy, whatever else the repository's
 * own install holds. Only `roaring` and its subpaths are redirected; every other request resolves as before. With
 * the variable unset the hook does nothing.
 */
const Module = require('node:module');
const path = require('node:path');

const from = process.env.ORACLE_ROARING_FROM;
if (from) {
  const base = path.resolve(from);
  const original = Module._resolveFilename;
  Module._resolveFilename = function resolveFilename(request, parent, isMain, options) {
    if (request === 'roaring' || request.startsWith('roaring/')) {
      return original.call(this, request, parent, isMain, { ...options, paths: [base] });
    }
    return original.call(this, request, parent, isMain, options);
  };
}
