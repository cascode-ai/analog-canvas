import { describe, expect, it } from "vitest";
import { netlistRunWarnings } from "./netlist-warnings.js";

describe("the netlist findings a run shows", () => {
  it("leaves generated names, conventional body supplies and a renamed ground pin to the netlist review", () => {
    expect(
      netlistRunWarnings([
        {
          code: "GENERATED_NET_NAME",
          message: "Unnamed logical Net exports as net0",
        },
        {
          code: "MOS_BODY_DEFAULT_SUPPLY",
          message: "MP's body has no Net and takes the conventional VDD",
        },
        {
          code: "GROUND_PIN_RENAMED",
          message: "Ground's pin is named GND: VSS is another Net here",
        },
        {
          code: "MOS_BODY_OTHER_SUPPLY",
          message: "M1's body follows the Cell's PMOS default VDDL",
        },
        {
          code: "PDK_SUBSTRATE_TERMINAL",
          message:
            "XQ1's substrate terminal S is on net1, not ground or the lowest supply",
        },
      ]),
    ).toEqual([
      "M1's body follows the Cell's PMOS default VDDL",
      "XQ1's substrate terminal S is on net1, not ground or the lowest supply",
    ]);
  });
});
