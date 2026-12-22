import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const packageJson = JSON.parse(readFileSync(new URL('../package.json', import.meta.url)));
const tauri = JSON.parse(readFileSync(new URL('../src-tauri/tauri.conf.json', import.meta.url)));
const cargo = readFileSync(new URL('../src-tauri/Cargo.toml', import.meta.url), 'utf8');
const workflow = readFileSync(new URL('../.github/workflows/release.yml', import.meta.url), 'utf8');

assert.equal(packageJson.version, tauri.version, 'package.json and tauri.conf.json versions differ');
assert.match(cargo, /tauri\s*=\s*\{\s*version\s*=\s*"2\./, 'this release line must stay on Tauri 2');
assert.match(packageJson.dependencies['@tauri-apps/api'], /^\^2/, 'JS API must match Tauri 2');
assert.match(packageJson.devDependencies['@tauri-apps/cli'], /^\^2/, 'CLI must match Tauri 2');
assert.match(workflow, /pnpm\/action-setup@v4[\s\S]*version:\s*9\.15\.4/, 'release CI must use pnpm 9.15.4');
assert.match(workflow, /steps\.ver\.outputs\.version/, 'release CI must derive the app version from the tag');
console.log(`release line OK: pot-study ${packageJson.version}, Tauri 2, pnpm 9.15.4`);
