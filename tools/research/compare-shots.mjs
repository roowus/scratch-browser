#!/usr/bin/env node
// usage: node compare-shots.mjs a.png b.png  -> mean abs error / share of bad pixels between two stage screenshots
import sharp from 'sharp';
import { diffStats } from '../e2e/harness.mjs';
const [a, b] = await Promise.all(process.argv.slice(2, 4).map((f) => sharp(f).removeAlpha().raw().toBuffer({ resolveWithObject: true })));
if (a.info.width !== b.info.width || a.info.height !== b.info.height) throw new Error('size mismatch');
console.log(JSON.stringify(diffStats(a.data, b.data)));
