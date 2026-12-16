import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';

const source = await readFile(new URL('../camera/sun-picker.js', import.meta.url), 'utf8');
const sandbox = { globalThis: {} };
sandbox.globalThis = sandbox;
vm.runInNewContext(source, sandbox);
const picker = sandbox.SunAnglePicker;

const SAMPLE_CITY = { lat: 41.88, lon: -87.63 };

test('computes accurate mid-latitude solar elevation paths and skips unreachable winter angles', () => {
  const summer = picker.computeDayArc('2026-06-21', SAMPLE_CITY.lat, SAMPLE_CITY.lon);
  const winter = picker.computeDayArc('2026-12-21', SAMPLE_CITY.lat, SAMPLE_CITY.lon);

  assert.ok(summer.noon.elevation > 70 && summer.noon.elevation < 73);
  assert.ok(winter.noon.elevation > 24 && winter.noon.elevation < 26);

  const winter5 = picker.findElevationTime(
    winter.points, winter.noon.ms, 5.0, 'rising', SAMPLE_CITY.lat, SAMPLE_CITY.lon,
  );
  assert.ok(winter5);
  assert.ok(Math.abs(winter5.elevation - 5.0) < 0.15);
  // Dec 21 2026 +5 deg rising at 41.88N, 87.63W is ~13:51:52 UTC, az ~127.7 deg
  const expectedUtc = Date.UTC(2026, 11, 21, 13, 51, 52);
  assert.ok(Math.abs(winter5.ms - expectedUtc) < 120_000);
  assert.ok(Math.abs(winter5.azimuth - 127.7) < 0.8);

  const summer5 = picker.findElevationTime(
    summer.points, summer.noon.ms, 5.0, 'rising', SAMPLE_CITY.lat, SAMPLE_CITY.lon,
  );
  assert.ok(summer5);
  assert.ok(Math.abs(summer5.azimuth - 62.6) < 0.8);

  const unreachable = picker.findElevationTime(
    winter.points, winter.noon.ms, 40.0, 'rising', SAMPLE_CITY.lat, SAMPLE_CITY.lon,
  );
  assert.equal(unreachable, null);
});

test('describes compass labels, lighting phases, and east-facing camera frame relation', () => {
  assert.equal(picker.compassLabel(90), 'E');
  assert.equal(picker.compassLabel(127.7), 'SE');
  assert.equal(picker.compassLabel(62.6), 'ENE');

  assert.equal(picker.phaseLabel(-4), 'Civil twilight');
  assert.equal(picker.phaseLabel(5), 'Golden hour');
  assert.equal(picker.phaseLabel(25), 'Daylight');

  assert.equal(picker.cameraRelation(92, 5, 90), 'In frame (centered)');
  assert.equal(picker.cameraRelation(70, 5, 90), 'In frame (left)');
  assert.equal(picker.cameraRelation(110, 5, 90), 'In frame (right)');
  assert.equal(picker.cameraRelation(128, 5, 90), '38° right of view');
  assert.equal(picker.cameraRelation(240, 5, 90), 'Behind camera (front-lit)');
  assert.equal(picker.cameraRelation(90, -4, 90), 'Below horizon');
});
