// DSH Host plugin entry (bundle). See CONTRACT.md for the seam.
// The real wiring lives in src/plugin.js; this stays a thin re-export so the
// manifest facet entry (index.js) matches the DSH host-plugin form.
export { apply, inject } from './src/plugin.js';
