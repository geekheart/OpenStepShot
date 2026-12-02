import { Color, Matrix4, SRGBColorSpace } from 'three';
import { OcctKernel } from 'occt-wasm';
import createOcctModule from 'occt-wasm/dist/occt-wasm.js';

const defaultColor = [0.47, 0.57, 0.62];
const surfaceTypes = ['compound', 'compsolid', 'solid', 'shell', 'face'];

function linearColor(label) {
  return label.hasColor ? new Color().setRGB(...label.color, SRGBColorSpace).toArray() : null;
}

function readFaceColors(kernel, doc, label, shape) {
  const styles = [];
  for (const subLabel of doc.getSubShapes(label)) {
    const info = doc.getLabelInfo(subLabel);
    if (info.shapeHandle === null) continue;
    if (info.hasColor) {
      const priority = surfaceTypes.indexOf(kernel.getShapeType(info.shapeHandle));
      if (priority >= 0) {
        const faces = kernel.subShapesIndexed(shape, info.shapeHandle, 'face');
        styles.push({ priority, faces, color: linearColor(info) });
      }
    }
    kernel.release(info.shapeHandle);
  }
  // Apply solid and shell styles first so an individual face can override them.
  const colors = new Map();
  for (const { faces, color } of styles.sort((a, b) => a.priority - b.priority)) {
    for (const face of faces) colors.set(face, color);
  }
  return colors;
}

function meshPart(kernel, doc, label, shape, linearDeflection) {
  const mesh = kernel.meshShape(shape, { linearDeflection, angularDeflection: 0.25 });
  if (!mesh.triangleCount) return null;
  const index = mesh.vertexCount <= 65536 ? new Uint16Array(mesh.indices) : mesh.indices;
  const faceColors = readFaceColors(kernel, doc, label, shape);
  const ranges = [];
  for (let i = 0; i < mesh.faceCount; i++) {
    const color = faceColors.get(mesh.faceGroupsIndexed[i]);
    if (!color) continue;
    // meshShape returns the start and count in index-buffer entries.
    const start = mesh.faceGroups[i * 3];
    const end = start + mesh.faceGroups[i * 3 + 1];
    ranges.push({ start, end, color });
  }
  return { positions: mesh.positions, normal: mesh.normals, index, ranges, variants: new Map() };
}

function addMesh(meshes, mesh, baseColor) {
  const key = baseColor.join(',');
  if (mesh.variants.has(key)) return mesh.variants.get(key);
  const { positions, normal, index, ranges } = mesh;
  const colors = new Float32Array(positions.length);
  for (let i = 0; i < colors.length; i += 3) colors.set(baseColor, i);
  for (const { start, end, color } of ranges) {
    for (let i = start; i < end; i++) colors.set(color, index[i] * 3);
  }
  const id = meshes.push({ positions, normal, index, colors }) - 1;
  mesh.variants.set(key, id);
  return id;
}

function readAssembly(kernel, doc) {
  const parts = new Map();
  const meshes = [];

  function readNode(label, inheritedColor, deflection) {
    const prototype = doc.getReferredLabel(label) ?? label;
    let part = parts.get(prototype);
    if (!part) {
      const info = doc.getLabelInfo(prototype);
      const mesh = !info.isAssembly && info.shapeHandle !== null
        ? meshPart(kernel, doc, prototype, info.shapeHandle, deflection) : null;
      part = { name: info.name, color: linearColor(info), mesh, children: doc.getChildren(prototype) };
      parts.set(prototype, part);
      if (info.shapeHandle !== null) kernel.release(info.shapeHandle);
    }
    let color = part.color ?? inheritedColor;
    if (label !== prototype) {
      const instance = doc.getLabelInfo(label);
      color = linearColor(instance) ?? color;
      if (instance.shapeHandle !== null) kernel.release(instance.shapeHandle);
    }
    return {
      name: part.name,
      transform: new Matrix4().set(...doc.getLocation(label), 0, 0, 0, 1).toArray(),
      meshes: part.mesh ? [addMesh(meshes, part.mesh, color)] : [],
      children: part.children.map((child) => readNode(child, color, deflection)),
    };
  }

  const roots = doc.getRoots().map((label) => {
    const { shapeHandle } = doc.getLabelInfo(label);
    let deflection = 0.1;
    if (shapeHandle !== null) {
      const box = kernel.getBoundingBox(shapeHandle, { precise: false });
      const meanSize = (box.xmax - box.xmin + box.ymax - box.ymin + box.zmax - box.zmin) / 3;
      if (meanSize > 0) deflection = Math.max(1e-7, meanSize * 0.001);
      kernel.release(shapeHandle);
    }
    return readNode(label, defaultColor, deflection);
  });
  return { roots, meshes };
}

self.onmessage = async ({ data: { buffer, wasmUrl, wasmBinary } }) => {
  const bytes = new Uint8Array(buffer);
  const decoder = new TextDecoder();
  if (!decoder.decode(bytes.subarray(0, 256)).trimStart().startsWith('ISO-10303-21;')) {
    self.postMessage({ error: '无法识别 STEP 文件，请确认文件内容或重新从 CAD 软件导出。' });
    return;
  }

  let kernel;
  try {
    // A file:// page passes the bytes to the worker, whose blob URL has no relative asset base.
    kernel = await OcctKernel.init({
      createModule: () => createOcctModule({ wasmBinary, locateFile: (name) => wasmUrl ?? name }),
    });
  } catch {
    self.postMessage({ error: 'STEP 解析器加载失败，请刷新页面或使用支持 WebAssembly 的新版浏览器。' });
    return;
  }
  let doc;
  try {
    doc = kernel.importXCAFFromSTEP(decoder.decode(bytes));
    const model = readAssembly(kernel, doc);
    if (!model.meshes.length) {
      self.postMessage({ error: 'STEP 未包含可显示的实体或曲面。' });
      return;
    }
    // Instances with different colors can still share positions, normals and indices.
    const buffers = new Set(model.meshes.flatMap(({ positions, normal, index, colors }) =>
      [positions.buffer, normal.buffer, index.buffer, colors.buffer]));
    self.postMessage(model, [...buffers]);
  } catch (error) {
    const memoryError = /out of memory|allocation failed|bad_alloc/i.test(error?.message);
    self.postMessage({ error: memoryError
      ? '浏览器可用内存不足，请关闭其他标签页，或将装配拆成较小的 STEP 文件后重试。'
      : 'STEP 解析失败，请确认文件完整或重新从 CAD 软件导出。' });
  } finally {
    doc?.close();
    kernel[Symbol.dispose]();
  }
};
