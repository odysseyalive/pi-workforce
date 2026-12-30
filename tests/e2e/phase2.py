#!/usr/bin/env python3
"""Phase 2 subagent, depth, canary, step-cap, and jury proof on installed runtime."""
from __future__ import print_function

import datetime
import json
import os
from pathlib import Path
import shutil
import sys
import tempfile
import time

import phase1a as harness

ROOT = Path(__file__).resolve().parents[2]
EVIDENCE = ROOT / "tests" / "e2e" / "evidence" / "phase2"
harness.EVIDENCE = EVIDENCE
PROVIDER = ROOT / "tests" / "probes" / "fixtures" / "scripted-provider.ts"


def read_jsonl(path):
    if not path.exists():
        return []
    return [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines() if line]


def main():
    if EVIDENCE.exists():
        shutil.rmtree(str(EVIDENCE))
    EVIDENCE.mkdir(parents=True)
    temp = Path(tempfile.mkdtemp(prefix=".tmp-phase2-", dir=str(EVIDENCE.parent)))
    checks = []
    try:
        home, agent, sessions, project = [temp / n for n in ["home", "agent", "sessions", "project"]]
        for d in [home, agent, sessions, project]:
            d.mkdir(parents=True)
        fixture = project / "fixture.txt"
        fixture.write_text("SIGHT_EVIDENCE_TOKEN\n", encoding="utf-8")
        trace = temp / "provider-trace.jsonl"
        trace.write_text("", encoding="utf-8")
        base_env = {"PATH": os.environ.get("PATH", ""), "LANG": os.environ.get("LANG", "C.UTF-8"),
                    "HOME": str(home), "PI_CODING_AGENT_DIR": str(agent),
                    "PI_CODING_AGENT_SESSION_DIR": str(sessions), "PI_OFFLINE": "1",
                    "PI_SKIP_VERSION_CHECK": "1", "PWF_PROBE_TRACE": str(trace),
                    "PWF_PROVIDER_EXTENSION": str(PROVIDER),
                    "PWF_CHILD_READ_FILE": str(fixture), "PWF_GATE_FIXTURE": str(fixture),
                    "XDG_CONFIG_HOME": str(home / ".config"), "XDG_CACHE_HOME": str(home / ".cache")}
        base_env.update(harness.own_folders(temp))
        installed = harness.run_command([str(ROOT / "install"), "--project", str(project)], project, base_env, "install")
        checks.append(("project install", installed.returncode == 0))
        extension = project / ".pi" / "extensions" / "workforce" / "index.ts"
        (project / ".pi" / "agents" / "stepper.md").write_text(
            "---\nname: stepper\ndescription: one-step fixture\ntools: [read]\nsteps: 1\nspawn: false\nreadonly: true\n---\nStop after one turn.\n",
            encoding="utf-8")

        def rpc(session, env, name):
            args = ["pi", "--mode", "rpc", "--agent-dir", str(agent), "--session-dir", str(sessions),
                    "--session-id", session, "--no-extensions", "--no-skills", "--no-prompt-templates",
                    "--no-themes", "--no-context-files", "--no-mcp", "--offline",
                    "--model", "pwf-scripted/scripted-a", "--thinking", "low",
                    "--tools", "read,bash,subagent,question",
                    "-e", str(PROVIDER), "-e", str(extension)]
            return harness.Rpc(args, project, env, name)

        state = project / ".pi" / "workforce"
        sub_env = dict(base_env, PI_WORKFORCE_GATE="off", PI_WORKFORCE_LOOP="off", PI_WORKFORCE_JURY="off")
        sub = rpc("phase2-sub", sub_env, "rpc-sub")

        def wait_issue_done(iid, min_spawns=1, timeout=30):
            path = state / "issues" / ("phase2-sub.%s.json" % iid)
            deadline = time.monotonic() + timeout
            while time.monotonic() < deadline:
                if path.exists():
                    try:
                        data = json.loads(path.read_text(encoding="utf-8"))
                    except Exception:
                        data = None
                    if data:
                        spawns = data.get("spawns", [])
                        if len(spawns) >= min_spawns and not any(row.get("state") == "running" for row in spawns):
                            # Let the background result delivery and any triggered turn settle.
                            settle = time.monotonic() + 0.25
                            while time.monotonic() < settle:
                                sub.poll_read(0.05)
                            idle_deadline = time.monotonic() + 10
                            while time.monotonic() < idle_deadline:
                                response = sub.call({"type": "get_state"})
                                info = response.get("data", {})
                                if not info.get("isStreaming") and not info.get("pendingMessageCount"):
                                    sub.poll_read(0.1)
                                    again = sub.call({"type": "get_state"})
                                    info2 = again.get("data", {})
                                    if not info2.get("isStreaming") and not info2.get("pendingMessageCount"):
                                        return data
                                time.sleep(0.05)
                            return data
                sub.poll_read(0.1)
            raise AssertionError("background spawn did not finish: %s" % iid)

        try:
            sub.call({"type": "set_model", "provider": "pwf-scripted", "modelId": "scripted-b"})
            sub.call({"type": "set_thinking_level", "level": "high"})
            for prompt, iid, min_spawns in [
                ("P2_SUBAGENT", "i1", 1),
                ("P2_CANARY_SPAWN", "i2", 1),
                ("P2_LEAD_SPAWN", "i3", 2),
                ("P2_TRY_SPAWN_SPAWN", "i4", 1),
                ("P2_STEPPER_SPAWN", "i5", 1),
            ]:
                sub.prompt(prompt)
                wait_issue_done(iid, min_spawns)
            sub_code = sub.close()
        finally:
            if sub.process.poll() is None:
                sub.close()
        checks.append(("subagent session exits cleanly", sub_code == 0))
        checks.append(("agents took this test's own slots", (temp / "slots" / "state.json").is_file()))

        def issue(session, iid):
            return json.loads((state / "issues" / f"{session}.{iid}.json").read_text(encoding="utf-8"))

        def child_transcript(spawn_id):
            return read_jsonl(state / "children" / f"{spawn_id}.jsonl")

        def final_text(events):
            assistants = [e["message"] for e in events if e.get("type") == "message_end"
                          and e.get("message", {}).get("role") == "assistant"]
            if not assistants:
                return ""
            return "\n".join(p.get("text", "") for p in assistants[-1].get("content", []) if p.get("type") == "text")

        i1 = issue("phase2-sub", "i1")
        row1 = next((r for r in i1["spawns"] if r["agent"] == "worker"), None)
        checks.append(("spawn row linked and returned", bool(row1 and row1["state"] == "returned" and row1["childSession"])))
        child1 = child_transcript(row1["childSession"]) if row1 else []
        child1_text = final_text(child1)
        checks.append(("child inherits changed model and thinking",
                       "model=pwf-scripted/scripted-b" in child1_text and "thinking=high" in child1_text
                       and "depth=1" in child1_text))
        session_file = list(sessions.glob(f"*{row1['childSession']}.jsonl")) if row1 else []
        checks.append(("child transcript and session captured",
                       bool(child1)
                       and any(e.get("type") in ("session", "agent_settled") for e in child1)
                       and any("P2_CHILD" in json.dumps(e) for e in child1) and bool(session_file)))
        provider_rows = read_jsonl(trace)
        child_request = next((r for r in provider_rows if r.get("kind") == "request"
                              and r.get("model") == "pwf-scripted/scripted-b"
                              and "P2_CHILD" in json.dumps(r.get("messages", []))), None)
        checks.append(("provider sees explicit child model/thinking",
                       bool(child_request and child_request.get("thinking") == "high")))

        i2 = issue("phase2-sub", "i2")
        row2 = next((r for r in i2["spawns"] if r["agent"] == "worker"), None)
        canary_text = final_text(child_transcript(row2["childSession"])) if row2 else ""
        checks.append(("canary child returns fixture token", "CANARY_TOKEN" in canary_text and bool(row2 and row2["state"] == "returned")))

        i3 = issue("phase2-sub", "i3")
        agents3 = [r["agent"] for r in i3["spawns"]]
        lead_text = final_text(child_transcript(next(r["childSession"] for r in i3["spawns"] if r["agent"] == "worker"))) if "worker" in agents3 else ""
        checks.append(("lead may spawn worker at depth 2", "lead" in agents3 and "worker" in agents3
                       and "depth=2" in lead_text and all(r["state"] == "returned" for r in i3["spawns"])))

        i4 = issue("phase2-sub", "i4")
        worker4 = next((r for r in i4["spawns"] if r["agent"] == "worker"), None)
        worker4_text = final_text(child_transcript(worker4["childSession"])) if worker4 else ""
        checks.append(("worker handbook cannot spawn child",
                       len(i4["spawns"]) == 1
                       and ("SUBAGENT_UNAVAILABLE" in worker4_text or "Tool subagent not found" in worker4_text)))

        i5 = issue("phase2-sub", "i5")
        stepper = next((r for r in i5["spawns"] if r["agent"] == "stepper"), None)
        step_events = child_transcript(stepper["childSession"]) if stepper else []
        assistant_turns = [e for e in step_events if e.get("type") == "message_end"
                           and e.get("message", {}).get("role") == "assistant" and e.get("message", {}).get("stopReason") == "toolUse"]
        checks.append(("child step cap stops after one turn",
                       bool(stepper) and len(assistant_turns) == 1
                       and stepper["state"] != "returned"))

        gate_env = dict(base_env, PI_WORKFORCE_LOOP="off")
        jury = rpc("phase2-jury", gate_env, "rpc-jury")
        try:
            jury.prompt("P2_JURY\nShould we ship this on Friday?")
            jury_code = jury.close()
        finally:
            if jury.process.poll() is None:
                jury.close()
        checks.append(("jury session exits cleanly", jury_code == 0))
        jury_rows = read_jsonl(state / "jury" / "phase2-jury.i1.jsonl")
        jury_issue = issue("phase2-jury", "i1")
        jury_asks = json.loads((state / "asks" / "phase2-jury.i1.json").read_text(encoding="utf-8"))
        checks.append(("jury yes records a sourced verdict and keeps work open",
                       len(jury_rows) == 1 and jury_rows[0]["verdict"]["ok"] == "yes"
                       and bool(jury_rows[0]["verdict"]["reason"])
                       and jury_issue["state"] == "open"
                       and jury_asks["items"] == []))
        juror_request = next((r for r in read_jsonl(trace) if r.get("kind") == "request"
                              and "Judge the reply below" in json.dumps(r.get("messages", []))), None)
        checks.append(("juror runs read-only with inherited model",
                       bool(juror_request and "read" in juror_request.get("tools", [])
                            and "edit" not in juror_request.get("tools", [])
                            and juror_request.get("model") == "pwf-scripted/scripted-a")))

        no_env = dict(gate_env, PWF_JUROR_NO="1")
        nojury = rpc("phase2-juryno", no_env, "rpc-juryno")
        try:
            nojury.prompt("P2_JURY\nShould we ship this on Friday?")
            nojury_code = nojury.close()
        finally:
            if nojury.process.poll() is None:
                nojury.close()
        checks.append(("jury-no session exits cleanly", nojury_code == 0))
        no_rows = read_jsonl(state / "jury" / "phase2-juryno.i1.jsonl")
        no_issue = issue("phase2-juryno", "i1")
        no_asks = json.loads((state / "asks" / "phase2-juryno.i1.json").read_text(encoding="utf-8"))
        checks.append(("jury no is capped at three rounds and keeps asks open",
                       len(no_rows) == 3 and all(row["verdict"]["ok"] == "no" for row in no_rows)
                       and no_issue["state"] == "open" and no_asks["items"] == []))

        verify = harness.run_command([str(ROOT / "bin" / "pwf"), "verify", "--project", str(project)],
                                     project, base_env, "verify")
        checks.append(("installed payload verifies", verify.returncode == 0))
        if trace.exists():
            shutil.copy2(str(trace), str(EVIDENCE / "provider-trace.jsonl"))
        shutil.copytree(str(state), str(EVIDENCE / "workforce-state"))
        failed = [name for name, ok in checks if not ok]
        result = {"phase": "2", "status": "FAIL" if failed else "PASS",
                  "timestamp": datetime.datetime.now(datetime.timezone.utc).isoformat(),
                  "facts": ["P06.SPAWN", "P06.SESSION", "P07.INHERIT", "P07.CHILD_MODEL", "P07.TOOL_SCOPE", "P08.COUNT", "P08.ABORT_FALLBACK"],
                  "checks": [{"name": n, "status": "PASS" if ok else "FAIL"} for n, ok in checks]}
        harness.dump(EVIDENCE / "result.json", result)
        for name, ok in checks:
            print("%s %s" % ("PASS" if ok else "FAIL", name))
        print("Phase 2: %s" % result["status"])
        return 1 if failed else 0
    except Exception as error:
        harness.dump(EVIDENCE / "result.json", {"phase": "2", "status": "FAIL",
            "error": "%s: %s" % (type(error).__name__, error),
            "checks": [{"name": n, "status": "PASS" if ok else "FAIL"} for n, ok in checks]})
        raise
    finally:
        shutil.rmtree(str(temp))


if __name__ == "__main__":
    sys.exit(main())
