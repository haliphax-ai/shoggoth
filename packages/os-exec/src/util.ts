/** Process states that indicate the process is no longer running. */
export const TERMINAL_STATES = ["dead", "exited", "failed"] as const;

/** Lookup table for {@link TERMINAL_STATES}. */
const TERMINAL_STATES_SET = new Set<string>(TERMINAL_STATES);

/**
 * Check whether a state string is in {@link TERMINAL_STATES}.
 */
export function isTerminal(state: string): boolean {
  return TERMINAL_STATES_SET.has(state);
}
