"""Summarize the preregistered paired runs, requiring all samples to succeed."""

import argparse
import json
import pathlib
import statistics

parser = argparse.ArgumentParser()
parser.add_argument("raw", type=pathlib.Path)
parser.add_argument("output", type=pathlib.Path)
args = parser.parse_args()
args.output.mkdir(exist_ok=True, parents=True)
rows = []


def summarize(values):
    observed = [value for value in values if value is not None]
    return {
        "median": statistics.median(observed) if observed else None,
        "min": min(observed, default=None),
        "max": max(observed, default=None),
        "n": len(observed),
        "missing": len(values) - len(observed),
    }


def add(profile, action, units, values):
    rows.append(
        {
            "profile": profile,
            "action": action,
            "unit": units,
            "baseline": summarize(values[0]),
            "candidate": summarize(values[1]),
        }
    )


def load(path):
    data = json.loads(path.read_text())
    if not data.get("ok"):
        raise ValueError(f"failed or unfinished sample {path}: {data.get('error')}")
    return data


def pair(profile, scene):
    folder = "matrix" if scene == "matrix" else "links"
    suffix = "" if scene == "matrix" else "-" + scene
    return [
        [
            load(args.raw / folder / f"r{r}-{profile}-{port}{suffix}.json")
            for r in [1, 2, 3]
        ]
        for port in [7701, 7702]
    ]


def item(data, collection, op):
    return next(d for d in data[collection] if d["op"] == op)


for profile in ["P0", "P1", "P2"]:
    matrix = pair(profile, "matrix")
    saturation = pair(profile, "saturation")
    outages = pair(profile, "outages")

    def collect(group, action, units, getter):
        add(profile, action, units, [[getter(d) for d in variant] for variant in group])

    for op, label in [
        ("cold", "首次打开"),
        ("reload", "同页热刷新"),
        ("static", "静止恢复"),
        ("busy", "刷屏恢复"),
    ]:
        for key, units in [("usable", "ms"), ("wsBytes", "B")]:
            collect(matrix, label, units, lambda d: item(d, "openings", op)[key])
        if op in ["cold", "reload"]:
            collect(
                matrix,
                label + "至可读",
                "ms",
                lambda d: item(d, "openings", op)["ready"],
            )
            for metric in ["transferBytes", "downloadMs"]:
                collect(
                    matrix,
                    label + "文档",
                    "B" if metric == "transferBytes" else "ms",
                    lambda d: item(d, "openings", op)["timings"]["navigation"][metric],
                )
            for start, end, label2 in [
                ("ws-start", "ws-open", "握手"),
                ("ws-open", "first-output", "握手后至首块"),
            ]:

                def diff(d):
                    marks = item(d, "openings", op)["timings"]["milestonesMs"]
                    return marks[end] - marks[start]

                collect(matrix, label + label2, "ms", diff)
            collect(
                matrix,
                label + "首块至可读",
                "ms",
                lambda d: (
                    item(d, "openings", op)["ready"]
                    - item(d, "openings", op)["timings"]["milestonesMs"]["first-output"]
                ),
            )
    for group, op, label in [
        (matrix, "idle", "空闲输入"),
        (matrix, "streamInput", "刷屏输入"),
        (matrix, "interrupt", "刷屏 Ctrl-C"),
        (saturation, "saturatedInput", "满载输入"),
        (saturation, "saturatedInterrupt", "满载 Ctrl-C"),
    ]:
        for key, suffix in [("remoteMs", "远端"), ("visibleMs", "可见")]:
            collect(group, label + suffix, "ms", lambda d: item(d, "probes", op)[key])
    for key, label in [("buffered", "TCP 保留"), ("reset", "断线重连")]:
        for field, units in [("usable", "ms"), ("bytes", "B")]:
            collect(outages, label, units, lambda d: d[key][field])
    collect(saturation, "满载探针至停止的下行", "B", lambda d: d["drainBytes"])
(args.output / "summary.json").write_text(
    json.dumps(rows, indent=2, ensure_ascii=False) + "\n"
)


def fmt(d):
    def n(x):
        return f"{x:,.1f}".removesuffix(".0")

    if not d["n"]:
        return "均未见"
    incomplete = f"（仅 {d['n']}/3 可见）" if d["missing"] else ""
    return f"{n(d['median'])} [{n(d['min'])}, {n(d['max'])}]{incomplete}"


lines = [
    "# 配对测量明细",
    "",
    "每格为三轮中位数 [最小值, 最大值]。瞬时回显未出现在 DOM 的轮次另标，可见时间仅统计已观测轮次。每轮一次动作，不估算 p95。时间锚点、档位和场景见主报告。",
]
for profile in ["P0", "P1", "P2"]:
    lines += [
        "",
        f"## {profile}",
        "",
        "| 动作或阶段 | 单位 | 基线 | 候选 |",
        "|---|---|---:|---:|",
    ]
    for row in rows:
        if row["profile"] == profile:
            lines.append(
                f"| {row['action']} | {row['unit']} | {fmt(row['baseline'])} | {fmt(row['candidate'])} |"
            )
(args.output / "ranges.md").write_text("\n".join(lines) + "\n")
