import { execFileSync } from "node:child_process";
import { lstatSync, mkdirSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

function directory(path) {
  const exists = lstatSync(path, { throwIfNoEntry: false });
  if (!exists) {
    mkdirSync(path, { mode: 0o700 });
    return true;
  }
  if (!exists.isDirectory() || exists.isSymbolicLink())
    throw new Error("Gallery output requires a local directory without links.");
  return false;
}

function windowsPrivacy(path, created) {
  const script = [
    "$ErrorActionPreference = 'Stop'",
    "$target = $env:ICM_GALLERY_PRIVATE_OUTPUT",
    "$user = [System.Security.Principal.WindowsIdentity]::GetCurrent().User",
    "$trusted = @($user.Value, 'S-1-5-18', 'S-1-5-32-544')",
    "$acl = [System.IO.Directory]::GetAccessControl($target)",
    "if ($env:ICM_GALLERY_NEW_DIRECTORY -eq 'yes') {",
    "  $grant = '*' + $user.Value + ':(OI)(CI)F'",
    "  & icacls.exe $target /inheritance:r /grant:r $grant | Out-Null",
    "  if ($LASTEXITCODE -ne 0) { throw 'Could not restrict the Gallery output directory.' }",
    "  $acl = [System.IO.Directory]::GetAccessControl($target)",
    "}",
    "$exposed = @($acl.Access | Where-Object { $_.AccessControlType -eq 'Allow' -and $_.IdentityReference.Translate([System.Security.Principal.SecurityIdentifier]).Value -notin $trusted })",
    "if ($exposed.Count) { throw 'Gallery output directory grants access to other users.' }",
  ].join("\n");
  execFileSync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", script],
    {
      env: {
        ...process.env,
        ICM_GALLERY_PRIVATE_OUTPUT: path,
        ICM_GALLERY_NEW_DIRECTORY: created ? "yes" : "no",
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
}

export function galleryOutputDirectory(root) {
  const plan = join(realpathSync(root), "plan");
  directory(plan);
  const output = join(plan, "gallery");
  const created = directory(output);
  if (process.platform === "win32") windowsPrivacy(output, created);
  else if (lstatSync(output).mode & 0o077)
    throw new Error(
      "Gallery output directory requires private 0700 permissions.",
    );
  return output;
}

/** Keep entry-level evidence inside the access-controlled directory. */
export function galleryOutputPath(output, path) {
  const target = resolve(path);
  const filename = relative(output, target);
  if (
    !filename ||
    isAbsolute(filename) ||
    filename === ".." ||
    filename.startsWith(".." + sep) ||
    filename.includes(sep)
  )
    throw new Error(
      "Write Gallery output to a file directly under ignored plan/gallery/.",
    );
  const existing = lstatSync(target, { throwIfNoEntry: false });
  if (
    existing &&
    (!existing.isFile() || existing.isSymbolicLink() || existing.nlink !== 1)
  )
    throw new Error("Gallery output cannot overwrite a link or a non-file.");
  return target;
}
