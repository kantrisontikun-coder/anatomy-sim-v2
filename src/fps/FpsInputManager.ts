import { FPS_CONFIG, FPS_HOTKEYS } from './fpsConfig';
import type { FpsDeviceMode, FpsHudElements } from './FpsHud';

export type FpsToggleAction = 'crouch' | 'laser' | 'slowmo' | 'xray';

export interface FpsInputCallbacks {
  /** Fire (held for full-auto) / ⚔️ slash. */
  onPrimary(down: boolean): void;
  /** Aim (desktop: hold RMB, touch: toggle on press) / 🔪 stab. */
  onSecondary(down: boolean, source: 'mouse' | 'touch'): void;
  onToggle(action: FpsToggleAction): void;
  onSelectIndex(index: number): void;
  onCycleWeapon(dir: 1 | -1): void;
  onExitRequest(): void;
  onDeviceModeChanged(mode: FpsDeviceMode): void;
  onPointerLockChanged(locked: boolean): void;
  onAttackPressedChanged(pressed: boolean): void;
  onBreathPressedChanged(pressed: boolean): void;
  /** Look sensitivity multiplier (currentFov / baseFov while zoomed). */
  getLookScale(): number;
}

const STICK_RADIUS_PX = 56;
const DRAG_TAP_SLOP_PX = 6;
const LOOK_HISTORY_MS = 180;
const MOVEMENT_SPIKE_PX = 280;
/** Chrome refuses a re-lock requested within ~1 s of the user leaving pointer lock with Esc */
const LOCK_RETRY_COOLDOWN_MS = 1200;
const MOVE_KEYS = ['KeyW', 'KeyA', 'KeyS', 'KeyD', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'ShiftLeft', 'ShiftRight'];
const TOGGLE_KEYS: Readonly<Record<string, FpsToggleAction>> = { KeyC: 'crouch', KeyL: 'laser', KeyT: 'slowmo', KeyX: 'xray' };

type HeldButton = 'attack' | 'alt' | 'breath';

/**
 * FPS input: strict per-control pointerId isolation (move stick / look zone / fire / alt / breath),
 * desktop WASD + PointerLock (drag fallback), LMB/RMB, wheel & 1–0 weapon select, C/L/T/X toggles.
 * Keys are captured on `window` in the capture phase and stopped so the hidden Inspect HUD shortcuts never fire.
 * Listeners exist ONLY while attached.
 */
export class FpsInputManager {
  private attached = false;
  private deviceMode: FpsDeviceMode;

  private readonly keys = new Set<string>();
  private stickPointer: number | null = null;
  private stickOrigin = { x: 0, y: 0 };
  private stickVec = { x: 0, y: 0 };
  private lookPointer: number | null = null;
  private lookLast = { x: 0, y: 0 };
  /** Touch hold buttons: pointerId + last position (dragging a held button also looks). */
  private readonly held = new Map<HeldButton, { id: number; x: number; y: number }>();
  /** Desktop drag fallback (pointer lock unavailable/denied). */
  private mouseDrag: { id: number; startX: number; startY: number; lastX: number; lastY: number; moved: boolean } | null = null;
  private mouseRight: number | null = null;
  private lockedButtons = new Set<number>();
  /** Pointer lock is unavailable here (never engaged / API missing): use the drag-look fallback for good */
  private pointerLockFailed = false;
  /** Lock has engaged at least once, so later errors are transient (e.g. Chrome's re-lock cooldown after Esc) */
  private lockEverSucceeded = false;
  /** While a transient lock error cools down, clicks use drag-look instead of re-requesting the lock */
  private lockRetryAtMs = 0;
  private lastWheelMs = 0;

  private lookDx = 0;
  private lookDy = 0;
  private readonly lookHistory: { t: number; dx: number; dy: number }[] = [];

  private readonly captured = new Map<number, Element>();

  constructor(
    private readonly el: FpsHudElements,
    private readonly cb: FpsInputCallbacks
  ) {
    this.deviceMode =
      typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches ? 'touch' : 'desktop';
  }

  getDeviceMode(): FpsDeviceMode {
    return this.deviceMode;
  }

  isPointerLocked(): boolean {
    return document.pointerLockElement === this.el.lookLayer;
  }

  /** Movement intent: x = strafe (right +), y = forward (+). Magnitude ≤ 1. */
  getMoveVector(): { x: number; y: number } {
    let x = this.stickVec.x;
    let y = this.stickVec.y;
    if (this.keys.has('KeyW') || this.keys.has('ArrowUp')) y += 1;
    if (this.keys.has('KeyS') || this.keys.has('ArrowDown')) y -= 1;
    if (this.keys.has('KeyD') || this.keys.has('ArrowRight')) x += 1;
    if (this.keys.has('KeyA') || this.keys.has('ArrowLeft')) x -= 1;
    const len = Math.hypot(x, y);
    if (len > 1) {
      x /= len;
      y /= len;
    }
    return { x, y };
  }

  private isShiftHeld(): boolean {
    return this.keys.has('ShiftLeft') || this.keys.has('ShiftRight');
  }

  isSprinting(): boolean {
    if (this.isShiftHeld()) return true;
    // Touch: pushing the stick to the rim sprints forward
    return this.stickPointer !== null && this.stickVec.y > 0.92;
  }

  /** Shift (desktop) or the 🫁 thumb button (touch). The controller only honours it while scoped. */
  isBreathHeld(): boolean {
    return this.isShiftHeld() || this.held.has('breath');
  }

  /** Accumulated look delta in radians since last call (yaw, pitch). */
  consumeLook(): { yaw: number; pitch: number } {
    const out = { yaw: this.lookDx, pitch: this.lookDy };
    this.lookDx = 0;
    this.lookDy = 0;
    return out;
  }

  /** Recent look velocity in px/s (positive x = right, positive y = down), used for the swing direction. */
  getRecentLookVelocity(): { x: number; y: number } {
    const now = performance.now();
    let sx = 0;
    let sy = 0;
    for (const s of this.lookHistory) {
      if (now - s.t <= LOOK_HISTORY_MS) {
        sx += s.dx;
        sy += s.dy;
      }
    }
    const k = 1000 / LOOK_HISTORY_MS;
    return { x: sx * k, y: sy * k };
  }

  private heldButtons(): [HeldButton, HTMLElement][] {
    return [
      ['attack', this.el.attackBtn],
      ['alt', this.el.altBtn],
      ['breath', this.el.breathBtn],
    ];
  }

  attach(): void {
    if (this.attached) return;
    this.attached = true;
    const { lookLayer, stickZone, exitBtn } = this.el;
    lookLayer.addEventListener('pointerdown', this.onLookDown);
    lookLayer.addEventListener('pointermove', this.onLookMove);
    lookLayer.addEventListener('pointerup', this.onLookUp);
    lookLayer.addEventListener('pointercancel', this.onLookCancel);
    lookLayer.addEventListener('wheel', this.onWheel, { passive: false });
    stickZone.addEventListener('pointerdown', this.onStickDown);
    stickZone.addEventListener('pointermove', this.onStickMove);
    stickZone.addEventListener('pointerup', this.onStickEnd);
    stickZone.addEventListener('pointercancel', this.onStickEnd);
    for (const [, btn] of this.heldButtons()) {
      btn.addEventListener('pointerdown', this.onHeldDown);
      btn.addEventListener('pointermove', this.onHeldMove);
      btn.addEventListener('pointerup', this.onHeldEnd);
      btn.addEventListener('pointercancel', this.onHeldEnd);
    }
    exitBtn.addEventListener('click', this.onExitClick);
    this.el.root.addEventListener('pointerdown', this.onAnyPointerDown, true);
    this.el.root.addEventListener('pointermove', this.onAnyPointerMove, true);
    window.addEventListener('keydown', this.onKeyDown, true);
    window.addEventListener('keyup', this.onKeyUp, true);
    window.addEventListener('blur', this.flush);
    document.addEventListener('visibilitychange', this.onVisibility);
    document.addEventListener('mousemove', this.onLockedMouseMove);
    document.addEventListener('mousedown', this.onLockedMouseDown);
    document.addEventListener('mouseup', this.onLockedMouseUp);
    document.addEventListener('pointerlockchange', this.onPointerLockChange);
    document.addEventListener('pointerlockerror', this.onPointerLockError);
    this.cb.onDeviceModeChanged(this.deviceMode);
  }

  detach(): void {
    if (!this.attached) return;
    this.flush();
    this.attached = false;
    const { lookLayer, stickZone, exitBtn } = this.el;
    lookLayer.removeEventListener('pointerdown', this.onLookDown);
    lookLayer.removeEventListener('pointermove', this.onLookMove);
    lookLayer.removeEventListener('pointerup', this.onLookUp);
    lookLayer.removeEventListener('pointercancel', this.onLookCancel);
    lookLayer.removeEventListener('wheel', this.onWheel);
    stickZone.removeEventListener('pointerdown', this.onStickDown);
    stickZone.removeEventListener('pointermove', this.onStickMove);
    stickZone.removeEventListener('pointerup', this.onStickEnd);
    stickZone.removeEventListener('pointercancel', this.onStickEnd);
    for (const [, btn] of this.heldButtons()) {
      btn.removeEventListener('pointerdown', this.onHeldDown);
      btn.removeEventListener('pointermove', this.onHeldMove);
      btn.removeEventListener('pointerup', this.onHeldEnd);
      btn.removeEventListener('pointercancel', this.onHeldEnd);
    }
    exitBtn.removeEventListener('click', this.onExitClick);
    this.el.root.removeEventListener('pointerdown', this.onAnyPointerDown, true);
    this.el.root.removeEventListener('pointermove', this.onAnyPointerMove, true);
    window.removeEventListener('keydown', this.onKeyDown, true);
    window.removeEventListener('keyup', this.onKeyUp, true);
    window.removeEventListener('blur', this.flush);
    document.removeEventListener('visibilitychange', this.onVisibility);
    document.removeEventListener('mousemove', this.onLockedMouseMove);
    document.removeEventListener('mousedown', this.onLockedMouseDown);
    document.removeEventListener('mouseup', this.onLockedMouseUp);
    document.removeEventListener('pointerlockchange', this.onPointerLockChange);
    document.removeEventListener('pointerlockerror', this.onPointerLockError);
  }

  /** Drops every held key/button, tracked pointerId, capture, stick deflection, pending look delta and pointer lock. */
  readonly flush = (): void => {
    this.keys.clear();
    for (const [id, target] of this.captured) {
      try {
        if (target.hasPointerCapture(id)) target.releasePointerCapture(id);
      } catch {
        /* pointer already gone */
      }
    }
    this.captured.clear();
    this.stickPointer = null;
    this.stickVec = { x: 0, y: 0 };
    this.resetStickVisual();
    this.lookPointer = null;
    this.releaseAllHeld();
    if (this.mouseRight !== null || this.lockedButtons.has(2)) this.cb.onSecondary(false, 'mouse');
    if (this.lockedButtons.has(0)) this.cb.onPrimary(false);
    this.mouseRight = null;
    this.lockedButtons.clear();
    this.mouseDrag = null;
    this.lookDx = 0;
    this.lookDy = 0;
    this.lookHistory.length = 0;
    if (this.isPointerLocked()) document.exitPointerLock();
  };

  dispose(): void {
    this.detach();
  }

  // ---------- helpers ----------

  private setDeviceMode(mode: FpsDeviceMode): void {
    if (this.deviceMode === mode) return;
    this.deviceMode = mode;
    if (mode === 'touch' && this.isPointerLocked()) document.exitPointerLock();
    this.cb.onDeviceModeChanged(mode);
  }

  private capture(target: Element, id: number): void {
    try {
      target.setPointerCapture(id);
      this.captured.set(id, target);
    } catch {
      /* synthetic or already-released pointer */
    }
  }

  private release(id: number): void {
    const t = this.captured.get(id);
    if (!t) return;
    this.captured.delete(id);
    try {
      if (t.hasPointerCapture(id)) t.releasePointerCapture(id);
    } catch {
      /* ignore */
    }
  }

  private addLook(dxPx: number, dyPx: number, sensitivity: number): void {
    const s = sensitivity * this.cb.getLookScale();
    this.lookDx += dxPx * s;
    this.lookDy += dyPx * s;
    const now = performance.now();
    this.lookHistory.push({ t: now, dx: dxPx, dy: dyPx });
    while (this.lookHistory.length > 0 && now - this.lookHistory[0].t > LOOK_HISTORY_MS) this.lookHistory.shift();
  }

  private resetStickVisual(): void {
    this.el.stickBase.classList.remove('fps-active');
    this.el.stickBase.style.left = '';
    this.el.stickBase.style.top = '';
    this.el.stickKnob.style.transform = '';
  }

  private requestLock(): void {
    if (this.pointerLockFailed || typeof this.el.lookLayer.requestPointerLock !== 'function') {
      this.pointerLockFailed = true;
      return;
    }
    try {
      const res = this.el.lookLayer.requestPointerLock() as unknown;
      if (res && typeof (res as Promise<void>).catch === 'function') {
        (res as Promise<void>).catch(() => {
          this.markLockFailed();
        });
      }
    } catch {
      this.pointerLockFailed = true;
    }
  }

  private emitHeld(btn: HeldButton, down: boolean): void {
    if (btn === 'attack') {
      this.cb.onAttackPressedChanged(down);
      this.cb.onPrimary(down);
    } else if (btn === 'alt') {
      this.cb.onSecondary(down, 'touch');
    } else {
      this.cb.onBreathPressedChanged(down);
    }
  }

  private releaseAllHeld(): void {
    const prev = [...this.held.keys()];
    this.held.clear();
    for (const b of prev) this.emitHeld(b, false);
  }

  // ---------- global ----------

  private readonly onAnyPointerDown = (ev: PointerEvent): void => {
    this.setDeviceMode(ev.pointerType === 'mouse' ? 'desktop' : 'touch');
  };

  private readonly onAnyPointerMove = (ev: PointerEvent): void => {
    // A real mouse moving over the FPS view switches to desktop controls (touch HUD hides)
    if (ev.pointerType === 'mouse' && this.deviceMode === 'touch' && (ev.movementX !== 0 || ev.movementY !== 0)) {
      this.setDeviceMode('desktop');
    }
  };

  private readonly onVisibility = (): void => {
    if (document.hidden) this.flush();
  };

  private readonly onKeyDown = (ev: KeyboardEvent): void => {
    const t = ev.target as HTMLElement | null;
    if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable)) return;
    const consume = (): void => {
      ev.preventDefault();
      ev.stopPropagation(); // keep the hidden Inspect HUD shortcuts (C = calibration, Space = aim mode) quiet
    };
    if (ev.code === 'Escape') {
      // While locked the browser consumes Esc to release the lock; Esc while unlocked leaves FPS.
      if (!this.isPointerLocked()) this.cb.onExitRequest();
      consume();
      return;
    }
    const m = /^(?:Digit|Numpad)(\d)$/.exec(ev.code);
    if (m) {
      const idx = FPS_HOTKEYS.indexOf(m[1]);
      if (idx >= 0) {
        this.setDeviceMode('desktop');
        if (!ev.repeat) this.cb.onSelectIndex(idx);
        consume();
        return;
      }
    }
    if (ev.code === 'KeyQ') {
      if (!ev.repeat) this.cb.onCycleWeapon(-1);
      consume();
      return;
    }
    const toggle = TOGGLE_KEYS[ev.code];
    if (toggle) {
      this.setDeviceMode('desktop');
      if (!ev.repeat) this.cb.onToggle(toggle);
      consume();
      return;
    }
    if (ev.code === 'Space') {
      consume();
      return;
    }
    if (MOVE_KEYS.includes(ev.code)) {
      this.setDeviceMode('desktop');
      this.keys.add(ev.code);
      consume();
    }
  };

  private readonly onKeyUp = (ev: KeyboardEvent): void => {
    this.keys.delete(ev.code);
  };

  private readonly onWheel = (ev: WheelEvent): void => {
    ev.preventDefault();
    const now = performance.now();
    if (now - this.lastWheelMs < 140 || Math.abs(ev.deltaY) < 1) return;
    this.lastWheelMs = now;
    this.cb.onCycleWeapon(ev.deltaY > 0 ? 1 : -1);
  };

  private readonly onPointerLockChange = (): void => {
    const locked = this.isPointerLocked();
    if (locked) {
      this.lockEverSucceeded = true;
      this.lockRetryAtMs = 0;
    } else {
      this.keys.clear();
      if (this.lockedButtons.has(0)) this.cb.onPrimary(false);
      if (this.lockedButtons.has(2)) this.cb.onSecondary(false, 'mouse');
      this.lockedButtons.clear();
    }
    this.cb.onPointerLockChanged(locked);
  };

  private readonly onPointerLockError = (): void => {
    this.markLockFailed();
  };

  private markLockFailed(): void {
    if (this.lockEverSucceeded) {
      this.lockRetryAtMs = performance.now() + LOCK_RETRY_COOLDOWN_MS;
    } else {
      this.pointerLockFailed = true;
    }
  }

  private readonly onLockedMouseMove = (ev: MouseEvent): void => {
    if (!this.isPointerLocked()) return;
    // Chromium can emit a one-off huge movement right after the lock engages: drop such spikes
    if (Math.abs(ev.movementX) > MOVEMENT_SPIKE_PX || Math.abs(ev.movementY) > MOVEMENT_SPIKE_PX) return;
    this.addLook(ev.movementX, ev.movementY, FPS_CONFIG.mouseSensitivity);
  };

  private readonly onLockedMouseDown = (ev: MouseEvent): void => {
    if (!this.isPointerLocked() || (ev.button !== 0 && ev.button !== 2)) return;
    ev.preventDefault();
    if (this.lockedButtons.has(ev.button)) return;
    this.lockedButtons.add(ev.button);
    if (ev.button === 0) this.cb.onPrimary(true);
    else this.cb.onSecondary(true, 'mouse');
  };

  private readonly onLockedMouseUp = (ev: MouseEvent): void => {
    if (!this.lockedButtons.has(ev.button)) return;
    this.lockedButtons.delete(ev.button);
    if (ev.button === 0) this.cb.onPrimary(false);
    else if (ev.button === 2) this.cb.onSecondary(false, 'mouse');
  };

  // ---------- look zone (touch look, desktop lock / drag fallback) ----------

  private readonly onLookDown = (ev: PointerEvent): void => {
    ev.preventDefault();
    if (ev.pointerType === 'mouse') {
      if (this.isPointerLocked()) return; // locked clicks handled by onLockedMouseDown
      if (ev.button === 2) {
        // Unlocked RMB (drag fallback): aim / stab
        if (this.mouseRight !== null) return;
        this.mouseRight = ev.pointerId;
        this.cb.onSecondary(true, 'mouse');
        return;
      }
      if (ev.button !== 0) return;
      if (!this.pointerLockFailed && performance.now() >= this.lockRetryAtMs) {
        this.requestLock();
        if (!this.pointerLockFailed) return; // first click only engages the lock
      }
      this.mouseDrag = { id: ev.pointerId, startX: ev.clientX, startY: ev.clientY, lastX: ev.clientX, lastY: ev.clientY, moved: false };
      this.capture(this.el.lookLayer, ev.pointerId);
      return;
    }
    if (this.lookPointer !== null) return; // one look finger only
    this.lookPointer = ev.pointerId;
    this.lookLast = { x: ev.clientX, y: ev.clientY };
    this.capture(this.el.lookLayer, ev.pointerId);
  };

  private readonly onLookMove = (ev: PointerEvent): void => {
    if (this.mouseDrag && ev.pointerId === this.mouseDrag.id) {
      const d = this.mouseDrag;
      this.addLook(ev.clientX - d.lastX, ev.clientY - d.lastY, FPS_CONFIG.mouseSensitivity * 1.4);
      d.lastX = ev.clientX;
      d.lastY = ev.clientY;
      if (Math.hypot(ev.clientX - d.startX, ev.clientY - d.startY) > DRAG_TAP_SLOP_PX) d.moved = true;
      return;
    }
    if (ev.pointerId !== this.lookPointer) return;
    this.addLook(ev.clientX - this.lookLast.x, ev.clientY - this.lookLast.y, FPS_CONFIG.touchSensitivity);
    this.lookLast = { x: ev.clientX, y: ev.clientY };
  };

  private readonly onLookUp = (ev: PointerEvent): void => {
    if (ev.pointerType === 'mouse' && ev.button === 2 && this.mouseRight !== null) {
      this.mouseRight = null;
      this.cb.onSecondary(false, 'mouse');
      return;
    }
    if (this.mouseDrag && ev.pointerId === this.mouseDrag.id) {
      const tap = !this.mouseDrag.moved;
      this.mouseDrag = null;
      this.release(ev.pointerId);
      if (tap) {
        this.cb.onPrimary(true);
        this.cb.onPrimary(false);
      }
      return;
    }
    if (ev.pointerId !== this.lookPointer) return;
    this.lookPointer = null;
    this.release(ev.pointerId);
  };

  private readonly onLookCancel = (ev: PointerEvent): void => {
    if (this.mouseDrag && ev.pointerId === this.mouseDrag.id) this.mouseDrag = null;
    if (ev.pointerId === this.lookPointer) this.lookPointer = null;
    if (ev.pointerType === 'mouse' && this.mouseRight !== null) {
      this.mouseRight = null;
      this.cb.onSecondary(false, 'mouse');
    }
    this.release(ev.pointerId);
  };

  // ---------- move stick (floating, bottom-left) ----------

  private readonly onStickDown = (ev: PointerEvent): void => {
    ev.preventDefault();
    ev.stopPropagation();
    if (this.stickPointer !== null) return;
    this.stickPointer = ev.pointerId;
    const zone = this.el.stickZone.getBoundingClientRect();
    this.stickOrigin = { x: ev.clientX, y: ev.clientY };
    this.el.stickBase.style.left = `${ev.clientX - zone.left}px`;
    this.el.stickBase.style.top = `${ev.clientY - zone.top}px`;
    this.el.stickBase.classList.add('fps-active');
    this.capture(this.el.stickZone, ev.pointerId);
  };

  private readonly onStickMove = (ev: PointerEvent): void => {
    if (ev.pointerId !== this.stickPointer) return;
    let dx = ev.clientX - this.stickOrigin.x;
    let dy = ev.clientY - this.stickOrigin.y;
    const len = Math.hypot(dx, dy);
    if (len > STICK_RADIUS_PX) {
      dx *= STICK_RADIUS_PX / len;
      dy *= STICK_RADIUS_PX / len;
    }
    this.el.stickKnob.style.transform = `translate(${dx}px, ${dy}px)`;
    const nx = dx / STICK_RADIUS_PX;
    const ny = -dy / STICK_RADIUS_PX;
    const dead = 0.12;
    const mag = Math.hypot(nx, ny);
    const scale = mag < dead ? 0 : (mag - dead) / (1 - dead) / Math.max(mag, 1e-6);
    this.stickVec = { x: nx * scale, y: ny * scale };
  };

  private readonly onStickEnd = (ev: PointerEvent): void => {
    if (ev.pointerId !== this.stickPointer) return;
    this.stickPointer = null;
    this.stickVec = { x: 0, y: 0 };
    this.release(ev.pointerId);
    this.resetStickVisual();
  };

  // ---------- hold buttons: fire / alt / breath (act on press; dragging a held button also looks) ----------

  private buttonOf(target: EventTarget | null): HeldButton | null {
    if (target === this.el.attackBtn) return 'attack';
    if (target === this.el.altBtn) return 'alt';
    if (target === this.el.breathBtn) return 'breath';
    return null;
  }

  private readonly onHeldDown = (ev: PointerEvent): void => {
    ev.preventDefault();
    ev.stopPropagation();
    const btn = this.buttonOf(ev.currentTarget);
    if (!btn || this.held.has(btn)) return;
    this.held.set(btn, { id: ev.pointerId, x: ev.clientX, y: ev.clientY });
    this.capture(ev.currentTarget as Element, ev.pointerId);
    this.emitHeld(btn, true);
  };

  private readonly onHeldMove = (ev: PointerEvent): void => {
    const btn = this.buttonOf(ev.currentTarget);
    const h = btn ? this.held.get(btn) : undefined;
    if (!h || h.id !== ev.pointerId) return;
    this.addLook(ev.clientX - h.x, ev.clientY - h.y, FPS_CONFIG.touchSensitivity);
    h.x = ev.clientX;
    h.y = ev.clientY;
  };

  private readonly onHeldEnd = (ev: PointerEvent): void => {
    const btn = this.buttonOf(ev.currentTarget);
    const h = btn ? this.held.get(btn) : undefined;
    if (!btn || !h || h.id !== ev.pointerId) return;
    this.held.delete(btn);
    this.release(ev.pointerId);
    this.emitHeld(btn, false);
  };

  // ---------- buttons ----------

  private readonly onExitClick = (ev: MouseEvent): void => {
    ev.preventDefault();
    this.cb.onExitRequest();
  };
}
