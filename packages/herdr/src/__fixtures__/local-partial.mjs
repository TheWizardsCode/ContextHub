// packages/herdr/src/__fixtures__/local-partial.mjs
//
// Fixture reproducing a plugin-LOCAL module drift (WL-0MWKQ50CT0022PGK): the
// module used to export a different surface, so a sibling relative import of
// `missingLocalExport` fails at instantiation:
//
//   SyntaxError: The requested module './local-partial.mjs' does not provide
//   an export named 'missingLocalExport'
//
// Unlike the stale-shared fixture, the failing specifier here is RELATIVE, so
// the diagnostic must blame the plugin's own build — not @worklog/shared.
export const someOtherExport = () => 'local';
