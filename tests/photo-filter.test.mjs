import assert from 'node:assert/strict';
import test from 'node:test';
import { filterAndSortPhotos, localPhotoDay } from '../camera/sidedoor/web/photo-filter.js';

const daySec = (year, month, day, hour = 12) => Math.floor(new Date(year, month - 1, day, hour, 0, 0).getTime() / 1000);

const SAMPLE_PHOTOS = [
  { name: '20261215-215002-sunset.jpg', saved: daySec(2026, 12, 15, 16), bytes: 1000, scheduled: 'sunset' },
  { name: '20261215-134126-sunrise.jpg', saved: daySec(2026, 12, 15, 7), bytes: 1000, scheduled: 'sunrise' },
  { name: '20261214-150000-manual.jpg', saved: daySec(2026, 12, 14, 15), bytes: 1000, scheduled: false },
  { name: '20261213-120000-fixed.jpg', saved: daySec(2026, 12, 13, 12), bytes: 1000, scheduled: 'fixed' },
  { name: '20261212-134000-sunrise.jpg', saved: daySec(2026, 12, 12, 7), bytes: 1000, scheduled: 'sunrise' },
];

test('filterAndSortPhotos filters by capture type and preserves input order immutably', () => {
  const originalNames = SAMPLE_PHOTOS.map((item) => item.name);
  assert.deepEqual(
    filterAndSortPhotos(SAMPLE_PHOTOS, { kind: 'sunrise' }).map((item) => item.name),
    ['20261215-134126-sunrise.jpg', '20261212-134000-sunrise.jpg'],
  );
  assert.deepEqual(
    filterAndSortPhotos(SAMPLE_PHOTOS, { kind: 'sunset' }).map((item) => item.name),
    ['20261215-215002-sunset.jpg'],
  );
  assert.deepEqual(
    filterAndSortPhotos(SAMPLE_PHOTOS, { kind: 'fixed' }).map((item) => item.name),
    ['20261213-120000-fixed.jpg'],
  );
  assert.deepEqual(
    filterAndSortPhotos(SAMPLE_PHOTOS, { kind: 'manual' }).map((item) => item.name),
    ['20261214-150000-manual.jpg'],
  );
  assert.deepEqual(SAMPLE_PHOTOS.map((item) => item.name), originalNames);
});

test('filterAndSortPhotos filters by local date range and sorts newest or oldest first', () => {
  assert.equal(localPhotoDay(daySec(2026, 12, 14, 15)), '2026-12-14');
  assert.deepEqual(
    filterAndSortPhotos(SAMPLE_PHOTOS, { from: '2026-12-13', through: '2026-12-14', sort: 'new' })
      .map((item) => item.name),
    ['20261214-150000-manual.jpg', '20261213-120000-fixed.jpg'],
  );
  assert.deepEqual(
    filterAndSortPhotos(SAMPLE_PHOTOS, { from: '2026-12-13', through: '2026-12-14', sort: 'old' })
      .map((item) => item.name),
    ['20261213-120000-fixed.jpg', '20261214-150000-manual.jpg'],
  );
  assert.deepEqual(
    filterAndSortPhotos(SAMPLE_PHOTOS, { kind: 'sunrise', sort: 'old' }).map((item) => item.name),
    ['20261212-134000-sunrise.jpg', '20261215-134126-sunrise.jpg'],
  );
  assert.deepEqual(
    filterAndSortPhotos(SAMPLE_PHOTOS, { from: '2026-12-20' }),
    [],
  );
});
