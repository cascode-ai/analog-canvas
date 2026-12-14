/** Module inventory used by discovery and mounted by the SG13G2 Worker. */
export const sg13g2OsdiUrls = import.meta.glob<string>(
  "../../../../../../packages/devices/src/processes/installed/models/sg13g2/osdi/*.osdi",
  {
    query: "?url",
    import: "default",
    eager: true,
  },
);
