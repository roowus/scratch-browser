// Build scratch/browser into an .sb3 with goboscript. No post-build patching is needed:
// the upstream cloud variable is called `ev` (not `in`, which is a goboscript keyword).
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
export const projectDir = path.resolve(here, '../../scratch/browser');

export function buildBrowserProject({ out, projectDirOverride } = {}) {
  const dir = projectDirOverride ?? projectDir;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-build-'));
  const built = path.join(tmp, 'browser.sb3');
  execFileSync(process.env.GOBOSCRIPT ?? 'goboscript', ['build', '-i', dir, '-o', built], { stdio: 'pipe' });
  const sb3 = fs.readFileSync(built);
  fs.rmSync(tmp, { recursive: true, force: true });
  if (out) fs.writeFileSync(out, sb3);
  return sb3;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const out = process.argv[2] ?? path.join(projectDir, 'browser.sb3');
  buildBrowserProject({ out });
  console.log('built', out);
}
