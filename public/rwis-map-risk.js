export const riskNames = ['정상', '관심', '주의', '위험'];
export const riskColors = ['#267c61', '#bd8d00', '#d96711', '#b92622'];
const maximumAge = 45 * 60000;

export function freshRisk(snapshot, now = Date.now()) {
  const stamp = Date.parse(snapshot?.tmKst);
  return snapshot?.ok === true && snapshot.levels && typeof snapshot.levels === 'object' &&
    Number.isFinite(stamp) && stamp <= now && now - stamp <= maximumAge;
}

export function readSections(network, branchIds, levels) {
  const sections = [];
  for (const branchId of branchIds) {
    for (const [id, road, name, links] of network[branchId]?.sections || []) {
      const paths = [[], [], [], [], []];
      let grade = null;
      let complete = true;
      for (const [link, , lines] of links) {
        const level = levels?.[link];
        const valid = Number.isInteger(level) && level >= 0 && level <= 3;
        if (valid) grade = Math.max(grade ?? 0, level);
        else if (link) complete = false;
        for (const line of lines) paths[valid ? level : 4].push(line);
      }
      sections.push({ branchId, id, road, name, grade, complete, paths });
    }
  }
  return sections;
}

export function riskChanges(previous, observed) {
  const grades = { ...previous };
  const raised = [];
  for (const section of observed) {
    if (section.grade === null) continue;
    if (section.grade >= 2 && section.grade > (grades[section.id] ?? 0)) raised.push(section);
    if (section.complete || section.grade >= (grades[section.id] ?? 0)) grades[section.id] = section.grade;
  }
  raised.sort((a, b) => b.grade - a.grade);
  return { grades, raised };
}
