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
import JSZip from '../package/node_modules/@turbowarp/jszip/lib/index.js';

const here = path.dirname(fileURLToPath(import.meta.url));
export const projectDir = path.resolve(here, '../../scratch/browser');

/**
 * goboscript deletes the DECLARATION of a variable that is never read, but leaves the blocks that
 * write it behind (seen for the cloud-var keep-alives `last_written` / `last_writtenk` and for
 * write-only flags like `sw_dirty` / `detail_manual`). The dangling field references make
 * Scratch's editor refuse to save ("project cannot save") even though the runtime works fine
 * (scratch-vm just auto-creates the variable on the first write). Reconcile: re-add every
 * referenced-but-missing variable/list, and fail loudly on anything else unresolved.
 */
async function reconcileReferences(sb3) {
  const zip = await JSZip.loadAsync(sb3);
  const entry = zip.file('project.json');
  if (!entry) throw new Error('sb3 has no project.json');
  // goboscript's project.json has trailing commas; parse it like TurboWarp's loader does.
  const proj = new Function(`return (${await entry.async('string')})`)();
  const stage = proj.targets.find((t) => t.isStage);
  let added = 0;
  // goboscript omits a variable's default value when its initialiser is the empty string (`var x = "";`
  // emits ["x"] where the schema wants [name, value]). The client tolerates the short form, but
  // scratch-parser rejects it and the projects API answers a save with 500. Normalize: every variable
  // is [name, value] (value defaults to "" -- the only case goboscript drops -- and the isCloud flag,
  // if present, is preserved), every list [name, items].
  for (const t of proj.targets) {
    for (const [vid, v] of Object.entries(t.variables ?? {})) {
      if (Array.isArray(v) && v.length >= 2) continue;
      const name = Array.isArray(v) ? v[0] : vid;
      const cloud = Array.isArray(v) && v.length > 2 ? v[2] : undefined;
      t.variables[vid] = cloud === undefined ? [name, ''] : [name, '', cloud];
    }
    for (const [lid, l] of Object.entries(t.lists ?? {})) {
      if (Array.isArray(l) && l.length >= 2 && Array.isArray(l[1])) continue;
      t.lists[lid] = [Array.isArray(l) ? l[0] : lid, []];
    }
  }
  for (const t of proj.targets) {
    t.variables ??= {};
    t.lists ??= {};
    for (const [bid, b] of Object.entries(t.blocks ?? {})) {
      if (!b || typeof b !== 'object') continue;
      const fields = Object.entries(b.fields ?? {});
      const inputs = Object.entries(b.inputs ?? {});
      for (const [fn, fv] of fields) {
        if (fn === 'VARIABLE' && !proj.targets.some((x) => x.variables?.[fv[0]])) {
          t.variables[fv[0]] = [fv[1], 0];
          added++;
        }
        if (fn === 'LIST' && !proj.targets.some((x) => x.lists?.[fv[0]])) {
          t.lists[fv[0]] = [fv[1], []];
          added++;
        }
      }
      for (const [, inp] of inputs) {
        if (!Array.isArray(inp) || !Array.isArray(inp[1])) continue;
        const v = inp[1];
        if (v[0] === 12 && !proj.targets.some((x) => x.variables?.[v[2]])) {
          t.variables[v[2]] = [v[1], 0];
          added++;
        }
        if (v[0] === 13 && !proj.targets.some((x) => x.lists?.[v[2]])) {
          t.lists[v[2]] = [v[1], []];
          added++;
        }
      }
    }
  }
  if (stage?.broadcasts) {
    // same class of problem: a broadcast field with no broadcast (never seen, but cheap to check)
    for (const t of proj.targets) {
      for (const [bid, b] of Object.entries(t.blocks ?? {})) {
        if (!b || typeof b !== 'object') continue;
        for (const [fn, fv] of Object.entries(b.fields ?? {})) {
          if (fn === 'BROADCAST_OPTION' && Array.isArray(fv) && !stage.broadcasts[fv[0]]) {
            throw new Error(`sb3 reconcile: block ${bid} references broadcast ${fv[0]} which does not exist`);
          }
        }
      }
    }
  }
  zip.file('project.json', JSON.stringify(proj));
  const out = await zip.generateAsync({ type: 'nodebuffer' });
  return { sb3: out, added };
}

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

export async function buildBrowserProject({ out, projectDirOverride, stage } = {}) {
  let dir = projectDirOverride ?? projectDir;
  if (stage) {
    const m = /^(\d{2,5})x(\d{2,5})$/.exec(String(stage));
    if (!m) throw new Error(`--stage wants WxH (e.g. 1280x960), got ${JSON.stringify(stage)}`);
    dir = stageVariant(Number(m[1]), Number(m[2]));
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-build-'));
  const built = path.join(tmp, 'browser.sb3');
  execFileSync(process.env.GOBOSCRIPT ?? 'goboscript', ['build', '-i', dir, '-o', built], { stdio: 'pipe' });
  const { sb3, added } = await reconcileReferences(fs.readFileSync(built));
  if (added) console.log(`sb3 reconcile: re-added ${added} variable(s)/list(s) goboscript dropped but blocks still reference`);
  fs.rmSync(tmp, { recursive: true, force: true });
  if (dir !== projectDir) fs.rmSync(dir, { recursive: true, force: true });
  if (out) fs.writeFileSync(out, sb3);
  return sb3;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const stageArg = process.argv.find((a) => a.startsWith('--stage='));
  const rest = process.argv.slice(2).filter((a) => !a.startsWith('--stage='));
  const out = rest[0] ?? path.join(projectDir, 'browser.sb3');
  await buildBrowserProject({ out, stage: stageArg?.split('=')[1] });
  console.log('built', out, stageArg ?? '');
}
