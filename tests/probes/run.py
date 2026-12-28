#!/usr/bin/env python3
"""Run Pi Workforce Phase 0 capability probes with strict process isolation.

Python 3.6+ stdlib only. Every Pi process receives a temporary HOME, agent dir,
and session dir. Raw protocol output and probe traces are written per probe as
local ignored artifacts; the clean result record is committed. Temporary fixture
trees and session copies are cleaned after evidence capture.
"""
from __future__ import print_function

import argparse
import datetime
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time

ROOT = Path(__file__).resolve().parents[2]
PROBE_DIR = ROOT / "tests" / "probes"
FIXTURES = PROBE_DIR / "fixtures"
PROVIDER = FIXTURES / "scripted-provider.ts"
CAPABILITY = FIXTURES / "capability-extension.ts"
HOOK_PROBE = FIXTURES / "hook-probe-extension.ts"
TRUST_MARKER = FIXTURES / "trust-marker-extension.ts"
DUAL_COPY = FIXTURES / "dual-copy-extension.ts"
WORKFORCE = ROOT / "pwf" / "plugin" / "index.ts"
EVIDENCE = PROBE_DIR / "evidence"
PROBE_IDS = ["P00", "P01", "P02", "P03", "P04", "P05", "P06", "P07", "P08", "P09", "P10", "P12", "P13", "P14"]


def utc_now():
    return datetime.datetime.now(datetime.timezone.utc).isoformat()


def dump_json(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(value, indent=2, sort_keys=True) + "\n", encoding="utf-8")


def read_jsonl(path):
    if not path.exists():
        return []
    records = []
    for number, line in enumerate(path.read_text(encoding="utf-8").splitlines(), 1):
        if not line:
            continue
        try:
            records.append(json.loads(line))
        except ValueError as error:
            raise AssertionError("invalid JSONL %s:%d: %s" % (path, number, error))
    return records


def text_of(message):
    content = message.get("content", "") if isinstance(message, dict) else ""
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return "\n".join(part.get("text", "") for part in content if part.get("type") == "text")
    return ""


def sha256(path):
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for block in iter(lambda: handle.read(65536), b""):
            digest.update(block)
    return digest.hexdigest()


class Harness:
    def __init__(self, probe):
        self.probe = probe
        self.artifact = EVIDENCE / probe
        if self.artifact.exists():
            shutil.rmtree(str(self.artifact))
        self.artifact.mkdir(parents=True)
        self.temp = Path(tempfile.mkdtemp(prefix=".tmp-%s-" % probe, dir=str(EVIDENCE)))
        self.home = self.temp / "home"
        self.agent = self.temp / "agent"
        self.sessions = self.temp / "sessions"
        self.project = self.temp / "project"
        self.child_project = self.temp / "child-project"
        for directory in [self.home, self.agent, self.sessions, self.project, self.child_project]:
            directory.mkdir(parents=True)
        self.trace = self.temp / "trace.jsonl"
        self.trace.write_text("", encoding="utf-8")
        self.commands = []
        self.original_home = Path(os.path.expanduser("~"))
        assert self.home != self.original_home
        assert str(self.agent).startswith(str(self.temp) + os.sep)
        assert str(self.sessions).startswith(str(self.temp) + os.sep)
        (self.project / "fixture.txt").write_text("PARENT_FIXTURE\n", encoding="utf-8")
        (self.child_project / "child-fixture.txt").write_text("CHILD_READ_TOKEN\n", encoding="utf-8")

    def env(self):
        # Deliberately whitelist ordinary process variables. Provider credentials,
        # user model defaults, MCP configuration, and home paths are not inherited.
        env = {}
        for key in ["PATH", "LANG", "LC_ALL", "TERM", "TMPDIR", "SYSTEMD_COLORS"]:
            if key in os.environ:
                env[key] = os.environ[key]
        env.update({
            "HOME": str(self.home),
            "XDG_CONFIG_HOME": str(self.home / ".config"),
            "XDG_CACHE_HOME": str(self.home / ".cache"),
            "XDG_DATA_HOME": str(self.home / ".local" / "share"),
            "PI_CODING_AGENT_DIR": str(self.agent),
            "PI_CODING_AGENT_SESSION_DIR": str(self.sessions),
            "PI_OFFLINE": "1",
            "PI_SKIP_VERSION_CHECK": "1",
            "NO_COLOR": "1",
            "PWF_PROBE_TRACE": str(self.trace),
            "PWF_PROBE_ARTIFACTS": str(self.artifact),
            "PWF_PROVIDER_EXTENSION": str(PROVIDER),
            "PWF_CAPABILITY_EXTENSION": str(CAPABILITY),
            "PWF_CHILD_CWD": str(self.child_project),
            "PWF_CHILD_READ_FILE": str(self.child_project / "child-fixture.txt"),
            "PWF_BLOCK_FILE": str(self.temp / "blocked-file"),
            "PWF_BG_FILE": str(self.temp / "background-file"),
            "PWF_TIMEOUT_FILE": str(self.temp / "timeout-child-file"),
        })
        return env

    def base_args(self, mode, tools="bash,read,probe_ui,probe_spawn,probe_question", model="pwf-scripted/scripted-a", thinking="low", session_suffix=None, extensions=None, extra_args=None, discover_extensions=False):
        extension_paths = [PROVIDER, CAPABILITY] if extensions is None else extensions
        args = ["pi"]
        if mode == "print":
            args.append("-p")
        else:
            args.extend(["--mode", mode])
        args.extend([
            "--agent-dir", str(self.agent),
            "--session-dir", str(self.sessions),
            "--session-id", "pwf-%s%s" % (self.probe.lower(), "-" + session_suffix if session_suffix else ""),
        ])
        if not discover_extensions:
            args.append("--no-extensions")
        args.extend([
            "--no-skills", "--no-prompt-templates", "--no-themes", "--no-context-files", "--no-mcp",
            "--offline", "--model", model, "--thinking", thinking,
            "--tools", tools,
        ])
        for extension in extension_paths:
            args.extend(["-e", str(extension)])
        if extra_args:
            args.extend(str(item) for item in extra_args)
        return args

    def run_json(self, prompt, name="parent", extra_env=None, timeout=35, mode="json",
                 extensions=None, drop_env=None, extra_args=None,
                 tools="bash,read,probe_ui,probe_spawn,probe_question", discover_extensions=False):
        args = self.base_args(mode, tools=tools, session_suffix=name,
                              extensions=extensions, extra_args=extra_args,
                              discover_extensions=discover_extensions) + [prompt]
        env = self.env()
        if extra_env:
            env.update(extra_env)
        for key in drop_env or []:
            env.pop(key, None)
        started = time.monotonic()
        try:
            completed = subprocess.run(
                args, cwd=str(self.project), env=env,
                stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                timeout=timeout, check=False,
            )
            outcome = {
                "args": args, "returncode": completed.returncode,
                "elapsedSeconds": round(time.monotonic() - started, 3),
            }
            stdout = completed.stdout
            stderr = completed.stderr
        except subprocess.TimeoutExpired as error:
            outcome = {"args": args, "returncode": None, "timedOut": True,
                       "elapsedSeconds": round(time.monotonic() - started, 3)}
            stdout = error.stdout or b""
            stderr = error.stderr or b""
        (self.artifact / (name + ".jsonl")).write_bytes(stdout)
        (self.artifact / (name + ".stderr")).write_bytes(stderr)
        if mode == "print":
            outcome["jsonlValid"] = None
            outcome["events"] = []
        else:
            outcome["jsonlValid"] = True
            try:
                outcome["events"] = read_jsonl(self.artifact / (name + ".jsonl"))
            except AssertionError:
                outcome["jsonlValid"] = False
                outcome["events"] = []
        self.commands.append({key: value for key, value in outcome.items() if key != "events"})
        return outcome

    def rpc(self, name="rpc", extra_env=None, session_suffix=None, extensions=None,
            drop_env=None, extra_args=None,
            tools="bash,read,probe_ui,probe_spawn,probe_question", discover_extensions=False):
        return RpcSession(self, name, extra_env=extra_env, session_suffix=session_suffix,
                          extensions=extensions, drop_env=drop_env,
                          extra_args=extra_args, tools=tools,
                          discover_extensions=discover_extensions)

    def traces(self, kind=None):
        records = read_jsonl(self.trace)
        if kind is not None:
            return [record for record in records if record.get("kind") == kind]
        return records

    def finish(self):
        if self.trace.exists():
            shutil.copy2(str(self.trace), str(self.artifact / "trace.jsonl"))
        if self.sessions.exists():
            shutil.copytree(str(self.sessions), str(self.artifact / "sessions"))
        manifest = []
        for path in sorted(self.temp.rglob("*")):
            if path.is_file():
                manifest.append({
                    "path": str(path.relative_to(self.temp)),
                    "bytes": path.stat().st_size,
                    "sha256": sha256(path),
                })
        isolation = {
            "temporaryHomeWas": str(self.home),
            "temporaryAgentDirWas": str(self.agent),
            "temporarySessionDirWas": str(self.sessions),
            "realHomeNotUsed": str(self.original_home) not in [str(self.home), str(self.agent), str(self.sessions)],
            "environmentWhitelist": sorted(self.env().keys()),
            "filesBeforeCleanup": manifest,
            "commands": self.commands,
        }
        dump_json(self.artifact / "isolation.json", isolation)
        shutil.rmtree(str(self.temp))


class RpcSession:
    def __init__(self, harness, name, extra_env=None, session_suffix=None, extensions=None,
                 drop_env=None, extra_args=None,
                 tools="bash,read,probe_ui,probe_spawn,probe_question", discover_extensions=False):
        self.harness = harness
        self.name = name
        self.records = []
        self.counter = 0
        self.stderr_path = harness.artifact / (name + ".stderr")
        self.stderr_handle = self.stderr_path.open("wb")
        self.args = harness.base_args("rpc", session_suffix=session_suffix or name,
                                      extensions=extensions, extra_args=extra_args,
                                      tools=tools, discover_extensions=discover_extensions)
        env = harness.env()
        if extra_env:
            for key, value in extra_env.items():
                if value is None:
                    env.pop(key, None)
                else:
                    env[key] = value
        for key in drop_env or []:
            env.pop(key, None)
        self.process = subprocess.Popen(
            self.args, cwd=str(harness.project), env=env,
            stdin=subprocess.PIPE, stdout=subprocess.PIPE,
            stderr=self.stderr_handle,
        )
        harness.commands.append({"args": self.args, "mode": "rpc"})

    def _send(self, record):
        self.process.stdin.write(json.dumps(record, separators=(",", ":")).encode("utf-8") + b"\n")
        self.process.stdin.flush()

    def _read(self):
        line = self.process.stdout.readline()
        if not line:
            raise AssertionError("RPC stdout closed; stderr=%s" % self.stderr_path.read_text(encoding="utf-8", errors="replace"))
        record = json.loads(line.decode("utf-8"))
        self.records.append(record)
        if record.get("type") == "extension_ui_request":
            method = record.get("method")
            response = {"type": "extension_ui_response", "id": record["id"]}
            if method == "select":
                response["value"] = "Beta"
            elif method in ["input", "editor"]:
                response["value"] = "P10_FREE_FORM"
            elif method == "confirm":
                response["confirmed"] = True
            else:
                return record
            self._send(response)
        return record

    def call(self, command):
        self.counter += 1
        request_id = "%s-%d" % (self.name, self.counter)
        command = dict(command)
        command["id"] = request_id
        self._send(command)
        while True:
            record = self._read()
            if record.get("type") == "response" and record.get("id") == request_id:
                return record

    def prompt(self, message):
        response = self.call({"type": "prompt", "message": message})
        disposition = response.get("data", {}).get("disposition")
        if response.get("success") and disposition != "handled":
            while True:
                record = self._read()
                if record.get("type") == "agent_settled":
                    break
        return response

    def close(self):
        self.process.stdin.close()
        try:
            code = self.process.wait(timeout=8)
        except subprocess.TimeoutExpired:
            self.process.terminate()
            code = self.process.wait(timeout=5)
        remainder = self.process.stdout.read()
        if remainder:
            for line in remainder.splitlines():
                if line:
                    self.records.append(json.loads(line.decode("utf-8")))
        self.process.stdout.close()
        self.stderr_handle.close()
        with (self.harness.artifact / (self.name + ".jsonl")).open("w", encoding="utf-8") as handle:
            for record in self.records:
                handle.write(json.dumps(record, separators=(",", ":")) + "\n")
        self.harness.commands[-1]["returncode"] = code
        return code


class Result:
    def __init__(self, probe, title):
        self.probe = probe
        self.title = title
        self.facts = []

    def fact(self, fact_id, status, summary, evidence, measured=True):
        assert status in ["PASS", "FAIL", "UNAVAILABLE"]
        self.facts.append({
            "id": fact_id, "probe": self.probe, "status": status,
            "summary": summary, "evidence": evidence,
            "class": "MEASURED" if measured else "DOCUMENTED",
        })

    def check(self, fact_id, condition, summary, evidence, failure_detail=None):
        self.fact(fact_id, "PASS" if condition else "FAIL", summary if condition else (failure_detail or "Check failed: " + summary), evidence)

    @property
    def status(self):
        if any(fact["status"] == "FAIL" for fact in self.facts):
            return "FAIL"
        if self.facts and all(fact["status"] == "UNAVAILABLE" for fact in self.facts):
            return "UNAVAILABLE"
        return "PASS"

    def write(self):
        path = EVIDENCE / self.probe / "result.json"
        dump_json(path, {
            "probe": self.probe, "title": self.title, "status": self.status,
            "timestamp": utc_now(), "piVersion": pi_version(), "facts": self.facts,
        })
        return self.status


_VERSION = None


def pi_version():
    global _VERSION
    if _VERSION is None:
        # Version discovery is also isolated; no user configuration is consulted.
        with tempfile.TemporaryDirectory(prefix="pwf-version-") as temp:
            env = {"PATH": os.environ.get("PATH", ""), "HOME": temp,
                   "PI_CODING_AGENT_DIR": str(Path(temp) / "agent"), "PI_OFFLINE": "1"}
            completed = subprocess.run(["pi", "--version"], env=env, stdout=subprocess.PIPE,
                                       stderr=subprocess.PIPE, timeout=10, check=False)
            _VERSION = completed.stdout.decode("utf-8").strip() or "unknown"
    return _VERSION


def events_named(run, name):
    return [event for event in run["events"] if event.get("type") == name]


def assistant_messages(run):
    return [event["message"] for event in run["events"]
            if event.get("type") == "message_end" and event.get("message", {}).get("role") == "assistant"]


def probe_p00(h):
    result = Result("P00", "Isolation and deterministic harness")
    run = h.run_json("P00_ENV")
    starts = h.traces("session_start")
    requests = h.traces("request")
    isolated = bool(starts and starts[0].get("home") == str(h.home)
                    and starts[0].get("agentDir") == str(h.agent)
                    and starts[0].get("sessionDir") == str(h.sessions))
    result.check("P00.ISOLATION", isolated and run["returncode"] == 0,
                 "Pi runs with temporary HOME, agent, and session paths.", "P00/isolation.json; P00/trace.jsonl")
    result.check("P00.STUB", bool(requests and "P00_ENV" in json.dumps(requests[0]["messages"])
                                    and any(text_of(m) == "P00_OK" for m in assistant_messages(run))),
                 "A no-network scripted provider drives the real Pi agent loop.", "P00/parent.jsonl; P00/trace.jsonl")
    negative = h.run_json("UNRECOGNIZED_NEGATIVE_CONTROL", "negative-control")
    result.check("P00.NEGATIVE_CONTROL", any(text_of(m) == "UNSCRIPTED:UNRECOGNIZED_NEGATIVE_CONTROL" for m in assistant_messages(negative)),
                 "An unrecognized prompt produces UNSCRIPTED rather than a false positive.", "P00/negative-control.jsonl")
    return result


def probe_p01(h):
    result = Result("P01", "Raw input interception")
    peer = "[agent-msg from=probe depth=1] P01_RAW_PEER exact-envelope"
    run = h.run_json(peer)
    inputs = h.traces("input")
    requests = h.traces("request")
    result.check("P01.RAW", bool(inputs and inputs[0].get("text") == peer and inputs[0].get("eventSource") == "interactive"),
                 "input sees the exact raw peer envelope; an initial CLI prompt has source interactive even in JSON mode.", "P01/trace.jsonl")
    transformed = bool(requests and "P01_TRANSFORMED " + peer in json.dumps(requests[0]["messages"]))
    result.check("P01.TRANSFORM", transformed and any("P01_TRANSFORMED" in text_of(m) for m in assistant_messages(run)),
                 "input transform changes the text delivered to the model.", "P01/parent.jsonl; P01/trace.jsonl")
    result.check("P01.FIELDS", bool(inputs and {"text", "source", "streamingBehavior", "imageCount"}.issubset(inputs[0])),
                 "Measured input fields: text, source, streamingBehavior, and images.", "P01/trace.jsonl")
    return result


def probe_p02(h):
    result = Result("P02", "Run-start context and persistence")
    rpc = h.rpc(name="rpc-initial", session_suffix="shared")
    try:
        rpc.prompt("P02_FIRST")
        entries_one = rpc.call({"type": "get_entries"})
        rpc.prompt("P02_SECOND")
        entries_two = rpc.call({"type": "get_entries"})
        code = rpc.close()
    finally:
        if rpc.process.poll() is None:
            rpc.close()
    resumed = h.rpc(name="rpc-resumed", session_suffix="shared")
    try:
        resumed_entries = resumed.call({"type": "get_entries"})
        resume_code = resumed.close()
    finally:
        if resumed.process.poll() is None:
            resumed.close()
    requests = h.traces("request")
    prompts = [record.get("systemPrompt", "") for record in requests]
    serialized = json.dumps([record.get("messages") for record in requests])
    result.check("P02.SECTION", len(prompts) >= 2 and "P02_SECTION_1" in prompts[0] and "P02_SECTION_2" in prompts[1],
                 "before_agent_start mutates a named system section on current and later runs.", "P02/trace.jsonl")
    result.check("P02.MESSAGE", "P02_CONTEXT_MESSAGE_1" in serialized and "P02_CONTEXT_MESSAGE_2" in serialized,
                 "A before_agent_start custom message reaches model context.", "P02/trace.jsonl")
    custom_entries = [entry for response in [entries_one, entries_two]
                      for entry in response.get("data", {}).get("entries", [])
                      if entry.get("type") == "custom" and entry.get("customType") == "pwf-probe-entry"]
    persisted_after_restart = [entry for entry in resumed_entries.get("data", {}).get("entries", [])
                               if entry.get("type") == "custom" and entry.get("customType") == "pwf-probe-entry"]
    result.check("P02.APPEND_ENTRY", code == 0 and resume_code == 0 and len(custom_entries) >= 2
                 and len(persisted_after_restart) >= 2 and "P02_STATE_ONLY" not in serialized,
                 "appendEntry survives a process restart in the isolated session and stays outside model context.", "P02/rpc-initial.jsonl; P02/rpc-resumed.jsonl; P02/trace.jsonl")
    return result


def probe_p03(h):
    result = Result("P03", "Display and custom delivery")
    rpc = h.rpc()
    try:
        rpc.prompt("P03_UI")
        entries = rpc.call({"type": "get_entries"})
        code = rpc.close()
    finally:
        if rpc.process.poll() is None:
            rpc.close()
    requests = [record for record in rpc.records if record.get("type") == "extension_ui_request"]
    methods = {record.get("method") for record in requests}
    result.check("P03.RPC_WIDGET", {"setStatus", "setWidget", "notify"}.issubset(methods),
                 "RPC emits status, string-widget, and notification delivery records.", "P03/rpc.jsonl")
    result.check("P03.WIDGET_LINES", any(record.get("method") == "setWidget" and record.get("widgetLines") == ["P03_WIDGET_ONE", "P03_WIDGET_TWO"] for record in requests),
                 "The exact work-list-shaped widget lines survive RPC delivery.", "P03/rpc.jsonl")
    entry_values = entries.get("data", {}).get("entries", [])
    has_entry = any(entry.get("type") == "custom" and entry.get("data", {}).get("token") == "P03_ENTRY_ONLY" for entry in entry_values)
    has_message = any(entry.get("type") == "custom_message" and entry.get("content") == "P03_MODEL_MESSAGE" for entry in entry_values)
    model_saw = "P03_MODEL_MESSAGE" in json.dumps([record.get("messages") for record in h.traces("request")])
    entry_hidden = "P03_ENTRY_ONLY" not in json.dumps([record.get("messages") for record in h.traces("request")])
    result.check("P03.CUSTOM_CHANNELS", code == 0 and has_entry and has_message and model_saw and entry_hidden,
                 "Custom entries persist outside model context; custom messages persist and reach later model context.", "P03/rpc.jsonl; P03/trace.jsonl")
    result.fact("P03.TUI_RENDER", "UNAVAILABLE", "This run measures RPC delivery, not pixel-level TUI renderer output.", "P03/rpc.jsonl")
    return result


def probe_p04(h):
    result = Result("P04", "Tool mutation, blocking, holding, and result patching")
    mutate = h.run_json("P04_MUTATE", "mutate")
    mutated = h.traces("tool_mutated")
    mutate_requests = [r for r in h.traces("request") if any("P04_MUTATE" in text_of(m) for m in r.get("messages", []))]
    result.check("P04.MUTATE", bool(mutated and mutated[0].get("input", {}).get("command") == "printf MUTATED"
                                    and mutate_requests and "MUTATED\\nRESULT_PATCH" in json.dumps(mutate_requests[-1]["messages"])),
                 "tool_call mutates actual bash input and tool_result patches model-facing content.", "P04/mutate.jsonl; P04/trace.jsonl")

    block = h.run_json("P04_BLOCK", "block")
    blocked = h.traces("tool_blocked")
    block_ends = [event for event in events_named(block, "tool_execution_end") if event.get("toolName") == "bash"]
    result.check("P04.BLOCK", bool(blocked and block_ends and block_ends[-1].get("isError") and not Path(h.env()["PWF_BLOCK_FILE"]).exists()),
                 "A blocked bash call does not execute and yields a finalized error result.", "P04/block.jsonl; P04/trace.jsonl")

    hold = h.run_json("P04_HOLD", "hold")
    holds = h.traces("tool_held")
    hold_ends = [event for event in events_named(hold, "tool_execution_end") if event.get("toolName") == "bash"]
    result.check("P04.HOLD", bool(holds and holds[0].get("elapsedMs", 0) >= 140 and hold_ends
                                  and "HOLD_OK" in json.dumps(hold_ends[-1].get("result"))),
                 "An awaited tool_call holds execution for a measured short fixture delay.", "P04/hold.jsonl; P04/trace.jsonl")
    return result


def probe_p05(h):
    result = Result("P05", "Turn and settle continuation")
    turn = h.run_json("P05_TURN", "turn")
    turn_requests = [r for r in h.traces("request") if "P05_TURN" in json.dumps(r.get("messages", [])) or "P05_TURN_CONTINUATION" in json.dumps(r.get("messages", []))]
    turn_assistants = assistant_messages(turn)
    result.check("P05.TURN_END", len(turn_assistants) == 2 and any("P05_TURN_CONTINUATION" in json.dumps(r.get("messages")) for r in turn_requests)
                 and any("CUSTOM_SEEN:P05_TURN_CONTINUATION" in text_of(m) for m in turn_assistants),
                 "turn_end adds one custom user-role continuation; the next model request sees it exactly once.", "P05/turn.jsonl; P05/trace.jsonl")

    settle = h.run_json("P05_SETTLE", "settle")
    settle_assistants = assistant_messages(settle)
    settle_boundary = h.traces("agent_before_settle")
    result.check("P05.BEFORE_SETTLE", len(settle_assistants) == 2 and bool(settle_boundary)
                 and any("CUSTOM_SEEN:P05_SETTLE_CONTINUATION" in text_of(m) for m in settle_assistants),
                 "agent_before_settle is an actionable final boundary and its continuation reaches the model.", "P05/settle.jsonl; P05/trace.jsonl")
    result.check("P05.LOOP_GUARD", len(events_named(settle, "agent_settled")) == 1 and len(h.traces("agent_settled")) == 2,
                 "One-shot guards prevent unbounded probe continuation and preserve final settled delivery.", "P05/turn.jsonl; P05/settle.jsonl; P05/trace.jsonl")
    return result


def probe_p06(h):
    result = Result("P06", "Child JSON runtime")
    run = h.run_json("P06_SPAWN", extra_env={"PWF_SPAWN_KIND": "P06"})
    child_path = h.artifact / "child-P06.jsonl"
    child_events = read_jsonl(child_path) if child_path.exists() else []
    header = next((event for event in child_events if event.get("type") == "session"), None)
    assistants = [event["message"] for event in child_events if event.get("type") == "message_end" and event.get("message", {}).get("role") == "assistant"]
    completes = [record for record in h.traces("child_complete") if record.get("childProbe") == "P06"]
    result.check("P06.SPAWN", run["returncode"] == 0 and bool(completes and completes[0].get("code") == 0),
                 "A probe tool spawns a real one-shot Pi child with JSONL output.", "P06/parent.jsonl; P06/child-P06.jsonl")
    transcript = list(h.sessions.glob("*pwf-child-p06.jsonl"))
    result.check("P06.SESSION", bool(header and header.get("id") and h.traces("child_spawn") and transcript),
                 "The child JSON header supplies its session ID and its JSONL transcript is readable in isolated session storage.", "P06/child-P06.jsonl; P06/sessions/; P06/trace.jsonl")
    result.check("P06.FINAL", any("CHILD_OK" in text_of(message) for message in assistants),
                 "Authoritative child message_end records provide final text and lifecycle evidence.", "P06/child-P06.jsonl")
    result.check("P06.NESTED_INERT", any(record.get("kind") == "nested_before_agent_start_skipped" for record in h.traces()),
                 "An inherited child marker makes the probe extension skip parent-only run hooks.", "P06/trace.jsonl")
    return result


def probe_p07(h):
    result = Result("P07", "Model/thinking inheritance and child tool scoping")
    rpc = h.rpc(extra_env={"PWF_SPAWN_KIND": "P07"})
    try:
        rpc.call({"type": "set_model", "provider": "pwf-scripted", "modelId": "scripted-b"})
        thinking = rpc.call({"type": "set_thinking_level", "level": "high"})
        rpc.prompt("P07_SPAWN")
        code = rpc.close()
    finally:
        if rpc.process.poll() is None:
            rpc.close()
    child_path = h.artifact / "child-P07.jsonl"
    child_events = read_jsonl(child_path) if child_path.exists() else []
    requests = h.traces("request")
    child_requests = [r for r in requests if r.get("model") == "pwf-scripted/scripted-b"]
    result.check("P07.INHERIT", thinking.get("success") is True and bool(child_requests)
                 and all(r.get("thinking") == "high" for r in child_requests),
                 "A spawn fixture reads current ctx.model/ctx.thinkingLevel and passes both explicitly to its child.", "P07/trace.jsonl")
    child_assistants = [event["message"] for event in child_events
                        if event.get("type") == "message_end" and event.get("message", {}).get("role") == "assistant"]
    result.check("P07.CHILD_MODEL", bool(child_assistants) and all(message.get("model") == "scripted-b" and message.get("thinkingLevel") == "high" for message in child_assistants)
                 and any("FINAL_TOOL_RESULT" in text_of(message) for message in child_assistants),
                 "Every child assistant record names the parent's changed scripted-b/high selection; the restricted child finishes through JSON records.", "P07/child-P07.jsonl")
    read_ok = "CHILD_READ_TOKEN" in json.dumps(child_events)
    bash_ends = [event for event in child_events if event.get("type") == "tool_execution_end" and event.get("toolName") == "bash"]
    result.check("P07.TOOL_SCOPE", read_ok and bool(bash_ends) and all(event.get("isError") for event in bash_ends),
                 "The child can read its allowed fixture while a scripted bash attempt fails as unavailable.", "P07/child-P07.jsonl")
    result.check("P07.SESSION_SCOPE", code == 0 and bool(h.traces("child_spawn")),
                 "Child invocation remains in the same isolated agent/session roots.", "P07/isolation.json; P07/trace.jsonl")
    return result


def probe_p08(h):
    result = Result("P08", "Step counting and cap mechanism")
    help_args = ["pi", "--agent-dir", str(h.agent), "--no-extensions", "--offline", "--help"]
    help_run = subprocess.run(help_args, cwd=str(h.project), env=h.env(), stdout=subprocess.PIPE,
                              stderr=subprocess.PIPE, timeout=10, check=False)
    help_text = help_run.stdout.decode("utf-8", errors="replace")
    (h.artifact / "cli-help.txt").write_bytes(help_run.stdout)
    (h.artifact / "cli-help.stderr").write_bytes(help_run.stderr)
    h.commands.append({"args": help_args, "returncode": help_run.returncode})
    run = h.run_json("P08_STEPS")
    counts = h.traces("step_count")
    aborts = h.traces("step_abort")
    settled = events_named(run, "agent_settled")
    result.check("P08.COUNT", [record.get("count") for record in counts] == [1, 2, 3],
                 "turn_end provides a usable per-response counter in the child extension.", "P08/trace.jsonl")
    result.check("P08.ABORT_FALLBACK", bool(aborts and settled and settled[0].get("aborted") is True),
                 "ctx.abort at the measured third turn stops the fixture run and emits an aborted settled event.", "P08/parent.jsonl; P08/trace.jsonl")
    no_native_option = help_run.returncode == 0 and "--max-steps" not in help_text and "--steps" not in help_text
    result.fact("P08.NATIVE_CAP", "UNAVAILABLE" if no_native_option else "FAIL",
                "Installed CLI help exposes no --steps/--max-steps option; only the measured extension abort fallback is available here." if no_native_option else "A possible native step option appeared; inspect CLI help.",
                "P08/cli-help.txt; P08/parent.jsonl; P08/trace.jsonl")
    return result


def probe_p09(h):
    result = Result("P09", "Bash timeout and detached process behavior")
    timeout_run = h.run_json("P09_TIMEOUT", "timeout")
    timeout_ends = [event for event in events_named(timeout_run, "tool_execution_end") if event.get("toolName") == "bash"]
    result.check("P09.TIMEOUT", bool(timeout_ends and timeout_ends[0].get("isError") and timeout_run["elapsedSeconds"] < 4.5),
                 "bash timeout=1 cancels a five-second fixture and returns an error without waiting for normal completion.", "P09/timeout.jsonl")

    timeout_tree = h.run_json("P09_TIMEOUT_TREE", "timeout-tree")
    time.sleep(2.2)
    timeout_child_file = Path(h.env()["PWF_TIMEOUT_FILE"])
    tree_ends = [event for event in events_named(timeout_tree, "tool_execution_end") if event.get("toolName") == "bash"]
    result.check("P09.TIMEOUT_TREE", bool(tree_ends and tree_ends[0].get("isError") and not timeout_child_file.exists()),
                 "bash timeout also prevents the fixture's waiting descendant from writing its later marker.", "P09/timeout-tree.jsonl")

    background_run = h.run_json("P09_BACKGROUND", "background")
    bg_file = Path(h.env()["PWF_BG_FILE"])
    deadline = time.monotonic() + 3
    while time.monotonic() < deadline and not bg_file.exists():
        time.sleep(0.05)
    ends = [event for event in events_named(background_run, "tool_execution_end") if event.get("toolName") == "bash"]
    output = json.dumps(ends[0].get("result")) if ends else ""
    result.check("P09.BACKGROUND", bg_file.exists() and "child=" in output and "pgid=" not in output,
                 "A shell-background fixture survives foreground return and writes its marker; ps output captures PID/PPID/PGID/SID.", "P09/background.jsonl; P09/isolation.json")
    result.check("P09.PROCESS_FIELDS", "child=" in output and "shell=" in output and "bash" in output,
                 "The fixture records child/shell identity and process-tree fields; the detached subshell comm is bash.", "P09/background.jsonl")
    return result


def probe_p10(h):
    result = Result("P10", "Question UI and headless degradation")
    rpc = h.rpc()
    try:
        rpc.prompt("P10_QUESTION")
        code = rpc.close()
    finally:
        if rpc.process.poll() is None:
            rpc.close()
    ui = [record for record in rpc.records if record.get("type") == "extension_ui_request"]
    question = h.traces("question_result")
    result.check("P10.RPC_DIALOGS", code == 0 and {"select", "input"}.issubset({record.get("method") for record in ui})
                 and bool(question and question[0].get("selected") == "Beta" and question[0].get("input") == "P10_FREE_FORM"),
                 "RPC select/input dialogs round-trip scripted answers to a custom tool.", "P10/rpc.jsonl; P10/trace.jsonl")
    result.check("P10.CUSTOM_DEGRADE", bool(question and question[0].get("custom") is None),
                 "ctx.ui.custom returns undefined in RPC; the tool records that limit instead of blocking.", "P10/trace.jsonl")

    headless = h.run_json("P10_QUESTION", "headless")
    unavailable = h.traces("question_unavailable")
    result.check("P10.HEADLESS", headless["jsonlValid"] and bool(unavailable and unavailable[0].get("mode") == "json"),
                 "JSON mode has no UI and the question fixture returns an explicit UNAVAILABLE result.", "P10/headless.jsonl; P10/trace.jsonl")
    return result


def probe_p12(h):
    result = Result("P12", "Child continuation and step-cap accounting")

    def child_assistants(path):
        events = read_jsonl(path) if path.exists() else []
        messages = [event["message"] for event in events
                    if event.get("type") == "message_end"
                    and event.get("message", {}).get("role") == "assistant"]
        return messages

    def requests_starting_with(prompt):
        found = []
        for record in h.traces("request"):
            messages = record.get("messages", [])
            if any(message.get("role") == "user" and text_of(message) == prompt
                   for message in messages):
                found.append(record)
        return found

    def has_continuation(record):
        return any(text_of(message) == "P12_CHILD_CONTINUATION"
                   for message in record.get("messages", []))

    run = h.run_json("P12_SPAWN", extra_env={
        "PWF_SPAWN_KIND": "P12JSON", "PWF_PROBE_CHILD_CONTINUE": "1",
    })
    child_path = h.artifact / "child-P12JSON.jsonl"
    assistants = child_assistants(child_path)
    completes = [record for record in h.traces("child_complete")
                 if record.get("childProbe") == "P12JSON"]
    child_requests = requests_starting_with("P12_CHILD")
    result.check("P12.CHILD_JSON_CONTINUATION",
                 run["returncode"] == 0 and bool(completes and completes[0].get("code") == 0)
                 and len(assistants) == 2 and len(child_requests) == 2
                 and has_continuation(child_requests[-1])
                 and any("CUSTOM_SEEN:P12_CHILD_CONTINUATION" in text_of(message)
                         for message in assistants),
                 "A JSON-mode child turn_end continuation reaches the next model request and final result.",
                 "P12/result.json; tests/probes/run.py; tests/probes/fixtures/capability-extension.ts; tests/probes/fixtures/scripted-provider.ts")

    rpc = h.rpc(name="child-rpc", extra_env={
        "PI_WORKFORCE_CHILD": "probe", "PI_WORKFORCE_JUROR": "",
        "PI_WORKFORCE_DEPTH": "1", "PWF_PROBE_CHILD_CONTINUE": "1",
    })
    try:
        rpc.prompt("P12_RPC_CHILD")
        code = rpc.close()
    finally:
        if rpc.process.poll() is None:
            rpc.close()
    rpc_assistants = [record["message"] for record in rpc.records
                      if record.get("type") == "message_end"
                      and record.get("message", {}).get("role") == "assistant"]
    settled = [record for record in rpc.records if record.get("type") == "agent_settled"]
    rpc_requests = requests_starting_with("P12_RPC_CHILD")
    result.check("P12.CHILD_RPC_CONTINUATION",
                 code == 0 and bool(settled) and settled[-1].get("aborted") is False
                 and len(rpc_assistants) == 2 and len(rpc_requests) == 2
                 and has_continuation(rpc_requests[-1])
                 and any("CUSTOM_SEEN:P12_CHILD_CONTINUATION" in text_of(message)
                         for message in rpc_assistants),
                 "An RPC-mode child turn_end continuation reaches the model and settles on the final result.",
                 "P12/result.json; tests/probes/run.py; tests/probes/fixtures/capability-extension.ts; tests/probes/fixtures/scripted-provider.ts")

    capped = h.run_json("P12_SPAWN", "cap2", extra_env={
        "PWF_SPAWN_KIND": "P12CAP2", "PWF_PROBE_CHILD_CONTINUE": "1",
        "PWF_PROBE_STEP_CAP": "2",
    })
    cap2_counts = [record.get("count") for record in h.traces("step_count")
                   if record.get("cap") == 2]
    cap2_requests = requests_starting_with("P12_CAP_TWO_CHILD")
    cap2_assistants = child_assistants(h.artifact / "child-P12CAP2.jsonl")
    cap2_caps = [record for record in h.traces("step_cap") if record.get("cap") == 2]
    result.check("P12.STEP_ACCOUNTING",
                 capped["returncode"] == 0 and cap2_counts == [1, 2]
                 and len(cap2_requests) == 2 and has_continuation(cap2_requests[-1])
                 and len(cap2_assistants) == 2 and bool(cap2_caps)
                 and cap2_caps[-1].get("count") == 2 and cap2_caps[-1].get("final") is True
                 and not [record for record in h.traces("step_abort")
                          if record.get("count") == 2 and record.get("cap") == 2],
                 "A continued child counts the continuation turn in turn_end/step accounting; the cap sees step 2.",
                 "P12/result.json; tests/probes/run.py; tests/probes/fixtures/capability-extension.ts; tests/probes/fixtures/scripted-provider.ts")

    capped_one = h.run_json("P12_SPAWN", "cap1", extra_env={
        "PWF_SPAWN_KIND": "P12CAP1", "PWF_PROBE_CHILD_CONTINUE": "1",
        "PWF_PROBE_STEP_CAP": "1",
    })
    cap1_counts = [record.get("count") for record in h.traces("step_count")
                   if record.get("cap") == 1]
    cap1_requests = requests_starting_with("P12_CAP_ONE_CHILD")
    cap1_assistants = child_assistants(h.artifact / "child-P12CAP1.jsonl")
    suppressed = [record for record in h.traces("continuation_suppressed_cap")
                  if record.get("count") == 1]
    result.check("P12.CAP_NO_BYPASS",
                 capped_one["returncode"] == 0 and cap1_counts == [1]
                 and len(cap1_requests) == 1 and not any(has_continuation(record) for record in cap1_requests)
                 and len(cap1_assistants) == 1
                 and "P12_CHILD_FIRST" in text_of(cap1_assistants[0])
                 and bool(suppressed),
                 "When the cap handler runs first and reaches the cap, a continuation check suppresses the extra turn.",
                 "P12/result.json; tests/probes/run.py; tests/probes/fixtures/capability-extension.ts; tests/probes/fixtures/scripted-provider.ts")
    return result


def probe_p13(h):
    result = Result("P13", "H1 hook runtime facts: events, child loading, codemode, continuation, compaction, trust")
    fixture_evidence = "P13/result.json; tests/probes/run.py; tests/probes/fixtures/hook-probe-extension.ts; tests/probes/fixtures/scripted-provider.ts"

    def records(tag, kind=None):
        found = [record for record in h.traces() if record.get("tag") == tag]
        if kind is not None:
            found = [record for record in found if record.get("kind") == kind]
        return found

    def event_run_ok(tag, mode, has_ui):
        starts = records(tag, "session_start")
        inputs = records(tag, "input")
        before = records(tag, "before_agent_start")
        calls = records(tag, "tool_call")
        results = records(tag, "tool_result")
        turns = records(tag, "turn_end")
        settles = records(tag, "agent_before_settle")
        settled = records(tag, "agent_settled")
        shutdowns = records(tag, "session_shutdown")
        bash_call = next((call for call in calls
                          if call.get("toolName") == "bash"
                          and (call.get("input") or {}).get("command") == "printf P13_TOOL_OK"), None)
        bash_result = next((item for item in results
                            if bash_call and item.get("toolCallId") == bash_call.get("toolCallId")), None)
        ok = (bool(starts) and starts[0].get("mode") == mode and starts[0].get("hasUI") is has_ui
              and bool(inputs) and inputs[0].get("text") == "P13_HOOK_EVENTS"
              and bool(before) and before[0].get("messageType") == "user"
              and before[0].get("prompt") == "P13_HOOK_EVENTS"
              and bash_call is not None and not bash_call.get("parentToolCallId")
              and bash_result is not None and bash_result.get("isError") is False
              and "P13_TOOL_OK" in str(bash_result.get("contentText", ""))
              and bool(turns) and bool(settles) and bool(settled) and bool(shutdowns)
              and shutdowns[0].get("reason") is not None)
        counts = {"start": len(starts), "input": len(inputs), "before": len(before),
                  "call": len(calls), "result": len(results), "turn": len(turns),
                  "settle": len(settles), "shutdown": len(shutdowns), "settled": len(settled)}
        return ok, counts

    for mode, mode_tag, has_ui, fact_id in [
        ("json", "hook-json", False, "P13.HOOK_EVENTS_JSON"),
        ("rpc", "hook-rpc", True, "P13.HOOK_EVENTS_RPC"),
        ("print", "hook-print", False, "P13.HOOK_EVENTS_PRINT"),
    ]:
        tag = "p13-" + mode_tag
        if mode == "rpc":
            rpc = h.rpc(name=mode_tag, extensions=[PROVIDER, HOOK_PROBE],
                        extra_env={"PWF_PROBE_RUN": tag}, tools="bash,read")
            try:
                rpc.prompt("P13_HOOK_EVENTS")
                code = rpc.close()
            finally:
                if rpc.process.poll() is None:
                    rpc.close()
            run_ok = code == 0
            assistant_seen = any(
                record.get("type") == "message_end"
                and record.get("message", {}).get("role") == "assistant"
                and "P13_EVENTS_DONE" in text_of(record.get("message"))
                for record in rpc.records)
        else:
            run = h.run_json("P13_HOOK_EVENTS", mode_tag, mode=mode,
                             extensions=[PROVIDER, HOOK_PROBE],
                             extra_env={"PWF_PROBE_RUN": tag}, tools="bash,read")
            run_ok = run["returncode"] == 0
            if mode == "json":
                assistant_seen = any("P13_EVENTS_DONE" in text_of(message)
                                     for message in assistant_messages(run))
            else:
                raw_stdout = (h.artifact / (mode_tag + ".jsonl")).read_text(encoding="utf-8")
                assistant_seen = "P13_EVENTS_DONE" in raw_stdout
        ok, counts = event_run_ok(tag, mode, has_ui)
        result.check(fact_id, run_ok and assistant_seen and ok,
                     "In %s mode, session_start, input, before_agent_start, tool_call, tool_result, turn_end, agent_before_settle, and session_shutdown fire with mode=%s and hasUI=%s." % (mode.upper(), mode, str(has_ui).lower()),
                     fixture_evidence,
                     "Missing or mismatched hook events in %s mode: %s" % (mode, json.dumps(counts, sort_keys=True)))

    for mode, mode_tag, has_ui, fact_id in [
        ("json", "child-json", False, "P13.CHILD_LOAD_JSON"),
        ("rpc", "child-rpc", True, "P13.CHILD_LOAD_RPC"),
        ("print", "child-print", False, "P13.CHILD_LOAD_PRINT"),
    ]:
        tag = "p13-" + mode_tag
        child_env = {
            "PWF_PROBE_RUN": tag,
            "PI_WORKFORCE_CHILD": "probe",
            "PI_WORKFORCE_DEPTH": "1",
            "PI_WORKFORCE_GATE": "off",
            "PI_WORKFORCE_JURY": "off",
            "PI_WORKFORCE_BG": "off",
            "PI_WORKFORCE_LOOP": "off",
        }
        extensions = [PROVIDER, WORKFORCE, HOOK_PROBE]
        if mode == "rpc":
            rpc = h.rpc(name=mode_tag, extensions=extensions, extra_env=child_env,
                        drop_env=["PWF_PROVIDER_EXTENSION"], tools="bash,read")
            try:
                rpc.prompt("P13_HOOK_EVENTS")
                code = rpc.close()
            finally:
                if rpc.process.poll() is None:
                    rpc.close()
            run_ok = code == 0
        else:
            run = h.run_json("P13_HOOK_EVENTS", mode_tag, mode=mode,
                             extensions=extensions, extra_env=child_env,
                             drop_env=["PWF_PROVIDER_EXTENSION"], tools="bash,read")
            run_ok = run["returncode"] == 0
        starts = records(tag, "session_start")
        start = starts[0] if starts else {}
        event_ok, counts = event_run_ok(tag, mode, has_ui)
        extension_loaded = (bool(start) and start.get("nested") is True
                            and start.get("providerExtensionEnvPresent") is False
                            and start.get("workforceExtensionEnvPresent") is True)
        result.check(fact_id, run_ok and event_ok and extension_loaded,
                     "A child-like %s-mode run with PWF_PROVIDER_EXTENSION unset loads explicit -e extensions (workforce plugin and probe) and fires hook events with mode=%s and hasUI=%s." % (mode.upper(), mode, str(has_ui).lower()),
                     fixture_evidence,
                     "Child extension loading or hook events failed in %s mode: %s" % (mode, json.dumps(counts, sort_keys=True)))

    codemode_tag = "p13-codemode"
    codemode_run = h.run_json("P13_CODEMODE", "codemode",
                              extensions=[PROVIDER, HOOK_PROBE, "builtin:codemode"],
                              extra_env={"PWF_PROBE_RUN": codemode_tag},
                              tools="codemode,bash,read,edit,write")
    codemode_calls = records(codemode_tag, "tool_call")
    codemode_results = records(codemode_tag, "tool_result")
    outer_call = next((call for call in codemode_calls if call.get("toolName") == "codemode"), None)
    outer_id = outer_call.get("toolCallId") if outer_call else None
    inner_calls = [call for call in codemode_calls
                   if call.get("toolName") != "codemode"
                   and outer_id and call.get("parentToolCallId") == outer_id]
    inner_results = [item for item in codemode_results
                     if item.get("toolName") != "codemode"
                     and outer_id and item.get("parentToolCallId") == outer_id]
    expected_inner = {}
    for call in inner_calls:
        expected_inner.setdefault(call.get("toolName"), []).append(call)
    def inner_input(tool, predicate):
        return any(predicate(call.get("input") or {}) for call in expected_inner.get(tool, []))
    inner_ids = {call.get("toolCallId") for call in inner_calls}
    result_ids = {item.get("toolCallId") for item in inner_results}
    edit_payloads = [call.get("input") or {} for call in expected_inner.get("edit", [])]
    nested_ok = (outer_call is not None
                 and isinstance((outer_call.get("input") or {}).get("code"), str)
                 and inner_input("write", lambda data: data.get("path") == "p13-codemode.txt" and data.get("content") == "P13_WRITE")
                 and any(data.get("path") == "p13-codemode.txt"
                         and data.get("edits") == [{"oldText": "P13_WRITE", "newText": "P13_EDITED"}]
                         for data in edit_payloads)
                 and inner_input("read", lambda data: data.get("path") == "p13-codemode.txt")
                 and inner_input("bash", lambda data: data.get("command") == "printf CODEMODE_BASH_OUT")
                 and all(str(call.get("toolCallId", "")).startswith(str(call.get("parentToolCallId")) + "/")
                         for call in inner_calls)
                 and inner_ids and inner_ids.issubset(result_ids)
                 and all(item.get("isError") is False for item in inner_results))
    final_ok = any("CODEMODE_EDITED" in json.dumps(event) or "CODEMODE_BASH_OUT" in json.dumps(event)
                   for event in codemode_run["events"])
    result.check("P13.CODEMODE_NESTED", codemode_run["returncode"] == 0 and nested_ok and final_ok,
                 "Codemode inner ctx.executeTool calls emit tool_call and tool_result with parentToolCallId and <parent id>/<n> ids and input payloads for write, edit (normalized edits array), read, and bash.",
                 fixture_evidence,
                 "Codemode nested tool_call/tool_result events were not measured with the expected ids and payloads (outer=%s, innerCalls=%d, innerResults=%d)." % (bool(outer_call), len(inner_calls), len(inner_results)))

    def continuation_run(tag, mode_tag, cap, extra_env=None, expected_nested=None, drop_env=None):
        env = {"PWF_PROBE_RUN": tag, "PWF_PROBE_CONTINUE_MODE": "turn",
               "PWF_PROBE_CONTINUE_CAP": str(cap), "PWF_PROBE_CONTINUE_DELAY": "1"}
        if extra_env:
            env.update(extra_env)
        run = h.run_json("P13_CONTINUE_START", mode_tag, extensions=[PROVIDER, HOOK_PROBE],
                         extra_env=env, drop_env=drop_env, tools="bash,read")
        turns = records(tag, "turn_end")
        decisions = records(tag, "continue_decision")
        settled = records(tag, "agent_settled")
        requests = records(tag, "request")
        starts = records(tag, "session_start")
        texts = [turn.get("text") for turn in turns]
        expected = ["P13_TURN_%d" % number for number in range(1, cap + 2)]
        ok = (run["returncode"] == 0 and texts == expected
              and [item.get("count") for item in decisions] == list(range(1, cap + 2))
              and [item.get("willContinue") for item in decisions] == [True] * cap + [False]
              and all(item.get("maxActive") == 1 for item in decisions)
              and all(turn.get("maxActive") == 1 for turn in turns)
              and len(settled) == 1 and settled[0].get("aborted") is False
              and len(requests) == cap + 1)
        if expected_nested is not None:
            ok = ok and bool(starts) and starts[0].get("nested") is expected_nested
        detail = {"turns": len(turns), "decisions": len(decisions),
                  "requests": len(requests), "settled": len(settled)}
        return ok, detail

    main_ok, main_detail = continuation_run("p13-cont-main", "cont-main", 8, expected_nested=False)
    result.check("P13.CONTINUE_REPEAT_MAIN", main_ok,
                 "turn_end continue can repeat: 8 consecutive forced continuations produced 9 main-session turns and requests, no overlapping handler invocations, then settled when stopped.",
                 fixture_evidence,
                 "Main turn_end repeat continuation failed: %s" % json.dumps(main_detail, sort_keys=True))

    child_ok, child_detail = continuation_run(
        "p13-cont-child", "cont-child", 8,
        extra_env={"PI_WORKFORCE_CHILD": "probe", "PI_WORKFORCE_DEPTH": "1"},
        expected_nested=True, drop_env=["PWF_PROVIDER_EXTENSION"])
    result.check("P13.CONTINUE_REPEAT_CHILD", child_ok,
                 "turn_end continue repeats in a child-like run: 8 consecutive forced continuations produced 9 turns and requests, no overlapping handler invocations, then settled when stopped.",
                 fixture_evidence,
                 "Child turn_end repeat continuation failed: %s" % json.dumps(child_detail, sort_keys=True))

    settle_tag = "p13-cont-settle"
    settle_run = h.run_json("P13_SETTLE_CONTINUE_START", "cont-settle",
                            extensions=[PROVIDER, HOOK_PROBE],
                            extra_env={"PWF_PROBE_RUN": settle_tag,
                                       "PWF_PROBE_CONTINUE_MODE": "settle",
                                       "PWF_PROBE_CONTINUE_CAP": "3"},
                            tools="bash,read")
    settle_turns = records(settle_tag, "turn_end")
    settle_decisions = [item for item in records(settle_tag, "continue_decision")
                        if item.get("boundary") == "agent_before_settle"]
    settle_requests = records(settle_tag, "request")
    settle_settled = records(settle_tag, "agent_settled")
    settle_texts = [turn.get("text") for turn in settle_turns]
    settle_ok = (settle_run["returncode"] == 0
                 and settle_texts == ["P13_SETTLE_%d" % number for number in range(1, 5)]
                 and [item.get("count") for item in settle_decisions] == [1, 2, 3, 4]
                 and [item.get("willContinue") for item in settle_decisions] == [True, True, True, False]
                 and all(item.get("maxActive") == 1 for item in settle_decisions)
                 and len(settle_requests) == 4
                 and len(settle_settled) == 1 and settle_settled[0].get("aborted") is False)
    result.check("P13.CONTINUE_REPEAT_SETTLE", settle_ok,
                 "agent_before_settle continuation also repeats: 3 forced continuations produced 4 turns and requests, no overlapping handler invocations, then settled when stopped.",
                 fixture_evidence,
                 "agent_before_settle repeat continuation failed: turns=%d decisions=%d requests=%d" % (len(settle_turns), len(settle_decisions), len(settle_requests)))

    continuation_records = [
        record for record in h.traces()
        if record.get("kind") in ("turn_end", "agent_before_settle")
        and str(record.get("tag", "")).startswith("p13-cont-")
    ]
    continuation_keys = set()
    for record in continuation_records:
        continuation_keys.update(record.get("eventKeys") or [])
    no_host_stop_field = (bool(continuation_records)
                          and not any("stop_hook" in key.lower() or "continuation" in key.lower()
                                      for key in continuation_keys)
                          and all(record.get("hasStopHookActiveField") is False
                                  for record in continuation_records))
    main_counts = [item.get("count") for item in records("p13-cont-main", "continue_decision")]
    result.check("P13.STOP_FIELDS", no_host_stop_field and main_counts == list(range(1, 10)),
                 "turn_end and agent_before_settle carry no host stop_hook_active or continuation-attempt field; extension-side counting observed 1..9 and supplied the stop_hook_active accounting.",
                 fixture_evidence,
                 "Turn/settle event keys unexpectedly include stop/continuation accounting or extension counting failed.")

    (h.agent / "settings.json").write_text(
        json.dumps({"compaction": {"keepRecentTokens": 1, "reserveTokens": 1}}) + "\n",
        encoding="utf-8")

    compact_tag = "p13-compact"
    compact_rpc = h.rpc(name="compact", extensions=[PROVIDER, HOOK_PROBE],
                        extra_env={"PWF_PROBE_RUN": compact_tag, "PWF_PROBE_COMPACT": "custom"},
                        tools="bash,read")
    try:
        compact_rpc.prompt("P13_COMPACT_BASE")
        compact_rpc.prompt("P13_COMPACT_BASE_TWO")
        compact_rpc.call({"type": "compact"})
        compact_rpc.prompt("P13_COMPACT_AFTER")
        compact_code = compact_rpc.close()
    finally:
        if compact_rpc.process.poll() is None:
            compact_rpc.close()
    before_events = records(compact_tag, "session_before_compact")
    after_events = records(compact_tag, "session_compact")
    failed_events = records(compact_tag, "session_compact_failed")
    candidate_events = records(compact_tag, "post_compact_candidate")
    compact_requests = records(compact_tag, "request")
    after_request = next((request for request in compact_requests
                          if "P13_COMPACT_AFTER" in json.dumps(request.get("messages", []))), None)
    context_text = json.dumps(after_request.get("messages", [])) if after_request else ""
    before_ok = bool(before_events
                     and before_events[0].get("reason") == "manual"
                     and before_events[0].get("willRetry") is False
                     and before_events[0].get("hasSignal") is True
                     and before_events[0].get("hasFirstKeptEntryId") is True
                     and isinstance(before_events[0].get("tokensBefore"), int)
                     and {"messagesToSummarize", "firstKeptEntryId", "tokensBefore", "settings"}.issubset(set(before_events[0].get("preparationKeys") or [])))
    result.check("P13.COMPACT_BEFORE", compact_code == 0 and before_ok
                 and "P13_CUSTOM_COMPACT_SUMMARY" in context_text,
                 "session_before_compact fires on manual compaction with preparation, reason, willRetry, and signal fields; returning a custom compaction persists its summary into the next model request.",
                 fixture_evidence,
                 "session_before_compact fields or custom summary context were not measured.")
    after_ok = bool(after_events
                    and after_events[0].get("reason") == "manual"
                    and after_events[0].get("fromExtension") is True
                    and after_events[0].get("summary") == "P13_CUSTOM_COMPACT_SUMMARY"
                    and not failed_events and not candidate_events
                    and "P13_SESSION_COMPACT_RETURN_IGNORED" not in context_text)
    result.check("P13.COMPACT_AFTER", compact_code == 0 and after_ok,
                 "session_compact fires once as a notification; its return value is not added to model context and candidate PostCompact/post_compact/session_after_compact/compact_end events never fire.",
                 fixture_evidence,
                 "session_compact notification/ignored return or absence of PostCompact-like event was not measured.")

    cancel_tag = "p13-compact-cancel"
    cancel_rpc = h.rpc(name="compact-cancel", extensions=[PROVIDER, HOOK_PROBE],
                       extra_env={"PWF_PROBE_RUN": cancel_tag, "PWF_PROBE_COMPACT": "cancel"},
                       tools="bash,read")
    try:
        cancel_rpc.prompt("P13_COMPACT_BASE")
        cancel_rpc.prompt("P13_COMPACT_BASE_TWO")
        cancel_rpc.call({"type": "compact"})
        cancel_code = cancel_rpc.close()
    finally:
        if cancel_rpc.process.poll() is None:
            cancel_rpc.close()
    cancel_before = records(cancel_tag, "session_before_compact")
    cancel_failed = records(cancel_tag, "session_compact_failed")
    cancel_after = records(cancel_tag, "session_compact")
    result.check("P13.COMPACT_CANCEL", cancel_code == 0 and bool(cancel_before)
                 and bool(cancel_failed)
                 and cancel_failed[0].get("aborted") is True
                 and cancel_failed[0].get("reason") == "manual"
                 and not cancel_after,
                 "session_before_compact cancel:true ends manual compaction through session_compact_failed with aborted true and no session_compact.",
                 fixture_evidence,
                 "Compaction cancel did not emit session_compact_failed with aborted true.")

    trust_pi = h.project / ".pi"
    (trust_pi / "extensions").mkdir(parents=True, exist_ok=True)
    (trust_pi / "settings.json").write_text("{}\n", encoding="utf-8")
    shutil.copy2(str(TRUST_MARKER), str(trust_pi / "extensions" / "p13-marker.ts"))

    untrusted_tag = "p13-trust-untrusted"
    h.run_json("P13_HOOK_EVENTS", "trust-untrusted", extensions=[PROVIDER, HOOK_PROBE],
               extra_env={"PWF_PROBE_RUN": untrusted_tag, "PWF_PROBE_TRUST": "undecided"},
               discover_extensions=True, tools="bash,read")
    untrusted_starts = records(untrusted_tag, "session_start")
    untrusted_trust = records(untrusted_tag, "project_trust")
    untrusted_markers = records(untrusted_tag, "project_extension_loaded")

    approved_tag = "p13-trust-approved"
    h.run_json("P13_HOOK_EVENTS", "trust-approved", extensions=[PROVIDER, HOOK_PROBE],
               extra_env={"PWF_PROBE_RUN": approved_tag, "PWF_PROBE_TRUST": "undecided"},
               extra_args=["--approve"], discover_extensions=True, tools="bash,read")
    approved_starts = records(approved_tag, "session_start")
    approved_markers = records(approved_tag, "project_extension_loaded")
    trust_ui_methods = (untrusted_trust[0].get("uiMethods") if untrusted_trust else {}) or {}
    trust_signal_ok = (bool(untrusted_starts) and untrusted_starts[0].get("trusted") is False
                       and untrusted_starts[0].get("isProjectTrustedType") == "function"
                       and bool(untrusted_trust) and untrusted_trust[0].get("hasUI") is False
                       and untrusted_trust[0].get("mode") == "json"
                       and all(trust_ui_methods.get(method) == "function"
                               for method in ["confirm", "select", "input", "notify"])
                       and not untrusted_markers
                       and bool(approved_starts) and approved_starts[0].get("trusted") is True
                       and bool(approved_markers))
    result.check("P13.TRUST_SIGNAL", trust_signal_ok,
                 "Pi exposes project trust to extensions: project_trust fires with trust UI helpers and hasUI=false in JSON, ctx.isProjectTrusted() is false for an undecided untrusted project and true with --approve, which loads the project-local extension.",
                 fixture_evidence,
                 "Project trust event or ctx.isProjectTrusted() signal did not match the measured trust scenarios.")

    trust_ask_tag = "p13-trust-ask"
    trust_rpc = h.rpc(name="trust-ask", extensions=[PROVIDER, HOOK_PROBE],
                      extra_env={"PWF_PROBE_RUN": trust_ask_tag, "PWF_PROBE_TRUST": "ask"},
                      discover_extensions=True, tools="bash,read")
    try:
        trust_rpc.prompt("P13_HOOK_EVENTS")
        trust_code = trust_rpc.close()
    finally:
        if trust_rpc.process.poll() is None:
            trust_rpc.close()
    ask_trust = records(trust_ask_tag, "project_trust")
    ask_confirm = records(trust_ask_tag, "project_trust_confirm")
    ask_starts = records(trust_ask_tag, "session_start")
    ask_markers = records(trust_ask_tag, "project_extension_loaded")
    ask_ui = (ask_trust[0].get("uiMethods") if ask_trust else {}) or {}
    ask_dialogs = [record for record in trust_rpc.records
                   if record.get("type") == "extension_ui_request"]
    ask_ok = (trust_code == 0 and bool(ask_trust) and ask_trust[0].get("mode") == "rpc"
              and ask_trust[0].get("hasUI") is False
              and all(ask_ui.get(method) == "function" for method in ["confirm", "select", "input", "notify"])
              and bool(ask_confirm) and ask_confirm[0].get("confirmed") is False
              and not ask_dialogs
              and bool(ask_starts) and ask_starts[0].get("trusted") is False
              and not ask_markers)
    result.check("P13.TRUST_ASK_UI", ask_ok,
                 "Negative: project_trust reports hasUI=false even in RPC and ctx.ui.confirm returns false immediately with no RPC dialog request, leaving ctx.isProjectTrusted() false and project-local extensions unloaded; no trust approval UI is exposed in RPC.",
                 fixture_evidence,
                 "Trust ask UI behavior in RPC differed from the measured negative expectation.")

    return result


def probe_p14(h):
    result = Result("P14", "The same extension installed personally and in the project")
    evidence = "P14/result.json; tests/probes/run.py; tests/probes/fixtures/dual-copy-extension.ts"
    for folder in [h.agent, h.project / ".pi"]:
        (folder / "extensions" / "dual").mkdir(parents=True)
        shutil.copy2(str(DUAL_COPY), str(folder / "extensions" / "dual" / "index.ts"))
    tools = "read,dual_tool,dual_late_tool"

    def records(tag, kind):
        return [record for record in h.traces(kind) if record.get("tag") == tag]

    def copies(tag, kind):
        return [record["copy"] for record in records(tag, kind)]

    def run(tag, args, tool=False):
        extra = {"PWF_PROBE_RUN": tag}
        if tool:
            extra["PWF_DUAL_TOOL"] = "1"
        outcome = h.run_json("P14_HELLO", tag, extensions=[PROVIDER], extra_env=extra, extra_args=args,
                             discover_extensions=True, tools=tools)
        return outcome["returncode"], (h.artifact / (tag + ".stderr")).read_text(encoding="utf-8")

    both = ["project", "personal"]
    conflict_code, conflict = run("tool-approved", ["--approve"], tool=True)
    plain_code, plain = run("tool-untrusted", ["--no-approve"], tool=True)
    result.check("P14.DUPLICATE_TOOL",
                 conflict_code == 1 and 'Tool "dual_tool" conflicts with ' in conflict
                 and not records("tool-approved", "session_start")
                 and plain_code == 0 and "conflicts" not in plain
                 and copies("tool-untrusted", "factory") == ["personal"],
                 "Two extensions that register the same tool while loading stop Pi with exit code 1 before session_start (Tool ... conflicts with ...); in a project that is not trusted only the personal copy loads and Pi starts.",
                 evidence)

    rpc = h.rpc(name="override", session_suffix="override", extensions=[PROVIDER],
                extra_env={"PWF_PROBE_RUN": "override"}, extra_args=["--approve"],
                discover_extensions=True, tools=tools)
    try:
        for message in ["P14_HELLO", "/dual-same:1", "/dual-same:2", "/dual-late"]:
            rpc.prompt(message)
        before_new = len(records("override", "factory"))
        rpc.call({"type": "new_session"})
        before_reload = len(records("override", "factory"))
        rpc.prompt("/dual-reload")
        code = rpc.close()
    finally:
        if rpc.process.poll() is None:
            rpc.close()
    # The saved answer of the trust question, as after a yes in Pi's window.
    dump_json(h.agent / "trust.json", {str(h.project.resolve()): True})
    saved_code, _ = run("saved", [])
    factories = records("override", "factory")
    starts = records("override", "session_start")
    result.check("P14.LOAD_ORDER",
                 code == 0 and saved_code == 0
                 and copies("override", "factory") == both * 3 and before_new == 2 and before_reload == 4
                 and copies("saved", "factory") == ["personal", "project"]
                 and copies("saved", "session_start") == both,
                 "The project copy loads before the personal one with --approve, for a new session and on reload; when Pi looks up the trust at startup (saved yes) the personal copy loads first. Handlers run project first in both cases, so no copy can tell while it loads whether the other one will.",
                 evidence)
    result.check("P14.SHARED_PROCESS",
                 [record["sharedLoads"] for record in factories] == list(range(1, 7))
                 and len({record["pid"] for record in factories}) == 1,
                 "Both copies run in one process with one globalThis, which also outlives a new session and a reload.",
                 evidence)
    seen = [["dual-same:1", "project"], ["dual-same:2", "personal"]]
    result.check("P14.DUPLICATE_COMMANDS_HANDLERS",
                 copies("override", "same_command") == both and copies("override", "input")[:2] == both,
                 "Commands with one name from two copies both stay, as name:1 and name:2, and the event handlers of both copies run.",
                 evidence)
    result.check("P14.COPY_VISIBLE",
                 [record["reason"] for record in starts] == ["startup"] * 2 + ["new"] * 2 + ["reload"] * 2
                 and all(record["seen"] == seen for record in starts + records("saved", "session_start")),
                 "At session_start pi.getCommands() names the source file of every loaded extension's commands, also of a copy that loaded later, at startup, for a new session and on reload.",
                 evidence)
    late = records("override", "late_command")
    result.check("P14.LATE_REGISTRATION",
                 len(late) == 1 and late[0]["tool"] and late[0]["active"]
                 and copies("override", "late_input") == ["project"]
                 and not records("override", "late_session_start"),
                 "Handlers, tools and commands registered in a session_start handler work from then on; a session_start handler added there is not called for the event in progress.",
                 evidence)
    return result


PROBES = {
    "P00": probe_p00, "P01": probe_p01, "P02": probe_p02, "P03": probe_p03,
    "P04": probe_p04, "P05": probe_p05, "P06": probe_p06, "P07": probe_p07,
    "P08": probe_p08, "P09": probe_p09, "P10": probe_p10, "P12": probe_p12,
    "P13": probe_p13, "P14": probe_p14,
}


def record_failure(probe, facts):
    record = {"timestamp": utc_now(), "piVersion": pi_version(), "probe": probe,
              "kind": "failed-probe", "facts": [fact for fact in facts if fact["status"] == "FAIL"]}
    with (EVIDENCE / "failures.jsonl").open("a", encoding="utf-8") as handle:
        handle.write(json.dumps(record, sort_keys=True) + "\n")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("probes", nargs="*", choices=PROBE_IDS, help="Probe IDs (default: all)")
    args = parser.parse_args()
    selected = args.probes or PROBE_IDS
    EVIDENCE.mkdir(parents=True, exist_ok=True)
    statuses = {}
    for probe in selected:
        print("== %s ==" % probe, flush=True)
        harness = Harness(probe)
        try:
            result = PROBES[probe](harness)
            statuses[probe] = result.write()
            if statuses[probe] == "FAIL":
                record_failure(probe, result.facts)
            print("%s: %s" % (probe, statuses[probe]), flush=True)
            for fact in result.facts:
                print("  %-24s %-11s %s" % (fact["id"], fact["status"], fact["summary"]), flush=True)
        except Exception as error:
            failed = Result(probe, "Probe harness exception")
            failed.fact(probe + ".HARNESS", "FAIL", "%s: %s" % (type(error).__name__, error), probe + "/")
            statuses[probe] = failed.write()
            record_failure(probe, failed.facts)
            print("%s: FAIL (%s: %s)" % (probe, type(error).__name__, error), file=sys.stderr, flush=True)
        finally:
            harness.finish()
    all_statuses = {}
    for probe in PROBE_IDS:
        result_path = EVIDENCE / probe / "result.json"
        if result_path.exists():
            all_statuses[probe] = json.loads(result_path.read_text(encoding="utf-8"))["status"]
    dump_json(EVIDENCE / "summary.json", {"timestamp": utc_now(), "piVersion": pi_version(),
                                         "statuses": all_statuses, "lastSelected": selected})
    print("Summary: %s" % json.dumps(statuses, sort_keys=True))
    return 1 if any(status == "FAIL" for status in statuses.values()) else 0


if __name__ == "__main__":
    sys.exit(main())
