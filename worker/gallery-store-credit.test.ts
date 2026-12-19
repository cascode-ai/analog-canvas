import { expect, it } from "vitest";
import { environment, makerOf, submitOne } from "./gallery.test-support";
import {
  cardCredits,
  circuitTree,
  contributorActors,
  contributorCountsByActor,
  ownedWorks,
  portfolioWorks,
  previewCounts,
  technicalCredit,
} from "./gallery-store-credit";

it("reads attribution and lineage from cards without walking Project and SVG payloads", async () => {
  const env = environment();
  const id = await submitOne(env, "Bounded credit", {
    cookie: await makerOf(env),
  });
  const { galleryQueries, gallerySql: sql } = env;
  galleryQueries.length = 0;
  cardCredits(sql, [id]);
  circuitTree(sql, id);
  contributorActors(sql, ["actor"]);
  contributorCountsByActor(sql, true);
  ownedWorks(sql, "actor");
  previewCounts(sql, "actor", true);
  portfolioWorks(sql, "actor");
  technicalCredit(sql, "actor");
  const plans = galleryQueries.slice().map((query) =>
    sql
      .exec<{ detail: string }>(
        "EXPLAIN QUERY PLAN " + query,
        ...Array(query.match(/\?/g)?.length ?? 0).fill(""),
      )
      .toArray()
      .map((row) => row.detail),
  );
  const reads = plans.flat().filter((step) => /^(SCAN|SEARCH) e /.test(step));
  expect(reads.length).toBeGreaterThan(10);
  expect(reads.filter((step) => !step.includes("COVERING INDEX"))).toEqual([]);
  for (const plan of plans) {
    for (const step of plan.filter((line) =>
      /^(SCAN|SEARCH) legacy /.test(line),
    ))
      expect(step).toContain("SEARCH legacy USING PRIMARY KEY (id=?)");
    // A source pair must not result in a nested scan of all originals.
    expect(
      plan.filter((line) => line.startsWith("SCAN e ")).length,
    ).toBeLessThanOrEqual(1);
  }
  expect(plans[0]).toContainEqual(
    expect.stringMatching(/^SEARCH e USING COVERING INDEX .*\(id=/),
  );
});
