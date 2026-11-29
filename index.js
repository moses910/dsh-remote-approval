// DSH Host plugin entry (bundle). See CONTRACT.md for the seam.
// The real wiring lives in src/plugin.js; this stays a thin re-export so the
// manifest facet entry (index.js) matches the DSH host-plugin form. `Config`
// is re-exported so the Loader validates the row and the settings service can
// project the volatile away fields into Settings.
export { apply, inject } from './src/plugin.js';
export { Config } from './src/config.js';
