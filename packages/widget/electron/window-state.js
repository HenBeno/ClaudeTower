'use strict';
const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_SIZE = { width: 360, height: 560 };
const MARGIN = 16;
const FULL_MIN_HEIGHT = 120;
const FULL_MIN_WIDTH = 180;

/** Strip and mini collapse the window. Those sizes must not be restored as the full board. */
function usableFullBounds(bounds) {
  return Boolean(bounds && bounds.width >= FULL_MIN_WIDTH && bounds.height >= FULL_MIN_HEIGHT);
}

function load(file) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    const ok = ['x', 'y', 'width', 'height'].every((k) => Number.isFinite(parsed[k]));
    return ok ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function save(file, bounds) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, JSON.stringify(bounds), { mode: 0o600 });
  } catch {
    /* position is a convenience; never fail */
  }
}

const intersects = (a, b) =>
  a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;

/** Saved bounds if still on a connected display; otherwise top-right of the primary display. */
function initialBounds(file, screen) {
  const saved = load(file);
  if (usableFullBounds(saved) && screen.getAllDisplays().some((d) => intersects(saved, d.workArea))) return saved;
  const area = screen.getPrimaryDisplay().workArea;
  return { ...DEFAULT_SIZE, x: area.x + area.width - DEFAULT_SIZE.width - MARGIN, y: area.y + MARGIN };
}

module.exports = { DEFAULT_SIZE, initialBounds, save, usableFullBounds };
