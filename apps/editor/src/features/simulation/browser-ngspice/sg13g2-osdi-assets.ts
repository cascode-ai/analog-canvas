/** Module inventory used by discovery and mounted by the SG13G2 Worker. */
export const sg13g2OsdiUrls = import.meta.glob<string>("./sg13g2/osdi/*.osdi", {
  query: "?url",
  import: "default",
  eager: true,
});
