/**
 * Minimal stroke icon set for the tactical HUD (24×24 grid, `currentColor`, 1.75 px stroke).
 * Icons are decorative: every button that uses one also carries an aria-label / title.
 */
const svg = (body: string): string =>
  `<svg class="hud-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">${body}</svg>`;

export const HUD_ICONS = {
  gun: svg('<path d="M3 8h15l2 2v2h-6l-1 2h-3l-1 5H5l1.5-6H4.5L3 11z"/><path d="M10.5 12v2"/>'),
  stab: svg('<path d="M14.5 3.5 20.5 9.5 10 20l-2-2z"/><path d="m8 18-3.5 3.5"/><path d="m6 16 2 2"/>'),
  slash: svg('<path d="M4 20 20 4"/><path d="M14 4h6v6"/><path d="M4 14v6h6" opacity=".55"/>'),
  orbit: svg('<path d="M21 12a9 9 0 1 1-3-6.7"/><path d="M21 4v5h-5"/><circle cx="12" cy="12" r="2.2"/>'),
  aim: svg('<circle cx="12" cy="12" r="7.5"/><path d="M12 2v4M12 18v4M2 12h4M18 12h4"/><circle cx="12" cy="12" r="1.2" fill="currentColor"/>'),
  draw: svg('<path d="M4 20c4-1 6-3 8-6s4-6 8-7"/><circle cx="4" cy="20" r="1.4" fill="currentColor"/><circle cx="20" cy="7" r="1.4" fill="currentColor"/>'),
  reset: svg('<path d="M3 12a9 9 0 1 0 3-6.7"/><path d="M3 4v5h5"/>'),
  menu: svg('<path d="M4 7h16M4 12h16M4 17h10"/>'),
  layers: svg('<path d="m12 3 9 5-9 5-9-5z"/><path d="m3 13 9 5 9-5"/>'),
  camera: svg('<path d="M4 8h3l2-3h6l2 3h3v11H4z"/><circle cx="12" cy="13" r="3.5"/>'),
  xray: svg('<circle cx="12" cy="12" r="8.5"/><path d="M12 3.5v17"/><path d="M12 7c2.5 0 5 2 5 5s-2.5 5-5 5" fill="currentColor" fill-opacity=".28" stroke="none"/>'),
  fps: svg('<path d="M3 8V4h4M17 4h4v4M21 16v4h-4M7 20H3v-4"/><circle cx="12" cy="12" r="2"/>'),
  gear: svg('<circle cx="12" cy="12" r="3"/><path d="M12 2.5v3M12 18.5v3M4.2 4.2l2.1 2.1M17.7 17.7l2.1 2.1M2.5 12h3M18.5 12h3M4.2 19.8l2.1-2.1M17.7 6.3l2.1-2.1"/>'),
  close: svg('<path d="M6 6l12 12M18 6 6 18"/>'),
  chevron: svg('<path d="m7 10 5 5 5-5"/>'),
  heart: svg('<path d="M12 20s-7.5-4.6-7.5-10A4.5 4.5 0 0 1 12 7a4.5 4.5 0 0 1 7.5 3c0 5.4-7.5 10-7.5 10z"/>'),
  drop: svg('<path d="M12 3s6 6.6 6 11a6 6 0 0 1-12 0c0-4.4 6-11 6-11z"/>'),
  person: svg('<circle cx="12" cy="7" r="3.5"/><path d="M5 21c.8-4 3.5-6 7-6s6.2 2 7 6"/>'),
  globe: svg('<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c2.5 2.6 3.7 5.6 3.7 9s-1.2 6.4-3.7 9c-2.5-2.6-3.7-5.6-3.7-9S9.5 5.6 12 3z"/>'),
} as const;

export type HudIconId = keyof typeof HUD_ICONS;
