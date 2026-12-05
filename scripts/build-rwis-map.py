"""Export branch-scoped map assets from the rwis-branches SQLite database."""

import argparse
from collections import Counter, defaultdict
from itertools import product
import json
import math
from pathlib import Path
import re
import sqlite3


def normalized(name):
    return re.sub(r"\s+", "", name).replace("(분)", "")


def position(points, km):
    for (left, lat, lon), (right, next_lat, next_lon) in zip(points, points[1:]):
        if left <= km <= right:
            ratio = (km - left) / (right - left)
            return [round(lat + (next_lat - lat) * ratio, 5),
                    round(lon + (next_lon - lon) * ratio, 5)]
    raise ValueError(f"이정 범위 초과: {km}")


def resolve_span(span, branch, counts, db):
    candidates = []
    def junction(name):
        return re.sub(r"(IC|JC)$", "", normalized(name))

    endpoints = [junction(span["from_ic"]), junction(span["to_ic"])]
    management = defaultdict(list)
    for route, road, section, start, end in db.execute("""
        SELECT route, management_route, section, from_km, to_km FROM x_management
        WHERE branch = ? AND boundary = 0 AND from_km < to_km
    """, (branch,)):
        section_ends = [junction(name) for name in section.split("-")]
        if section_ends == endpoints or (road == span["road"] and counts[road] == 1):
            management[route].append((start, end))

    aliases = {row[0] for row in db.execute("SELECT exmap_route FROM x_route_alias WHERE rwis_road = ?", (span["road"],))}
    if span["road"] == "수도권제2순환선":
        aliases.add("파주양주선")
    for route in sorted(aliases | management.keys()):
        points = db.execute("SELECT mp, lat, lon FROM x_route_points WHERE route = ? ORDER BY mp", (route,)).fetchall()
        if len(points) < 2:
            continue
        for start, end in management[route]:
            if points[0][0] - 1 <= start < end <= points[-1][0] + 1:
                candidates.append((-1, route, start, end, points))
        facilities = defaultdict(list)
        for name, km in db.execute(
            "SELECT name, mp_km FROM x_facilities WHERE route = ? AND category = 'IC/JC' AND mp_km IS NOT NULL",
            (route,),
        ):
            facilities[normalized(name)].append(km)
        for start, end in product(facilities[normalized(span["from_ic"])], facilities[normalized(span["to_ic"])]):
            error = abs(abs(end - start) - span["km"])
            if start != end and error <= max(3, span["km"] * 0.15):
                candidates.append((error, route, start, end, points))
    if not candidates:
        return {}
    _, route, start, end, points = min(candidates)
    low, high = sorted((start, end))

    def clip(km):
        return position(points, max(points[0][0], min(km, points[-1][0])))

    marks = sorted({low, high, *range(math.ceil(low / 5) * 5, math.ceil(high), 5)})
    return {
        "route": route, "fromKm": start, "toKm": end,
        "line": [clip(low), *[[round(lat, 5), round(lon, 5)] for km, lat, lon in points if low < km < high], clip(high)],
        "marks": [[km, *clip(km)] for km in marks],
    }


def project_junction(points, latitude, longitude):
    """Project an interchange recorded on a crossing route onto this route's mileposts."""
    scale = 111.2 * math.cos(math.radians(latitude))
    best = (float("inf"), None)
    for (km, lat, lon), (next_km, next_lat, next_lon) in zip(points, points[1:]):
        x, y = (lon - longitude) * scale, (lat - latitude) * 111.2
        dx, dy = (next_lon - lon) * scale, (next_lat - lat) * 111.2
        length_squared = dx * dx + dy * dy
        fraction = max(0, min(1, -(x * dx + y * dy) / length_squared)) if length_squared else 0
        squared_distance = (x + fraction * dx) ** 2 + (y + fraction * dy) ** 2
        if squared_distance < best[0]:
            best = (squared_distance, km + fraction * (next_km - km))
    return best


def branch_junctions(db, spans, sections):
    names = defaultdict(set)
    for _, road, name, _ in sections.values():
        names[road].update(normalized(part) for part in name.split("-"))

    junctions = {}
    for span in spans:
        if "route" not in span:
            continue
        route = span["route"]
        low, high = sorted((span["fromKm"], span["toKm"]))
        points = db.execute("SELECT mp, lat, lon FROM x_route_points WHERE route = ? ORDER BY mp", (route,)).fetchall()
        endpoints = {normalized(span["from_ic"]): span["fromKm"], normalized(span["to_ic"]): span["toKm"]}
        named = {name for name in names[span["road"]] | endpoints.keys() if name.endswith(("IC", "JC"))}

        def add(name, km, approximate):
            clipped = max(points[0][0], min(km, points[-1][0]))
            record = [name, span["road"], route, round(km, 2), *position(points, clipped), approximate or clipped != km]
            key = (route, name)
            if key not in junctions or (junctions[key][-1] and not record[-1]):
                junctions[key] = record

        for name, km in db.execute("""
            SELECT name, mp_km FROM x_facilities
            WHERE route = ? AND category = 'IC/JC' AND mp_km BETWEEN ? AND ?
            ORDER BY mp_km, name
        """, (route, low - 0.75, high + 0.75)):
            name = normalized(name)
            if low <= km <= high or name in endpoints:
                add(name, km, False)

        clipped_points = [point for point in points if low - 0.11 <= point[0] <= high + 0.11]
        for name in sorted(named):
            if (route, name) in junctions:
                continue
            crossings = db.execute("""
                SELECT lat, lon FROM x_facilities
                WHERE category = 'IC/JC' AND name = ? AND lat IS NOT NULL AND lon IS NOT NULL
            """, (name,))
            distance_squared, km = min(
                (project_junction(clipped_points, lat, lon) for lat, lon in crossings),
                default=(float("inf"), None),
            )
            if km is not None and distance_squared <= 0.5 ** 2 and low - 0.05 <= km <= high + 0.05:
                add(name, round(km, 1), True)
            elif name in endpoints:
                add(name, endpoints[name], True)
    return list(junctions.values())


def write_json(path, value):
    path.write_text(json.dumps(value, ensure_ascii=False, separators=(",", ":"), allow_nan=False) + "\n", encoding="utf-8")


def export(db, output, revision):
    output.mkdir(parents=True, exist_ok=True)
    branches = []
    network = {}
    supplements = defaultdict(list)
    for road, km, after, before in db.execute("""
        SELECT rwis_road, gap_km, after_span, before_span FROM x_route_gap
    """):
        left = re.fullmatch(r"(.+)\((.+지사)\)", after or "")
        right = re.fullmatch(r"(.+)\((.+지사)\)", before or "")
        if left and right and left[2] == right[2]:
            supplements[left[2]].append({
                "road": road, "from_ic": left[1], "to_ic": right[1], "km": km, "origin": "supplement",
            })
    columns = {row["name"] for row in db.execute("PRAGMA table_info(branch_spans)")}
    origin = "origin" if "origin" in columns else "'raw' AS origin"
    for branch in db.execute("""
        SELECT b.id, b.name, h.name AS headquarters, h.id AS headquartersId, b.binder_km, b.rwis_km
        FROM branches b JOIN headquarters h ON h.id = b.hq_id
        ORDER BY h.sort_order, b.sort_order
    """):
        branch_id = branch["id"]
        branches.append(dict(branch))
        spans = [dict(row) for row in db.execute(f"""
            SELECT road, from_ic, to_ic, km, {origin} FROM branch_spans
            WHERE branch_id = ? ORDER BY sort_order
        """, (branch_id,))]
        existing = {(span["road"], span["from_ic"], span["to_ic"]) for span in spans}
        for supplement in supplements[branch["name"]]:
            if (supplement["road"], supplement["from_ic"], supplement["to_ic"]) not in existing:
                index = next((i + 1 for i, span in enumerate(spans)
                              if span["road"] == supplement["road"] and span["to_ic"] == supplement["from_ic"]), len(spans))
                spans.insert(index, supplement)
        counts = Counter(span["road"] for span in spans)
        for span in spans:
            span.update(resolve_span(span, branch["name"], counts, db))

        fallback = defaultdict(set)
        for road, coords, approx in db.execute("""
            SELECT s.road, l.coords_json, s.approx FROM section_links l
            JOIN rwis_sections s ON s.section_id = l.section_id
            WHERE l.branch_id = ?
        """, (branch_id,)):
            if all("line" in span for span in spans if span["road"] == road) and road in counts:
                continue
            for line in json.loads(coords):
                points = tuple((round(lat, 5), round(lon, 5)) for lon, lat in line)
                if len(points) >= 2:
                    fallback[road, bool(approx)].add(min(points, points[::-1]))

        sections = {}
        for seg_id, road, name, approx, link_id, coords in db.execute("""
            SELECT s.seg_id, s.road, s.name, s.approx, l.link_id, l.coords_json
            FROM rwis_sections s JOIN section_links l ON l.section_id = s.section_id
            WHERE s.branch_id = ?
            ORDER BY s.seg_id, s.dir, s.section_id, l.link_id
        """, (branch_id,)):
            segment = sections.setdefault(seg_id, [seg_id, road, name, {}])
            paths = segment[3].setdefault((link_id, bool(approx)), [])
            for line in json.loads(coords):
                points = [[round(lat, 5), round(lon, 5)] for lon, lat in line]
                if len(points) >= 2 and points not in paths:
                    paths.append(points)

        base = []
        for span in spans:
            points = span.get("line", [])
            if len(points) > 1:
                base.append(points[:-1:3] + points[-1:])
        network[branch_id] = {
            "base": base,
            "sections": [[seg_id, road, name, [[link, approx, paths] for (link, approx), paths in links.items() if paths]]
                         for seg_id, road, name, links in sections.values()],
        }

        facilities = set()
        for span in spans:
            if "route" not in span:
                continue
            low, high = sorted((span["fromKm"], span["toKm"]))
            for row in db.execute("""
                SELECT category, name, mp_km, lat, lon FROM x_facilities
                WHERE route = ? AND mp_km BETWEEN ? AND ? AND lat IS NOT NULL AND lon IS NOT NULL
                UNION ALL
                SELECT 'CCTV', name, mp_km, lat, lon FROM x_cctv
                WHERE route_norm = ? AND mp_km BETWEEN ? AND ? AND lat IS NOT NULL AND lon IS NOT NULL
            """, (span["route"], low, high, span["route"], low, high)):
                if row[0] in ("CCTV", "비상연결로", "IC/JC", "터널", "TG", "휴게소"):
                    kind, name, km, lat, lon = row
                    facilities.add((kind, name or kind, km, round(lat, 5), round(lon, 5)))
        write_json(output / f"{branch_id}.json", {
            "spans": spans, "facilities": sorted(facilities),
            "junctions": branch_junctions(db, spans, sections),
            "fallback": [{"road": road, "approx": approx, "lines": sorted(lines)}
                         for (road, approx), lines in sorted(fallback.items())],
        })
    write_json(output / "network.json", network)
    write_json(output / "index.json", {"revision": revision, "branches": branches})


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("database", type=Path)
    parser.add_argument("--revision", required=True)
    args = parser.parse_args()
    with sqlite3.connect(args.database.resolve().as_uri() + "?mode=ro", uri=True) as connection:
        connection.row_factory = sqlite3.Row
        export(connection, Path(__file__).resolve().parents[1] / "public/rwis-map-data", args.revision)
