// versions: dependencies that tracked manifests declare with several versions.

import { readFileSync, realpathSync } from 'node:fs';
import { basename, join, relative } from 'node:path';
import { MAX_BUFFER, execFileAsync, getOrAdd, trackedFiles } from './common.mjs';

const LOCAL_RANGE = /^(workspace|file|link|portal|catalog):/;

function npmDependencies(text) {
  const manifest = JSON.parse(text);
  return ['dependencies', 'devDependencies', 'optionalDependencies']
    .flatMap((section) => Object.entries(manifest[section] ?? {}))
    .filter(([, version]) => typeof version === 'string' && !LOCAL_RANGE.test(version));
}

/** Read the packages of the workspace of one Cargo.toml. Cargo resolves inherited versions. */
async function cargoMetadata(manifest) {
  const { stdout } = await execFileAsync('cargo',
    ['metadata', '--no-deps', '--offline', '--format-version', '1', '--manifest-path', manifest],
    // Never install a toolchain that the repository pins.
    { maxBuffer: MAX_BUFFER, env: { ...process.env, RUSTUP_AUTO_INSTALL: '0' } });
  return JSON.parse(stdout);
}

export function cargoDependencies(pkg) {
  return pkg.dependencies.filter((dependency) => !dependency.path).map(({ name, req, source }) =>
    [name, source?.startsWith('git+') ? source : req]);
}

/** Find dependencies that tracked manifests declare with more than one version. */
export async function declaredVersions(directory, exclude = []) {
  const root = realpathSync(directory);
  const paths = await trackedFiles(root, exclude);
  const named = (name) => paths.filter((path) => basename(path) === name);
  const found = new Map();
  const errors = [];
  let manifests = 0;
  const add = (ecosystem, path, dependencies) => {
    manifests += 1;
    for (const [name, version] of dependencies) {
      const entry = getOrAdd(found, `${ecosystem} ${name}`,
        () => ({ ecosystem, name, versions: new Map() }));
      getOrAdd(entry.versions, version, () => new Set()).add(path);
    }
  };
  for (const path of named('package.json')) {
    try {
      add('npm', path, npmDependencies(readFileSync(join(root, path), 'utf8')));
    } catch (error) {
      errors.push({ path, error: error.message });
    }
  }
  const crates = new Set(named('Cargo.toml'));
  const covered = new Set();
  for (const path of crates) {
    if (covered.has(path)) continue;
    try {
      const { packages } = await cargoMetadata(join(root, path));
      covered.add(path); // A virtual workspace is not one of its packages.
      for (const pkg of packages) {
        const manifest = relative(root, pkg.manifest_path).replaceAll('\\', '/');
        if (!crates.has(manifest) || (covered.has(manifest) && manifest !== path)) continue;
        covered.add(manifest);
        add('cargo', manifest, cargoDependencies(pkg));
      }
    } catch (error) {
      errors.push({ path, error: (error.stderr || error.message).trim() });
    }
  }
  const duplicates = [...found.values()].filter((entry) => entry.versions.size > 1)
    .sort((a, b) => (`${a.ecosystem} ${a.name}` < `${b.ecosystem} ${b.name}` ? -1 : 1))
    .map(({ versions, ...entry }) => ({
      ...entry,
      versions: Object.fromEntries([...versions].sort(([a], [b]) => (a < b ? -1 : 1))
        .map(([version, users]) => [version, [...users].sort()])),
    }));
  return { manifests, duplicates, errors };
}
