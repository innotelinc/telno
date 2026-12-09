/**
 * The HT802 console's transport lives in the shared DP750-family module: the
 * DP750 console fronts the same firmware, and two copies of a session/token/
 * retry chain is two places to get it wrong. This path is kept so the product
 * still reads as self-contained from the inside.
 */
export * from '../../shared/dp750/device.mjs';
