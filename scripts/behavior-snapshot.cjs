#!/usr/bin/env node
/**
 * Behavior snapshot for refactors: drives a production build in headless Chromium with a virtual clock and a seeded
 * Math.random, then hashes the canvas, DOM, layout and reports. Same behavior => same hashes.
 *
 *   npx vite build --outDir <distDir>
 *   node scripts/behavior-snapshot.cjs run <distDir> <outDir> <port> <scenario>
 *   node scripts/behavior-snapshot.cjs compare <baselineDir> <candidateDir>
 *
 * Scenarios: idle, gun, rifle, stab, slash, scrub-gun, scrub-slash, swap, fps, ui. Needs `playwright` (not a project dependency) on NODE_PATH.
 * Models are served from public/models, so <distDir> only needs index.html + assets/. Audio and CSS transitions are not covered.
 */
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.glb': 'model/gltf-binary' };
const sha = (data) => crypto.createHash('sha256').update(data).digest('hex').slice(0, 16);

function serve(distDir, port) {
  // Models go out one at a time: which one finishes first otherwise changes the lighting on the character
  let modelQueue = Promise.resolve();
  return http
    .createServer((req, res) => {
      const url = decodeURIComponent(req.url.split('?')[0]);
      const file = url.startsWith('/models/')
        ? path.join(ROOT, 'public', url)
        : path.join(distDir, url === '/' ? 'index.html' : url);
      if (!fs.existsSync(file)) return res.writeHead(404).end();
      res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream' });
      const send = () => fs.createReadStream(file).pipe(res);
      if (!file.endsWith('.glb')) return send();
      modelQueue = modelQueue.then(
        () =>
          new Promise((done) => {
            res.on('close', () => setTimeout(done, 400));
            send();
          })
      );
    })
    .listen(port, '127.0.0.1');
}

/** Runs in the page before any app code: removes every real-time and random input. */
function installDeterminism() {
  let state = 12345;
  Math.random = () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  let now = 1000;
  const epoch = 1.7e12;
  const RealDate = Date;
  performance.now = () => now;
  window.Date = class extends RealDate {
    constructor(...args) {
      if (args.length) super(...args);
      else super(epoch + now);
    }
    static now() {
      return epoch + now;
    }
  };
  let nextId = 0;
  let queue = new Map();
  window.requestAnimationFrame = (cb) => {
    queue.set(++nextId, cb);
    return nextId;
  };
  window.cancelAnimationFrame = (id) => queue.delete(id);
  // Shaders must compile synchronously, otherwise the first frames depend on real compile time
  const getExtension = WebGL2RenderingContext.prototype.getExtension;
  WebGL2RenderingContext.prototype.getExtension = function (name) {
    return name === 'KHR_parallel_shader_compile' ? null : getExtension.call(this, name);
  };
  window.__snap = {
    reseed: (seed) => {
      state = seed;
    },
    frame: (ms) => {
      now += ms;
      const callbacks = [...queue.values()];
      queue = new Map();
      for (const cb of callbacks) cb(now);
    },
    // Yields between frames so async GPU readbacks and promises settle as they do in a real frame loop
    step: async (frames, ms, yieldMs = 0) => {
      for (let i = 0; i < frames; i++) {
        window.__snap.frame(ms);
        await new Promise((resolve) => setTimeout(resolve, yieldMs));
      }
    },
    canvas: () => {
      window.__snap.frame(16);
      return document.getElementById('render-canvas').toDataURL('image/png');
    },
    // Toasts and hit labels hide on a real setTimeout, so only their text is compared, not their visibility
    dom: () =>
      document
        .getElementById('app')
        .innerHTML.replace(/\s+/g, ' ')
        .replace(/(id="hud-toast" class=")[^"]*/, '$1')
        .replace(/ fps-show\b/g, ''),
    // Box, stacking and paint styles of every element: exact, unlike anti-aliased page screenshots
    layout: () => {
      const props = (
        'display visibility opacity position z-index overflow-x overflow-y transform margin padding gap ' +
        'color background-color background-image border border-radius box-shadow outline filter backdrop-filter ' +
        'font-family font-size font-weight line-height letter-spacing text-align cursor pointer-events content'
      ).split(' ');
      const lines = [];
      for (const el of document.querySelectorAll('body, #app, #app *:not(#hud-toast)')) {
        const r = el.getBoundingClientRect();
        lines.push(`${el.tagName}.${el.getAttribute('class')} ${[r.x, r.y, r.width, r.height].map((n) => n.toFixed(2))}`);
        for (const pseudo of [null, '::before', '::after']) {
          const css = getComputedStyle(el, pseudo);
          if (pseudo && css.content === 'none') continue;
          lines.push(props.map((p) => css.getPropertyValue(p)).join('|'));
        }
      }
      return lines.join('\n');
    },
    fire: (x, y) => {
      const seen = new WeakSet();
      return JSON.stringify(window.__BALLISTICS_DEBUG__.fireAtScreenPoint(x, y), (_key, v) => {
        if (v && typeof v === 'object') {
          if (seen.has(v)) return '[ref]';
          seen.add(v);
          if ('_scene' in v || 'getScene' in v) return '[node]';
        }
        return v;
      });
    },
  };
}

async function run(distDir, outDir, port, scenario) {
  const { chromium } = require('playwright');
  fs.mkdirSync(outDir, { recursive: true });
  // A run that dies must not leave an older result behind for `compare` to read
  fs.rmSync(path.join(outDir, `${scenario}.json`), { force: true });
  const server = serve(path.resolve(distDir), port);
  const browser = await chromium.launch({
    args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'],
  });
  const page = await browser.newPage({ viewport: { width: 390, height: 664 }, hasTouch: true, isMobile: true });
  const result = {};
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => {
    if (m.type() === 'error' && !/ERR_FAILED/.test(m.text())) errors.push(m.text().slice(0, 300));
  });
  await page.route(/cdn\.babylonjs\.com/, (r) =>
    r.fulfill({
      path: path.join(ROOT, 'node_modules/@babylonjs/core/assets/Draco', r.request().url().split('/').pop()),
      headers: { 'access-control-allow-origin': '*' },
    })
  );
  await page.route(/fonts\.(googleapis|gstatic)\.com/, (r) => r.abort());
  await page.addInitScript(installDeterminism);

  const save = (name, ext, data) => fs.writeFileSync(path.join(outDir, `${scenario}-${name}.${ext}`), data);
  const step = (frames, ms = 50, yieldMs = 0) =>
    page.evaluate(([n, dt, y]) => window.__snap.step(n, dt, y), [frames, ms, yieldMs]);
  const click = (id) => page.evaluate((i) => document.getElementById(i).click(), id);
  const debug = (method, ...args) => page.evaluate(([m, a]) => window.__BALLISTICS_DEBUG__[m](...a), [method, args]);
  const settle = async () => {
    await page.waitForLoadState('networkidle');
    await page.waitForTimeout(700);
  };
  const snap = async (name) => {
    const png = await page.evaluate(() => window.__snap.canvas());
    const dom = await page.evaluate(() => window.__snap.dom());
    save(name, 'png', Buffer.from(png.split(',')[1], 'base64'));
    save(name, 'html', dom);
    result[`${name}.canvas`] = sha(png);
    result[`${name}.dom`] = sha(dom);
  };
  /** The PNG is only for looking at; the hash covers the computed layout. */
  const snapLayout = async (name) => {
    save(name, 'png', await page.screenshot({ animations: 'disabled' }));
    const layout = await page.evaluate(() => window.__snap.layout());
    save(name, 'layout.txt', layout);
    result[`${name}.layout`] = sha(layout);
  };
  const fire = async (name, x, y) => {
    const report = await page.evaluate(([px, py]) => window.__snap.fire(px, py), [x, y]);
    if (!report || report === 'null') throw new Error(`Shot "${name}" at ${x},${y} missed: nothing to compare`);
    save(name, 'report.json', report);
    result[`${name}.report`] = sha(report);
  };
  const melee = async (mode) => {
    await click(`btn-sim-${mode}`);
    await settle();
    await step(2);
    await page.mouse.click(195, 270);
    await step(2);
    await snap('aim');
    if (await page.evaluate((id) => document.getElementById(id).disabled, `btn-${mode}-execute`)) {
      throw new Error(`${mode}: no target was picked, the execute button is disabled`);
    }
    await click(`btn-${mode}-execute`);
    for (let i = 0; i < 5; i++) await step(8);
    await snap('after');
  };
  const scrub = async (name, value) => {
    await page.evaluate((v) => {
      const slider = document.getElementById('slider-scrubber');
      slider.value = String(v);
      slider.dispatchEvent(new Event('input', { bubbles: true }));
    }, value);
    await step(1);
    await snap(name);
  };

  const scenarios = {
    async idle() {},
    async gun() {
      await fire('shot1', 195, 250);
      await fire('shot2', 195, 300);
      await fire('shot3', 180, 210);
      await step(12);
      await snap('after');
      await debug('setTimeLapseMinutes', 10);
      await snap('t10');
    },
    // High-velocity exits: abdominal tissue and cranial fragments, forward and rewound
    async rifle() {
      await debug('setWeapon', 'm24_762');
      await settle();
      for (const [name, y] of [['abdomen', 290], ['head', 128]]) {
        await fire(name, 195, y);
        await step(12);
        await snap(name);
        for (const [label, u] of [['0', 0], ['70', 0.7], ['100', 1]]) {
          await debug('setPlaybackProgress', u);
          await snap(`${name}${label}`);
        }
      }
      await click('btn-report-trigger');
      await click('btn-report-tab-cumulative');
      await snap('findings');
      await click('btn-reset-shots');
      await step(4);
      await snap('reset');
    },
    stab: () => melee('stab'),
    slash: () => melee('slash'),
    async 'scrub-gun'() {
      await fire('shot', 195, 250);
      await step(20);
      for (const [name, u] of [['gun0', 0], ['gun100', 1], ['gun50', 0.5], ['gun100b', 1]]) {
        await debug('setPlaybackProgress', u);
        await snap(name);
      }
    },
    async 'scrub-slash'() {
      await melee('slash');
      for (const [name, v] of [['slash200', 200], ['slash1000', 1000], ['slash600', 600]]) await scrub(name, v);
    },
    async swap() {
      await fire('chisa', 195, 250);
      await step(6);
      for (const id of ['qingxiao', 'zhezhi', 'cantarella']) {
        await debug('setCharacter', id);
        await settle();
        await step(3);
        await fire(id, 195, 250);
        await step(8);
        await snap(id);
      }
    },
    async fps() {
      await click('fps-toggle-btn');
      await settle();
      await step(20);
      await snap('enter');
      for (let i = 0; i < 2; i++) {
        await page.evaluate(async () => {
          const btn = document.querySelector('.fps-attack-btn');
          const opts = { bubbles: true, pointerId: 7, pointerType: 'touch', isPrimary: true, button: 0, buttons: 1 };
          btn.dispatchEvent(new PointerEvent('pointerdown', opts));
          await window.__snap.step(2, 50);
          btn.dispatchEvent(new PointerEvent('pointerup', { ...opts, buttons: 0 }));
          await window.__snap.step(8, 50);
        });
      }
      await snap('fired');
      await page.evaluate(() => document.querySelector('.fps-exit-btn').click());
      await step(20);
      await snap('exit');
    },
    async ui() {
      await fire('shot', 195, 250);
      await step(6);
      await page.addStyleTag({
        content:
          '#render-canvas,#hud-toast{visibility:hidden!important}' +
          '*,*::before,*::after{transition:none!important;animation:none!important}',
      });
      const views = [[320, 568], [390, 664], [844, 390], [1280, 800]];
      const panels = {
        none: null,
        menu: '#btn-menu',
        organs: '#btn-organ-panel',
        weapons: '#btn-weapon-sheet',
        report: '#btn-report-trigger',
        env: '.env-hud-trigger',
      };
      for (const [width, height] of views) {
        await page.setViewportSize({ width, height });
        await step(2);
        for (const [panel, selector] of Object.entries(panels)) {
          if (selector) await page.evaluate((s) => document.querySelector(s).click(), selector);
          await step(1);
          const name = `${width}-${panel}`;
          await snapLayout(name);
          result[`${name}.overflowX`] = await page.evaluate(
            () => document.documentElement.scrollWidth - document.documentElement.clientWidth
          );
          if (selector) await page.evaluate((s) => document.querySelector(s).click(), selector);
        }
      }
      for (const mode of ['stab', 'slash']) {
        await click(`btn-sim-${mode}`);
        await settle();
        await click('btn-melee-settings');
        await step(1);
        await snapLayout(`settings-${mode}`);
      }
    },
  };
  if (!scenarios[scenario]) throw new Error(`Unknown scenario "${scenario}"`);

  await page.goto(`http://127.0.0.1:${port}/`);
  await page.waitForFunction(() => document.getElementById('loading-overlay')?.classList.contains('hidden'), null, {
    timeout: 90000,
    polling: 200,
  });
  await settle();
  await debug('setGraphicsQuality', 'performance');
  await page.evaluate(() => window.__snap.reseed(777));
  await step(8, 50, 60);
  await snap('idle');
  await scenarios[scenario]();
  result.errors = errors;
  fs.writeFileSync(path.join(outDir, `${scenario}.json`), JSON.stringify(result, null, 1));
  await browser.close();
  server.close();
  console.log(`${scenario}: ${Object.keys(result).length - 1} hashes, ${errors.length} errors`);
  if (errors.length) console.log(errors.join('\n'));
}

function compare(baseDir, candDir) {
  const results = (dir) => fs.readdirSync(dir).filter((f) => f.endsWith('.json') && !f.endsWith('.report.json'));
  const names = [...new Set([...results(baseDir), ...results(candDir)])].sort();
  let failed = names.length ? 0 : 1;
  if (!names.length) console.log('NOTHING TO COMPARE');
  for (const file of names) {
    const missing = [baseDir, candDir].filter((dir) => !fs.existsSync(path.join(dir, file)));
    if (missing.length) {
      console.log(`MISSING ${file} in ${missing.join(', ')}`);
      failed++;
      continue;
    }
    const base = JSON.parse(fs.readFileSync(path.join(baseDir, file), 'utf8'));
    const cand = JSON.parse(fs.readFileSync(path.join(candDir, file), 'utf8'));
    const keys = [...new Set([...Object.keys(base), ...Object.keys(cand)])];
    const diff = keys.filter((k) => JSON.stringify(base[k]) !== JSON.stringify(cand[k]));
    if (diff.length) failed++;
    console.log(`${diff.length ? 'DIFF' : 'SAME'} ${file} ${keys.length - diff.length}/${keys.length} ${diff.join(' ')}`);
  }
  process.exit(failed ? 1 : 0);
}

const [, , command, ...args] = process.argv;
if (command === 'run' && args.length === 4) {
  run(args[0], args[1], Number(args[2]), args[3]).catch((err) => {
    console.error(`${args[3]}: FAILED ${String(err.message).slice(0, 600)}`);
    process.exit(1);
  });
} else if (command === 'compare' && args.length === 2) {
  compare(args[0], args[1]);
} else {
  console.error('Usage: behavior-snapshot.cjs run <distDir> <outDir> <port> <scenario> | compare <baseDir> <candDir>');
  process.exit(2);
}
