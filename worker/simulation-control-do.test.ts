import { describe, expect, it } from "vitest";
import { SimulationControlDO } from "./simulation-control-do";

describe("dormant SimulationControlDO stub", () => {
  it("answers 410 hosted-simulation-retired and drains alarms without work", async () => {
    const control = new SimulationControlDO();
    const response = await control.fetch();
    expect(response.status).toBe(410);
    expect(await response.json()).toMatchObject({
      error: "hosted-simulation-retired",
    });
    await expect(control.alarm()).resolves.toBeUndefined();
  });
});
