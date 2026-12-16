import './fps.css';
import type { FpsAimTier, FpsMeleeAttack, FpsSwingOrientation, FpsToolId } from './fpsConfig';
import type { FpsHitFeedback } from './fpsHitClassifier';
import { FIRE_MODE_LABEL, type FpsWeaponDef } from './fpsWeaponTable';

export type FpsDeviceMode = 'touch' | 'desktop';
export type FpsReticleKind = 'gun' | 'stab' | 'slash';

/** Elements the input manager binds pointer-held controls to (strict pointerId isolation lives there). */
export interface FpsHudElements {
  readonly root: HTMLElement;
  readonly lookLayer: HTMLElement;
  readonly stickZone: HTMLElement;
  readonly stickBase: HTMLElement;
  readonly stickKnob: HTMLElement;
  /** Fire / ⚔️ ฟัน. */
  readonly attackBtn: HTMLButtonElement;
  /** 🎯 เล็ง / 🔪 แทง. */
  readonly altBtn: HTMLButtonElement;
  /** Hold-breath thumb button (scoped only). */
  readonly breathBtn: HTMLButtonElement;
  readonly exitBtn: HTMLButtonElement;
}

/** Click-level HUD actions (drawer, tools, character switcher). */
export interface FpsHudActions {
  onSelectWeapon(id: string): void;
  onTool(tool: FpsToolId): void;
  onSelectCharacter(id: string): void;
}

export interface FpsToolState {
  readonly crouch: boolean;
  readonly laser: boolean;
  readonly laserAvailable: boolean;
  readonly slowmo: boolean;
  readonly xray: boolean;
  readonly busy: boolean;
}

export interface FpsScopeState {
  readonly visible: boolean;
  readonly rangeM: number | null;
  readonly breath01: number;
  readonly breathState: 'idle' | 'holding' | 'exhausted';
  readonly cycling: boolean;
}

/** Existing HUD blocks stacked in the top-left column; the toggle sits just below them. */
const TOP_LEFT_ANCHORS = ['.hud-topbar', '.viewport-left-controls'] as const;

const TOOLS: readonly { id: FpsToolId; icon: string; label: string; key: string }[] = [
  { id: 'crouch', icon: '🧎', label: 'ย่อตัว', key: 'C' },
  { id: 'laser', icon: '🔴', label: 'เลเซอร์', key: 'L' },
  { id: 'slowmo', icon: '🐢', label: 'สโลว์ 0.25x', key: 'T' },
  { id: 'xray', icon: '🩻', label: 'X-Ray', key: 'X' },
  { id: 'reset', icon: '♻️', label: 'ล้างแผล', key: '' },
  { id: 'character', icon: '👤', label: 'ตัวละคร', key: '' },
];

const ORIENT_DEG: Record<FpsSwingOrientation, number> = { horizontal: 0, diag_down: 40, diag_up: -40 };

/** 2D mil-dot reticle (viewBox ±100; 1 mil = 8 units). */
const MIL_DOT_SVG = (() => {
  const dots: string[] = [];
  for (let i = -4; i <= 4; i++) {
    if (i === 0) continue;
    dots.push(`<circle cx="${i * 8}" cy="0" r="1.15"/>`, `<circle cx="0" cy="${i * 8}" r="1.15"/>`);
  }
  return `<svg class="fps-scope-reticle" viewBox="-100 -100 200 200" aria-hidden="true">
    <g stroke="#05070a" fill="none">
      <line x1="-100" y1="0" x2="-36" y2="0" stroke-width="2.6"/><line x1="36" y1="0" x2="100" y2="0" stroke-width="2.6"/>
      <line x1="0" y1="36" x2="0" y2="100" stroke-width="2.6"/><line x1="0" y1="-100" x2="0" y2="-36" stroke-width="2.6"/>
      <line x1="-36" y1="0" x2="36" y2="0" stroke-width="0.45"/><line x1="0" y1="-36" x2="0" y2="36" stroke-width="0.45"/>
      <line x1="-3" y1="16" x2="3" y2="16" stroke-width="0.45"/><line x1="-2" y1="24" x2="2" y2="24" stroke-width="0.45"/>
    </g>
    <g fill="#05070a">${dots.join('')}</g>
  </svg>`;
})();

/**
 * Programmatically mounted FPS overlay + floating INSPECT⇄FPS toggle button.
 * Owns DOM only; pointer-held controls are wired by FpsInputManager, click-level UI emits FpsHudActions.
 * Nothing is placed in the top-right corner (reserved for the `ฉาก / เวลา` environment button).
 */
export class FpsHud {
  readonly toggleBtn: HTMLButtonElement;
  readonly el: FpsHudElements;

  private actions: FpsHudActions | null = null;
  private readonly crosshair: HTMLElement;
  private readonly hitmarker: HTMLElement;
  private readonly hitLabel: HTMLElement;
  private readonly toast: HTMLElement;
  private readonly status: HTMLElement;
  private readonly scope: HTMLElement;
  private readonly scopeRange: HTMLElement;
  private readonly scopeBreathFill: HTMLElement;
  private readonly scopeBreathText: HTMLElement;
  private readonly weaponPill: HTMLButtonElement;
  private readonly drawer: HTMLElement;
  private readonly tools: HTMLElement;
  private readonly toolsToggle: HTMLButtonElement;
  private readonly toolBtns = new Map<FpsToolId, HTMLButtonElement>();
  private readonly charPop: HTMLElement;
  private readonly weaponChips = new Map<string, HTMLButtonElement>();
  private toastTimer = 0;
  private hitTimer = 0;
  private topbarObserver: ResizeObserver | null = null;
  private lastSpread = -1;
  private lastReticle = '';
  private lastRange = '';
  private deviceMode: FpsDeviceMode | null = null;
  private readonly onLayoutBound = () => this.syncToggleOffset();

  constructor(host: HTMLElement = document.getElementById('app') ?? document.body) {
    this.toggleBtn = document.createElement('button');
    this.toggleBtn.type = 'button';
    this.toggleBtn.id = 'fps-toggle-btn';
    this.toggleBtn.className = 'fps-toggle';
    this.toggleBtn.title = 'First-person combat mode';
    this.toggleBtn.innerHTML = '<span aria-hidden="true">🎯</span><span>FPS</span>';

    const root = document.createElement('div');
    root.className = 'fps-root fps-desktop fps-landscape fps-kind-firearm';
    root.hidden = true;
    root.setAttribute('aria-label', 'First-person mode');
    root.innerHTML = `
      <div class="fps-look-layer"></div>
      <div class="fps-scope" aria-hidden="true">
        <div class="fps-scope-lens">${MIL_DOT_SVG}
          <div class="fps-scope-info">
            <span class="fps-scope-range">--- m</span>
            <span class="fps-scope-breath"><span class="fps-scope-breath-fill"></span></span>
            <span class="fps-scope-breath-text"></span>
          </div>
        </div>
      </div>
      <div class="fps-crosshair fps-ret-gun">
        <i class="fps-ch fps-ch-t"></i><i class="fps-ch fps-ch-b"></i><i class="fps-ch fps-ch-l"></i><i class="fps-ch fps-ch-r"></i>
        <i class="fps-ch-dot"></i><i class="fps-ch-ring"></i><i class="fps-ch-cut"></i>
        <div class="fps-hitmarker"><i></i><i></i><i></i><i></i></div>
      </div>
      <div class="fps-hit-label" aria-live="polite"></div>
      <div class="fps-top">
        <button type="button" class="fps-btn fps-exit-btn" title="Exit FPS (Esc)">✕ Inspect</button>
        <div class="fps-status" role="status" aria-live="polite"></div>
      </div>
      <div class="fps-tools">
        <button type="button" class="fps-btn fps-tools-toggle" aria-expanded="false" title="เครื่องมือ">🧰</button>
        <div class="fps-tools-list" role="group" aria-label="FPS tools">
          ${TOOLS.map(
            (t) =>
              `<button type="button" class="fps-btn fps-tool-btn" data-tool="${t.id}" title="${t.label}${t.key ? ` (${t.key})` : ''}"><span aria-hidden="true">${t.icon}</span><small>${t.label}</small>${t.key ? `<kbd>${t.key}</kbd>` : ''}</button>`
          ).join('')}
        </div>
        <div class="fps-char-pop" role="menu" hidden></div>
      </div>
      <div class="fps-stick-zone"><div class="fps-stick-base"><div class="fps-stick-knob"></div></div></div>
      <div class="fps-weapon">
        <div class="fps-weapon-drawer" role="menu" hidden></div>
        <button type="button" class="fps-btn fps-weapon-pill" aria-expanded="false" title="เลือกอาวุธ (1–0 / ล้อเมาส์)"></button>
      </div>
      <button type="button" class="fps-btn fps-breath-btn" aria-label="กลั้นหายใจ">🫁<small>กลั้น</small></button>
      <button type="button" class="fps-btn fps-alt-btn" aria-label="Aim">🎯<small>เล็ง</small></button>
      <button type="button" class="fps-btn fps-attack-btn" aria-label="Attack">🔥</button>
      <div class="fps-toast"></div>
      <div class="fps-desktop-hint">คลิกเพื่อเล็ง · LMB ยิง/ฟัน · RMB เล็ง/แทง · WASD · Shift วิ่ง/กลั้นหายใจ · C ย่อ · L เลเซอร์ · T สโลว์ · X X-Ray · 1–0 / ล้อเมาส์ · Esc</div>
    `;
    host.appendChild(root);
    host.appendChild(this.toggleBtn);

    const q = <T extends HTMLElement>(sel: string): T => {
      const found = root.querySelector<T>(sel);
      if (!found) throw new Error(`[FpsHud] missing ${sel}`);
      return found;
    };

    this.el = {
      root,
      lookLayer: q('.fps-look-layer'),
      stickZone: q('.fps-stick-zone'),
      stickBase: q('.fps-stick-base'),
      stickKnob: q('.fps-stick-knob'),
      attackBtn: q('.fps-attack-btn'),
      altBtn: q('.fps-alt-btn'),
      breathBtn: q('.fps-breath-btn'),
      exitBtn: q('.fps-exit-btn'),
    };
    this.crosshair = q('.fps-crosshair');
    this.hitmarker = q('.fps-hitmarker');
    this.hitLabel = q('.fps-hit-label');
    this.toast = q('.fps-toast');
    this.status = q('.fps-status');
    this.scope = q('.fps-scope');
    this.scopeRange = q('.fps-scope-range');
    this.scopeBreathFill = q('.fps-scope-breath-fill');
    this.scopeBreathText = q('.fps-scope-breath-text');
    this.weaponPill = q('.fps-weapon-pill');
    this.drawer = q('.fps-weapon-drawer');
    this.tools = q('.fps-tools');
    this.toolsToggle = q('.fps-tools-toggle');
    this.charPop = q('.fps-char-pop');
    root.querySelectorAll<HTMLButtonElement>('.fps-tool-btn').forEach((b) => this.toolBtns.set(b.dataset.tool as FpsToolId, b));

    root.addEventListener('contextmenu', this.onContextMenu);
    this.weaponPill.addEventListener('click', this.onPillClick);
    this.drawer.addEventListener('click', this.onDrawerClick);
    this.toolsToggle.addEventListener('click', this.onToolsToggle);
    this.tools.addEventListener('click', this.onToolsClick);
    this.charPop.addEventListener('click', this.onCharClick);
    this.el.lookLayer.addEventListener('pointerdown', this.closePopups);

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

  bind(actions: FpsHudActions): void {
    this.actions = actions;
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
    if (!visible) {
      this.closePopups();
      this.syncToggleOffset();
    }
  }

  setDeviceMode(mode: FpsDeviceMode): void {
    const root = this.el.root;
    root.classList.toggle('fps-touch', mode === 'touch');
    root.classList.toggle('fps-desktop', mode === 'desktop');
    // Desktop shows the tool rail expanded (with key hints); touch keeps it collapsed until opened
    if (mode !== this.deviceMode) this.setToolsOpen(mode === 'desktop');
    this.deviceMode = mode;
  }

  setOrientation(portrait: boolean): void {
    this.el.root.classList.toggle('fps-portrait', portrait);
    this.el.root.classList.toggle('fps-landscape', !portrait);
  }

  setPointerLocked(locked: boolean): void {
    this.el.root.classList.toggle('fps-locked', locked);
    if (locked) this.closePopups();
  }

  // ---------- weapons ----------

  setWeaponList(list: readonly FpsWeaponDef[]): void {
    this.weaponChips.clear();
    const group = (title: string, items: readonly FpsWeaponDef[]): string =>
      items.length === 0
        ? ''
        : `<div class="fps-drawer-group"><div class="fps-drawer-title">${title}</div><div class="fps-drawer-grid">${items
            .map(
              (w) =>
                `<button type="button" class="fps-btn fps-chip" data-weapon="${w.id}" title="${w.nameTh}"><span class="fps-chip-icon" aria-hidden="true">${w.icon}</span><span class="fps-chip-name">${w.shortName}</span>${w.hotkey ? `<kbd>${w.hotkey}</kbd>` : ''}</button>`
            )
            .join('')}</div></div>`;
    this.drawer.innerHTML =
      group('🔫 ปืน', list.filter((w) => w.kind === 'firearm')) + group('🔪 มีด / ดาบ', list.filter((w) => w.kind === 'melee'));
    this.drawer.querySelectorAll<HTMLButtonElement>('.fps-chip').forEach((b) => this.weaponChips.set(b.dataset.weapon ?? '', b));
  }

  setActiveWeapon(def: FpsWeaponDef): void {
    for (const [id, b] of this.weaponChips) b.classList.toggle('fps-active', id === def.id);
    this.weaponPill.innerHTML = `<span aria-hidden="true">${def.icon}</span><span class="fps-pill-name">${def.shortName}</span>${def.hotkey ? `<kbd>${def.hotkey}</kbd>` : ''}<span class="fps-pill-caret" aria-hidden="true">▾</span>`;
    const root = this.el.root;
    root.classList.toggle('fps-kind-firearm', def.kind === 'firearm');
    root.classList.toggle('fps-kind-melee', def.kind === 'melee');
    const dual = def.kind === 'melee' && def.meleeCapabilities.includes('slash') && def.meleeCapabilities.includes('stab');
    root.classList.toggle('fps-melee-dual', dual);
    root.classList.toggle('fps-has-optic', def.kind === 'firearm');
    if (def.kind === 'firearm') {
      this.el.attackBtn.innerHTML = '🔥';
      this.el.attackBtn.setAttribute('aria-label', 'ยิง');
      this.el.altBtn.innerHTML = `${def.hasSniperScope ? '🔭' : '🎯'}<small>เล็ง</small>`;
      this.el.altBtn.setAttribute('aria-label', 'เล็ง');
    } else {
      const primary: FpsMeleeAttack = def.meleeCapabilities.includes('slash') ? 'slash' : 'stab';
      this.el.attackBtn.innerHTML = primary === 'slash' ? '⚔️<small>ฟัน</small>' : '🔪<small>แทง</small>';
      this.el.attackBtn.setAttribute('aria-label', primary === 'slash' ? 'ฟัน' : 'แทง');
      this.el.altBtn.innerHTML = '🔪<small>แทง</small>';
      this.el.altBtn.setAttribute('aria-label', 'แทง');
    }
    this.setDrawerOpen(false);
  }

  /** Highlights the button of the active melee stance / the aimed state on the optic button. */
  setActionState(kind: 'firearm' | 'melee', stance: FpsMeleeAttack, aiming: boolean): void {
    const dualSlashPrimary = kind === 'melee' && this.el.root.classList.contains('fps-melee-dual');
    this.el.attackBtn.classList.toggle('fps-stance', kind === 'melee' && (stance === 'slash' || !dualSlashPrimary));
    this.el.altBtn.classList.toggle('fps-stance', kind === 'melee' && stance === 'stab' && dualSlashPrimary);
    this.el.altBtn.classList.toggle('fps-on', kind === 'firearm' && aiming);
  }

  setStatus(text: string): void {
    if (this.status.textContent !== text) this.status.textContent = text;
  }

  static describe(def: FpsWeaponDef, stance: FpsMeleeAttack): string {
    if (def.kind === 'firearm') {
      const optic = def.hasSniperScope ? 'Mil-Dot' : 'ADS';
      return `${def.nameTh} · ${FIRE_MODE_LABEL[def.fireMode]} · ${optic}`;
    }
    const reach = stance === 'slash' ? def.slashReach : def.stabReach;
    return `${def.nameTh} · ${stance === 'slash' ? 'ฟัน' : 'แทง'} ≤ ${reach.toFixed(1)} m`;
  }

  setDrawerOpen(open: boolean): void {
    this.drawer.hidden = !open;
    this.weaponPill.setAttribute('aria-expanded', String(open));
    if (open) this.setCharPopOpen(false);
  }

  // ---------- reticle / hitmarker / scope ----------

  setReticle(kind: FpsReticleKind, orientation: FpsSwingOrientation, aimTier: FpsAimTier, aimK: number): void {
    const key = `${kind}|${orientation}|${aimTier}|${aimK > 0.5 ? 1 : 0}`;
    if (key === this.lastReticle) return;
    this.lastReticle = key;
    const c = this.crosshair.classList;
    c.toggle('fps-ret-gun', kind === 'gun');
    c.toggle('fps-ret-stab', kind === 'stab');
    c.toggle('fps-ret-slash', kind === 'slash');
    c.toggle('fps-ret-ads', aimTier === 'ads' && aimK > 0.5);
    this.crosshair.style.setProperty('--fps-cut-angle', `${ORIENT_DEG[orientation]}deg`);
  }

  /** Recoil bloom (0..1) for the firearm `+`. */
  setSpread(spread01: number): void {
    const px = Math.round(spread01 * 8);
    if (px === this.lastSpread) return;
    this.lastSpread = px;
    this.crosshair.style.setProperty('--fps-spread', `${px}px`);
  }

  /** 'in' = melee target inside reach (crimson), 'out' = beyond reach / nothing aimed, 'none' = neutral. */
  setRangeState(state: 'in' | 'out' | 'none'): void {
    this.crosshair.classList.toggle('fps-in-range', state === 'in');
    this.crosshair.classList.toggle('fps-out-range', state === 'out');
  }

  setAttackPressed(pressed: boolean): void {
    this.el.attackBtn.classList.toggle('fps-pressed', pressed);
  }

  showHitmarker(fb: FpsHitFeedback): void {
    const hm = this.hitmarker;
    hm.classList.remove('fps-tier-soft', 'fps-tier-bone', 'fps-tier-vital', 'fps-show');
    void hm.offsetWidth;
    hm.classList.add(`fps-tier-${fb.tier}`, 'fps-show');
    this.hitLabel.textContent = fb.label;
    this.hitLabel.className = `fps-hit-label fps-tier-${fb.tier} fps-show`;
    window.clearTimeout(this.hitTimer);
    this.hitTimer = window.setTimeout(() => {
      hm.classList.remove('fps-show');
      this.hitLabel.classList.remove('fps-show');
    }, 900);
  }

  setScope(s: FpsScopeState): void {
    this.el.root.classList.toggle('fps-scoped', s.visible);
    if (!s.visible) return;
    const range = s.rangeM === null ? '--- m' : `${s.rangeM.toFixed(1)} m`;
    if (range !== this.lastRange) {
      this.lastRange = range;
      this.scopeRange.textContent = `⌖ ${range}`;
    }
    this.scopeBreathFill.style.transform = `scaleX(${Math.max(0, Math.min(1, s.breath01)).toFixed(3)})`;
    this.scope.classList.toggle('fps-holding', s.breathState === 'holding');
    this.scope.classList.toggle('fps-exhausted', s.breathState === 'exhausted');
    this.scopeBreathText.textContent = s.cycling
      ? 'กำลังขึ้นลำ…'
      : s.breathState === 'holding'
        ? 'กลั้นหายใจ'
        : s.breathState === 'exhausted'
          ? 'หายใจหอบ'
          : '';
  }

  setBreathPressed(pressed: boolean): void {
    this.el.breathBtn.classList.toggle('fps-pressed', pressed);
  }

  // ---------- tools / characters ----------

  setToolState(s: FpsToolState): void {
    const set = (id: FpsToolId, on: boolean): void => {
      this.toolBtns.get(id)?.classList.toggle('fps-on', on);
    };
    set('crouch', s.crouch);
    set('laser', s.laser);
    set('slowmo', s.slowmo);
    set('xray', s.xray);
    const laserBtn = this.toolBtns.get('laser');
    if (laserBtn) laserBtn.disabled = !s.laserAvailable;
    for (const id of ['reset', 'character'] as const) {
      const b = this.toolBtns.get(id);
      if (b) b.disabled = s.busy;
    }
    this.el.root.classList.toggle('fps-slowmo', s.slowmo);
  }

  setCharacters(list: readonly { id: string; name: string }[], activeId: string): void {
    this.charPop.innerHTML = list
      .map(
        (c) =>
          `<button type="button" class="fps-btn fps-char-item${c.id === activeId ? ' fps-active' : ''}" data-char="${c.id}" role="menuitem">${c.name}</button>`
      )
      .join('');
  }

  setCharPopOpen(open: boolean): void {
    this.charPop.hidden = !open;
    this.toolBtns.get('character')?.classList.toggle('fps-on', open);
    if (open) this.setDrawerOpen(false);
  }

  private setToolsOpen(open: boolean): void {
    this.tools.classList.toggle('fps-open', open);
    this.toolsToggle.setAttribute('aria-expanded', String(open));
    if (!open) this.setCharPopOpen(false);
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
    this.el.root.removeEventListener('contextmenu', this.onContextMenu);
    this.weaponPill.removeEventListener('click', this.onPillClick);
    this.drawer.removeEventListener('click', this.onDrawerClick);
    this.toolsToggle.removeEventListener('click', this.onToolsToggle);
    this.tools.removeEventListener('click', this.onToolsClick);
    this.charPop.removeEventListener('click', this.onCharClick);
    this.el.lookLayer.removeEventListener('pointerdown', this.closePopups);
    this.el.root.remove();
    this.toggleBtn.remove();
  }

  // ---------- click handlers ----------

  private readonly onContextMenu = (e: Event): void => {
    e.preventDefault();
  };

  private readonly closePopups = (): void => {
    this.setDrawerOpen(false);
    this.setCharPopOpen(false);
  };

  private readonly onPillClick = (ev: MouseEvent): void => {
    ev.preventDefault();
    this.setDrawerOpen(this.drawer.hidden);
  };

  private readonly onDrawerClick = (ev: MouseEvent): void => {
    const chip = (ev.target as HTMLElement).closest<HTMLButtonElement>('.fps-chip');
    if (!chip?.dataset.weapon) return;
    ev.preventDefault();
    this.setDrawerOpen(false);
    this.actions?.onSelectWeapon(chip.dataset.weapon);
  };

  private readonly onToolsToggle = (ev: MouseEvent): void => {
    ev.preventDefault();
    this.setToolsOpen(!this.tools.classList.contains('fps-open'));
  };

  private readonly onToolsClick = (ev: MouseEvent): void => {
    const btn = (ev.target as HTMLElement).closest<HTMLButtonElement>('.fps-tool-btn');
    const tool = btn?.dataset.tool as FpsToolId | undefined;
    if (!btn || !tool || btn.disabled) return;
    ev.preventDefault();
    if (tool === 'character') {
      this.setCharPopOpen(this.charPop.hidden);
      return;
    }
    this.actions?.onTool(tool);
  };

  private readonly onCharClick = (ev: MouseEvent): void => {
    const item = (ev.target as HTMLElement).closest<HTMLButtonElement>('.fps-char-item');
    if (!item?.dataset.char) return;
    ev.preventDefault();
    ev.stopPropagation();
    this.setCharPopOpen(false);
    this.actions?.onSelectCharacter(item.dataset.char);
  };
}
