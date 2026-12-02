"""Convert a `claude plugin eval --json` result into skill-creator's review layout.

skill-creator's `eval-viewer/generate_review.py` and `scripts/aggregate_benchmark.py`
read `eval-<name>/<config>/run-<n>/{outputs/,grading.json,timing.json}`. The plugin
eval result keeps each run's final reply only in its trace, so it is copied out
here while the traces still exist (they live in the run's temp directory).

Usage: python to_review.py <result.json> <out-dir>
"""

import json
import re
import sys
from pathlib import Path

# The result records each case's directory relative to the plugin root, which is the skill.
_SKILL_DIR = Path(__file__).resolve().parents[2]

_ARM_CONFIG = {"with": "with_skill", "without": "without_skill"}


def _final_reply(trace_path: str) -> str:
    try:
        lines = Path(trace_path).read_text().splitlines()
    except OSError:
        return "(trace unavailable)"
    for line in reversed(lines):
        record = json.loads(line)
        if record.get("type") == "result":
            return record.get("result") or ""
    return "(no result record in trace)"


def _tokens(trace_path: str) -> int:
    try:
        lines = Path(trace_path).read_text().splitlines()
    except OSError:
        return 0
    for line in reversed(lines):
        record = json.loads(line)
        if record.get("type") == "result":
            usage = record.get("usage", {})
            return sum(
                usage.get(key, 0)
                for key in (
                    "input_tokens",
                    "cache_creation_input_tokens",
                    "cache_read_input_tokens",
                    "output_tokens",
                )
            )
    return 0


def _prompt_body(markdown: str) -> str:
    return re.sub(r"\A---\n.*?\n---\n", "", markdown, flags=re.DOTALL).strip()


def _fixture_description(case_dir: str) -> str:
    """The scaffold's leading comment, which describes the repository the agent works in.

    The viewer shows only the prompt and the reply, so without this the reviewer cannot see
    what history, CLAUDE.md or staged change a draft was written against.
    """
    try:
        lines = (_SKILL_DIR / case_dir / "scaffold.sh").read_text().splitlines()
    except OSError:
        return ""
    comment = []
    for line in lines[1:]:
        if not line.startswith("#"):
            break
        comment.append(line.lstrip("# "))
    return " ".join(comment)


def main(result_path: str, out_dir: str) -> None:
    result = json.loads(Path(result_path).read_text())
    out = Path(out_dir)
    for eval_id, case in enumerate(result["cases"]):
        eval_dir = out / f"eval-{case['name']}"
        eval_dir.mkdir(parents=True, exist_ok=True)
        (eval_dir / "eval_metadata.json").write_text(
            json.dumps(
                {
                    "eval_id": eval_id,
                    "eval_name": case["name"],
                    "prompt": (
                        f"[Fixture: {_fixture_description(case['dir'])}]\n\n"
                        + _prompt_body(case["promptMarkdown"])
                    ),
                    "assertions": [g["name"] for g in case["graders"]],
                },
                indent=2,
            )
        )
        descriptions = {
            g["name"]: g.get("graderMarkdown") or json.dumps(g.get("config", {}))
            for g in case["graders"]
        }
        for arm, runs in case["arms"].items():
            for number, run in enumerate(runs, start=1):
                run_dir = eval_dir / _ARM_CONFIG.get(arm, arm) / f"run-{number}"
                (run_dir / "outputs").mkdir(parents=True, exist_ok=True)
                (run_dir / "outputs" / "response.md").write_text(
                    _final_reply(run["tracePath"]) + "\n"
                )
                scored = [g for g in run["graders"] if g.get("scored", True)]
                expectations = [
                    {
                        "text": f"{g['name']}: {descriptions.get(g['name'], '')}".strip(),
                        "passed": g["passed"],
                        "evidence": g.get("explanation", ""),
                    }
                    for g in scored
                ]
                passed = sum(e["passed"] for e in expectations)
                total = len(expectations)
                (run_dir / "grading.json").write_text(
                    json.dumps(
                        {
                            "expectations": expectations,
                            "summary": {
                                "passed": passed,
                                "failed": total - passed,
                                "total": total,
                                "pass_rate": round(passed / total, 2) if total else 0.0,
                            },
                            "skill_invoked": next(
                                (g["passed"] for g in run["graders"] if g["name"] == "skill-fired"),
                                None,
                            ),
                        },
                        indent=2,
                    )
                )
                (run_dir / "timing.json").write_text(
                    json.dumps(
                        {
                            "total_tokens": _tokens(run["tracePath"]),
                            "duration_ms": int(run["durationSeconds"] * 1000),
                            "total_duration_seconds": run["durationSeconds"],
                        },
                        indent=2,
                    )
                )


if __name__ == "__main__":
    main(*sys.argv[1:])
