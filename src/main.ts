import './styles/main.css';
import './styles/hud.css';
import { EnvironmentHud } from './environment';
import { BallisticsSceneManager } from './scene/BallisticsSceneManager';
import { BallisticsHudController } from './ui/hud';
import { initFpsMode, type FpsModeHandle } from './fps';
import { meleeAudioEngine } from './meleeAudioEngine';

async function bootstrap(): Promise<void> {
  const canvas = document.getElementById('render-canvas') as HTMLCanvasElement | null;
  const hudRoot = document.getElementById('hud-root') as HTMLElement | null;
  const loadingOverlay = document.getElementById('loading-overlay') as HTMLElement | null;
  const loadingStatus = document.getElementById('loading-status') as HTMLElement | null;

  if (!canvas || !hudRoot) {
    throw new Error('Missing required DOM elements (#render-canvas or #hud-root)');
  }

  let hud: BallisticsHudController | null = null;

  const sceneManager = new BallisticsSceneManager(canvas, {
    onShotFired: (report) => {
      hud?.showShotReport(report);
    },
    onShotMissed: () => {
      hud?.showToast('ยิงพลาดเป้าหมาย — แตะบนตัวละครเพื่อยิง');
    },
    onLoadProgress: (pct) => {
      if (loadingStatus) {
        loadingStatus.textContent = `กำลังโหลดโมเดลตัวละคร 3 มิติ... ${pct}%`;
      }
    },
    onXRayChanged: (enabled, opacity) => {
      hud?.syncXRayUi(enabled, opacity);
    },
    onSkeletonChanged: (visible) => {
      hud?.syncSkeletonUi(visible);
    },
    onLandmarksChanged: (visible) => {
      hud?.syncLandmarksUi(visible);
    },
    onPinsChanged: (visible) => {
      hud?.syncPinsUi(visible);
    },
    onScrubberChanged: (state) => {
      hud?.syncScrubberUi(state);
    },
    onTimeLapseChanged: (state) => {
      hud?.syncTimeLapseUi(state);
    },
    onGraphicsQualityChanged: (mode) => {
      hud?.syncGraphicsQualityUi(mode);
    },
    onCharacterChanged: (charId) => {
      hud?.syncCharacterUi(charId);
    },
    onCharacterLoadingChanged: (loading) => {
      hud?.syncCharacterLoadingUi(loading);
    },
    onBackgroundChanged: (preset) => {
      hud?.syncBackgroundUi(preset);
    },
    onModeChanged: (mode) => {
      hud?.syncModeUi(mode);
    },
    onSimulatorModeChanged: (mode) => {
      hud?.syncSimulatorModeUi(mode);
    },
    onStabAimChanged: (hasTarget) => {
      hud?.syncStabAimUi(hasTarget);
    },
    onStabCompleted: (report) => {
      hud?.showStabReport(report);
    },
    onStabAnimatingChanged: (isAnimating) => {
      hud?.syncStabAnimatingUi(isAnimating);
    },
    onSlashStateChanged: (state) => {
      hud?.syncSlashStateUi(state);
    },
    onSlashCompleted: (report) => {
      hud?.showSlashReport(report);
    },
    onSlashAnimatingChanged: (isAnimating) => {
      hud?.syncSlashAnimatingUi(isAnimating);
    },
    onSlashMessage: (msg) => {
      hud?.showToast(msg);
    },
    onCumulativeTraumaUpdated: (report) => {
      hud?.syncCumulativeTraumaUi(report);
    },
    onDebugUpdated: (telemetry) => {
      hud?.updateDebugPanel(telemetry);
    },
  });

  // App-level window listeners; all removed again by teardown()
  const appListeners = new AbortController();
  const listenerOpts = { signal: appListeners.signal };

  // Capture unhandled runtime errors into the mobile Debug widget
  window.addEventListener('error', (e) => {
    sceneManager.recordError(e.message || 'Unknown script error');
  }, listenerOpts);
  window.addEventListener('unhandledrejection', (e) => {
    sceneManager.recordError(String(e.reason || 'Unhandled promise rejection'));
  }, listenerOpts);
  let envHud: EnvironmentHud | null = null;
  let fpsMode: FpsModeHandle | null = null;
  let tornDown = false;
  const teardown = () => {
    if (tornDown) return;
    tornDown = true;
    appListeners.abort();
    // UI layers first (they hold references into the scene), then the scene/engine itself
    fpsMode?.dispose();
    envHud?.dispose();
    hud?.dispose();
    delete window.__BALLISTICS_DEBUG__;
    sceneManager.dispose();
    meleeAudioEngine.dispose();
  };
  window.addEventListener('beforeunload', teardown, listenerOpts);

  try {
    await sceneManager.initialize();
    hud = new BallisticsHudController(hudRoot, sceneManager);
    envHud = new EnvironmentHud(hudRoot, sceneManager.environmentManager);
    hud.syncCumulativeTraumaUi(sceneManager.getCumulativeTraumaReport());

    window.__BALLISTICS_DEBUG__ = {
      setCameraPreset: (preset) => {
        sceneManager.setCameraPreset(preset, true);
        sceneManager.scene.render();
      },
      setBackgroundPreset: (preset) => {
        sceneManager.setBackgroundPreset(preset);
        sceneManager.scene.render();
      },
      setXRayMode: (enabled, opacity) => {
        sceneManager.setXRayMode(enabled, opacity);
        sceneManager.scene.render();
      },
      setSkeletonVisible: (visible) => {
        sceneManager.setSkeletonVisible(visible);
        sceneManager.scene.render();
      },
      setLandmarksVisible: (visible) => {
        sceneManager.setLandmarksVisible(visible);
        sceneManager.scene.render();
      },
      setInteractionMode: (mode) => {
        sceneManager.setInteractionMode(mode);
        sceneManager.scene.render();
      },
      setWeapon: (weaponId) => {
        hud?.selectWeapon(weaponId);
        sceneManager.scene.render();
      },
      setAmmo: (ammoId) => {
        hud?.selectAmmo(ammoId);
        sceneManager.scene.render();
      },
      setCharacter: async (charId) => {
        await sceneManager.setCharacter(charId);
        sceneManager.scene.render();
      },
      setDistance: (meters) => {
        sceneManager.setFiringDistance(meters);
      },
      fireAtScreenPoint: (clientX, clientY) => sceneManager.fireAtScreenPoint(clientX, clientY),
      setSlowMoSpeed: (speed) => {
        sceneManager.setSlowMoSpeed(speed);
      },
      setPlaybackProgress: (u01) => {
        sceneManager.setPlaybackProgress(u01);
        sceneManager.scene.render();
      },
      setTimeLapseMinutes: (minutes) => {
        sceneManager.setTimeLapseMinutes(minutes);
        sceneManager.scene.render();
      },
      setGraphicsQuality: (mode) => {
        sceneManager.setGraphicsQuality(mode);
        sceneManager.scene.render();
      },
      setPinsVisible: (visible) => {
        sceneManager.setPinsVisible(visible);
        sceneManager.scene.render();
      },
      resetShots: () => sceneManager.resetAllShots(),
      getOrganBoundsReport: () => sceneManager.getOrganBoundsReport(),
    };

    sceneManager.startRenderLoop();
    fpsMode = initFpsMode(sceneManager, canvas);

    if (loadingOverlay) {
      loadingOverlay.classList.add('hidden');
    }
  } catch (err) {
    console.error('[Ballistics Simulator] Initialization failed:', err);
    const msg = err instanceof Error ? err.message : String(err);
    sceneManager.recordError(msg);
    if (loadingStatus) {
      loadingStatus.textContent = `เกิดข้อผิดพลาดในการโหลดโมเดล: ${msg}`;
    }
  }
}

void bootstrap();
