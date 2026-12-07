const LEGACY_SCOPE = 'goryeong';

export function resolveWarningScope(data, id) {
  if (id === LEGACY_SCOPE) return { id, status: 'ready' };
  if (!data) return { id, status: 'pending' };
  const members = Object.entries(data.branches).filter(([branchId, branch]) =>
    id === 'all' || id === branchId || id === `hq-${branch.headquarters}`);
  const codes = new Set();
  const covered = [];
  for (const [branchId] of members) {
    const approved = data.approved[branchId];
    if (!approved?.length) continue;
    covered.push(branchId);
    for (const code of approved) codes.add(code);
  }
  const status = !covered.length ? 'pending' : covered.length === members.length ? 'ready' : 'partial';
  return { id, status, covered, total: members.length, codes };
}

export function selectScopedWarningEvents(data, id, events) {
  const { codes, ...scope } = resolveWarningScope(data, id);
  const selected = [];
  for (const { nationwide, ...event } of events) {
    if (id === LEGACY_SCOPE ? nationwide : !codes?.has(event.regionCode)) continue;
    const name = id === LEGACY_SCOPE ? event.region : data.names[event.regionCode];
    selected.push({ ...event, region: name || event.region });
    if ((id === LEGACY_SCOPE || id === 'all') && selected.length === 200) break;
  }
  return { scope, events: selected };
}

export function readyWarningScopes(data) {
  if (!data) return [];
  const branches = Object.keys(data.approved);
  return [...branches, ...new Set(branches.map(id => `hq-${data.branches[id].headquarters}`))];
}
