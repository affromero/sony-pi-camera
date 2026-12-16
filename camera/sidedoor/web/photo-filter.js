export function localPhotoDay(savedSeconds) {
  if (!Number.isFinite(savedSeconds)) return '';
  const date = new Date(savedSeconds * 1000);
  return [
    date.getFullYear(),
    String(date.getMonth() + 1).padStart(2, '0'),
    String(date.getDate()).padStart(2, '0'),
  ].join('-');
}

export function matchesPhotoKind(entry, kind) {
  if (!kind || kind === 'all') return true;
  const scheduled = entry?.scheduled;
  if (kind === 'manual') return !scheduled;
  if (kind === 'fixed') return scheduled === 'fixed' || scheduled === 'scheduled';
  return scheduled === kind;
}

export function filterAndSortPhotos(entries, {
  kind = 'all',
  from = '',
  through = '',
  sort = 'new',
} = {}) {
  const list = Array.isArray(entries) ? entries : [];
  const filtered = list.filter((entry) => {
    if (!entry || typeof entry.name !== 'string') return false;
    if (!matchesPhotoKind(entry, kind)) return false;
    if (from || through) {
      const day = localPhotoDay(entry.saved);
      if (!day) return false;
      if (from && day < from) return false;
      if (through && day > through) return false;
    }
    return true;
  });
  const dir = sort === 'old' ? 1 : -1;
  return filtered.sort((a, b) => {
    const timeDiff = ((a.saved ?? 0) - (b.saved ?? 0)) * dir;
    if (timeDiff !== 0) return timeDiff;
    return a.name.localeCompare(b.name) * dir;
  });
}
