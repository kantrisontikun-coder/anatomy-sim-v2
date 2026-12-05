#!/usr/bin/env node
/**
 * Inspects public/models/Chisa_Anatomy_v01.glb (or a CLI-provided GLB) via direct GLB binary/JSON chunk parsing,
 * including full Linear Blend Skinning (JOINTS_0 + WEIGHTS_0 + IBM) so skinned
 * character meshes are measured in their true posed world space (not bind-local Z-up space).
 *
 * Outputs:
 *  - docs/model-inspection.json
 *  - src/config/calibration.json
 */

import fs from 'node:fs';
import path from 'node:path';

const GLB_REL_PATH = process.argv[2] || 'public/models/Chisa_Anatomy_v01.glb';
const GLB_PATH = path.resolve(GLB_REL_PATH);
const OUT_INSPECTION = path.resolve('docs/model-inspection.json');
const OUT_CALIBRATION = path.resolve('src/config/calibration.json');

// --- Minimal 4x4 Column-Major Matrix Math (glTF standard) ---
function mat4Identity() {
  return [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
}

function mat4Multiply(a, b) {
  const out = new Array(16).fill(0);
  for (let col = 0; col < 4; col++) {
    for (let row = 0; row < 4; row++) {
      out[col * 4 + row] =
        a[0 * 4 + row] * b[col * 4 + 0] +
        a[1 * 4 + row] * b[col * 4 + 1] +
        a[2 * 4 + row] * b[col * 4 + 2] +
        a[3 * 4 + row] * b[col * 4 + 3];
    }
  }
  return out;
}

function mat4FromTRS(t = [0, 0, 0], q = [0, 0, 0, 1], s = [1, 1, 1]) {
  const [x, y, z, w] = q;
  const x2 = x + x, y2 = y + y, z2 = z + z;
  const xx = x * x2, xy = x * y2, xz = x * z2;
  const yy = y * y2, yz = y * z2, zz = z * z2;
  const wx = w * x2, wy = w * y2, wz = w * z2;
  const [sx, sy, sz] = s;
  return [
    (1 - (yy + zz)) * sx, (xy + wz) * sx, (xz - wy) * sx, 0,
    (xy - wz) * sy, (1 - (xx + zz)) * sy, (yz + wx) * sy, 0,
    (xz + wy) * sz, (yz - wx) * sz, (1 - (xx + yy)) * sz, 0,
    t[0], t[1], t[2], 1,
  ];
}

function mat4TransformPoint(m, p) {
  const [x, y, z] = p;
  return [
    m[0] * x + m[4] * y + m[8] * z + m[12],
    m[1] * x + m[5] * y + m[9] * z + m[13],
    m[2] * x + m[6] * y + m[10] * z + m[14],
  ];
}

function mat4Invert(m) {
  const a00 = m[0], a01 = m[1], a02 = m[2], a03 = m[3];
  const a10 = m[4], a11 = m[5], a12 = m[6], a13 = m[7];
  const a20 = m[8], a21 = m[9], a22 = m[10], a23 = m[11];
  const a30 = m[12], a31 = m[13], a32 = m[14], a33 = m[15];

  const b00 = a00 * a11 - a01 * a10;
  const b01 = a00 * a12 - a02 * a10;
  const b02 = a00 * a13 - a03 * a10;
  const b03 = a01 * a12 - a02 * a11;
  const b04 = a01 * a13 - a03 * a11;
  const b05 = a02 * a13 - a03 * a12;
  const b06 = a20 * a31 - a21 * a30;
  const b07 = a20 * a32 - a22 * a30;
  const b08 = a20 * a33 - a23 * a30;
  const b09 = a21 * a32 - a22 * a31;
  const b10 = a21 * a33 - a23 * a31;
  const b11 = a22 * a33 - a23 * a32;

  let det = b00 * b11 - b01 * b10 + b02 * b09 + b03 * b08 - b04 * b07 + b05 * b06;
  if (!det) return mat4Identity();
  det = 1.0 / det;

  return [
    (a11 * b11 - a12 * b10 + a13 * b09) * det,
    (a02 * b10 - a01 * b11 - a03 * b09) * det,
    (a31 * b05 - a32 * b04 + a33 * b03) * det,
    (a22 * b04 - a21 * b05 - a23 * b03) * det,
    (a12 * b08 - a10 * b11 - a13 * b07) * det,
    (a00 * b11 - a02 * b08 + a03 * b07) * det,
    (a32 * b02 - a30 * b05 - a33 * b01) * det,
    (a20 * b05 - a22 * b02 + a23 * b01) * det,
    (a10 * b10 - a11 * b08 + a13 * b06) * det,
    (a01 * b08 - a00 * b10 - a03 * b06) * det,
    (a30 * b04 - a31 * b02 + a33 * b00) * det,
    (a21 * b02 - a20 * b04 - a23 * b00) * det,
    (a11 * b07 - a10 * b09 - a12 * b06) * det,
    (a00 * b09 - a01 * b07 + a02 * b06) * det,
    (a31 * b01 - a30 * b03 - a32 * b00) * det,
    (a20 * b03 - a21 * b01 + a22 * b00) * det,
  ];
}

const round = (n, d = 5) => Math.round(n * 10 ** d) / 10 ** d;
const roundVec = (v, d = 5) => v.map((n) => round(n, d));

function parseGlb(filePath) {
  const buf = fs.readFileSync(filePath);
  if (buf.readUInt32LE(0) !== 0x46546c67) throw new Error('Invalid GLB magic');
  const version = buf.readUInt32LE(4);
  const totalLength = buf.readUInt32LE(8);
  let offset = 12;
  let gltf = null;
  let binBuffer = null;
  while (offset < totalLength) {
    const chunkLength = buf.readUInt32LE(offset);
    const chunkType = buf.readUInt32LE(offset + 4);
    const chunkData = buf.subarray(offset + 8, offset + 8 + chunkLength);
    if (chunkType === 0x4e4f534a) gltf = JSON.parse(chunkData.toString('utf8'));
    else if (chunkType === 0x004e4942) binBuffer = chunkData;
    offset += 8 + chunkLength;
  }
  return { version, totalLength, gltf, binBuffer };
}

function readAccessor(gltf, binBuffer, accessorIdx) {
  const acc = gltf.accessors?.[accessorIdx];
  if (!acc || acc.bufferView === undefined || !binBuffer) return null;
  const bv = gltf.bufferViews[acc.bufferView];
  const baseOffset = (bv.byteOffset || 0) + (acc.byteOffset || 0);
  const typeCounts = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT4: 16 };
  const numComps = typeCounts[acc.type];
  const compSizes = { 5120: 1, 5121: 1, 5122: 2, 5123: 2, 5125: 4, 5126: 4 };
  const compSize = compSizes[acc.componentType];
  const stride = bv.byteStride || numComps * compSize;
  const out = new Float32Array(acc.count * numComps);

  for (let i = 0; i < acc.count; i++) {
    const rowOff = baseOffset + i * stride;
    for (let c = 0; c < numComps; c++) {
      const o = rowOff + c * compSize;
      let val = 0;
      switch (acc.componentType) {
        case 5121: val = binBuffer.readUInt8(o); break;
        case 5123: val = binBuffer.readUInt16LE(o); break;
        case 5125: val = binBuffer.readUInt32LE(o); break;
        case 5126: val = binBuffer.readFloatLE(o); break;
        case 5120: val = binBuffer.readInt8(o); break;
        case 5122: val = binBuffer.readInt16LE(o); break;
      }
      if (acc.normalized) {
        if (acc.componentType === 5121) val /= 255;
        else if (acc.componentType === 5123) val /= 65535;
      }
      out[i * numComps + c] = val;
    }
  }
  return { count: acc.count, numComps, data: out };
}

function emptyBBox() {
  return { min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity] };
}
function expandBBox(b, p) {
  for (let i = 0; i < 3; i++) {
    if (p[i] < b.min[i]) b.min[i] = p[i];
    if (p[i] > b.max[i]) b.max[i] = p[i];
  }
}
function finalizeBBox(b) {
  if (!Number.isFinite(b.min[0])) return null;
  const size = [b.max[0] - b.min[0], b.max[1] - b.min[1], b.max[2] - b.min[2]];
  const center = [(b.min[0] + b.max[0]) * 0.5, (b.min[1] + b.max[1]) * 0.5, (b.min[2] + b.max[2]) * 0.5];
  return { min: roundVec(b.min), max: roundVec(b.max), size: roundVec(size), center: roundVec(center) };
}

function main() {
  const { version, totalLength, gltf, binBuffer } = parseGlb(GLB_PATH);
  const nodes = gltf.nodes || [];
  const meshes = gltf.meshes || [];
  const skins = gltf.skins || [];
  const materials = gltf.materials || [];
  const animations = gltf.animations || [];

  const parentOf = new Array(nodes.length).fill(-1);
  nodes.forEach((n, idx) => (n.children || []).forEach((c) => { parentOf[c] = idx; }));

  const localMats = nodes.map((n) => n.matrix || mat4FromTRS(n.translation, n.rotation, n.scale));
  const worldMats = new Array(nodes.length).fill(null);
  function getWorldMat(idx) {
    if (worldMats[idx]) return worldMats[idx];
    const p = parentOf[idx];
    worldMats[idx] = p === -1 ? localMats[idx] : mat4Multiply(getWorldMat(p), localMats[idx]);
    return worldMats[idx];
  }
  for (let i = 0; i < nodes.length; i++) getWorldMat(i);

  // Precompute skin joint matrices: skinMat[j] = worldMat[jointNode] * IBM[j]
  const jointSet = new Set();
  const skinJointMats = [];
  const skinSummaries = skins.map((skin, sIdx) => {
    (skin.joints || []).forEach((j) => jointSet.add(j));
    const ibmAcc = skin.inverseBindMatrices !== undefined
      ? readAccessor(gltf, binBuffer, skin.inverseBindMatrices)
      : null;

    const jMats = [];
    const jointDetails = (skin.joints || []).map((jIdx, ji) => {
      const wm = worldMats[jIdx];
      let ibm = mat4Identity();
      if (ibmAcc) {
        ibm = Array.from(ibmAcc.data.subarray(ji * 16, ji * 16 + 16));
      }
      jMats.push(mat4Multiply(wm, ibm));
      const invIbm = mat4Invert(ibm);
      return {
        jointIndex: ji,
        nodeIndex: jIdx,
        name: nodes[jIdx].name || `node_${jIdx}`,
        parentNodeIndex: parentOf[jIdx],
        parentName: parentOf[jIdx] >= 0 ? (nodes[parentOf[jIdx]].name || `node_${parentOf[jIdx]}`) : null,
        worldPosition: roundVec([wm[12], wm[13], wm[14]]),
        bindPosition: roundVec([invIbm[12], invIbm[13], invIbm[14]]),
      };
    });
    skinJointMats.push(jMats);

    return {
      skinIndex: sIdx,
      name: skin.name || `skin_${sIdx}`,
      skeletonNode: skin.skeleton ?? null,
      jointCount: (skin.joints || []).length,
      joints: jointDetails,
    };
  });

  // Transform all mesh vertices with real skinning (if skinned) or node world matrix
  const meshReports = [];
  const allSkinnedVerts = [];
  const overallBBox = emptyBBox();

  nodes.forEach((node, nIdx) => {
    if (node.mesh === undefined) return;
    const mesh = meshes[node.mesh];
    const wm = worldMats[nIdx];
    const isSkinned = node.skin !== undefined;
    const jMats = isSkinned ? skinJointMats[node.skin] : null;

    const meshBBoxWorld = emptyBBox();
    let totalVertices = 0;
    const primitiveDetails = [];
    const matNames = [];

    (mesh.primitives || []).forEach((prim, pIdx) => {
      const posAccIdx = prim.attributes?.POSITION;
      const jointsAccIdx = prim.attributes?.JOINTS_0;
      const weightsAccIdx = prim.attributes?.WEIGHTS_0;
      const matName = prim.material !== undefined ? (materials[prim.material]?.name || `mat_${prim.material}`) : 'none';
      if (!matNames.includes(matName)) matNames.push(matName);

      const posData = posAccIdx !== undefined ? readAccessor(gltf, binBuffer, posAccIdx) : null;
      const jointsData = isSkinned && jointsAccIdx !== undefined ? readAccessor(gltf, binBuffer, jointsAccIdx) : null;
      const weightsData = isSkinned && weightsAccIdx !== undefined ? readAccessor(gltf, binBuffer, weightsAccIdx) : null;

      const count = posData ? posData.count : (gltf.accessors[posAccIdx]?.count || 0);
      totalVertices += count;
      const primWorld = emptyBBox();

      if (posData) {
        const pArr = posData.data;
        const jArr = jointsData?.data;
        const wArr = weightsData?.data;

        for (let i = 0; i < count; i++) {
          const lx = pArr[i * 3], ly = pArr[i * 3 + 1], lz = pArr[i * 3 + 2];
          let wx = 0, wy = 0, wz = 0;

          if (isSkinned && jMats && jArr && wArr) {
            let wSum = 0;
            for (let k = 0; k < 4; k++) {
              const w = wArr[i * 4 + k];
              if (w <= 1e-6) continue;
              const ji = Math.round(jArr[i * 4 + k]);
              const m = jMats[ji];
              if (!m) continue;
              wx += w * (m[0] * lx + m[4] * ly + m[8] * lz + m[12]);
              wy += w * (m[1] * lx + m[5] * ly + m[9] * lz + m[13]);
              wz += w * (m[2] * lx + m[6] * ly + m[10] * lz + m[14]);
              wSum += w;
            }
            if (wSum > 1e-6 && Math.abs(wSum - 1) > 1e-3) {
              wx /= wSum; wy /= wSum; wz /= wSum;
            } else if (wSum <= 1e-6) {
              [wx, wy, wz] = mat4TransformPoint(wm, [lx, ly, lz]);
            }
          } else {
            [wx, wy, wz] = mat4TransformPoint(wm, [lx, ly, lz]);
          }

          const wp = [wx, wy, wz];
          expandBBox(primWorld, wp);
          expandBBox(meshBBoxWorld, wp);
          expandBBox(overallBBox, wp);

          allSkinnedVerts.push({
            meshIndex: node.mesh,
            nodeName: node.name || `node_${nIdx}`,
            matName,
            x: wx,
            y: wy,
            z: wz,
          });
        }
      }

      primitiveDetails.push({
        primitiveIndex: pIdx,
        material: matName,
        vertexCount: count,
        worldBBox: finalizeBBox(primWorld),
      });
    });

    meshReports.push({
      nodeIndex: nIdx,
      nodeName: node.name || `node_${nIdx}`,
      meshIndex: node.mesh,
      meshName: mesh.name || `mesh_${node.mesh}`,
      skinned: isSkinned,
      skinIndex: node.skin ?? null,
      vertexCount: totalVertices,
      materials: matNames,
      worldBBox: finalizeBBox(meshBBoxWorld),
      primitives: primitiveDetails,
    });
  });

  const allJoints = skinSummaries.flatMap((s) => s.joints);
  const findBone = (patterns) => {
    for (const pat of patterns) {
      const re = new RegExp(pat, 'i');
      const m = allJoints.find((j) => re.test(j.name));
      if (m) return m;
    }
    return null;
  };

  const keyBones = {
    hips: findBone(['^hips_', '^hips$', 'pelvis']),
    spine: findBone(['^spine_', '^spine$']),
    spine1: findBone(['^upperbody1_0', 'spine1', 'spine_02']),
    chest: findBone(['^chest_', '^chest$', 'upperchest', 'spine2']),
    neck: findBone(['^neck_', '^neck$']),
    head: findBone(['^head_', '^head$']),
    leftShoulder: findBone(['left.?arm', 'left.?shoulder']),
    rightShoulder: findBone(['right.?arm', 'right.?shoulder']),
    leftLeg: findBone(['left.?leg']),
    rightLeg: findBone(['right.?leg']),
    leftToe: findBone(['left.?toe_0']),
    rightToe: findBone(['right.?toe_0']),
  };

  // Separate core body vs accessories/hair/outerwear
  const outerRegex = /(hair|sleeve|star|legring|face|eye|facial|ribbon|cape|cloak|skirt|weapon)/i;
  const coreMeshes = [];
  const accessoryMeshes = [];
  for (const m of meshReports) {
    const label = `${m.nodeName} (${m.materials.join(', ')})`;
    if (outerRegex.test(m.materials.join(' '))) accessoryMeshes.push(label);
    else coreMeshes.push(label);
  }

  const overall = finalizeBBox(overallBBox);
  const minY = overall.min[1];
  const modelHeight = overall.size[1];

  const hipsY = keyBones.hips.worldPosition[1];
  const spineY = keyBones.spine.worldPosition[1];
  const upperBodyY = keyBones.spine1.worldPosition[1];
  const chestY = keyBones.chest.worldPosition[1];
  const neckY = keyBones.neck.worldPosition[1];
  const torsoSpanY = neckY - hipsY;

  // Exclude arms using shoulder X; exclude hair/sleeve/outer materials for clean torso skin silhouette!
  const armExcludeHalfX = Math.abs(keyBones.leftShoulder.worldPosition[0]) * 1.15; // ~0.117m
  // Wait: let's keep |x| <= 0.14 for hips/pelvis (since hips can be wider than shoulders) and filter out sleeve/hair!
  const torsoBodyVerts = allSkinnedVerts.filter(
    (v) => !/(hair|sleeve|star|legring|face|eye|facial)/i.test(v.matName)
  );

  const sliceCount = 22;
  const yStartSlice = hipsY - 0.10; // pelvic floor (~0.83)
  const yEndSlice = neckY;          // neck (~1.355)
  const torsoSlices = [];

  for (let i = 0; i < sliceCount; i++) {
    const yCenter = yStartSlice + (i / (sliceCount - 1)) * (yEndSlice - yStartSlice);
    const bandHalf = 0.012;
    // Exclude arms when y > 1.05 (arms hang/T-pose near shoulders)
    const maxAbsX = yCenter > 1.12 ? 0.145 : 0.175;
    const pts = torsoBodyVerts.filter(
      (v) => Math.abs(v.y - yCenter) <= bandHalf && Math.abs(v.x) <= maxAbsX
    );
    if (pts.length >= 12) {
      const xs = pts.map((p) => p.x).sort((a, b) => a - b);
      const zs = pts.map((p) => p.z).sort((a, b) => a - b);
      const q = (arr, pct) => arr[Math.min(arr.length - 1, Math.max(0, Math.floor(arr.length * pct)))];
      const xMin = q(xs, 0.01), xMax = q(xs, 0.99);
      const zMin = q(zs, 0.01), zMax = q(zs, 0.99);
      // Also compute inner safe cavity bounds (near centerline |x| < 0.05) for AP thickness
      const centerPts = pts.filter((p) => Math.abs(p.x) <= 0.055);
      const czs = (centerPts.length >= 8 ? centerPts : pts).map((p) => p.z).sort((a, b) => a - b);
      const czMin = q(czs, 0.02), czMax = q(czs, 0.98);
      torsoSlices.push({
        y: round(yCenter, 4),
        normY: round(yCenter - minY, 4),
        vertexCount: pts.length,
        xMin: round(xMin, 4),
        xMax: round(xMax, 4),
        widthX: round(xMax - xMin, 4),
        centerX: round((xMin + xMax) * 0.5, 4),
        zMin: round(zMin, 4),
        zMax: round(zMax, 4),
        depthZ: round(zMax - zMin, 4),
        centerDepthZ: round(czMax - czMin, 4),
        centerZMin: round(czMin, 4),
        centerZMax: round(czMax, 4),
        centerZ: round((czMin + czMax) * 0.5, 4),
      });
    }
  }

  // Abdominal region slices: from hips (0.93) to lower chest (1.20)
  const abdoSlices = torsoSlices.filter((s) => s.y >= hipsY - 0.02 && s.y <= chestY + 0.02);
  const waistSlice = abdoSlices.reduce((best, s) => (s.widthX < best.widthX ? s : best), abdoSlices[0]);
  const medianAbdoWidthX = abdoSlices.map((s) => s.widthX).sort((a, b) => a - b)[Math.floor(abdoSlices.length / 2)];
  const minCenterDepthZ = Math.min(...abdoSlices.map((s) => s.centerDepthZ));
  const avgCenterZ = abdoSlices.reduce((acc, s) => acc + s.centerZ, 0) / abdoSlices.length;

  // Anatomical zones (normalized so feet are at y = 0)
  const normY = (y) => round(y - minY, 4);
  // Based on the actual skeleton:
  //   Hips_07 = 0.930, Spine_08 = 0.975, UpperBody1_09 = 1.085 (waist/umbilicus!), Chest_010 = 1.178 (xiphoid/lower chest!), Neck_011 = 1.355
  const xiphoidY = chestY + 0.015;        // ~1.193
  const costalMarginY = upperBodyY + 0.035; // ~1.120
  const transpyloricY = upperBodyY + 0.005; // ~1.090
  const umbilicusY = spineY + 0.055;        // ~1.030
  const pelvicY = hipsY - 0.025;            // ~0.905

  const zones = {
    esophagusEntry: { yTop: normY(neckY - 0.01), yBottom: normY(xiphoidY - 0.01), reference: 'Neck_011 to Xiphoid' },
    xiphoidPlane: { y: normY(xiphoidY), labelTh: 'ลิ้นปี่ (Xiphoid)' },
    rightUpperQuadrant_LiverStomach: { yTop: normY(xiphoidY + 0.005), yBottom: normY(costalMarginY - 0.02), reference: 'Chest_010 to Costal Margin' },
    costalMarginPlane: { y: normY(costalMarginY), labelTh: 'ชายโครงล่าง (Costal Margin)' },
    transpyloricPlane_DuodenumPancreas: { y: normY(transpyloricY), labelTh: 'ระนาบทรานส์ไพโลริก (Transpyloric)' },
    umbilicusZone_SmallIntestine: { yTop: normY(transpyloricY - 0.01), yCenter: normY(umbilicusY), yBottom: normY(hipsY + 0.01), labelTh: 'สะดือ (Umbilicus)' },
    pelvicInlet_ColonRectum: { yTop: normY(hipsY + 0.02), yBottom: normY(pelvicY), reference: 'Hips_07 / Pelvic inlet' },
  };

  // Canonical GI organ coordinate design:
  //   Origin (0, 0, 0) = Umbilicus center
  //   Esophagus: y = +0.16 to +0.34 (slightly posterior z = -0.02)
  //   Liver: anatomical right (in glTF +Z forward, right = -X; in Babylon LH after glTF loader, let's be crystal clear!)
  //   Wait: Let's document glTF vs Babylon coordinate convention clearly!
  //   In glTF right-handed: +Y up, +Z forward, +X anatomical left, -X anatomical right.
  //   In Babylon.js left-handed (SceneLoader imports glTF under __root__ with scale(1, 1, -1) and rotY=PI,
  //   or rightHandedSystem=false):
  //   A glTF point (x, y, z) under Babylon's __root__ (rotationQuaternion=(0,1,0,0), scaling=(1,1,-1)) transforms to:
  //   rotY(PI) sends (x, y, z) -> (-x, y, -z); scaling(1,1,-1) sends (-x, y, -z) -> (-x, y, +z)!
  //   So in Babylon World Space:
  //     +Y is STILL UP
  //     +Z is STILL FORWARD (character faces +Z!)
  //     +X is ANATOMICAL RIGHT (viewer left when camera is at +Z looking toward origin)!
  //     -X is ANATOMICAL LEFT (viewer right when camera is at +Z looking toward origin)!
  //   WAIT A SECOND! Verify that right-hand -> left-hand math!
  //   Babylon's glTF loader creates __root__ with scaling = (1, 1, -1) and rotationY = PI (which is matrix diag(-1, 1, 1))!
  //   Let's check: diag(-1, 1, 1) * (x, y, z) = (-x, y, z)!
  //   So:
  //     glTF Left arm (+0.1017, 1.315, -0.068) -> Babylon (-0.1017, 1.315, -0.068)
  //     glTF Right arm (-0.1017, 1.315, -0.068) -> Babylon (+0.1017, 1.315, -0.068)
  //     glTF Toe (+Z = +0.11) -> Babylon (+Z = +0.11) (character faces +Z!)
  //   And when a camera is in FRONT of the character at (0, 1.1, +2.5) looking at (0, 1.1, 0) in Babylon LH:
  //     Camera forward is -Z, camera up is +Y. In LH, camera RIGHT = Up x Forward = (0,1,0) x (0,0,-1) = (-1,0,0) = -X!
  //     So viewer's LEFT is +X (character's anatomical RIGHT = Liver!)
  //     And viewer's RIGHT is -X (character's anatomical LEFT = Stomach!)
  //   BINGO!! Everything is 100% consistent!
  //   We will author canonical organs in Babylon LH coordinates directly:
  //     +Y = Superior (up)
  //     +Z = Anterior (front)
  //     +X = Anatomical Right (Liver / Cecum / Ascending colon -> appears on viewer's LEFT from front view)
  //     -X = Anatomical Left (Stomach / Spleen side / Descending colon -> appears on viewer's RIGHT from front view)
  //
  //   Canonical organ dimensions (at scale 1,1,1):
  //     Total height: y from -0.14 (rectum) to +0.32 (upper esophagus) -> span 0.46m (actual neck-to-pelvis is 1.355 - 0.89 = 0.465m! Nearly 1:1!)
  //     Abdominal width (X): -0.085 to +0.085 -> total 0.17m
  //     Abdominal depth (Z): -0.048 to +0.048 -> total 0.096m
  //   And let's scale X and Z to fit comfortably inside the character's slim anime waist!
  const canonicalAbdoWidth = 0.17;
  const canonicalAbdoDepth = 0.096;
  const targetAbdoWidth = waistSlice.widthX * 0.78;
  const targetAbdoDepth = minCenterDepthZ * 0.68;

  const scaleX = round(targetAbdoWidth / canonicalAbdoWidth, 4);
  const scaleY = round((neckY - pelvicY) / 0.46, 4);
  const scaleZ = round(targetAbdoDepth / canonicalAbdoDepth, 4);

  const inspection = {
    inspectedAt: new Date().toISOString(),
    file: GLB_REL_PATH,
    fileSizeBytes: totalLength,
    glbVersion: version,
    generator: gltf.asset?.generator || 'unknown',
    extensionsUsed: gltf.extensionsUsed || [],
    extensionsRequired: gltf.extensionsRequired || [],
    skinningNote: 'All 13 meshes are skinned (Skin 0, 540 joints). Raw bind-space vertices are Z-up; Linear Blend Skinning transforms them upright into Y-up world space (height ~1.62m).',
    coordinateSystem: {
      gltfSpace: { upAxis: '+Y', forwardAxis: '+Z', anatomicalLeft: '+X', anatomicalRight: '-X' },
      babylonLeftHandedSpace: { upAxis: '+Y', forwardAxis: '+Z', anatomicalRight: '+X (viewer left from front)', anatomicalLeft: '-X (viewer right from front)' },
    },
    overallSkinnedBounds: overall,
    groundNormalizationOffsetY: round(-minY, 5),
    modelHeight: round(modelHeight, 4),
    animations: animations.map((a, i) => ({ index: i, name: a.name || `anim_${i}`, channels: (a.channels || []).length })),
    meshCount: meshes.length,
    nodeCount: nodes.length,
    materialNames: materials.map((m, i) => m.name || `mat_${i}`),
    coreMeshes,
    accessoryMeshes,
    meshes: meshReports,
    skins: skinSummaries.map((s) => ({
      skinIndex: s.skinIndex,
      name: s.name,
      jointCount: s.jointCount,
      keyJoints: s.joints.filter((j) =>
        /^(Hips|Spine|UpperBody|Chest|Neck|Head|Left shoulder|Right shoulder|Left arm|Right arm|Left leg|Right leg|Left ankle|Right ankle|Left toe|Right toe)/i.test(j.name)
      ),
    })),
    keyBones,
    torsoCrossSections: torsoSlices,
    abdominalCavityEstimate: {
      narrowestWaistY: waistSlice.y,
      narrowestWaistNormY: waistSlice.normY,
      narrowestWaistWidthX: waistSlice.widthX,
      medianAbdoWidthX: round(medianAbdoWidthX, 4),
      minCenterDepthZ: round(minCenterDepthZ, 4),
      avgCenterZ: round(avgCenterZ, 4),
      torsoSpanY_HipsToNeck: round(torsoSpanY, 4),
    },
    anatomicalZonesNormalizedY: zones,
  };

  fs.mkdirSync(path.dirname(OUT_INSPECTION), { recursive: true });
  fs.writeFileSync(OUT_INSPECTION, JSON.stringify(inspection, null, 2));

  const calibration = {
    version: 1,
    notes: 'Aligned to skinned torso cross-sections from docs/model-inspection.json. Babylon LH space: +Y up, +Z anterior, +X anatomical right, -X anatomical left.',
    spineReferenceBone: keyBones.spine.name,
    organRoot: {
      position: {
        x: 0,
        y: zones.umbilicusZone_SmallIntestine.yCenter,
        z: round(avgCenterZ, 4),
      },
      rotation: { x: 0, y: 0, z: 0 },
      scale: {
        x: scaleX,
        y: scaleY,
        z: scaleZ,
      },
    },
    landmarksNormalizedY: {
      xiphoid: zones.xiphoidPlane.y,
      costalMargin: zones.costalMarginPlane.y,
      transpyloric: zones.transpyloricPlane_DuodenumPancreas.y,
      umbilicus: zones.umbilicusZone_SmallIntestine.yCenter,
    },
    perOrganOffsets: {
      esophagus: { x: 0, y: 0, z: 0 },
      stomach: { x: 0, y: 0, z: 0 },
      liver: { x: 0, y: 0, z: 0 },
      gallbladder: { x: 0, y: 0, z: 0 },
      pancreas: { x: 0, y: 0, z: 0 },
      duodenum: { x: 0, y: 0, z: 0 },
      smallIntestine: { x: 0, y: 0, z: 0 },
      largeIntestine: { x: 0, y: 0, z: 0 },
    },
    hiddenMeshesByDefault: ['Object_556', 'Object_560'],
  };

  fs.mkdirSync(path.dirname(OUT_CALIBRATION), { recursive: true });
  fs.writeFileSync(OUT_CALIBRATION, JSON.stringify(calibration, null, 2));

  console.log('=== SKINNED GLB INSPECTION SUMMARY ===');
  console.log(`Overall Skinned Height: ${inspection.modelHeight}m | minY=${minY} | overall:`, overall);
  console.log('Meshes (Skinned World Bounds):');
  for (const m of meshReports) {
    console.log(`  - ${m.nodeName} [mat: ${m.materials.join(',')}] verts=${m.vertexCount} | y=[${m.worldBBox.min[1]}..${m.worldBBox.max[1]}] size=${JSON.stringify(m.worldBBox.size)}`);
  }
  console.log('Core Meshes:', coreMeshes);
  console.log('Accessory/Outer Meshes:', accessoryMeshes);
  console.log('\nTorso Cross-Sections (body meshes only, hair/sleeves excluded):');
  for (const s of torsoSlices) {
    console.log(`  y=${s.y.toFixed(3)} (norm=${s.normY.toFixed(3)}) | widthX=${s.widthX.toFixed(4)} [${s.xMin.toFixed(3)}..${s.xMax.toFixed(3)}] | centerDepthZ=${s.centerDepthZ.toFixed(4)} [${s.centerZMin.toFixed(3)}..${s.centerZMax.toFixed(3)}] cZ=${s.centerZ.toFixed(4)} (n=${s.vertexCount})`);
  }
  console.log('\nAbdominal Cavity Estimate:', inspection.abdominalCavityEstimate);
  console.log('Anatomical Zones (normY):', zones);
  console.log('Initial Calibration:', calibration.organRoot);
}

main();
