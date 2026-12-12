import { existsSync } from "node:fs";
import {
  formatScope,
  loadGateCatalog,
  planGitValidation,
  runGateCommand,
} from "./lib/validation-gates.mjs";
import { unitTestCommand } from "./lib/verify-pr-selection.mjs";

const args = process.argv.slice(2).filter((arg) => arg !== "--");
const plan = planGitValidation(args, await loadGateCatalog());
process.stdout.write(formatScope(plan));
const command = unitTestCommand(plan, plan.paths.filter(existsSync));
if (command)
  runGateCommand({ id: "affected-unit", command }, { base: plan.base });
else
  process.stdout.write(
    "No affected unit inputs; browser/environment obligations remain separate.\n",
  );
