#!/usr/bin/env python3
"""Phase 1a installed-extension proof on an isolated throwaway project."""
from __future__ import print_function

import datetime
import hashlib
import json
import os
from pathlib import Path
import select
import shutil
import signal
import subprocess
import sys
import tempfile
import time

ROOT = Path(__file__).resolve().parents[2]
EVIDENCE = ROOT / "tests" / "e2e" / "evidence" / "phase1a"
PROVIDER = ROOT / "tests" / "probes" / "fixtures" / "scripted-provider.ts"
PROMPT = "P1A_PROSE_CLOSE\n1. Inspect fixture\n2. Report result"


def dump(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(value, indent=2, sort_keys=True) + "\n", encoding="utf-8")


def run_command(args, cwd, env, name):
    completed = subprocess.run(args, cwd=str(cwd), env=env, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                               stderr=subprocess.PIPE, timeout=20, check=False)
    (EVIDENCE / (name + ".stdout")).write_bytes(completed.stdout)
    (EVIDENCE / (name + ".stderr")).write_bytes(completed.stderr)
    return completed


def own_folders(root):
    """The slot and queue folders of one test. The machine's are shared: agents at work elsewhere hold their few slots, and the test's wait."""
    return {"WORKFORCE_SUBAGENTS_DIR": str(root / "slots"), "WORKFORCE_HEAVY_DIR": str(root / "heavy"),
            "WORKFORCE_BG_DIR": str(root / "background")}


class Rpc:
    def __init__(self, args, cwd, env, name):
        self.name = name
        self.records = []
        self.counter = 0
        self._buffer = b""
        self.stderr = (EVIDENCE / (name + ".stderr")).open("wb")
        self.process = subprocess.Popen(args, cwd=str(cwd), env=env, stdin=subprocess.PIPE,
                                        stdout=subprocess.PIPE, stderr=self.stderr, start_new_session=True)

    def send(self, record):
        self.process.stdin.write(json.dumps(record, separators=(",", ":")).encode("utf-8") + b"\n")
        self.process.stdin.flush()

    def read(self):
        deadline = time.monotonic() + 15
        while b"\n" not in self._buffer:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise AssertionError("RPC read deadline expired")
            ready, _, _ = select.select([self.process.stdout], [], [], remaining)
            if not ready:
                raise AssertionError("RPC read deadline expired")
            chunk = os.read(self.process.stdout.fileno(), 65536)
            if not chunk:
                raise AssertionError("RPC closed stdout")
            self._buffer += chunk
        line, self._buffer = self._buffer.split(b"\n", 1)
        record = json.loads(line.decode("utf-8"))
        self.records.append(record)
        if record.get("type") == "extension_ui_request":
            method = record.get("method")
            response = {"type": "extension_ui_response", "id": record["id"]}
            if method == "select":
                response["value"] = "Beta"
            elif method in ["input", "editor"]:
                response["value"] = "P1C_FREE_FORM"
            elif method == "confirm":
                response["confirmed"] = True
            else:
                return record
            self.send(response)
        return record

    def poll_read(self, timeout=0.05):
        deadline = time.monotonic() + timeout
        while b"\n" not in self._buffer:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                return None
            ready, _, _ = select.select([self.process.stdout], [], [], remaining)
            if not ready:
                return None
            chunk = os.read(self.process.stdout.fileno(), 65536)
            if not chunk:
                return None
            self._buffer += chunk
        line, self._buffer = self._buffer.split(b"\n", 1)
        record = json.loads(line.decode("utf-8"))
        self.records.append(record)
        return record

    def call(self, command):
        self.counter += 1
        request_id = "%s-%d" % (self.name, self.counter)
        command = dict(command, id=request_id)
        self.send(command)
        while True:
            record = self.read()
            if record.get("type") == "response" and record.get("id") == request_id:
                return record

    def prompt(self, message):
        response = self.call({"type": "prompt", "message": message})
        if not response.get("success"):
            raise AssertionError("prompt rejected: %s" % response)
        if response.get("data", {}).get("disposition") != "handled":
            while self.read().get("type") != "agent_settled":
                pass
        return response

    def command_until(self, message, predicate):
        self.counter += 1
        request_id = "%s-%d" % (self.name, self.counter)
        self.send({"type": "prompt", "message": message, "id": request_id})
        while True:
            record = self.read()
            if predicate(record):
                return record
            if record.get("type") == "response" and record.get("id") == request_id:
                return record

    def close(self):
        self.process.stdin.close()
        try:
            code = self.process.wait(timeout=8)
        except subprocess.TimeoutExpired:
            self.process.terminate()
            code = self.process.wait(timeout=5)
        for _ in range(1000):  # Ends the helpers that Pi started, which would write into the folder being removed.
            try:
                os.killpg(self.process.pid, signal.SIGKILL)
            except ProcessLookupError:
                break
            time.sleep(0.01)
        self.process.stdout.close()
        self.stderr.close()
        with (EVIDENCE / (self.name + ".jsonl")).open("w", encoding="utf-8") as handle:
            for record in self.records:
                handle.write(json.dumps(record, separators=(",", ":")) + "\n")
        return code


def main():
    if EVIDENCE.exists():
        shutil.rmtree(str(EVIDENCE))
    EVIDENCE.mkdir(parents=True)
    temp = Path(tempfile.mkdtemp(prefix=".tmp-phase1a-", dir=str(EVIDENCE.parent)))
    checks = []
    try:
        home = temp / "home"
        agent = temp / "agent"
        sessions = temp / "sessions"
        project = temp / "project"
        for directory in [home, agent, sessions, project]:
            directory.mkdir(parents=True)
        trace = temp / "provider-trace.jsonl"
        trace.write_text("", encoding="utf-8")
        env = {"PATH": os.environ.get("PATH", ""), "LANG": os.environ.get("LANG", "C.UTF-8"),
               "HOME": str(home), "PI_CODING_AGENT_DIR": str(agent),
               "PI_CODING_AGENT_SESSION_DIR": str(sessions), "PI_OFFLINE": "1",
               "PI_SKIP_VERSION_CHECK": "1", "PWF_PROBE_TRACE": str(trace),
               # Preserve the Phase 1a no-gate vertical-slice contract.
               "PI_WORKFORCE_GATE": "off", "PI_WORKFORCE_LOOP": "off", "PI_WORKFORCE_JURY": "off",
               "XDG_CONFIG_HOME": str(home / ".config"), "XDG_CACHE_HOME": str(home / ".cache")}
        env.update(own_folders(temp))

        installed = run_command([str(ROOT / "install"), "--project", str(project)], project, env, "install")
        checks.append(("project install", installed.returncode == 0))
        extension = project / ".pi" / "extensions" / "workforce" / "index.ts"
        args = ["pi", "--mode", "rpc", "--agent-dir", str(agent), "--session-dir", str(sessions),
                "--session-id", "phase1a", "--no-extensions", "--no-skills", "--no-prompt-templates",
                "--no-themes", "--no-context-files", "--no-mcp", "--offline",
                "--model", "pwf-scripted/scripted-a", "--thinking", "low", "--tools", "read,bash",
                "-e", str(PROVIDER), "-e", str(extension)]

        first = Rpc(args, project, env, "rpc-initial")
        try:
            first.prompt(PROMPT)
            first.command_until("/workforce", lambda record: record.get("method") == "notify"
                                and "Prompt sha256" in record.get("message", ""))
            first_code = first.close()
        finally:
            if first.process.poll() is None:
                first.close()
        checks.append(("initial RPC exits cleanly", first_code == 0))

        resumed = Rpc(args, project, env, "rpc-resumed")
        try:
            resumed.command_until("/workforce", lambda record: record.get("method") == "notify"
                                  and "Inspect fixture" in record.get("message", ""))
            resumed_code = resumed.close()
        finally:
            if resumed.process.poll() is None:
                resumed.close()
        checks.append(("resumed /workforce exits cleanly", resumed_code == 0))

        verify = run_command([str(ROOT / "bin" / "pwf"), "verify", "--project", str(project)],
                             project, env, "verify")
        checks.append(("installed payload verifies", verify.returncode == 0))

        state = project / ".pi" / "workforce"
        asks_path = state / "asks" / "phase1a.i1.json"
        issue_path = state / "issues" / "phase1a.i1.json"
        asks = json.loads(asks_path.read_text(encoding="utf-8"))
        issue = json.loads(issue_path.read_text(encoding="utf-8"))
        checks.append(("checklist opens empty and issue keeps a fallback pointer",
                       asks["items"] == [] and issue["items"][0].get("fallback") is True
                       and "Inspect fixture" in issue["items"][0]["ask"] and "Report result" in issue["items"][0]["ask"]))
        checks.append(("prose does not close asks", all(item["status"] == "open" for item in issue["items"])))
        expected_hash = hashlib.sha256(PROMPT.encode("utf-8")).hexdigest()
        checks.append(("exact prompt checksum and chars", issue["sha256"] == expected_hash and issue["chars"] == len(PROMPT)))

        ledger_path = state / "ledger" / "phase1a.jsonl"
        ledger_text = ledger_path.read_text(encoding="utf-8")
        ledger = [json.loads(line) for line in ledger_text.splitlines() if line]
        checks.append(("input and turn ledger records", [row["kind"] for row in ledger] == ["input", "turn_end"]))
        checks.append(("ledger excludes full prompt and reply", PROMPT not in ledger_text and "Everything is done" not in ledger_text))

        requests = [record for record in first.records if record.get("type") == "extension_ui_request"]
        widgets = [record for record in requests if record.get("method") == "setWidget" and record.get("widgetKey") == "workforce"]
        checks.append(("work-list widget delivered", any(any("Inspect fixture" in line for line in record.get("widgetLines", [])) and
                                                          any("Report result" in line for line in record.get("widgetLines", [])) for record in widgets)))
        checks.append(("resumed command reads persisted work", any(record.get("method") == "notify" and
            "Inspect fixture" in record.get("message", "") for record in resumed.records)))
        provider = [json.loads(line) for line in trace.read_text(encoding="utf-8").splitlines() if line]
        system_prompts = [record.get("systemPrompt", "") for record in provider if record.get("kind") == "request"]
        checks.append(("model receives work-list section", any("Inspect fixture" in prompt and "plugin attaches evidence itself" in prompt
                                                                for prompt in system_prompts)))

        shutil.copy2(str(trace), str(EVIDENCE / "provider-trace.jsonl"))
        shutil.copytree(str(state), str(EVIDENCE / "workforce-state"))
        failed = [name for name, ok in checks if not ok]
        result = {"phase": "1a", "status": "FAIL" if failed else "PASS",
                  "timestamp": datetime.datetime.now(datetime.timezone.utc).isoformat(),
                  "notes": ["RPC /workforce completion is measured by its notify content; a command response was not observed in the initial expectation run, and optional repeated widget delivery is not required."],
                  "checks": [{"name": name, "status": "PASS" if ok else "FAIL"} for name, ok in checks]}
        dump(EVIDENCE / "result.json", result)
        for name, ok in checks:
            print("%s %s" % ("PASS" if ok else "FAIL", name))
        print("Phase 1a: %s" % result["status"])
        return 1 if failed else 0
    except Exception as error:
        dump(EVIDENCE / "result.json", {"phase": "1a", "status": "FAIL", "error": "%s: %s" % (type(error).__name__, error),
                                        "checks": [{"name": name, "status": "PASS" if ok else "FAIL"} for name, ok in checks]})
        raise
    finally:
        shutil.rmtree(str(temp))


if __name__ == "__main__":
    sys.exit(main())
