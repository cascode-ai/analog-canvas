export * from "./eda-source-v3-format.js";
export { createEdaSourceV3Export } from "./eda-source-v3.js";

/** Why a Cell cannot be written as eda-source; each names what it found. */
export type EdaSourceDiagnosticCode =
  | "EDA_SOURCE_NETLIST_ERROR"
  | "EDA_SOURCE_UNSUPPORTED_DEVICE"
  | "EDA_SOURCE_UNSUPPORTED_TERMINALS"
  | "EDA_SOURCE_UNSUPPORTED_WAVEFORM"
  | "EDA_SOURCE_UNSUPPORTED_COUPLING"
  | "EDA_SOURCE_UNSUPPORTED_BUS"
  | "EDA_SOURCE_UNDRAWN_BULK"
  | "EDA_SOURCE_UNDRAWN_SUPPLY"
  | "EDA_SOURCE_UNPLACED"
  | "EDA_SOURCE_UNRESOLVED_GEOMETRY";

export interface EdaSourceDiagnostic {
  code: EdaSourceDiagnosticCode;
  objectIds: string[];
  message: string;
}
