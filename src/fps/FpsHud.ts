import './fps.css';
import { FPS_WEAPON_ORDER, type FpsWeaponSlot } from './fpsConfig';

export type FpsDeviceMode = 'touch' | 'desktop';

export interface FpsHudElements {
  readonly root: HTMLElement;
  readonly lookLayer: HTMLElement;
  readonly stickZone: HTMLElement;
  readonly stickBase: HTMLElement;
  readonly stickKnob: HTMLElement;
  readonly attackBtn: HTMLButtonElement;
  readonly exitBtn: HTMLButtonElement;
  readonly weaponBtns: ReadonlyMap<FpsWeaponSlot, HTMLButtonElement>;
}

/** Existing HUD blocks stacked in the top-left column; the toggle sits just below them. */
const TOP_LEFT_ANCHORS = ['.hud-topbar', '.viewport-left-controls'] as const;

const WEAPON_LABEL: Record<FpsWeaponSlot, { icon: string; name: string }> = {
  gun: { icon: '🔫', name: 'Pistol' },
  knife: { icon: '🔪', name: 'Knife' },
  katana: { icon: '⚔', name: 'Katana' },
};

/**
 * Programmatically mounted FPS overlay + floating INSPECT⇄FPS toggle button.
 * Owns DOM only; input wiring lives in FpsInputManager.
 */
export class FpsHud {
  readonly toggleBtn: HTMLButtonElement;
  readonly el: FpsHudElements;

  private readonly crosshair: HTMLElement;
  private readonly hitmarker: HTMLElement;
  private readonly toast: HTMLElement;
  private readonly status: HTMLElement;
  private toastTimer = 0;
  private hitTimer = 0;
  private topbarObserver: ResizeObserver | null = null;
  private readonly onLayoutBound = () => this.syncToggleOffset();

  constructor(host: HTMLElement = document.getElementById('app') ?? document.body) {
    this.toggleBtn = document.createElement('button');
    this.toggleBtn.type = 'button';
    this.toggleBtn.id = 'fps-toggle-btn';
    this.toggleBtn.className = 'fps-toggle';
    this.toggleBtn.title = 'First-person combat mode';
    this.toggleBtn.innerHTML = '<span aria-hidden="true">🎯</span><span>FPS</span>';

    const root = document.createElement('div');
    root.className = 'fps-root fps-desktop fps-landscape';
    root.hidden = true;
    root.setAttribute('aria-label', 'First-person mode');
    root.innerHTML = `
      <div class="fps-look-layer"></div>
      <div class="fps-crosshair"><div class="fps-hitmarker"></div></div>
      <div class="fps-top">
        <button type="button" class="fps-btn fps-exit-btn" title="Exit FPS (Esc)">✕ Inspect</button>
        <div class="fps-status" role="status" aria-live="polite"></div>
      </div>
      <div class="fps-stick-zone"><div class="fps-stick-base"><div class="fps-stick-knob"></div></div></div>
      <div class="fps-weapon-bar" role="group" aria-label="Weapons">
        ${FPS_WEAPON_ORDER.map(
          (slot, i) =>
            `<button type="button" class="fps-btn fps-weapon-btn" data-slot="${slot}" title="${WEAPON_LABEL[slot].name} (${i + 1})">${WEAPON_LABEL[slot].icon}<small>${i + 1}</small></button>`
        ).join('')}
      </div>
      <button type="button" class="fps-btn fps-attack-btn" aria-label="Attack">✦</button>
      <div class="fps-toast"></div>
      <div class="fps-desktop-hint">Click to aim · WASD move · Shift sprint · 1/2/3 or wheel · Esc release</div>
    `;
    host.appendChild(root);
    host.appendChild(this.toggleBtn);

    const q = <T extends HTMLElement>(sel: string): T => {
      const found = root.querySelector<T>(sel);
      if (!found) throw new Error(`[FpsHud] missing ${sel}`);
      return found;
    };
    const weaponBtns = new Map<FpsWeaponSlot, HTMLButtonElement>();
    root.querySelectorAll<HTMLButtonElement>('.fps-weapon-btn').forEach((b) => {
      weaponBtns.set(b.dataset.slot as FpsWeaponSlot, b);
    });

    this.el = {
      root,
      lookLayer: q('.fps-look-layer'),
      stickZone: q('.fps-stick-zone'),
      stickBase: q('.fps-stick-base'),
      stickKnob: q('.fps-stick-knob'),
      attackBtn: q('.fps-attack-btn'),
      exitBtn: q('.fps-exit-btn'),
      weaponBtns,
    };
    this.crosshair = q('.fps-crosshair');
    this.hitmarker = q('.fps-hitmarker');
    this.toast = q('.fps-toast');
    this.status = q('.fps-status');
    root.addEventListener('contextmenu', (e) => e.preventDefault());

    // Keep the toggle in the top-left column, BELOW the HUD top bar and left viewport controls (never top-right).
    if (typeof ResizeObserver !== 'undefined') {
      this.topbarObserver = new ResizeObserver(this.onLayoutBound);
      for (const sel of TOP_LEFT_ANCHORS) {
        const anchor = document.querySelector<HTMLElement>(sel);
        if (anchor) this.topbarObserver.observe(anchor);
      }
    }
    window.addEventListener('resize', this.onLayoutBound);
    this.syncToggleOffset();
  }

  private syncToggleOffset(): void {
    let bottom = 0;
    for (const sel of TOP_LEFT_ANCHORS) {
      const r = document.querySelector<HTMLElement>(sel)?.getBoundingClientRect();
      if (r && r.height > 0) bottom = Math.max(bottom, r.bottom);
    }
    if (bottom > 0) this.toggleBtn.style.setProperty('--fps-toggle-top', `${Math.round(bottom + 8)}px`);
  }

  setFpsVisible(visible: boolean): void {
    this.el.root.hidden = !visible;
    this.toggleBtn.hidden = visible;
    if (!visible) this.syncToggleOffset();
  }

  setDeviceMode(mode: FpsDeviceMode): void {
    this.el.root.classList.toggle('fps-touch', mode === 'touch');
    this.el.root.classList.toggle('fps-desktop', mode === 'desktop');
  }

  setOrientation(portrait: boolean): void {
    this.el.root.classList.toggle('fps-portrait', portrait);
    this.el.root.classList.toggle('fps-landscape', !portrait);
  }

  setPointerLocked(locked: boolean): void {
    this.el.root.classList.toggle('fps-locked', locked);
  }

  setActiveWeapon(slot: FpsWeaponSlot): void {
    for (const [s, b] of this.el.weaponBtns) b.classList.toggle('fps-active', s === slot);
    this.el.attackBtn.textContent = slot === 'gun' ? '✦' : slot === 'knife' ? '🗡' : '⚔';
  }

  setStatus(text: string): void {
    this.status.textContent = text;
  }

  /** 'in' = melee target inside reach, 'out' = melee target beyond reach / nothing aimed, 'none' = neutral. */
  setRangeState(state: 'in' | 'out' | 'none'): void {
    this.crosshair.classList.toggle('fps-in-range', state === 'in');
    this.crosshair.classList.toggle('fps-out-range', state === 'out');
  }

  setAttackPressed(pressed: boolean): void {
    this.el.attackBtn.classList.toggle('fps-pressed', pressed);
  }

  flashHit(): void {
    this.hitmarker.classList.add('fps-show');
    window.clearTimeout(this.hitTimer);
    this.hitTimer = window.setTimeout(() => this.hitmarker.classList.remove('fps-show'), 90);
  }

  showToast(msg: string, ms = 1400): void {
    this.toast.textContent = msg;
    this.toast.classList.add('fps-show');
    window.clearTimeout(this.toastTimer);
    this.toastTimer = window.setTimeout(() => this.toast.classList.remove('fps-show'), ms);
  }

  dispose(): void {
    window.clearTimeout(this.toastTimer);
    window.clearTimeout(this.hitTimer);
    this.topbarObserver?.disconnect();
    window.removeEventListener('resize', this.onLayoutBound);
    this.el.root.remove();
    this.toggleBtn.remove();
  }
}
