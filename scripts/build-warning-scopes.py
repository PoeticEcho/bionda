"""Intersect EX-map chainage with administrative and official KMA warning boundaries."""

import argparse
from collections import defaultdict
from hashlib import sha256
from itertools import pairwise
import json
from pathlib import Path
import re
import sqlite3
from types import SimpleNamespace

from lxml import html
from shapely import STRtree, make_valid
from shapely.geometry import LineString, shape


def file_sha(path):
    return sha256(path.read_bytes()).hexdigest()


def read_boundaries(path, code_property, name_property, include):
    data = json.loads(path.read_text())
    crs = data.get("crs", {}).get("properties", {}).get("name", "")
    if crs and not any(crs.endswith(code) for code in ("CRS84", ":4326")):
        raise ValueError(f"Expected longitude/latitude in {path}")
    polygons, codes, names, labels, province_codes = [], [], {}, {}, set()
    for feature in data["features"]:
        properties = feature["properties"]
        if not include(properties):
            continue
        code = properties[code_property]
        polygon = make_valid(shape(feature["geometry"]))
        west, south, east, north = polygon.bounds
        if not (120 <= west < east <= 141 and 28 <= south < north <= 45):
            raise ValueError(f"Unexpected bounds for {code}: {polygon.bounds}")
        polygons.append(polygon)
        codes.append(code)
        names[code] = properties[name_property]
        labels[code] = properties.get("regko", names[code])
        if properties.get("ground") == "global" and properties.get("level") == 1:
            province_codes.add(code)
    if not polygons:
        raise ValueError(f"No usable boundaries in {path}")
    return SimpleNamespace(tree=STRtree(polygons), polygons=polygons, codes=codes, names=names,
                           labels=labels, province_codes=province_codes)


def linear_parts(geometry):
    if geometry.geom_type == "LineString" and geometry.length:
        yield geometry
    elif hasattr(geometry, "geoms"):
        for part in geometry.geoms:
            yield from linear_parts(part)


def intersections(line, boundaries):
    for index in boundaries.tree.query(line, predicate="intersects"):
        polygon = boundaries.polygons[index]
        for part in linear_parts(line.intersection(polygon)):
            start = line.project(part.boundary.geoms[0], normalized=True)
            end = line.project(part.boundary.geoms[1], normalized=True)
            yield min(start, end), max(start, end), boundaries.codes[index]


def locate(line, admin, warning):
    administrative = list(intersections(line, admin))
    coverage = list(intersections(line, warning))
    cuts = sorted({0., 1., *(x for start, end, _ in administrative + coverage for x in (start, end))})
    for start, end in pairwise(cuts):
        middle = (start + end) / 2
        admins = tuple(sorted({code for a, b, code in administrative if a < middle < b}))
        warnings = tuple(sorted({code for a, b, code in coverage if a < middle < b}))
        yield start, end, admins, warnings


def compact_name(name):
    return re.sub(r"\s+|\(분\)|IC$|JC$", "", name)


PILOT_SPLITS = {
    "L1083020": "하동군", "L1083210": "함양군", "L1083220": "함양군",
    "L1083310": "거창군", "L1083320": "거창군", "L1083410": "합천군",
    "L1083420": "합천군", "L1140210": "달성군", "L1140220": "달성군",
}
PROVINCE_NAMES = {"강원도": "강원특별자치도", "전북자치도": "전북특별자치도", "제주도": "제주특별자치도"}


def load_guide(path):
    document = html.parse(str(path), html.HTMLParser(encoding="utf-8"))
    areas = {}
    for tr in document.xpath('//table[caption[contains(., "특보구역 목록")]]//tr[td]'):
        _, name, description = [" ".join(td.text_content().split()) for td in tr.xpath("td")]
        areas[name] = description
    if not areas:
        raise ValueError("Missing KMA warning-area table")
    return areas


def guide_check(branches, admin, warning, guide):
    pilot_towns = {code: {town.strip() for town in guide[warning.labels[code]].split(".")}
                   for code in PILOT_SPLITS}
    for branch in branches.values():
        conflicts = defaultdict(float)
        for span in branch["spans"]:
            for interval in span["intervals"]:
                a, b, admins, warnings = interval
                if len(admins) != 1:
                    continue
                name = admin.names[admins[0]]
                province, *_, town = name.split()
                provinces = [PROVINCE_NAMES.get(warning.names[code], warning.names[code])
                             for code in warnings if code in warning.province_codes]
                if provinces and (province not in provinces or len(provinces) > 1):
                    conflicts["province-boundary", span["route"], province, *provinces] += b - a
                corrected = set(warnings)
                for code, county in PILOT_SPLITS.items():
                    if county not in name.split():
                        continue
                    allowed = town in pilot_towns[code]
                    if allowed != (code in warnings):
                        conflicts["guide-boundary", span["route"], code, name] += b - a
                    if allowed:
                        corrected.add(code)
                    else:
                        corrected.discard(code)
                interval[3] = sorted(corrected)
        branch["issues"].extend([*key, round(length, 3)] for key, length in sorted(conflicts.items()) if length > .02)


def spans_from_db(db):
    """Prefer the exact EX-map management interval and preserve other branch spans for review."""
    management = defaultdict(list)
    for row in db.execute("SELECT * FROM x_management WHERE boundary = 0 AND from_km < to_km"):
        management[row["branch"]].append(row)
    aliases = defaultdict(set)
    for route, road in db.execute("SELECT exmap_route, rwis_road FROM x_route_alias WHERE rwis_road IS NOT NULL"):
        aliases[compact_name(road)].add(route)
    aliases["수도권제2순환선"].add("파주양주선")
    junctions = defaultdict(lambda: defaultdict(set))
    for route, name, km in db.execute("""
        SELECT route, name, mp_km FROM x_facilities WHERE category = 'IC/JC' AND mp_km IS NOT NULL
    """):
        junctions[route][compact_name(name)].add(km)
    rows = db.execute("""
        SELECT b.id, b.name AS branch, s.road, s.from_ic, s.to_ic, s.km, s.origin
        FROM branches b JOIN branch_spans s ON s.branch_id = b.id ORDER BY b.id, s.sort_order
    """)
    for row in rows:
        branch, road, first, last, length, origin = (row[key] for key in ("branch", "road", "from_ic", "to_ic", "km", "origin"))
        expected = [compact_name(first), compact_name(last)]
        exact = {(item["route"], item["from_km"], item["to_km"]) for item in management[branch]
                 if list(map(compact_name, re.split(r"[-~–]", item["section"]))) in (expected, expected[::-1])}
        if len(exact) == 1:
            yield row, next(iter(exact)), "ex-map-management"
            continue
        if exact:
            yield row, None, "conflicting-management"
            continue
        candidates = []
        for route in aliases[compact_name(road)]:
            for start in junctions[route][expected[0]]:
                for end in junctions[route][expected[1]]:
                    error = abs(abs(end - start) - length)
                    if start != end and error <= max(1., length * .08):
                        candidates.append((error, route, min(start, end), max(start, end)))
        candidates.sort()
        if candidates and (len(candidates) == 1 or candidates[1][0] - candidates[0][0] > .25):
            yield row, candidates[0][1:], "supplement" if origin == "supplement" else "junctions"
        else:
            yield row, None, "ambiguous-junctions" if candidates else "missing-management"


def map_span(points, lower, upper, admin, warning):
    rows = []
    for (k0, x0, y0), (k1, x1, y1) in pairwise(points):
        low, high = max(lower, k0), min(upper, k1)
        if high <= low or (x0, y0) == (x1, y1):
            continue
        if k1 - k0 > .25:
            continue  # A sparse or missing observation must never become an invented straight road.
        a, b = (low - k0) / (k1 - k0), (high - k0) / (k1 - k0)
        line = LineString([(x0 + p * (x1 - x0), y0 + p * (y1 - y0)) for p in (a, b)])
        for start, end, admins, warnings in locate(line, admin, warning):
            start_km, end_km = low + start * (high - low), low + end * (high - low)
            if rows and abs(rows[-1][1] - start_km) < 1e-8 and rows[-1][2:] == [admins, warnings]:
                rows[-1][1] = end_km
            else:
                rows.append([start_km, end_km, admins, warnings])
    return rows


def build(db, admin, warning):
    branches = {key: {"name": name, "headquarters": hq, "spans": [], "issues": []}
                for key, name, hq in db.execute("SELECT id, name, hq_id FROM branches ORDER BY id")}
    points = defaultdict(list)
    by_route = defaultdict(list)
    for route, km, lon, lat in db.execute("SELECT route, mp, lon, lat FROM x_route_points ORDER BY route, mp"):
        points[route].append((km, lon, lat))
    for span, resolved, basis in spans_from_db(db):
        key = span["id"]
        branch = branches[key]
        label = [span["road"], span["from_ic"], span["to_ic"]]
        if not resolved:
            branch["issues"].append([basis, *label])
            continue
        route, start, end = resolved
        rows = map_span(points[route], start, end, admin, warning)
        by_route[route].append((start, end, key))
        mapped_km = sum(b - a for a, b, admins, warnings in rows if admins and warnings)
        if end - start - mapped_km > .02:
            branch["issues"].append(["uncovered-km", *label, round(end - start - mapped_km, 3)])
        if basis != "ex-map-management":
            branch["issues"].append(["verify-chainage", *label, basis])
        branch["spans"].append({"road": label, "route": route, "startKm": start, "endKm": end, "basis": basis,
                                "intervals": [[round(a, 4), round(b, 4), adm, wrn] for a, b, adm, wrn in rows
                                              if round(a, 4) < round(b, 4)]})
    for route, spans in sorted(by_route.items()):
        for index, (start, end, owner) in enumerate(sorted(spans)):
            for next_start, next_end, other in sorted(spans)[index + 1:]:
                overlap = min(end, next_end) - max(start, next_start)
                if next_start >= end:
                    break
                if owner != other and overlap > .02:
                    branches[owner]["issues"].append(["overlapping-branch", route, other, round(overlap, 3)])
                    branches[other]["issues"].append(["overlapping-branch", route, owner, round(overlap, 3)])
    return branches


def main():
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("--database", type=Path, required=True)
    cli.add_argument("--database-revision", required=True)
    cli.add_argument("--administrative", type=Path, required=True)
    cli.add_argument("--administrative-revision", required=True)
    cli.add_argument("--warning-areas", type=Path, required=True)
    cli.add_argument("--warning-guide", type=Path, required=True)
    cli.add_argument("--output", type=Path, required=True)
    cli.add_argument("--worker-output", type=Path)
    cli.add_argument("--approvals", type=Path)
    args = cli.parse_args()
    admin = read_boundaries(args.administrative, "adm_cd2", "adm_nm", lambda _: True)
    warning = read_boundaries(args.warning_areas, "regid", "regko_fullname",
                              lambda p: p["regid"].startswith("L") and p["ground"] in ("local", "global"))
    with sqlite3.connect(args.database.resolve().as_uri() + "?mode=ro", uri=True) as db:
        db.row_factory = sqlite3.Row
        branches = build(db, admin, warning)
    guide_check(branches, admin, warning, load_guide(args.warning_guide))
    result = {
        "sources": {"exmap": {"revision": args.database_revision, "sha256": file_sha(args.database)},
                    "administrative": {"revision": args.administrative_revision, "sha256": file_sha(args.administrative),
                                       "provider": "통계청 SGIS (공공누리 제1유형), admdongkor (CC BY 4.0)"},
                    "kma": {"sha256": file_sha(args.warning_areas),
                            "source": "https://www.weather.go.kr/wnuri-map/data/boundary/wrnArea.geojson",
                            "guideSha256": file_sha(args.warning_guide),
                            "guideSource": "https://www.weather.go.kr/w/forecast/guide/wrn-area.do"}},
        "administrativeNames": {code: admin.names[code] for code in sorted({code for branch in branches.values()
                                for span in branch["spans"] for _, _, codes, _ in span["intervals"] for code in codes})},
        "warningNames": dict(sorted(warning.names.items())),
        "branches": branches,
    }
    args.output.write_text(json.dumps(result, ensure_ascii=False, separators=(",", ":")) + "\n", encoding="utf8")
    if args.worker_output:
        revision = file_sha(args.output)
        approved = {}
        if args.approvals:
            approvals = json.loads(args.approvals.read_text())
            if approvals["revision"] != revision:
                raise ValueError("Approvals are for a different mapping revision")
            for key, approval in approvals["branches"].items():
                branch = branches[key]
                candidates = {code for span in branch["spans"] for _, _, admin_codes, codes in span["intervals"]
                              if admin_codes for code in codes}
                codes = set(approval["codes"])
                if branch["issues"] or not codes or not codes <= candidates or not approval["reason"].strip():
                    raise ValueError(f"Cannot approve unresolved or unmatched branch {key}")
                approved[key] = sorted(codes)
        worker = {"revision": revision, "names": result["warningNames"], "approved": approved,
                  "branches": {key: {"headquarters": branch["headquarters"]} for key, branch in branches.items()}}
        args.worker_output.write_text("// Generated by scripts/build-warning-scopes.py.\nexport const warningScopeData = "
                                      + json.dumps(worker, ensure_ascii=False, separators=(",", ":")) + ";\n", encoding="utf8")


if __name__ == "__main__":
    main()
