import { describe, expect, it } from "vitest";
import { createEmptyProject } from "@icm/model";
import { serializeProject } from "@icm/project-protocol";
import {
  scanMyCircuitDuplicates,
  scanMyCircuitTopologyMatches,
} from "./my-circuit-duplicates";

function resistorPairProject(value = "1k", extraResistor = false) {
  const project = createEmptyProject("p", "Drawing");
  const document = project.documents[0]!;
  const ids = extraResistor ? ["R1", "R2", "R3"] : ["R1", "R2"];
  document.instances = ids.map((id) => ({
    id,
    reference: id,
    symbolId: "resistor",
    placement: null,
    netlist: {
      binding: { kind: "primitive" as const, deviceClass: "resistor" as const },
      parameters: { value },
    },
  }));
  document.nets = ["1", "2"].map((pinName) => ({
    id: pinName,
    terminals: document.instances.map(({ id }) => ({
      instanceId: id,
      pinName,
    })),
  }));
  return project;
}

const projectText = (value = "1k", extraResistor = false) =>
  serializeProject(resistorPairProject(value, extraResistor));

const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json" },
  });

describe("personal circuit duplicate scan (#2742)", () => {
  it("compares netlists across only the signed-in user's shelf and active published circuits without self-flagging linked copies", async () => {
    const urls: string[] = [];
    const fetchLike: typeof fetch = async (input, init) => {
      const url = new URL(String(input), "https://test.invalid");
      urls.push(url.pathname + url.search);
      expect(init?.credentials).toBe("same-origin");
      if (url.pathname === "/api/projects") {
        return json({
          projects: [
            {
              id: "p-linked",
              name: "Bandgap (saved)",
              updatedAt: "2026-12-10T10:00:00.000Z",
              revision: 2,
              schemaVersion: 58,
              galleryEntryId: "g-linked",
            },
            {
              id: "p-dup",
              name: "Divider copy",
              updatedAt: "2026-12-11T10:00:00.000Z",
              revision: 1,
              schemaVersion: 58,
            },
            {
              id: "p-unique",
              name: "Three-resistor load",
              updatedAt: "2026-12-12T10:00:00.000Z",
              revision: 3,
              schemaVersion: 58,
            },
          ],
        });
      }
      if (url.pathname === "/api/gallery/mine") {
        return json({
          entries: [
            {
              id: "g-linked",
              name: "Bandgap (published)",
              createdAt: "2026-12-10T09:00:00.000Z",
              previewRevision: "r1",
              status: "public",
              rejectReason: null,
            },
            {
              id: "g-unlinked-dup",
              name: "Old Divider",
              createdAt: "2026-12-09T09:00:00.000Z",
              previewRevision: "r2",
              status: "public",
              rejectReason: null,
            },
            {
              id: "g-recycled",
              name: "Withdrawn Divider",
              createdAt: "2026-12-08T09:00:00.000Z",
              previewRevision: "r1",
              status: "recycled",
              rejectReason: null,
            },
          ],
        });
      }
      if (url.pathname === "/api/projects/p-linked") {
        return json({
          project: {
            id: "p-linked",
            name: "Bandgap (saved)",
            updatedAt: "2026-12-10T10:00:00.000Z",
            revision: 2,
            schemaVersion: 58,
            galleryEntryId: "g-linked",
            projectText: projectText("4.7k"),
          },
        });
      }
      if (url.pathname === "/api/projects/p-dup") {
        return json({
          project: {
            id: "p-dup",
            name: "Divider copy",
            updatedAt: "2026-12-11T10:00:00.000Z",
            revision: 1,
            schemaVersion: 58,
            projectText: projectText("1000"),
          },
        });
      }
      if (url.pathname === "/api/projects/p-unique") {
        return json({
          project: {
            id: "p-unique",
            name: "Three-resistor load",
            updatedAt: "2026-12-12T10:00:00.000Z",
            revision: 3,
            schemaVersion: 58,
            projectText: projectText("1k", true),
          },
        });
      }
      if (url.pathname === "/api/gallery/g-unlinked-dup") {
        return json({
          status: "public",
          entry: { id: "g-unlinked-dup", previewRevision: "r2" },
          projectText: projectText("1k"),
        });
      }
      throw new Error(`Unexpected request: ${url.pathname}`);
    };

    const report = await scanMyCircuitDuplicates(() => {}, fetchLike);
    expect(report).toMatchObject({
      complete: true,
      scanned: 4,
      total: 4,
      comparable: 4,
      uncheckable: [],
    });
    // p-linked (4.7k) + g-linked are one logical circuit (not flagged),
    // g-recycled is skipped, while p-dup (1000) and g-unlinked-dup (1k) match.
    expect(report.groups.map((group) => group.map((item) => item.key))).toEqual(
      [["shelf:p-dup", "published:g-unlinked-dup"]],
    );
    expect(urls.some((path) => path.startsWith("/api/gallery?"))).toBe(false);
    expect(urls).not.toContain("/api/gallery/g-linked");
    expect(urls).not.toContain("/api/gallery/g-recycled");
  });

  it("reports sign-in requirement on 401 and notes mid-scan revision changes as uncheckable", async () => {
    const signedOut = await scanMyCircuitDuplicates(
      () => {},
      async () => json({ error: "unauthorized" }, 401),
    );
    expect(signedOut.complete).toBe(false);
    expect(signedOut.error).toContain("Sign in");

    const forbidden = await scanMyCircuitDuplicates(
      () => {},
      async () => json({ error: "forbidden" }, 403),
    );
    expect(forbidden.complete).toBe(false);
    expect(forbidden.error).toBe("Could not read your circuits (403)");

    const moved = await scanMyCircuitDuplicates(
      () => {},
      async (input) => {
        const path = new URL(String(input), "https://test.invalid").pathname;
        if (path === "/api/projects") {
          return json({
            projects: [
              {
                id: "p1",
                name: "Changed while scanning",
                updatedAt: "2026-12-10T10:00:00.000Z",
                revision: 1,
                schemaVersion: 58,
              },
            ],
          });
        }
        if (path === "/api/gallery/mine") return json({ entries: [] });
        return json({
          project: {
            id: "p1",
            name: "Changed while scanning",
            updatedAt: "2026-12-10T10:01:00.000Z",
            revision: 2,
            schemaVersion: 58,
            projectText: projectText("1k"),
          },
        });
      },
    );
    expect(moved.complete).toBe(true);
    expect(moved.comparable).toBe(0);
    expect(moved.uncheckable).toHaveLength(1);
    expect(moved.uncheckable[0]!.reason).toContain("changed during scanning");
  });

  it("honors AbortSignal cancellation", async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(
      scanMyCircuitDuplicates(() => {}, fetch, controller.signal),
    ).rejects.toThrow();
  });

  it("compares a live Cell against only the user's other circuits and excludes the circuit being edited", async () => {
    const current = resistorPairProject("1k");
    const report = await scanMyCircuitTopologyMatches(
      current,
      () => {},
      {
        excludeProjectId: "p-self",
        excludeGalleryEntryId: "g-self",
      },
      async (input, init) => {
        expect(init?.credentials).toBe("same-origin");
        const path = new URL(String(input), "https://test.invalid").pathname;
        if (path === "/api/projects") {
          return json({
            projects: [
              {
                id: "p-self",
                name: "Current draft",
                updatedAt: "2026-12-12T10:00:00.000Z",
                revision: 1,
                schemaVersion: 58,
                galleryEntryId: "g-self",
              },
              {
                id: "p-other-exact",
                name: "Earlier identical circuit",
                updatedAt: "2026-12-01T10:00:00.000Z",
                revision: 2,
                schemaVersion: 58,
              },
            ],
          });
        }
        if (path === "/api/gallery/mine") {
          return json({
            entries: [
              {
                id: "g-self",
                name: "Current published",
                createdAt: "2026-12-10T09:00:00.000Z",
                previewRevision: "r1",
                status: "public",
                rejectReason: null,
              },
              {
                id: "g-other-close",
                name: "Close 3-resistor variant",
                createdAt: "2026-12-02T09:00:00.000Z",
                previewRevision: "r1",
                status: "public",
                rejectReason: null,
              },
            ],
          });
        }
        if (path === "/api/projects/p-other-exact") {
          return json({
            project: {
              id: "p-other-exact",
              name: "Earlier identical circuit",
              updatedAt: "2026-12-01T10:00:00.000Z",
              revision: 2,
              schemaVersion: 58,
              projectText: projectText("1000"),
            },
          });
        }
        if (path === "/api/gallery/g-other-close") {
          return json({
            status: "public",
            entry: { id: "g-other-close", previewRevision: "r1" },
            projectText: projectText("1k", true),
          });
        }
        throw new Error(`Unexpected request: ${path}`);
      },
    );
    expect(report.complete).toBe(true);
    expect(report.scanned).toBe(2);
    expect(report.exactMatches).toBe(1);
    expect(report.matches[0]).toMatchObject({
      exact: true,
      entry: { key: "shelf:p-other-exact", name: "Earlier identical circuit" },
    });
  });
});
