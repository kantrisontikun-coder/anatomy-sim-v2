# แผนคลีนโค้ดแบบไม่เปลี่ยนผลลัพธ์ (Safe Code Cleanup) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** ลดโค้ดตายและโค้ดซ้ำ และแตกเมธอดยักษ์ให้อ่านง่าย โดยผลลัพธ์ที่ผู้ใช้เห็นต้องเหมือนเดิมทุกอย่าง

**Architecture:** แบ่ง 3 รอบตามความเสี่ยง แต่ละรอบเป็น PR แยก รอบ 3 ทำทีละไฟล์ ไฟล์ละ commit เพราะโปรเจกต์ไม่มี test จึงต้องสร้างตัวเทียบผลก่อน/หลัง (Task 0) ก่อนแก้โค้ดบรรทัดแรก

**Tech Stack:** TypeScript 5 (strict), Vite 6, Babylon.js 7, Node 22, Playwright + Chromium (มีในเครื่อง cloud แล้ว ไม่เพิ่มใน `package.json`)

**Spec:** คำขอของผู้ใช้ 2026-12-23: 3 รอบตามความเสี่ยง (dead code → helper → logic/UI ทีละไฟล์) ห้ามเปลี่ยนการทำงานหรือผลลัพธ์เดิม

**สถานะ:** รอบ 0–1 เสร็จแล้ว (ผู้ใช้อนุมัติทั้ง Task 1 Step 3 และ Task 3) รอบ 2–3 ยังไม่เริ่ม

**Base:** `4c1090d` — `src/**/*.ts` 81,502 บรรทัด, bundle แอป 1,496 kB

## คำสั่งตรวจสอบที่โปรเจกต์มี

| ชนิด | คำสั่ง | สถานะที่ base |
|---|---|---|
| Typecheck | `npx tsc --noEmit` | ผ่าน 0 error (เปิด `strict`, `noUnusedLocals`, `noUnusedParameters`) |
| Build | `npm run build` (= `tsc --noEmit && vite build`) | ผ่าน |
| Preview | `npm run preview` | มีไว้เปิดดูผล build |
| Lint | ไม่มี | ไม่มี ESLint/Prettier/Biome |
| Unit test | ไม่มี | ไม่มี test runner และไม่มีไฟล์ test |
| CI | `.github/workflows/deploy.yml` | รันเฉพาะ `npm run build` ตอน push เข้า `main` และไม่ตรวจบน PR |

`tsc` จับ import/ตัวแปร/private member ที่ไม่ใช้ได้อยู่แล้ว ตอนนี้จึง**ไม่มี import ที่ไม่ใช้เหลืออยู่เลย** สิ่งที่ `tsc` มองไม่เห็นคือ export และ public method ที่ไม่มีใครเรียก

เกณฑ์เสริมที่แผนนี้ใช้:

- **เกณฑ์ H (hash):** `vite build` ให้ผลซ้ำเดิมทุกไบต์ ถ้า `sha256sum dist/assets/*` ตรงกับ base แปลว่าโค้ดที่ส่งให้ผู้ใช้ไม่เปลี่ยนเลย
- **เกณฑ์ S (snapshot):** ตัวเทียบผลจาก Task 0 ใช้เมื่อ hash ต้องเปลี่ยน

## Global Constraints

- ห้ามแตะ `public/models/`, `package.json`, `package-lock.json`, `vite.config.ts`, `tsconfig.json`, `.github/`, `index.html`, `src/shaders/`
- `src/environment/` อยู่ในรายการห้ามทำพังของ `HANDOFF.md`: แก้ได้เฉพาะ Task 1 ส่วนที่ผู้ใช้อนุมัติ
- ห้ามเปลี่ยนตัวเลข ข้อความไทย/อังกฤษ ชื่อ mesh/material, DOM id/class และ API ของ `window.__BALLISTICS_DEBUG__` / `window.__viscoelasticShader`
- ห้ามเปลี่ยน**ลำดับ**ของ: การเรียก `Math.random()`, การสร้าง mesh/material, การ register observer/event listener, การ `await`
- ห้ามจัด format ทั้งไฟล์ และห้ามแก้บั๊กที่เจอระหว่างทาง (จดลง `HANDOFF.md`)
- ทุก commit ต้องผ่าน `npx tsc --noEmit` และ `npm run build`

## Review Focus

1. **ค่า NaN/Infinity จาก raycast ที่พลาด:** `clamp01` มี 5 แบบที่ให้ผลต่างกันเมื่อเจอ NaN รวมผิดตัวแล้ววัตถุจะหายจากจอ → test ใน Task 5
2. **สลับตัวละครกลางเหตุการณ์:** ต้องไม่มีบาดแผลหรือเสียงค้างจากตัวเดิม → scenario `swap` ใน Task 0
3. **กรอเวลา replay ไปกลับ:** ภาพที่ progress เดิมต้องเหมือนเดิม → scenario `scrub` ใน Task 0
4. **จอมือถือแคบ 320 px และแนวนอน:** ปุ่มต้องไม่ล้นหรือทับกัน → scenario `ui` ใน Task 0
5. **เข้าโหมด FPS แล้วออก:** กล้องและปุ่มต้องกลับมาครบ → scenario `fps` ใน Task 0

## การแบ่งไฟล์

| รอบ | ไฟล์ |
|---|---|
| **1 — โค้ดตาย** | `scene/studioEnvironment.ts` (ลบ), `environment/ProceduralTextures.ts`\*, `environment/SkyAndIblSystem.ts`\*, `environment/shared/envSceneKit.ts`\*, `visceralPhysicsEngine.ts`†, `config/weaponsConfig.ts`, `data/weapons.ts`, `ui/hudIcons.ts`, `scene/meleeReplayTypes.ts`, `scene/traumaRegistry.ts`, `audio/gunshotAudio.ts`, `fps/FpsLaserSight.ts`, `vfx/blood/{surfaceCollider,BloodVfxSystem}.ts`, `styles/{main,hud}.css` และเมธอดที่ไม่มีใครเรียกในไฟล์หลักตาม Task 2 |
| **2 — helper** | สร้าง `utils/math.ts`, `utils/vec3.ts`, `utils/ribbon.ts`; แก้ `scene/{projectileVisuals,meshClassifier,bulletDeformation,slicePlan,clothBloodFlow,stabDecalLayers,stabHemodynamics,killCamTargets,textures}.ts`, `bloodMaterialFactory.ts`, `config/modelsConfig.ts`, `vfx/blood/bloodParticles.ts`, `fps/{FpsAimController,FpsViewmodels}.ts`; เปลี่ยนเฉพาะ import ใน `scene/{slashEngine,stabEngine}.ts`, `cumulativeTraumaAnalyzer.ts`, `firearmExitWoundVisuals.ts`, `impactRecoilController.ts` และไฟล์รอบ 3 ที่เคยมี helper ซ้ำ |
| **3 — logic/UI ทีละไฟล์** | `ui/hud.ts`, `organVitalityController.ts`, `organPhysics.ts`, `meleeAudioEngine.ts`, `scene/weaponModelController.ts`, `scene/stabController.ts`, `scene/slashController.ts`, `scene/bloodSystem.ts`, `orificeBleedingEngine.ts`, `dismembermentEngine.ts`, `scene/ballisticsEngine.ts`, `scene/BallisticsSceneManager.ts` |
| **ไม่แตะ** | `main.ts`, `types/`, `shaders/`, `fps/` และ `environment/` ที่เหลือ, `config/{characters.ts,calibration.json}`, `data/{ammoTypes,medicalData}.ts`, `medical/vitalsSimulator.ts`, `scene/{organBuilder,organManager,livingAnatomy,characterLoader,killCamController,embeddedOrganMapper,landmarks,materials,woundMaterials,bladeBuilder,bladePresets,slashWeapons,bloodPalette,bladeBloodCoatPlugin,bodySurfacePick,surfaceCrossings,decalWorldSize}.ts`, `vfx/blood/` ที่เหลือ — ไม่พบโค้ดตายหรือโค้ดซ้ำที่คุ้มความเสี่ยง |

\* ต้องได้รับอนุมัติ เพราะอยู่ใน `src/environment/`  † ต้องได้รับอนุมัติ เพราะถูกปิดด้วย flag โดยตั้งใจ (Task 3)

---

## รอบที่ 0 — สร้างหลักฐานก่อนแก้

### Task 0: ตัวเทียบผลก่อน/หลัง

**Files:** Create `scripts/behavior-snapshot.cjs`

**Interfaces — Produces:** `node scripts/behavior-snapshot.cjs run <distDir> <outDir> <port> <scenario>` และ `compare <baseDir> <candDir>` เขียน `<scenario>.json` (hash ของ canvas, HUD, report) พร้อม `.png` และ `.html` ไว้ดูเมื่อไม่ตรง

ต้นแบบถูกทดลองแล้วบน base: 3 scenario ใช้เวลาราว 20–40 วินาทีต่อครั้ง สิ่งที่ต้องมีเพื่อให้ผลนิ่ง:

- เสิร์ฟ `dist` และ `public/models` จาก HTTP server ในสคริปต์, route `cdn.babylonjs.com` ไป `node_modules/@babylonjs/core/assets/Draco/`, abort Google Fonts
- init script: `Math.random` แบบ seeded, `performance.now` / `Date.now` / `new Date()` เป็นเวลาเสมือน, `requestAnimationFrame` เข้าคิวแล้วเดินด้วย `window.__step(n, ms)`; reseed หลังโหลดเสร็จ
- viewport 390×664, `setGraphicsQuality('performance')`, อ่านภาพด้วย `canvas.toDataURL()` ใน task เดียวกับ `__step`
- ตัด class ของ `#hud-toast` ออกก่อน hash (ซ่อนด้วย `setTimeout` จริง)

**กติกาเทียบ:** ทุก hash ต้องตรงกับ base ภาพ idle ที่เคยมี 2 แบบเกิดจากลำดับการโหลดโมเดล สคริปต์จึงส่งไฟล์ GLB ทีละไฟล์ และ `ui` เทียบตำแหน่ง/style ที่คำนวณแล้วแทนภาพ

**Scenario จริง:** `gun`, `rifle` (กระสุนทะลุท้องและศีรษะ), `stab`, `slash`, `scrub-gun`, `scrub-slash`, `swap`, `fps`, `ui`

- [x] **Step 1:** เขียนสคริปต์พร้อม scenario `gun` (3 นัด + time-lapse 10 นาที), `stab`, `slash` — ทดลองแล้วทั้งสามตัว
- [x] **Step 2:** เพิ่ม scenario ที่ยังไม่ได้ทดลอง: `swap` (อีก 3 ตัวละคร ยิงตัวละ 1 นัด), `scrub` (progress 0 → 1 → 0.5 → 1), `fps` (เข้า ยิง ออก), `ui` (เปิดทุกแผงที่ 320, 390, 844×390 และ 1280 px)
- [x] **Step 3:** รัน base ซ้ำ scenario ละ 4 ครั้ง (พร้อมกันไม่เกิน 3) คาดหวัง: hash ตรงกันทุกค่าภายในกลุ่ม idle เดียวกัน และไม่มี `pageerror`; ถ้า scenario ไหนไม่นิ่ง ให้แก้จนเสถียรก่อนใช้เป็นเกณฑ์
- [x] **Step 4:** Commit `chore: add behavior snapshot script for refactor verification`

---

## รอบที่ 1 — โค้ดตาย

ซ้อมลบทั้งรอบในสำเนานอกโปรเจกต์แล้ว: `tsc` ผ่าน, เหลือ 78,377 บรรทัด (−3,125), bundle 1,464 kB (−32 kB) และ `gun` / `stab` / `slash` ตรงกับ base ทุก hash (ยกเว้น timestamp)

### Task 1: ส่วนที่ไม่เคยถูกส่งถึงผู้ใช้ — เกณฑ์ H

- [x] **Step 1:** ลบไฟล์ `src/scene/studioEnvironment.ts` (180 บรรทัด ไม่มีใคร import ตั้งแต่ระบบ environment ใหม่เข้ามาแทน)
- [x] **Step 2:** ลบ `getMeleeAudioEngine` (`meleeAudioEngine.ts`), `evaluateLubDubPulse` (`organVitalityController.ts`), type `WeaponClass` (`weaponsConfig.ts`), `MeleeReplaySnapshot` (`meleeReplayTypes.ts`), `HudIconId` (`hudIcons.ts`)
- [x] **Step 3 (รออนุมัติ):** `environment/ProceduralTextures.ts` 877 → 259 บรรทัด: ลบ `createBeachSandTextures`, `createShoreFoamTexture`, `createCoastalRockTextures`, `createForestFloorTextures`, `createBambooCulmTextures`, `createBambooLeafTexture`, `createWetAsphaltTextures`, `createSidewalkTextures`, `createBuildingFacadeTextures`, `createStudioFloorTextures` และ helper ที่เหลือค้าง `smoothstep`, `clamp01`, `disposeSet`
- [x] **Step 4:** build แล้ว `sha256sum dist/assets/*` ต้องตรงกับ base ทั้ง 3 ไฟล์ (ซ้อมแล้ว: ตรง)
- [x] **Step 5:** Commit `chore: remove unreachable modules and exports`

### Task 2: เมธอดที่ไม่มีใครเรียก — เกณฑ์ S

ลบเมธอดต่อไปนี้ (ไม่มี `any` ใน codebase ดังนั้น `tsc` จะจับได้ถ้ามีคนเรียก):

| ไฟล์ | ลบ |
|---|---|
| `scene/BallisticsSceneManager.ts` | `isCharacterSwitchInFlight`, `getDismembermentController`, `getOrificeBleedingEngine`, `getGraphicsQuality`, `getBackgroundPreset` |
| `scene/stabController.ts` | `getThrustForceN`, `getRollAngleDeg`, `getAimDirectionMode`, `getLatestReport`, `getReplaySpeed` |
| `scene/slashController.ts` | `getSliceFrameState`, `getReplaySpeed`, `getSwingForceN`, `getBladePitchDeg`, `getActiveQuickArc`, `getLatestReport` |
| `scene/weaponModelController.ts` | `getBladeMetrics`, `isKatanaReady`, `getMuzzleWorldPosition` |
| `scene/bloodSystem.ts`, `vfx/blood/BloodVfxSystem.ts` | `getBloodPoolMaterial`, `getVfxMetrics`, `getTimeLapseMinutes`; ตามด้วย `getMetrics` และ import `BloodVfxMetrics` |
| `scene/traumaRegistry.ts` | `getEntries`, `getLatestEntry`, `getCountsByMode` |
| `scene/ballisticsEngine.ts`, `scene/stabHemodynamics.ts` | `getShotCount`, `isPulsatile` |
| `dismembermentEngine.ts` | `setFloorY`, `setOnSeveredPartHitFloor`, `getSeveredZones`, `getActiveSeveredPartCount`, `getSeveredStumps` |
| `organPhysics.ts` | `getOrganCount`, `getDiscoveredCategories`, `getPhysiologyState` |
| `organVitalityController.ts` | `getSnapshot` และ field ที่เขียนอย่างเดียว `lastEffectiveHeartBpm`, `lastEffectiveBreathBpm`, `lastLubDubPulse`, `lastGiAmplitude`, `lastGiSpeed` |
| `orificeBleedingEngine.ts` | `getStateSnapshot`, `SYNDROME_LABELS`, field `atlsClass4Active` |
| `impactRecoilController.ts` | `isDismembered`, `getRealtimeClock`, `getLastEvaluatedT`, field `lastEvaluatedT` |
| `firearmExitWoundVisuals.ts`, `vfx/blood/surfaceCollider.ts` | `getSpawnedMeshCount`, `getEnvironmentColliderCount` |
| `meleeAudioEngine.ts`, `audio/gunshotAudio.ts` | `isMuted`, `getVolume`, `setVolume`; `isMuted` |
| `fps/FpsLaserSight.ts`, `data/weapons.ts` | getter `isVisible`; `WEAPON_LIST` และ import `FIREARM_MENU` |
| `environment/` (รออนุมัติ) | `SkyAndIblSystem.getIblTexture`, getter `allMeshes` ใน `envSceneKit.ts` |

**ห้ามลบ** แม้เครื่องมือ (knip) จะรายงานว่าไม่ถูกใช้ เพราะถูกเรียกผ่าน interface หรือภายใน class: `apply`, `dispose`, `setSoak`, `onScrub`, `evaluate`, `enableViscoelasticShader`, `readMeshVitalityOffset`, `getBreathWave`

- [x] **Step 1:** ลบตามตาราง แล้ว `npx tsc --noEmit` ต้องได้ 0 error
- [x] **Step 2:** build แล้วรันทุก scenario ต้องตรงกับ base
- [x] **Step 3:** Commit `chore: remove unused methods and write-only fields`

### Task 3 (รออนุมัติ): ระบบไส้ทะลักรุ่นเก่าที่ปิดไว้ — เกณฑ์ S

`visceralPhysicsEngine.ts` 3,892 → 1,999 บรรทัด flag `ENABLE_LEGACY_MELEE_VISCERAL_PROPS = false` ปิดระบบนี้ตั้งแต่ `5ecbfb8` (2026-12-04) และ 4 ทางเข้าไม่มีใครเรียกแล้ว จึงไม่ทำงานในแอปปัจจุบัน แต่การลบหมายถึงถ้าจะเปิดใช้อีกต้องกู้จาก git

- [x] **Step 1:** ลบ `handleDismemberment`, `handleSlash`, `handleStabPuncture`, `handleStabManualWithdraw` กับ interface trigger ทั้ง 3 ตัว แล้วไล่ลบ private method, ค่าคงที่ และ field ที่ `tsc` แจ้งว่าไม่ใช้จนได้ 0 error (`spawnTorsoBisection` … `buildMesenteryRibbon`)
- [x] **Step 2:** ลบ `getStumpInfo`, `isZoneSevered`, `SeveredStumpInfo` ใน `dismembermentEngine.ts` ซึ่งเหลือผู้เรียกเป็นศูนย์หลัง Step 1
- [x] **Step 3:** คงไว้: `handleFirearmShot`, `onScrub`, `commitLatestToFinal`, `update`, `reset`, `dispose`, `setOrganPhysics`, `setCharacterBounds`, `getForensicFindingsTh`
- [x] **Step 4:** รันทุก scenario ต้องตรงกับ base แล้ว commit `chore: remove disabled legacy melee visceral props`

### Task 4: CSS ที่ไม่ใช้

- [x] **Step 1:** ลบ `.organ-toggle-btn` (`main.css:1060`), `@keyframes hudFade` (`hud.css:81`), ตัวแปร `--bg-deep`, `--accent-emerald`, `--accent-red`
- [x] **Step 2:** คงไว้ `.triage-*`, `.triage-banner-*`, `.atls-*`, `.vitals-*`, `.pin-*` เพราะชื่อ class ถูกประกอบตอนรัน (เช่น `hud.ts:2376`) ค้นหาตรงๆ จะไม่เจอ
- [x] **Step 3:** scenario `ui` ต้องตรงทุกขนาดจอ แล้ว commit `chore: remove unused css`

---

## รอบที่ 2 — helper / utility

### Task 5: รวมฟังก์ชันคณิตศาสตร์ที่ซ้ำ

**Files:** Create `src/utils/math.ts`; Test `scripts/check-math-helpers.ts` (รันด้วย `node` 22 ได้ตรงๆ)

**Interfaces — Produces** (ชื่อแยกตามพฤติกรรมเมื่อเจอ NaN/Infinity):

| ฟังก์ชันใหม่ | ค่าไม่ปกติ | แทนของเดิมใน |
|---|---|---|
| `clamp(v, lo, hi)` | NaN ผ่านไป | `firearmExitWoundVisuals`, `visceralPhysicsEngine`, `impactRecoilController`, `organVitalityController`, `bulletDeformation`, `projectileVisuals` |
| `clampFinite(v, lo, hi)` | คืน `lo` | `cumulativeTraumaAnalyzer`, `organPhysics` |
| `clamp01(v)` | NaN ผ่านไป | `bloodMaterialFactory`, `projectileVisuals` |
| `clamp01Finite(v)` | คืน 0 | `dismembermentEngine`, `orificeBleedingEngine`, `slicePlan` |
| `smooth01(v)` | NaN ผ่านไป | `firearmExitWoundVisuals`, `projectileVisuals`, `clothBloodFlow`, `stabDecalLayers`, `stabHemodynamics`, และ `ease` ใน `FpsAimController`, `FpsViewmodels` |
| `smooth01Finite(v)` | คืน 0 | `ballisticsEngine`, `bulletDeformation`, `smoothstep01` ใน `slicePlan` |
| `lerp(a, b, t)` | — | `firearmExitWoundVisuals`, `FpsViewmodels` |
| `mulberry32(seed)` | — | `firearmExitWoundVisuals`, `scene/textures` (ตรงกัน 1 ล้านค่า) |
| `detHash(seed)` | — | `bloodMaterialFactory`, `visceralPhysicsEngine` |
| `hashStringToPhase(text)` | — | `organPhysics`, `organVitalityController` |
| `round2(n)` | — | `slashEngine`, `stabEngine` |

**ไม่รวม** เพราะให้ผลต่างกันอย่างน้อยหนึ่งค่า: `clamp` ใน `killCamController`, `meleeAudioEngine` (ต่างที่ −0); `clamp01` ใน `ballisticsEngine`, `bulletDeformation` (−0), `killCamTargets` (NaN → 1); `smoothstep` ใน `bloodMaterialFactory`; ทุกตัวใน `environment/` และ `shaders/`

- [ ] **Step 1:** เขียน test ที่คัดลอกตัวเดิม**ทุกสำเนา**มาเทียบกับตัวใหม่ด้วย `Object.is` บน `[NaN, Infinity, -Infinity, -0, 0, 1, -1, 0.5, 2, 1 - 1e-16]` และค่าสุ่ม 200,000 ค่า
- [ ] **Step 2:** สร้าง `utils/math.ts` จน `node scripts/check-math-helpers.ts` รายงาน mismatch = 0
- [ ] **Step 3:** เปลี่ยนทีละไฟล์เป็น import แล้วลบตัวเดิม, `tsc` ต้องผ่านทุกไฟล์
- [ ] **Step 4:** รันทุก scenario ต้องตรงกับ base แล้ว commit `refactor: share math helpers`

### Task 6: รวม helper ที่ไม่ใช่ตัวเลขล้วน

**Interfaces — Produces:**
- `utils/vec3.ts`: `isFiniteVec3(v: Vector3 | null | undefined): v is Vector3` แทน `isFiniteVec3` / `isFiniteVec` ทั้ง 9 สำเนา (ตัวใน `slashEngine` และ `killCamTargets` ถูก export อยู่ ให้แก้ import ของผู้เรียกด้วย); `toVec3Config(v: Vector3): Vec3Config` แทนใน `ballisticsEngine`, `stabEngine`
- `utils/ribbon.ts`: `interleaveDoubleSideRibbonIndices(mesh: Mesh, segmentCount: number): number` แทนใน `bloodSystem`, `visceralPhysicsEngine` (สำเนาใน `slashController` คืน 0 แทน 6 เมื่อไม่มีข้อมูล จึงคงไว้)
- `config/modelsConfig.ts`: `modelsRootUrl(): string` แทนใน `FpsViewmodels`, `weaponModelController`
- `organPhysics`, `organVitalityController` ใช้ `TOTAL_BLOOD_VOLUME_ML` จาก `medical/vitalsSimulator.ts` แทนเลข 5000 ที่ประกาศซ้ำ (ตรงกับกติกา "One blood volume" ใน `HANDOFF.md`)

- [ ] **Step 1:** ทำทีละข้อ, `tsc` ต้องผ่าน และ `npx madge --circular` ต้องไม่มีวงจรใหม่นอกจาก 3 วงจรเดิม (เป็น `import type` จึงไม่มีผลตอนรัน)
- [ ] **Step 2:** รันทุก scenario ต้องตรงกับ base แล้ว commit `refactor: share vector, ribbon and asset helpers`

### Task 7: โค้ดซ้ำภายในไฟล์ helper

- [ ] **Step 1:** `projectileVisuals.ts`: ลูปสร้าง normal map ที่ซ้ำ 2 ที่ → `writeNormalMap(height: Float32Array, size: number, strength: number, out: ImageData): void` (strength 5.5 และ 4.5 คงเดิม) และลูปเขียนแถวสีเทา → `fillGrayRow(img: ImageData, y: number, width: number, val: number): void`
- [ ] **Step 2:** `meshClassifier.ts`: ส่วนอ่านพิกเซลที่ซ้ำ → `readTexelBytes(tex: BaseTexture): Promise<{ src: Uint8Array; width: number; height: number } | null>` โดยยังเรียกอยู่ใน `try` เดิม และ warning ทั้งสองข้อความคงเดิม
- [ ] **Step 3:** `bloodParticles.ts`: ส่วนตั้งแกนทิศทาง → `private setEmissionBasis(direction: Vector3, fallbackY: number, fallbackZ: number): void` (fallback 0.2 และ 0.25 คงเดิม ห้ามรวมลูปสุ่ม เพราะเลขยกกำลังต่างกันและลำดับ `Math.random()` ต้องคงเดิม)
- [ ] **Step 4:** รันทุก scenario ต้องตรงกับ base แล้ว commit แยกไฟล์ละ 1 commit

`bladeBuilder.ts` กับ `stabDecalLayers.ts` มีโค้ด decal คล้ายกัน แต่ค่าความคลาดเคลื่อนต่างกัน (0.026 กับ 0.03) จึงไม่รวม

---

## รอบที่ 3 — logic หลักและ UI ทีละไฟล์

**กติการ่วม:** แตกเมธอดยักษ์เป็น private method **ในไฟล์เดิม** ตามลำดับบรรทัดเดิม ไม่ย้ายไฟล์ ไม่เปลี่ยน public API หนึ่งไฟล์ = หนึ่ง task = หนึ่ง commit (`refactor(<file>): split <method>`) และหยุดให้ผู้ใช้ดูหลังจบแต่ละไฟล์

**ขั้นตอนต่อไฟล์:**
- [ ] อ่านเมธอดเป้าหมายทั้งก้อน จดตัวแปรที่ใช้ข้ามช่วง และจดลำดับ `Math.random` / สร้าง mesh / register listener
- [ ] แตกทีละช่วง รัน `npx tsc --noEmit` ทุกช่วง
- [ ] `npm run build` แล้วรันทุก scenario ต้องตรงกับ base; ถ้าไม่ตรงให้ย้อนช่วงล่าสุด ห้ามปรับ baseline ตาม
- [ ] ทำ manual check ตามตาราง แล้ว commit

| Task | ไฟล์ | เมธอดเป้าหมาย (บรรทัด) | ทำอะไร | Manual check |
|---|---|---|---|---|
| 8 | `ui/hud.ts` | `bindEvents` 705, `renderShell` 616, `showShotReport` 222 | แตก `bindEvents` ตาม comment แบ่งหมวดเดิม (weapon, stab, slash, camera, menu, organ, calibration, keyboard); แตก `renderShell` เป็นฟังก์ชันคืน HTML ต่อแผง; `triageShortMap` และ HTML ของ triage banner ที่ซ้ำ 3 ที่เหลือชุดเดียว | มือถือ: ทุกปุ่ม ทุกแผง และรายงาน 3 แบบ |
| 9 | `organVitalityController.ts` | `update` 366 | แยกตามระบบ: หัวใจ, หายใจ, ทางเดินอาหาร, หลังเสียชีวิต | หัวใจเต้น/หายใจในโหมด X-Ray |
| 10 | `organPhysics.ts` | `applyCombinedTransform` 231 | แยกการคำนวณออกจากการเขียนค่าลง mesh | อวัยวะสั่นเมื่อโดนยิง |
| 11 | `meleeAudioEngine.ts` | `playSwing` 277 | แยกชั้นเสียงทีละชั้น คงลำดับสุ่ม | **ฟังเสียงจริง** เพราะ snapshot ไม่ตรวจเสียง |
| 12 | `scene/weaponModelController.ts` | `loadAndCalibrateWeapon` 292 | แยก: หา marker, วัดขนาด, จัดแกน, สร้าง rig | อาวุธทุกชิ้นหันและมีขนาดถูกต้อง |
| 13 | `scene/stabController.ts` | `executeStab` 320, `startThrustAnimation` 282 | แยก: ตรวจจุดแทง, สร้างแผล, ลงทะเบียน, animation | แทงคาไว้ แล้วดึงออก แล้ว replay |
| 14 | `scene/slashController.ts` | `startSlashAnimation` 744, `sampleWrappedSlashContour` 293, `executeSlash` 273 | แยกเส้นทาง SlicePlan กับเส้นทางแผลตื้นออกจากกัน | ฟันขาดเอว/คอ/แขน และแผลตื้น |
| 15 | `scene/bloodSystem.ts` | `createWoundSite` 439, `update` 241 | แยกเส้นทางปืน+แทง ออกจากเส้นทางฟัน | เลือดไหลและกองเลือดทั้ง 3 โหมด |
| 16 | `orificeBleedingEngine.ts` | `bindCharacter` 538 | แยกตาม comment ลำดับ 1–6 ที่มีอยู่แล้ว | เลือดออกจมูก/ปากถูกตำแหน่ง ครบ 4 ตัวละคร |
| 17 | `dismembermentEngine.ts` | `sever` 561, `update` 236 | แยก: ตัด mesh, ตัดอวัยวะ, สร้างหน้าตัด, ตั้งค่าการตก | ตัดซ้อนหลายจุดแล้วกรอ replay ย้อน |
| 18 | `scene/ballisticsEngine.ts` | `spawnShotVisuals` 776, `traceSingleProjectile` 529, `applyShotAtProgress` 340 | แยกการสร้างภาพต่อกระสุน, หมุด, ผลกับเสื้อผ้า | ลูกซองระยะใกล้/ไกล และกระสุนทะลุ/ฝัง |
| 19 | `scene/BallisticsSceneManager.ts` | `initialize` 656 | แยก `createStabController()` และ `createSlashController()` (callback ก้อนใหญ่บรรทัด 617–835 และ 863–1159) คงลำดับสร้างและ `await` | โหลดหน้าใหม่ และสลับตัวละครครบ 4 ตัว |

เรียงจากเสี่ยงน้อยไปมาก Task 8 คุ้มที่สุด ส่วน Task 17–19 เสี่ยงสุดและหยุดก่อนถึงได้โดยงานก่อนหน้าไม่เสีย

## การแบ่งงานขนาน

ผู้ใช้อนุญาตให้ใช้ subagent (Opus, effort medium) เมื่องานแยกไฟล์กันได้ ห้ามสองตัวแก้ไฟล์เดียวกัน ในรอบ 2 ให้ Task 5–6 สร้างไฟล์ `utils/` ให้เสร็จก่อน แล้วจึงแบ่งการเปลี่ยน import ตามไฟล์ ส่วนรอบ 3 แต่ละ task แตะคนละไฟล์จึงทำขนานได้ แต่ให้รวมผลและรัน scenario ทีละไฟล์

## เงื่อนไขปิดแต่ละรอบ

- [ ] `npx tsc --noEmit`, `npm run build` และทุก scenario ผ่าน
- [ ] `git diff --stat origin/main` ไม่มีไฟล์ในรายการห้ามแตะ
- [ ] อัปเดต `HANDOFF.md` (< 100 บรรทัด) และ `WORKLOG.md` แล้วเปิด PR ของรอบนั้น รอผู้ใช้ merge ก่อนเริ่มรอบถัดไป
