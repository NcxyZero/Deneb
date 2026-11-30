// Versions of modules: plain MAJOR.MINOR.PATCH. A requirement "1.2.0" means "compatible with 1.2.0", as in Cargo and
// Wally: the same major version (for 0.x the same minor), at least that new. "=1.2.0" is exactly that one.

const VERSION = /^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/;

export function isVersion(text: unknown): text is string {
  return typeof text === "string" && VERSION.test(text);
}

function parts(version: string): [number, number, number] {
  const match = VERSION.exec(version);
  if (!match) throw new Error(`"${version}" is not a version (MAJOR.MINOR.PATCH)`);
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

export function compareVersions(left: string, right: string): number {
  const a = parts(left);
  const b = parts(right);
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
}

export function isRequirement(text: unknown): text is string {
  return typeof text === "string" && isVersion(text.startsWith("=") ? text.slice(1) : text);
}

export function satisfies(version: string, requirement: string): boolean {
  if (requirement.startsWith("=")) return version === requirement.slice(1);
  if (compareVersions(version, requirement) < 0) return false;
  const [major, minor, patch] = parts(version);
  const [wantedMajor, wantedMinor, wantedPatch] = parts(requirement);
  if (major !== wantedMajor) return false;
  if (major > 0) return true;
  return minor === wantedMinor && (minor > 0 || patch === wantedPatch);
}

// the newest version that satisfies every requirement
export function bestVersion(versions: Iterable<string>, requirements: readonly string[]): string | undefined {
  let best: string | undefined;
  for (const version of versions) {
    if (!requirements.every((requirement) => satisfies(version, requirement))) continue;
    if (best === undefined || compareVersions(version, best) > 0) best = version;
  }
  return best;
}
