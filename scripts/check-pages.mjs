import assert from 'node:assert/strict';
import { copyFile, mkdir, readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

const { values } = parseArgs({ options: { stage: { type: 'string' }, model: { type: 'string' } } });
const dist = new URL('../dist/', import.meta.url);
const samplePath = 'examples/sample-module.step';

const html = await readFile(new URL('index.html', dist), 'utf8');
const githubLink = html.match(/<a\b[^>]*\bid="github-link"[^>]*>/i)?.[0];
assert.ok(githubLink, 'The page must expose its GitHub repository');
assert.match(githubLink, /\bhref="https:\/\/github\.com\/geekheart\/OpenStepShot"/, 'GitHub link must point to the source repository');
const scriptTags = [...html.matchAll(/<script\b[^>]*\bsrc="([^"]+)"[^>]*>/gi)];
const styleTags = [...html.matchAll(/<link\b[^>]*\brel="stylesheet"[^>]*\bhref="([^"]+)"[^>]*>/gi)];
assert.equal(scriptTags.length, 1, 'Expected one local JavaScript entry');
assert.equal(styleTags.length, 1, 'Expected one local stylesheet');
assert.match(scriptTags[0][1], /^\.\/assets\/[\w.-]+\.js$/, 'JavaScript must resolve under a Pages repository subpath');
assert.match(styleTags[0][1], /^\.\/assets\/[\w.-]+\.css$/, 'CSS must resolve under a Pages repository subpath');

const scriptPath = scriptTags[0][1].slice(2);
const stylePath = styleTags[0][1].slice(2);
const app = await readFile(new URL(scriptPath, dist), 'utf8');
const worker = app.match(/new URL\(["'`](step-worker-[\w-]+\.js)["'`],\s*import\.meta\.url\)/);
const wasm = app.match(/new URL\(["'`](occt-wasm-[\w-]+\.wasm)["'`],\s*import\.meta\.url\)/);
assert.ok(worker && wasm, 'The STEP worker and WASM must resolve relative to the application bundle');
assert.ok(app.includes(samplePath), 'The application must offer the public STEP example');
assert.doesNotMatch(app, /["'`]\/examples\/sample-module\.step["'`]/, 'The example must resolve under a Pages repository subpath');

const workerPath = `assets/${worker[1]}`;
const wasmPath = `assets/${wasm[1]}`;
const siteFiles = [
  'index.html', scriptPath, stylePath, workerPath, wasmPath, samplePath,
  'licenses/three.txt', 'licenses/sources.txt', 'licenses/SOURCE.txt', 'licenses/LICENSE-MIT',
  'licenses/LICENSE-APACHE', 'licenses/LICENSE_LGPL_21.txt', 'licenses/OCCT_LGPL_EXCEPTION.txt',
  'licenses/LICENSE_RAPIDJSON.txt',
];
const files = new Map(await Promise.all(siteFiles.map(async (path) => {
  const contents = await readFile(new URL(path, dist));
  assert.ok(contents.length, `${path} is empty`);
  return [path, contents];
})));

const sample = files.get(samplePath);
assert.match(sample.toString('utf8', 0, 64), /^ISO-10303-21;/, 'The public example must be a STEP file');

globalThis.self = { location: new URL(workerPath, dist) };
await import(new URL(workerPath, dist));
async function importModel(bytes) {
  let message;
  self.postMessage = (data, transfer) => { message = structuredClone(data, { transfer }); };
  const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  await self.onmessage({ data: { buffer, wasmUrl: new URL(wasmPath, dist).href } });
  assert.ok(message, 'The STEP worker did not report a result');
  assert.equal(message.error, undefined, message.error);
  assert.ok(message.roots.length && message.meshes.some((mesh) => mesh?.index.length >= 3),
    'The STEP file must produce a renderable model');
  return message;
}

function colorAt(colors, offset) {
  return Array.from(colors.subarray(offset, offset + 3), (value) => value.toFixed(4)).join(',');
}

function explicitColors(meshes) {
  const colors = new Set();
  for (const mesh of meshes) {
    for (let i = 0; i < mesh.colors.length; i += 3) {
      const color = colorAt(mesh.colors, i);
      if (color !== '0.4700,0.5700,0.6200') colors.add(color);
    }
  }
  return colors;
}

const example = await importModel(sample);
const colors = explicitColors(example.meshes);
assert.equal(colors.size, 11, 'The STEP example must retain its explicit colors');
const components = example.roots[0].children;
const controller = components.find((node) => node.name === 'Controller');
// The controller is a 2.2 mm high box with a separate style on its top face.
const topColors = new Set();
const bodyColors = new Set();
for (const id of controller.meshes) {
  const { positions, index, colors } = example.meshes[id];
  for (let i = 0; i < index.length; i += 3) {
    const triangle = index.subarray(i, i + 3);
    const onTop = triangle.every((vertex) => Math.abs(positions[vertex * 3 + 2] - 2.2) < 1e-5);
    const surfaceColors = onTop ? topColors : bodyColors;
    for (const vertex of triangle) surfaceColors.add(colorAt(colors, vertex * 3));
  }
}
assert.deepEqual(topColors, new Set(['0.0593,0.0783,0.0946']), 'Every top triangle must use the controller face style');
assert.deepEqual(bodyColors, new Set(['0.0245,0.0331,0.0363']), 'The other controller faces must retain the body color');
const pins = components.filter((node) => node.name === 'Header pin');
assert.equal(pins.length, 10, 'The public assembly has ten pin instances');
assert.ok(pins.every((pin) => pin.meshes.length === 1 && pin.meshes[0] === pins[0].meshes[0]),
  'Repeated pins must reuse one geometry');
const pinOffsets = pins.map((pin) => pin.transform[12]).sort((a, b) => a - b);
assert.ok(pinOffsets.every((x, i) => Math.abs(x - (9.1 + 2.54 * i)) < 1e-5), 'Pin placements must preserve the 2.54 mm pitch');

if (values.model) {
  const model = await importModel(await readFile(values.model));
  console.log(`Verified local STEP import with ${model.meshes.length} meshes`);
}

if (values.stage) {
  const stage = resolve(values.stage);
  for (const path of siteFiles) {
    const destination = join(stage, path);
    await mkdir(dirname(destination), { recursive: true });
    await copyFile(new URL(path, dist), destination);
  }
  console.log(`Staged ${siteFiles.length} checked Pages files in ${stage}`);
}
console.log(`Verified relative Pages assets and ${colors.size} STEP example colors`);
