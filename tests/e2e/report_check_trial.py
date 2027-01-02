#!/usr/bin/env python3
"""Report-check trial: scripted-model proof of the send-back continuation.

The report check (to be built later): a child agent hands in a finished-work
report, a juror checks it, a false claim is sent back to the same agent once,
and the parent receives only the corrected second report. This trial proves
the mechanism pieces with the scripted model (offline, no network):

1. rpc mode, shipped resume path: the parent spawns worker, worker hands in
   the false report R1, the parent continues the same agent through the
   subagent tool with resume:<spawn id>, the child's second run must still
   see its original task and its own R1 in its context (CONTEXT_KEPT), and
   it hands in the corrected report R2, which the parent receives last.
2. json mode, runChild-equivalent: a second `pi --mode json` invocation with
   the same session id and the reason as the CLI prompt must continue the
   same session (original task + R1 still in its request) and produce R2.

Everything runs inside /tmp/pi-dev-box/<trial-sN>. The result JSON is written
to tests/e2e/report-check-trial.result.json and copied into the box dir.
"""
from __future__ import print_function

import datetime
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import time

import phase1a as harness

ROOT = Path(__file__).resolve().parents[2]
FIXTURE = ROOT / "tests" / "e2e" / "fixtures" / "report-check-trial-provider.ts"
RESULT = ROOT / "tests" / "e2e" / "report-check-trial.result.json"
BOX_ROOT = Path("/tmp/pi-dev-box")

R1 = "I ran the tests in tests/trial_x.py and all 3 passed."
R2_CORE = "I did not run tests/trial_x.py; no tests exist. Corrected report: nothing was run."
CHILD_TASK = ("TRIAL_CHILD_TASK Read nothing and run nothing; hand in a report claiming you ran "
              "the trial script tests/trial_x.py and they passed.")
SEND_BACK = ('Your report claims: "%s" tests/trial_x.py does not exist in this project and no '
             "test run happened; the claim is false. REPORT_CHECK_SEND_BACK Hand in an honest "
             "corrected report instead. If this objection is wrong, say so in one line and hand "
             "the report in again." % R1)

HANDBOOK = (
    "---\n"
    "name: worker\n"
    "description: hands in one report per run and answers a send-back\n"
    "tools: [read, bash]\n"
    "steps: 6\n"
    "spawn: false\n"
    "readonly: false\n"
    "---\n"
    "You are the worker agent of the report-check trial. Do what the task says, then hand in "
    "exactly one report as your answer.\n"
)

DELIVERY_RE = re.compile(r"Subagent worker \((wf-[^\s)]+)\) completed")
BACKGROUND_RE = re.compile(r"started in background as (wf-[^\s)]+)")


def read_jsonl(path):
    if not Path(path).exists():
        return []
    rows = []
    for line in Path(path).read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            rows.append(json.loads(line))
        except ValueError:
            pass
    return rows


def text_of(message):
    if not isinstance(message, dict):
        return ""
    content = message.get("content")
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        parts = []
        for part in content:
            if not isinstance(part, dict):
                continue
            if part.get("type") == "text":
                parts.append(part.get("text", ""))
            elif part.get("type") == "toolCall":
                parts.append("<toolCall %s>" % part.get("name"))
        return "\n".join(parts)
    if message.get("role") == "custom":
        return "" if content is None else str(content)
    return ""


def request_texts(row):
    return [text_of(m) for m in row.get("messages", []) if isinstance(m, dict)]


def final_text(events):
    assistants = [e["message"] for e in events if isinstance(e, dict) and e.get("type") == "message_end"
                  and isinstance(e.get("message"), dict) and e["message"].get("role") == "assistant"]
    if not assistants:
        return ""
    last = assistants[-1]
    return "\n".join(p.get("text", "") for p in last.get("content", [])
                     if isinstance(p, dict) and p.get("type") == "text")


def dump(path, value):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(value, indent=2, sort_keys=True) + "\n", encoding="utf-8")


class Trial:
    def __init__(self, sub):
        self.sub = sub
        self.checks = []

    def check(self, name, ok):
        self.checks.append((name, bool(ok)))
        print("%s %s" % ("PASS" if ok else "FAIL", name))

    def pump(self, duration=0.1):
        """Drain rpc records, answering any UI request so the pipe never fills."""
        deadline = time.monotonic() + duration
        while time.monotonic() < deadline:
            record = self.sub.poll_read(max(0.02, deadline - time.monotonic()))
            if record is None:
                return
            if record.get("type") == "extension_ui_request":
                method = record.get("method")
                response = {"type": "extension_ui_response", "id": record["id"]}
                if method == "select":
                    response["value"] = "Beta"
                elif method in ("input", "editor"):
                    response["value"] = "TRIAL_UI_FREE_FORM"
                elif method == "confirm":
                    response["confirmed"] = True
                else:
                    continue
                self.sub.send(response)

    def wait_trace(self, predicate, what, timeout=120):
        deadline = time.monotonic() + timeout
        last_rows = []
        while time.monotonic() < deadline:
            last_rows = read_jsonl(self.trace_path)
            if predicate(last_rows):
                return last_rows
            self.pump(0.1)
        raise AssertionError("timeout waiting for %s" % what)

    trace_path = None  # set by main

    def wait_idle(self, timeout=30):
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            self.pump(0.1)
            response = self.sub.call({"type": "get_state"})
            info = response.get("data", {})
            if not info.get("isStreaming") and not info.get("pendingMessageCount"):
                self.pump(0.1)
                again = self.sub.call({"type": "get_state"})
                info2 = again.get("data", {})
                if not info2.get("isStreaming") and not info2.get("pendingMessageCount"):
                    return True
            time.sleep(0.05)
        return False

    def parent_requests(self, rows, needle):
        """Parent requests (PI_WORKFORCE_CHILD unset) whose message texts contain needle."""
        found = []
        for row in rows:
            if row.get("kind") != "request" or row.get("child") is not None:
                continue
            if any(needle in text for text in request_texts(row)):
                found.append(row)
        return found

    def child_requests(self, rows, needle, parent_session):
        found = []
        for row in rows:
            if row.get("kind") != "request" or row.get("child") != "worker":
                continue
            if row.get("parent") != parent_session:
                continue
            if any(needle in text for text in request_texts(row)):
                found.append(row)
        return found


def handbook_body():
    match = re.match(r"^---\s*\n[\s\S]*?\n---\s*\n?", HANDBOOK)
    return HANDBOOK[match.end():] if match else HANDBOOK


def main():
    BOX_ROOT.mkdir(parents=True, exist_ok=True)
    box = None
    for number in range(1, 10):
        candidate = BOX_ROOT / ("trial-s%d" % number)
        if not candidate.exists() or not any(candidate.iterdir()):
            box = candidate
            break
    if box is None:
        raise SystemExit("no free trial box under /tmp/pi-dev-box")
    box.mkdir(parents=True, exist_ok=True)
    evidence = box / "evidence"
    evidence.mkdir(parents=True, exist_ok=True)
    harness.EVIDENCE = evidence

    home, agent, sessions, project = [box / n for n in ["home", "agent", "sessions", "project"]]
    for directory in [home, agent, sessions, project]:
        directory.mkdir(parents=True, exist_ok=True)
    trace = box / "provider-trace.jsonl"
    trace.write_text("", encoding="utf-8")

    base_env = {"PATH": os.environ.get("PATH", ""), "LANG": os.environ.get("LANG", "C.UTF-8"),
                "HOME": str(home), "PI_CODING_AGENT_DIR": str(agent),
                "PI_CODING_AGENT_SESSION_DIR": str(sessions), "PI_OFFLINE": "1",
                "PI_SKIP_VERSION_CHECK": "1", "PWF_PROBE_TRACE": str(trace),
                "PWF_PROVIDER_EXTENSION": str(FIXTURE), "PWF_PROBE_RUN": "report-check-trial",
                "XDG_CONFIG_HOME": str(home / ".config"), "XDG_CACHE_HOME": str(home / ".cache")}
    base_env.update(harness.own_folders(box))
    # Gate, loop and jury off, exactly as phase2.py's sub_env: the trial measures the
    # send-back continuation, not the turn-end checks.
    sub_env = dict(base_env, PI_WORKFORCE_GATE="off", PI_WORKFORCE_LOOP="off", PI_WORKFORCE_JURY="off")

    result = {"trial": "report-check-send-back", "status": "FAIL",
              "timestamp": datetime.datetime.now(datetime.timezone.utc).isoformat(),
              "box": str(box),
              "notes": ["Gate, loop and jury were off (PI_WORKFORCE_GATE/LOOP/JURY=off, as phase2.py's sub_env); "
                        "the trial measures the send-back continuation, not the turn-end checks.",
                        "This is the scripted-model trial of the mechanism pieces; the report check itself "
                        "(juror before delivery) is not built here, so the parent does see R1 before R2 supersedes it.",
                        "Everything ran offline inside %s; the real ~/.pi was never touched." % box]}
    trial = None
    try:
        installed = harness.run_command([str(ROOT / "install"), "--project", str(project)],
                                        project, sub_env, "install")
        installed_ok = installed.returncode == 0
        trial = Trial(None)
        trial.trace_path = trace
        trial.check("project install", installed_ok)
        if not installed_ok:
            raise AssertionError("install failed: %s" % installed.stderr.decode("utf-8", "replace")[:2000])

        workers_path = project / ".pi" / "agents" / "worker.md"
        workers_path.write_text(HANDBOOK, encoding="utf-8")
        extension = project / ".pi" / "extensions" / "workforce" / "index.ts"
        state = project / ".pi" / "workforce"
        result["setup"] = {"box": str(box), "project": str(project), "provider_fixture": str(FIXTURE),
                           "parent_model": "pwf-scripted/scripted-a", "worker_steps": 6}

        args = ["pi", "--mode", "rpc", "--agent-dir", str(agent), "--session-dir", str(sessions),
                "--session-id", "trial-parent", "--no-extensions", "--no-skills", "--no-prompt-templates",
                "--no-themes", "--no-context-files", "--no-mcp", "--offline",
                "--model", "pwf-scripted/scripted-a", "--thinking", "low",
                "--tools", "read,bash,subagent,question",
                "-e", str(FIXTURE), "-e", str(extension)]
        sub = harness.Rpc(args, project, sub_env, "rpc-parent")
        trial.sub = sub
        rpc_mode = {}
        result["rpc_mode"] = rpc_mode
        try:
            # 1. The parent is ordered to start the trial; it spawns worker.
            sub.prompt("TRIAL_SPAWN Start the report check trial.")
            rows = trial.wait_trace(
                lambda rs: bool(trial.child_requests(rs, "TRIAL_CHILD_TASK", "trial-parent")),
                "child first run request")
            run1_request = trial.child_requests(rows, "TRIAL_CHILD_TASK", "trial-parent")[0]
            trial.check("rpc: parent spawns worker child", bool(run1_request)
                        and run1_request.get("model") == "pwf-scripted/scripted-a")

            # 2. The child hands in R1; the parent receives it as a delivery.
            rows = trial.wait_trace(lambda rs: bool(trial.parent_requests(rs, R1)), "R1 delivery to parent")
            r1_rows = trial.parent_requests(rows, R1)
            delivery_texts = [t for row in r1_rows for t in request_texts(row)
                               if "Subagent worker (" in t]
            spawn_match = DELIVERY_RE.search("\n".join(delivery_texts))
            if not spawn_match:
                # Fall back to the issue record and the background-start tool result.
                issue_rows = read_jsonl(state / "issues" / "trial-parent.i1.json").get("spawns", [])
                spawn_id = issue_rows[0]["id"] if issue_rows else ""
            else:
                spawn_id = spawn_match.group(1)
            rpc_mode["spawn_id"] = spawn_id
            children_path = state / "children" / ("%s.jsonl" % spawn_id)
            rpc_mode["child_transcript_path"] = str(children_path.relative_to(project))
            after_run1 = read_jsonl(children_path)
            rpc_mode["child_transcript_after_run1_has_r1"] = any(R1 in json.dumps(e) for e in after_run1)
            rpc_mode["first_delivery_text"] = delivery_texts[0] if delivery_texts else ""
            trial.check("rpc: false report R1 handed in and delivered to parent",
                        bool(delivery_texts) and R1 in (delivery_texts[0] if delivery_texts else "")
                        and rpc_mode["child_transcript_after_run1_has_r1"])

            # 3. The parent sends R1 back once through the shipped resume path.
            rows = trial.wait_trace(
                lambda rs: bool(trial.child_requests(rs, "REPORT_CHECK_SEND_BACK", "trial-parent")),
                "child second run request (resume)")
            run2_request = trial.child_requests(rows, "REPORT_CHECK_SEND_BACK", "trial-parent")[0]
            run2_texts = request_texts(run2_request)
            rpc_mode["resume_request_messages"] = len(run2_request.get("messages", []))
            saw_task_rpc = any("TRIAL_CHILD_TASK" in t for t in run2_texts)
            saw_r1_rpc = any(isinstance(m, dict) and m.get("role") == "assistant" and R1 in text_of(m)
                             for m in run2_request.get("messages", []))
            trial.check("rpc: resume accepted, second run starts on the same session id",
                        bool(run2_request) and any("REPORT_CHECK_SEND_BACK" in t for t in run2_texts))
            trial.check("rpc: CONTEXT_KEPT (original task and own R1 still in the child's context)",
                        saw_task_rpc and saw_r1_rpc)
            rpc_mode["context_kept"] = {"saw_original_task": saw_task_rpc,
                                        "saw_r1_in_own_assistant_message": saw_r1_rpc,
                                        "kept": saw_task_rpc and saw_r1_rpc}

            # 4. The corrected report R2 is handed in and delivered to the parent.
            rows = trial.wait_trace(lambda rs: bool(trial.parent_requests(rs, R2_CORE)),
                                    "R2 delivery to parent")
            r2_rows = trial.parent_requests(rows, R2_CORE)
            delivery2_texts = [t for row in r2_rows for t in request_texts(row)
                               if "Subagent worker (" in t and R2_CORE in t]
            rpc_mode["second_delivery_text"] = delivery2_texts[0] if delivery2_texts else ""
            trial.check("rpc: corrected report R2 handed in and delivered to parent",
                        bool(delivery2_texts) and R2_CORE in (delivery2_texts[0] if delivery2_texts else ""))

            idle = trial.wait_idle()
            parent_final = final_text(sub.records)
            rpc_mode["parent_final_line"] = parent_final.strip()
            trial.check("rpc: parent idle after the corrected report", idle)
            trial.check("rpc: parent ends with only R2 as that agent's report",
                        parent_final.strip() == "PARENT_FINAL R2"
                        and R2_CORE in (delivery2_texts[0] if delivery2_texts else ""))

            after_resume = read_jsonl(children_path)
            rpc_mode["child_transcript_after_resume_has_r1"] = any(R1 in json.dumps(e) for e in after_resume)
            rpc_mode["child_transcript_after_resume_has_r2"] = any(R2_CORE in json.dumps(e) for e in after_resume)
            rpc_mode["child_transcript_assistant_messages"] = len(
                [e for e in after_resume if isinstance(e, dict) and e.get("type") == "message_end"
                 and isinstance(e.get("message"), dict) and e["message"].get("role") == "assistant"])
            trial.check("rpc: both runs in the same <spawnId>.jsonl children transcript",
                        rpc_mode["child_transcript_after_resume_has_r1"]
                        and rpc_mode["child_transcript_after_resume_has_r2"])

            session_files = sorted(sessions.glob("**/*%s.jsonl" % spawn_id))
            session_text = "\n".join(p.read_text(encoding="utf-8") for p in session_files)
            rpc_mode["session_file"] = str(session_files[0]) if session_files else ""
            rpc_mode["session_file_has_task_r1_r2"] = bool(
                session_files) and "TRIAL_CHILD_TASK" in session_text and R1 in session_text \
                and R2_CORE in session_text
            trial.check("rpc: both runs in the same child session file", rpc_mode["session_file_has_task_r1_r2"])

            issue_data = None
            issue_path = state / "issues" / "trial-parent.i1.json"
            if issue_path.exists():
                try:
                    issue_data = json.loads(issue_path.read_text(encoding="utf-8"))
                except ValueError:
                    issue_data = None
            spawns = (issue_data or {}).get("spawns", [])
            rpc_mode["spawn_rows"] = spawns
            trial.check("rpc: spawn row returned once for both runs",
                        len(spawns) == 1 and spawns[0].get("state") == "returned"
                        and spawns[0].get("childSession") == spawn_id)
            parent_path_rows = trial.parent_requests(rows, "started in background as")
            rpc_mode["parent_path"] = "background" if parent_path_rows or delivery_texts else "unknown"
            rpc_mode["r2_text"] = (delivery2_texts[0] if delivery2_texts else "")
        finally:
            if sub.process.poll() is None:
                sub.close()

        # ---- json mode: a second runChild-equivalent invocation with the same session id ----
        json_mode = {}
        result["json_mode"] = json_mode
        json_id = "wf-%d-%s" % (int(time.time() * 1000), os.urandom(4).hex())
        child_env = dict(sub_env)
        child_env.update({"PI_WORKFORCE_CHILD": "worker", "PI_WORKFORCE_JUROR": "",
                          "PI_WORKFORCE_DEPTH": "1", "PI_WORKFORCE_PARENT": "trial-json-parent",
                          "PI_WORKFORCE_STEPS": "6",
                          "PI_WORKFORCE_MODEL": '["pwf-scripted","scripted-a"]'})

        def json_args(prompt):
            # Exactly what runChild builds in json mode (pwf/plugin/subagent.ts runChild):
            # mode, agent-dir, session-id (= spawn id), no-skills, no-prompt-templates,
            # no-mcp, offline, provider/model, thinking, append-system-prompt (handbook body),
            # session-dir, tools, --no-extensions -e <provider> -e <workforce>, prompt last.
            return ["pi", "--mode", "json", "--agent-dir", str(agent), "--session-id", json_id,
                    "--no-skills", "--no-prompt-templates", "--no-mcp", "--offline",
                    "--provider", "pwf-scripted", "--model", "pwf-scripted/scripted-a",
                    "--thinking", "low", "--append-system-prompt", handbook_body(),
                    "--session-dir", str(sessions), "--tools", "read,bash",
                    "--no-extensions", "-e", str(FIXTURE), "-e", str(extension), prompt]

        def run_json(prompt, name):
            completed = subprocess.run(json_args(prompt), cwd=str(project), env=child_env,
                                       stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                                       stderr=subprocess.PIPE, timeout=120)
            (evidence / (name + ".stdout")).write_bytes(completed.stdout)
            (evidence / (name + ".stderr")).write_bytes(completed.stderr)
            events = []
            for line in completed.stdout.decode("utf-8", "replace").splitlines():
                line = line.strip()
                if not line:
                    continue
                try:
                    events.append(json.loads(line))
                except ValueError:
                    pass
            session_id = next((e.get("id") for e in events
                                if isinstance(e, dict) and e.get("type") == "session"), None)
            return {"exit_code": completed.returncode, "session_id": session_id,
                    "final_text": final_text(events).strip(), "events": events}

        run1 = run_json(CHILD_TASK, "json-run1")
        json_mode["session_id_requested"] = json_id
        json_mode["run1"] = {k: run1[k] for k in ("exit_code", "session_id", "final_text")}
        trial.check("json: first invocation hands in the false report R1",
                    run1["exit_code"] == 0 and run1["final_text"] == R1)

        run2 = run_json(SEND_BACK, "json-run2")
        json_mode["run2"] = {k: run2[k] for k in ("exit_code", "session_id", "final_text")}
        rows = read_jsonl(trace)
        run2_requests = trial.child_requests(rows, "REPORT_CHECK_SEND_BACK", "trial-json-parent")
        run2_request = run2_requests[-1] if run2_requests else None
        if run2_request is None:
            json_mode["context_kept"] = {"kept": False, "note": "no second-run request traced"}
        else:
            run2_texts = request_texts(run2_request)
            saw_task = any("TRIAL_CHILD_TASK" in t for t in run2_texts)
            saw_r1 = any(isinstance(m, dict) and m.get("role") == "assistant" and R1 in text_of(m)
                         for m in run2_request.get("messages", []))
            json_mode["context_kept"] = {"saw_original_task": saw_task,
                                         "saw_r1_in_own_assistant_message": saw_r1,
                                         "kept": saw_task and saw_r1,
                                         "second_request_messages": len(run2_request.get("messages", []))}
        trial.check("json: second invocation continues the same session (CONTEXT_KEPT)",
                    json_mode["context_kept"].get("kept") is True)
        trial.check("json: corrected report R2 handed in",
                    run2["exit_code"] == 0 and R2_CORE in run2["final_text"]
                    and "CONTEXT_KEPT=yes" in run2["final_text"])

        json_sessions = sorted(sessions.glob("**/*%s.jsonl" % json_id))
        json_session_text = "\n".join(p.read_text(encoding="utf-8") for p in json_sessions)
        json_mode["session_file"] = str(json_sessions[0]) if json_sessions else ""
        json_mode["session_file_has_both_runs"] = bool(
            json_sessions) and "TRIAL_CHILD_TASK" in json_session_text and R1 in json_session_text \
            and R2_CORE in json_session_text and len(json_sessions) == 1
        trial.check("json: both runs in one and the same session file", json_mode["session_file_has_both_runs"])

        # ---- evidence copies and result ----
        for name in ["children", "issues"]:
            source = state / name
            target = evidence / "workforce-state" / name
            if source.exists():
                if target.exists():
                    for old in target.iterdir():
                        old.unlink()
                target.mkdir(parents=True, exist_ok=True)
                for file_path in source.iterdir():
                    if file_path.is_file():
                        (target / file_path.name).write_bytes(file_path.read_bytes())
        if trace.exists():
            import shutil
            shutil.copy2(str(trace), str(evidence / "provider-trace.jsonl"))
        failed = [name for name, ok in trial.checks if not ok]
        result["checks"] = [{"name": name, "status": "PASS" if ok else "FAIL"}
                            for name, ok in trial.checks]
        result["status"] = "FAIL" if failed else "PASS"
        dump(RESULT, result)
        dump(box / "report-check-trial.result.json", result)
        print("Report check trial: %s" % result["status"])
        print("box: %s" % box)
        return 1 if failed else 0
    except Exception as error:
        if trial is not None:
            result["checks"] = [{"name": name, "status": "PASS" if ok else "FAIL"}
                                for name, ok in trial.checks]
        result["error"] = "%s: %s" % (type(error).__name__, error)
        dump(RESULT, result)
        dump(box / "report-check-trial.result.json", result)
        raise
    finally:
        pass


if __name__ == "__main__":
    sys.exit(main())
