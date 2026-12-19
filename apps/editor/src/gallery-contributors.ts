export const creditMetrics = [
  "circuits",
  "reuses",
  "fixes",
  "reviews",
] as const;
export type CreditMetric = (typeof creditMetrics)[number];
export const creditLabels = {
  circuits: ["Circuit", "Circuits"],
  reuses: ["Reuse", "Reuses"],
  fixes: ["Fix", "Fixes"],
  reviews: ["Review", "Reviews"],
} as const;
export function creditLabel(metric: CreditMetric, count: number) {
  return creditLabels[metric][count === 1 ? 0 : 1];
}
/** The latest records of each kind a profile lists; its counts cover all. */
export const profileRecordsShown = 100;
export const directoryGroups = ["people", "ai", "datasets"] as const;
export const contributorsPerPage = 25;
