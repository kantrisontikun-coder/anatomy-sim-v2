import { CHARACTER_LIST, CHARACTER_PROFILES } from '../config/characters';
import {
  type CumulativeTraumaReport,
  renderCumulativeTraumaHTML,
  type ShockClassCode,
} from '../cumulativeTraumaAnalyzer';
import { AMMO_TYPES, getCompatibleAmmoForCategory } from '../data/ammoTypes';
import { ORGAN_MEDICAL_DATA, ZONE_MEDICAL_DATA } from '../data/medicalData';
import { computeBallisticsAtDistance, WEAPONS } from '../data/weapons';
import { BLADE_PRESET_LIST, getBladePreset, type BladePresetId } from '../scene/bladePresets';
import { FIREARM_MENU, onBladeMeasurementChanged } from '../config/weaponsConfig';
import type { WeaponCategory } from '../types';
import { HUD_ICONS } from './hudIcons';

/** Status-pill character label: the model name without its parenthesised subtitle. */
function shortCharName(name: string): string {
  const cut = name.indexOf(' (');
  return cut > 0 ? name.slice(0, cut) : name;
}

const FIREARM_GROUPS: readonly { category: WeaponCategory; labelTh: string }[] = [
  { category: 'pistol', labelTh: 'ปืนพก' },
  { category: 'rifle', labelTh: 'ปืนเล็กยาว / สไนเปอร์' },
  { category: 'shotgun', labelTh: 'ลูกซอง' },
];

/** Stab option label uses the GLB-measured BladeBase→BladeTip length when available. */
function stabOptionLabel(id: BladePresetId): string {
  const p = getBladePreset(id);
  return `${p.shortNameTh} ${p.bladeLengthCm} ซม.`;
}
import type { BallisticsSceneManager } from '../scene/BallisticsSceneManager';
import { mountKillCamUi } from '../scene/killCamController';
import type { StabAimDirectionMode } from '../scene/stabController';
import type { StabTraumaReport } from '../scene/stabEngine';
import type { QuickArcOrientation, SlashUiState } from '../scene/slashController';
import type { SlashTraumaReport } from '../scene/slashEngine';
import { SLASH_WEAPON_LIST, type SlashWeaponId } from '../scene/slashWeapons';
import type { OrganCategoryId } from '../scene/organManager';
import type {
  AmmoTypeId,
  BackgroundPreset,
  CalibrationConfig,
  CameraPreset,
  CharacterId,
  DebugTelemetry,
  GraphicsQualityMode,
  InteractionMode,
  OrganId,
  ReplayScrubberState,
  ShotReport,
  SimulatorMode,
  SlowMoSpeed,
  TimeLapseState,
  VitalsTimeframeMin,
  WeaponId,
} from '../types';

const ORGAN_ORDER: OrganId[] = [
  'brain',
  'heart',
  'lungs',
  'aorta',
  'esophagus',
  'stomach',
  'liver',
  'gallbladder',
  'spleen',
  'pancreas',
  'duodenum',
  'smallIntestine',
  'largeIntestine',
  'kidneys',
  'spine',
  'ribcage',
];

const SPEED_CYCLE: SlowMoSpeed[] = ['normal', 'slow', 'ultra'];
const SPEED_SHORT_LABEL: Record<SlowMoSpeed, string> = {
  normal: '0.4 วิ',
  slow: '2.0 วิ',
  ultra: '4.0 วิ',
};

const TIMELAPSE_SNAPS: VitalsTimeframeMin[] = [0, 5, 15, 30];

const FEATURED_LAYER_ORDER = ['Object_556', 'Object_560', 'Object_561'];

export class BallisticsHudController {
  private readonly root: HTMLElement;
  private readonly sceneManager: BallisticsSceneManager;

  // Mode & Crosshair
  private simFirearmBtn!: HTMLButtonElement;
  private simStabBtn!: HTMLButtonElement;
  private simSlashBtn!: HTMLButtonElement;
  private modeOrbitBtn!: HTMLButtonElement;
  private modeAimBtn!: HTMLButtonElement;
  private topbarSlashActionBtn!: HTMLButtonElement;
  private crosshairEl!: HTMLElement;
  private hitPulseEl!: HTMLElement;

  // Standalone Stab Mode Controls (collapsible popover + bottom select)
  private stabWeaponSelect!: HTMLSelectElement;
  private unsubBladeMeasure: (() => void) | null = null;
  private stabControlsPanelEl!: HTMLElement;
  private stabForceSlider!: HTMLInputElement;
  private stabForceValEl!: HTMLElement;
  private stabRollSlider!: HTMLInputElement;
  private stabRollValEl!: HTMLElement;
  private stabAimCameraBtn!: HTMLButtonElement;
  private stabAimNormalBtn!: HTMLButtonElement;
  private stabWithdrawBtn!: HTMLButtonElement;
  private stabExecuteBtn!: HTMLButtonElement;

  // Standalone Slash Mode Controls (collapsible popover + bottom select)
  private slashWeaponSelect!: HTMLSelectElement;
  private slashControlsPanelEl!: HTMLElement;
  private slashDrawBtn!: HTMLButtonElement;
  private slashClearBtn!: HTMLButtonElement;
  private slashQuickClearBtn!: HTMLButtonElement;
  private slashForceSlider!: HTMLInputElement;
  private slashForceValEl!: HTMLElement;
  private slashPitchSlider!: HTMLInputElement;
  private slashPitchValEl!: HTMLElement;
  private slashDismemberBtn!: HTMLButtonElement;
  private slashSeverHintEl!: HTMLElement;
  private slashExecuteBtn!: HTMLButtonElement;

  // Compact Melee Quick Execute Strip & Settings Toggle
  private meleeQuickStripEl!: HTMLElement;
  private meleeSettingsBtn!: HTMLButtonElement;

  // 3D Viewport Screenshot Button & Shutter Flash
  private screenshotBtn!: HTMLButtonElement;
  private screenshotFlashEl!: HTMLElement;
  private screenshotBusy = false;

  // Top status strip & utility icons
  private resetBtn!: HTMLButtonElement;
  private menuBtn!: HTMLButtonElement;
  private hudFpsBtn!: HTMLButtonElement;
  private xrayCtlEl!: HTMLElement;

  // Collapsible Dual-Mode Replay Scrubber & Time-Lapse Bar (Single Bar)
  private scrubberWrapEl!: HTMLElement;
  private scrubberExpandedEl!: HTMLElement;
  private scrubberCollapsedBtn!: HTMLButtonElement;
  private scrubberModeBtn!: HTMLButtonElement;
  private scrubberPlayBtn!: HTMLButtonElement;
  private scrubberReplayBtn!: HTMLButtonElement;
  private scrubberSlider!: HTMLInputElement;
  private scrubberPhaseEl!: HTMLElement;
  private scrubberSpeedBtn!: HTMLButtonElement;
  private scrubberCollapsed = false;
  private scrubberMode: 'slowmo' | 'timelapse' = 'slowmo';

  // Tactical action dock & vitals pill
  private weaponPillBtn!: HTMLButtonElement;
  private weaponPillLabelEl!: HTMLElement;
  private xrayBtn!: HTMLButtonElement;
  private xraySlider!: HTMLInputElement;
  private reportTriggerBtn!: HTMLButtonElement;

  // Pop-up Sheets (Weapon, Report, Menu, Calibration, Debug)
  private weaponSheetEl!: HTMLElement;
  private ammoGridEl!: HTMLElement;
  private weaponSpecBarEl!: HTMLElement;
  private distSlider!: HTMLInputElement;
  private distValEl!: HTMLElement;

  private reportSheetEl!: HTMLElement;
  private reportHeaderBadgeEl!: HTMLElement;
  private reportHeaderSubEl!: HTMLElement;
  private reportTabLatestBtn!: HTMLButtonElement;
  private reportTabCumulativeBtn!: HTMLButtonElement;
  private reportBodyEl!: HTMLElement;
  private reportCumulativeBodyEl!: HTMLElement;

  private menuDrawerEl!: HTMLElement;
  private quickCharSelect!: HTMLSelectElement;
  private organPanelBtn!: HTMLButtonElement;
  private organPanelDrawerEl!: HTMLElement;
  private organPanelCountEl!: HTMLElement;
  private organToggleOccludingBtn!: HTMLButtonElement;
  private organShowAllBtn!: HTMLButtonElement;
  private organSearchInput!: HTMLInputElement;
  private organOpacityTargetLabelEl!: HTMLElement;
  private organOpacityResetTargetBtn!: HTMLButtonElement;
  private organOpacitySlider!: HTMLInputElement;
  private organOpacityValEl!: HTMLElement;
  private organCategoryListEl!: HTMLElement;
  private autoXRayCheckbox!: HTMLInputElement;
  private skeletonCheckbox!: HTMLInputElement;
  private landmarksCheckbox!: HTMLInputElement;
  private pinsCheckbox!: HTMLInputElement;
  private soundCheckbox!: HTMLInputElement;

  private calibDrawerEl!: HTMLElement;
  private debugPanelEl!: HTMLElement;
  private debugContentEl!: HTMLElement;
  private toastEl!: HTMLElement;

  private selectedCalibOrgan: OrganId = 'heart';
  private selectedVitalsTime: VitalsTimeframeMin = 0;
  private toastTimer: number | null = null;
  /**
   * Listeners on window and on HUD elements created once are bound to this signal and removed in dispose().
   * Fragments re-rendered via innerHTML (ammo grid, layer list, trauma monitor) bind without it: their old
   * nodes are discarded together with their listeners, and a signal would keep them alive until dispose.
   */
  private readonly domListeners = new AbortController();
  private latestReport: ShotReport | null = null;
  private latestStabReport: StabTraumaReport | null = null;
  private latestSlashReport: SlashTraumaReport | null = null;
  private latestCumulativeReport: CumulativeTraumaReport | null = null;
  private lastCumulativeRenderKey = '';
  private lastTriggerWoundCount = 0;
  private organSearchQuery = '';
  /** True while a character model swap is loading: melee aim/execute controls stay disabled */
  private characterLoading = false;
  private selectedOrganItemId: string | null = null;
  private readonly expandedOrganCategories = new Set<OrganCategoryId>(['occluding']);
  /** Panel-state and FPS-visibility observers (see observeUiState), disconnected in dispose() */
  private readonly uiObservers: MutationObserver[] = [];

  constructor(root: HTMLElement, sceneManager: BallisticsSceneManager) {
    this.root = root;
    this.sceneManager = sceneManager;
    this.renderShell();
    document.body.classList.add('hud-fps-integrated');
    this.bindEvents();
    this.observeUiState();
    this.renderAmmoGrid();
    this.updateWeaponReadouts();
    this.syncModeUi(this.sceneManager.getInteractionMode());
  }

  private renderShell(): void {
    const xray = this.sceneManager.getXRayState();
    const layers = this.sceneManager.getMeshLayers();
    const activeWeaponId = this.sceneManager.getWeaponId();
    const dist = this.sceneManager.getFiringDistance();
    const activeCharId = this.sceneManager.getCharacterId();

    this.root.innerHTML = `
      <!-- Aim reticle, tap pulse & screenshot shutter flash (behind HUD panels) -->
      <div id="aim-crosshair" class="aim-crosshair hidden" aria-hidden="true">
        <div class="crosshair-ring"></div>
        <div class="crosshair-dot"></div>
      </div>
      <div id="hit-pulse" class="hit-pulse" aria-hidden="true"></div>
      <div id="screenshot-flash" class="screenshot-flash" aria-hidden="true"></div>

      <!-- TOP EDGE: slim status pill (left) + utility icons (right) -->
      <header class="hud-top">
        <div class="hud-top-left">
          <div class="hud-status hud-glass hud-interactive" role="group" aria-label="สถานะ: ตัวละคร ฉาก และมุมมอง">
            <label class="status-seg status-char" title="เลือกตัวละคร">
              <span class="status-ico">${HUD_ICONS.person}</span>
              <select id="quick-char-select" class="status-select" aria-label="ตัวละคร">
                ${CHARACTER_LIST.map(
                  (ch) => `<option value="${ch.id}" ${ch.id === activeCharId ? 'selected' : ''}>${shortCharName(ch.nameTh)}</option>`
                ).join('')}
              </select>
              <span class="status-caret">${HUD_ICONS.chevron}</span>
            </label>
            <div class="status-seg hud-env-slot"></div>
            <button type="button" id="btn-hud-fps" class="status-seg status-fps" title="โหมดต่อสู้มุมมองบุคคลที่หนึ่ง (FPS)" aria-label="เข้าสู่โหมด FPS">
              ${HUD_ICONS.fps}<span>FPS</span>
            </button>
          </div>
          <button type="button" id="btn-report-trigger" class="vitals-pill hud-glass hud-interactive hidden" aria-controls="report-sheet" aria-expanded="false" title="เปิดรายงานบาดแผลและสัญญาณชีพ"></button>
        </div>

        <div class="hud-top-right hud-interactive">
          <div class="hud-util" role="group" aria-label="ปุ่มควบคุมหลัก">
            <button type="button" id="btn-reset-shots" class="icon-btn icon-btn-danger" aria-label="รีเซ็ต" title="ล้างบาดแผล คราบเลือด และรีเซ็ตทั้งหมด (R)">${HUD_ICONS.reset}</button>
            <button type="button" id="btn-menu" class="icon-btn" aria-label="เมนู" aria-controls="menu-drawer" aria-expanded="false" title="เมนู: ตัวละคร มุมกล้อง การแสดงผล และเครื่องมือ">${HUD_ICONS.menu}</button>
          </div>
          <div class="hud-rail" role="group" aria-label="เครื่องมือมุมมอง">
            <div id="xray-ctl" class="xray-ctl${xray.enabled ? ' is-on' : ''}">
              <button type="button" id="btn-xray" class="icon-btn${xray.enabled ? ' active' : ''}" aria-label="X-Ray" aria-pressed="${xray.enabled}" title="เปิด/ปิดโหมดเอ็กซเรย์ (X-Ray)">${HUD_ICONS.xray}</button>
              <div class="xray-flyout hud-glass">
                <span class="xray-flyout-label">X-RAY</span>
                <input
                  id="slider-xray"
                  class="xray-slider"
                  type="range"
                  min="0"
                  max="100"
                  step="1"
                  value="${Math.round(xray.opacity * 100)}"
                  aria-label="ความโปร่งใสผิวโหมดเอ็กซเรย์"
                />
              </div>
            </div>
            <button type="button" id="btn-organ-panel" class="icon-btn" aria-label="ชั้นอวัยวะ" aria-controls="organ-panel-drawer" aria-expanded="false" title="เปิด/ปิดแผงควบคุมชั้นอวัยวะภายใน">${HUD_ICONS.layers}</button>
            <button type="button" id="btn-screenshot" class="icon-btn" aria-label="ถ่ายภาพหน้าจอ" title="ถ่ายภาพหน้าจอ 3 มิติ (PNG)">${HUD_ICONS.camera}</button>
          </div>
        </div>
      </header>

      <!-- LEFT SLIDE-OVER: Organ visibility layers (closed by default) -->
      <aside id="organ-panel-drawer" class="hud-drawer hud-drawer-left hud-glass-strong hud-interactive hidden" aria-label="แผงควบคุมชั้นอวัยวะ">
        <div class="drawer-head">
          <div class="drawer-title">
            <span class="drawer-kicker">ANATOMY LAYERS</span>
            <h2>ชั้นอวัยวะ</h2>
            <div id="organ-panel-count" class="drawer-sub">กำลังสแกนโครงสร้างภายใน...</div>
          </div>
          <button type="button" id="btn-close-organ-panel" class="close-btn" aria-label="ปิดชั้นอวัยวะ">${HUD_ICONS.close}</button>
        </div>
        <div class="drawer-body organ-drawer-body">
          <div class="organ-quick-row">
            <button type="button" id="btn-toggle-occluding" class="btn btn-xs organ-occluding-btn" title="ซ่อนหรือแสดงชั้นบังสายตา เช่น เยื่อแขวนกระเพาะ ซี่โครง">ซ่อนชั้นบังสายตา</button>
            <button type="button" id="btn-organ-show-all" class="btn btn-xs" title="แสดงอวัยวะทั้งหมดและรีเซ็ตความทึบแสง">แสดงทั้งหมด</button>
          </div>

          <input
            id="organ-search-input"
            class="organ-search-input"
            type="search"
            placeholder="ค้นหาอวัยวะ..."
            aria-label="ค้นหาอวัยวะ"
          />

          <div class="organ-opacity-box">
            <div class="organ-opacity-hdr">
              <span id="organ-opacity-target-label">ความทึบแสง: ชั้นบังสายตา</span>
              <button type="button" id="btn-organ-opacity-reset-target" class="btn btn-xs hidden" title="กลับไปปรับความทึบแสงทั้งหมวดชั้นบังสายตา">ชั้นบังสายตา</button>
            </div>
            <div class="organ-opacity-row">
              <input id="organ-opacity-slider" type="range" min="0" max="100" step="1" value="100" aria-label="ความทึบแสงชั้นอวัยวะ" />
              <span id="organ-opacity-val" class="slider-num">100%</span>
            </div>
          </div>

          <div id="organ-category-list" class="organ-category-list"></div>
        </div>
      </aside>

      <!-- RIGHT SLIDE-OVER: Menu (character, camera, display, tools, layers) -->
      <aside id="menu-drawer" class="hud-drawer hud-drawer-right hud-glass-strong hud-interactive hidden" aria-label="เมนูควบคุมและตั้งค่าฉาก">
        <div class="drawer-head">
          <div class="drawer-title">
            <span class="drawer-kicker">LOADOUT &amp; SCENE</span>
            <h2>เมนูควบคุม</h2>
            <div class="drawer-sub">ตัวละคร มุมกล้อง การแสดงผล เสียง และชิ้นส่วนตัวละคร</div>
          </div>
          <button type="button" id="btn-close-menu" class="close-btn" aria-label="ปิดเมนู">${HUD_ICONS.close}</button>
        </div>

        <div class="drawer-body">
          <div class="control-group">
            <span class="section-label">ตัวละคร <em>Character</em></span>
            <div class="segmented-group char-group${CHARACTER_LIST.length === 1 ? ' single-col' : ''}" role="group" aria-label="เลือกตัวละคร">
              ${CHARACTER_LIST.map(
                (ch) => `
                <button
                  type="button"
                  class="btn char-btn ${ch.id === activeCharId ? 'active' : ''}"
                  data-char="${ch.id}"
                >${ch.nameTh}</button>`
              ).join('')}
            </div>
          </div>

          <div class="control-group">
            <span class="section-label">มุมกล้อง <em>Camera</em></span>
            <div class="segmented-group full-width" role="group" aria-label="มุมกล้อง">
              <button type="button" class="btn cam-btn active" data-cam="front">ด้านหน้า</button>
              <button type="button" class="btn cam-btn" data-cam="right">ด้านขวา</button>
              <button type="button" class="btn cam-btn" data-cam="back">ด้านหลัง</button>
              <button type="button" class="btn cam-btn" data-cam="iso">มุม 3 มิติ</button>
            </div>
          </div>

          <div class="control-group">
            <span class="section-label">พื้นหลัง <em>Backdrop</em></span>
            <div class="segmented-group bg-preset-group" role="group" aria-label="เลือกพื้นหลังฉาก">
              <button type="button" class="btn bg-preset-btn active" data-bg="dark"><span class="bg-swatch bg-swatch-dark"></span>มืด</button>
              <button type="button" class="btn bg-preset-btn" data-bg="neutral"><span class="bg-swatch bg-swatch-neutral"></span>เทากลาง</button>
              <button type="button" class="btn bg-preset-btn" data-bg="light"><span class="bg-swatch bg-swatch-light"></span>สว่าง</button>
            </div>
          </div>

          <div class="control-group">
            <span class="section-label">ภาพช้า <em>Slow-Motion</em></span>
            <div class="segmented-group speed-group" role="group" aria-label="ความเร็วภาพช้า">
              <button type="button" class="btn speed-btn" data-speed="normal">ปกติ 0.4 วิ</button>
              <button type="button" class="btn speed-btn active" data-speed="slow">ช้า 2.0 วิ</button>
              <button type="button" class="btn speed-btn" data-speed="ultra">ช้ามาก 4.0 วิ</button>
            </div>
          </div>

          <div class="control-group">
            <span class="section-label">คุณภาพกราฟิก <em>Graphics</em></span>
            <div class="segmented-group char-group" role="group" aria-label="คุณภาพกราฟิก">
              <button type="button" class="btn gfx-btn active" data-gfx="high">สมจริง (สูง)</button>
              <button type="button" class="btn gfx-btn" data-gfx="smooth">ลื่นไหล (มือถือ)</button>
            </div>
          </div>

          <div class="control-group">
            <span class="section-label">การแสดงผลและเสียง <em>Display</em></span>
            <label class="layer-item switch-row">
              <span>สลับเป็นโหมดเอ็กซเรย์ (X-Ray) ทันทีเมื่อเกิดแผล</span>
              <input type="checkbox" class="switch" id="chk-auto-xray" ${this.sceneManager.isAutoXRayOnShotEnabled() ? 'checked' : ''} />
            </label>
            <label class="layer-item switch-row">
              <span>แสดงป้ายจุดเข้า / จุดออก / ฝังใน</span>
              <input type="checkbox" class="switch" id="chk-pins" checked />
            </label>
            <label class="layer-item switch-row">
              <span>แสดงโครงกระดูก (ซี่โครงและสันหลัง)</span>
              <input type="checkbox" class="switch" id="chk-skeleton" checked />
            </label>
            <label class="layer-item switch-row">
              <span>แสดงป้ายระนาบกายวิภาค (Landmarks)</span>
              <input type="checkbox" class="switch" id="chk-landmarks" />
            </label>
            <label class="layer-item switch-row">
              <span>เสียงยิงปืนสังเคราะห์</span>
              <input type="checkbox" class="switch" id="chk-sound" checked />
            </label>
          </div>

          <div class="control-group">
            <span class="section-label">เครื่องมือ <em>Tools</em></span>
            <div class="menu-btn-grid">
              <button type="button" id="btn-replay" class="btn">ดูซ้ำนัดล่าสุด</button>
              <button type="button" id="btn-open-calib" class="btn">ปรับตำแหน่งอวัยวะ</button>
              <button type="button" id="btn-toggle-debug" class="btn">ข้อมูลดีบัก</button>
            </div>
          </div>

          <div class="control-group control-group-last">
            <div class="panel-header-row">
              <span id="layers-count-label" class="section-label">ชิ้นส่วนตัวละคร (${layers.length} ชิ้น)</span>
              <div class="panel-header-actions">
                <button type="button" id="btn-hide-outer" class="btn btn-xs">ซ่อนผม/ผ้า</button>
                <button type="button" id="btn-show-all-layers" class="btn btn-xs">แสดงทั้งหมด</button>
              </div>
            </div>
            <div id="layer-list" class="layer-list"></div>
          </div>
        </div>
      </aside>

      <!-- RIGHT SLIDE-OVER: Organ calibration -->
      <aside id="calib-drawer" class="hud-drawer hud-drawer-right hud-glass-strong hud-interactive hidden" aria-label="ปรับตำแหน่งอวัยวะ">
        <div class="drawer-head">
          <div class="drawer-title">
            <span class="drawer-kicker">CALIBRATION</span>
            <h2>ปรับตำแหน่งอวัยวะ</h2>
            <div class="drawer-sub">จัดแนวกลุ่มอวัยวะและระยะชดเชยรายอวัยวะ</div>
          </div>
          <button type="button" id="btn-close-calib" class="close-btn" aria-label="ปิด">${HUD_ICONS.close}</button>
        </div>

        <div class="drawer-body">
          <div class="control-group">
            <span class="section-label">ตำแหน่งกลุ่มอวัยวะ (เมตร)</span>
            ${this.makeSliderHtml('calib-pos-x', 'แกน X', -0.25, 0.25, 0.002)}
            ${this.makeSliderHtml('calib-pos-y', 'แกน Y', 0.75, 1.35, 0.002)}
            ${this.makeSliderHtml('calib-pos-z', 'แกน Z', -0.20, 0.20, 0.002)}
          </div>

          <div class="control-group">
            <span class="section-label">ขนาดกลุ่มอวัยวะ</span>
            ${this.makeSliderHtml('calib-scl-x', 'ขนาด X', 0.3, 1.5, 0.01)}
            ${this.makeSliderHtml('calib-scl-y', 'ขนาด Y', 0.4, 1.5, 0.01)}
            ${this.makeSliderHtml('calib-scl-z', 'ขนาด Z', 0.3, 1.5, 0.01)}
          </div>

          <div class="control-group">
            <span class="section-label">ระยะชดเชยรายอวัยวะ</span>
            <select id="calib-organ-select" class="select-input">
              ${ORGAN_ORDER.map(
                (id) => `<option value="${id}">${ORGAN_MEDICAL_DATA[id].nameTh}</option>`
              ).join('')}
            </select>
            ${this.makeSliderHtml('calib-org-x', 'ชดเชย X', -0.06, 0.06, 0.001)}
            ${this.makeSliderHtml('calib-org-y', 'ชดเชย Y', -0.06, 0.06, 0.001)}
            ${this.makeSliderHtml('calib-org-z', 'ชดเชย Z', -0.06, 0.06, 0.001)}
          </div>

          <div class="calib-actions">
            <button type="button" id="btn-calib-reset" class="btn">รีเซ็ตค่าเริ่มต้น</button>
            <button type="button" id="btn-calib-copy" class="btn active">คัดลอกค่า JSON</button>
          </div>
        </div>
      </aside>

      <!-- Debug telemetry (opened from Menu → Tools) -->
      <section id="debug-panel" class="debug-panel hud-glass-strong hud-interactive hidden" aria-label="ข้อมูลดีบักระบบ">
        <div class="panel-header-row">
          <span class="section-label">ข้อมูลดีบัก <em>Debug</em></span>
          <button type="button" id="btn-close-debug" class="close-btn" aria-label="ปิด">${HUD_ICONS.close}</button>
        </div>
        <pre id="debug-content" class="debug-pre">พร้อมทำงาน</pre>
      </section>

      <!-- BOTTOM: popovers + replay scrubber + tactical action dock -->
      <div class="hud-bottom">
        <div id="hud-toast" class="toast" role="status" aria-live="polite"></div>

        <!-- Wound & vitals report (expands from the vitals pill) -->
        <section id="report-sheet" class="report-panel hud-glass-strong hud-interactive hidden" aria-label="รายงานนิติเวชและสัญญาณชีพ">
          <div class="report-sheet-top">
            <div class="report-header-row">
              <div class="report-header-left">
                <span id="report-triage-pill" class="triage-pill triage-idle">รายงานนิติเวช</span>
                <span id="report-header-sub" class="report-header-sub">ยังไม่มีข้อมูลบาดแผล</span>
              </div>
              <button type="button" id="btn-close-report" class="close-btn" aria-label="พับรายงาน">${HUD_ICONS.close}</button>
            </div>
            <div class="report-tab-bar" role="tablist" aria-label="สลับมุมมองรายงานบาดแผล">
              <button type="button" id="btn-report-tab-latest" class="report-tab-btn active" role="tab" aria-selected="true">แผลล่าสุด</button>
              <button type="button" id="btn-report-tab-cumulative" class="report-tab-btn" role="tab" aria-selected="false">วิเคราะห์สะสม (Physio &amp; Forensic)</button>
            </div>
          </div>
          <div id="report-body" class="report-body"></div>
          <div id="report-cumulative-body" class="report-body hidden"></div>
        </section>

        <!-- Loadout popover: firearm, ammo & distance -->
        <section id="weapon-sheet" class="popup-sheet dock-popover hud-glass-strong hud-interactive hidden" aria-label="เลือกปืน กระสุน และระยะยิง">
          <div class="sheet-top-header">
            <div>
              <span class="drawer-kicker">FIREARM LOADOUT</span>
              <strong>ปืน กระสุน และระยะยิง</strong>
            </div>
            <button type="button" id="btn-close-weapon-sheet" class="close-btn" aria-label="ปิด">${HUD_ICONS.close}</button>
          </div>

          ${FIREARM_GROUPS.map((group) => {
            const items = FIREARM_MENU.filter((f) => f.ballistics.category === group.category);
            if (items.length === 0) return '';
            return `
          <div class="ammo-section-label">${group.labelTh}</div>
          <div class="weapon-grid" role="radiogroup" aria-label="${group.labelTh}">
            ${items
              .map(
                (f) => `
              <button
                type="button"
                class="weapon-card ${f.id === activeWeaponId ? 'active' : ''}"
                data-weapon="${f.id}"
                title="${f.ballistics.summaryTh}"
              >
                <span class="weapon-name">${f.nameTh}</span>
                <span class="weapon-sub">${f.ballistics.caliber}</span>
              </button>`
              )
              .join('')}
          </div>`;
          }).join('')}

          <div class="ammo-section-label">ชนิดกระสุน</div>
          <div id="ammo-grid" class="ammo-grid" role="radiogroup" aria-label="เลือกชนิดกระสุน"></div>

          <div id="weapon-spec-bar" class="weapon-spec-bar"></div>

          <div class="distance-slider-box">
            <label for="slider-distance">ระยะยิง</label>
            <input id="slider-distance" type="range" min="0.05" max="50" step="0.05" value="${dist}" />
            <span id="val-distance" class="slider-num">${dist} ม.</span>
          </div>
        </section>

        <!-- Loadout popover: stab settings -->
        <section id="stab-controls-panel" class="popup-sheet dock-popover melee-settings-sheet hud-glass-strong hud-interactive hidden" aria-label="ปรับแต่งโหมดแทง">
          <div class="sheet-top-header">
            <div>
              <span class="drawer-kicker">STAB SETTINGS</span>
              <strong>ปรับแต่งการแทง</strong>
            </div>
            <button type="button" id="btn-close-stab-settings" class="close-btn" aria-label="ปิด">${HUD_ICONS.close}</button>
          </div>

          <div class="stab-sliders-row">
            <div class="stab-slider-cell">
              <div class="stab-slider-hdr">
                <label for="slider-stab-force">แรงแทง</label>
                <span id="val-stab-force" class="slider-num">260 นิวตัน</span>
              </div>
              <input id="slider-stab-force" type="range" min="50" max="600" step="5" value="260" />
            </div>
            <div class="stab-slider-cell">
              <div class="stab-slider-hdr">
                <label for="slider-stab-roll">มุมหมุนใบมีด</label>
                <span id="val-stab-roll" class="slider-num">0°</span>
              </div>
              <input id="slider-stab-roll" type="range" min="-180" max="180" step="1" value="0" />
            </div>
          </div>

          <div class="stab-actions-row">
            <div class="segmented-group stab-aim-group" role="group" aria-label="ทิศทางการแทง">
              <button type="button" id="btn-stab-aim-camera" class="btn btn-xs active" title="แทงตามแนวสายตากล้อง">ตามมุมกล้อง</button>
              <button type="button" id="btn-stab-aim-normal" class="btn btn-xs" title="แทงตั้งฉากกับพื้นผิวร่างกาย">ตั้งฉากผิว</button>
            </div>
            <button type="button" id="btn-stab-withdraw" class="btn btn-xs stab-withdraw-btn" title="สลับระหว่างปักคาไว้ (เลือดออก 1×) กับดึงอาวุธออก (เลือดออก ×2 สูญเสียแรงกดห้ามเลือด)">ปักคาไว้ (เลือดออก 1×)</button>
          </div>
        </section>

        <!-- Loadout popover: slash settings -->
        <section id="slash-controls-panel" class="popup-sheet dock-popover melee-settings-sheet slash-controls-panel hud-glass-strong hud-interactive hidden" aria-label="ปรับแต่งโหมดฟันและสับ">
          <div class="sheet-top-header">
            <div>
              <span class="drawer-kicker">SLASH SETTINGS</span>
              <strong>ปรับแต่งการฟัน / สับ</strong>
            </div>
            <button type="button" id="btn-close-slash-settings" class="close-btn" aria-label="ปิด">${HUD_ICONS.close}</button>
          </div>

          <div class="stab-sliders-row">
            <div class="stab-slider-cell">
              <div class="stab-slider-hdr">
                <label for="slider-slash-force">แรงเหวี่ยงฟัน</label>
                <span id="val-slash-force" class="slider-num">900 นิวตัน</span>
              </div>
              <input id="slider-slash-force" type="range" min="80" max="1500" step="10" value="900" />
            </div>
            <div class="stab-slider-cell">
              <div class="stab-slider-hdr">
                <label for="slider-slash-pitch">มุมเอียงใบมีด</label>
                <span id="val-slash-pitch" class="slider-num">0°</span>
              </div>
              <input id="slider-slash-pitch" type="range" min="-45" max="45" step="1" value="0" />
            </div>
          </div>

          <div class="stab-actions-row">
            <button type="button" id="btn-slash-draw" class="btn btn-xs slash-draw-btn" title="ลากนิ้วข้ามร่างกายเพื่อวาดแนวฟัน">วาดเส้นฟัน</button>
            <button type="button" id="btn-slash-clear" class="btn btn-xs" title="ล้างเฉพาะเส้นร่างแนวฟันที่ยังไม่ฟัน (แผลที่ฟันแล้วจะไม่หาย)">ล้างเส้นร่าง</button>
            <button type="button" id="btn-slash-dismember" class="btn btn-xs slash-dismember-btn active" title="เปิด/ปิดระบบตัดขาดแขน ขา ลำคอ หรือลำตัวตามหลักชีวกลศาสตร์">ตัดขาด: เปิด</button>
          </div>

          <div class="segmented-group slash-quick-group" role="group" aria-label="แนวฟันด่วน">
            <button type="button" class="btn btn-xs slash-quick-btn active" data-quick-arc="horizontal" title="วางแนวฟันแนวนอนเมื่อแตะร่างกาย">แนวนอน</button>
            <button type="button" class="btn btn-xs slash-quick-btn" data-quick-arc="diag_down" title="วางแนวฟันเฉียงลงเมื่อแตะร่างกาย">เฉียงลง</button>
            <button type="button" class="btn btn-xs slash-quick-btn" data-quick-arc="diag_up" title="วางแนวฟันเฉียงขึ้นเมื่อแตะร่างกาย">เฉียงขึ้น</button>
          </div>
        </section>

        <!-- Replay scrubber & blood time-lapse (appears after the first wound) -->
        <div id="replay-scrubber-wrap" class="replay-scrubber-wrap hidden">
          <div id="replay-scrubber-bar" class="replay-scrubber hud-glass hud-interactive">
            <button type="button" id="btn-scrubber-mode" class="scrubber-mode-btn" title="สลับระหว่าง ภาพช้า กับ ไทม์แลปส์เลือดและชีพจร (+เวลา)">⏱ วิถี</button>
            <button type="button" id="btn-scrubber-play" class="scrubber-icon-btn" title="เล่น / หยุด">▶</button>
            <button type="button" id="btn-scrubber-replay" class="scrubber-icon-btn" title="เล่นซ้ำตั้งแต่ต้น">↺</button>
            <div class="scrubber-track-col">
              <div class="scrubber-meta-row">
                <span id="scrubber-phase" class="scrubber-phase">1/3 พุ่งผ่านอากาศ</span>
              </div>
              <input
                id="slider-scrubber"
                class="scrubber-slider"
                type="range"
                min="0"
                max="1000"
                step="1"
                value="0"
                aria-label="เลื่อนดูภาพช้าหรือไทม์แลปส์การเสียเลือด"
              />
            </div>
            <button type="button" id="btn-scrubber-speed" class="scrubber-speed-btn" title="สลับความเร็วภาพช้า / ข้ามเวลา">2.0 วิ</button>
            <button type="button" id="btn-killcam" class="scrubber-killcam-btn" title="Kill-Cam: กล้องติดตามบาดแผล" aria-label="Kill-Cam" aria-pressed="false">🎥</button>
            <button type="button" id="btn-scrubber-collapse" class="scrubber-collapse-btn" title="พับแถบเวลา" aria-label="พับแถบเวลา">${HUD_ICONS.chevron}</button>
          </div>
          <button type="button" id="btn-scrubber-expand" class="scrubber-expand-pill hud-glass hud-interactive hidden" title="เปิดแถบควบคุมภาพช้าและไทม์แลปส์เลือด">
            ⏱ ไทม์ไลน์
          </button>
        </div>

        <!-- Melee cues (sever hint + clear sketched arc) -->
        <div id="melee-quick-action-strip" class="melee-cue-strip hidden">
          <div id="slash-sever-hint" class="slash-sever-hint hidden" role="status" aria-live="polite">⚡ ตัดขาดได้</div>
          <button type="button" id="btn-slash-quick-clear" class="btn btn-xs melee-quick-clear-btn hidden" title="ล้างเส้นร่างแนวฟัน">✕ ล้างเส้น</button>
        </div>

        <!-- Tactical action dock: combat mode · loadout · view / execute -->
        <nav class="action-dock hud-glass hud-interactive" aria-label="แถบควบคุมการโจมตี">
          <div class="dock-modes seg" role="group" aria-label="เลือกโหมดการจำลอง">
            <button type="button" id="btn-sim-firearm" class="seg-btn active" aria-pressed="true" title="โหมดอาวุธปืนและวิถีกระสุน (Firearm)">${HUD_ICONS.gun}<span class="btn-label">ปืน</span></button>
            <button type="button" id="btn-sim-stab" class="seg-btn" aria-pressed="false" title="โหมดอาวุธแทง (Stab)">${HUD_ICONS.stab}<span class="btn-label">แทง</span></button>
            <button type="button" id="btn-sim-slash" class="seg-btn" aria-pressed="false" title="โหมดฟันและสับ (Slash)">${HUD_ICONS.slash}<span class="btn-label">ฟัน</span></button>
          </div>

          <div class="dock-loadout">
            <button type="button" id="btn-weapon-sheet" class="loadout-pill" aria-controls="weapon-sheet" aria-expanded="false" title="เปลี่ยนปืน กระสุน และปรับระยะยิง">
              <span id="weapon-pill-label" class="loadout-label">G19 FMJ · 5 ม.</span>
              <span class="loadout-caret">${HUD_ICONS.chevron}</span>
            </button>

            <select
              id="stab-weapon-select"
              class="loadout-select hidden"
              aria-label="เลือกอาวุธมีดแทง"
              title="เลือกอาวุธแทง"
            >
              <optgroup label="อาวุธประชิด">
              ${BLADE_PRESET_LIST.map(
                (b) =>
                  `<option value="${b.id}" ${b.id === 'katana' ? 'selected' : ''}>${stabOptionLabel(b.id)}</option>`
              ).join('')}
              </optgroup>
            </select>

            <select
              id="slash-weapon-select"
              class="loadout-select hidden"
              aria-label="เลือกอาวุธฟันและสับ"
              title="เลือกอาวุธฟันและสับ"
            >
              <optgroup label="อาวุธประชิด">
              ${SLASH_WEAPON_LIST.map(
                (w) =>
                  `<option value="${w.id}" ${w.id === 'katana' ? 'selected' : ''}>${w.shortNameTh} (${w.woundClass === 'chop' ? `สับ ≤${w.maxContactLengthCm}ซม.` : `ลึก ${w.maxBaseCutDepthCm}ซม.`})</option>`
              ).join('')}
              </optgroup>
            </select>

            <button
              type="button"
              id="btn-melee-settings"
              class="icon-btn icon-btn-sm hidden"
              aria-label="ปรับแต่งอาวุธประชิด"
              aria-expanded="false"
              title="ปรับแต่งแรง มุมใบมีด และตัวเลือกเพิ่มเติม"
            >${HUD_ICONS.gear}</button>
          </div>

          <div class="dock-actions">
            <div class="seg dock-view-seg" role="group" aria-label="มุมมองและการเล็ง">
              <button type="button" id="btn-mode-orbit" class="seg-btn active" aria-label="หมุนดู" title="หมุนดูรอบตัวละคร">${HUD_ICONS.orbit}<span class="btn-label">หมุน</span></button>
              <button type="button" id="btn-mode-aim" class="seg-btn" aria-label="เล็งยิง" title="โหมดเล็งยิง: แตะตัวละครเพื่อยิง (Space)">${HUD_ICONS.aim}<span class="btn-label">เล็ง</span></button>
              <button type="button" id="btn-topbar-slash-action" class="seg-btn hidden" aria-label="วาดเส้นฟัน" aria-pressed="false" title="ลากนิ้วข้ามตัวละครเพื่อวาดเส้นแนวฟัน">${HUD_ICONS.draw}<span class="btn-label">วาด</span></button>
            </div>
            <button type="button" id="btn-stab-execute" class="dock-exec hidden" disabled title="แทงตามจุดที่เล็งไว้ (แตะร่างกายเพื่อเลือกจุด)">${HUD_ICONS.stab}<span class="btn-label">แทง</span></button>
            <button type="button" id="btn-slash-execute" class="dock-exec hidden" disabled title="ฟันตามแนวที่กำหนด">${HUD_ICONS.slash}<span class="btn-label">ฟัน</span></button>
          </div>
        </nav>
      </div>
    `;

    this.simFirearmBtn = this.root.querySelector('#btn-sim-firearm')!;
    this.simStabBtn = this.root.querySelector('#btn-sim-stab')!;
    this.simSlashBtn = this.root.querySelector('#btn-sim-slash')!;
    this.modeOrbitBtn = this.root.querySelector('#btn-mode-orbit')!;
    this.modeAimBtn = this.root.querySelector('#btn-mode-aim')!;
    this.topbarSlashActionBtn = this.root.querySelector('#btn-topbar-slash-action')!;
    this.crosshairEl = this.root.querySelector('#aim-crosshair')!;
    this.hitPulseEl = this.root.querySelector('#hit-pulse')!;
    this.screenshotBtn = this.root.querySelector('#btn-screenshot')!;
    this.screenshotFlashEl = this.root.querySelector('#screenshot-flash')!;

    this.stabWeaponSelect = this.root.querySelector('#stab-weapon-select')!;
    this.unsubBladeMeasure?.();
    this.unsubBladeMeasure = onBladeMeasurementChanged(() => {
      this.stabWeaponSelect.querySelectorAll('option').forEach((opt) => {
        opt.textContent = stabOptionLabel(opt.value as BladePresetId);
      });
    });
    this.stabControlsPanelEl = this.root.querySelector('#stab-controls-panel')!;
    this.stabForceSlider = this.root.querySelector('#slider-stab-force')!;
    this.stabForceValEl = this.root.querySelector('#val-stab-force')!;
    this.stabRollSlider = this.root.querySelector('#slider-stab-roll')!;
    this.stabRollValEl = this.root.querySelector('#val-stab-roll')!;
    this.stabAimCameraBtn = this.root.querySelector('#btn-stab-aim-camera')!;
    this.stabAimNormalBtn = this.root.querySelector('#btn-stab-aim-normal')!;
    this.stabWithdrawBtn = this.root.querySelector('#btn-stab-withdraw')!;
    this.stabExecuteBtn = this.root.querySelector('#btn-stab-execute')!;

    this.slashWeaponSelect = this.root.querySelector('#slash-weapon-select')!;
    this.slashControlsPanelEl = this.root.querySelector('#slash-controls-panel')!;
    this.slashDrawBtn = this.root.querySelector('#btn-slash-draw')!;
    this.slashClearBtn = this.root.querySelector('#btn-slash-clear')!;
    this.slashQuickClearBtn = this.root.querySelector('#btn-slash-quick-clear')!;
    this.slashForceSlider = this.root.querySelector('#slider-slash-force')!;
    this.slashForceValEl = this.root.querySelector('#val-slash-force')!;
    this.slashPitchSlider = this.root.querySelector('#slider-slash-pitch')!;
    this.slashPitchValEl = this.root.querySelector('#val-slash-pitch')!;
    this.slashDismemberBtn = this.root.querySelector('#btn-slash-dismember')!;
    this.slashSeverHintEl = this.root.querySelector('#slash-sever-hint')!;
    this.slashExecuteBtn = this.root.querySelector('#btn-slash-execute')!;

    this.meleeQuickStripEl = this.root.querySelector('#melee-quick-action-strip')!;
    this.meleeSettingsBtn = this.root.querySelector('#btn-melee-settings')!;

    this.resetBtn = this.root.querySelector('#btn-reset-shots')!;
    this.menuBtn = this.root.querySelector('#btn-menu')!;
    this.hudFpsBtn = this.root.querySelector('#btn-hud-fps')!;
    this.xrayCtlEl = this.root.querySelector('#xray-ctl')!;

    this.scrubberWrapEl = this.root.querySelector('#replay-scrubber-wrap')!;
    this.scrubberExpandedEl = this.root.querySelector('#replay-scrubber-bar')!;
    this.scrubberCollapsedBtn = this.root.querySelector('#btn-scrubber-expand')!;
    this.scrubberModeBtn = this.root.querySelector('#btn-scrubber-mode')!;
    this.scrubberPlayBtn = this.root.querySelector('#btn-scrubber-play')!;
    this.scrubberReplayBtn = this.root.querySelector('#btn-scrubber-replay')!;
    this.scrubberSlider = this.root.querySelector('#slider-scrubber')!;
    this.scrubberPhaseEl = this.root.querySelector('#scrubber-phase')!;
    this.scrubberSpeedBtn = this.root.querySelector('#btn-scrubber-speed')!;
    mountKillCamUi(this.root, this.sceneManager.killCam);

    this.weaponPillBtn = this.root.querySelector('#btn-weapon-sheet')!;
    this.weaponPillLabelEl = this.root.querySelector('#weapon-pill-label')!;
    this.xrayBtn = this.root.querySelector('#btn-xray')!;
    this.xraySlider = this.root.querySelector('#slider-xray')!;
    this.reportTriggerBtn = this.root.querySelector('#btn-report-trigger')!;

    this.weaponSheetEl = this.root.querySelector('#weapon-sheet')!;
    this.ammoGridEl = this.root.querySelector('#ammo-grid')!;
    this.weaponSpecBarEl = this.root.querySelector('#weapon-spec-bar')!;
    this.distSlider = this.root.querySelector('#slider-distance')!;
    this.distValEl = this.root.querySelector('#val-distance')!;

    this.reportSheetEl = this.root.querySelector('#report-sheet')!;
    this.reportHeaderBadgeEl = this.root.querySelector('#report-triage-pill')!;
    this.reportHeaderSubEl = this.root.querySelector('#report-header-sub')!;
    this.reportTabLatestBtn = this.root.querySelector('#btn-report-tab-latest')!;
    this.reportTabCumulativeBtn = this.root.querySelector('#btn-report-tab-cumulative')!;
    this.reportBodyEl = this.root.querySelector('#report-body')!;
    this.reportCumulativeBodyEl = this.root.querySelector('#report-cumulative-body')!;

    this.menuDrawerEl = this.root.querySelector('#menu-drawer')!;
    this.quickCharSelect = this.root.querySelector('#quick-char-select')!;
    this.organPanelBtn = this.root.querySelector('#btn-organ-panel')!;
    this.organPanelDrawerEl = this.root.querySelector('#organ-panel-drawer')!;
    this.organPanelCountEl = this.root.querySelector('#organ-panel-count')!;
    this.organToggleOccludingBtn = this.root.querySelector('#btn-toggle-occluding')!;
    this.organShowAllBtn = this.root.querySelector('#btn-organ-show-all')!;
    this.organSearchInput = this.root.querySelector('#organ-search-input')!;
    this.organOpacityTargetLabelEl = this.root.querySelector('#organ-opacity-target-label')!;
    this.organOpacityResetTargetBtn = this.root.querySelector('#btn-organ-opacity-reset-target')!;
    this.organOpacitySlider = this.root.querySelector('#organ-opacity-slider')!;
    this.organOpacityValEl = this.root.querySelector('#organ-opacity-val')!;
    this.organCategoryListEl = this.root.querySelector('#organ-category-list')!;
    this.autoXRayCheckbox = this.root.querySelector('#chk-auto-xray')!;
    this.skeletonCheckbox = this.root.querySelector('#chk-skeleton')!;
    this.landmarksCheckbox = this.root.querySelector('#chk-landmarks')!;
    this.pinsCheckbox = this.root.querySelector('#chk-pins')!;
    this.soundCheckbox = this.root.querySelector('#chk-sound')!;

    this.calibDrawerEl = this.root.querySelector('#calib-drawer')!;
    this.debugPanelEl = this.root.querySelector('#debug-panel')!;
    this.debugContentEl = this.root.querySelector('#debug-content')!;
    this.toastEl = this.root.querySelector('#hud-toast')!;

    this.syncCalibrationInputs(this.sceneManager.getCalibration());
  }

  private makeSliderHtml(id: string, label: string, min: number, max: number, step: number): string {
    return `
      <div class="slider-row">
        <label for="${id}">${label}</label>
        <input id="${id}" type="range" min="${min}" max="${max}" step="${step}" value="0" />
        <span id="${id}-num" class="slider-num">0</span>
      </div>
    `;
  }

  /** Every Orbit-mode popover/drawer the HUD owns (the environment drawer belongs to EnvironmentHud). */
  private getPopupPanels(): HTMLElement[] {
    return [
      this.menuDrawerEl,
      this.organPanelDrawerEl,
      this.calibDrawerEl,
      this.weaponSheetEl,
      this.reportSheetEl,
      this.stabControlsPanelEl,
      this.slashControlsPanelEl,
    ];
  }

  /**
   * Closes every popover except `except`. `'env'` keeps the environment drawer (opened from the status pill).
   * Uses toggle(…, true) so already-closed panels produce no attribute mutation (keeps the observers quiet).
   */
  private closeAllPopups(except?: HTMLElement | 'env'): void {
    for (const p of this.getPopupPanels()) {
      if (p !== except) p.classList.toggle('hidden', true);
    }
    if (except !== 'env') this.closeEnvironmentDrawer();
    this.syncPopupTriggers();
  }

  /** The environment drawer is owned by EnvironmentHud: close it through its own close button. */
  private closeEnvironmentDrawer(): void {
    this.root.querySelector<HTMLButtonElement>('.env-hud-drawer:not(.hidden) .env-hud-close')?.click();
  }

  private hasOpenLayer(): boolean {
    return (
      this.getPopupPanels().some((p) => !p.classList.contains('hidden')) ||
      !this.debugPanelEl.classList.contains('hidden') ||
      this.root.querySelector('.env-hud-drawer:not(.hidden)') !== null
    );
  }

  /** Mirrors each popover's open state onto its trigger (active state + aria-expanded). */
  private syncPopupTriggers(): void {
    const pairs: ReadonlyArray<readonly [HTMLElement, HTMLElement]> = [
      [this.menuBtn, this.menuDrawerEl],
      [this.organPanelBtn, this.organPanelDrawerEl],
      [this.weaponPillBtn, this.weaponSheetEl],
      [this.reportTriggerBtn, this.reportSheetEl],
    ];
    for (const [btn, panel] of pairs) {
      const open = !panel.classList.contains('hidden');
      btn.classList.toggle('active', open);
      btn.setAttribute('aria-expanded', String(open));
    }
    const meleeOpen =
      !this.stabControlsPanelEl.classList.contains('hidden') || !this.slashControlsPanelEl.classList.contains('hidden');
    this.meleeSettingsBtn.classList.toggle('active', meleeOpen);
    this.meleeSettingsBtn.setAttribute('aria-expanded', String(meleeOpen));
  }

  /**
   * Keeps triggers in sync whichever code path opens/closes a panel, and collapses every Orbit panel when
   * FPS mode hides #hud-root (so the HUD comes back clean, never with stale drawers, after Exit FPS).
   */
  private observeUiState(): void {
    const panelObserver = new MutationObserver(() => this.syncPopupTriggers());
    for (const p of this.getPopupPanels()) {
      panelObserver.observe(p, { attributes: true, attributeFilter: ['class'] });
    }
    const hudVisibilityObserver = new MutationObserver(() => {
      if (this.root.style.display !== 'none') return;
      this.closeAllPopups();
      this.debugPanelEl.classList.toggle('hidden', true);
    });
    hudVisibilityObserver.observe(this.root, { attributes: true, attributeFilter: ['style'] });
    this.uiObservers.push(panelObserver, hudVisibilityObserver);
    this.syncPopupTriggers();
  }

  /** Updates a dock button's text label without wiping its icon. */
  private setBtnLabel(btn: HTMLButtonElement, text: string): void {
    const label = btn.querySelector<HTMLElement>('.btn-label');
    if (label) label.textContent = text;
    else btn.textContent = text;
  }

  private async handleScreenshotCapture(): Promise<void> {
    if (this.screenshotBusy) return;
    this.screenshotBusy = true;
    this.screenshotBtn.disabled = true;

    // Brief subtle camera-shutter flash animation
    this.screenshotFlashEl.classList.remove('active');
    void this.screenshotFlashEl.offsetWidth;
    this.screenshotFlashEl.classList.add('active');

    try {
      const dataUrl = await this.sceneManager.captureScreenshotDataUrl();
      const now = new Date();
      const pad = (n: number) => String(n).padStart(2, '0');
      const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
      const filename = `trauma-sim-${stamp}.png`;

      const link = document.createElement('a');
      link.href = dataUrl;
      link.download = filename;
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);

      this.showToast('บันทึกภาพหน้าจอแล้ว');
    } catch (err) {
      console.error('[Screenshot] Capture failed:', err);
      this.showToast('ไม่สามารถบันทึกภาพหน้าจอได้');
    } finally {
      this.screenshotBusy = false;
      this.screenshotBtn.disabled = false;
    }
  }

  private bindEvents(): void {
    // 3D Viewport Screenshot button
    this.screenshotBtn.addEventListener('click', () => {
      void this.handleScreenshotCapture();
    }, { signal: this.domListeners.signal });

    // Status-pill FPS button drives the FPS module's own toggle (kept hidden via body.hud-fps-integrated)
    this.hudFpsBtn.addEventListener('click', () => {
      this.closeAllPopups();
      document.getElementById('fps-toggle-btn')?.click();
    }, { signal: this.domListeners.signal });

    // Opening the environment drawer (status pill) closes the HUD's own popovers: one layer at a time
    this.root.addEventListener('click', (ev) => {
      const target = ev.target as HTMLElement | null;
      if (target?.closest('.env-hud-trigger')) this.closeAllPopups('env');
    }, { capture: true, signal: this.domListeners.signal });

    // Simulator Mode switcher (Firearm vs Standalone Stab Mode vs Slash Mode)
    this.simFirearmBtn.addEventListener('click', () => {
      this.closeAllPopups();
      this.sceneManager.setSimulatorMode('firearm');
      this.showToast('โหมดอาวุธปืน (Firearm): แตะปุ่ม "เล็ง" แล้วแตะร่างกายเพื่อยิง (บาดแผลเดิมยังคงอยู่)');
    }, { signal: this.domListeners.signal });
    this.simStabBtn.addEventListener('click', () => {
      this.closeAllPopups();
      this.sceneManager.setSimulatorMode('stab');
      this.showToast('โหมดมีดแทง (Stab): แตะบนร่างกายเพื่อเลือกจุดแทง แล้วกด "แทง" (บาดแผลเดิมยังคงอยู่)');
    }, { signal: this.domListeners.signal });
    this.simSlashBtn.addEventListener('click', () => {
      this.closeAllPopups();
      this.sceneManager.setSimulatorMode('slash');
      this.showToast('โหมดฟัน/สับ (Slash): แตะร่างกายเพื่อวางแนวฟันด่วน หรือกด "วาด" (บาดแผลสะสมต่อเนื่อง)');
    }, { signal: this.domListeners.signal });

    // Collapsible Melee Settings Popover toggle (collapsed by default on mobile)
    this.meleeSettingsBtn.addEventListener('click', () => {
      const simMode = this.sceneManager.getSimulatorMode();
      const targetPanel =
        simMode === 'stab'
          ? this.stabControlsPanelEl
          : simMode === 'slash'
            ? this.slashControlsPanelEl
            : null;
      if (!targetPanel) return;
      const willOpen = targetPanel.classList.contains('hidden');
      this.closeAllPopups(willOpen ? targetPanel : undefined);
      targetPanel.classList.toggle('hidden', !willOpen);
      this.meleeSettingsBtn.classList.toggle('active', willOpen);
    }, { signal: this.domListeners.signal });
    this.root.querySelector('#btn-close-stab-settings')?.addEventListener('click', () => {
      this.stabControlsPanelEl.classList.add('hidden');
      this.meleeSettingsBtn.classList.remove('active');
    }, { signal: this.domListeners.signal });
    this.root.querySelector('#btn-close-slash-settings')?.addEventListener('click', () => {
      this.slashControlsPanelEl.classList.add('hidden');
      this.meleeSettingsBtn.classList.remove('active');
    }, { signal: this.domListeners.signal });

    // Compact bottom-bar Stab weapon <select>
    this.stabWeaponSelect.addEventListener('change', () => {
      const bladeId = this.stabWeaponSelect.value as BladePresetId;
      this.sceneManager.setMeleeWeapon('stab', bladeId);
      const selected = BLADE_PRESET_LIST.find((b) => b.id === bladeId);
      if (selected) {
        this.showToast(`เปลี่ยนอาวุธแทง: ${selected.nameTh}`);
      }
    }, { signal: this.domListeners.signal });

    // Compact bottom-bar Slash weapon <select>
    this.slashWeaponSelect.addEventListener('change', () => {
      const wId = this.slashWeaponSelect.value as SlashWeaponId;
      this.sceneManager.setMeleeWeapon('slash', wId);
      const selected = SLASH_WEAPON_LIST.find((w) => w.id === wId);
      if (selected) {
        this.showToast(`เปลี่ยนอาวุธฟัน/สับ: ${selected.nameTh}`);
      }
    }, { signal: this.domListeners.signal });

    const toggleSlashDrawMode = () => {
      const ctrl = this.sceneManager.getSlashController();
      if (!ctrl) return;
      const next = !ctrl.isDrawMode();
      ctrl.setDrawMode(next);
      if (next) {
        this.showToast('โหมดวาดเส้นฟัน: ลากนิ้วข้ามตัวละครเพื่อกำหนดแนวฟัน (ปล่อยนิ้วแล้วกด "ฟัน")');
      } else {
        this.showToast('กลับสู่โหมดหมุนดูรอบตัวละคร');
      }
    };

    this.slashDrawBtn.addEventListener('click', toggleSlashDrawMode, { signal: this.domListeners.signal });
    this.topbarSlashActionBtn.addEventListener('click', () => {
      this.closeAllPopups();
      toggleSlashDrawMode();
    }, { signal: this.domListeners.signal });

    const clearSlashArcAction = () => {
      this.sceneManager.getSlashController()?.clearArc();
      this.showToast('ล้างเส้นร่างแนวฟันแล้ว (รอยแผลที่ฟันไว้ยังคงอยู่)');
    };
    this.slashClearBtn.addEventListener('click', clearSlashArcAction, { signal: this.domListeners.signal });
    this.slashQuickClearBtn.addEventListener('click', clearSlashArcAction, { signal: this.domListeners.signal });

    this.root.querySelectorAll<HTMLButtonElement>('.slash-quick-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const orient = btn.dataset.quickArc as QuickArcOrientation;
        this.sceneManager.getSlashController()?.setQuickArcOrientation(orient);
        this.root.querySelectorAll('.slash-quick-btn').forEach((b) => b.classList.remove('active'));
        btn.classList.add('active');
        this.showToast(`แนวฟันด่วน (${btn.textContent?.trim() ?? orient}): แตะ 1 จุดบนร่างกายเพื่อวางแนวฟัน`);
      }, { signal: this.domListeners.signal });
    });

    this.slashForceSlider.addEventListener('input', () => {
      const val = Number(this.slashForceSlider.value);
      this.slashForceValEl.textContent = `${val} นิวตัน`;
      this.sceneManager.getSlashController()?.setSwingForceN(val);
    }, { signal: this.domListeners.signal });

    this.slashPitchSlider.addEventListener('input', () => {
      const val = Number(this.slashPitchSlider.value);
      this.slashPitchValEl.textContent = `${val}°`;
      this.sceneManager.getSlashController()?.setBladePitchDeg(val);
    }, { signal: this.domListeners.signal });

    this.slashDismemberBtn.addEventListener('click', () => {
      const ctrl = this.sceneManager.getSlashController();
      if (!ctrl) return;
      const next = !ctrl.isDismembermentEnabled();
      ctrl.setDismembermentEnabled(next);
      this.showToast(
        next
          ? 'เปิดระบบตัดขาดอวัยวะ — อาวุธหนักและแรงฟันสูงจะตัดแขน-ขา ลำคอ หรือลำตัวขาดได้'
          : 'ปิดระบบตัดขาดอวัยวะ — สร้างเฉพาะบาดแผลฟันลึกโดยไม่ตัดชิ้นส่วนขาด'
      );
    }, { signal: this.domListeners.signal });

    this.slashExecuteBtn.addEventListener('click', () => {
      const ctrl = this.sceneManager.getSlashController();
      if (!ctrl) return;
      if (!ctrl.hasValidArc()) {
        this.showToast('กรุณาวาดเส้นฟัน หรือแตะบนร่างกายเพื่อวางแนวฟันด่วนก่อน');
        return;
      }
      this.closeAllPopups();
      ctrl.executeSlash();
    }, { signal: this.domListeners.signal });

    // Standalone Stab Mode parameter controls (inside collapsible popover)
    this.stabForceSlider.addEventListener('input', () => {
      const val = Number(this.stabForceSlider.value);
      this.stabForceValEl.textContent = `${val} นิวตัน`;
      this.sceneManager.getStabController()?.setThrustForceN(val);
    }, { signal: this.domListeners.signal });

    this.stabRollSlider.addEventListener('input', () => {
      const val = Number(this.stabRollSlider.value);
      this.stabRollValEl.textContent = `${val}°`;
      this.sceneManager.getStabController()?.setRollAngleDeg(val);
    }, { signal: this.domListeners.signal });

    const setStabAim = (mode: StabAimDirectionMode) => {
      this.sceneManager.getStabController()?.setAimDirectionMode(mode);
      this.stabAimCameraBtn.classList.toggle('active', mode === 'camera');
      this.stabAimNormalBtn.classList.toggle('active', mode === 'normal');
    };
    this.stabAimCameraBtn.addEventListener('click', () => setStabAim('camera'), { signal: this.domListeners.signal });
    this.stabAimNormalBtn.addEventListener('click', () => setStabAim('normal'), { signal: this.domListeners.signal });

    this.stabWithdrawBtn.addEventListener('click', () => {
      const ctrl = this.sceneManager.getStabController();
      if (!ctrl) return;
      const next = !ctrl.isWithdrawMode();
      ctrl.setWithdrawMode(next);
      this.stabWithdrawBtn.classList.toggle('active', next);
      this.stabWithdrawBtn.textContent = next
        ? 'ดึงอาวุธออก (เลือดออก ×2)'
        : 'ปักคาไว้ (เลือดออก 1×)';
      this.showToast(
        next
          ? 'ดึงอาวุธออก: สูญเสียแรงกดห้ามเลือด ×2 — เลือดออกรุนแรงและพุ่งทะลักทันที'
          : 'ปักคาไว้ (เลือดออก 1×) — เกิดภาวะกดอุดเลือดชั่วคราว (Tamponade)'
      );
    }, { signal: this.domListeners.signal });

    const executeStabAction = () => {
      const ctrl = this.sceneManager.getStabController();
      if (!ctrl) return;
      if (!ctrl.hasAimTarget()) {
        this.showToast('แตะบนร่างกายตัวละครเพื่อเลือกจุดแทงก่อน');
        return;
      }
      this.closeAllPopups();
      ctrl.executeStab();
    };

    this.stabExecuteBtn.addEventListener('click', executeStabAction, { signal: this.domListeners.signal });

    // Top-bar Orbit & Firearm Aim buttons
    this.modeOrbitBtn.addEventListener('click', () => {
      const simMode = this.sceneManager.getSimulatorMode();
      if (simMode === 'firearm') {
        this.sceneManager.setInteractionMode('orbit');
      } else if (simMode === 'slash') {
        this.sceneManager.getSlashController()?.setDrawMode(false);
        this.modeOrbitBtn.classList.add('active');
      } else {
        this.modeOrbitBtn.classList.add('active');
      }
      this.showToast('โหมดหมุนดู: ลาก 1 นิ้วเพื่อหมุน • ถ่างนิ้วเพื่อซูม');
    }, { signal: this.domListeners.signal });
    this.modeAimBtn.addEventListener('click', () => {
      this.closeAllPopups();
      this.sceneManager.setInteractionMode('aim');
      this.showToast('โหมดเล็งยิง: 1 นิ้วแตะยิง • 2 นิ้วหมุน/ซูม');
    }, { signal: this.domListeners.signal });

    // Crosshair tracking (desktop mouse) & tap pulse
    window.addEventListener('pointermove', (ev) => {
      if (this.sceneManager.getSimulatorMode() !== 'firearm') return;
      if (this.sceneManager.getInteractionMode() !== 'aim') return;
      if (ev.pointerType === 'mouse') {
        this.crosshairEl.style.left = `${ev.clientX}px`;
        this.crosshairEl.style.top = `${ev.clientY}px`;
      }
    }, { signal: this.domListeners.signal });
    window.addEventListener('pointerdown', (ev) => {
      const target = ev.target as HTMLElement | null;
      if (target && target.id === 'render-canvas') {
        // Auto-close pop-up drawers when interacting with 3D viewport
        this.closeEnvironmentDrawer();
        if (!this.weaponSheetEl.classList.contains('hidden')) {
          this.weaponSheetEl.classList.add('hidden');
          this.weaponPillBtn.classList.remove('active');
        }
        if (!this.menuDrawerEl.classList.contains('hidden')) {
          this.menuDrawerEl.classList.add('hidden');
          this.menuBtn.classList.remove('active');
        }
        if (!this.stabControlsPanelEl.classList.contains('hidden')) {
          this.stabControlsPanelEl.classList.add('hidden');
          this.meleeSettingsBtn.classList.remove('active');
        }
        if (!this.slashControlsPanelEl.classList.contains('hidden')) {
          this.slashControlsPanelEl.classList.add('hidden');
          this.meleeSettingsBtn.classList.remove('active');
        }
        if (
          this.sceneManager.getSimulatorMode() === 'firearm' &&
          this.sceneManager.getInteractionMode() === 'aim'
        ) {
          this.triggerHitPulse(ev.clientX, ev.clientY);
        }
      }
    }, { signal: this.domListeners.signal });

    // Reset all wounds, blood, and embedded blades across ALL modes
    this.resetBtn.addEventListener('click', () => {
      this.sceneManager.resetAllShots();
      this.sceneManager.setXRayMode(false);
      this.resetReportUi();
      this.showToast('ล้างบาดแผล คราบเลือด และรีเซ็ตทั้งหมดแล้ว');
    }, { signal: this.domListeners.signal });

    // Menu Drawer toggle
    this.menuBtn.addEventListener('click', () => {
      const willOpen = this.menuDrawerEl.classList.contains('hidden');
      this.closeAllPopups(willOpen ? this.menuDrawerEl : undefined);
      this.menuDrawerEl.classList.toggle('hidden', !willOpen);
      this.menuBtn.classList.toggle('active', willOpen);
    }, { signal: this.domListeners.signal });
    this.root.querySelector('#btn-close-menu')?.addEventListener('click', () => {
      this.menuDrawerEl.classList.add('hidden');
      this.menuBtn.classList.remove('active');
    }, { signal: this.domListeners.signal });

    // Weapon Pop-up Sheet toggle
    this.weaponPillBtn.addEventListener('click', () => {
      const willOpen = this.weaponSheetEl.classList.contains('hidden');
      this.closeAllPopups(willOpen ? this.weaponSheetEl : undefined);
      this.weaponSheetEl.classList.toggle('hidden', !willOpen);
      this.weaponPillBtn.classList.toggle('active', willOpen);
    }, { signal: this.domListeners.signal });
    this.root.querySelector('#btn-close-weapon-sheet')?.addEventListener('click', () => {
      this.weaponSheetEl.classList.add('hidden');
      this.weaponPillBtn.classList.remove('active');
    }, { signal: this.domListeners.signal });

    // Report Bottom Sheet toggle
    this.reportTriggerBtn.addEventListener('click', () => {
      const hasAnyWound =
        Boolean(this.latestReport || this.latestStabReport || this.latestSlashReport) ||
        (this.latestCumulativeReport?.woundCount ?? 0) > 0;
      if (!hasAnyWound) return;
      const willOpen = this.reportSheetEl.classList.contains('hidden');
      this.closeAllPopups(willOpen ? this.reportSheetEl : undefined);
      this.reportSheetEl.classList.toggle('hidden', !willOpen);
      if (willOpen) {
        this.syncCumulativeTraumaUi(this.sceneManager.getCumulativeTraumaReport());
      }
    }, { signal: this.domListeners.signal });
    this.root.querySelector('#btn-close-report')?.addEventListener('click', () => {
      this.reportSheetEl.classList.add('hidden');
    }, { signal: this.domListeners.signal });
    this.reportTabLatestBtn.addEventListener('click', () => {
      this.setReportTab('latest');
    }, { signal: this.domListeners.signal });
    this.reportTabCumulativeBtn.addEventListener('click', () => {
      this.setReportTab('cumulative');
      this.syncCumulativeTraumaUi(this.sceneManager.getCumulativeTraumaReport());
    }, { signal: this.domListeners.signal });

    // X-Ray button & compact opacity slider
    this.xrayBtn.addEventListener('click', () => {
      const cur = this.sceneManager.getXRayState();
      this.sceneManager.setXRayMode(!cur.enabled);
    }, { signal: this.domListeners.signal });
    this.xraySlider.addEventListener('input', () => {
      const pct = Number(this.xraySlider.value);
      this.sceneManager.setXRayMode(true, pct / 100);
    }, { signal: this.domListeners.signal });

    // Weapon cards inside pop-up sheet
    this.root.querySelectorAll<HTMLButtonElement>('.weapon-card').forEach((btn) => {
      btn.addEventListener('click', () => {
        const wId = btn.dataset.weapon as WeaponId;
        this.selectWeapon(wId);
      }, { signal: this.domListeners.signal });
    });

    // Firing distance slider (0.2m - 50m)
    this.distSlider.addEventListener('input', () => {
      const m = Number(this.distSlider.value);
      this.sceneManager.setFiringDistance(m);
      this.updateWeaponReadouts();
    }, { signal: this.domListeners.signal });

    // Dual-Mode Replay Scrubber & Blood Time-Lapse Bar events
    this.scrubberModeBtn.addEventListener('click', () => {
      const next = this.scrubberMode === 'slowmo' ? 'timelapse' : 'slowmo';
      this.setScrubberMode(next);
      const simMode = this.sceneManager.getSimulatorMode();
      const slowMoLabel =
        simMode === 'stab'
          ? 'โหมดภาพช้าการแทง (Slow-Mo Replay)'
          : simMode === 'slash'
            ? 'โหมดภาพช้าการฟัน (Slow-Mo Replay)'
            : 'โหมดภาพช้าวิถีกระสุน (Slow-Mo Replay)';
      this.showToast(
        next === 'timelapse'
          ? 'โหมดไทม์แลปส์เลือด (+0 ถึง +30 นาที) — กด ▶ หรือเลื่อนสไลเดอร์'
          : slowMoLabel
      );
    }, { signal: this.domListeners.signal });
    this.scrubberPlayBtn.addEventListener('click', () => {
      if (this.scrubberMode === 'timelapse') {
        const tl = this.sceneManager.getTimeLapseState();
        this.sceneManager.setTimeLapsePlaying(!tl.playing);
        return;
      }
      const st = this.sceneManager.getScrubberState();
      if (!st.hasShot) return;
      if (!st.playing && st.progress >= 0.995) {
        this.sceneManager.replayLastShot();
      } else {
        this.sceneManager.setPlaybackPlaying(!st.playing);
      }
    }, { signal: this.domListeners.signal });
    this.scrubberReplayBtn.addEventListener('click', () => {
      if (this.scrubberMode === 'timelapse') {
        this.sceneManager.setTimeLapseMinutes(0);
        this.sceneManager.setTimeLapsePlaying(true);
        return;
      }
      this.sceneManager.replayLastShot();
    }, { signal: this.domListeners.signal });
    this.scrubberSlider.addEventListener('input', () => {
      const u01 = Number(this.scrubberSlider.value) / 1000;
      if (this.scrubberMode === 'timelapse') {
        this.sceneManager.setTimeLapsePlaying(false);
        this.sceneManager.setTimeLapseMinutes(u01 * 30);
      } else {
        this.sceneManager.setPlaybackProgress(u01);
      }
    }, { signal: this.domListeners.signal });
    this.scrubberSpeedBtn.addEventListener('click', () => {
      if (this.scrubberMode === 'timelapse') {
        const curMin = this.sceneManager.getTimeLapseState().minutes;
        const nextSnap = TIMELAPSE_SNAPS.find((m) => m > curMin + 0.4) ?? 0;
        this.sceneManager.setTimeLapsePlaying(false);
        this.sceneManager.setTimeLapseMinutes(nextSnap);
        this.showToast(nextSnap === 0 ? 'ไทม์แลปส์: ทันที (0 นาที)' : `ไทม์แลปส์: +${nextSnap} นาที`);
        return;
      }
      const cur = this.sceneManager.getSlowMoSpeed();
      const next = SPEED_CYCLE[(SPEED_CYCLE.indexOf(cur) + 1) % SPEED_CYCLE.length];
      this.sceneManager.setSlowMoSpeed(next);
      this.showToast(`ความเร็วภาพช้า: ${SPEED_SHORT_LABEL[next]}`);
    }, { signal: this.domListeners.signal });
    this.root.querySelector('#btn-scrubber-collapse')?.addEventListener('click', () => {
      this.scrubberCollapsed = true;
      this.scrubberExpandedEl.classList.add('hidden');
      this.scrubberCollapsedBtn.classList.remove('hidden');
    }, { signal: this.domListeners.signal });
    this.scrubberCollapsedBtn.addEventListener('click', () => {
      this.scrubberCollapsed = false;
      this.scrubberExpandedEl.classList.remove('hidden');
      this.scrubberCollapsedBtn.classList.add('hidden');
    }, { signal: this.domListeners.signal });

    // Camera presets inside Menu
    this.root.querySelectorAll<HTMLButtonElement>('.cam-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const preset = btn.dataset.cam as CameraPreset;
        this.sceneManager.setCameraPreset(preset, false);
        this.root.querySelectorAll('.cam-btn').forEach((b) => b.classList.remove('active'));
        btn.classList.add('active');
      }, { signal: this.domListeners.signal });
    });

    // Slow-Mo 3-speed selector inside Menu
    this.root.querySelectorAll<HTMLButtonElement>('.speed-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const speed = btn.dataset.speed as SlowMoSpeed;
        this.sceneManager.setSlowMoSpeed(speed);
        this.showToast(`ความเร็วภาพช้า: ${SPEED_SHORT_LABEL[speed]}`);
      }, { signal: this.domListeners.signal });
    });

    // Graphics Mode selector inside Menu (สมจริง / ลื่นไหล)
    this.root.querySelectorAll<HTMLButtonElement>('.gfx-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const mode = btn.dataset.gfx as GraphicsQualityMode;
        this.sceneManager.setGraphicsQuality(mode);
        this.showToast(
          mode === 'high'
            ? 'โหมดกราฟิก: สมจริง (High — เอฟเฟกต์ครบ)'
            : 'โหมดกราฟิก: ลื่นไหล (Smooth — ประหยัด GPU มือถือ)'
        );
      }, { signal: this.domListeners.signal });
    });

    // Menu checkboxes: Auto X-Ray on Shot, Pins, Skeleton, Landmarks, Sound
    this.autoXRayCheckbox.addEventListener('change', () => {
      const next = this.autoXRayCheckbox.checked;
      this.sceneManager.setAutoXRayOnShot(next);
      this.showToast(
        next
          ? 'เปิด: ยิงปุ๊บเปลี่ยนเป็นโหมด X-Ray ทันที'
          : 'ปิด: คงมุมมองปกติเมื่อยิง (ไม่สลับ X-Ray อัตโนมัติ)'
      );
    }, { signal: this.domListeners.signal });
    this.pinsCheckbox.addEventListener('change', () => {
      this.sceneManager.setPinsVisible(this.pinsCheckbox.checked);
    }, { signal: this.domListeners.signal });
    this.skeletonCheckbox.addEventListener('change', () => {
      const next = this.skeletonCheckbox.checked;
      this.sceneManager.setSkeletonVisible(next);
      this.showToast(next ? 'แสดงโครงกระดูก' : 'ซ่อนโครงกระดูก');
    }, { signal: this.domListeners.signal });
    this.landmarksCheckbox.addEventListener('change', () => {
      this.sceneManager.setLandmarksVisible(this.landmarksCheckbox.checked);
    }, { signal: this.domListeners.signal });
    this.soundCheckbox.addEventListener('change', () => {
      const muted = !this.soundCheckbox.checked;
      this.sceneManager.audio.setMuted(muted);
      this.sceneManager.meleeAudio.setMuted(muted);
    }, { signal: this.domListeners.signal });

    // Replay last attack inside Menu (Firearm / Stab / Slash)
    this.root.querySelector('#btn-replay')?.addEventListener('click', () => {
      this.closeAllPopups();
      if (this.scrubberMode !== 'slowmo') {
        this.setScrubberMode('slowmo');
      }
      const ok = this.sceneManager.replayLastShot();
      if (!ok) {
        const simMode = this.sceneManager.getSimulatorMode();
        this.showToast(
          simMode === 'stab'
            ? 'ยังไม่มีการแทงให้ดูซ้ำ'
            : simMode === 'slash'
              ? 'ยังไม่มีการฟันให้ดูซ้ำ'
              : 'ยังไม่มีนัดที่ยิงให้ดูซ้ำ'
        );
      }
    }, { signal: this.domListeners.signal });

    // Background presets inside Menu (work identically in Firearm, Stab, and Slash modes)
    const bgLabelTh: Record<BackgroundPreset, string> = {
      dark: 'มืด',
      neutral: 'เทากลาง',
      light: 'สว่าง',
    };
    this.root.querySelectorAll<HTMLButtonElement>('.bg-preset-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const preset = btn.dataset.bg as BackgroundPreset;
        this.sceneManager.setBackgroundPreset(preset);
        this.showToast(`พื้นหลังฉาก: ${bgLabelTh[preset]}`);
      }, { signal: this.domListeners.signal });
    });

    // Character Model Switcher (Menu buttons + Quick Top-Left selector)
    const switchCharacter = async (charId: CharacterId) => {
      if (charId === this.sceneManager.getCharacterId()) return;
      const charBtns = this.root.querySelectorAll<HTMLButtonElement>('.char-btn');
      charBtns.forEach((b) => {
        b.disabled = true;
      });
      this.quickCharSelect.disabled = true;
      this.showToast(`กำลังโหลด ${CHARACTER_PROFILES[charId].nameTh}...`);
      try {
        const switched = await this.sceneManager.setCharacter(charId);
        if (switched) {
          this.showToast(`เปลี่ยนตัวละคร: ${CHARACTER_PROFILES[charId].nameTh}`);
        } else {
          // Another swap was already loading: keep the selector on the character that is really active
          const activeId = this.sceneManager.getCharacterId();
          this.quickCharSelect.value = activeId;
          charBtns.forEach((b) => b.classList.toggle('active', b.dataset.char === activeId));
          this.showToast('กำลังโหลดตัวละครอื่นอยู่ — ลองอีกครั้งเมื่อโหลดเสร็จ');
        }
      } catch (err) {
        this.quickCharSelect.value = this.sceneManager.getCharacterId();
        this.showToast(`โหลดตัวละครไม่สำเร็จ: ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        charBtns.forEach((b) => {
          b.disabled = false;
        });
        this.quickCharSelect.disabled = false;
      }
    };

    this.root.querySelectorAll<HTMLButtonElement>('.char-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        void switchCharacter(btn.dataset.char as CharacterId);
      }, { signal: this.domListeners.signal });
    });
    this.quickCharSelect.addEventListener('change', () => {
      void switchCharacter(this.quickCharSelect.value as CharacterId);
    }, { signal: this.domListeners.signal });

    // Dynamic Organ Visibility Panel (ชั้นอวัยวะ)
    this.organPanelBtn.addEventListener('click', () => {
      const willOpen = this.organPanelDrawerEl.classList.contains('hidden');
      this.closeAllPopups(willOpen ? this.organPanelDrawerEl : undefined);
      this.organPanelDrawerEl.classList.toggle('hidden', !willOpen);
      this.organPanelBtn.classList.toggle('active', willOpen);
      if (willOpen) {
        this.renderOrganPanel();
      }
    }, { signal: this.domListeners.signal });
    this.root.querySelector('#btn-close-organ-panel')?.addEventListener('click', () => {
      this.organPanelDrawerEl.classList.add('hidden');
      this.organPanelBtn.classList.remove('active');
    }, { signal: this.domListeners.signal });
    this.organToggleOccludingBtn.addEventListener('click', () => {
      const nowHidden = this.sceneManager.getOrganManager().toggleOccludingLayer();
      this.renderOrganPanel();
      this.showToast(nowHidden ? 'ซ่อนชั้นบังสายตาแล้ว' : 'แสดงชั้นบังสายตาแล้ว');
    }, { signal: this.domListeners.signal });
    this.organShowAllBtn.addEventListener('click', () => {
      this.sceneManager.getOrganManager().showAll();
      this.renderOrganPanel();
      this.showToast('แสดงอวัยวะทั้งหมดแล้ว');
    }, { signal: this.domListeners.signal });
    this.organSearchInput.addEventListener('input', () => {
      this.organSearchQuery = this.organSearchInput.value;
      this.renderOrganPanel();
    }, { signal: this.domListeners.signal });
    this.organOpacityResetTargetBtn.addEventListener('click', () => {
      this.selectedOrganItemId = null;
      this.renderOrganPanel();
    }, { signal: this.domListeners.signal });
    this.organOpacitySlider.addEventListener('input', () => {
      const pct = Number(this.organOpacitySlider.value);
      const opacity01 = Math.max(0, Math.min(1, pct / 100));
      const om = this.sceneManager.getOrganManager();
      if (this.selectedOrganItemId) {
        om.setItemOpacity(this.selectedOrganItemId, opacity01);
      } else {
        om.setCategoryOpacity('occluding', opacity01);
      }
      this.organOpacityValEl.textContent = `${Math.round(pct)}%`;
    }, { signal: this.domListeners.signal });
    this.organOpacitySlider.addEventListener('change', () => {
      this.renderOrganPanel();
    }, { signal: this.domListeners.signal });
    this.organCategoryListEl.addEventListener('click', (ev) => {
      const target = ev.target as HTMLElement | null;
      if (!target) return;
      const om = this.sceneManager.getOrganManager();

      const catEyeBtn = target.closest<HTMLButtonElement>('.organ-cat-eye');
      if (catEyeBtn) {
        ev.stopPropagation();
        const catId = catEyeBtn.dataset.catId as OrganCategoryId;
        const currentlyHidden = catEyeBtn.dataset.allHidden === '1';
        om.setCategoryVisible(catId, currentlyHidden);
        this.renderOrganPanel();
        return;
      }

      const itemEyeBtn = target.closest<HTMLButtonElement>('.organ-item-eye');
      if (itemEyeBtn) {
        ev.stopPropagation();
        const itemId = itemEyeBtn.dataset.itemId!;
        const currentlyVisible = itemEyeBtn.dataset.visible === '1';
        om.setItemVisible(itemId, !currentlyVisible);
        this.renderOrganPanel();
        return;
      }

      const catToggleBtn = target.closest<HTMLButtonElement>('.organ-cat-toggle');
      if (catToggleBtn) {
        const catId = catToggleBtn.dataset.catId as OrganCategoryId;
        if (this.expandedOrganCategories.has(catId)) {
          this.expandedOrganCategories.delete(catId);
        } else {
          this.expandedOrganCategories.add(catId);
        }
        this.renderOrganPanel();
        return;
      }

      const itemSelectBtn = target.closest<HTMLButtonElement>('.organ-item-select');
      if (itemSelectBtn) {
        const itemId = itemSelectBtn.dataset.itemId!;
        this.selectedOrganItemId = this.selectedOrganItemId === itemId ? null : itemId;
        this.renderOrganPanel();
      }
    }, { signal: this.domListeners.signal });
    this.renderOrganPanel();

    // Dynamic character mesh layer list
    this.renderLayerList();

    this.root.querySelector('#btn-hide-outer')?.addEventListener('click', () => {
      this.sceneManager.getMeshLayers().forEach((l) => {
        if (l.category === 'hair' || l.category === 'clothing') {
          this.sceneManager.setMeshLayerVisible(l.id, false);
          const chk = this.root.querySelector<HTMLInputElement>(`.layer-checkbox[data-layer-id="${l.id}"]`);
          if (chk) chk.checked = false;
        }
      });
    }, { signal: this.domListeners.signal });
    this.root.querySelector('#btn-show-all-layers')?.addEventListener('click', () => {
      this.sceneManager.getMeshLayers().forEach((l) => {
        this.sceneManager.setMeshLayerVisible(l.id, true);
        const chk = this.root.querySelector<HTMLInputElement>(`.layer-checkbox[data-layer-id="${l.id}"]`);
        if (chk) chk.checked = true;
      });
    }, { signal: this.domListeners.signal });

    // Calibration Drawer opened from Menu or key 'C'
    const openCalib = () => {
      const willOpen = this.calibDrawerEl.classList.contains('hidden');
      this.closeAllPopups(willOpen ? this.calibDrawerEl : undefined);
      this.calibDrawerEl.classList.toggle('hidden', !willOpen);
    };
    this.root.querySelector('#btn-open-calib')?.addEventListener('click', openCalib, { signal: this.domListeners.signal });
    this.root.querySelector('#btn-close-calib')?.addEventListener('click', () => {
      this.calibDrawerEl.classList.add('hidden');
    }, { signal: this.domListeners.signal });

    // Debug panel toggled from Menu only (no floating DBG button!)
    this.root.querySelector('#btn-toggle-debug')?.addEventListener('click', () => {
      const hidden = this.debugPanelEl.classList.toggle('hidden');
      if (!hidden) {
        this.menuDrawerEl.classList.add('hidden');
        this.menuBtn.classList.remove('active');
        this.updateDebugPanel(this.sceneManager.getDebugTelemetry());
      }
    }, { signal: this.domListeners.signal });
    this.root.querySelector('#btn-close-debug')?.addEventListener('click', () => {
      this.debugPanelEl.classList.add('hidden');
    }, { signal: this.domListeners.signal });

    // Keyboard shortcuts (desktop)
    window.addEventListener('keydown', (e) => {
      // Esc dismisses whatever drawer/popover is open (also from inside the organ search field)
      if (e.key === 'Escape') {
        if (this.hasOpenLayer()) {
          this.closeAllPopups();
          this.debugPanelEl.classList.add('hidden');
          e.preventDefault();
        }
        return;
      }
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLSelectElement) return;
      if (e.key.toLowerCase() === 'c') {
        openCalib();
      } else if (e.key.toLowerCase() === 'r') {
        this.sceneManager.resetAllShots();
        this.resetReportUi();
      } else if (e.key === ' ') {
        if (this.sceneManager.getSimulatorMode() !== 'firearm') return;
        e.preventDefault();
        const nextMode = this.sceneManager.getInteractionMode() === 'aim' ? 'orbit' : 'aim';
        this.sceneManager.setInteractionMode(nextMode);
      }
    }, { signal: this.domListeners.signal });

    this.bindCalibrationControls();
  }

  private bindCalibrationControls(): void {
    const updateFromSliders = () => {
      const cfg = this.sceneManager.getCalibration();
      const getVal = (id: string) => Number((this.root.querySelector(`#${id}`) as HTMLInputElement).value);

      cfg.organRoot.position = {
        x: getVal('calib-pos-x'),
        y: getVal('calib-pos-y'),
        z: getVal('calib-pos-z'),
      };
      cfg.organRoot.scale = {
        x: getVal('calib-scl-x'),
        y: getVal('calib-scl-y'),
        z: getVal('calib-scl-z'),
      };
      cfg.perOrganOffsets[this.selectedCalibOrgan] = {
        x: getVal('calib-org-x'),
        y: getVal('calib-org-y'),
        z: getVal('calib-org-z'),
      };

      this.sceneManager.applyCalibration(cfg, true);
      this.updateCalibrationLabels(cfg);
    };

    const sliderIds = [
      'calib-pos-x',
      'calib-pos-y',
      'calib-pos-z',
      'calib-scl-x',
      'calib-scl-y',
      'calib-scl-z',
      'calib-org-x',
      'calib-org-y',
      'calib-org-z',
    ];
    for (const id of sliderIds) {
      this.root.querySelector<HTMLInputElement>(`#${id}`)?.addEventListener('input', updateFromSliders, { signal: this.domListeners.signal });
    }

    const organSelect = this.root.querySelector<HTMLSelectElement>('#calib-organ-select');
    organSelect?.addEventListener('change', () => {
      this.selectedCalibOrgan = organSelect.value as OrganId;
      this.syncCalibrationInputs(this.sceneManager.getCalibration());
    }, { signal: this.domListeners.signal });

    this.root.querySelector('#btn-calib-reset')?.addEventListener('click', () => {
      const defaults = this.sceneManager.resetCalibration();
      this.syncCalibrationInputs(defaults);
      this.showToast('รีเซ็ตค่า Calibration เรียบร้อย');
    }, { signal: this.domListeners.signal });

    this.root.querySelector('#btn-calib-copy')?.addEventListener('click', async () => {
      const json = JSON.stringify(this.sceneManager.getCalibration(), null, 2);
      try {
        await navigator.clipboard.writeText(json);
        this.showToast('คัดลอก Calibration JSON แล้ว');
      } catch {
        this.showToast('ไม่สามารถคัดลอกอัตโนมัติได้');
      }
    }, { signal: this.domListeners.signal });
  }

  private syncCalibrationInputs(cfg: CalibrationConfig): void {
    const setSlider = (id: string, val: number) => {
      const el = this.root.querySelector<HTMLInputElement>(`#${id}`);
      if (el) el.value = String(val);
    };
    setSlider('calib-pos-x', cfg.organRoot.position.x);
    setSlider('calib-pos-y', cfg.organRoot.position.y);
    setSlider('calib-pos-z', cfg.organRoot.position.z);
    setSlider('calib-scl-x', cfg.organRoot.scale.x);
    setSlider('calib-scl-y', cfg.organRoot.scale.y);
    setSlider('calib-scl-z', cfg.organRoot.scale.z);

    const org = cfg.perOrganOffsets[this.selectedCalibOrgan] || { x: 0, y: 0, z: 0 };
    setSlider('calib-org-x', org.x);
    setSlider('calib-org-y', org.y);
    setSlider('calib-org-z', org.z);
    this.updateCalibrationLabels(cfg);
  }

  private updateCalibrationLabels(cfg: CalibrationConfig): void {
    const setNum = (id: string, txt: string) => {
      const el = this.root.querySelector(`#${id}-num`);
      if (el) el.textContent = txt;
    };
    setNum('calib-pos-x', cfg.organRoot.position.x.toFixed(3));
    setNum('calib-pos-y', cfg.organRoot.position.y.toFixed(3));
    setNum('calib-pos-z', cfg.organRoot.position.z.toFixed(3));
    setNum('calib-scl-x', cfg.organRoot.scale.x.toFixed(2));
    setNum('calib-scl-y', cfg.organRoot.scale.y.toFixed(2));
    setNum('calib-scl-z', cfg.organRoot.scale.z.toFixed(2));

    const org = cfg.perOrganOffsets[this.selectedCalibOrgan] || { x: 0, y: 0, z: 0 };
    setNum('calib-org-x', org.x.toFixed(3));
    setNum('calib-org-y', org.y.toFixed(3));
    setNum('calib-org-z', org.z.toFixed(3));
  }

  private triggerHitPulse(x: number, y: number): void {
    this.hitPulseEl.style.left = `${x}px`;
    this.hitPulseEl.style.top = `${y}px`;
    this.hitPulseEl.classList.remove('active');
    void this.hitPulseEl.offsetWidth;
    this.hitPulseEl.classList.add('active');
  }

  selectWeapon(weaponId: WeaponId): void {
    this.sceneManager.setWeapon(weaponId);
    this.root.querySelectorAll<HTMLButtonElement>('.weapon-card').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.weapon === weaponId);
    });
    this.renderAmmoGrid();
    this.updateWeaponReadouts();
    const eff = this.sceneManager.getEffectiveWeaponSpec();
    this.showToast(`เปลี่ยนปืน: ${eff.shortName}`);
  }

  selectAmmo(ammoId: AmmoTypeId): void {
    const baseWeapon = WEAPONS[this.sceneManager.getWeaponId()];
    const compatible = getCompatibleAmmoForCategory(baseWeapon.category);
    if (!compatible.some((a) => a.id === ammoId)) return;
    this.sceneManager.setAmmo(ammoId);
    this.ammoGridEl.querySelectorAll<HTMLButtonElement>('.ammo-card').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.ammo === ammoId);
    });
    this.updateWeaponReadouts();
    const ammo = AMMO_TYPES[ammoId];
    this.showToast(`เปลี่ยนกระสุน: ${ammo.nameTh}`);
  }

  private renderAmmoGrid(): void {
    const baseWeapon = WEAPONS[this.sceneManager.getWeaponId()];
    const activeAmmoId = this.sceneManager.getAmmoId();
    const compatible = getCompatibleAmmoForCategory(baseWeapon.category);

    this.ammoGridEl.innerHTML = compatible
      .map(
        (ammo) => `
        <button
          type="button"
          class="ammo-card ${ammo.id === activeAmmoId ? 'active' : ''}"
          data-ammo="${ammo.id}"
          title="${ammo.summaryTh}"
        >
          <span class="ammo-tag" style="color:${ammo.accentHex}">${ammo.shortTag}</span>
          <span class="ammo-badge">${ammo.badgeTh}</span>
        </button>`
      )
      .join('');

    this.ammoGridEl.querySelectorAll<HTMLButtonElement>('.ammo-card').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.selectAmmo(btn.dataset.ammo as AmmoTypeId);
      });
    });
  }

  private formatDistance(meters: number): string {
    if (meters < 0.2) return `${meters.toFixed(2)} ม.`;
    if (meters < 2 || !Number.isInteger(meters)) return `${meters.toFixed(1)} ม.`;
    return `${meters} ม.`;
  }

  private updateWeaponReadouts(): void {
    const weapon = this.sceneManager.getEffectiveWeaponSpec();
    const dist = this.sceneManager.getFiringDistance();
    const b = computeBallisticsAtDistance(weapon, dist);
    const distLabel = this.formatDistance(dist);

    // Compact bottom pill label
    this.weaponPillLabelEl.innerHTML = `<span class="loadout-name">${this.escapeHtml(weapon.shortName)}</span><span class="loadout-dist">${distLabel}</span>`;
    this.distSlider.value = String(dist);
    this.distValEl.textContent = distLabel;

    const closeBadge =
      dist <= 0.1
        ? '<span class="spec-badge spec-hot">จ่อติดผิว (ปากแผลแฉกจากแก๊ส / Stellate)</span>'
        : dist <= 0.5
          ? '<span class="spec-badge spec-hot">ระยะประชิด (เขม่า + รอยไหม้)</span>'
          : dist <= 1.5
            ? '<span class="spec-badge spec-warn">ระยะกลาง (รอยสักดินปืน / Stippling)</span>'
            : '';

    const extraBadges: string[] = [];
    if (weapon.pelletCount > 1) {
      extraBadges.push(`<span class="spec-badge">กระจาย ±${b.effectiveSpreadDeg}° (×${weapon.pelletCount} เม็ด)</span>`);
    } else if (weapon.isSlug) {
      extraBadges.push(`<span class="spec-badge spec-hot">ลูกโดด 12G Slug พลังชนสูง</span>`);
    }
    if (weapon.highVelocityYaw) {
      extraBadges.push(
        `<span class="spec-badge spec-hot">พลิกขวาง (Yaw) ~${weapon.yawDepthCm ?? 10} ซม. · โพรงชั่วคราว ⌀${(b.effectiveTempCavityCm * 2).toFixed(1)} ซม.</span>`
      );
    }
    if (weapon.fragmentsOnImpact) {
      extraBadges.push(`<span class="spec-badge spec-warn">แตกสะเก็ดตะกั่ว (Lead Snowstorm)</span>`);
    } else if (weapon.expandsOnImpact) {
      extraBadges.push(`<span class="spec-badge spec-warn">หัวกระสุนขยายตัว (Expanding)</span>`);
    } else if ((weapon.boneResistanceMult ?? 1) < 0.5) {
      extraBadges.push(`<span class="spec-badge">เจาะเกราะ/กระดูก (AP)</span>`);
    }

    this.weaponSpecBarEl.innerHTML = `
      <span class="spec-title" style="color:${weapon.accentHex}">${weapon.name}</span>
      <span class="spec-mono">${b.impactVelocityMs} ม./วิ</span>
      <span class="spec-mono">${b.impactEnergyJ.toLocaleString()} จูล</span>
      <span class="spec-mono">ทะลุ ~${b.effectivePenetrationCm} ซม.</span>
      ${extraBadges.join('')}
      ${closeBadge}
    `;
  }

  // --- Sync UI from Scene Callbacks ---
  syncModeUi(mode: InteractionMode): void {
    const isFirearm = this.sceneManager.getSimulatorMode() === 'firearm';
    const isAim = isFirearm && mode === 'aim';
    if (isFirearm) {
      this.modeOrbitBtn.classList.toggle('active', !isAim);
    }
    this.modeAimBtn.classList.toggle('active', isAim);
    this.crosshairEl.classList.toggle('hidden', !isAim);
    document.body.classList.toggle('mode-aim-cursor', isAim);
    if (isAim) {
      this.crosshairEl.style.left = `${window.innerWidth * 0.5}px`;
      this.crosshairEl.style.top = `${window.innerHeight * 0.48}px`;
    }
  }

  syncSimulatorModeUi(mode: SimulatorMode): void {
    const isFirearm = mode === 'firearm';
    const isStab = mode === 'stab';
    const isSlash = mode === 'slash';

    for (const [btn, on] of [
      [this.simFirearmBtn, isFirearm],
      [this.simStabBtn, isStab],
      [this.simSlashBtn, isSlash],
    ] as const) {
      btn.classList.toggle('active', on);
      btn.setAttribute('aria-pressed', String(on));
    }
    this.root.classList.toggle('sim-firearm', isFirearm);
    this.root.classList.toggle('sim-stab', isStab);
    this.root.classList.toggle('sim-slash', isSlash);

    // Dock view toggle: Orbit ⇄ Aim (firearm) / Orbit ⇄ Draw (slash); stab always orbits, so it shows Execute only
    this.modeOrbitBtn.classList.toggle('hidden', isStab);
    this.modeAimBtn.classList.toggle('hidden', !isFirearm);
    this.topbarSlashActionBtn.classList.toggle('hidden', !isSlash);

    // Swap bottom-left compact weapon control cleanly per mode
    this.weaponPillBtn.classList.toggle('hidden', !isFirearm);
    this.stabWeaponSelect.classList.toggle('hidden', !isStab);
    this.slashWeaponSelect.classList.toggle('hidden', !isSlash);
    this.meleeSettingsBtn.classList.toggle('hidden', isFirearm);
    this.meleeSettingsBtn.classList.remove('active');
    this.meleeSettingsBtn.classList.toggle('mode-stab', isStab);
    this.meleeSettingsBtn.classList.toggle('mode-slash', isSlash);

    // Keep all popovers collapsed by default so the 3D character has maximum viewport space
    this.weaponSheetEl.classList.add('hidden');
    this.weaponPillBtn.classList.remove('active');
    this.stabControlsPanelEl.classList.add('hidden');
    this.slashControlsPanelEl.classList.add('hidden');

    // Compact floating quick-execute strip (only visible for Stab / Slash)
    this.meleeQuickStripEl.classList.toggle('hidden', isFirearm);
    this.stabExecuteBtn.classList.toggle('hidden', !isStab);
    this.slashExecuteBtn.classList.toggle('hidden', !isSlash);
    if (!isSlash) {
      this.slashQuickClearBtn.classList.add('hidden');
      this.slashSeverHintEl.classList.add('hidden');
    }

    if (this.scrubberMode !== 'slowmo') {
      this.setScrubberMode('slowmo');
    } else {
      this.syncScrubberUi(this.sceneManager.getScrubberState());
    }

    const hasAnyReport = Boolean(this.latestReport || this.latestStabReport || this.latestSlashReport);
    this.reportSheetEl.classList.add('hidden');
    this.reportTriggerBtn.classList.toggle('hidden', !hasAnyReport);

    if (isStab) {
      this.crosshairEl.classList.add('hidden');
      document.body.classList.remove('mode-aim-cursor');
      this.modeOrbitBtn.classList.add('active');
      const stabCtrl = this.sceneManager.getStabController();
      if (stabCtrl) {
        this.stabWeaponSelect.value = stabCtrl.getPresetId();
      }
      if (this.latestStabReport) {
        this.showStabReport(this.latestStabReport, true);
      }
      this.syncStabAimUi(stabCtrl?.hasAimTarget() ?? false);
    } else if (isSlash) {
      this.crosshairEl.classList.add('hidden');
      document.body.classList.remove('mode-aim-cursor');
      if (this.latestSlashReport) {
        this.showSlashReport(this.latestSlashReport, true);
      }
      const ctrl = this.sceneManager.getSlashController();
      if (ctrl) {
        this.syncSlashStateUi(ctrl.getUiState());
      }
    } else {
      this.syncModeUi(this.sceneManager.getInteractionMode());
      if (this.latestReport) {
        this.showShotReport(this.latestReport, true);
      }
    }
  }

  /** Disable stab/slash controls while a character swap loads (the scene ignores their input meanwhile) */
  syncCharacterLoadingUi(loading: boolean): void {
    this.characterLoading = loading;
    this.root.classList.toggle('is-char-loading', loading);
    this.root.querySelector('.status-char')?.setAttribute('aria-busy', String(loading));
    const stab = this.sceneManager.getStabController();
    this.syncStabAimUi(stab?.hasAimTarget() ?? false);
    const slash = this.sceneManager.getSlashController();
    if (slash) this.syncSlashStateUi(slash.getUiState());
  }

  syncStabAimUi(hasTarget: boolean): void {
    const anim = this.sceneManager.getStabController()?.getIsAnimating() ?? false;
    const blocked = anim || this.characterLoading;
    this.stabExecuteBtn.disabled = !hasTarget || blocked;
    this.stabExecuteBtn.classList.toggle('ready', hasTarget && !blocked);
  }

  syncStabAnimatingUi(isAnimating: boolean): void {
    const hasTarget = this.sceneManager.getStabController()?.hasAimTarget() ?? false;
    const blocked = isAnimating || this.characterLoading;
    this.stabExecuteBtn.disabled = blocked || !hasTarget;
    this.stabExecuteBtn.classList.toggle('ready', hasTarget && !blocked);
    this.setBtnLabel(this.stabExecuteBtn, isAnimating ? 'กำลังแทง…' : 'แทง');
  }

  syncSlashStateUi(state: SlashUiState): void {
    this.slashDrawBtn.classList.toggle('active', state.drawMode);
    this.slashDrawBtn.textContent = state.drawMode ? 'กำลังวาด…' : 'วาดเส้นฟัน';
    this.topbarSlashActionBtn.classList.toggle('active', state.drawMode);
    this.topbarSlashActionBtn.setAttribute('aria-pressed', String(state.drawMode));
    this.setBtnLabel(this.topbarSlashActionBtn, state.drawMode ? 'กำลังวาด' : 'วาด');
    const isSlashMode = this.sceneManager.getSimulatorMode() === 'slash';
    if (isSlashMode) {
      this.modeOrbitBtn.classList.toggle('active', !state.drawMode);
    }
    this.slashDismemberBtn.classList.toggle('active', state.dismembermentEnabled);
    this.slashDismemberBtn.textContent = state.dismembermentEnabled ? 'ตัดขาด: เปิด' : 'ตัดขาด: ปิด';
    if (Number(this.slashForceSlider.value) !== state.swingForceN) {
      this.slashForceSlider.value = String(state.swingForceN);
    }
    this.slashForceValEl.textContent = `${state.swingForceN} นิวตัน`;
    const showHint = isSlashMode && Boolean(state.canSeverWithCurrentSettings && state.severHintTh);
    this.slashSeverHintEl.classList.toggle('hidden', !showHint);
    if (state.severHintTh) {
      this.slashSeverHintEl.textContent = `⚡ ${state.severHintTh}`;
    }
    this.slashExecuteBtn.disabled = !state.hasArc || state.isAnimating || this.characterLoading;
    this.slashExecuteBtn.classList.toggle('ready', !this.slashExecuteBtn.disabled);
    this.slashDrawBtn.disabled = this.characterLoading;
    this.topbarSlashActionBtn.disabled = this.characterLoading;
    this.slashQuickClearBtn.classList.toggle('hidden', !isSlashMode || !state.hasArc || state.isAnimating);
    this.root.querySelectorAll<HTMLButtonElement>('.slash-quick-btn').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.quickArc === state.activeQuickArc);
    });
    if (this.slashWeaponSelect.value !== state.presetId) {
      this.slashWeaponSelect.value = state.presetId;
    }
  }

  syncSlashAnimatingUi(isAnimating: boolean): void {
    const hasArc = this.sceneManager.getSlashController()?.hasValidArc() ?? false;
    this.slashExecuteBtn.disabled = isAnimating || !hasArc || this.characterLoading;
    this.slashExecuteBtn.classList.toggle('ready', !this.slashExecuteBtn.disabled);
    this.setBtnLabel(this.slashExecuteBtn, isAnimating ? 'กำลังฟัน…' : 'ฟัน');
    this.slashQuickClearBtn.classList.toggle(
      'hidden',
      this.sceneManager.getSimulatorMode() !== 'slash' || !hasArc || isAnimating
    );
  }

  syncXRayUi(enabled: boolean, opacity: number): void {
    this.xrayBtn.classList.toggle('active', enabled);
    this.xrayBtn.setAttribute('aria-pressed', String(enabled));
    this.xrayCtlEl.classList.toggle('is-on', enabled);
    this.xraySlider.value = String(Math.round(opacity * 100));
  }

  syncSkeletonUi(visible: boolean): void {
    this.skeletonCheckbox.checked = visible;
  }

  syncLandmarksUi(visible: boolean): void {
    this.landmarksCheckbox.checked = visible;
  }

  syncPinsUi(visible: boolean): void {
    this.pinsCheckbox.checked = visible;
  }

  private escapeHtml(str: string): string {
    return str
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  private renderOrganPanel(): void {
    const om = this.sceneManager.getOrganManager();
    const total = om.getTotalMeshCount();
    this.organPanelCountEl.textContent = `พบ ${total} โครงสร้างภายใน`;

    const occludingHidden = om.isOccludingHidden();
    this.organToggleOccludingBtn.classList.toggle('active', occludingHidden);
    this.organToggleOccludingBtn.textContent = occludingHidden
      ? '👁 แสดงชั้นบังสายตา'
      : '👁 ซ่อนชั้นบังสายตา';

    const selectedItem = this.selectedOrganItemId ? om.getItem(this.selectedOrganItemId) : null;
    if (!selectedItem) {
      this.selectedOrganItemId = null;
    }

    const activeOpacity = selectedItem ? selectedItem.opacity : om.getCategoryOpacity('occluding');
    const opacityPct = Math.round(activeOpacity * 100);
    this.organOpacityTargetLabelEl.textContent = selectedItem
      ? `ความทึบแสง: ${selectedItem.label}`
      : 'ความทึบแสง: ชั้นบังสายตา';
    this.organOpacityResetTargetBtn.classList.toggle('hidden', !selectedItem);
    this.organOpacitySlider.value = String(opacityPct);
    this.organOpacityValEl.textContent = `${opacityPct}%`;

    const groups = om.getCategoryGroups(this.organSearchQuery);
    if (groups.length === 0) {
      this.organCategoryListEl.innerHTML = `<div class="organ-empty">ไม่พบอวัยวะที่ค้นหา</div>`;
      return;
    }

    const hasSearch = this.organSearchQuery.trim().length > 0;
    this.organCategoryListEl.innerHTML = groups
      .map((g) => {
        const expanded = hasSearch || this.expandedOrganCategories.has(g.id);
        const visibleCount = g.items.filter((i) => i.visible).length;
        const catEyeIcon = g.allHidden ? '🚫' : '👁';
        const catEyeTitle = g.allHidden ? `แสดงหมวด${g.labelTh}` : `ซ่อนหมวด${g.labelTh}`;
        const itemsHtml = expanded
          ? `<div class="organ-mesh-list">${g.items
              .map((item) => {
                const isSelected = item.id === this.selectedOrganItemId;
                const itemPct = Math.round(item.opacity * 100);
                const alphaBadge =
                  itemPct < 100 ? `<span class="organ-item-alpha">${itemPct}%</span>` : '';
                const safeLabel = this.escapeHtml(item.label);
                const safeId = this.escapeHtml(item.id);
                return `
                  <div class="organ-mesh-row">
                    <button
                      type="button"
                      class="organ-item-select${isSelected ? ' selected' : ''}${item.visible ? '' : ' is-hidden'}"
                      data-item-id="${safeId}"
                      title="${safeLabel}"
                    >
                      <span class="organ-item-name">${safeLabel}</span>
                      ${alphaBadge}
                    </button>
                    <button
                      type="button"
                      class="organ-eye-btn organ-item-eye${item.visible ? '' : ' is-hidden'}"
                      data-item-id="${safeId}"
                      data-visible="${item.visible ? '1' : '0'}"
                      title="${item.visible ? 'ซ่อน' : 'แสดง'}"
                      aria-label="${item.visible ? 'ซ่อน' : 'แสดง'} ${safeLabel}"
                    >${item.visible ? '👁' : '🚫'}</button>
                  </div>`;
              })
              .join('')}</div>`
          : '';

        return `
          <div class="organ-cat-group${g.id === 'occluding' ? ' is-occluding' : ''}">
            <div class="organ-cat-header">
              <button type="button" class="organ-cat-toggle" data-cat-id="${g.id}">
                <span>${expanded ? '▾' : '▸'}</span>
                <span>${this.escapeHtml(g.labelTh)}</span>
                <span class="organ-cat-count">${visibleCount}/${g.items.length}</span>
              </button>
              <button
                type="button"
                class="organ-eye-btn organ-cat-eye${g.allHidden ? ' is-hidden' : ''}"
                data-cat-id="${g.id}"
                data-all-hidden="${g.allHidden ? '1' : '0'}"
                title="${catEyeTitle}"
                aria-label="${catEyeTitle}"
              >${catEyeIcon}</button>
            </div>
            ${itemsHtml}
          </div>`;
      })
      .join('');
  }

  private renderLayerList(): void {
    const listEl = this.root.querySelector<HTMLElement>('#layer-list');
    const countLabelEl = this.root.querySelector<HTMLElement>('#layers-count-label');
    if (!listEl) return;

    const profile = this.sceneManager.getCharacterProfile();
    const featuredIds = [
      ...profile.toggleableLayers.map((t) => t.id),
      ...FEATURED_LAYER_ORDER,
    ];
    const layers = [...this.sceneManager.getMeshLayers()].sort((a, b) => {
      const ia = featuredIds.indexOf(a.id);
      const ib = featuredIds.indexOf(b.id);
      if (ia !== -1 && ib !== -1) return ia - ib;
      if (ia !== -1) return -1;
      if (ib !== -1) return 1;
      return 0;
    });

    if (countLabelEl) {
      countLabelEl.textContent = `ชิ้นส่วนตัวละคร (${layers.length} ชิ้น)`;
    }

    listEl.innerHTML = layers
      .map(
        (l) => `
      <label class="layer-item">
        <span>${l.labelTh}</span>
        <input type="checkbox" class="layer-checkbox" data-layer-id="${l.id}" ${l.visible ? 'checked' : ''} />
      </label>`
      )
      .join('');

    listEl.querySelectorAll<HTMLInputElement>('.layer-checkbox').forEach((chk) => {
      chk.addEventListener('change', () => {
        const id = chk.dataset.layerId!;
        this.sceneManager.setMeshLayerVisible(id, chk.checked);
      });
    });
  }

  syncCharacterUi(charId: CharacterId): void {
    this.root.querySelectorAll<HTMLButtonElement>('.char-btn').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.char === charId);
    });
    if (this.quickCharSelect.value !== charId) {
      this.quickCharSelect.value = charId;
    }
    this.selectedOrganItemId = null;
    this.organSearchQuery = '';
    this.organSearchInput.value = '';
    this.expandedOrganCategories.clear();
    this.expandedOrganCategories.add('occluding');
    this.resetReportUi();
    this.renderOrganPanel();
    this.renderLayerList();
    this.syncCalibrationInputs(this.sceneManager.getCalibration());
  }

  private setScrubberMode(mode: 'slowmo' | 'timelapse'): void {
    this.scrubberMode = mode;
    const isTl = mode === 'timelapse';
    this.scrubberModeBtn.classList.toggle('mode-timelapse', isTl);
    this.scrubberModeBtn.textContent = isTl ? '🩸 +เวลา' : '⏱ วิถี';
    this.scrubberExpandedEl.classList.toggle('is-timelapse', isTl);

    if (isTl) {
      this.syncTimeLapseUi(this.sceneManager.getTimeLapseState());
    } else {
      this.sceneManager.setTimeLapsePlaying(false);
      this.syncScrubberUi(this.sceneManager.getScrubberState());
    }
  }

  syncScrubberUi(state: ReplayScrubberState): void {
    // Sync Menu speed buttons
    this.root.querySelectorAll<HTMLButtonElement>('.speed-btn').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.speed === state.speed);
    });

    if (!state.hasShot) {
      this.scrubberWrapEl.classList.add('hidden');
      return;
    }

    this.scrubberWrapEl.classList.remove('hidden');
    this.scrubberExpandedEl.classList.toggle('hidden', this.scrubberCollapsed);
    this.scrubberCollapsedBtn.classList.toggle('hidden', !this.scrubberCollapsed);

    // Only overwrite slider/phase when in Slow-Mo mode
    if (this.scrubberMode !== 'slowmo') return;

    this.scrubberSpeedBtn.textContent = SPEED_SHORT_LABEL[state.speed];
    const pct = Math.round(state.progress * 100);
    this.scrubberSlider.value = String(Math.round(state.progress * 1000));
    this.scrubberPlayBtn.textContent = state.playing ? '⏸' : '▶';
    this.scrubberPhaseEl.textContent = `${pct}% • ${state.phaseLabelTh}`;
  }

  syncTimeLapseUi(state: TimeLapseState): void {
    const roundedMin = Math.round(state.minutes);
    const snapLabel = roundedMin === 0 ? 'ทันที' : `+${roundedMin} น.`;

    if (this.scrubberMode === 'timelapse' && state.vitals.totalShotsAccumulated > 0) {
      this.scrubberSlider.value = String(Math.round((state.minutes / 30) * 1000));
      this.scrubberPlayBtn.textContent = state.playing ? '⏸' : '▶';
      this.scrubberSpeedBtn.textContent = snapLabel;
      this.scrubberPhaseEl.textContent = `🩸 ${snapLabel} • เสียเลือด ${state.vitals.bloodLossMl.toLocaleString()} มล. (ชีพจร ${state.vitals.hrBpm})`;
    }

    // Live-sync Trauma Monitor inside Medical Report sheet across ALL modes (Firearm, Stab, Slash)
    const monEl = this.reportBodyEl.querySelector<HTMLElement>('#trauma-monitor-card');
    if (monEl && state.vitals.totalShotsAccumulated > 0) {
      this.selectedVitalsTime = state.vitals.timeframeMin;
      monEl.innerHTML = this.renderTraumaMonitorHtml(state.vitals.timeframeMin, state.minutes);
      this.bindTraumaMonitorButtons();
    }
  }

  syncGraphicsQualityUi(mode: GraphicsQualityMode): void {
    this.root.querySelectorAll<HTMLButtonElement>('.gfx-btn').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.gfx === mode);
    });
  }

  syncBackgroundUi(preset: BackgroundPreset): void {
    this.root.querySelectorAll<HTMLButtonElement>('.bg-preset-btn').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.bg === preset);
    });
  }

  updateDebugPanel(telemetry: DebugTelemetry): void {
    if (this.debugPanelEl.classList.contains('hidden')) return;
    const errText =
      telemetry.errors.length > 0 ? `\nข้อผิดพลาด:\n- ${telemetry.errors.join('\n- ')}` : '\nข้อผิดพลาด: ไม่มี';
    this.debugContentEl.textContent =
      `เฟรมเรต: ${telemetry.fps} FPS | บาดแผลสะสม: ${telemetry.totalShots}\n` +
      `ชิ้นส่วน (Mesh): ${telemetry.lastMeshName}\n` +
      `อวัยวะ/โซน: ${telemetry.lastOrganId}\n` +
      `พิกัด 3 มิติ: ${telemetry.lastWorldPoint}\n` +
      `สรุปล่าสุด: ${telemetry.lastHitSummary}${errText}`;
  }

  private setReportTab(tab: 'latest' | 'cumulative'): void {
    const isLatest = tab === 'latest';
    this.reportTabLatestBtn.classList.toggle('active', isLatest);
    this.reportTabLatestBtn.setAttribute('aria-selected', String(isLatest));
    this.reportTabCumulativeBtn.classList.toggle('active', !isLatest);
    this.reportTabCumulativeBtn.setAttribute('aria-selected', String(!isLatest));
    this.reportBodyEl.classList.toggle('hidden', !isLatest);
    this.reportCumulativeBodyEl.classList.toggle('hidden', isLatest);
  }

  private updateReportTriggerPill(report: CumulativeTraumaReport, popAnimate = false): void {
    if (report.woundCount <= 0) {
      this.lastTriggerWoundCount = 0;
      this.reportTriggerBtn.classList.add('hidden');
      return;
    }

    const shockShortTh: Record<ShockClassCode, string> = {
      normal: 'ปกติ',
      class_1: 'ช็อก I',
      class_2: 'ช็อก II',
      class_3: 'ช็อก III',
      class_4: 'ช็อก IV',
    };
    const tier = report.forensic.severityTier;
    const tone = tier === 'fatal' ? 'black' : tier === 'critical' ? 'red' : tier === 'moderate' ? 'yellow' : 'green';

    const shouldPop = popAnimate || report.woundCount > this.lastTriggerWoundCount;
    this.lastTriggerWoundCount = report.woundCount;

    const shock = shockShortTh[report.vitals.shockClass];
    const lossMl = report.vitals.cumulativeBloodLossMl.toLocaleString();
    const hr = report.vitals.heartRateBpm;
    this.reportTriggerBtn.className = `vitals-pill hud-glass hud-interactive vitals-${tone}${shouldPop ? ' pop-in' : ''}`;
    this.reportTriggerBtn.innerHTML = `
      <span class="vp-dot" aria-hidden="true"></span>
      <span class="vp-status">${shock}</span>
      <span class="vp-metric" title="เสียเลือดสะสม">${HUD_ICONS.drop}<b>${lossMl}</b><small>มล.</small></span>
      <span class="vp-metric" title="ชีพจร">${HUD_ICONS.heart}<b>${hr}</b><small>bpm</small></span>
      <span class="vp-count">${report.woundCount} แผล</span>
      <span class="vp-caret" aria-hidden="true">${HUD_ICONS.chevron}</span>`;
    this.reportTriggerBtn.setAttribute(
      'aria-label',
      `สัญญาณชีพ ${shock} · เสียเลือด ${lossMl} มล. · ชีพจร ${hr} ครั้ง/นาที · ${report.woundCount} แผล — เปิดรายงาน`
    );
    this.syncPopupTriggers();
  }

  syncCumulativeTraumaUi(report: CumulativeTraumaReport): void {
    this.latestCumulativeReport = report;
    this.updateReportTriggerPill(report, false);

    // Update tab badge with live cumulative wound count
    this.reportTabCumulativeBtn.textContent =
      report.woundCount > 0
        ? `วิเคราะห์สะสม (${report.woundCount})`
        : 'วิเคราะห์สะสม (Physio & Forensic)';

    // Only re-render cumulative HTML when underlying report state changed (preserves <details> & scroll)
    const renderKey = [
      report.woundCount,
      report.vitals.cumulativeBloodLossMl,
      report.vitals.shockClass,
      report.vitals.heartRateBpm,
      report.forensic.pattern.embeddedBladeCount,
      report.forensic.pattern.withdrawnBladeCount,
      report.forensic.severityTier,
      report.forensic.primaryCauseTh,
    ].join('|');

    if (renderKey !== this.lastCumulativeRenderKey) {
      this.lastCumulativeRenderKey = renderKey;
      this.reportCumulativeBodyEl.innerHTML = renderCumulativeTraumaHTML(report);
    }
  }

  private resetReportUi(): void {
    this.latestReport = null;
    this.latestStabReport = null;
    this.latestSlashReport = null;
    this.latestCumulativeReport = null;
    this.lastCumulativeRenderKey = '';
    this.lastTriggerWoundCount = 0;
    this.selectedVitalsTime = 0;
    this.scrubberMode = 'slowmo';
    this.scrubberModeBtn.classList.remove('mode-timelapse');
    this.scrubberModeBtn.textContent = '⏱ วิถี';
    this.scrubberExpandedEl.classList.remove('is-timelapse');
    this.reportSheetEl.classList.add('hidden');
    this.reportTriggerBtn.classList.add('hidden');
    this.scrubberWrapEl.classList.add('hidden');
    this.reportBodyEl.innerHTML = '';
    this.reportCumulativeBodyEl.innerHTML = '';
    this.reportTabCumulativeBtn.textContent = 'วิเคราะห์สะสม (Physio & Forensic)';
    this.setReportTab('latest');
  }

  private renderFbiWoundProfileSvg(report: ShotReport): string {
    const W = 340;
    const H = 114;
    const padL = 22;
    const padR = 14;
    const plotW = W - padL - padR;
    const midY = 50;
    const maxScaleCm = 50;
    const xOf = (cm: number) => padL + (Math.min(maxScaleCm, Math.max(0, cm)) / maxScaleCm) * plotW;

    const w = report.weapon;
    const b = report.ballistics;
    const isThrough = report.throughAndThroughCount > 0;
    const bodyDepthCm = Math.max(2, Math.min(maxScaleCm, report.maxDepthCm));
    const gelPenCm = Math.max(bodyDepthCm, Math.min(maxScaleCm, b.effectivePenetrationCm));
    const plotEndCm = isThrough ? bodyDepthCm : Math.min(bodyDepthCm, gelPenCm);

    const yawCm = w.highVelocityYaw ? Math.min(plotEndCm * 0.72, w.yawDepthCm ?? 10) : 0;
    const maxTempRadiusPx = Math.max(5, Math.min(34, b.effectiveTempCavityCm * 3.1));
    const basePermRadiusPx = Math.max(1.8, Math.min(11, (w.permanentCavityMm / 2) * 0.75));

    // Build smooth upper & lower envelopes for Temporary Cavity & Permanent Channel
    const steps = 28;
    const tempTop: string[] = [];
    const tempBot: string[] = [];
    const permTop: string[] = [];
    const permBot: string[] = [];

    for (let i = 0; i <= steps; i++) {
      const f = i / steps;
      const cm = f * plotEndCm;
      const x = xOf(cm);

      let tempFactor = 0.25;
      let permFactor = 1.0;

      if (w.highVelocityYaw && yawCm > 0) {
        if (cm < yawCm) {
          // Narrow "neck" before rifle bullet yaws
          tempFactor = 0.16 + 0.18 * (cm / yawCm);
          permFactor = 0.78;
        } else {
          // Explosive cavitation dome after yaw
          const postU = Math.min(1, (cm - yawCm) / Math.max(4, plotEndCm - yawCm));
          tempFactor = 0.34 + 0.66 * Math.sin(Math.min(1, postU * 1.15) * Math.PI);
          permFactor = 1.0 + 0.9 * Math.sin(Math.min(1, postU * 1.1) * Math.PI);
        }
      } else if (w.expandsOnImpact || w.fragmentsOnImpact) {
        // JHP / SP / Frangible: early rapid expansion peak
        tempFactor = 0.22 + 0.78 * Math.sin(Math.pow(f, 0.72) * Math.PI);
        permFactor = 0.85 + 0.85 * Math.sin(Math.pow(f, 0.65) * Math.PI);
      } else if (w.isSlug) {
        // 12G Slug: massive wide blunt crush channel throughout
        tempFactor = 0.52 + 0.48 * Math.sin(f * Math.PI);
        permFactor = 1.35 * (1 - f * 0.18);
      } else {
        // Standard FMJ / AP / Buckshot: modest smooth swell
        tempFactor = 0.25 + 0.55 * Math.sin(f * Math.PI);
        permFactor = 0.92 + 0.18 * Math.sin(f * Math.PI);
      }

      // Taper near retained stop
      if (!isThrough && f > 0.85) {
        const taper = 1 - (f - 0.85) / 0.15;
        tempFactor *= 0.25 + 0.75 * taper;
      }

      const tR = Math.max(2.5, maxTempRadiusPx * tempFactor);
      const pR = Math.max(1.4, Math.min(14, basePermRadiusPx * permFactor));
      tempTop.push(`${x.toFixed(1)},${(midY - tR).toFixed(1)}`);
      tempBot.unshift(`${x.toFixed(1)},${(midY + tR).toFixed(1)}`);
      permTop.push(`${x.toFixed(1)},${(midY - pR).toFixed(1)}`);
      permBot.unshift(`${x.toFixed(1)},${(midY + pR).toFixed(1)}`);
    }

    const tempPoly = [...tempTop, ...tempBot].join(' ');
    const permPoly = [...permTop, ...permBot].join(' ');

    // Depth grid ticks 0..50 cm
    const ticks = [0, 10, 20, 30, 40, 50]
      .map((cm) => {
        const tx = xOf(cm);
        return `
          <line x1="${tx.toFixed(1)}" y1="10" x2="${tx.toFixed(1)}" y2="90" stroke="rgba(148,179,198,0.16)" stroke-dasharray="${cm === 0 ? 'none' : '2,3'}" />
          <text x="${tx.toFixed(1)}" y="105" text-anchor="middle" fill="#94b3c6" font-size="8.5" font-family="monospace">${cm}</text>`;
      })
      .join('');

    // Yaw marker line
    const yawMarker =
      w.highVelocityYaw && yawCm > 1 && yawCm < plotEndCm
        ? `<line x1="${xOf(yawCm).toFixed(1)}" y1="14" x2="${xOf(yawCm).toFixed(1)}" y2="86" stroke="#fbbf24" stroke-width="1" stroke-dasharray="3,2" />
           <text x="${(xOf(yawCm) + 3).toFixed(1)}" y="21" fill="#fde68a" font-size="7.5" font-weight="600">พลิกขวาง ~${yawCm.toFixed(0)} ซม.</text>`
        : '';

    // Lead Snowstorm / Bone fragmentation flecks
    let flecksSvg = '';
    if (w.fragmentsOnImpact || report.boneFragmentCount > 0) {
      const startCm = w.highVelocityYaw ? Math.max(yawCm, plotEndCm * 0.28) : plotEndCm * 0.18;
      const count = w.fragmentsOnImpact ? 12 : 6;
      const dots: string[] = [];
      for (let i = 0; i < count; i++) {
        const u = (i + 0.5) / count;
        const fCm = Math.min(plotEndCm - 0.5, startCm + u * (plotEndCm - startCm) * 0.85);
        const angle = (i * 2.39996) % (Math.PI * 2);
        const dy = Math.sin(angle) * (4 + (i % 4) * 4.5);
        dots.push(
          `<circle cx="${xOf(fCm).toFixed(1)}" cy="${(midY + dy).toFixed(1)}" r="${i % 3 === 0 ? 1.7 : 1.15}" fill="${w.fragmentsOnImpact ? '#e2e8f0' : '#f8fafc'}" opacity="0.88" />`
        );
      }
      flecksSvg = dots.join('');
    }

    // Exit boundary or Retained bullet marker
    const endX = xOf(plotEndCm);
    const endMarker = isThrough
      ? `<line x1="${endX.toFixed(1)}" y1="10" x2="${endX.toFixed(1)}" y2="90" stroke="#fb7185" stroke-width="1.6" stroke-dasharray="4,2" />
         <text x="${Math.min(W - 56, endX + 3).toFixed(1)}" y="86" fill="#fda4af" font-size="7.5" font-weight="700">ออก ${bodyDepthCm.toFixed(0)} ซม. (${report.exitToEntryRatio.toFixed(1)}×)</text>`
      : `<circle cx="${endX.toFixed(1)}" cy="${midY}" r="4.2" fill="#facc15" stroke="#1e293b" stroke-width="1.2" />
         <text x="${Math.min(W - 60, endX + 6).toFixed(1)}" y="${midY + 3}" fill="#fde047" font-size="7.5" font-weight="700">ฝังใน ${bodyDepthCm.toFixed(1)} ซม.</text>`;

    return `
      <div class="fbi-profile-card">
        <svg class="fbi-svg" viewBox="0 0 ${W} ${H}" role="img" aria-label="แผนภาพโปรไฟล์บาดแผลมาตรฐาน FBI ระยะ 0 ถึง 50 เซนติเมตร">
          <defs>
            <linearGradient id="fbiTempGrad" x1="0" y1="0" x2="1" y2="0">
              <stop offset="0%" stop-color="#f97316" stop-opacity="0.45" />
              <stop offset="60%" stop-color="#ef4444" stop-opacity="0.34" />
              <stop offset="100%" stop-color="#fb7185" stop-opacity="0.24" />
            </linearGradient>
            <linearGradient id="fbiPermGrad" x1="0" y1="0" x2="1" y2="0">
              <stop offset="0%" stop-color="#be123c" stop-opacity="0.92" />
              <stop offset="100%" stop-color="#881337" stop-opacity="0.95" />
            </linearGradient>
          </defs>
          ${ticks}
          <line x1="${padL}" y1="${midY}" x2="${W - padR}" y2="${midY}" stroke="rgba(226,232,240,0.22)" stroke-width="0.9" />
          <polygon points="${tempPoly}" fill="url(#fbiTempGrad)" stroke="rgba(251,146,60,0.65)" stroke-width="1" />
          <polygon points="${permPoly}" fill="url(#fbiPermGrad)" stroke="rgba(251,113,133,0.75)" stroke-width="0.8" />
          ${yawMarker}
          ${flecksSvg}
          <circle cx="${padL}" cy="${midY}" r="3.4" fill="#fb923c" stroke="#0f172a" stroke-width="1" />
          ${endMarker}
          <text x="${W - padR}" y="105" text-anchor="end" fill="#64748b" font-size="7.5">ซม.</text>
        </svg>
        <div class="fbi-legend">
          <span class="fbi-legend-item"><i class="fbi-dot" style="background:#be123c"></i>โพรงถาวร (Permanent ⌀${w.permanentCavityMm} มม.)</span>
          <span class="fbi-legend-item"><i class="fbi-dot" style="background:#f97316"></i>โพรงชั่วคราว (Temporary ⌀${(b.effectiveTempCavityCm * 2).toFixed(1)} ซม.)</span>
          ${w.fragmentsOnImpact ? `<span class="fbi-legend-item"><i class="fbi-dot" style="background:#e2e8f0"></i>แตกสะเก็ดตะกั่ว (Lead Snowstorm)</span>` : ''}
          ${report.boneDeflectionDeg > 0 ? `<span class="fbi-legend-item"><i class="fbi-dot" style="background:#facc15"></i>แฉลบกระดูก ~${report.boneDeflectionDeg.toFixed(0)}°</span>` : ''}
        </div>
      </div>
    `;
  }

  private renderTraumaMonitorHtml(minutes: VitalsTimeframeMin, continuousMinutes?: number): string {
    const v =
      continuousMinutes !== undefined
        ? this.sceneManager.getVitalsAtContinuousMinutes(continuousMinutes)
        : this.sceneManager.getVitalsSnapshot(minutes);
    const counts = this.sceneManager.vitals.getWoundCounts();
    const timeOptions: { min: VitalsTimeframeMin; label: string }[] = [
      { min: 0, label: 'ทันที' },
      { min: 5, label: '+5 นาที' },
      { min: 15, label: '+15 นาที' },
      { min: 30, label: '+30 นาที' },
    ];
    const barPct = Math.min(100, Math.round((v.bloodLossPct / 50) * 100));
    const bpText = v.bpSys === 0 ? '0/0' : `${v.bpSys}/${v.bpDia}`;

    const breakdownParts: string[] = [];
    if (counts.firearm > 0) breakdownParts.push(`ปืน ${counts.firearm}`);
    if (counts.stab > 0) breakdownParts.push(`แทง ${counts.stab}`);
    if (counts.slash > 0) breakdownParts.push(`ฟัน ${counts.slash}`);
    const countLabel =
      breakdownParts.length > 0
        ? `สะสมรวม ${counts.total} แผล (${breakdownParts.join(' · ')})`
        : `สะสมรวม ${v.totalShotsAccumulated} แผล`;

    const withdrawnCount = this.latestCumulativeReport?.forensic.pattern.withdrawnBladeCount ?? 0;
    const tamponadeBadges: string[] = [];
    if (counts.embeddedBlades > 0) {
      tamponadeBadges.push(
        `<div class="tamponade-badge">🗡 ใบมีดปักคาแผล ${counts.embeddedBlades} เล่ม — ปักคาไว้ (เลือดออก 1× • Tamponade จนกว่าจะดึงออก)</div>`
      );
    }
    if (withdrawnCount > 0) {
      tamponadeBadges.push(
        `<div class="tamponade-badge">🩸 ดึงอาวุธออก: สูญเสียแรงกดห้ามเลือด ×2</div>`
      );
    }
    const tamponadeHtml = tamponadeBadges.join('');

    return `
      <div class="trauma-mon-top">
        <span class="atls-badge atls-${v.statusColor}">${v.atlsLabelTh}</span>
        <span class="vitals-shots-tag">${countLabel}</span>
      </div>
      ${tamponadeHtml}

      <div class="vitals-time-tabs" role="tablist" aria-label="ช่วงเวลาหลังบาดเจ็บ">
        ${timeOptions
          .map(
            (opt) => `
          <button
            type="button"
            class="vitals-time-btn ${opt.min === minutes ? 'active' : ''}"
            data-vitals-min="${opt.min}"
          >${opt.label}</button>`
          )
          .join('')}
      </div>

      <div class="vitals-grid">
        <div class="vital-cell">
          <span class="vital-label">ชีพจร (HR)</span>
          <span class="vital-val vital-hr">${v.hrBpm}</span>
          <span class="vital-unit">ครั้ง/นาที</span>
        </div>
        <div class="vital-cell">
          <span class="vital-label">ความดัน (BP)</span>
          <span class="vital-val vital-bp">${bpText}</span>
          <span class="vital-unit">มม.ปรอท</span>
        </div>
        <div class="vital-cell">
          <span class="vital-label">ออกซิเจน (SpO₂)</span>
          <span class="vital-val vital-spo2">${v.spo2Pct}%</span>
          <span class="vital-unit">ความอิ่มตัว</span>
        </div>
        <div class="vital-cell">
          <span class="vital-label">หายใจ (RR)</span>
          <span class="vital-val vital-rr">${v.rrPerMin}</span>
          <span class="vital-unit">ครั้ง/นาที</span>
        </div>
      </div>

      <div class="blood-loss-box">
        <div class="blood-loss-row">
          <span>🩸 เสียเลือดสะสม: <strong>${v.bloodLossMl.toLocaleString()} มล. (${v.bloodLossPct}%)</strong></span>
          <span>อัตรา ~${v.bleedRateMlPerMin.toLocaleString()} มล./นาที</span>
        </div>
        <div class="blood-loss-bar-bg">
          <div class="blood-loss-bar-fill" style="width:${barPct}%"></div>
        </div>
      </div>

      <div class="vitals-summary">
        <strong>ระดับความรู้สึกตัว:</strong> ${v.consciousnessTh}<br />
        ${v.clinicalSummaryTh}
      </div>

      <div class="vitals-edu-note">
        * ค่าสัญญาณชีพและปริมาณเลือดเสียสะสมเป็นการจำลองตามเกณฑ์ ATLS (ภาวะช็อกจากการเสียเลือดระดับ I–IV) หากไม่ได้รับการห้ามเลือดหรือกู้ชีพ เพื่อการศึกษาเท่านั้น
      </div>
    `;
  }

  private bindTraumaMonitorButtons(): void {
    const monEl = this.reportBodyEl.querySelector<HTMLElement>('#trauma-monitor-card');
    if (!monEl) return;
    monEl.querySelectorAll<HTMLButtonElement>('.vitals-time-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const min = Number(btn.dataset.vitalsMin) as VitalsTimeframeMin;
        this.selectedVitalsTime = min;
        this.sceneManager.setTimeLapsePlaying(false);
        this.sceneManager.setTimeLapseMinutes(min);
      });
    });
  }

  showShotReport(report: ShotReport, silent = false): void {
    this.latestReport = report;
    this.updateWeaponReadouts();

    const triageShortMap = {
      green: 'เขียว',
      yellow: 'เหลือง',
      red: 'แดง',
      black: 'ดำ',
    };

    const totalWounds = Math.max(report.shotNumber, this.sceneManager.vitals.getTotalWounds());
    const cumReport = this.sceneManager.getCumulativeTraumaReport();
    this.syncCumulativeTraumaUi(cumReport);
    this.updateReportTriggerPill(cumReport, true);

    this.reportHeaderBadgeEl.className = `triage-pill triage-${report.triageLevel}`;
    this.reportHeaderBadgeEl.textContent = `กระสุน #${report.shotNumber} • คัดกรองสี${triageShortMap[report.triageLevel]}`;

    const hitTargetsSummary =
      report.directOrgans.length > 0
        ? report.directOrgans.map((id) => ORGAN_MEDICAL_DATA[id].nameTh.split(' (')[0]).join(', ')
        : report.zonesHit.map((z) => ZONE_MEDICAL_DATA[z].nameTh).join(', ');
    this.reportHeaderSubEl.textContent = `${report.weapon.shortName} (${this.formatDistance(report.ballistics.distanceMeters)}) → ${hitTargetsSummary || 'บาดเจ็บเนื้อเยื่ออ่อน'}`;

    const statusText =
      report.weapon.pelletCount > 1
        ? `เข้าเป้า ${report.pelletsHitCount}/${report.weapon.pelletCount} เม็ด (ทะลุออก ${report.throughAndThroughCount} • ฝังใน ${report.retainedCount})`
        : report.throughAndThroughCount > 0
          ? 'ทะลุออก (Through-and-Through — พบแผลเข้า + แผลออก)'
          : 'กระสุนฝังค้างในร่างกาย (Retained Bullet — ไม่มีแผลออก)';

    // Build Ballistic Path Flowchart HTML
    const pathStepsHtml =
      report.organPathSteps.length > 0
        ? report.organPathSteps
            .map((step, idx) => {
              const badge =
                step.hitType === 'direct'
                  ? 'โดนตรง'
                  : step.hitType === 'fragment'
                    ? 'สะเก็ดกระดูก'
                    : 'ช็อกเวฟ';
              const cls =
                step.hitType === 'direct'
                  ? 'flow-step-direct'
                  : step.hitType === 'fragment'
                    ? 'flow-step-fragment'
                    : 'flow-step-shock';
              return `
                <div class="flow-organ-pill ${cls}">
                  <span class="flow-step-idx">${idx + 1}</span>
                  <span>${step.nameTh}</span>
                  <span class="flow-step-meta">ลึก ${step.depthCm.toFixed(1)} ซม. · ${badge}</span>
                </div>`;
            })
            .join('')
        : `<div class="flow-organ-pill flow-step-soft">ชั้นกล้ามเนื้อและเนื้อเยื่ออ่อน (${report.zonesHit.map((z) => ZONE_MEDICAL_DATA[z].nameTh).join(', ') || 'ไม่ถูกอวัยวะหลัก'})</div>`;

    const boneDeflectBanner =
      report.boneDeflectionDeg > 0
        ? `<div class="flow-bone-note">🦴 ชนกระดูกแฉลบเปลี่ยนทิศ ~${report.boneDeflectionDeg.toFixed(0)}°${report.boneFragmentCount > 0 ? ` • แตกสะเก็ดกระดูก ${report.boneFragmentCount} ชิ้น` : ''}</div>`
        : '';

    const isThrough = report.throughAndThroughCount > 0;
    const outcomeNodeHtml = isThrough
      ? `
        <div class="flow-node flow-node-exit">
          <div class="flow-node-title">🔴 ทะลุออกที่: ${report.exitLocationTh || 'ด้านตรงข้ามลำตัว'}</div>
          <div class="flow-node-sub">
            แผลทางออกฉีกขาดกว้างกว่าทางเข้า ~${report.exitToEntryRatio.toFixed(1)}× • ความเร็วคงเหลือ ~${report.residualVelocityMs} m/s • ระยะทางในร่างกาย ${report.maxDepthCm.toFixed(1)} ซม.
          </div>
        </div>`
      : `
        <div class="flow-node flow-node-retained">
          <div class="flow-node-title">🟡 หยุดฝังในที่: ${report.stoppedLocationTh || 'เนื้อเยื่อภายใน'}</div>
          <div class="flow-node-sub">
            ความลึกรวม ${report.maxDepthCm.toFixed(1)} ซม. • ถ่ายเทพลังงานจลน์เข้าสู่ร่างกาย 100% (ไม่มีแผลทางออก)
          </div>
        </div>`;

    const directChips = report.directOrgans
      .map((id) => `<span class="injury-chip chip-direct">🔴 โดนตรง: ${ORGAN_MEDICAL_DATA[id].nameTh}</span>`)
      .join('');

    const fragmentChips = report.fragmentOrgans
      .map((id) => `<span class="injury-chip chip-fragment">🦴 สะเก็ดกระดูก: ${ORGAN_MEDICAL_DATA[id].nameTh}</span>`)
      .join('');

    const shockChips = report.shockwaveOrgans
      .map((id) => `<span class="injury-chip chip-shock">🟠 แรงอัดช็อกเวฟ: ${ORGAN_MEDICAL_DATA[id].nameTh}</span>`)
      .join('');

    const zoneCards = report.zonesHit
      .map((zId) => {
        const z = ZONE_MEDICAL_DATA[zId];
        return `
          <div class="zone-alert-box">
            <div class="zone-alert-title">📍 โซนกายวิภาค: ${z.nameTh} (${z.nameEn})</div>
            <div class="zone-alert-meta"><strong>ความเสี่ยงหลอดเลือด:</strong> ${z.majorVesselsTh}</div>
            <div class="zone-alert-meta"><strong>ความเสี่ยงกระดูก/โครงสร้าง:</strong> ${z.boneRiskTh}</div>
          </div>`;
      })
      .join('');

    const sensationCards = report.sensationEntries
      .map(
        (entry) => `
        <div class="sensation-card">
          <div class="sensation-target">🩺 ${entry.targetLabelTh}</div>
          <div class="sensation-row">
            <span class="sensation-tag tag-immediate">⚡ ทันที (0–30 วินาทีแรก)</span>
            <p>${entry.sensation.immediateTh}</p>
          </div>
          <div class="sensation-row">
            <span class="sensation-tag tag-subsequent">⏱ นาทีถัดมา</span>
            <p>${entry.sensation.subsequentTh}</p>
          </div>
          <div class="sensation-row">
            <span class="sensation-tag tag-why">🧠 เหตุผลทางสรีรวิทยา</span>
            <p>${entry.sensation.physiologicalWhyTh}</p>
          </div>
        </div>`
      )
      .join('');

    this.reportBodyEl.innerHTML = `
      <!-- Triage & Survival Banner -->
      <div class="triage-banner triage-banner-${report.triageLevel}">
        <div class="triage-banner-title">${report.triageLabelTh}</div>
        <div class="triage-banner-window">⏱ หน้าต่างเวลาวิกฤต (Survival Window): ${report.survivalWindowTh}</div>
      </div>

      <!-- Ballistic Path Flowchart -->
      <div class="report-section">
        <h3>🧭 แผนผังเส้นทางกระสุน (Ballistic Path Flowchart)</h3>
        <div class="ballistic-flowchart">
          <div class="flow-node flow-node-entry">
            <div class="flow-node-title">🟠 จุดเข้า: ${report.entryLocationTh}</div>
            <div class="flow-node-sub">${report.entryWoundBriefTh}</div>
          </div>
          <div class="flow-arrow" aria-hidden="true">↓</div>
          <div class="flow-node flow-node-path">
            <div class="flow-node-title">🧬 โครงสร้างตามแนววิถีกระสุน</div>
            <div class="flow-organ-list">${pathStepsHtml}</div>
            ${boneDeflectBanner}
          </div>
          <div class="flow-arrow" aria-hidden="true">↓</div>
          ${outcomeNodeHtml}
        </div>
      </div>

      <!-- 2D SVG FBI Wound Ballistics Profile (0 -> 50 cm) -->
      <div class="report-section">
        <h3>📊 โปรไฟล์บาดแผลมาตรฐาน FBI (Wound Profile 0 → 50 ซม.)</h3>
        ${this.renderFbiWoundProfileSvg(report)}
      </div>

      <!-- Cumulative ATLS Trauma & Vitals Monitor -->
      <div class="report-section">
        <h3>📟 มอนิเตอร์สัญญาณชีพจำลอง &amp; อัตราเสียเลือด (Trauma Monitor)</h3>
        <div id="trauma-monitor-card" class="trauma-monitor">
          ${this.renderTraumaMonitorHtml(this.selectedVitalsTime)}
        </div>
      </div>

      <!-- 1. Ballistic & Forensic Summary -->
      <div class="report-section">
        <h3>1. สรุปวิถีกระสุนและนิติเวชศาสตร์</h3>
        <div class="forensic-grid">
          <div><span>อาวุธ / กระสุน</span><strong>${report.weapon.name}</strong></div>
          <div><span>ระยะยิง</span><strong>${this.formatDistance(report.ballistics.distanceMeters)} (${report.forensic.rangeClassTh.split(' (')[0]})</strong></div>
          <div><span>ความเร็ว / พลังงานกระทบ</span><strong>${report.ballistics.impactVelocityMs} m/s • ${report.ballistics.impactEnergyJ.toLocaleString()} J</strong></div>
          <div><span>สถานะการทะลุ</span><strong>${statusText}</strong></div>
        </div>
        <div class="forensic-note">
          <strong>ลักษณะปากแผลทางนิติเวช:</strong> ${report.forensic.entryWoundCharacteristicsTh}
        </div>
      </div>

      <!-- 2. Injured Organs / Zones -->
      <div class="report-section">
        <h3>2. อวัยวะและโครงสร้างที่บาดเจ็บ</h3>
        ${directChips || fragmentChips || shockChips ? `<div class="injury-chip-list">${directChips}${fragmentChips}${shockChips}</div>` : ''}
        ${zoneCards}
      </div>

      <!-- 3. Sensation & Acute Symptoms -->
      <div class="report-section">
        <h3>3. ความรู้สึกและอาการที่ผู้ถูกยิงเผชิญ (Sensation &amp; Acute Symptoms)</h3>
        <div class="sensation-stack">
          ${sensationCards}
        </div>
      </div>

      <!-- 4. Pathophysiology -->
      <div class="report-section">
        <h3>4. กลไกพยาธิสรีรวิทยา (Pathophysiology)</h3>
        <ul class="medical-list">
          ${report.pathophysiologyTh.map((item) => `<li>${item}</li>`).join('')}
        </ul>
      </div>

      <!-- 5. ATLS / TCCC First Aid -->
      <div class="report-section">
        <h3>5. แนวทางการกู้ชีพและปฐมพยาบาลเบื้องต้น (ATLS / TCCC)</h3>
        <ul class="medical-list list-atls">
          ${report.firstAidAtlsTh.map((item) => `<li>${item}</li>`).join('')}
        </ul>
      </div>

      <p class="disclaimer-note">
        ⚠️ ข้อจำกัดความรับผิดชอบ (Educational Disclaimer): ข้อมูลและแบบจำลองวิถีกระสุนนี้จัดทำขึ้นเพื่อการศึกษาทางกายวิภาคศาสตร์ สรีรวิทยา และนิติวิทยาศาสตร์เท่านั้น ไม่สามารถใช้แทนการวินิจฉัยหรือการรักษาทางการแพทย์จริงได้
      </p>
    `;

    this.bindTraumaMonitorButtons();

    if (!silent) {
      // Show brief toast summarizing what was hit; user taps the glowing Report button to open full sheet
      this.showToast(`โดน: ${hitTargetsSummary || 'เนื้อเยื่ออ่อน'} — รวม ${totalWounds} แผล · แตะแถบสัญญาณชีพมุมซ้ายบนเพื่อดูรายงาน`);
    }
  }

  showStabReport(report: StabTraumaReport, silent = false): void {
    this.latestStabReport = report;

    const triageShortMap = { green: 'เขียว', yellow: 'เหลือง', red: 'แดง', black: 'ดำ' };
    const totalWounds = Math.max(report.stabNumber, this.sceneManager.vitals.getTotalWounds());
    const cumReport = this.sceneManager.getCumulativeTraumaReport();
    this.syncCumulativeTraumaUi(cumReport);
    this.updateReportTriggerPill(cumReport, true);

    this.reportHeaderBadgeEl.className = `triage-pill triage-${report.triageLevel}`;
    this.reportHeaderBadgeEl.textContent = `แผลแทง #${report.stabNumber} • ${report.woundTypeTh} • คัดกรองสี${triageShortMap[report.triageLevel]}`;

    const hitSummary =
      report.penetratedStructures.length > 0
        ? report.penetratedStructures.map((s) => s.nameTh).join(' → ')
        : 'ชั้นเนื้อเยื่ออ่อนเท่านั้น';
    this.reportHeaderSubEl.textContent = `${report.weaponNameTh} (ลึก ${report.actualDepthCm.toFixed(1)} ซม.) → ${hitSummary}`;

    const edgeMorphologyLabel: Record<StabTraumaReport['edgeType'], string> = {
      single: 'คมด้านเดียว (Single-Edge — มุมหนึ่งแหลม อีกมุมทู่/หางปลา)',
      double: 'คมสองด้าน (Double-Edge — มุมแผลทั้งสองด้านเรียวแหลม)',
      serrated: 'สันฟันเลื่อย (Serrated Spine — ด้านคมเรียบ ด้านสันมีรอยครูดถลอก)',
      round: 'แท่งกลมปลายแหลม (Round Shaft — รูเจาะทรงกลมขนาดเล็ก)',
    };

    const structuresHtml =
      report.penetratedStructures.length > 0
        ? report.penetratedStructures
            .map(
              (s, idx) => `
              <div class="flow-organ-pill ${s.isBoneStopImpact ? 'flow-step-shock' : 'flow-step-direct'}">
                <span class="flow-step-idx">${idx + 1}</span>
                <span>${s.nameTh} (${s.name})</span>
                <span class="flow-step-meta">
                  ${
                    s.isBoneStopImpact
                      ? `หยุดชนกระดูกที่ความลึก ${s.entryDepthCm.toFixed(1)} ซม.`
                      : `ความลึก ${s.entryDepthCm.toFixed(1)}–${s.exitDepthCm.toFixed(1)} ซม. · หนา ${s.thicknessCm.toFixed(1)} ซม.`
                  }
                </span>
              </div>`
            )
            .join('')
        : `<div class="flow-organ-pill flow-step-soft">ชั้นไขมันใต้ผิวหนังและกล้ามเนื้อ (แนวโพรงแผลลึก ${report.actualDepthCm.toFixed(1)} ซม.)</div>`;

    const boneBanner = report.boneStop
      ? `<div class="flow-bone-note">🦴 หยุดชนกระดูกทึบ (Cortical Bone Stop): ปลายใบมีดติดหยุดที่ <strong>${report.boneImpactNameTh ?? report.boneImpactName ?? 'กระดูก'}</strong> ที่ความลึก ${report.actualDepthCm.toFixed(1)} ซม.</div>`
      : '';

    const hiltBanner = report.hiltBruise
      ? `<div class="forensic-note" style="margin-top:6px;"><strong>รอยฟกช้ำจากโกร่งมีด (Hilt / Guard Contusion):</strong> ใบมีดแทงจมสุดความยาว (${report.bladeLengthCm} ซม.) ร่วมกับการยุบตัวของเนื้อเยื่อ ${report.tissueCompressionCm.toFixed(1)} ซม. ทำให้เกิดรอยช้ำรูปโกร่งมีดรอบปากแผลทางเข้า</div>`
      : '';

    this.reportBodyEl.innerHTML = `
      <div class="triage-banner triage-banner-${report.triageLevel}">
        <div class="triage-banner-title">${report.triageLabelTh}</div>
        <div class="triage-banner-window">⏱ หน้าต่างเวลาวิกฤต (Survival Window): ${report.survivalWindowTh}</div>
      </div>

      <div class="report-section">
        <h3>📟 มอนิเตอร์สัญญาณชีพและเลือดเสียสะสม (Cumulative Trauma Monitor)</h3>
        <div id="trauma-monitor-card" class="trauma-monitor">
          ${this.renderTraumaMonitorHtml(this.selectedVitalsTime)}
        </div>
      </div>

      <div class="report-section">
        <h3>🗡 สรุปบาดแผลจากของมีคมทางนิติเวช (Sharp-Force Trauma)</h3>
        <div class="forensic-grid">
          <div><span>ชนิดบาดแผล</span><strong>${report.woundTypeTh}${report.exitSlitWidthCm !== null ? ' (ทะลุเข้า + ออก)' : ''}</strong></div>
          <div><span>อาวุธที่ใช้</span><strong>${report.weaponNameTh}</strong></div>
          <div><span>ความลึกแนวแผล</span><strong>${report.actualDepthCm.toFixed(1)} ซม. / ใบมีด ${report.bladeLengthCm} ซม.${report.tissueCompressionCm > 0 ? ` (ยุบตัว +${report.tissueCompressionCm.toFixed(1)} ซม.)` : ''}</strong></div>
          <div><span>ความกว้างปากแผล</span><strong>${report.entrySlitWidthCm.toFixed(2)} ซม.${report.exitSlitWidthCm !== null ? ` • ทางออก ${report.exitSlitWidthCm.toFixed(2)} ซม.` : ''}</strong></div>
          <div><span>ลักษณะขอบแผล</span><strong>${edgeMorphologyLabel[report.edgeType]}</strong></div>
          <div><span>แรงแทง / มุมหมุนใบมีด</span><strong>${report.thrustForceN} นิวตัน • ${report.rollAngleDeg}°</strong></div>
          <div><span>รอยช้ำโกร่งมีด (Hilt Bruise)</span><strong>${report.hiltBruise ? 'พบรอยช้ำจากการกระแทกโกร่ง' : 'ไม่พบ'}</strong></div>
          <div><span>การชนกระดูก (Bone Stop)</span><strong>${report.boneStop ? `หยุดชนกระดูก (${report.boneImpactNameTh ?? report.boneImpactName ?? 'กระดูก'})` : 'ไม่ชนกระดูก'}</strong></div>
        </div>
        ${hiltBanner}
      </div>

      <div class="report-section">
        <h3>🧬 ลำดับโครงสร้างและอวัยวะที่ถูกแทงทะลุ (ความลึกและความหนาจริง)</h3>
        <div class="flow-organ-list">${structuresHtml}</div>
        ${boneBanner}
      </div>

      <div class="report-section">
        <h3>🩸 ระดับความรุนแรงของการเสียเลือด: ${report.hemorrhageSeverityTh}</h3>
        <ul class="medical-list">
          ${report.hemorrhageNotes.map((n) => `<li>${n}</li>`).join('')}
        </ul>
      </div>

      <div class="report-section">
        <h3>🚑 แนวทางปฐมพยาบาลและการกู้ชีพตามเกณฑ์ ATLS (บาดแผลของมีคม)</h3>
        <ul class="medical-list list-atls">
          ${report.firstAidAtlsTh.map((a) => `<li>${a}</li>`).join('')}
        </ul>
      </div>

      <p class="disclaimer-note">
        ⚠️ ข้อจำกัดความรับผิดชอบ: แบบจำลองบาดแผลจากการแทงนี้จัดทำขึ้นเพื่อการศึกษาทางกายวิภาคศาสตร์และนิติวิทยาศาสตร์เท่านั้น (ไม่มีกลไกโพรงชั่วคราวแบบกระสุนความเร็วสูง) ไม่สามารถใช้แทนการวินิจฉัยหรือการรักษาทางการแพทย์จริงได้
      </p>
    `;

    this.bindTraumaMonitorButtons();

    if (!silent) {
      this.showToast(
        `${report.woundTypeTh}: ลึก ${report.actualDepthCm.toFixed(1)} ซม.${report.boneStop ? ' (หยุดชนกระดูก)' : ''} — รวม ${totalWounds} แผล · แตะแถบสัญญาณชีพมุมซ้ายบนเพื่อดูรายงาน`
      );
    }
  }

  showSlashReport(report: SlashTraumaReport, silent = false): void {
    this.latestSlashReport = report;

    const triageShortMap = { green: 'เขียว', yellow: 'เหลือง', red: 'แดง', black: 'ดำ' };
    const totalWounds = Math.max(report.slashNumber, this.sceneManager.vitals.getTotalWounds());

    const boneTierLabelTh: Record<'none' | 'score' | 'kerf' | 'fracture', string> = {
      none: '',
      score: 'ขูดผิวกระดูก (Score)',
      kerf: 'รอยบากกระดูก (Kerf)',
      fracture: 'กระดูกแตกร้าว (Fracture)',
    };

    const cumReport = this.sceneManager.getCumulativeTraumaReport();
    this.syncCumulativeTraumaUi(cumReport);
    this.updateReportTriggerPill(cumReport, true);

    this.reportHeaderBadgeEl.className = `triage-pill triage-${report.triageLevel}`;
    this.reportHeaderBadgeEl.textContent = `แผลฟัน #${report.slashNumber} • ${report.woundTypeTh} • คัดกรองสี${triageShortMap[report.triageLevel]}`;

    const hitSummary =
      report.damagedStructures.length > 0
        ? report.damagedStructures.map((s) => s.nameTh).join(', ')
        : 'ชั้นเนื้อเยื่ออ่อนเท่านั้น';
    this.reportHeaderSubEl.textContent = `${report.weaponNameTh} (ยาว ${report.incisionLengthCm.toFixed(1)} × ลึก ${report.maxDepthCm.toFixed(1)} ซม.) → ${hitSummary}`;

    const structuresHtml =
      report.damagedStructures.length > 0
        ? report.damagedStructures
            .map((s, idx) => {
              const boneTag =
                s.worstBoneDamageTier !== 'none' ? ` · กระดูก: ${boneTierLabelTh[s.worstBoneDamageTier]}` : '';
              const cls =
                s.worstBoneDamageTier === 'fracture'
                  ? 'flow-step-fragment'
                  : s.worstBoneDamageTier === 'kerf' || s.worstBoneDamageTier === 'score'
                    ? 'flow-step-shock'
                    : 'flow-step-direct';
              return `
                <div class="flow-organ-pill ${cls}">
                  <span class="flow-step-idx">${idx + 1}</span>
                  <span>${s.nameTh} (${s.organName})</span>
                  <span class="flow-step-meta">แนวตัด ${s.cutLengthCm.toFixed(1)} ซม. · ลึกสุด ${s.maxDepthCm.toFixed(1)} ซม.${boneTag}</span>
                </div>`;
            })
            .join('')
        : `<div class="flow-organ-pill flow-step-soft">ผิวหนัง ชั้นไขมันใต้ผิวหนัง และกล้ามเนื้อ (แนวฟันไม่ตัดผ่านอวัยวะภายใน)</div>`;

    const boneHtml =
      report.boneFindings.length > 0
        ? report.boneFindings
            .map(
              (b) =>
                `<div class="flow-bone-note">🦴 <strong>${b.structureNameTh}</strong> [${boneTierLabelTh[b.tier]}]: ${b.note}</div>`
            )
            .join('')
        : '';

    const regionalNoteHtml = report.regionalNote
      ? `<div class="forensic-note" style="margin-top:6px;"><strong>ข้อสังเกตเชิงกายวิภาคตามบริเวณ:</strong> ${report.regionalNote}</div>`
      : '';

    const severedBannerHtml = report.severedLabelTh
      ? `<div class="forensic-note" style="margin-top:8px;border-color:rgba(248,113,113,0.65);background:rgba(220,38,38,0.18);color:#fee2e2;"><strong>⚠️ การตัดขาดอวัยวะสมบูรณ์ (Dismemberment):</strong> ${report.severedLabelTh}</div>`
      : '';

    this.reportBodyEl.innerHTML = `
      <div class="triage-banner triage-banner-${report.triageLevel}">
        <div class="triage-banner-title">${report.triageLabelTh}</div>
        <div class="triage-banner-window">⏱ หน้าต่างเวลาวิกฤต (Survival Window): ${report.survivalWindowTh}</div>
      </div>

      ${severedBannerHtml}

      <div class="report-section">
        <h3>📟 มอนิเตอร์สัญญาณชีพและเลือดเสียสะสม (Cumulative Trauma Monitor)</h3>
        <div id="trauma-monitor-card" class="trauma-monitor">
          ${this.renderTraumaMonitorHtml(this.selectedVitalsTime)}
        </div>
      </div>

      <div class="report-section">
        <h3>⚔ สรุปบาดแผลฟันและสับทางนิติเวช (Incised / Chop Wound)</h3>
        <div class="forensic-grid">
          <div><span>ชนิดบาดแผล</span><strong>${report.woundTypeTh}</strong></div>
          <div><span>อาวุธที่ใช้</span><strong>${report.weaponNameTh}</strong></div>
          <div><span>ความยาวปากแผล</span><strong>${report.incisionLengthCm.toFixed(1)} ซม.</strong></div>
          <div><span>ความลึกสูงสุด</span><strong>${report.maxDepthCm.toFixed(1)} ซม.</strong></div>
          <div><span>แรงเหวี่ยง / มุมเอียงใบมีด</span><strong>${report.swingForceN} นิวตัน • ${report.bladePitchDeg}°</strong></div>
          <div><span>ทิศทางหางแผล (Tailing)</span><strong>${report.tailingDirection}</strong></div>
        </div>
        ${regionalNoteHtml}
      </div>

      <div class="report-section">
        <h3>🧬 โครงสร้างและอวัยวะที่ถูกแนวฟันตัดผ่าน (ตรวจจับจากโมเดล 3 มิติจริง)</h3>
        <div class="flow-organ-list">${structuresHtml}</div>
        ${boneHtml}
      </div>

      <div class="report-section">
        <h3>🩸 ระดับความรุนแรงของการเสียเลือด: ${report.hemorrhageSeverityTh}</h3>
        <ul class="medical-list">
          ${report.hemorrhageNotes.map((n) => `<li>${n}</li>`).join('')}
        </ul>
      </div>

      <div class="report-section">
        <h3>🚑 แนวทางปฐมพยาบาลและการกู้ชีพตามเกณฑ์ ATLS (บาดแผลฟัน/สับ)</h3>
        <ul class="medical-list list-atls">
          ${report.firstAidAtlsTh.map((a) => `<li>${a}</li>`).join('')}
        </ul>
      </div>

      <p class="disclaimer-note">
        ⚠️ ข้อจำกัดความรับผิดชอบ: แบบจำลองบาดแผลจากการฟันและสับนี้จัดทำขึ้นเพื่อการศึกษาทางกายวิภาคศาสตร์และนิติวิทยาศาสตร์เท่านั้น โครงสร้างที่รายงานอ้างอิงจากชิ้นส่วน 3 มิติที่ถูกแนวระนาบใบมีดตัดผ่านจริง ไม่สามารถใช้แทนการวินิจฉัยหรือการรักษาทางการแพทย์ได้
      </p>
    `;

    this.bindTraumaMonitorButtons();

    if (!silent) {
      if (report.severedLabelTh) {
        this.showToast(
          `⚔ ${report.severedLabelTh} — รวม ${totalWounds} แผล · แตะแถบสัญญาณชีพมุมซ้ายบนเพื่อดูรายงานนิติเวช`
        );
      } else {
        this.showToast(
          `${report.woundTypeTh}: ยาว ${report.incisionLengthCm.toFixed(1)} × ลึก ${report.maxDepthCm.toFixed(1)} ซม. — รวม ${totalWounds} แผล · แตะแถบสัญญาณชีพมุมซ้ายบนเพื่อดูรายงาน`
        );
      }
    }
  }

  /** Remove every listener the HUD registered (window + its own DOM), stop timers and clear its markup */
  dispose(): void {
    this.domListeners.abort();
    for (const obs of this.uiObservers) obs.disconnect();
    this.uiObservers.length = 0;
    document.body.classList.remove('hud-fps-integrated');
    if (this.toastTimer !== null) {
      window.clearTimeout(this.toastTimer);
      this.toastTimer = null;
    }
    document.body.classList.remove('mode-aim-cursor');
    this.root.replaceChildren();
  }

  showToast(message: string): void {
    this.toastEl.textContent = message;
    this.toastEl.classList.add('visible');
    if (this.toastTimer !== null) {
      window.clearTimeout(this.toastTimer);
    }
    this.toastTimer = window.setTimeout(() => {
      this.toastEl.classList.remove('visible');
    }, 2400);
  }
}
