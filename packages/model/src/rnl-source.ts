/** Whether a SPICE or Spectre text carries `@RNL` comment records. */
export function hasRnlCommentRecords(text: string): boolean {
  return /^(?:\*|\/\/) @RNL\b/mu.test(text);
}

/** Whether a source file is a SPICE+RNL or Spectre+RNL netlist (not a sidecar `.rnl`). */
export function isRnlNetlistSource(path: string, text: string): boolean {
  return !/\.rnl$/iu.test(path) && hasRnlCommentRecords(text);
}
