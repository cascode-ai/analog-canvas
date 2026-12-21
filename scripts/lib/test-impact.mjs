const testFile = /\.(?:test|spec)\.(?:[cm]?[jt]sx?|py)$/u;
const implementationFile = /\.(?:[cm]?[jt]sx?|py)$/u;

export function testPathKind(path) {
  const value = path.replaceAll("\\", "/");
  if (testFile.test(value) || value.startsWith("apps/editor/e2e/"))
    return "test";
  if (
    /^(?:apps|packages|worker|scripts|containers)\//u.test(value) &&
    implementationFile.test(value)
  ) {
    return "implementation";
  }
  return "other";
}

function parseDecision(value) {
  if (value === "tests-updated") return { valid: true, decision: value };
  const match = /^no-test-change(?:[ \t:—]+(.*))?$/u.exec(value);
  if (!match)
    return {
      valid: false,
      reason: `"${value}" is neither "tests-updated" alone nor "no-test-change — <evidence>"`,
    };
  if (!/[\p{L}\p{N}]/u.test(match[1] ?? "")) {
    return {
      valid: false,
      reason: "no-test-change requires evidence on the same line",
    };
  }
  return { valid: true, decision: "no-test-change" };
}

/** Trailing metadata may span separate paragraphs, including co-author credits. */
export function readTestImpactTrailers(message) {
  const paragraphs = message.trimEnd().split(/\r?\n(?:[ \t]*\r?\n)+/u);
  const declarations = [];
  // A subject or an example embedded in prose cannot supply a decision.
  for (const paragraph of paragraphs.slice(1).reverse()) {
    const lines = paragraph.split(/\r?\n/u);
    if (
      !lines.every(
        (line) =>
          /^([\w-]+):[ \t]*\S/u.test(line) || line.startsWith("Test-Impact:"),
      )
    )
      break;
    for (const line of lines) {
      if (line.startsWith("Test-Impact:")) {
        declarations.push(
          parseDecision(line.slice("Test-Impact:".length).trim()),
        );
      }
    }
  }
  return declarations;
}

export function assessTestImpact(paths, declarations) {
  const kinds = new Set(paths.map(testPathKind));
  if (!declarations.length) {
    return kinds.has("implementation")
      ? {
          ok: false,
          message:
            "Implementation changes require one Test-Impact trailer on this commit.",
        }
      : { ok: true, message: "No implementation paths changed." };
  }
  if (declarations.length !== 1)
    return {
      ok: false,
      message: "Duplicate or conflicting Test-Impact trailers.",
    };
  const [declaration] = declarations;
  if (!declaration.valid)
    return {
      ok: false,
      message: `Invalid Test-Impact trailer (${declaration.reason}).`,
    };
  if (kinds.has("test")) {
    return declaration.decision === "tests-updated"
      ? { ok: true, message: "Tests updated." }
      : {
          ok: false,
          message: "Changed tests require Test-Impact: tests-updated.",
        };
  }
  return declaration.decision === "no-test-change"
    ? { ok: true, message: "No test change, evidence recorded." }
    : {
        ok: false,
        message:
          "Without changed tests, use Test-Impact: no-test-change — <evidence>.",
      };
}
