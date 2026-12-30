#!/usr/bin/env python3
"""Phase 1c question, loop, handoff, and blueprint installed-extension proof."""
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
EVIDENCE = ROOT / "tests" / "e2e" / "evidence" / "phase1c"
harness.EVIDENCE = EVIDENCE
PROVIDER = ROOT / "tests" / "probes" / "fixtures" / "scripted-provider.ts"


def main():
    if EVIDENCE.exists():
        shutil.rmtree(str(EVIDENCE))
    EVIDENCE.mkdir(parents=True)
    temp = Path(tempfile.mkdtemp(prefix=".tmp-phase1c-", dir=str(EVIDENCE.parent)))
    checks = []
    try:
        home, agent, sessions, project = [temp / name for name in ["home", "agent", "sessions", "project"]]
        for directory in [home, agent, sessions, project]:
            directory.mkdir(parents=True)
        trace = temp / "provider-trace.jsonl"
        trace.write_text("", encoding="utf-8")
        env = {"PATH": os.environ.get("PATH", ""), "LANG": os.environ.get("LANG", "C.UTF-8"),
               "HOME": str(home), "PI_CODING_AGENT_DIR": str(agent),
               "PI_CODING_AGENT_SESSION_DIR": str(sessions), "PI_OFFLINE": "1",
               "PI_SKIP_VERSION_CHECK": "1", "PWF_PROBE_TRACE": str(trace),
               "PI_WORKFORCE_LOOP_CAP": "2", "PI_WORKFORCE_JURY": "off",
               "PI_WORKFORCE_REPO_DIR": str(ROOT),
               "XDG_CONFIG_HOME": str(home / ".config"),
               "XDG_CACHE_HOME": str(home / ".cache")}
        env.update(harness.own_folders(temp))
        installed = harness.run_command([str(ROOT / "install"), "--project", str(project)], project, env, "install")
        checks.append(("project install", installed.returncode == 0))
        extension = project / ".pi" / "extensions" / "workforce" / "index.ts"

        def args_for(session, mode="rpc"):
            return ["pi", "--mode", mode, "--agent-dir", str(agent), "--session-dir", str(sessions),
                    "--session-id", session, "--no-extensions", "--no-skills", "--no-prompt-templates",
                    "--no-themes", "--no-context-files", "--no-mcp", "--offline",
                    "--model", "pwf-scripted/scripted-a", "--thinking", "low", "--tools", "read,bash,question",
                    "-e", str(PROVIDER), "-e", str(extension)]

        loop = harness.Rpc(args_for("phase1c-loop"), project, env, "rpc-loop")
        try:
            loop.prompt("P1C_LOOP\n1. Keep working")
            loop_code = loop.close()
        finally:
            if loop.process.poll() is None:
                loop.close()
        checks.append(("loop RPC exits cleanly", loop_code == 0))
        loop_json = json.dumps(loop.records)
        checks.append(("plan then work each continue once",
                       loop_json.count("PLAN THIS ASK AND DO NOT WORK IT YET") == 1
                       and loop_json.count("The ask you planned is:") == 1))
        checks.append(("loop cap presents a choice and the reply handoff settles",
                       sum(1 for row in loop.records if row.get("type") == "message_end"
                           and row.get("message", {}).get("role") == "assistant") == 4
                       and "present the user with the choice" in loop_json
                       and "Should I continue with the list, or stop?" in loop_json))

        tools = harness.Rpc(args_for("phase1c-tools"), project, env, "rpc-tools")
        try:
            tools.prompt("P1C_TOOLS\n1. Keep working")
            tools_code = tools.close()
        finally:
            if tools.process.poll() is None:
                tools.close()
        results = [index for index, row in enumerate(tools.records) if row.get("type") == "message_end"
                   and row.get("message", {}).get("role") == "toolResult"]
        nudges = [index for index, row in enumerate(tools.records) if row.get("type") == "entry_appended"
                  and row.get("entry", {}).get("type") == "custom_message"
                  and row.get("entry", {}).get("customType") not in ("workforce-stop", "workforce-jury", "workforce-work-list")]
        checks.append(("tool rounds do not spend the loop cap",
                       tools_code == 0 and len(results) == 3 and bool(nudges) and nudges[0] > results[-1]))
        checks.append(("an unanswered cap choice is sent once, then the loop stops",
                       len(nudges) == 3
                       and "present the user with the choice" in json.dumps(tools.records[nudges[-1]])
                       and any("plan/work cap 2 reached" in row.get("message", "") for row in tools.records
                               if row.get("method") == "notify")))

        question = harness.Rpc(args_for("phase1c-question"), project, env, "rpc-question")
        try:
            question.prompt("P1C_QUESTION")
            question_code = question.close()
        finally:
            if question.process.poll() is None:
                question.close()
        checks.append(("question RPC exits cleanly", question_code == 0))
        checks.append(("question select round-trips Beta",
                       any(row.get("method") == "select" for row in question.records)
                       and any("User answered: Beta" in json.dumps(row) for row in question.records)))
        checks.append(("question stops plan/work loop", "PLAN THIS ASK AND DO NOT WORK IT YET" not in json.dumps(question.records)))

        headless = harness.run_command(args_for("phase1c-headless", "json") + ["P1C_QUESTION"],
                                       project, env, "json-question")
        checks.append(("JSON question degrades explicitly", b"QUESTION_UNAVAILABLE" in headless.stdout))

        jobs = project / ".pi" / "workforce" / "jobs" / "handoff-e2e"
        jobs.mkdir(parents=True)
        (jobs / "items.json").write_text(json.dumps({"version": 1, "items": [
            {"id": "resume-1", "title": "Resume saved task", "kind": "resume", "ask": "Resume saved task",
             "done_when": "the saved task finishes", "resume": "bash resume.sh"}]}), encoding="utf-8")
        (jobs / "JOB.md").write_text("# Workforce handoff\n", encoding="utf-8")
        plan = project / "plan"
        plan.mkdir()
        (plan / "tracker.md").write_text("## Current\n- [ ] First blueprint step\n- [ ] Second blueprint step\nHUMAN GATE: approve\n- [ ] After gate\n", encoding="utf-8")
        workflow_env = dict(env, PI_WORKFORCE_LOOP="off")
        workflow = harness.Rpc(args_for("phase1c-workflow"), project, workflow_env, "rpc-workflow")
        try:
            workflow.prompt("Initial task")
            workflow.command_until("/handoff .pi/workforce/jobs/handoff-e2e/items.json",
                lambda row: "1 row(s) added" in row.get("message", ""))
            workflow.command_until("/blueprint load plan/tracker.md",
                lambda row: "2 row(s) added" in row.get("message", ""))
            update_notice = workflow.command_until("/workforce update",
                lambda row: row.get("method") == "notify"
                and ("Updating Pi Workforce" in row.get("message", "") or "ownership" in row.get("message", "")))
            updates_ok = "Updating Pi Workforce" in update_notice.get("message", "")
            workflow_code = workflow.close()
        finally:
            if workflow.process.poll() is None:
                workflow.close()
        checks.append(("handoff/blueprint commands exit cleanly", workflow_code == 0))
        checks.append(("workforce update command runs", updates_ok))
        asks = json.loads((project / ".pi" / "workforce" / "asks" / "phase1c-workflow.i1.json").read_text(encoding="utf-8"))
        texts = [row["ask"] for row in asks["items"]]
        checks.append(("handoff adds persisted resume row", "Resume: Resume saved task" in texts))
        checks.append(("blueprint adds only pre-gate rows", "First blueprint step" in texts
                       and "Second blueprint step" in texts and "After gate" not in texts))

        state = project / ".pi" / "workforce"
        shutil.copy2(str(trace), str(EVIDENCE / "provider-trace.jsonl"))
        shutil.copytree(str(state), str(EVIDENCE / "workforce-state"))
        failed = [name for name, ok in checks if not ok]
        result = {"phase": "1c", "status": "FAIL" if failed else "PASS",
                  "timestamp": datetime.datetime.now(datetime.timezone.utc).isoformat(),
                  "facts": ["P05.TURN_END", "P05.LOOP_GUARD", "P10.RPC_DIALOGS", "P10.HEADLESS"],
                  "checks": [{"name": name, "status": "PASS" if ok else "FAIL"} for name, ok in checks]}
        harness.dump(EVIDENCE / "result.json", result)
        for name, ok in checks:
            print("%s %s" % ("PASS" if ok else "FAIL", name))
        print("Phase 1c: %s" % result["status"])
        return 1 if failed else 0
    except Exception as error:
        harness.dump(EVIDENCE / "result.json", {"phase": "1c", "status": "FAIL",
            "error": "%s: %s" % (type(error).__name__, error),
            "checks": [{"name": name, "status": "PASS" if ok else "FAIL"} for name, ok in checks]})
        raise
    finally:
        shutil.rmtree(str(temp))


if __name__ == "__main__":
    sys.exit(main())
