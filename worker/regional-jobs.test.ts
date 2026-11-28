import { afterEach, describe, expect, it, vi } from "vitest";
import { accounts, transportOrigin } from "./regional-auth.test-support";
import {
  ORIGIN,
  ownerAccountOf,
  sqliteState,
  wiredProjectText,
} from "./gallery.test-support";
import { TopologyTaskDO, routeTopologyTaskRequest } from "./topology-task";

afterEach(() => vi.unstubAllGlobals());

async function pair(options: { legacy?: boolean } = {}) {
  const auth = accounts();
  const cookie = await ownerAccountOf(auth.source);
  const cnCookie = await auth.connect(cookie);
  const make = (region: "cn" | "overseas") => {
    const env = {
      ...(region === "cn" ? auth.resources : auth.source),
      RESOURCE_REGION: options.legacy ? "" : region,
      RESOURCE_ACTION_PEER: options.legacy
        ? ""
        : region === "cn"
          ? transportOrigin
          : "https://china.test",
    };
    let alarmPause: (() => Promise<void>) | undefined;
    const tasks = new Map<string, TopologyTaskDO>();
    const topology = {
      ...env,
      TOPOLOGY_TASK: {
        getByName: (name: string) => ({
          fetch: (input: string, init?: RequestInit) => {
            if (!tasks.has(name))
              tasks.set(
                name,
                new TopologyTaskDO(
                  {
                    storage: {
                      ...sqliteState().storage,
                      setAlarm: async () => {
                        await alarmPause?.();
                      },
                      deleteAlarm: async () => {},
                    },
                  },
                  env,
                ),
              );
            return tasks.get(name)!.fetch(new Request(input, init));
          },
        }),
      },
    };
    const route = async (request: Request) =>
      (await routeTopologyTaskRequest(request, topology)) ??
      new Response(null, { status: 404 });
    const call = (path: string, method = "GET", body?: unknown) =>
      route(
        new Request(ORIGIN + path, {
          method,
          headers: {
            origin: ORIGIN,
            cookie: region === "cn" ? cnCookie : cookie,
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        }),
      );
    return {
      env,
      route,
      call,
      enableRouting() {
        env.RESOURCE_REGION = region;
        topology.RESOURCE_REGION = region;
        env.RESOURCE_ACTION_PEER =
          region === "cn" ? transportOrigin : "https://china.test";
        topology.RESOURCE_ACTION_PEER = env.RESOURCE_ACTION_PEER;
      },
      removePeer() {
        env.RESOURCE_ACTION_PEER = "";
        topology.RESOURCE_ACTION_PEER = "";
      },
      pauseAdmission() {
        let release!: () => void,
          reached!: () => void,
          arrivals = 0;
        const gate = new Promise<void>((resolve) => {
          release = resolve;
        });
        const waiting = new Promise<void>((resolve) => {
          reached = resolve;
        });
        alarmPause = async () => {
          if (++arrivals === 1) reached();
          await gate;
        };
        return {
          waiting,
          release: () => {
            alarmPause = undefined;
            release();
          },
        };
      },
    };
  };
  const cn = make("cn"),
    overseas = make("overseas");
  let offline = false;
  vi.stubGlobal(
    "fetch",
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init),
        url = new URL(request.url);
      if (url.pathname.startsWith("/api/auth/"))
        return auth.source.authDurable.fetch(request);
      if (offline) throw new Error("Peer unreachable");
      return (url.origin === transportOrigin ? overseas : cn).route(request);
    },
  );
  return {
    cn,
    overseas,
    auth,
    cookie,
    offline: (value: boolean) => {
      offline = value;
    },
  };
}

describe("regional topology tasks", () => {
  it("fails closed when a regional deployment is missing its peer configuration", async () => {
    const { cn } = await pair();
    cn.removePeer();
    expect(
      (
        await cn.call("/api/topology-task", "POST", {
          id: "missing-peer-job",
          projectText: wiredProjectText(),
        })
      ).status,
    ).toBe(503);
  });
  it("keeps an established local topology task usable without a cross-border poll", async () => {
    const h = await pair();
    const id = "local-during-peer-outage";
    expect(
      (
        await h.cn.call("/api/topology-task", "POST", {
          id,
          projectText: wiredProjectText(),
        })
      ).status,
    ).toBe(200);
    h.offline(true);
    expect((await h.cn.call("/api/topology-task")).status).toBe(200);
    expect(
      (await h.cn.call("/api/topology-task?id=" + id, "DELETE")).status,
    ).toBe(200);
    expect((await h.overseas.call("/api/topology-task")).status).toBe(503);
  });
  it("preserves conflicting legacy topology jobs and still allows stopping either by ID", async () => {
    const { cn, overseas } = await pair({ legacy: true });
    const body = { projectText: wiredProjectText() };
    await cn.call("/api/topology-task", "POST", {
      ...body,
      id: "legacy-china-job",
    });
    await overseas.call("/api/topology-task", "POST", {
      ...body,
      id: "legacy-overseas-job",
    });
    cn.enableRouting();
    overseas.enableRouting();
    const conflict = await cn.call("/api/topology-task");
    expect(conflict.status).toBe(409);
    expect(
      (await conflict.json()).jobs
        .map((job: { id: string }) => job.id)
        .sort(),
    ).toEqual(["legacy-china-job", "legacy-overseas-job"]);
    expect(
      (
        await overseas.call(
          "/api/topology-task?id=legacy-china-job",
          "DELETE",
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await (
          await cn.call("/api/topology-task?id=legacy-overseas-job")
        ).json()
      ).job,
    ).toMatchObject({ id: "legacy-overseas-job", running: true });
  });
  it("keeps legacy tasks reachable and refuses new topology work during peer loss", async () => {
    const { cn, overseas, offline } = await pair({ legacy: true });
    const task = {
      id: "legacy-topology-job",
      projectText: wiredProjectText(),
    };
    expect((await cn.call("/api/topology-task", "POST", task)).status).toBe(
      200,
    );
    cn.enableRouting();
    overseas.enableRouting();
    expect(
      (await (await overseas.call("/api/topology-task")).json()).job.id,
    ).toBe(task.id);
    offline(true);
    expect(
      (
        await cn.call("/api/topology-task", "POST", {
          id: "offline-topology",
          projectText: wiredProjectText(),
        })
      ).status,
    ).toBe(503);
    offline(false);
    expect(
      (await (await cn.call("/api/topology-task")).json()).job?.id,
    ).toBe(task.id);
  });
  it("admits only one of concurrent topology starts for an account", async () => {
    const { cn, overseas } = await pair();
    const body = { projectText: wiredProjectText() };
    const results = await Promise.all([
      cn.call("/api/topology-task", "POST", {
        ...body,
        id: "concurrent-job-one",
      }),
      cn.call("/api/topology-task", "POST", {
        ...body,
        id: "concurrent-job-two",
      }),
      overseas.call("/api/topology-task", "POST", {
        ...body,
        id: "concurrent-job-three",
      }),
    ]);
    expect(results.map((response) => response.status).sort()).toEqual([
      200, 409, 409,
    ]);
  });
  it("does not replace an accepted topology snapshot while alarm storage is delayed", async () => {
    const { cn, overseas } = await pair();
    expect(
      (
        await cn.call("/api/topology-task", "POST", {
          id: "invalid-job-123",
          projectText: "invalid",
        })
      ).status,
    ).toBe(400);
    const delay = cn.pauseAdmission();
    const first = cn.call("/api/topology-task", "POST", {
      id: "delayed-job-one",
      projectText: wiredProjectText(),
    });
    const second = overseas.call("/api/topology-task", "POST", {
      id: "delayed-job-two",
      projectText: wiredProjectText(),
    });
    await delay.waiting;
    delay.release();
    expect(
      (await Promise.all([first, second]))
        .map((response) => response.status)
        .sort(),
    ).toEqual([200, 409]);
  });
  it("keeps the same account topology task across entries, including retry, cancellation and dismissal", async () => {
    const { cn, overseas } = await pair();
    const body = { id: "topology-job-123", projectText: wiredProjectText() };
    expect((await cn.call("/api/topology-task", "POST", body)).status).toBe(
      200,
    );
    const other = await overseas.call("/api/topology-task");
    expect((await other.json()).job?.id).toBe(body.id);
    const retry = await overseas.call("/api/topology-task", "POST", body);
    expect((await retry.json()).job.id).toBe(body.id);
    expect(
      (
        await overseas.call("/api/topology-task", "POST", {
          ...body,
          id: "another-task-123",
        })
      ).status,
    ).toBe(409);
    expect(
      (await overseas.call("/api/topology-task?id=" + body.id, "DELETE"))
        .status,
    ).toBe(200);
    expect(
      (await overseas.call("/api/topology-task?id=" + body.id, "PATCH")).status,
    ).toBe(200);
    expect(
      (await (await cn.call("/api/topology-task")).json()).job,
    ).toMatchObject({ id: body.id, running: false, dismissed: true });
  });
});
