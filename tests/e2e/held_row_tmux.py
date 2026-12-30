#!/usr/bin/env python3
"""Live tmux proof for a held row: hold one job, type "go", work it, one juror. Then: a go that
answers an offer, also after /reload, that goes on after Esc, or that is typed while a turn runs leaves
the job held, and one that is taken back with Alt+Up counts for nothing.

Python 3.6+ stdlib only. Reuses the isolated LiveTUI session of agent_view_tmux.py
(own tmux server, temp HOME, agent dir, session dir and install) with gate, loop and
jury ON. The user's messages are typed through tmux, so Pi reports them as
"interactive". A scripted provider plays the main model and the juror; no network.
"""
from __future__ import print_function

import json
import os
from pathlib import Path
import shlex
import shutil
import signal
import sys
import time

sys.path.insert(0, str(Path(__file__).resolve().parent))
import agent_view_tmux
from agent_view_tmux import LiveTUI, process_running, say

PROVIDER = agent_view_tmux.ROOT / "tests" / "e2e" / "fixtures" / "held-row-provider.ts"
# Keep in step with ROW, HELD_REPLY and FINAL_REPLY in held-row-provider.ts. The one row
# holds the user's whole message.
ROW = ("Add a function sub(a, b) to calc.py and check it by running it. "
       "Do not start yet, wait until I write again.")
HELD_REPLY = "Held until you write."
FINAL_REPLY = "sub works: 5 - 3 gives 2."
STOP_LINE = "Stop says: WIDEN work claim · needed touch · opened"
CALC = "def add(a, b):\n    return a + b\n"
# More main requests than this in one session is a loop that does not end by itself.
RUNAWAY_REQUESTS = 25


def read_jsonl(path):
    records = []
    for line in path.read_text(encoding="utf-8").splitlines():
        try:
            records.append(json.loads(line))
        except ValueError:
            continue  # a line that is still being written
    return records


class HeldRowTUI(LiveTUI):
    """LiveTUI with the held-row provider and with gate, loop and jury switched on."""

    def __init__(self, script=""):
        self.root = None
        try:
            LiveTUI.__init__(self, "held-row", 140, 45)
            for name in ["PI_WORKFORCE_GATE", "PI_WORKFORCE_LOOP", "PI_WORKFORCE_JURY"]:
                self.env.pop(name)
            temp = self.root / "tmp"
            temp.mkdir()
            self.env.update({
                # Not the user's temp folder. The slot and queue folders are LiveTUI's own.
                "TMPDIR": str(temp),
                "PWF_PROVIDER_EXTENSION": str(PROVIDER),
                "PWF_HELD_SCRIPT": script,
                # Only the row's own docket may seat a juror here, never the random blind sample.
                "PI_WORKFORCE_BLIND_SAMPLE": "0",
            })
            (self.project / "calc.py").write_text(CALC, encoding="utf-8")
        except BaseException:
            if self.root is not None:
                shutil.rmtree(str(self.root), ignore_errors=True)
            raise

    def __enter__(self):
        try:
            return LiveTUI.__enter__(self)
        except BaseException:
            self.cleanup()  # __exit__ does not run when __enter__ fails
            raise

    def start(self):
        args = [
            "pi", "--agent-dir", str(self.agent), "--session-dir", str(self.sessions),
            "--session-id", "av-" + self.tag, "--no-mcp", "--offline",
            "--model", "pwf-heldrow/scripted-held", "--thinking", "low",
            "--tui-mode", self.mode, "-e", str(PROVIDER),
        ]
        # The shell stays after Pi exits, so quit_pi can read the exit line.
        command = "%s; printf '%s_%%s\\n' \"$?\"; exec bash --noprofile --norc" % (
            " ".join(shlex.quote(arg) for arg in args), self.exit_sentinel)
        self.tmux("new-session", "-d", "-s", self.session,
                  "-x", str(self.width), "-y", str(self.height),
                  "-c", str(self.project), command, check=True)
        self.started = True

    def owned_pids(self):
        """Traced Pi processes (main and juror) that still run with this test's agent dir."""
        marker = ("PI_CODING_AGENT_DIR=" + str(self.agent)).encode("utf-8")
        owned = []
        for pid in sorted(set(record["pid"] for record in self.trace())):
            try:
                environ = Path("/proc/%d/environ" % pid).read_bytes()
            except (IOError, OSError):
                continue
            if marker in environ.split(b"\0") and process_running(pid):
                owned.append(pid)
        return owned

    def cleanup(self):
        pids = self.owned_pids()
        socket_path = self.tmux("display-message", "-p", "#{socket_path}").stdout.decode("utf-8").strip()
        LiveTUI.cleanup(self)
        deadline = time.monotonic() + 3.0
        while time.monotonic() < deadline and any(process_running(pid) for pid in pids):
            time.sleep(0.05)
        for pid in pids:
            if process_running(pid):
                try:
                    os.kill(pid, signal.SIGKILL)
                except OSError:
                    pass
        # A process that was still ending may have written again.
        shutil.rmtree(str(self.root), ignore_errors=True)
        if os.path.basename(socket_path) == self.socket and os.path.exists(socket_path):
            os.unlink(socket_path)

    # What Pi and Workforce recorded.

    def events(self, kind):
        return [record for record in self.trace() if record.get("kind") == kind and not record.get("child")]

    def main_requests(self):
        return [record for record in self.requests() if not record.get("child")]

    def rows(self, folder):
        """(file name, ask, status) of every row under .pi/workforce/<folder>."""
        found = []
        for path in sorted((self.project / ".pi" / "workforce" / folder).glob("*.json")):
            data = json.loads(path.read_text(encoding="utf-8"))
            for item in data.get("items") or []:
                if not item.get("channel"):
                    found.append((path.name, item.get("ask"), item.get("status")))
        return found

    def issue_files(self):
        folder = self.project / ".pi" / "workforce" / "issues"
        return sorted(path.name for path in folder.glob("av-%s.i*.json" % self.tag))

    def jury_records(self):
        records = []
        for path in sorted((self.project / ".pi" / "workforce" / "jury").glob("*.jsonl")):
            records.extend(read_jsonl(path))
        return records

    def session_entries(self):
        """Entries of the main session file; the juror has its own file in the same folder."""
        for path in sorted(self.sessions.rglob("*.jsonl")):
            entries = read_jsonl(path)
            if entries and entries[0].get("id") == "av-" + self.tag:
                return entries
        return []

    # Steps.

    def wait_settled(self, count, timeout, label):
        """Wait until Pi said `count` times that it will not go on by itself."""
        def settled(_capture):
            if len(self.main_requests()) > RUNAWAY_REQUESTS:
                raise AssertionError("%s: the loop goes on without end: %d main requests%s" % (
                    label, len(self.main_requests()), self.failure_context()))
            return len(self.events("agent_settled")) >= count
        self.wait_until(settled, timeout, label)

    def type_message(self, text):
        self.send_literal(text)
        self.wait_text(text, label="typed text %r in the editor" % text)
        self.send_key("Enter")


def check_held(tui):
    problems = []
    issues = tui.issue_files()
    if len(issues) != 1:
        problems.append("the held message must open one issue, got %r" % issues)
    for folder in ["issues", "asks"]:
        rows = tui.rows(folder)
        if [row[1:] for row in rows] != [(ROW, "held")]:
            problems.append("the held row in %s must be the job with status 'held', got %r" % (folder, rows))
    if (tui.project / "calc.py").read_text(encoding="utf-8") != CALC:
        problems.append("calc.py changed while the job was held")
    return problems


def check_done(tui, held_issues, held_requests, held_jury):
    problems = []
    issues = tui.issue_files()
    if issues != held_issues:
        problems.append("\"go\" must not open a new issue: before %r, after %r" % (held_issues, issues))
    original = [row for row in tui.rows("issues") if row[0] == held_issues[0]]
    if original != [(held_issues[0], ROW, "done")]:
        problems.append("the original row must be done, got %r" % original)
    # The asks checklist of a closed issue is removed; one that still exists may hold no open row.
    for folder in ["issues", "asks"]:
        left = [row for row in tui.rows(folder) if row[2] != "done"]
        if left:
            problems.append("no row in %s may be left open or held, got %r" % (folder, left))
    # The held turn's own reply is judged too, before "go"; the work must add exactly one.
    seats = [(record.get("status"), record.get("seats")) for record in tui.jury_records()[held_jury:]]
    if seats != [("judged", ["touch"])]:
        problems.append("\"go\" must add exactly one juror record, with the seat touch, got %r" % seats)

    entries = tui.session_entries()
    typed = [index for index, entry in enumerate(entries)
             if (entry.get("message") or {}).get("role") == "user"]
    after = entries[typed[1]:] if len(typed) > 1 else []
    stops = [(entry.get("data") or {}).get("widen") for entry in after
             if entry.get("customType") == "workforce-stop"]
    if stops != [STOP_LINE]:
        problems.append("one Stop line %r expected after \"go\", got %r" % (STOP_LINE, stops))
    steps = [record.get("step") for record in tui.main_requests()[held_requests:]]
    # The dispatch guard stops the first change in main once and allows the exact retry.
    if steps not in (["bash", "workforce_done", "text"], ["bash", "bash", "workforce_done", "text"]):
        problems.append("\"go\" must be one turn of work, tick and answer with no continuation, got %r" % steps)
    calc = (tui.project / "calc.py").read_text(encoding="utf-8")
    if calc != CALC + "def sub(a, b):\n    return a - b\n":
        problems.append("the work was not done once in calc.py: %r" % calc)
    return problems


def report(tui, problems, step):
    if problems:
        raise AssertionError("%s:\n- %s%s" % (step, "\n- ".join(problems), tui.failure_context()))


def scenario_held_row():
    say("== held row: hold one job, type \"go\", work it, one juror (gate, loop, jury on) ==")
    with HeldRowTUI() as tui:
        tui.wait_until(lambda capture: tui.events("session_start") and "scripted-held" in capture,
                       30, "Pi ready for input")
        tui.type_message(ROW)
        tui.wait_settled(1, 30, "Pi idle after the held turn")
        report(tui, check_held(tui), "after the held turn")
        tui.wait_text(HELD_REPLY)
        held_issues = tui.issue_files()
        held_requests = len(tui.main_requests())
        held_jury = len(tui.jury_records())
        say("held: row waiting, calc.py untouched, juror records so far: %d" % held_jury)

        tui.type_message("go")
        tui.wait_settled(2, 60, "Pi idle after \"go\"")
        inputs = [(record.get("inputSource"), record.get("text")) for record in tui.events("input")]
        if inputs != [("interactive", ROW), ("interactive", "go")]:
            raise AssertionError("Pi must report both typed messages as interactive, got %r" % inputs)
        tui.wait_text(FINAL_REPLY)
        report(tui, check_done(tui, held_issues, held_requests, held_jury), "after \"go\"")
        tui.wait_text(STOP_LINE, history=True, label="the Stop line on the terminal")
        tui.quit_pi()
        # Nothing may have run between the checks and the exit.
        report(tui, check_done(tui, held_issues, held_requests, held_jury), "after the exit")
    say("PASS held row: same issue, row done, one new juror (touch), Stop line, Pi idle after one turn")


def scenario_other_go():
    say("== held row: a go for an offer, for stopped work and for a reply that still runs leave it held, \"go\" frees it ==")
    with HeldRowTUI("other") as tui:
        tui.wait_until(lambda capture: tui.events("session_start") and "scripted-held" in capture,
                       30, "Pi ready for input")
        settled = [0]

        def turn(text, reply):
            settled[0] = len(tui.events("agent_settled"))
            tui.type_message(text)
            tui.wait_settled(settled[0] + 1, 60, "Pi idle after %r" % text)
            tui.wait_text(reply, history=True)

        def still_held(step):
            rows = [row[2] for row in tui.rows("issues") if row[1] == ROW]
            if rows != ["held"] or (tui.project / "calc.py").read_text(encoding="utf-8") != CALC:
                report(tui, ["the job must still be held and not begun, got %r" % rows], step)

        turn(ROW, HELD_REPLY)
        turn("What does add do?", "I can add a docstring if you like.")
        starts = len(tui.events("session_start"))
        tui.type_message("/reload")
        tui.wait_until(lambda capture: len(tui.events("session_start")) > starts, 30, "Pi ready after /reload")
        turn("yes, go ahead", "The docstring is noted.")
        still_held("after \"yes, go ahead\" to an offer, over a reload")

        settled = [len(tui.events("agent_settled"))]
        tui.type_message("Write the guide for version two.")
        tui.wait_until(lambda capture: any(record.get("step") == "wait" for record in tui.main_requests()),
                       30, "the reply that waits")
        tui.send_key("Escape")
        tui.wait_settled(settled[0] + 1, 30, "Pi idle after Esc")
        turn("go ahead", "The guide is finished.")
        still_held("after \"go ahead\" to stopped work")

        settled = [len(tui.events("agent_settled"))]
        tui.type_message("Write the index for it.")
        tui.wait_text("Shall I sort it too?")
        before = len(tui.main_requests())
        tui.type_message("Go.")
        tui.wait_settled(settled[0] + 1, 60, "Pi idle after a go typed while a reply runs")
        still_held("after \"Go.\" to a reply that still ran")
        typed = tui.events("input")[-1]
        if (typed.get("text"), typed.get("queued")) != ("Go.", "steer"):
            report(tui, ["Pi must have queued the go, got %r" % typed], "the go typed while a reply runs")
        # The request that answers this go brings the line, once.
        told = [record.get("told") for record in tui.main_requests()]
        if told[before] != told[before - 1] + 1 or told[-1] != told[before]:
            report(tui, ["the model must be told once, with this message, that the job is still held, got %r" % told],
                   "the go typed while a reply runs")
        tui.wait_text("The index is sorted.", history=True)

        # The same, but he takes the go back before the reply ends: nothing is freed and nothing is said.
        settled = [len(tui.events("agent_settled"))]
        tui.type_message("Write the glossary for it.")
        tui.wait_text("The glossary is written.")
        tui.type_message("go")
        tui.wait_until(lambda capture: tui.events("queued"), 30, "the go in Pi's queue")
        still_held("while \"go\" waits in the queue")
        tui.send_key("M-Up")
        # The reply ends when Pi's queue is empty again.
        tui.wait_settled(settled[0] + 1, 60, "Pi idle after the go was taken back")
        still_held("after \"go\" was taken back with Alt+Up")
        if tui.main_requests()[-1].get("told") != told[-1]:
            report(tui, ["a go that he took back brings no line"], "the go taken back")
        tui.send_key("C-u")

        turn("go", FINAL_REPLY)
        rows = [row[2] for row in tui.rows("issues") if row[1] == ROW]
        if rows != ["done"]:
            report(tui, ["\"go\" must free the job, got %r" % rows], "after \"go\"")
        say("told in the running turn: %r of %d requests" % (told, len(tui.main_requests())))
        tui.quit_pi()
    say("PASS held row: three goes for something else left it held, \"go\" freed it")


def main():
    for program in ["tmux", "pi"]:
        if not shutil.which(program):
            raise SystemExit("%s is required for the live held-row test" % program)
    # Turn a plain kill into an exception, so that the cleanup still runs.
    signal.signal(signal.SIGTERM, lambda _signal, _frame: sys.exit(143))
    started = time.monotonic()
    scenario_held_row()
    scenario_other_go()
    say("LIVE HELD-ROW CHECK PASSED in %.1fs" % (time.monotonic() - started))


if __name__ == "__main__":
    main()
