import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { OfficeFile } from './app.ts';

/** The office app (M6): its own files, by URL path. */
const OWN: Record<string, [string, string]> = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/office.css': ['office.css', 'text/css; charset=utf-8'],
  '/office.js': ['office.js', 'text/javascript; charset=utf-8'],
  '/office-state.js': ['office-state.js', 'text/javascript; charset=utf-8'],
  '/api.js': ['api.js', 'text/javascript; charset=utf-8'],
};
/** Three.js, served from the installed package so the office needs no CDN (local-first). */
const VENDOR: Record<string, [string, string]> = {
  '/vendor/three.min.js': ['build/three.min.js', 'text/javascript; charset=utf-8'],
  '/vendor/OrbitControls.js': ['examples/js/controls/OrbitControls.js', 'text/javascript; charset=utf-8'],
};

export const DEFAULT_OFFICE_DIR = fileURLToPath(new URL('../../office', import.meta.url));

/** Reads every office file once, at boot. A missing file is an install error, so this throws. */
export function loadOfficeFiles(officeDir: string = DEFAULT_OFFICE_DIR): Map<string, OfficeFile> {
  // "three" resolves to build/three.module.js; the package root is two levels up.
  const threeDir = dirname(dirname(fileURLToPath(import.meta.resolve('three'))));
  const files = new Map<string, OfficeFile>();
  for (const [path, [file, type]] of Object.entries(OWN)) files.set(path, { body: readFileSync(join(officeDir, file)), type });
  for (const [path, [file, type]] of Object.entries(VENDOR)) files.set(path, { body: readFileSync(join(threeDir, file)), type });
  return files;
}
