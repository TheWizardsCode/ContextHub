// packages/herdr/src/__fixtures__/stale-local-entry.ts
//
// Fixture entry point that imports a named export its sibling LOCAL module no
// longer provides (WL-0MWKQ50CT0022PGK). The specifier is relative, so the ESM
// linker error names a plugin-local module rather than @worklog/shared:
//
//   SyntaxError: The requested module './local-partial.mjs' does not provide
//   an export named 'missingLocalExport'
//
// The pane launcher (src/start.ts) must diagnose this as a stale plugin build
// and prescribe `npm run build --prefix packages/herdr`, not the shared build.
//
// NOTE: this fixture is excluded from the herdr tsconfig (src/__fixtures__)
// because the missing export is the very failure it simulates.
import { missingLocalExport } from './local-partial.mjs';

console.log(missingLocalExport);
