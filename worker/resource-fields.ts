type Policy = {
  local: string[];
  authority: string[];
  replicated: string[];
  defaults?: Record<string, string | number | null>;
};

export const resourceFields: Record<string, Policy> = {
  gallery_entries: {
    // A sender omits a column every row leaves at its default, so a reader
    // learns classification_json (#2756) before any region writes it.
    defaults: { open_circuit: null, classification_json: null },
    local: ["submitter_email", "submitter_provider"],
    authority: ["owner_user_id"],
    replicated: [
      "id",
      "name",
      "author",
      "description",
      "created_at",
      "schema_version",
      "status",
      "recycled_at",
      "project_text",
      "svg_text",
      "preview_revision",
      "preview_width",
      "preview_height",
      "pinned",
      "open_circuit",
      "public_simulation",
      "pinned_at",
      "highlighted",
      "verified",
      "hidden_readings",
      "curation_json",
      "reject_reason",
      "reviewed_at",
      "reviewed_by",
      "tags",
      "netlistable",
      "netlistable_version",
      "component_count",
      "component_count_version",
      "ai_generated",
      "parent_entry_id",
      "testbench_text",
      "simulation_check_json",
      "classification_json",
    ],
  },
  gallery_entry_versions: {
    defaults: { open_circuit: null },
    local: [],
    authority: [],
    replicated: [
      "id",
      "entry_id",
      "version_no",
      "name",
      "author",
      "description",
      "tags",
      "schema_version",
      "project_text",
      "svg_text",
      "created_at",
      "open_circuit",
      "public_simulation",
      "curation_json",
      "testbench_text",
    ],
  },
  dataset_comparisons: {
    local: [],
    authority: [],
    replicated: [
      "id",
      "verdict",
      "category",
      "detail",
      "reason",
      "families",
      "source_netlist",
      "figure_type",
      "figure_base64",
      "figure_revision",
      "updated_at",
    ],
  },
  entry_references: {
    local: [],
    authority: [],
    replicated: [
      "entry_id",
      "image_type",
      "image_base64",
      "revision",
      "uploader_id",
      "uploaded_at",
    ],
  },
  entry_fixes: {
    local: [],
    authority: [],
    replicated: [
      "id",
      "entry_id",
      "from_revision",
      "to_revision",
      "editor_id",
      "editor_name",
      "devices",
      "wires",
      "labels",
      "addressed",
      "created_at",
      "kind",
    ],
  },
  components: {
    local: [],
    authority: ["author_id"],
    replicated: [
      "id",
      "revision",
      "author",
      "status",
      "created_at",
      "updated_at",
      "name",
      "definition",
      "superseded_by",
    ],
  },
  component_lifecycle: {
    local: [],
    authority: [],
    replicated: [
      "component_id",
      "deleted_by",
      "previous_status",
      "actor",
      "action",
      "from_revision",
      "to_revision",
    ],
  },
  component_versions: {
    local: [],
    authority: [],
    replicated: [
      "component_id",
      "source_id",
      "revision",
      "name",
      "definition",
      "saved_at",
    ],
  },
  entry_reviews: {
    defaults: { inactive: 0, pass_round: 0, history: "[]" },
    local: [],
    authority: ["reviewer_id"],
    replicated: [
      "id",
      "entry_id",
      "preview_revision",
      "reviewer_name",
      "verdict",
      "flags",
      "note",
      "created_at",
      "resolved_at",
      "resolved_by",
      "marks",
      "visibility",
      "device",
      "inactive",
      "pass_round",
      "history",
    ],
  },
  entry_review_replies: {
    defaults: { inactive: 0, history: "[]" },
    local: [],
    authority: ["reviewer_id"],
    replicated: [
      "id",
      "review_id",
      "target_id",
      "reviewer_name",
      "note",
      "reference_revision",
      "created_at",
      "inactive",
      "history",
    ],
  },
  gallery_likes: {
    local: [],
    authority: ["user_id"],
    replicated: ["entry_id", "liked_at", "hearts"],
  },
};

export function sharedFields(table: string, columns: string[]) {
  const policy = resourceFields[table]!;
  const declared = [...policy.local, ...policy.authority, ...policy.replicated];
  if (
    new Set(declared).size !== declared.length ||
    columns.some((c) => !declared.includes(c))
  )
    throw new Error("Unclassified resource field in " + table);
  return columns.filter((c) => !policy.local.includes(c));
}

/** Project the selected rows and schema together before computing the digest. */
export function snapshotSchema(
  { name, key, shared }: { name: string; key: string; shared: string[] },
  records: Record<string, string | number | null>[],
) {
  // A v2 reader accepts a subset. Preserve keys even on tombstones.
  const columns = records.length ? [...shared] : key.split(":");
  const policy = resourceFields[name]!;
  for (const [field, value] of Object.entries(policy.defaults ?? {})) {
    if (!policy.replicated.includes(field) || key.split(":").includes(field))
      throw new Error("Invalid legacy default");
    if (!records.length || !records.every((row) => row[field] === value))
      continue;
    columns.splice(columns.indexOf(field), 1);
    for (const row of records) delete row[field];
  }
  return { name, key, columns };
}
