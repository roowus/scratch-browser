// Build scratch/browser into an .sb3 with goboscript. No post-build patching is needed:
// the upstream cloud variable is called `ev` (not `in`, which is a goboscript keyword).
//
// `--stage WxH` (or the `stage` option) builds a HIGHER-RESOLUTION variant: the stage size is baked into the build
// (goboscript.toml stage_width/stage_height + the STAGE_W / STAGE_H / FULL_W tunables in main.gs), so a true
// resolution increase is a different BUILD, not a live setting (docs/project-ui.md). The substitution copies the
// project to a temp dir and rewrites exactly those numbers; everything else (the bar layout, the font, the menu)
// is stage-size independent in principle and simply keeps its 960-space pixel positions.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
export const projectDir = path.resolve(here, '../../scratch/browser');

/** Copy the project into a temp dir with the stage tunables rewritten to W x H. Returns the dir. */
function stageVariant(W, H) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `browser-${W}x${H}-`));
  fs.cpSync(projectDir, dir, { recursive: true });
  const sub = (file, pairs) => {
    let s = fs.readFileSync(path.join(dir, file), 'utf8');
    for (const [from, to] of pairs) {
      if (!s.includes(from)) throw new Error(`--stage: could not find ${JSON.stringify(from)} in ${file}`);
      s = s.replaceAll(from, to);
    }
    fs.writeFileSync(path.join(dir, file), s);
  };
  sub('goboscript.toml', [[`stage_width = 960`, `stage_width = ${W}`], [`stage_height = 720`, `stage_height = ${H}`]]);
  sub('main.gs', [
    ['STAGE_W = 960;', `STAGE_W = ${W};`],
    ['STAGE_H = 720;', `STAGE_H = ${H};`],
    ['FULL_W = 960;', `FULL_W = ${W};`],
  ]);
  return dir;
}

export function buildBrowserProject({ out, projectDirOverride, stage } = {}) {
  let dir = projectDirOverride ?? projectDir;
  if (stage) {
    const m = /^(\d{2,5})x(\d{2,5})$/.exec(String(stage));
    if (!m) throw new Error(`--stage wants WxH (e.g. 1280x960), got ${JSON.stringify(stage)}`);
    dir = stageVariant(Number(m[1]), Number(m[2]));
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-build-'));
  const built = path.join(tmp, 'browser.sb3');
  execFileSync(process.env.GOBOSCRIPT ?? 'goboscript', ['build', '-i', dir, '-o', built], { stdio: 'pipe' });
  const sb3 = fs.readFileSync(built);
  fs.rmSync(tmp, { recursive: true, force: true });
  if (dir !== projectDir) fs.rmSync(dir, { recursive: true, force: true });
  if (out) fs.writeFileSync(out, sb3);
  return sb3;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const stageArg = process.argv.find((a) => a.startsWith('--stage='));
  const rest = process.argv.slice(2).filter((a) => !a.startsWith('--stage='));
  const out = rest[0] ?? path.join(projectDir, 'browser.sb3');
  buildBrowserProject({ out, stage: stageArg?.split('=')[1] });
  console.log('built', out, stageArg ?? '');
}
