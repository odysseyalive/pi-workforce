#!/usr/bin/env python3
"""Live model-mode proof: radius provider, advisor fallback to anthropic fixture, one small job."""
from __future__ import print_function

import json
import os
from pathlib import Path
import shlex
import shutil
import subprocess
import sys
import tempfile
import time
import uuid

import phase1a as harness

ROOT = Path(__file__).resolve().parents[2]
PROVIDER = ROOT / "tests" / "probes" / "fixtures" / "model-mode-provider.ts"


def read_jsonl(path):
    if not path.exists():
        return []
    return [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines() if line.strip()]


def wait_for(check, timeout=20.0, label="condition", rpc=None):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if rpc is not None:
            rpc.poll_read(0.05)
        else:
            time.sleep(0.05)
        value = check()
        if value:
            return value
    raise AssertionError("timed out waiting for %s" % label)


def issue_spawn(state, session, agent, require_returned=True):
    for path in sorted((state / "issues").glob(session + ".i*.json")):
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
        except Exception:
            continue
        for row in data.get("spawns", []):
            if row.get("agent") != agent:
                continue
            if require_returned and row.get("state") == "running":
                continue
            if not row.get("childSession"):
                continue
            return row
    return None


def wait_idle(rpc, timeout=10.0):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        rpc.poll_read(0.05)
        response = rpc.call({"type": "get_state"})
        data = response.get("data") or {}
        if not data.get("isStreaming") and not data.get("pendingMessageCount"):
            return
        time.sleep(0.05)
    raise AssertionError("parent session did not become idle")


def type_in_window(args, project, env, command, expected, timeout=20.0):
    """Types a command in Pi's own window, where it counts as the user's yes, and returns the screen."""
    base = ["tmux", "-f", "/dev/null", "-L", "pwf-mm-" + uuid.uuid4().hex[:10]]

    def tmux(*rest):
        return subprocess.run(base + list(rest), env=env, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                              stderr=subprocess.PIPE, check=True).stdout.decode("utf-8", "replace")

    def wait_text(text):
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            screen = tmux("capture-pane", "-p", "-S", "-", "-t", "pi")
            if text in screen:
                return screen
            time.sleep(0.1)
        raise AssertionError("timed out waiting for %r in the window:\n%s" % (text, screen))

    tmux("new-session", "-d", "-s", "pi", "-x", "220", "-y", "100", "-c", str(project), "bash --noprofile --norc")
    socket_path = tmux("display-message", "-p", "#{socket_path}").strip()
    try:
        # The quotes keep the shell's own echo of the line from ending the wait.
        tmux("send-keys", "-t", "pi", "-l", " ".join(shlex.quote(arg) for arg in args) + "; echo PI_\"\"ENDED")
        tmux("send-keys", "-t", "pi", "Enter")
        wait_text("(pwf-scripted) scripted-a")
        tmux("send-keys", "-t", "pi", "-l", command)
        tmux("send-keys", "-t", "pi", "Enter")
        screen = wait_text(expected)
        tmux("send-keys", "-t", "pi", "-l", "/quit")
        tmux("send-keys", "-t", "pi", "Enter")
        wait_text("PI_ENDED")
        return screen
    finally:
        subprocess.run(base + ["kill-server"], env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, check=False)
        if os.path.exists(socket_path):
            os.unlink(socket_path)


def session_files(sessions, session_id):
    return sorted(path for path in sessions.rglob("*.jsonl") if session_id in path.name)


def assistant_messages(path):
    found = []
    for record in read_jsonl(path):
        message = record.get("message")
        if isinstance(message, dict) and message.get("role") == "assistant":
            found.append(message)
    return found


def main():
    temp = Path(tempfile.mkdtemp(prefix="pwf-model-modes-e2e-"))
    harness.EVIDENCE = temp / "evidence"
    harness.EVIDENCE.mkdir(parents=True)
    checks = []
    try:
        home, agent, sessions, project = [temp / name for name in ("home", "agent", "sessions", "project")]
        for directory in (home, agent, sessions, project):
            directory.mkdir(parents=True)
        trace = temp / "trace.jsonl"
        trace.write_text("", encoding="utf-8")
        env = {
            "PATH": os.environ.get("PATH", ""),
            "LANG": os.environ.get("LANG", "C.UTF-8"),
            "HOME": str(home),
            "PI_CODING_AGENT_DIR": str(agent),
            "PI_CODING_AGENT_SESSION_DIR": str(sessions),
            "PI_OFFLINE": "1",
            "PI_SKIP_VERSION_CHECK": "1",
            "PI_WORKFORCE_GATE": "off",
            "PI_WORKFORCE_LOOP": "off",
            "PI_WORKFORCE_JURY": "off",
            "PWF_PROVIDER_EXTENSION": str(PROVIDER),
            "PWF_MODEL_MODE_TRACE": str(trace),
            "XDG_CONFIG_HOME": str(home / ".config"),
            "XDG_CACHE_HOME": str(home / ".cache"),
        }
        env.update(harness.own_folders(temp))
        installed = harness.run_command([str(ROOT / "install"), "--project", str(project)], project, env, "install")
        checks.append(("project install", installed.returncode == 0))
        extension = project / ".pi" / "extensions" / "workforce" / "index.ts"
        override = project / ".pi" / "workforce" / "model-modes.json"
        override.parent.mkdir(parents=True, exist_ok=True)
        # radius fixture has Opus and Sonnet (no Fable); no advisor override, so Fable falls back to the anthropic fixture.
        override.write_text(json.dumps({
            "provider": "radius",
        }, indent=2) + "\n", encoding="utf-8")

        common = [
            "--agent-dir", str(agent), "--session-dir", str(sessions), "--no-extensions", "--no-skills",
            "--no-prompt-templates", "--no-themes", "--no-context-files", "--no-mcp", "--offline",
            "--model", "pwf-scripted/scripted-a", "--thinking", "low", "--tools", "subagent,read,bash,model_mode",
            "-e", str(PROVIDER), "-e", str(extension),
        ]
        args = ["pi", "--mode", "rpc", "--session-id", "model-modes-live"] + common
        window_args = ["pi", "--approve", "--session-id", "typed-switch"] + common
        rpc = harness.Rpc(args, project, env, "rpc-live")
        try:
            initial_status = rpc.command_until(
                "/model-mode status",
                lambda record: record.get("type") == "extension_ui_request"
                and record.get("method") == "notify"
                and "Mode: single" in record.get("message", ""),
            )
            initial_text = initial_status.get("message", "")
            checks.append(("single status names the session's model and previews anthropic mode per agent",
                           initial_text.splitlines()[0] == "Agents use the session's model (pwf-scripted/scripted-a)"
                           and "Mode: single" in initial_text
                           and "- coder: pwf-scripted/scripted-a (session model), thinking low (session)" in initial_text
                           and "anthropic mode: radius/claude-opus-5-6, thinking high" in initial_text
                           and "anthropic mode: radius/claude-sonnet-5-6, thinking medium" in initial_text
                           and "anthropic mode: anthropic/claude-fable-5-2, thinking high (fallback via anthropic login)" in initial_text
                           and "- anthropic: offers all" in initial_text))

            # Only what the user types in Pi's window is their yes to the models of a project.
            before = override.read_text(encoding="utf-8")
            refused = rpc.command_until(
                "/model-mode anthropic --project",
                lambda record: record.get("type") == "extension_ui_request"
                and record.get("method") == "notify"
                and "Only the user can agree" in record.get("message", ""),
            )
            checks.append(("without a window the command changes nothing and says where to type it",
                           "type /model-mode anthropic --project in Pi's window" in refused.get("message", "")
                           and override.read_text(encoding="utf-8") == before))
            message = type_in_window(window_args, project, dict(env, TERM="screen-256color"),
                                     "/model-mode anthropic --project", "Billing: with a Claude subscription login")
            message = message[message.index("Agents use "):]
            checks.append(("command switches to anthropic with radius first line, advisor fallback and billing lines",
                           message.splitlines()[0].strip() == "Agents use Anthropic models through your radius login"
                           and "Model mode set to anthropic for this project" in message
                           and "Fallback: advisor uses the anthropic login for anthropic/claude-fable-5-2" in message
                           and "Billed by radius." in message
                           and "Billing: with a Claude subscription login" in message
                           and "Anthropic subscription auth is active." not in message
                           and "Disable this warning" not in message
                           and "/login" not in message))
            saved = json.loads(override.read_text(encoding="utf-8"))
            checks.append(("switch stores the mode alone and preserves provider",
                           saved == {"mode": "anthropic", "provider": "radius"}))

            status = rpc.command_until(
                "/model-mode status",
                lambda record: record.get("type") == "extension_ui_request"
                and record.get("method") == "notify"
                and "Mode: anthropic" in record.get("message", ""),
            )
            status_text = status.get("message", "")
            checks.append(("status shows project scope, radius worker and advisor fallback",
                           status_text.splitlines()[0] == "Agents use Anthropic models through your radius login"
                           and "Choice: this project" in status_text
                           and "coder: radius/claude-opus-5-6, thinking high" in status_text
                           and "worker: radius/claude-sonnet-5-6, thinking medium" in status_text
                           and "advisor: anthropic/claude-fable-5-2, thinking high (fallback via anthropic login)" in status_text
                           and "Fallback: advisor uses the anthropic login for anthropic/claude-fable-5-2" in status_text
                           and "Billed by radius." in status_text
                           and "Billing: with a Claude subscription login" in status_text))

            state = project / ".pi" / "workforce"
            response = rpc.call({"type": "prompt", "message": "MM_JOB"})
            checks.append(("one tiny job prompt accepted", bool(response.get("success"))))
            worker_row = wait_for(lambda: issue_spawn(state, "model-modes-live", "worker"),
                                  20, "worker child returned", rpc)
            advisor_row = wait_for(lambda: issue_spawn(state, "model-modes-live", "advisor"),
                                   20, "advisor child returned", rpc)
            wait_idle(rpc)

            response = rpc.call({"type": "prompt", "message": "MM_TOOL_SINGLE"})
            checks.append(("tool prompt accepted", bool(response.get("success"))))
            wait_for(lambda: json.loads(override.read_text(encoding="utf-8")).get("mode") == "single",
                     20, "model_mode tool switches project back to single", rpc)
            wait_idle(rpc)
            tool_saved = json.loads(override.read_text(encoding="utf-8"))
            checks.append(("model_mode tool switches project to single and preserves provider",
                           tool_saved == {"mode": "single", "provider": "radius"}))
        finally:
            rpc_code = rpc.close()
        checks.append(("parent RPC exits cleanly", rpc_code == 0))
        checks.append(("agents took this test's own slots", (temp / "slots" / "state.json").is_file()))

        worker_files = session_files(sessions, worker_row.get("childSession", ""))
        advisor_files = session_files(sessions, advisor_row.get("childSession", ""))
        worker_msgs = [msg for path in worker_files for msg in assistant_messages(path)]
        advisor_msgs = [msg for path in advisor_files for msg in assistant_messages(path)]
        checks.append(("worker child session file shows radius Sonnet 5.6 medium",
                       bool(worker_files) and any(
                           msg.get("provider") == "radius" and msg.get("model") == "claude-sonnet-5-6"
                           and msg.get("thinkingLevel") == "medium" for msg in worker_msgs)))
        checks.append(("advisor child session file shows anthropic Fable 5.2 high fallback",
                       bool(advisor_files) and any(
                           msg.get("provider") == "anthropic" and msg.get("model") == "claude-fable-5-2"
                           and msg.get("thinkingLevel") == "high" for msg in advisor_msgs)))
        parent_files = session_files(sessions, "model-modes-live")
        parent_changes = []
        parent_messages = []
        for path in parent_files:
            for record in read_jsonl(path):
                if record.get("type") == "model_change":
                    parent_changes.append((record.get("provider"), record.get("modelId")))
                message = record.get("message")
                if isinstance(message, dict) and message.get("role") == "assistant":
                    parent_messages.append((message.get("provider"), message.get("model")))
        checks.append(("main session keeps its /model selection",
                       bool(parent_files)
                       and all(provider == "pwf-scripted" and model == "scripted-a"
                               for provider, model in parent_changes + parent_messages)))
        failed = [name for name, ok in checks if not ok]
        for name, ok in checks:
            print("%s %s" % ("PASS" if ok else "FAIL", name))
        print("Model modes live: %s" % ("FAIL" if failed else "PASS"))
        if failed:
            print("worker files: %r advisor files: %r parent files: %r" % (worker_files, advisor_files, parent_files))
            for label, msgs in (("worker", worker_msgs), ("advisor", advisor_msgs),
                                ("parent", parent_messages), ("parent_changes", parent_changes)):
                print("%s: %s" % (label, json.dumps(msgs, default=str)[:2000]))
        return 1 if failed else 0
    finally:
        shutil.rmtree(str(temp), ignore_errors=True)


if __name__ == "__main__":
    sys.exit(main())
