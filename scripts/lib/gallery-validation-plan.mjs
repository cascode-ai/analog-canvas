// Select the affected drawing contracts. The census runner chooses the drawings.
const componentDefinition = /^packages\/components\/definitions\/[^/]+\.json$/u;
const projectReads =
  /^packages\/(?:project-protocol\/src\/(?:(?:load|version|schema-version-gates|compact-project-file|project-file-short-fields|file-format|previous-to-current|owned-project[^/]*)\.|transforms\/)|model\/src\/(?:schema(?:\/|\.)|validated-cells\.|project-snapshot\.)|devices\/src\/external-passive-endpoints\.)/u;
const galleryOpen =
  /^apps\/editor\/src\/(?:features\/editor-shell\/(?:gallery-import|gallery-example-commands)\.|document\/(?:project-import-normalization|document-controller|editor-session)\.|presentation\/razavi-presentation\.)/u;
const sharedPlacement =
  /^(?:apps\/editor\/src\/features\/(?:component-insert\/(?:placement-connectivity|placement-snap|use-component-placement)\.|clipboard\/(?:clipboard|project-copy|copy-(?:placement[^/]*|substrate|source-reads)|copied-net-label|paste-[^/]*)\.)|packages\/edit-engine\/src\/(?:project-copy-[^/]*|project-cell-(?:body-)?import|placement-project-draft|prepared-transaction|transaction(?:-preflight|-reviewed-size)?)\.)/u;
const electrical =
  /^(?:packages\/(?:derived\/src\/(?:connectivity|logical-net)[^/]*|edit-engine\/src\/(?:conductor-topology|transaction-connectivity[^/]*|transaction-instance-netlist|netlist-planning-projection)|model\/src\/(?:net-name|schema\/(?:instance|connectivity|project|netlist-settings)))\.)/u;
const symbols =
  /^packages\/(?:symbols\/src\/(?:builtins|resolver|project-components|hierarchical-block[^/]*|razavi-catalog|expanded-device-catalog)\.|components\/definitions\/)/u;
const transform =
  /^(?:apps\/editor\/src\/(?:features\/selection\/(?:[^/]*transform|use-selection-interaction)|interaction\/shortcut-orientation)|packages\/(?:derived\/src\/(?:instance-label-placement|transform[^/]*)|edit-engine\/src\/(?:drafting-transform|group-rigid-transform|instance-contact-transform|instance-label-rotation|routing-transform-planner|transaction-instance-transform)|model\/src\/orientation-reflect))\./u;

const copyTests = "apps/editor/src/features/clipboard/";
const focusedRules = [
  {
    check: "transform",
    rules: [
      [transform, "device and selection transformations"],
      [symbols, "built-in and project symbol geometry"],
    ],
    tests: [
      "packages/edit-engine/src/instance-transform-contract.test.ts",
      "packages/edit-engine/src/group-mirror.test.ts",
      "packages/derived/src/instance-label-placement.test.ts",
      "apps/editor/src/features/component-insert/vdd-power-label.test.ts",
    ],
  },
  {
    check: "copy",
    rules: [
      [sharedPlacement, "shared capture or placement"],
      [symbols, "copying changed device or Cell symbols"],
      [
        /^apps\/editor\/src\/(?:features\/(?:clipboard\/|selection\/use-selection-interaction\.)|agent\/(?:workspace-copy|browser-agent-project-host)\.)/u,
        "clipboard or Project copy",
      ],
      [
        /^packages\/project-protocol\/src\/project-copy\./u,
        "Project copy compatibility",
      ],
    ],
    tests: [
      copyTests + "representative-copy.test.ts",
      copyTests + "visual-clipboard.test.ts",
      copyTests + "copied-net-label.test.ts",
    ],
    extraTests: [
      [
        /bus|signal|cell|hierarch|project-copy/u,
        copyTests + "bus-copy.test.ts",
      ],
      [
        /substrate|bulk|supply|terminal|vdd|ground/u,
        copyTests + "substrate-copy.test.ts",
      ],
      [
        /coupl|magnetic|induct|tcoil/u,
        copyTests + "inductor-coupling-copy.test.ts",
      ],
    ],
  },
];

const censusRules = [
  {
    check: "load",
    rules: [[projectReads, "Project decoding or persisted schema"]],
  },
  {
    check: "netlist",
    rules: [
      [
        /^packages\/netlist\/src\/(?!simulation-)/u,
        "design netlist extraction or export",
      ],
      [
        /^packages\/devices\/src\/(?!parameter-display\.|geometry-units\.|reference\.)/u,
        "device bindings or netlist parameters",
      ],
      [symbols, "device or Cell interface"],
      [electrical, "electrical connectivity or saved netlist data"],
      [
        /^packages\/project-protocol\/src\/(?:(?:load|previous-to-current|project-file-short-fields|compact-project-file|owned-project[^/]*)\.|transforms\/(?:project|misdrawn-reviewed-binding|supply-pins|vocm-pin|explicit-equivalence|signal-flow-parameters|net-name-provenance|power-rail-terminals|reviewed-size)\.)/u,
        "migration of saved electrical data",
      ],
    ],
  },
  {
    check: "insert",
    rules: [
      [galleryOpen, "Gallery open or Project installation"],
      [sharedPlacement, "shared Gallery placement or commit"],
      [projectReads, "decoding the Gallery source Project"],
      [symbols, "resolving or placing saved symbols"],
      [electrical, "normalizing or committing connections"],
    ],
  },
];

/** A contributor can require full coverage for the affected contracts of a major change. */
export function planGalleryValidation(paths, { full = false } = {}) {
  const source = paths.filter(
    (path) =>
      !/\.(?:spec|test)\.[cm]?[jt]sx?$/u.test(path) &&
      // A locked package is checked at the device and application seams.
      // Actual changes to the readers and extractors still select the census.
      !/^packages\/(?:model\/src\/schema\/process-catalog|devices\/src\/processes\/catalog)\.generated\.ts$/u.test(
        path,
      ),
  );
  function affected(rules) {
    return rules.flatMap(([pattern, reason]) => {
      const matches = source.filter((path) => pattern.test(path));
      return matches.length ? [{ reason, paths: matches }] : [];
    });
  }
  const componentDefinitions = source.filter((path) =>
    componentDefinition.test(path),
  );
  const focused = focusedRules.flatMap(
    ({ check, rules, tests, extraTests = [] }) => {
      const reasons = affected(rules);
      if (!reasons.length) return [];
      const changed = [...new Set(reasons.flatMap((reason) => reason.paths))];
      return [
        {
          check,
          reasons,
          ...(check === "copy" && componentDefinitions.length
            ? { componentDefinitions }
            : {}),
          tests: [
            ...tests,
            ...extraTests
              .filter(([pattern]) => changed.some((path) => pattern.test(path)))
              .map(([, test]) => test),
          ],
        },
      ];
    },
  );
  const harness = source.filter((path) =>
    /^(?:apps\/editor\/census\/|scripts\/(?:gallery-census\.mjs|lib\/gallery-(?:census-(?:report|inputs)|private-output)\.mjs))/u.test(
      path,
    ),
  );
  const selected = censusRules.flatMap(({ check, rules }) => {
    const reasons = affected(rules);
    if (harness.length)
      reasons.push({
        reason: "census runner or measurement changed",
        paths: harness,
      });
    return reasons.length ? [{ check, reasons }] : [];
  });
  return {
    focused,
    census: selected.length
      ? {
          scope: full ? "full" : "representative",
          checks: selected.map(({ check }) => check),
          reasons: selected,
        }
      : null,
  };
}
