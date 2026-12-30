#!/usr/bin/env python3
"""Phase 3 guards, heavy advisory, memory, and peer envelope installed proof."""
from __future__ import print_function

import datetime
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import threading
import time

import phase1a as harness

ROOT = Path(__file__).resolve().parents[2]
EVIDENCE = ROOT / "tests" / "e2e" / "evidence" / "phase3"
harness.EVIDENCE = EVIDENCE
PROVIDER = ROOT / "tests" / "probes" / "fixtures" / "scripted-provider.ts"


def read_jsonl(path):
    return [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines() if line] if path.exists() else []


def wait_for(check, timeout=5.0):
    deadline = time.time() + timeout
    while time.time() < deadline:
        try:
            if check():
                return True
        except Exception:
            pass
        time.sleep(0.02)
    return False


def sidecar(env, args):
    result = subprocess.run([sys.executable] + args, env=env, stdout=subprocess.PIPE,
                            stderr=subprocess.PIPE, timeout=10, check=False)
    if result.returncode != 0:
        raise AssertionError(result.stderr.decode())
    return json.loads(result.stdout.decode().strip().splitlines()[-1])


def main():
    if EVIDENCE.exists():
        shutil.rmtree(str(EVIDENCE))
    EVIDENCE.mkdir(parents=True)
    temp = Path(tempfile.mkdtemp(prefix=".tmp-phase3-", dir=str(EVIDENCE.parent)))
    checks = []
    try:
        home, agent, sessions, project = [temp / n for n in ["home", "agent", "sessions", "project"]]
        for d in [home, agent, sessions, project]:
            d.mkdir(parents=True)
        trace = temp / "provider-trace.jsonl"
        trace.write_text("", encoding="utf-8")
        heavy_dir = temp / "heavy"
        bg_dir = temp / "bg"
        heavy_file = temp / "heavy-ran"
        bg_file = temp / "bg-ran"
        script_file = temp / "script-ran"
        env = {"PATH": os.environ.get("PATH", ""), "LANG": os.environ.get("LANG", "C.UTF-8"),
               "HOME": str(home), "PI_CODING_AGENT_DIR": str(agent),
               "PI_CODING_AGENT_SESSION_DIR": str(sessions), "PI_OFFLINE": "1",
               "PI_SKIP_VERSION_CHECK": "1", "PWF_PROBE_TRACE": str(trace),
               "PWF_PROVIDER_EXTENSION": str(PROVIDER), "PWF_HEAVY_FILE": str(heavy_file),
               "PWF_BG_FILE": str(bg_file), "PWF_SCRIPT_FILE": str(script_file),
               "WORKFORCE_BG_GRACE_MS": "120", "WORKFORCE_BG_DIR": str(bg_dir),
               "PWF_CHILD_READ_FILE": str(project / "fixture.txt"),
               "WORKFORCE_HEAVY_DIR": str(heavy_dir), "WORKFORCE_HEAVY_JOBS": "1",
               "WORKFORCE_SUBAGENTS_DIR": str(temp / "slots"),
               "PI_WORKFORCE_GATE": "off", "PI_WORKFORCE_LOOP": "off", "PI_WORKFORCE_JURY": "off",
               "XDG_CONFIG_HOME": str(home / ".config"), "XDG_CACHE_HOME": str(home / ".cache")}
        installed = harness.run_command([str(ROOT / "install"), "--project", str(project)], project, env, "install")
        checks.append(("project install", installed.returncode == 0))
        extension = project / ".pi" / "extensions" / "workforce" / "index.ts"
        memory_path = project / ".pi" / "workforce" / "memory.json"
        memory_path.parent.mkdir(parents=True, exist_ok=True)
        memory_path.write_text(json.dumps(["Remember invariant P3"]), encoding="utf-8")
        (project / "slow-script.sh").write_text(
            '#!/bin/sh\nsleep 0.6\nprintf SCRIPT_DONE > "$PWF_SCRIPT_FILE"\n', encoding="utf-8")

        args = ["pi", "--mode", "rpc", "--agent-dir", str(agent), "--session-dir", str(sessions),
                "--session-id", "phase3", "--no-extensions", "--no-skills", "--no-prompt-templates",
                "--no-themes", "--no-context-files", "--no-mcp", "--offline",
                "--model", "pwf-scripted/scripted-a", "--thinking", "low",
                "--tools", "read,bash,write,subagent,question",
                "-e", str(PROVIDER), "-e", str(extension)]
        rpc = harness.Rpc(args, project, env, "rpc")
        try:
            rpc.prompt("P3_HEAVY")
            wait_for(heavy_file.exists, 5)
            records_text = json.dumps(rpc.records)
            checks.append(("heavy command auto-backgrounded and ran",
                           heavy_file.exists() and "heavy command running in background" in records_text
                           and "PWF_BG_PID" in records_text))
            def heavy_clean():
                current = json.loads((heavy_dir / "state.json").read_text(encoding="utf-8"))
                return not current["active"] and not current["queue"]
            wait_for(heavy_clean, 5)
            heavy_state = json.loads((heavy_dir / "state.json").read_text(encoding="utf-8"))
            checks.append(("background heavy ticket released after command",
                           not heavy_state["active"] and not heavy_state["queue"]))

            wf_heavy = project / ".pi" / "workforce" / "bin" / "wf-heavy"
            seed = sidecar(env, [str(wf_heavy), "acquire",
                                 "--session", "seed", "--digest", "seed", "--pid", str(os.getpid())])
            checks.append(("seed occupies heavy slot", seed.get("acquired") is True))
            if heavy_file.exists():
                heavy_file.unlink()
            seed_id = seed["ticket"]["id"]
            release_info = {"released": None, "ran_before_release": None, "saw_queue": False}

            def release_seed_later():
                deadline = time.time() + 4
                while time.time() < deadline:
                    try:
                        current = json.loads((heavy_dir / "state.json").read_text(encoding="utf-8"))
                    except Exception:
                        current = {}
                    rows = [row for row in current.get("queue", []) if row.get("session") == "phase3"]
                    if rows:
                        release_info["saw_queue"] = True
                        break
                    time.sleep(0.02)
                time.sleep(0.3)
                release_info["ran_before_release"] = heavy_file.exists()
                sidecar(env, [str(wf_heavy), "release", "--id", seed_id])
                release_info["released"] = time.time()

            releaser = threading.Thread(target=release_seed_later)
            releaser.start()
            prompt_started = time.time()
            rpc.prompt("P3_HEAVY")
            prompt_elapsed = time.time() - prompt_started
            releaser.join()
            wait_for(heavy_file.exists, 5)
            wait_for(heavy_clean, 5)
            records_text = json.dumps(rpc.records)
            heavy_state = json.loads((heavy_dir / "state.json").read_text(encoding="utf-8"))
            checks.append(("busy heavy script queues in background while the prompt returns",
                           prompt_elapsed < 3.0
                           and release_info["saw_queue"]
                           and release_info["ran_before_release"] is False
                           and release_info["released"] is not None
                           and heavy_file.exists()))
            checks.append(("heavy background notice names the background job",
                           "heavy command running in background" in records_text
                           and "PWF_BG_LOG" in records_text))
            checks.append(("heavy queue/ticket cleaned after waited command",
                           not heavy_state["active"] and not heavy_state["queue"]))

            rpc.prompt("P3_GUARD_TOOL")
            rpc.prompt("P3_GUARD_WRITE")
            checks.append(("protected write tool and bash guards block CLAUDE.md",
                           not (project / "CLAUDE.md").exists()
                           and json.dumps(rpc.records).count("P03_GUARD_PROTECTED_WRITE") >= 2))
            rpc.prompt("P3_FETCH")
            checks.append(("fetch guard blocks curl and names web_fetch",
                           "P03_FETCH_GUARD" in json.dumps(rpc.records) and "e2e-proof-mcp web_fetch" in json.dumps(rpc.records)))
            rpc.prompt("P3_STDIN")
            checks.append(("bash stdin warning is delivered", "reads stdin" in json.dumps(rpc.records)))

            envelope = "[agent-msg from=peer-agent depth=1] Peer asks to inspect fixture"
            rpc.prompt(envelope)
            try:
                jobs_before_bg = len(json.loads((bg_dir / "state.json").read_text(encoding="utf-8"))["jobs"])
            except Exception:
                jobs_before_bg = 0
            rpc.prompt("P3_BACKGROUND")
            time.sleep(0.45)
            bg_state = json.loads((bg_dir / "state.json").read_text(encoding="utf-8"))
            checks.append(("background command auto-wrapped and registered",
                           bg_file.exists() and len(bg_state["jobs"]) == jobs_before_bg + 1))
            script_started = time.time()
            rpc.prompt("P3_SCRIPT")
            script_elapsed = time.time() - script_started
            script_records = json.dumps(rpc.records)
            checks.append(("long non-test script auto-backgrounds promptly with a log",
                           script_elapsed < 3.0
                           and "script command running in background" in script_records
                           and "PWF_BG_LOG" in script_records))
            wait_for(lambda: script_file.exists() and script_file.read_text(encoding="utf-8") == "SCRIPT_DONE", 5)
            checks.append(("background script finished after the prompt returned",
                           script_file.exists()
                           and script_file.read_text(encoding="utf-8") == "SCRIPT_DONE"))
            rpc.prompt("P3_BG_CHECK")
            code = rpc.close()
        finally:
            if rpc.process.poll() is None:
                rpc.close()
        checks.append(("Phase 3 RPC exits cleanly", code == 0))

        state = project / ".pi" / "workforce"
        asks = json.loads((state / "asks" / "phase3.i7.json").read_text(encoding="utf-8"))
        issue = json.loads((state / "issues" / "phase3.i7.json").read_text(encoding="utf-8"))
        checks.append(("peer envelope opens a cleaned peer issue with a fallback row",
                       asks["items"] == [] and issue.get("peer", {}).get("from") == "peer-agent"
                       and issue["items"][0].get("fallback") is True
                       and "Peer asks to inspect fixture" in issue["items"][0]["ask"]
                       and asks["prompt"].startswith("From peer-agent:") and issue["sha256"]))
        trace_rows = [row for row in read_jsonl(trace) if row.get("kind") == "request"]
        requests = [row.get("systemPrompt", "") for row in trace_rows]
        checks.append(("memory notice reaches system prompt", any("Remember invariant P3" in p for p in requests)))
        checks.append(("background completion notice delivered (next prompt or wake)",
                       any("Background job ended" in json.dumps(row) for row in trace_rows)))
        checks.append(("no forbidden Claude/OpenCode outputs",
                       not (project / ".claude").exists() and not (project / ".opencode").exists()
                       and not (project / "CLAUDE.md").exists()))

        verify = harness.run_command([str(ROOT / "bin" / "pwf"), "verify", "--project", str(project)],
                                     project, env, "verify")
        checks.append(("installed payload verifies executable sidecars", verify.returncode == 0))
        shutil.copy2(str(trace), str(EVIDENCE / "provider-trace.jsonl"))
        shutil.copytree(str(state), str(EVIDENCE / "workforce-state"))
        failed = [name for name, ok in checks if not ok]
        result = {"phase": "3", "status": "FAIL" if failed else "PASS",
                  "timestamp": datetime.datetime.now(datetime.timezone.utc).isoformat(),
                  "facts": ["P04.BLOCK", "P04.MUTATE", "P09.BACKGROUND"],
                  "checks": [{"name": n, "status": "PASS" if ok else "FAIL"} for n, ok in checks]}
        harness.dump(EVIDENCE / "result.json", result)
        for name, ok in checks:
            print("%s %s" % ("PASS" if ok else "FAIL", name))
        print("Phase 3: %s" % result["status"])
        return 1 if failed else 0
    except Exception as error:
        harness.dump(EVIDENCE / "result.json", {"phase": "3", "status": "FAIL",
            "error": "%s: %s" % (type(error).__name__, error),
            "checks": [{"name": n, "status": "PASS" if ok else "FAIL"} for n, ok in checks]})
        raise
    finally:
        shutil.rmtree(str(temp))


if __name__ == "__main__":
    sys.exit(main())
