#!/usr/bin/env python3
"""Part 2 item 13: live tmux proof for the agent list, agent view, and messaging.

Python 3.6+ stdlib only. Every run creates a unique tmux server with
`tmux -f /dev/null -L <unique>`, a temporary HOME, agent dir, session dir, and
project cwd, installs the workforce extension into the temp agent dir, and
removes all temp files and tmux state in finally blocks. No network is used:
the deterministic fixture provider scripts main and child model turns.
"""
from __future__ import print_function

import json
import os
from pathlib import Path
import re
import shlex
import shutil
import signal
import subprocess
import sys
import tempfile
import time
import uuid

import phase1a as harness

ROOT = Path(__file__).resolve().parents[2]
PROVIDER = ROOT / "tests" / "e2e" / "fixtures" / "agent-view-provider.ts"
BANANA_MESSAGE = "also write the word BANANA in your report"
COMMAND_HINT = "Commands work in main only. esc, then main, to go back."
USER_NOTE = "The user opened this agent's view and typed these messages to it."
USER_CHANGE_NOTE = "They are newer than the request you are working on and change it: where they differ, follow these. What they asked for belongs in your answer to the user."
TOKEN_ROW_RE = re.compile(
    r"^(?P<prefix>.*?)\s+(?P<elapsed>\d+[smh](?: \d+[smh])?) · ↓ (?P<tokens>[0-9.]+[kM]?|—) tokens$")


def say(message):
    print(message, flush=True)


def process_running(pid):
    try:
        stat = Path("/proc/%d/stat" % int(pid)).read_text(encoding="utf-8")
    except Exception:
        return False
    try:
        state = stat.rsplit(")", 1)[1].strip().split()[0]
    except Exception:
        return True
    return state not in ("Z", "X")


class LiveTUI:
    """One isolated Pi TUI session in a unique tmux server."""

    def __init__(self, tag, width, height, mode="regular", prompt="", child_delay_ms=5000):
        self.tag = tag
        self.root = Path(tempfile.mkdtemp(prefix="pwf-agent-view-%s-" % tag))
        self.home = self.root / "home"
        self.agent = self.root / "agent"
        self.sessions = self.root / "sessions"
        self.project = self.root / "project"
        for directory in [self.home, self.agent, self.sessions, self.project]:
            directory.mkdir(parents=True)
        self.trace_path = self.root / "provider-trace.jsonl"
        self.trace_path.write_text("", encoding="utf-8")
        self.socket = "pwf-av-%s-%s" % (tag.replace("_", "-"), uuid.uuid4().hex[:10])
        self.session = "pwf-av"
        self.width = width
        self.height = height
        self.mode = mode
        self.prompt = prompt
        self.child_delay_ms = child_delay_ms
        self.sentinel = "PRE_PI_SCROLLBACK_SENTINEL_%s" % tag.upper()
        self.exit_sentinel = "POST_PI_EXIT_SENTINEL_%s" % tag.upper()
        self.env = {}
        for key in ["PATH", "LANG", "LC_ALL", "TMPDIR"]:
            if key in os.environ:
                self.env[key] = os.environ[key]
        self.env.update({
            "HOME": str(self.home),
            "PI_CODING_AGENT_DIR": str(self.agent),
            "PI_CODING_AGENT_SESSION_DIR": str(self.sessions),
            "XDG_CONFIG_HOME": str(self.home / ".config"),
            "XDG_CACHE_HOME": str(self.home / ".cache"),
            "XDG_DATA_HOME": str(self.home / ".local" / "share"),
            "TERM": "screen-256color",
            "PI_OFFLINE": "1",
            "PI_SKIP_VERSION_CHECK": "1",
            "NO_COLOR": "1",
            "PI_WORKFORCE_GATE": "off",
            "PI_WORKFORCE_LOOP": "off",
            "PI_WORKFORCE_JURY": "off",
            "PI_WORKFORCE_BG": "off",
            "PWF_PROVIDER_EXTENSION": str(PROVIDER),
            "PWF_AGENTVIEW_TRACE": str(self.trace_path),
            "PWF_AV_CHILD_DELAY_MS": str(child_delay_ms),
        })
        self.env.update(harness.own_folders(self.root))
        installed = subprocess.run(
            ["bash", str(ROOT / "install"), "--user"],
            cwd=str(self.root), env=self.env,
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, check=False,
        )
        if installed.returncode != 0:
            raise AssertionError("temp user install failed: %s" % installed.stderr.decode("utf-8", "replace"))
        if not (self.agent / "extensions" / "workforce" / "index.ts").exists():
            raise AssertionError("temp user install did not place the workforce extension")
        self.started = False

    def __enter__(self):
        self.start()
        return self

    def __exit__(self, exc_type, exc, tb):
        try:
            if exc_type is None:
                self.quit_pi()
        finally:
            self.cleanup()
        return False

    def tmux(self, *args, **kwargs):
        check = kwargs.pop("check", False)
        result = subprocess.run(
            ["tmux", "-f", "/dev/null", "-L", self.socket] + list(args),
            env=self.env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, check=False,
        )
        if check and result.returncode != 0:
            raise AssertionError("tmux %s failed: %s" % (" ".join(args), result.stderr.decode("utf-8", "replace")))
        return result

    def start(self):
        args = [
            "pi", "--agent-dir", str(self.agent), "--session-dir", str(self.sessions),
            "--session-id", "av-%s" % self.tag,
            "--no-skills", "--no-prompt-templates", "--no-themes", "--no-context-files",
            "--no-mcp", "--offline",
            "--model", "pwf-agentview/scripted-a", "--thinking", "low",
            "--tools", "read,bash,subagent",
            "--tui-mode", self.mode,
            "-e", str(PROVIDER),
        ]
        if self.prompt:
            args.append(self.prompt)
        launcher = self.root / "launch.sh"
        launcher.write_text(
            "#!/bin/bash\n"
            "printf '%s\\n'\n"
            "%s\n"
            "status=$?\n"
            "printf '%s_%%s\\n' \"$status\"\n"
            % (self.sentinel, " ".join(shlex.quote(arg) for arg in args), self.exit_sentinel),
            encoding="utf-8",
        )
        launcher.chmod(0o755)
        self.tmux("new-session", "-d", "-s", self.session,
                  "-x", str(self.width), "-y", str(self.height),
                  "-c", str(self.project), "bash --noprofile --norc", check=True)
        self.started = True
        self.tmux("send-keys", "-t", self.session, "-l",
                  "bash " + shlex.quote(str(launcher)), check=True)
        self.send_key("Enter")

    def cleanup(self):
        self.started = False
        children = self.child_pids()
        try:
            self.tmux("kill-server")
        except Exception:
            pass
        # Safety net if a killed pane left an isolated child Pi behind.
        for pid in children:
            if not process_running(pid):
                continue
            try:
                cmdline = Path("/proc/%d/cmdline" % pid).read_bytes().decode("utf-8", "replace")
            except Exception:
                continue
            if str(self.agent) in cmdline or str(self.sessions) in cmdline:
                try:
                    os.kill(pid, signal.SIGTERM)
                except OSError:
                    pass
        deadline = time.monotonic() + 2.0
        while time.monotonic() < deadline and any(process_running(pid) for pid in children):
            time.sleep(0.05)
        for pid in children:
            if process_running(pid):
                try:
                    os.kill(pid, signal.SIGKILL)
                except OSError:
                    pass
        shutil.rmtree(str(self.root), ignore_errors=True)

    def send_key(self, key):
        self.tmux("send-keys", "-t", self.session, key, check=True)
        time.sleep(0.03)

    def send_literal(self, text):
        self.tmux("send-keys", "-t", self.session, "-l", text, check=True)
        time.sleep(0.03)

    def type_and_enter(self, text):
        self.send_literal(text)
        time.sleep(0.05)
        self.send_key("Enter")

    def capture(self, history=False):
        args = ["capture-pane", "-p", "-t", self.session]
        if history:
            args.extend(["-S", "-"])
        result = self.tmux(*args)
        if result.returncode != 0:
            return ""
        return result.stdout.decode("utf-8", "replace").replace("\r", "")

    def screen(self):
        return self.capture(history=False)

    def history(self):
        return self.capture(history=True)

    def resize(self, width, height):
        result = self.tmux("resize-window", "-t", self.session, "-x", str(width), "-y", str(height))
        if result.returncode != 0:
            result = self.tmux("resize-pane", "-t", self.session, "-x", str(width), "-y", str(height))
        if result.returncode != 0:
            raise AssertionError("tmux resize failed: %s" % result.stderr.decode("utf-8", "replace"))
        self.width = width
        self.height = height
        time.sleep(0.25)

    def trace(self):
        try:
            lines = self.trace_path.read_text(encoding="utf-8").splitlines()
        except Exception:
            return []
        records = []
        for line in lines:
            if not line.strip():
                continue
            try:
                records.append(json.loads(line))
            except ValueError:
                continue
        return records

    def requests(self):
        return [record for record in self.trace() if record.get("kind") == "request"]

    def child_pids(self):
        pids = set()
        for record in self.trace():
            if record.get("child") and isinstance(record.get("pid"), int):
                pids.add(record["pid"])
        return sorted(pids)

    def failure_context(self):
        return "\n--- screen ---\n%s\n--- history tail ---\n%s\n--- trace requests ---\n%s" % (
            self.screen(),
            "\n".join(self.history().splitlines()[-40:]),
            "\n".join(
                "%s pid=%s session=%s role=%s tool=%s last=%r allHasBANANA=%s hasNote=%s" % (
                    "child" if record.get("child") else "main", record.get("pid"),
                    record.get("sessionId"), record.get("lastRole"), record.get("lastTool"),
                    str(record.get("lastText", ""))[:120],
                    "BANANA" in str(record.get("allText", "")),
                    USER_NOTE in str(record.get("allText", "")),
                ) for record in self.requests()[-12:]
            ),
        )

    def wait_until(self, predicate, timeout, label, history=False):
        deadline = time.monotonic() + timeout
        last = ""
        while time.monotonic() < deadline:
            last = self.capture(history=history)
            if predicate(last):
                return last
            time.sleep(0.05)
        raise AssertionError("timed out waiting for %s%s" % (label, self.failure_context()))

    def wait_text(self, text, timeout=10, history=False, label=None):
        return self.wait_until(lambda capture: text in capture, timeout,
                               label or ("text %r%s" % (text, " in history" if history else "")),
                               history=history)

    def wait_absent(self, text, timeout=10, history=False, label=None):
        return self.wait_until(lambda capture: text not in capture, timeout,
                               label or ("absence of %r" % text), history=history)

    def wait_trace(self, predicate, timeout, label):
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            records = self.requests()
            if predicate(records):
                return records
            time.sleep(0.05)
        raise AssertionError("timed out waiting for trace %s%s" % (label, self.failure_context()))

    def wait_pid_gone(self, pid, timeout=8):
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            if not process_running(pid):
                return
            time.sleep(0.05)
        raise AssertionError("child pid %s still running%s" % (pid, self.failure_context()))

    def open_overlay(self, agent="coder", timeout=8):
        self.send_key("Down")
        self.wait_text("> ● main", timeout=timeout, label="list focus on main")
        self.send_key("Down")
        self.wait_until(lambda capture: re.search(r"^> [●○] %s\b" % re.escape(agent), capture, re.M) is not None,
                        timeout, "selection on %s" % agent)
        self.send_key("Enter")
        self.wait_text("Agent view · @%s" % agent, timeout=timeout, label="agent view overlay")
        return self.wait_until(lambda capture: not stale_rows_below_hint(capture), timeout,
                               "STALE-ROW check after opening %s view" % agent)

    def close_overlay_to_main_editor(self, agent="coder", timeout=8):
        self.send_key("Escape")
        self.wait_until(lambda capture: re.search(r"^> ● %s\b" % re.escape(agent), capture, re.M) is not None,
                        timeout, "overlay list focus on %s" % agent)
        self.send_key("Up")
        self.wait_text("> ○ main", timeout=timeout, label="list selection on main")
        self.send_key("Enter")
        self.wait_absent("Agent view", timeout=timeout, label="overlay closed")
        self.wait_text("> ● main", timeout=timeout, label="main list focus after close")
        self.send_key("Up")
        self.wait_text("↓ to select an agent", timeout=timeout, label="main editor focus after close")
        self.wait_absent("Agent view", timeout=timeout, label="overlay stayed closed")

    def quit_pi(self, timeout=10):
        if not self.started:
            return
        # Callers leave the overlay closed and main's editor focused.
        self.type_and_enter("/quit")
        self.wait_text(self.exit_sentinel, timeout=timeout, history=True, label="clean pi exit")
        self.started = False

    def wait_shell_ready(self):
        self.wait_text("bash-", timeout=5, history=True, label="shell prompt")


def assert_screen_width(capture, width, label):
    for line in capture.splitlines():
        visible = line.rstrip("\r")
        if len(visible) > width:
            raise AssertionError("%s: line is %d columns (> %d): %r" % (label, len(visible), width, visible))


def agent_rows(capture):
    rows = []
    for line in capture.splitlines():
        row = line.rstrip()
        if " ↓ " in row and row.endswith("tokens"):
            rows.append(row)
    return rows


def assert_no_wrapped_tokens(capture, label):
    for line in capture.splitlines():
        stripped = line.strip()
        if stripped == "tokens" or re.match(r"^[·↓]\s.*tokens$", stripped):
            raise AssertionError("%s: agent row wrapped onto its own line: %r" % (label, line))
        if stripped.startswith("tokens") or stripped.startswith("· ↓"):
            raise AssertionError("%s: agent row metrics wrapped: %r" % (label, line))


def assert_agent_rows(capture, width, label, expected_tasks=(), focused=False):
    assert_screen_width(capture, width, label)
    assert_no_wrapped_tokens(capture, label)
    rows = agent_rows(capture)
    if not rows:
        raise AssertionError("%s: no agent metric rows found\n%s" % (label, capture))
    token_columns = []
    for row in rows:
        match = TOKEN_ROW_RE.match(row)
        if not match:
            raise AssertionError("%s: malformed agent row %r" % (label, row))
        if len(row) > width:
            raise AssertionError("%s: agent row wider than %d: %r" % (label, width, row))
        token_columns.append(row.rindex("tokens"))
    if len(set(token_columns)) != 1:
        raise AssertionError("%s: token metrics not right-aligned: %r" % (label, rows))
    for task in expected_tasks:
        matching = [row for row in rows if task in TOKEN_ROW_RE.match(row).group("prefix")]
        if not matching:
            raise AssertionError("%s: no row carries task %r in %r" % (label, task, rows))
    hint_editor = "↓ to select an agent"
    hint_list = "enter to view"
    if focused:
        hints = [line for line in capture.splitlines() if hint_list in line]
        if not hints:
            raise AssertionError("%s: list focus hint missing\n%s" % (label, capture))
        for hint in hints:
            if "esc" not in hint or "back" not in hint or hint.rstrip().endswith("..."):
                raise AssertionError("%s: list hint cut before esc back: %r" % (label, hint))
    elif "↓ to select an agent" in capture:
        pass
    else:
        raise AssertionError("%s: editor focus hint missing\n%s" % (label, capture))
    return rows


def stale_rows_below_hint(capture):
    """List-row markers left below the overlay hint line (the mounted list widget must render blanks)."""
    lines = capture.splitlines()
    hint_indexes = [index for index, line in enumerate(lines) if "esc back" in line]
    if not hint_indexes:
        return []
    violations = []
    for line in lines[hint_indexes[-1] + 1:]:
        stripped = line.strip()
        if "○" in line or "●" in line or re.match(r"^>\s", stripped) or ("↓" in line and "tokens" in line):
            violations.append(line)
    return violations


def assert_no_stale_rows_below_hint(capture, label):
    violations = stale_rows_below_hint(capture)
    if violations:
        raise AssertionError(
            "%s: STALE-ROW check failed: list row(s) below the esc back hint: %r\n%s" %
            (label, violations, capture))


def assert_overlay_screen(capture, width, label, agent="coder", task="Write the agent view report"):
    assert_screen_width(capture, width, label)
    assert_no_stale_rows_below_hint(capture, label)
    header = "Agent view · @%s · %s · " % (agent, task)
    if header not in capture:
        raise AssertionError("%s: overlay title missing %r\n%s" % (label, header, capture))
    assert_no_wrapped_tokens(capture, label)
    rows = agent_rows(capture)
    if not rows:
        raise AssertionError("%s: overlay shared list missing agent rows\n%s" % (label, capture))
    token_columns = set()
    for row in rows:
        match = TOKEN_ROW_RE.match(row)
        if not match:
            raise AssertionError("%s: malformed overlay row %r" % (label, row))
        token_columns.add(row.rindex("tokens"))
    if len(token_columns) != 1:
        raise AssertionError("%s: overlay rows not right-aligned: %r" % (label, rows))
    hint_lines = [line.strip() for line in capture.splitlines() if "esc back" in line]
    if not hint_lines:
        raise AssertionError("%s: overlay hint missing esc back\n%s" % (label, capture))
    hint = hint_lines[-1]
    if not hint.endswith("esc back") or hint.endswith("...") or "esc b..." in hint:
        raise AssertionError("%s: overlay hint cut before esc back: %r" % (label, hint))
    return rows


def user_texts(record):
    return [str(text) for text in record.get("userTexts", []) or []]


def no_slash_reached_model(records):
    for record in records:
        for text in user_texts(record):
            first = text.strip().split(None, 1)[0] if text.strip() else ""
            if first in ("/help", "/new"):
                return False
    return True


def scenario_flow():
    say("== flow: item 13 + item 12 at 80x24 (regular) ==")
    with LiveTUI("flow", 80, 24, mode="regular", prompt="AV_BANANA_START", child_delay_ms=5000) as tui:
        tui.wait_text("Write the agent view report", timeout=20, label="agent row/start")
        tui.wait_trace(lambda records: any(record.get("child") for record in records), 12, "child request")
        initial = tui.wait_until(lambda capture: agent_rows(capture), 12, "agent row in list")
        assert_agent_rows(initial, 80, "80-column list screen", expected_tasks=["Write the agent view report"])
        if tui.sentinel not in tui.history():
            raise AssertionError("pre-Pi terminal sentinel missing from history")

        tui.open_overlay("coder")
        overlay = tui.wait_text("CHILD_TOOL_ACTIVE", timeout=12, label="child tool in overlay")
        assert_overlay_screen(overlay, 80, "80-column busy overlay")
        # The order came from the main session, not from the user.
        for sentinel in ["main> AV_CHILD_BUSY", "Message @coder"]:
            if sentinel not in overlay:
                raise AssertionError("busy overlay missing %r\n%s" % (sentinel, overlay))
        # The transcript shows the running tool call; the list below it says only what the agent does.
        if any("bash" in row or "printf" in row for row in agent_rows(overlay)):
            raise AssertionError("raw tool call in the agent list\n%s" % overlay)

        before = tui.requests()
        before_child = len([record for record in before if record.get("child")])
        before_main = len([record for record in before if not record.get("child")])
        tui.type_and_enter("/help")
        hint_screen = tui.wait_text(COMMAND_HINT, timeout=6, label="slash /help refusal hint")
        if not any(line.strip() == "/help" for line in hint_screen.splitlines()):
            raise AssertionError("/help draft not kept in agent editor\n%s" % hint_screen)
        time.sleep(0.4)
        after_help = tui.requests()
        if len([r for r in after_help if r.get("child")]) != before_child:
            raise AssertionError("/help reached the child model")
        if len([r for r in after_help if not r.get("child")]) != before_main:
            raise AssertionError("/help started or changed a main request")
        if not no_slash_reached_model(after_help):
            raise AssertionError("/help appears in a provider request trace")
        if "Agent view · @coder" not in tui.screen():
            raise AssertionError("slash refusal left the agent overlay")
        tui.send_key("C-u")
        time.sleep(0.1)

        tui.type_and_enter(BANANA_MESSAGE)
        report_screen = tui.wait_text("Included the word BANANA in the report.", timeout=25,
                                      label="agent report after steered BANANA message")
        screen_after_report = tui.wait_text("Agent view · @coder · Write the agent view report · finished",
                                            timeout=12, label="finished agent view")
        assert_overlay_screen(screen_after_report, 80, "80-column finished overlay")
        if "user> " + BANANA_MESSAGE not in screen_after_report:
            raise AssertionError("steered message not visible in agent transcript\n%s" % screen_after_report)
        tui.wait_trace(
            lambda records: any(record.get("child") and BANANA_MESSAGE in record.get("latestUser", "")
                                for record in records),
            8, "child received BANANA steer")
        tui.wait_trace(
            lambda records: any((not record.get("child"))
                                and (str(record.get("latestUser", "")).startswith("Subagent ")
                                     or str(record.get("latestUser", "")).startswith("User messages to the agent:"))
                                and "Included the word BANANA in the report." in str(record.get("allText", ""))
                                and USER_NOTE in str(record.get("allText", ""))
                                and USER_CHANGE_NOTE in str(record.get("allText", ""))
                                for record in records),
            12, "main received BANANA result with user-message note")

        # /new on the finished agent is refused too and must not resume or touch main.
        before_new = tui.requests()
        before_child_new = len([r for r in before_new if r.get("child")])
        before_main_new = len([r for r in before_new if not r.get("child")])
        tui.type_and_enter("/new")
        new_hint = tui.wait_text(COMMAND_HINT, timeout=6, label="slash /new refusal hint")
        if not any(line.strip() == "/new" for line in new_hint.splitlines()):
            raise AssertionError("/new draft not kept in agent editor\n%s" % new_hint)
        time.sleep(0.4)
        after_new = tui.requests()
        if len([r for r in after_new if r.get("child")]) != before_child_new:
            raise AssertionError("/new resumed or messaged the child")
        if len([r for r in after_new if not r.get("child")]) != before_main_new:
            raise AssertionError("/new affected main")
        if not no_slash_reached_model(after_new):
            raise AssertionError("/new appears in a provider request trace")
        tui.send_key("C-u")
        time.sleep(0.1)

        # Message the finished agent; it resumes the same session.
        tui.type_and_enter("SECOND_QUESTION")
        tui.wait_text("CHILD_RESUMED_ANSWER: SECOND_QUESTION acknowledged.", timeout=18,
                      label="resumed finished agent answer")
        tui.wait_text("Agent view · @coder · Write the agent view report · finished", timeout=12,
                      label="resumed agent finished again")
        records = tui.wait_trace(
            lambda rows: any(record.get("child") and "SECOND_QUESTION" in record.get("latestUser", "")
                             for record in rows),
            10, "resumed child request")
        child_requests = [record for record in records if record.get("child")]
        first_child = child_requests[0]
        resumed = [record for record in child_requests if "SECOND_QUESTION" in record.get("latestUser", "")]
        if not resumed or resumed[-1].get("sessionId") != first_child.get("sessionId"):
            raise AssertionError("resume did not reuse the same child session: %r" % [r.get("sessionId") for r in child_requests])
        # A resumed finished agent adds its new result to main's context without
        # starting a turn when main has no waiting row (12c); it appears in main's
        # next request below.
        tui.close_overlay_to_main_editor("coder")
        tui.wait_text("MAIN_RESULT_NOTED: BANANA=yes USER_NOTE=yes", timeout=10, history=True,
                      label="main result note in transcript")
        tui.type_and_enter("AV_MAIN_CHECK")
        tui.wait_text("MAIN_CHECK: BANANA=yes USER_NOTE=yes", timeout=15, history=True,
                      label="main typed after returning and saw the report/user note")
        final_records = tui.wait_trace(
            lambda rows: any((not record.get("child")) and "AV_MAIN_CHECK" in record.get("latestUser", "")
                             for record in rows),
            8, "main check request")
        main_check = [record for record in final_records
                      if (not record.get("child")) and "AV_MAIN_CHECK" in record.get("latestUser", "")][-1]
        main_context = str(main_check.get("allText", ""))
        for required in ["Included the word BANANA in the report.", USER_NOTE, USER_CHANGE_NOTE,
                         "CHILD_RESUMED_ANSWER: SECOND_QUESTION acknowledged."]:
            if required not in main_context:
                raise AssertionError("main context missing %r: %r" % (required, main_check))
        if any(record.get("child") and "AV_MAIN_CHECK" in record.get("latestUser", "")
               for record in final_records):
            raise AssertionError("main-typed text was sent to the child")
        if not no_slash_reached_model(final_records):
            raise AssertionError("a refused slash command reached a model request")
        if tui.sentinel not in tui.history():
            raise AssertionError("pre-Pi sentinel missing before exit%s" % tui.failure_context())
        say("PASS flow: busy steer BANANA, resumed answer, slash refusal, main typing, 80-column screens")
        tui.quit_pi()


def scenario_stop_all():
    say("== stop-all: 80x24 (regular), two busy agents ==")
    with LiveTUI("stop", 80, 24, mode="regular", prompt="AV_STOP_START") as tui:
        tui.wait_text("TWO_AGENTS_RUNNING", timeout=20, history=True, label="two agents started")
        tui.wait_until(lambda capture: len(agent_rows(capture)) >= 2
                       and "Long running agent one" in capture
                       and "Long running agent two" in capture,
                       12, "two agent rows in list")
        screen = tui.screen()
        rows = assert_agent_rows(screen, 80, "80-column two-agent list",
                                 expected_tasks=["Long running agent one", "Long running agent two"])
        if len(rows) < 2:
            raise AssertionError("expected two metric rows: %r" % rows)
        tui.send_key("Down")
        tui.wait_text("> ● main", timeout=6, label="list focus on main")
        list_screen = tui.screen()
        assert_agent_rows(list_screen, 80, "80-column focused list", focused=True)
        tui.wait_trace(lambda records: len(set(record.get("pid") for record in records
                                                if record.get("child"))) >= 2,
                       12, "both child processes started")
        child_pids = tui.child_pids()
        if len(child_pids) < 2:
            raise AssertionError("expected two child pids, got %r" % child_pids)
        tui.send_key("C-x")
        time.sleep(0.1)
        tui.send_key("C-k")
        tui.wait_text("Stopped 2 agents:", timeout=12, history=True, label="aggregate stop-all notice")
        tui.wait_until(lambda capture: len(agent_rows(capture)) == 0
                       and "↓ to select an agent" not in capture
                       and "enter to view" not in capture,
                       10, "agent rows cleared after stop-all")
        for pid in child_pids:
            tui.wait_pid_gone(pid, timeout=8)
        say("PASS stop-all: ctrl+x ctrl+k stopped both agents and cleared the list")
        tui.quit_pi()


def scenario_sentinel(width, height, resize_to=None):
    tag = "sentinel_%dx%d%s" % (width, height, "_resize" if resize_to else "")
    say("== sentinel: %dx%d (regular), five open/close cycles%s ==" %
        (width, height, " with resize to %dx%d" % resize_to if resize_to else ""))
    with LiveTUI(tag, width, height, mode="regular", prompt="AV_SENTINEL_START", child_delay_ms=5000) as tui:
        tui.wait_text("Inspect and report on the agent view layout", timeout=20, label="sentinel agent started")
        tui.wait_text("MAIN_LIVE_00", timeout=12, history=True, label="main streaming output")
        if tui.sentinel not in tui.history():
            raise AssertionError("pre-Pi sentinel missing at startup")
        if tui.exit_sentinel in tui.history():
            raise AssertionError("Pi exited before sentinel test")
        initial = tui.screen()
        assert_agent_rows(initial, width, "%dx%d initial list" % (width, height),
                          expected_tasks=["Inspect and report on the agent view layout"])
        current_width = width
        current_height = height
        for cycle in range(5):
            overlay = tui.open_overlay("coder")
            assert_overlay_screen(overlay, current_width, "%dx%d cycle %d overlay" %
                                  (current_width, current_height, cycle + 1),
                                  task="Inspect and report on the agent view layout")
            tui.close_overlay_to_main_editor("coder")
            if tui.sentinel not in tui.history():
                raise AssertionError("pre-Pi sentinel lost in cycle %d" % (cycle + 1))
            after_close = tui.screen()
            assert_agent_rows(after_close, current_width, "%dx%d cycle %d main list" %
                              (current_width, current_height, cycle + 1),
                              expected_tasks=["Inspect and report on the agent view layout"])
        tui.wait_text("MAIN_OUTPUT_DONE", timeout=20, history=True, label="main streaming output done")
        history = tui.history()
        for sentinel in [tui.sentinel, "MAIN_LIVE_00", "MAIN_LIVE_39", "MAIN_OUTPUT_DONE"]:
            if sentinel not in history:
                raise AssertionError("sentinel test lost %r from history\n%s" % (sentinel, history[-4000:]))
        if tui.sentinel in tui.screen():
            pass  # Regular mode may keep it visible or only in scrollback.
        say("PASS sentinel %dx%d: five open/close cycles, sentinel + main output kept, no wrapped rows/hints" %
            (width, height))
        tui.quit_pi()
        if tui.sentinel not in tui.history():
            raise AssertionError("pre-Pi sentinel missing after clean exit")
        if resize_to:
            # Pi 1.12 regular mode clears scrollback when a live terminal resize reflows
            # the transcript, so the one resize is exercised at the shell with the
            # pre-Pi sentinel in tmux scrollback; the 130x45 Pi run is its own scenario.
            tui.resize(resize_to[0], resize_to[1])
            time.sleep(0.2)
            if tui.sentinel not in tui.history():
                raise AssertionError("pre-Pi sentinel lost across the shell resize")
            say("PASS resize: tmux pane resized %dx%d -> %dx%d with pre-Pi sentinel intact" %
                (width, height, resize_to[0], resize_to[1]))


def scenario_fullscreen():
    say("== fullscreen: 80x24, overlay opens and main transcript stays intact ==")
    with LiveTUI("fullscreen", 80, 24, mode="fullscreen", prompt="AV_SENTINEL_START",
                 child_delay_ms=5000) as tui:
        tui.wait_text("Inspect and report on the agent view layout", timeout=20, label="fullscreen agent row")
        initial = tui.screen()
        assert_agent_rows(initial, 80, "fullscreen initial list",
                          expected_tasks=["Inspect and report on the agent view layout"])
        overlay = tui.open_overlay("coder")
        assert_overlay_screen(overlay, 80, "fullscreen overlay",
                              task="Inspect and report on the agent view layout")
        tui.close_overlay_to_main_editor("coder")
        tui.wait_until(lambda capture: "MAIN_DISPATCHED" in capture or "MAIN_LIVE_" in capture,
                       12, "fullscreen main transcript output after overlay close")
        main_screen = tui.screen()
        assert_screen_width(main_screen, 80, "fullscreen main screen")
        tui.quit_pi()
        history = tui.history()
        if tui.sentinel not in history:
            raise AssertionError("pre-Pi sentinel missing after fullscreen exit\n%s" % history[-4000:])
        if "Inspect and report on the agent view layout" not in history and "MAIN_DISPATCHED" not in history:
            raise AssertionError("main transcript missing after fullscreen exit\n%s" % history[-4000:])
        say("PASS fullscreen: overlay opened, main transcript intact, sentinel survived exit")


def main():
    if not shutil.which("tmux"):
        raise SystemExit("tmux is required for the live agent-view test")
    if not shutil.which("pi"):
        raise SystemExit("pi is required for the live agent-view test")
    if not PROVIDER.exists():
        raise SystemExit("missing fixture provider: %s" % PROVIDER)
    started = time.monotonic()
    failed = []
    for name, scenario in [
        ("flow", scenario_flow),
        ("stop-all", scenario_stop_all),
        ("sentinel 80x24", lambda: scenario_sentinel(80, 24, resize_to=(130, 45))),
        ("sentinel 130x45", lambda: scenario_sentinel(130, 45)),
        ("fullscreen", scenario_fullscreen),
    ]:
        # A failed scenario is noted and the others still run.
        try:
            scenario()
        except AssertionError as error:
            say("FAIL %s: %s" % (name, error))
            failed.append("%s: %s" % (name, str(error).splitlines()[0]))
    if failed:
        raise SystemExit("LIVE AGENT-VIEW CHECKS FAILED: %s" % "; ".join(failed))
    say("ALL LIVE AGENT-VIEW CHECKS PASSED (including STALE-ROW check) in %.1fs" %
        (time.monotonic() - started))


if __name__ == "__main__":
    main()
