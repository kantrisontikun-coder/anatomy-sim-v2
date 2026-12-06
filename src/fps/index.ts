import type { BallisticsSceneManager } from '../scene/BallisticsSceneManager';
import { CameraModeController } from './CameraModeController';
import type { CameraMode } from './fpsConfig';

export interface FpsModeHandle {
  enter(): void;
  exit(): void;
  toggle(): void;
  getMode(): CameraMode;
  dispose(): void;
}

/** Single wiring entry point: mounts the FPS toggle/HUD and the INSPECT ⇄ FPS controller. */
export function initFpsMode(sceneManager: BallisticsSceneManager, canvas: HTMLCanvasElement): FpsModeHandle {
  const controller = new CameraModeController(sceneManager, canvas);
  return {
    enter: () => controller.enter(),
    exit: () => controller.exit(),
    toggle: () => controller.toggle(),
    getMode: () => controller.getMode(),
    dispose: () => controller.dispose(),
  };
}
