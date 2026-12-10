import { expect, it, vi } from "vitest";
import { prepareFolderExecutionInput } from "@icm/simulation-service";
import { sg13g2Project } from "../../../../../../packages/simulation-service/test-support/sg13g2-project";
import { createBrowserNgspiceExecutor } from "./browser-ngspice-executor";
import { BROWSER_SG13G2_PROFILE } from "./browser-ngspice-environment";

vi.mock("./sg13g2-osdi-assets", async (load) => {
  const { sg13g2OsdiUrls } =
    await load<typeof import("./sg13g2-osdi-assets")>();
  return {
    sg13g2OsdiUrls: Object.fromEntries(
      Object.entries(sg13g2OsdiUrls).filter(
        ([path]) => !path.endsWith("/psp103.osdi"),
      ),
    ),
  };
});

it("refuses preparation with the missing SG13G2 startup module and its consuming device", async () => {
  const executor = createBrowserNgspiceExecutor();
  const caps = await executor.capabilities(BROWSER_SG13G2_PROFILE.id);
  expect(caps.profiles[0]?.modelRuntime?.osdi).toMatchObject({
    required: expect.arrayContaining(["osdi/psp103.osdi"]),
    available: expect.not.arrayContaining(["osdi/psp103.osdi"]),
  });
  const { project, folder } = sg13g2Project();
  const prepared = await prepareFolderExecutionInput(project, folder, caps);
  expect(prepared).toMatchObject({
    ok: false,
    error: {
      diagnostics: expect.arrayContaining([
        expect.objectContaining({
          code: "SIMULATION_OSDI_UNAVAILABLE",
          message: expect.stringContaining("osdi/psp103.osdi"),
          primary: expect.objectContaining({
            kind: "instance",
            objectId: "MN",
          }),
        }),
      ]),
    },
  });
});
