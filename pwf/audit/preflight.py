#!/usr/bin/env python3
"""Audit-facing Pi preflight detectors shared with `pwf preflight` and ratchet."""
import host_engine


def check_config(root):
    return host_engine.check_config(root)


def check_agents(root):
    return host_engine.check_agents(root)


def check_skills(root):
    return host_engine.check_skills(root)


def check_chart(root):
    return host_engine.check_chart(root)


def run(argv):
    return host_engine.run("preflight", argv)


def main(argv):
    return run(argv)
