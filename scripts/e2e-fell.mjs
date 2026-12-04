// Phone-portrait playtest of felling: chop with notch and % cut label, the trembling warning, the fall, the landing. Frames go to /tmp/fell-check/.
import { mkdirSync } from 'node:fs';
mkdirSync('/tmp/fell-check', { recursive: true });
import { resolve } from 'node:path';
import { openGame } from './lib/browser.mjs';
import { Driver } from './lib/e2eDriver.mjs';
import { ensureBuilt, e2eDist } from './lib/e2eArgs.mjs';
const out = '/tmp/fell-check/';
const root = resolve(import.meta.dirname, '..');
const dist = e2eDist(root, process.argv.slice(2));
await ensureBuilt(process.argv.slice(2), dist);
const s = await openGame({ dir: dist, device: 'phonePortrait' });
const { page } = s;
page.on('console', (m) => { if (['error','warning'].includes(m.type())) console.log('CONSOLE', m.type(), m.text().slice(0, 400)); });
page.on('pageerror', (e) => console.log('PAGEERR', String(e).slice(0, 400)));
await page.evaluate(() => window.__hw.newWorld('fell1', 'survival'));
await page.waitForFunction(() => window.__hw.state().phase === 'playing', null, { timeout: 120000 });
await page.waitForTimeout(1500);
const p = await page.evaluate(() => window.__hw.state().player);
const gx = Math.floor(p.x), gz = Math.floor(p.z), gy = Math.floor(p.y);
await page.evaluate(([x, y, z]) => {
  const hw = window.__hw;
  for (let dx = -8; dx <= 8; dx++) for (let dz = -3; dz <= 12; dz++) { hw.setVoxel(x + dx, y - 1, z + dz, 'grass'); for (let dy = 0; dy < 12; dy++) hw.setVoxel(x + dx, y + dy, z + dz, 'air'); }
  for (let i = 0; i < 6; i++) hw.setVoxel(x, y + i, z + 5, 'oak_log');
  for (let dx = -2; dx <= 2; dx++) for (let dz = -2; dz <= 2; dz++) for (let dy = 4; dy <= 7; dy++) if (Math.abs(dx) + Math.abs(dz) + Math.max(0, dy - 5) < 4 && !(dx === 0 && dz === 0 && dy < 6)) hw.setVoxel(x + dx, y + dy, z + 5 + dz, 'oak_leaves');
  hw.give('flint_axe', 1);
  hw.teleport(x + 3.5, y, z + 3.5);
}, [gx, gy, gz]);
await page.waitForTimeout(1500);
await page.evaluate(() => { const a = window.__hw.app; });
await page.evaluate(() => { const g = window.__hw.app.game; const t = g.trees.tick.bind(g.trees); g.trees.tick = (dt) => t(dt * 0.3); });
const d = new Driver(page, 'phonePortrait', async () => {});
await page.screenshot({ path: out + '01-before.png' });
// select axe: find hotbar slot
const st = await page.evaluate(() => window.__hw.state());
console.log('hotbar keys', Object.keys(st).join(','));
await page.evaluate(([x, y, z]) => window.__hw.lookAt(x, y + 0.5, z), [gx, gy, gz + 5]);
await page.evaluate(([x, y, z]) => window.__hw.lookAt(x + 0.5, y + 1.5, z + 5.5), [gx, gy, gz]);
await d.mineDown();
let stumped = false;
for (let i = 0; i < 400 && !stumped; i++) {
  await page.waitForTimeout(80);
  if (i % 4 === 0 && i < 100) await page.screenshot({ path: out + `02-chop${String(i).padStart(3, '0')}.png` });
  const tg = await page.evaluate(() => window.__hw.state().target);
  if (tg && tg.block === 'oak_stump') stumped = true;
}
await d.mineUp();
await page.evaluate(([x, y, z]) => { window.__hw.lookAt(x - 2, y + 2.5, z + 5.5); }, [gx, gy, gz]);
for (let k = 0; k < 22; k++) { await page.waitForTimeout(100); await page.screenshot({ path: out + `03-fall${String(k).padStart(2, '0')}.png` }); }
console.log('logs', JSON.stringify(await page.evaluate(() => window.__hw.fallenLogs())));
await s.close?.();
