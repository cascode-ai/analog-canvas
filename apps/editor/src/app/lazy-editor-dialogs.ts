import type { ComponentProps } from "react";

import { lazyChunk } from "../components/chunk-load-fallback";

export const LazyCellManagerDialog = lazyChunk("dialog", () =>
  import("../features/hierarchy/cell-manager-dialog").then((module) => ({
    default: module.CellManagerDialog,
  })),
);

export const LazyCellPropertiesDialog = lazyChunk("dialog", () =>
  import("../features/hierarchy/cell-properties-dialog").then((module) => ({
    default: module.CellPropertiesDialog,
  })),
);

export const LazyCellSymbolAuthoringDialog = lazyChunk("dialog", () =>
  import("../features/hierarchy/cell-symbol-authoring-dialog").then(
    (module) => ({
      default: module.CellSymbolAuthoringDialog,
    }),
  ),
);

export const LazyImportCellDialog = lazyChunk("dialog", () =>
  import("../features/hierarchy/import-cell-dialog").then((module) => ({
    default: module.ImportCellDialog,
  })),
);

export const LazyCellInterfaceConfirmationDialog = lazyChunk("dialog", () =>
  import("../features/hierarchy/cell-interface-confirmation").then(
    (module) => ({
      default: module.CellInterfaceConfirmationDialog,
    }),
  ),
);

export const LazyProjectShelf = import.meta.env?.ICM_DESKTOP
  ? (
      _props: ComponentProps<
        typeof import("../features/editor-shell/project-shelf").ProjectShelf
      >,
    ) => null
  : lazyChunk("inline", () =>
      import("../features/editor-shell/project-shelf").then((module) => ({
        default: module.ProjectShelf,
      })),
    );

export const LazySpiceSimulationSurface = import.meta.env?.ICM_DESKTOP
  ? (
      _props: ComponentProps<
        typeof import("../features/simulation/spice-simulation-surface").SpiceSimulationSurface
      >,
    ) => null
  : lazyChunk("inline", () =>
      import("../features/simulation/spice-simulation-surface").then(
        (module) => ({
          default: module.SpiceSimulationSurface,
        }),
      ),
    );

export const LazyNetlistPreflightDialog = lazyChunk("dialog", () =>
  import("../features/netlist-export/netlist-preflight-dialog").then(
    (module) => ({ default: module.NetlistPreflightDialog }),
  ),
);

export const LazyPublishGalleryDialog = import.meta.env?.ICM_DESKTOP
  ? (
      _props: ComponentProps<
        typeof import("../features/editor-shell/publish-gallery-dialog").PublishGalleryDialog
      >,
    ) => null
  : lazyChunk("dialog", () =>
      import("../features/editor-shell/publish-gallery-dialog").then(
        (module) => ({
          default: module.PublishGalleryDialog,
        }),
      ),
    );

export const LazyVersionHistoryDialog = import.meta.env?.ICM_DESKTOP
  ? (
      _props: ComponentProps<
        typeof import("../components/version-history-dialog").VersionHistoryDialog
      >,
    ) => null
  : lazyChunk("dialog", () =>
      import("../components/version-history-dialog").then((module) => ({
        default: module.VersionHistoryDialog,
      })),
    );

export const LazyReplaceGuardDialog = lazyChunk("dialog", () =>
  import("../components/replace-guard-dialog").then((module) => ({
    default: module.ReplaceGuardDialog,
  })),
);

export const LazySaveSignInDialog = lazyChunk("dialog", () =>
  import("../components/cloud-save-sign-in").then((module) => ({
    default: module.SaveSignInDialog,
  })),
);

export const LazySaveConflictDialog = lazyChunk("dialog", () =>
  import("../components/cloud-save-sign-in").then((module) => ({
    default: module.SaveConflictDialog,
  })),
);

export const LazyRecentRecoveryDialog = lazyChunk("dialog", () =>
  import("../components/recent-recovery-dialog").then((module) => ({
    default: module.RecentRecoveryDialog,
  })),
);

export const LazyProjectSearchDialog = lazyChunk("dialog", () =>
  import("../features/search/project-search-dialog").then((module) => ({
    default: module.ProjectSearchDialog,
  })),
);

export const LazyInstanceGroupProperties = lazyChunk("dialog", () =>
  import("../features/instance-groups/instance-group-properties").then(
    (module) => ({
      default: module.InstanceGroupProperties,
    }),
  ),
);

export const LazyInstanceArrayCreation = lazyChunk("dialog", () =>
  import("../features/instance-groups/instance-group-properties").then(
    (module) => ({
      default: module.InstanceArrayCreation,
    }),
  ),
);

export const LazyInsertComponentDialog = lazyChunk("dialog", () =>
  import("../features/component-insert/insert-component-dialog").then(
    (module) => ({ default: module.InsertComponentDialog }),
  ),
);

export const LazyConnectAgentPanel = import.meta.env?.ICM_DESKTOP
  ? (
      _props: ComponentProps<
        typeof import("../agent/connect-agent-panel").ConnectAgentPanel
      >,
    ) => null
  : lazyChunk("dialog", () =>
      import("../agent/connect-agent-panel").then((module) => ({
        default: module.ConnectAgentPanel,
      })),
    );

// Properties sections load with the first selection that shows them. A tab
// that outlived a deploy found the chunk gone, and the whole editor fell to
// its crash screen when a paste selected the new part.
export const LazyComponentPropertyCodeEditor = lazyChunk("inline", () =>
  import("../features/properties/property-editors").then((module) => ({
    default: module.ComponentPropertyCodeEditor,
  })),
);

export const LazyAnnotationColorProperties = lazyChunk("inline", () =>
  import("../features/properties/property-editors").then((module) => ({
    default: module.AnnotationColorProperties,
  })),
);

export const LazyDraftingPropertiesPanel = lazyChunk("inline", () =>
  import("../features/properties/property-editors").then((module) => ({
    default: module.DraftingPropertiesPanel,
  })),
);

export const LazyDocumentSettingsSection = lazyChunk("inline", () =>
  import("../features/properties/property-editors").then((module) => ({
    default: module.DocumentSettingsSection,
  })),
);

export const LazyExamplesPanel = import.meta.env?.ICM_DESKTOP
  ? (
      _props: ComponentProps<
        typeof import("../features/editor-shell/examples-panel").ExamplesPanel
      >,
    ) => null
  : lazyChunk("inline", () =>
      import("../features/editor-shell/examples-panel").then((module) => ({
        default: module.ExamplesPanel,
      })),
    );

const loadComponentDefinitionEditor = () =>
  import("../features/user-components/component-definition-editor");

/** Warm authoring only after the user opens its Library; failures retain the scoped lazy fallback. */
export function preloadComponentDefinitionEditor() {
  void loadComponentDefinitionEditor().catch(() => undefined);
}

export const LazyAgentPropertiesSection = import.meta.env?.ICM_DESKTOP
  ? (
      _props: ComponentProps<
        typeof import("../agent/connect-agent-panel").AgentPropertiesSection
      >,
    ) => null
  : lazyChunk("inline", () =>
      import("../agent/connect-agent-panel").then((module) => ({
        default: module.AgentPropertiesSection,
      })),
    );

/** Community polling is absent when no community surface is mounted. */
export const LazyGalleryPublishedNotice = import.meta.env?.ICM_DESKTOP
  ? (
      _props: ComponentProps<
        typeof import("../features/editor-shell/gallery-published-notice").GalleryPublishedNotice
      >,
    ) => null
  : lazyChunk("inline", () =>
      import("../features/editor-shell/gallery-published-notice").then(
        (module) => ({
          default: module.GalleryPublishedNotice,
        }),
      ),
    );

export const LazyGalleryTopologyTaskNotice = import.meta.env?.ICM_DESKTOP
  ? (
      _props: ComponentProps<
        typeof import("../features/editor-shell/gallery-topology-task-notice").GalleryTopologyTaskNotice
      >,
    ) => null
  : lazyChunk("inline", () =>
      import("../features/editor-shell/gallery-topology-task-notice").then(
        (module) => ({
          default: module.GalleryTopologyTaskNotice,
        }),
      ),
    );
