import type { EnvironmentManager } from './EnvironmentManager';
import {
  ENVIRONMENT_PRESETS,
  TIME_PRESETS,
  type EnvironmentPresetId,
  type EnvironmentQualityMode,
  type EnvironmentState,
} from './types';

const STYLE_ID = 'env-hud-scoped-styles';

function formatClock(hour: number): string {
  const norm = ((hour % 24) + 24) % 24;
  const h = Math.floor(norm);
  const m = Math.floor((norm - h) * 60);
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

function getTimeIcon(hour: number): string {
  const h = ((hour % 24) + 24) % 24;
  if (h >= 5.2 && h < 7.8) return '🌅';
  if (h >= 7.8 && h < 16.2) return '☀️';
  if (h >= 16.2 && h < 19.2) return '🌇';
  return '🌙';
}

function injectScopedStyles(): void {
  if (document.getElementById(STYLE_ID)) return;
  const style = document.createElement('style');
  style.id = STYLE_ID;
  style.textContent = `
    .env-hud-anchor {
      position: absolute;
      top: 50px;
      right: 2px;
      z-index: 16;
      display: flex;
      flex-direction: column;
      align-items: flex-end;
      gap: 6px;
      pointer-events: none;
      font-family: var(--font-sans, 'IBM Plex Sans Thai', -apple-system, sans-serif);
    }

    .env-hud-anchor.env-hud-fallback {
      position: fixed;
      top: calc(env(safe-area-inset-top, 0px) + 104px);
      right: calc(env(safe-area-inset-right, 0px) + 8px);
      z-index: 28;
    }

    .env-hud-trigger {
      pointer-events: auto;
      appearance: none;
      display: inline-flex;
      align-items: center;
      gap: 6px;
      height: 36px;
      padding: 0 11px;
      border-radius: 11px;
      border: 1px solid var(--border-subtle, rgba(148, 179, 198, 0.28));
      background: var(--bg-surface, rgba(14, 22, 29, 0.84));
      backdrop-filter: blur(12px);
      -webkit-backdrop-filter: blur(12px);
      color: var(--text-primary, #edf3f7);
      font-family: inherit;
      font-size: 0.74rem;
      font-weight: 600;
      cursor: pointer;
      box-shadow: 0 6px 18px rgba(0, 0, 0, 0.36);
      transition: background 0.15s ease, border-color 0.15s ease, transform 0.12s ease;
      user-select: none;
      touch-action: manipulation;
    }

    .env-hud-trigger:hover {
      background: var(--bg-pill-hover, rgba(38, 56, 71, 0.92));
      border-color: var(--border-active, rgba(45, 212, 191, 0.52));
    }

    .env-hud-trigger:active {
      transform: scale(0.95);
    }

    .env-hud-trigger.open {
      border-color: var(--border-active, rgba(45, 212, 191, 0.65));
      background: rgba(16, 30, 40, 0.94);
    }

    .env-hud-trigger-clock {
      font-family: var(--font-mono, ui-monospace, monospace);
      font-size: 0.7rem;
      color: var(--accent-teal, #2dd4bf);
      font-weight: 700;
    }

    .env-hud-drawer {
      pointer-events: auto;
      width: min(296px, calc(100vw - 16px));
      max-height: calc(100dvh - 180px);
      overflow-y: auto;
      overscroll-behavior: contain;
      padding: 11px 12px;
      border-radius: var(--radius-md, 12px);
      border: 1px solid var(--border-subtle, rgba(148, 179, 198, 0.22));
      background: var(--bg-surface-strong, rgba(12, 19, 25, 0.94));
      backdrop-filter: blur(16px);
      -webkit-backdrop-filter: blur(16px);
      box-shadow: var(--shadow-panel, 0 10px 28px rgba(0, 0, 0, 0.52));
      color: var(--text-primary, #edf3f7);
      display: flex;
      flex-direction: column;
      gap: 10px;
      transform-origin: top right;
      transition: opacity 0.16s ease, transform 0.16s ease;
    }

    .env-hud-drawer.hidden {
      display: none;
    }

    .env-hud-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding-bottom: 6px;
      border-bottom: 1px solid rgba(148, 179, 198, 0.14);
    }

    .env-hud-title {
      font-size: 0.78rem;
      font-weight: 700;
      letter-spacing: 0.01em;
      color: var(--text-primary, #edf3f7);
      display: inline-flex;
      align-items: center;
      gap: 5px;
    }

    .env-hud-close {
      appearance: none;
      border: 1px solid rgba(148, 179, 198, 0.2);
      background: rgba(26, 39, 50, 0.7);
      color: var(--text-secondary, #a2b6c8);
      width: 24px;
      height: 24px;
      border-radius: 7px;
      font-size: 0.78rem;
      line-height: 1;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      justify-content: center;
    }

    .env-hud-close:hover {
      color: #fff;
      border-color: rgba(244, 63, 94, 0.55);
    }

    .env-hud-section-label {
      font-size: 0.68rem;
      font-weight: 600;
      color: var(--text-secondary, #a2b6c8);
      display: flex;
      align-items: center;
      justify-content: space-between;
    }

    .env-hud-preset-grid {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 6px;
    }

    .env-hud-preset-btn {
      appearance: none;
      display: flex;
      align-items: center;
      gap: 6px;
      padding: 7px 8px;
      border-radius: 9px;
      border: 1px solid rgba(148, 179, 198, 0.18);
      background: var(--bg-pill, rgba(26, 39, 50, 0.72));
      color: var(--text-primary, #edf3f7);
      font-family: inherit;
      font-size: 0.72rem;
      font-weight: 600;
      text-align: left;
      cursor: pointer;
      transition: border-color 0.14s ease, background 0.14s ease, transform 0.1s ease;
    }

    .env-hud-preset-btn:hover {
      background: var(--bg-pill-hover, rgba(38, 56, 71, 0.92));
    }

    .env-hud-preset-btn.active {
      border-color: var(--border-active, rgba(45, 212, 191, 0.72));
      background: rgba(45, 212, 191, 0.16);
      box-shadow: inset 0 0 0 1px rgba(45, 212, 191, 0.25);
    }

    .env-hud-preset-icon {
      font-size: 0.98rem;
      line-height: 1;
      flex-shrink: 0;
    }

    .env-hud-preset-text {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .env-hud-time-wrap {
      display: flex;
      flex-direction: column;
      gap: 7px;
    }

    .env-hud-clock-badge {
      font-family: var(--font-mono, ui-monospace, monospace);
      font-size: 0.75rem;
      font-weight: 700;
      color: var(--accent-amber, #f59e0b);
      padding: 1px 6px;
      border-radius: 6px;
      background: rgba(245, 158, 11, 0.14);
      border: 1px solid rgba(245, 158, 11, 0.3);
    }

    .env-hud-slider {
      width: 100%;
      height: 8px;
      border-radius: 999px;
      appearance: none;
      -webkit-appearance: none;
      background: linear-gradient(
        90deg,
        #0c1630 0%,
        #1e2952 20%,
        #fb923c 27%,
        #38bdf8 50%,
        #f97316 73%,
        #2e1f4d 82%,
        #0c1630 100%
      );
      outline: none;
      cursor: pointer;
    }

    .env-hud-slider::-webkit-slider-thumb {
      -webkit-appearance: none;
      width: 17px;
      height: 17px;
      border-radius: 50%;
      background: #ffffff;
      border: 2px solid var(--accent-teal, #2dd4bf);
      box-shadow: 0 2px 8px rgba(0, 0, 0, 0.55);
      cursor: pointer;
    }

    .env-hud-slider::-moz-range-thumb {
      width: 17px;
      height: 17px;
      border-radius: 50%;
      background: #ffffff;
      border: 2px solid var(--accent-teal, #2dd4bf);
      box-shadow: 0 2px 8px rgba(0, 0, 0, 0.55);
      cursor: pointer;
    }

    .env-hud-time-chips {
      display: grid;
      grid-template-columns: repeat(4, minmax(0, 1fr));
      gap: 4px;
    }

    .env-hud-chip {
      appearance: none;
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      gap: 1px;
      padding: 5px 3px;
      border-radius: 8px;
      border: 1px solid rgba(148, 179, 198, 0.16);
      background: rgba(26, 39, 50, 0.65);
      color: var(--text-secondary, #a2b6c8);
      font-family: inherit;
      font-size: 0.64rem;
      font-weight: 600;
      cursor: pointer;
      transition: border-color 0.14s ease, background 0.14s ease, color 0.14s ease;
    }

    .env-hud-chip:hover {
      color: #fff;
      border-color: rgba(56, 189, 248, 0.48);
    }

    .env-hud-chip.active {
      color: #fff;
      border-color: rgba(245, 158, 11, 0.68);
      background: rgba(245, 158, 11, 0.16);
    }

    .env-hud-chip-clock {
      font-family: var(--font-mono, ui-monospace, monospace);
      font-size: 0.61rem;
      opacity: 0.85;
    }

    .env-hud-quality-row {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 5px;
      padding-top: 2px;
    }

    .env-hud-quality-btn {
      appearance: none;
      padding: 6px 8px;
      border-radius: 8px;
      border: 1px solid rgba(148, 179, 198, 0.18);
      background: rgba(26, 39, 50, 0.65);
      color: var(--text-secondary, #a2b6c8);
      font-family: inherit;
      font-size: 0.69rem;
      font-weight: 600;
      cursor: pointer;
      transition: all 0.14s ease;
    }

    .env-hud-quality-btn.active {
      color: #edf3f7;
      border-color: rgba(45, 212, 191, 0.68);
      background: rgba(45, 212, 191, 0.18);
    }

    .env-hud-xray-note {
      font-size: 0.64rem;
      color: var(--accent-sky, #38bdf8);
      background: rgba(56, 189, 248, 0.1);
      border: 1px solid rgba(56, 189, 248, 0.24);
      border-radius: 7px;
      padding: 4px 7px;
      display: none;
    }

    .env-hud-xray-note.visible {
      display: block;
    }

    @media (max-width: 640px) {
      .env-hud-trigger {
        height: 34px;
        padding: 0 8px;
        font-size: 0.7rem;
      }
      .env-hud-trigger-label {
        display: none;
      }
    }
  `;
  document.head.appendChild(style);
}

export class EnvironmentHud {
  private readonly manager: EnvironmentManager;
  private readonly anchorEl: HTMLDivElement;
  private readonly triggerBtn: HTMLButtonElement;
  private readonly triggerIconEl: HTMLSpanElement;
  private readonly triggerLabelEl: HTMLSpanElement;
  private readonly triggerClockEl: HTMLSpanElement;
  private readonly drawerEl: HTMLDivElement;
  private readonly sliderEl: HTMLInputElement;
  private readonly clockBadgeEl: HTMLSpanElement;
  private readonly xrayNoteEl: HTMLDivElement;
  private readonly presetButtons = new Map<EnvironmentPresetId, HTMLButtonElement>();
  private readonly timeChipButtons = new Map<string, HTMLButtonElement>();
  private readonly qualityButtons = new Map<EnvironmentQualityMode, HTMLButtonElement>();
  private readonly unsub: () => void;

  private isOpen = false;
  private disposed = false;
  /** All DOM listeners of this HUD; aborted in dispose() */
  private readonly domListeners = new AbortController();

  constructor(hudRoot: HTMLElement, manager: EnvironmentManager) {
    this.manager = manager;
    injectScopedStyles();

    // Mount inside the HUD status pill slot (tactical HUD), else .hud-middle, else fall back to hudRoot
    const middleContainer = (hudRoot.querySelector('.hud-env-slot') ?? hudRoot.querySelector('.hud-middle')) as HTMLElement | null;
    const mountParent = middleContainer ?? hudRoot;

    this.anchorEl = document.createElement('div');
    this.anchorEl.className = middleContainer
      ? 'env-hud-anchor'
      : 'env-hud-anchor env-hud-fallback';

    // Stop pointer/wheel events from leaking to the 3D Babylon canvas underneath
    const swallow = (e: Event): void => {
      e.stopPropagation();
    };
    this.anchorEl.addEventListener('pointerdown', swallow, { signal: this.domListeners.signal });
    this.anchorEl.addEventListener('touchstart', swallow, { passive: true, signal: this.domListeners.signal });
    this.anchorEl.addEventListener('wheel', swallow, { passive: true, signal: this.domListeners.signal });

    // Compact floating dark-glass pill button
    this.triggerBtn = document.createElement('button');
    this.triggerBtn.type = 'button';
    this.triggerBtn.className = 'env-hud-trigger';
    this.triggerBtn.title = 'สภาพแวดล้อมและเวลา (Environment & Time of Day)';
    this.triggerBtn.setAttribute('aria-expanded', 'false');

    this.triggerIconEl = document.createElement('span');
    this.triggerIconEl.textContent = '🧪';
    const labelSpan = document.createElement('span');
    labelSpan.className = 'env-hud-trigger-label';
    labelSpan.textContent = 'ฉาก / เวลา';
    this.triggerLabelEl = labelSpan;
    this.triggerClockEl = document.createElement('span');
    this.triggerClockEl.className = 'env-hud-trigger-clock';
    this.triggerClockEl.textContent = '12:30';

    this.triggerBtn.append(this.triggerIconEl, labelSpan, this.triggerClockEl);
    this.triggerBtn.addEventListener('click', () => this.toggleDrawer(), { signal: this.domListeners.signal });

    // Collapsible dark glassmorphic drawer
    this.drawerEl = document.createElement('div');
    this.drawerEl.className = 'env-hud-drawer hidden';

    // Header
    const header = document.createElement('div');
    header.className = 'env-hud-header';
    const title = document.createElement('span');
    title.className = 'env-hud-title';
    title.textContent = '🌍 ฉากและแสงตามเวลา';
    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'env-hud-close';
    closeBtn.textContent = '✕';
    closeBtn.setAttribute('aria-label', 'ปิด');
    closeBtn.addEventListener('click', () => this.setOpen(false), { signal: this.domListeners.signal });
    header.append(title, closeBtn);

    // 4 Scene Preset Cards
    const presetLabel = document.createElement('div');
    presetLabel.className = 'env-hud-section-label';
    presetLabel.textContent = 'สถานที่ (Environment)';

    const presetGrid = document.createElement('div');
    presetGrid.className = 'env-hud-preset-grid';
    for (const preset of ENVIRONMENT_PRESETS) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'env-hud-preset-btn';
      btn.dataset.preset = preset.id;

      const icon = document.createElement('span');
      icon.className = 'env-hud-preset-icon';
      icon.textContent = preset.icon;
      const text = document.createElement('span');
      text.className = 'env-hud-preset-text';
      text.textContent = preset.labelTh;

      btn.append(icon, text);
      btn.addEventListener('click', () => {
        this.manager.setPreset(preset.id);
      }, { signal: this.domListeners.signal });
      this.presetButtons.set(preset.id, btn);
      presetGrid.appendChild(btn);
    }

    // 0-24h Time-of-Day Section
    const timeWrap = document.createElement('div');
    timeWrap.className = 'env-hud-time-wrap';

    const timeHeader = document.createElement('div');
    timeHeader.className = 'env-hud-section-label';
    const timeTitle = document.createElement('span');
    timeTitle.textContent = 'เวลา (0–24 ชม.)';
    this.clockBadgeEl = document.createElement('span');
    this.clockBadgeEl.className = 'env-hud-clock-badge';
    this.clockBadgeEl.textContent = '☀️ 12:30';
    timeHeader.append(timeTitle, this.clockBadgeEl);

    this.sliderEl = document.createElement('input');
    this.sliderEl.type = 'range';
    this.sliderEl.className = 'env-hud-slider';
    this.sliderEl.min = '0';
    this.sliderEl.max = '24';
    this.sliderEl.step = '0.05';
    this.sliderEl.value = String(this.manager.getState().timeOfDay);
    this.sliderEl.addEventListener('input', () => {
      const v = parseFloat(this.sliderEl.value);
      if (!Number.isNaN(v)) {
        this.manager.setTimeOfDay(v);
      }
    }, { signal: this.domListeners.signal });

    const chipRow = document.createElement('div');
    chipRow.className = 'env-hud-time-chips';
    for (const tp of TIME_PRESETS) {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'env-hud-chip';
      chip.innerHTML = `<span>${tp.icon} ${tp.labelTh}</span><span class="env-hud-chip-clock">${tp.clockLabel}</span>`;
      chip.addEventListener('click', () => {
        this.manager.setTimeOfDay(tp.hour);
      }, { signal: this.domListeners.signal });
      this.timeChipButtons.set(tp.id, chip);
      chipRow.appendChild(chip);
    }

    timeWrap.append(timeHeader, this.sliderEl, chipRow);

    // 1-Tap High Realism vs Performance Toggle
    const qualLabel = document.createElement('div');
    qualLabel.className = 'env-hud-section-label';
    qualLabel.textContent = 'โหมดกราฟิก (Lighting & FX)';

    const qualRow = document.createElement('div');
    qualRow.className = 'env-hud-quality-row';

    const highBtn = document.createElement('button');
    highBtn.type = 'button';
    highBtn.className = 'env-hud-quality-btn';
    highBtn.textContent = '✨ สมจริงสูงสุด';
    highBtn.addEventListener('click', () => this.manager.setQuality('high'), { signal: this.domListeners.signal });

    const perfBtn = document.createElement('button');
    perfBtn.type = 'button';
    perfBtn.className = 'env-hud-quality-btn';
    perfBtn.textContent = '⚡ ลื่นไหล';
    perfBtn.addEventListener('click', () => this.manager.setQuality('performance'), { signal: this.domListeners.signal });

    this.qualityButtons.set('high', highBtn);
    this.qualityButtons.set('performance', perfBtn);
    qualRow.append(highBtn, perfBtn);

    // X-Ray Auto-Dimming indicator
    this.xrayNoteEl = document.createElement('div');
    this.xrayNoteEl.className = 'env-hud-xray-note';
    this.xrayNoteEl.textContent = '🩻 โหมด X-Ray เปิดอยู่ — หรี่แสงฉากหลัง 65% อัตโนมัติ';

    this.drawerEl.append(
      header,
      presetLabel,
      presetGrid,
      timeWrap,
      qualLabel,
      qualRow,
      this.xrayNoteEl
    );

    this.anchorEl.append(this.triggerBtn, this.drawerEl);
    mountParent.appendChild(this.anchorEl);

    this.unsub = this.manager.subscribe((state) => this.syncUi(state));
  }

  private toggleDrawer(): void {
    this.setOpen(!this.isOpen);
  }

  setOpen(open: boolean): void {
    this.isOpen = open;
    this.drawerEl.classList.toggle('hidden', !open);
    this.triggerBtn.classList.toggle('open', open);
    this.triggerBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
  }

  private syncUi(state: EnvironmentState): void {
    if (this.disposed) return;

    const presetMeta = ENVIRONMENT_PRESETS.find((p) => p.id === state.preset);
    const clock = formatClock(state.timeOfDay);
    const tIcon = getTimeIcon(state.timeOfDay);

    this.triggerIconEl.textContent = presetMeta?.icon ?? '🌍';
    this.triggerLabelEl.textContent = presetMeta?.labelTh ?? 'ฉาก / เวลา';
    this.triggerClockEl.textContent = clock;
    this.clockBadgeEl.textContent = `${tIcon} ${clock}`;

    // Avoid fighting user's active drag if slider value is already close
    if (Math.abs(parseFloat(this.sliderEl.value) - state.timeOfDay) > 0.02) {
      this.sliderEl.value = state.timeOfDay.toFixed(2);
    }

    for (const [id, btn] of this.presetButtons.entries()) {
      btn.classList.toggle('active', id === state.preset);
    }

    for (const tp of TIME_PRESETS) {
      const chip = this.timeChipButtons.get(tp.id);
      if (chip) {
        chip.classList.toggle('active', Math.abs(state.timeOfDay - tp.hour) < 0.35);
      }
    }

    for (const [mode, btn] of this.qualityButtons.entries()) {
      btn.classList.toggle('active', mode === state.quality);
    }

    this.xrayNoteEl.classList.toggle('visible', state.xrayDimming);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.domListeners.abort();
    this.unsub();
    this.anchorEl.remove();
  }
}
