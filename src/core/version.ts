/**
 * SDK version constant. Kept in source (no filesystem reads at runtime so
 * the bundled CJS/ESM artifacts behave identically); a packaging test
 * asserts it matches package.json.
 */
export const SDK_VERSION = '2.0.0-beta.0';