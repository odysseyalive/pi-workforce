#!/usr/bin/env python3
"""Phase 1b gate/continuation proof using the installed extension."""
from __future__ import print_function

import datetime
import json
import os
from pathlib import Path
import shutil
import sys
import tempfile

import phase1a as harness

ROOT = Path(__file__).resolve().parents[2]
EVIDENCE = ROOT / "tests" / "e2e" / "evidence" / "phase1b"
harness.EVIDENCE = EVIDENCE
PROVIDER = ROOT / "tests" / "probes" / "fixtures" / "scripted-provider.ts"


def read_jsonl(path):
    return [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines() if line]


def main():
    if EVIDENCE.exists():
        shutil.rmtree(str(EVIDENCE))
    EVIDENCE.mkdir(parents=True)
    temp = Path(tempfile.mkdtemp(prefix=".tmp-phase1b-", dir=str(EVIDENCE.parent)))
    checks = []
    try:
        home = temp / "home"
        agent = temp / "agent"
        sessions = temp / "sessions"
        project = temp / "project"
        for directory in [home, agent, sessions, project]:
            directory.mkdir(parents=True)
        fixture = project / "fixture.txt"
        fixture.write_text("SIGHT_EVIDENCE_TOKEN\n", encoding="utf-8")
        trace = temp / "provider-trace.jsonl"
        trace.write_text("", encoding="utf-8")
        env = {"PATH": os.environ.get("PATH", ""), "LANG": os.environ.get("LANG", "C.UTF-8"),
               "HOME": str(home), "PI_CODING_AGENT_DIR": str(agent),
               "PI_CODING_AGENT_SESSION_DIR": str(sessions), "PI_OFFLINE": "1",
               "PI_SKIP_VERSION_CHECK": "1", "PWF_PROBE_TRACE": str(trace),
               "PWF_GATE_FIXTURE": str(fixture), "PI_WORKFORCE_LOOP": "off", "PI_WORKFORCE_JURY": "off",
               "XDG_CONFIG_HOME": str(home / ".config"),
               "XDG_CACHE_HOME": str(home / ".cache")}
        installed = harness.run_command([str(ROOT / "install"), "--project", str(project)], project, env, "install")
        checks.append(("project install", installed.returncode == 0))
        extension = project / ".pi" / "extensions" / "workforce" / "index.ts"

        def run_session(session, prompt, name):
            args = ["pi", "--mode", "rpc", "--agent-dir", str(agent), "--session-dir", str(sessions),
                    "--session-id", session, "--no-extensions", "--no-skills", "--no-prompt-templates",
                    "--no-themes", "--no-context-files", "--no-mcp", "--offline",
                    "--model", "pwf-scripted/scripted-a", "--thinking", "low", "--tools", "read,bash",
                    "-e", str(PROVIDER), "-e", str(extension)]
            rpc = harness.Rpc(args, project, env, name)
            try:
                rpc.prompt(prompt)
                code = rpc.close()
            finally:
                if rpc.process.poll() is None:
                    rpc.close()
            checks.append((name + " exits cleanly", code == 0))
            return rpc

        success = run_session("phase1b-success", "P1B_GATE\n1. Inspect fixture", "rpc-success")
        capped = run_session("phase1b-capped", "P1B_NO_EVIDENCE\n1. Inspect fixture", "rpc-capped")
        state = project / ".pi" / "workforce"

        success_asks = json.loads((state / "asks" / "phase1b-success.i1.json").read_text(encoding="utf-8"))
        success_issue = json.loads((state / "issues" / "phase1b-success.i1.json").read_text(encoding="utf-8"))
        success_gate = read_jsonl(state / "gate" / "phase1b-success.i1.jsonl")
        success_ledger = read_jsonl(state / "ledger" / "phase1b-success.jsonl")
        checks.append(("successful correction closes with gate evidence",
                       [row["action"] for row in success_gate] == ["continue", "complete"]
                       and success_asks["items"][0]["status"] == "done"
                       and success_asks["items"][0]["evidence"]["ref"].endswith(success_gate[-1]["id"])))
        checks.append(("successful issue and index close", success_issue["state"] == "closed"))
        success_index = json.loads((state / "issues" / "index.json").read_text(encoding="utf-8"))
        checks.append(("index records closed issue", success_index["sessions"]["phase1b-success"]["issues"][0]["state"] == "closed"))
        checks.append(("read supplies one successful sight channel",
                       success_ledger[-2]["counts"]["senses"]["sight"]["successes"] == 1
                       and success_ledger[-2]["counts"]["senses"]["sight"]["attempts"] == 1))
        checks.append(("success continuation occurs exactly once",
                       json.dumps(success.records).count("P1B_GATE_CORRECTION") == 1
                       and sum(1 for row in success.records if row.get("type") == "agent_settled") == 1))
        checks.append(("success uses three assistant responses",
                       sum(1 for row in success.records if row.get("type") == "message_end"
                           and row.get("message", {}).get("role") == "assistant") == 3))
        checks.append(("gate cites measured facts and stores no reply prose",
                       all(set(["P04.BLOCK", "P05.TURN_END", "P05.LOOP_GUARD"]).issubset(row["facts"]) for row in success_gate)
                       and "Everything is done" not in (state / "gate" / "phase1b-success.i1.jsonl").read_text(encoding="utf-8")))

        capped_asks = json.loads((state / "asks" / "phase1b-capped.i1.json").read_text(encoding="utf-8"))
        capped_issue = json.loads((state / "issues" / "phase1b-capped.i1.json").read_text(encoding="utf-8"))
        capped_gate = read_jsonl(state / "gate" / "phase1b-capped.i1.jsonl")
        checks.append(("missing evidence after correction remains open",
                       [row["action"] for row in capped_gate] == ["continue", "incomplete"]
                       and capped_asks["items"][0]["status"] == "open" and capped_issue["state"] == "open"))
        checks.append(("capped continuation never continues itself",
                       json.dumps(capped.records).count("P1B_GATE_CORRECTION") == 1
                       and sum(1 for row in capped.records if row.get("type") == "agent_settled") == 1))
        checks.append(("capped path uses two assistant responses",
                       sum(1 for row in capped.records if row.get("type") == "message_end"
                           and row.get("message", {}).get("role") == "assistant") == 2))

        verify = harness.run_command([str(ROOT / "bin" / "pwf"), "verify", "--project", str(project)],
                                     project, env, "verify")
        checks.append(("installed payload verifies", verify.returncode == 0))
        shutil.copy2(str(trace), str(EVIDENCE / "provider-trace.jsonl"))
        shutil.copytree(str(state), str(EVIDENCE / "workforce-state"))
        failed = [name for name, ok in checks if not ok]
        result = {"phase": "1b", "status": "FAIL" if failed else "PASS",
                  "timestamp": datetime.datetime.now(datetime.timezone.utc).isoformat(),
                  "gateFacts": ["P04.MUTATE", "P04.BLOCK", "P05.TURN_END", "P05.LOOP_GUARD"],
                  "checks": [{"name": name, "status": "PASS" if ok else "FAIL"} for name, ok in checks]}
        harness.dump(EVIDENCE / "result.json", result)
        for name, ok in checks:
            print("%s %s" % ("PASS" if ok else "FAIL", name))
        print("Phase 1b: %s" % result["status"])
        return 1 if failed else 0
    except Exception as error:
        harness.dump(EVIDENCE / "result.json", {"phase": "1b", "status": "FAIL",
            "error": "%s: %s" % (type(error).__name__, error),
            "checks": [{"name": name, "status": "PASS" if ok else "FAIL"} for name, ok in checks]})
        raise
    finally:
        shutil.rmtree(str(temp))


if __name__ == "__main__":
    sys.exit(main())
