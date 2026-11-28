/**
 * Build identity.
 *  - pipelineCommit: THE pipeline version, the commit it was built from (manifest.json). The RunPod worker and the
 *    Helper Agent log it at the start of every job; the server logs the commit its package.json pins. Compare those.
 *  - workerVersion: that commit plus a hash of the worker's files, for the server's footage stats.
 *  - appVersion: the server's own build (its git sha, or a hash of its sources).
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const IMPORT = /(?:^|\n)\s*(?:import|export)\s[^'"\n]*?from\s*['"](\.[^'"]+)['"]|import\(\s*['"](\.[^'"]+)['"]\s*\)|(?:^|\n)\s*import\s*['"](\.[^'"]+)['"]|new URL\(\s*['"](\.[^'"]+\.js)['"]\s*,\s*import\.meta\.url\s*\)/g;

/** First 10 hex of sha256 over the files (sorted by path): each path relative to `root`, then its bytes. */
export function hashFiles(files, root = ROOT) {
  const hash = createHash('sha256');
  for (const file of [...new Set(files)].sort()) {
    hash.update(path.relative(root, file).split(path.sep).join('/'));
    hash.update('\0');
    hash.update(fs.readFileSync(file));
    hash.update('\0');
  }
  return hash.digest('hex').slice(0, 10);
}

/** `entry` plus every relative .js file it imports, transitively. */
export function importedFiles(entry) {
  const seen = new Set();
  const visit = (file) => {
    if (seen.has(file)) return;
    seen.add(file);
    if (!file.endsWith('.js')) return;
    const text = fs.readFileSync(file, 'utf8');
    for (const match of text.matchAll(IMPORT)) {
      const spec = match[1] || match[2] || match[3] || match[4];
      const target = path.resolve(path.dirname(file), spec);
      if (fs.existsSync(target) && fs.statSync(target).isFile()) visit(target);
    }
  };
  visit(entry);
  return [...seen];
}

/**
 * The pipeline commit this copy was built from: manifest.json beside package.json, `{"pipeline": "<commit>"}`,
 * written by the build (worker/Dockerfile for RunPod, the Helper Agent's build/stage.mjs). Null when there is none
 * (a git checkout).
 */
export function pipelineCommit(root = ROOT) {
  const file = path.join(root, 'manifest.json');
  if (!fs.existsSync(file)) return null;
  return JSON.parse(fs.readFileSync(file, 'utf8')).pipeline || null;
}

/** `{version, commit}` for the worker under `root` (the repo root, /app in the image): the files' hash and the pipeline commit. */
export function workerVersion(root = ROOT) {
  // worker/handler.py is the cloud worker's entry (direct360-server); a checkout of the helper alone has none.
  const files = [path.join(root, 'worker/render.js'), path.join(root, 'worker/handler.py'), ...importedFiles(path.join(root, 'worker/render.js'))].filter((f) => fs.existsSync(f));
  return { version: hashFiles(files, root), commit: pipelineCommit(root) };
}

/** DIRECT360_APP_VERSION (git sha set at build), else a hash of index.js and every .js, .json and .html under src/, subfolders too. */
export function appVersion(root = ROOT, env = process.env) {
  if (env.DIRECT360_APP_VERSION) return String(env.DIRECT360_APP_VERSION).trim();
  const files = fs.readdirSync(path.join(root, 'src'), { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile() && /\.(js|json|html)$/.test(e.name))
    .map((e) => path.join(e.parentPath ?? e.path, e.name));
  const index = path.join(root, 'index.js');
  if (fs.existsSync(index)) files.push(index);
  return hashFiles(files, root);
}
