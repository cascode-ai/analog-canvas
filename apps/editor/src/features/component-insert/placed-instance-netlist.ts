import type { InstanceNetlistData } from "@icm/model";

import { initialInstanceNetlist } from "../netlist-export/netlist-authoring";
import {
  initialComponentParameterValues,
  type PlacementProjectContext,
} from "./component-parameters";

/**
 * The netlist record a newly placed part carries: supplied parameters,
 * placement defaults and the model selected by the current Process. The
 * library, shapes panel and Agent share this path.
 */
export function placedInstanceNetlist(
  symbolId: string,
  parameters: Readonly<Record<string, string>>,
  modelTarget?: string,
  project?: PlacementProjectContext,
): InstanceNetlistData | undefined {
  return initialInstanceNetlist(
    symbolId,
    { ...initialComponentParameterValues(symbolId, project), ...parameters },
    modelTarget,
  );
}
