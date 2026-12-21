import type { NetlistDeviceClass, StableId } from "@icm/model";
import type { ReviewedExternalBindingId } from "@icm/devices";
import type { ObjectLocator } from "@icm/derived";

export type DesignNetlistDeviceClass = NetlistDeviceClass | "hierarchical";

export interface DesignNetlistNode {
  pinName: string;
  /** Authored terminal identity when an external binding renames the port. */
  canvasPinName?: string;
  /** Ordered authoring identity for interchange, requested by the exporter. */
  sourceTerminal?: {
    id: StableId;
    name: string;
    memberId: StableId;
    canvasPinName: string;
    canvasMemberId?: StableId;
  };
  netName: string;
}

export interface DesignNetlistParameter {
  name: string;
  /** Execution keyword. The original name still owns edits and source spans. */
  callName?: string;
  rawValue: string;
}

/** Definition-owned defaults; absence means the caller must supply a value. */
export interface DesignNetlistFormalParameter {
  name: string;
  defaultValue?: string;
}

export interface DesignNetlistInstance {
  id: StableId;
  reference: string;
  /** The binding determines invocation kind, independently of the canvas name. */
  invocationKind: "primitive" | "subcircuit";
  reviewedExternalBindingId?: ReviewedExternalBindingId;
  deviceClass: DesignNetlistDeviceClass;
  target: string | null;
  nodes: DesignNetlistNode[];
  parameters: DesignNetlistParameter[];
  /** F/H resolve their controlling voltage-source reference after dialect projection. */
  controlSourceInstanceId?: StableId;
  controlSourceReference?: string;
  controlCurrentSign?: 1 | -1;
  controlTerminal?: {
    instanceId: StableId;
    pinName: string;
    direction: "into" | "out";
  };
  /** Compiler-owned probe; never a canvas Instance. */
  terminalCurrentSense?: { instanceId: StableId; pinName: string };
  /**
   * A generated body's transistor the operating point starts off from
   * (SPICE `off`, Spectre `region=off`): a latch, as a thyristor's pair,
   * then rests off until triggered.
   */
  initiallyOff?: true;
}

/** A model card used by a Cell. */
export interface DesignNetlistModel {
  name: string;
  /** An isolated stand-in exported once for the whole netlist. By default the card is Cell-local. */
  scope?: "global";
  /** The SPICE model type, such as `SW`. */
  type: string;
  parameters: DesignNetlistParameter[];
  /**
   * The name is the one a binding gives, such as the generic diode's `DIODE`:
   * the card only stands in while nothing else defines it, so the name stays
   * the author's to change. The ideal switch's name is the netlist's own.
   */
  authoredName?: true;
}

export interface DesignNetlistCell {
  /** Compiler-owned model bodies are never editable Canvas Documents. */
  origin?: "generated-model";
  id: StableId;
  name: string;
  /**
   * The generated model a generated-model Cell is, when written under
   * another name: one of the author's definitions takes its own (#1928).
   */
  body?: string;
  ports: Array<{ id: StableId; name: string; netName: string }>;
  nets: Array<{
    id: StableId;
    name: string;
    scope: "local" | "global";
  }>;
  instances: DesignNetlistInstance[];
  /** Ordered definition defaults retained without conflating absence and "". */
  formalParameters?: DesignNetlistFormalParameter[];
  /** Model cards only this Cell's own instances use, such as the ideal switch
   * and the generic diode and BJTs. */
  models?: DesignNetlistModel[];
  /**
   * The imported cards the source's subcircuit holds for models this Cell's
   * instances call, each as the output dialect writes it (`addCellModelCards`).
   */
  sourceModels?: { name: string; card: string }[];
  /** The `.func` cards the source's subcircuit holds that this Cell calls. */
  sourceFunctions?: string[];
  /** Mutual inductances between this Cell's own inductors, after its cards. */
  couplings?: DesignNetlistCoupling[];
}

/**
 * Two of a Cell's inductor cards coupled by k. Each card is written from its
 * dotted node, which is how `K` reads polarity; an inductor whose dot another
 * coupling already fixed the other way gives this one `polarity: -1`.
 */
export interface DesignNetlistCoupling {
  id: StableId;
  /** The printed element name, allocated with the dialect's references. */
  reference: string;
  inductorIds: [StableId, StableId];
  /** Authored SPICE value text. */
  k: string;
  polarity: 1 | -1;
}

/** Referenced external interfaces deliberately do not produce an empty body. */
export interface DesignNetlistExternalMaster {
  id: StableId;
  /** Explicit Project-owned models cannot acquire reviewed semantics by spelling. */
  implementationKind?: "source" | "placeholder";
  name: string;
  terminals: Array<{
    id: StableId;
    name: string;
    direction: "input" | "output" | "inout" | "passive";
    /** A bus terminal's members, one call node each, in order. */
    members?: Array<{ id: StableId; name: string }>;
  }>;
  formalParameters: DesignNetlistFormalParameter[];
}

/**
 * A subcircuit the netlist defines itself because a drawn device means it: a
 * T-coil or transformer written as its coupled windings. Each is printed once
 * per file, ahead of the Cells that call it.
 */
export interface DesignNetlistMagneticSubcircuit {
  kind: "magnetic";
  name: string;
  ports: string[];
  /** Every parameter with its library default; each call passes its own. */
  formalParameters: Array<{ name: string; defaultValue: string }>;
  /** Each winding runs from its dotted node, the one SPICE reads as the dot. */
  inductors: Array<{
    name: string;
    nodes: [string, string];
    parameter: string;
  }>;
  coupling: { name: string; inductors: [string, string]; parameter: string };
  capacitors: Array<{
    name: string;
    nodes: [string, string];
    parameter: string;
  }>;
}

export interface DesignNetlistIR {
  topCellId: StableId;
  cells: DesignNetlistCell[];
  externalMasters?: DesignNetlistExternalMaster[];
  /** One compiler-owned definition inventory, transported unchanged to every backend. */
  generatedDefinitions?: DesignNetlistGeneratedDefinition[];
  globals: string[];
}

export type DesignNetlistGeneratedDefinition =
  | DesignNetlistMagneticSubcircuit
  | {
      kind: "behavioral";
      /** The name this netlist writes it under. */
      name: string;
      /**
       * The generated body it prints, when written under another name: one
       * of the author's definitions takes the body's own (#1928).
       */
      body?: string;
      /**
       * Its ports in the order this netlist prints them, when that is not the
       * definition's own; only `withBodyPortOrder` sets it.
       */
      ports?: readonly string[];
    };

export type NetlistDiagnosticSeverity = "error" | "warning" | "info";

export interface NetlistDiagnostic {
  code: string;
  severity: NetlistDiagnosticSeverity;
  /** Layout guidance can accompany an electrically valid device call. */
  gateEligible?: false;
  documentId: StableId;
  objectIds: StableId[];
  /** Canonical evidence for the preflight and other consumers to navigate. */
  primary: ObjectLocator;
  parameter?: string;
  message: string;
}

export interface DesignNetlistAnalysisResult {
  ir: DesignNetlistIR | null;
  diagnostics: NetlistDiagnostic[];
}
