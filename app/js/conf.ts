export const artSize = 96 * (window.devicePixelRatio || 1);

// Set when a shutdown was requested: the connection closing is then expected
export let shuttingDown = false;
export function beginShutdown() { shuttingDown = true; }
