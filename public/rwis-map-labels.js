// A long branch may fit below zoom 10 on a phone. Never show stations
// in a whole-country or headquarters overview, even on a large display.
export function showStationLayer(zoom, scopeZoom, isBranch, viewport) {
  // At Korean latitudes, 960 CSS pixels at zoom 10 span about 120 km.
  const longSide = Math.max(viewport.x, viewport.y);
  const detailZoom = 10 + Math.ceil(Math.log2(Math.max(1, longSide / 960)));
  const threshold = isBranch ? Math.min(detailZoom, scopeZoom) : Math.max(detailZoom, scopeZoom + 1);
  return zoom >= threshold;
}

const roadClearance = 7;
const labelGap = 6;

function crossesBox([x1, y1, x2, y2], [left, top, right, bottom]) {
  if (Math.max(x1, x2) < left || Math.min(x1, x2) > right ||
      Math.max(y1, y2) < top || Math.min(y1, y2) > bottom) return false;
  let enter = 0;
  let exit = 1;
  for (const [start, end, min, max] of [[x1, x2, left, right], [y1, y2, top, bottom]]) {
    const length = end - start;
    if (length === 0) {
      if (start < min || start > max) return false;
      continue;
    }
    const startAt = (min - start) / length;
    const endAt = (max - start) / length;
    enter = Math.max(enter, Math.min(startAt, endAt));
    exit = Math.min(exit, Math.max(startAt, endAt));
    if (enter > exit) return false;
  }
  return true;
}

function expands([left, top, right, bottom], padding) {
  return [left - padding, top - padding, right + padding, bottom + padding];
}

function overlaps(a, b) {
  return a[0] < b[2] && a[1] < b[3] && a[2] > b[0] && a[3] > b[1];
}

export function placeRoadLabel(point, width, height, viewport, roadOverlaps, occupied, priority = false, belowFirst = false) {
  if (point.x < 0 || point.x > viewport.x || point.y < 0 || point.y > viewport.y) return null;

  // Try space above and below the anchor before shifting sideways or farther away.
  for (const gap of priority ? [13, 25, 38, 56, 76] : [13, 25, 38]) {
    for (const dy of belowFirst ? [gap, -height - gap] : [-height - gap, gap]) {
      for (const dx of [-width / 2, 10, -width - 10]) {
        const left = Math.round(point.x + dx);
        const top = Math.round(point.y + dy);
        const box = [left, top, left + width, top + height];
        if (left < 5 || top < 5 || box[2] > viewport.x - 5 || box[3] > viewport.y - 23) continue;
        const space = expands(box, labelGap);
        if (occupied.some(other => overlaps(space, other))) continue;
        const clearance = expands(box, roadClearance);
        if (roadOverlaps(clearance)) continue;
        occupied.push(box);
        return box;
      }
    }
  }
  return null;
}


// Keep the two nearby anchors on opposite sides of the road when possible.
export function stationLabelSide(station) {
  if (String(station.id) === '14103' || /^논공휴/.test(station.name)) return 'above';
  if (String(station.id) === '14410' || /^논공교/.test(station.name)) return 'below';
  return null;
}

// Only inspect the rendered road pieces near each label, even in the national view.
export function roadLabelCollisions(segments, viewport) {
  const cellSize = 48;
  const columns = Math.ceil(viewport.x / cellSize);
  const rows = Math.ceil(viewport.y / cellSize);
  const cells = Array.from({ length: columns * rows }, () => []);
  function visitCells(left, top, right, bottom, visit) {
    for (let y = Math.max(0, Math.floor(top / cellSize)); y <= Math.min(rows - 1, Math.floor(bottom / cellSize)); y++) {
      for (let x = Math.max(0, Math.floor(left / cellSize)); x <= Math.min(columns - 1, Math.floor(right / cellSize)); x++) {
        if (visit(cells[y * columns + x])) return true;
      }
    }
    return false;
  }
  for (const segment of segments) {
    const [x1, y1, x2, y2] = segment;
    visitCells(Math.min(x1, x2), Math.min(y1, y2), Math.max(x1, x2), Math.max(y1, y2), cell => {
      cell.push(segment);
    });
  }
  return box => visitCells(...box, cell => cell.some(segment => crossesBox(segment, box)));
}
