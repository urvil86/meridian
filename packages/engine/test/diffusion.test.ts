import { test } from 'node:test';
import assert from 'node:assert/strict';
import { diffusion, diffusionYears, pathAt, timelineOf, type Model } from '../src/index.ts';

const close = (a: number, b: number, tol = 1e-9) => assert.ok(Math.abs(a - b) < tol, `${a} ≠ ${b}`);

test('diffusion matches the workbook VBA: monthly averages of the slow (S) curve', () => {
  // sample.xlsm, row 5: peak 50%, time to peak 1.5333 years, "Slow", launch 2019-01-01, interval 1/12
  const tmax = diffusionYears(24);
  close(tmax, 1.5333333333333334, 1e-15);
  close(0.5 * diffusion(1, 0, tmax, 1 / 12), 0.018180760718036416, 1e-12);
});

test('diffusion curve anchors: S-curve at 15% at a quarter of time to peak and 97% at peak; fast curve at 97% at peak', () => {
  close(diffusion(1, 0.5, 2), 0.15);
  close(diffusion(1, 2, 2), 0.97);
  close(diffusion(2, 2, 2), 0.97);
  close(diffusion(1.5, 1, 2), (diffusion(1, 1, 2) + diffusion(2, 1, 2)) / 2);
  assert.equal(diffusion(1, -0.1, 2), 0);
  assert.equal(diffusion(2, 1, 0, 1 / 12), 1); // no ramp: a step at launch
});

test('diffusion path moves an assumption from its base value to the peak, per month', () => {
  const m = { timeline: { start: '2025-01', end: '2030-12' }, markets: [{ id: 'A', name: 'A' }] } as unknown as Model;
  const tl = timelineOf(m);
  const p = { method: 'diffusion' as const, from: '2026-01', to: 0.5, months: 24, speed: 'fast' as const };
  assert.equal(pathAt(p, 0, 'A', 11, tl), 0);           // before the start
  assert.ok(pathAt(p, 0, 'A', 12, tl) > 0);             // first month after the start
  close(pathAt(p, 0, 'A', 12, tl), 0.5 * diffusion(2, 0, diffusionYears(24), 1 / 12));
  assert.ok(pathAt(p, 0, 'A', 60, tl) > 0.49 && pathAt(p, 0, 'A', 60, tl) <= 0.5);
  close(pathAt({ ...p, speed: 'slow' }, 0.1, 'A', 30, tl), 0.1 + 0.4 * diffusion(1, 1.5, diffusionYears(24), 1 / 12));
});
