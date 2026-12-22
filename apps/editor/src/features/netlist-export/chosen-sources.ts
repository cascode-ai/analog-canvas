import {
  findSourceReference,
  localSourceReferences,
  type SpiceSourceInput,
} from "@icm/spice";

const ENTRY = /\.(?:cir|ckt|sp|spi|net|cdl|scs)$/iu;
const fileName = (path: string) => path.split("/").at(-1) ?? path;

/**
 * The netlists among the chosen files that may be the circuit, and how to
 * read one with what it includes. A folder can hold thousands of files, so
 * only netlists and the files they reach are read.
 */
export async function readChosenSources(files: readonly File[]): Promise<{
  entries: string[];
  inputsOf(entryPath: string): Promise<SpiceSourceInput[]>;
}> {
  const chosen = new Map(
    files.map((file) => [file.webkitRelativePath || file.name, file]),
  );
  const paths = [...chosen.keys()];
  const inputs = new Map<string, Promise<SpiceSourceInput>>();
  const input = (path: string) => {
    let read = inputs.get(path);
    if (!read) {
      read = chosen
        .get(path)!
        .arrayBuffer()
        .then((buffer) => ({ path, bytes: new Uint8Array(buffer) }));
      inputs.set(path, read);
    }
    return read;
  };
  /** The chosen files one names, those that share a name it cannot tell apart too. */
  const included = async (path: string): Promise<string[]> => {
    try {
      return localSourceReferences(await input(path), false).flatMap(
        (reference) => {
          const found = findSourceReference(path, reference.path, paths);
          return found.path ? [found.path] : found.sameName;
        },
      );
    } catch {
      // A file that cannot be read says so when it is imported.
      return [];
    }
  };
  const netlists = paths.filter(
    (path) => ENTRY.test(path) && !/(?:^|\/)\./u.test(path),
  );
  const nested = new Set<string>();
  for (const path of netlists)
    for (const other of await included(path))
      if (other !== path) nested.add(other);
  const roots = netlists.filter((path) => !nested.has(path));
  // Netlists that include one another leave none to prefer.
  const candidates = roots.length ? roots : netlists;
  const named = candidates.filter((path) =>
    /^circuit\.(?:spi|scs)$/iu.test(fileName(path)),
  );
  return {
    entries: named.length === 1 ? named : candidates,
    async inputsOf(entryPath) {
      const fromFolder = files.some((file) => file.webkitRelativePath);
      const reached = new Set([entryPath]);
      for (const path of reached)
        for (const other of await included(path)) reached.add(other);
      return Promise.all((fromFolder ? [...reached] : paths).map(input));
    },
  };
}
