import { FPS_CONFIG, FPS_WEAPON_ORDER, type FpsWeaponSlot } from './fpsConfig';
import type { FpsDeviceMode, FpsHudElements } from './FpsHud';

export interface FpsInputCallbacks {
  onAttack(): void;
  onSelectWeapon(slot: FpsWeaponSlot): void;
  onCycleWeapon(dir: 1 | -1): void;
  onExitRequest(): void;
  onDeviceModeChanged(mode: FpsDeviceMode): void;
  onPointerLockChanged(locked: boolean): void;
  onAttackPressedChanged(pressed: boolean): void;
}

const STICK_RADIUS_PX = 56;
const DRAG_TAP_SLOP_PX = 6;
const LOOK_HISTORY_MS = 180;
const MOVEMENT_SPIKE_PX = 280;

/**
 * FPS input: strict per-control pointerId isolation (move stick / look zone / attack / buttons),
 * desktop WASD + PointerLock (drag fallback), wheel & 1/2/3 weapon select. Listeners exist ONLY while attached.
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
  private attackPointer: number | null = null;
  private attackLast = { x: 0, y: 0 };
  /** Desktop drag fallback (pointer lock unavailable/denied). */
  private mouseDrag: { id: number; startX: number; startY: number; lastX: number; lastY: number; moved: boolean } | null = null;
  private pointerLockFailed = false;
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

  isSprinting(): boolean {
    if (this.keys.has('ShiftLeft') || this.keys.has('ShiftRight')) return true;
    // Touch: pushing the stick to the rim sprints forward
    return this.stickPointer !== null && this.stickVec.y > 0.92;
  }

  /** Accumulated look delta in radians since last call (yaw, pitch). */
  consumeLook(): { yaw: number; pitch: number } {
    const out = { yaw: this.lookDx, pitch: this.lookDy };
    this.lookDx = 0;
    this.lookDy = 0;
    return out;
  }

  /** Recent look velocity in px/s (positive x = right, positive y = down), used for katana swing direction. */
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

  attach(): void {
    if (this.attached) return;
    this.attached = true;
    const { lookLayer, stickZone, attackBtn, exitBtn, weaponBtns } = this.el;
    lookLayer.addEventListener('pointerdown', this.onLookDown);
    lookLayer.addEventListener('pointermove', this.onLookMove);
    lookLayer.addEventListener('pointerup', this.onLookUp);
    lookLayer.addEventListener('pointercancel', this.onLookCancel);
    lookLayer.addEventListener('wheel', this.onWheel, { passive: false });
    stickZone.addEventListener('pointerdown', this.onStickDown);
    stickZone.addEventListener('pointermove', this.onStickMove);
    stickZone.addEventListener('pointerup', this.onStickEnd);
    stickZone.addEventListener('pointercancel', this.onStickEnd);
    attackBtn.addEventListener('pointerdown', this.onAttackDown);
    attackBtn.addEventListener('pointermove', this.onAttackMove);
    attackBtn.addEventListener('pointerup', this.onAttackEnd);
    attackBtn.addEventListener('pointercancel', this.onAttackEnd);
    exitBtn.addEventListener('click', this.onExitClick);
    for (const b of weaponBtns.values()) b.addEventListener('click', this.onWeaponClick);
    this.el.root.addEventListener('pointerdown', this.onAnyPointerDown, true);
    this.el.root.addEventListener('pointermove', this.onAnyPointerMove, true);
    window.addEventListener('keydown', this.onKeyDown);
    window.addEventListener('keyup', this.onKeyUp);
    window.addEventListener('blur', this.flush);
    document.addEventListener('visibilitychange', this.onVisibility);
    document.addEventListener('mousemove', this.onLockedMouseMove);
    document.addEventListener('mousedown', this.onLockedMouseDown);
    document.addEventListener('pointerlockchange', this.onPointerLockChange);
    document.addEventListener('pointerlockerror', this.onPointerLockError);
    this.cb.onDeviceModeChanged(this.deviceMode);
  }

  detach(): void {
    if (!this.attached) return;
    this.flush();
    this.attached = false;
    const { lookLayer, stickZone, attackBtn, exitBtn, weaponBtns } = this.el;
    lookLayer.removeEventListener('pointerdown', this.onLookDown);
    lookLayer.removeEventListener('pointermove', this.onLookMove);
    lookLayer.removeEventListener('pointerup', this.onLookUp);
    lookLayer.removeEventListener('pointercancel', this.onLookCancel);
    lookLayer.removeEventListener('wheel', this.onWheel);
    stickZone.removeEventListener('pointerdown', this.onStickDown);
    stickZone.removeEventListener('pointermove', this.onStickMove);
    stickZone.removeEventListener('pointerup', this.onStickEnd);
    stickZone.removeEventListener('pointercancel', this.onStickEnd);
    attackBtn.removeEventListener('pointerdown', this.onAttackDown);
    attackBtn.removeEventListener('pointermove', this.onAttackMove);
    attackBtn.removeEventListener('pointerup', this.onAttackEnd);
    attackBtn.removeEventListener('pointercancel', this.onAttackEnd);
    exitBtn.removeEventListener('click', this.onExitClick);
    for (const b of weaponBtns.values()) b.removeEventListener('click', this.onWeaponClick);
    this.el.root.removeEventListener('pointerdown', this.onAnyPointerDown, true);
    this.el.root.removeEventListener('pointermove', this.onAnyPointerMove, true);
    window.removeEventListener('keydown', this.onKeyDown);
    window.removeEventListener('keyup', this.onKeyUp);
    window.removeEventListener('blur', this.flush);
    document.removeEventListener('visibilitychange', this.onVisibility);
    document.removeEventListener('mousemove', this.onLockedMouseMove);
    document.removeEventListener('mousedown', this.onLockedMouseDown);
    document.removeEventListener('pointerlockchange', this.onPointerLockChange);
    document.removeEventListener('pointerlockerror', this.onPointerLockError);
  }

  /** Drops every held key, tracked pointerId, capture, stick deflection, pending look delta and pointer lock. */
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
    if (this.attackPointer !== null) this.cb.onAttackPressedChanged(false);
    this.attackPointer = null;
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
    this.lookDx += dxPx * sensitivity;
    this.lookDy += dyPx * sensitivity;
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
          this.pointerLockFailed = true;
        });
      }
    } catch {
      this.pointerLockFailed = true;
    }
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
    if (ev.code === 'Escape') {
      // While locked the browser consumes Esc to release the lock; Esc while unlocked leaves FPS.
      if (!this.isPointerLocked()) this.cb.onExitRequest();
      ev.preventDefault();
      return;
    }
    const digit = ['Digit1', 'Digit2', 'Digit3', 'Numpad1', 'Numpad2', 'Numpad3'].indexOf(ev.code);
    if (digit >= 0) {
      this.setDeviceMode('desktop');
      this.cb.onSelectWeapon(FPS_WEAPON_ORDER[digit % 3]);
      ev.preventDefault();
      return;
    }
    if (ev.code === 'KeyQ') {
      this.cb.onCycleWeapon(-1);
      ev.preventDefault();
      return;
    }
    const handled = ['KeyW', 'KeyA', 'KeyS', 'KeyD', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'ShiftLeft', 'ShiftRight'];
    if (handled.includes(ev.code)) {
      this.setDeviceMode('desktop');
      this.keys.add(ev.code);
      ev.preventDefault();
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
    if (!locked) this.keys.clear();
    this.cb.onPointerLockChanged(locked);
  };

  private readonly onPointerLockError = (): void => {
    this.pointerLockFailed = true;
  };

  private readonly onLockedMouseMove = (ev: MouseEvent): void => {
    if (!this.isPointerLocked()) return;
    // Chromium can emit a one-off huge movement right after the lock engages: drop such spikes
    if (Math.abs(ev.movementX) > MOVEMENT_SPIKE_PX || Math.abs(ev.movementY) > MOVEMENT_SPIKE_PX) return;
    this.addLook(ev.movementX, ev.movementY, FPS_CONFIG.mouseSensitivity);
  };

  private readonly onLockedMouseDown = (ev: MouseEvent): void => {
    if (!this.isPointerLocked() || ev.button !== 0) return;
    ev.preventDefault();
    this.cb.onAttack();
  };

  // ---------- look zone (touch look, desktop lock / drag fallback) ----------

  private readonly onLookDown = (ev: PointerEvent): void => {
    ev.preventDefault();
    if (ev.pointerType === 'mouse') {
      if (this.isPointerLocked() || ev.button !== 0) return; // locked clicks handled by onLockedMouseDown
      if (!this.pointerLockFailed) {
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
    if (this.mouseDrag && ev.pointerId === this.mouseDrag.id) {
      const tap = !this.mouseDrag.moved;
      this.mouseDrag = null;
      this.release(ev.pointerId);
      if (tap) this.cb.onAttack();
      return;
    }
    if (ev.pointerId !== this.lookPointer) return;
    this.lookPointer = null;
    this.release(ev.pointerId);
  };

  private readonly onLookCancel = (ev: PointerEvent): void => {
    if (this.mouseDrag && ev.pointerId === this.mouseDrag.id) this.mouseDrag = null;
    if (ev.pointerId === this.lookPointer) this.lookPointer = null;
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

  // ---------- attack button (fires on press; dragging it also looks) ----------

  private readonly onAttackDown = (ev: PointerEvent): void => {
    ev.preventDefault();
    ev.stopPropagation();
    if (this.attackPointer !== null) return;
    this.attackPointer = ev.pointerId;
    this.attackLast = { x: ev.clientX, y: ev.clientY };
    this.capture(this.el.attackBtn, ev.pointerId);
    this.cb.onAttackPressedChanged(true);
    this.cb.onAttack();
  };

  private readonly onAttackMove = (ev: PointerEvent): void => {
    if (ev.pointerId !== this.attackPointer) return;
    this.addLook(ev.clientX - this.attackLast.x, ev.clientY - this.attackLast.y, FPS_CONFIG.touchSensitivity);
    this.attackLast = { x: ev.clientX, y: ev.clientY };
  };

  private readonly onAttackEnd = (ev: PointerEvent): void => {
    if (ev.pointerId !== this.attackPointer) return;
    this.attackPointer = null;
    this.release(ev.pointerId);
    this.cb.onAttackPressedChanged(false);
  };

  // ---------- buttons ----------

  private readonly onExitClick = (ev: MouseEvent): void => {
    ev.preventDefault();
    this.cb.onExitRequest();
  };

  private readonly onWeaponClick = (ev: MouseEvent): void => {
    ev.preventDefault();
    const slot = (ev.currentTarget as HTMLElement).dataset.slot as FpsWeaponSlot | undefined;
    if (slot) this.cb.onSelectWeapon(slot);
  };
}
