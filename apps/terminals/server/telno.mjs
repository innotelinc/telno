/**
 * The T54W console's estate client lives in the shared tree: the HT802 and DP750
 * consoles read the same inventory, and three copies of a parser is three ways to
 * disagree with the platform about what a device is. This path is kept so the
 * product still reads as self-contained from the inside.
 */
export * from '../shared/telno/client.mjs';
