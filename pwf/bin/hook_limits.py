"""What Pi does not run of a carried hook, known at the conversion already.

The extension applies the same limits (hookFault in pwf/plugin/hooks.ts and pwf/plugin/
regex-cost.ts); tests/fixtures/hook-limits.json holds both to it.
"""
import math
import re

MAX_LIST_BYTES = 1024 * 1024
MAX_HOOKS = 1000
MAX_MATCHER_CHARS = 1000
MAX_COMMAND_CHARS = 2000
MAX_PATTERN_CHARS = 1000

NAME_LENGTH = 128
COST_LIMIT = 3.2
PLAIN_WORDS = re.compile(r"\((?:\?:)?([\w-]+(?:\|[\w-]+)*)\)", re.ASCII)
GROUP_HEAD = re.compile(r"\?(?:[:=!]|<[=!]|<[^>]*>|[a-z-]*:)")
QUANTIFIER = re.compile(r"(?:([*+?])|\{([0-9]+)(,?)([0-9]*)\})\??")
TOKENS = re.compile(r"^(?:[A-Za-z0-9_\-\s,|]|(?<![^\s,|])\*(?![^\s,|]))+\Z")


def _choices(count):
    return math.log(count) / math.log(NAME_LENGTH)


def _plain_words(text):
    match = PLAIN_WORDS.match(text)
    if not match:
        return None
    words = match.group(1).split("|")
    for at, word in enumerate(words):
        if any(place != at and other.startswith(word) for place, other in enumerate(words)):
            return None
    return match


def regex_cost(given):
    """How badly this expression can backtrack; see regexCost in pwf/plugin/regex-cost.ts."""
    pattern = re.sub(r"(?<!\\)\.\*\??\Z", "", given)
    place = [0]

    def alternatives(depth):
        if depth > 20:
            return float("inf")
        branches, worst, total = 1, 0.0, 0.0
        while place[0] < len(pattern) and pattern[place[0]] != ")":
            ch = pattern[place[0]]
            if ch == "|":
                place[0] += 1
                branches += 1
                worst, total = max(worst, total), 0.0
                continue
            start = place[0]
            place[0] += 1
            inner = 0.0
            words = _plain_words(pattern[start:]) if ch == "(" else None
            if ch == "\\":
                if re.match(r"[1-9k]", pattern[place[0]:place[0] + 1]):
                    inner = 1.0
                place[0] += 1
            elif ch == "[":
                while place[0] < len(pattern) and pattern[place[0]] != "]":
                    place[0] += 2 if pattern[place[0]] == "\\" else 1
                place[0] += 1
            elif words:
                place[0] = start + len(words.group(0))
                if pattern[place[0]:place[0] + 1] in ("*", "+", "{"):
                    inner = 0.01
            elif ch == "(":
                head = GROUP_HEAD.match(pattern[place[0]:place[0] + 80])
                if head:
                    place[0] += len(head.group(0))
                inner = alternatives(depth + 1)
                place[0] += 1
            quantifier = QUANTIFIER.match(pattern[place[0]:place[0] + 40])
            if quantifier:
                place[0] += len(quantifier.group(0))
                sign, low, comma, high = quantifier.groups()
                if sign:
                    most = 1 if sign == "?" else float("inf")
                elif comma:
                    most = int(high) if high else float("inf")
                else:
                    most = int(low)
                if most > 1:
                    if inner > 0 or 1000 < most < float("inf"):
                        return float("inf")
                    inner = 1.0 if sign or comma else 0.01
                else:
                    inner += _choices(2)
            total += inner
        return max(worst, total) + _choices(branches)

    cost = alternatives(0)
    return float("inf") if place[0] < len(pattern) else cost


def matcher_fault(matcher):
    if not isinstance(matcher, str):
        return "its matcher is not a text"
    if len(matcher) > MAX_MATCHER_CHARS:
        return "its matcher is longer than %d characters" % MAX_MATCHER_CHARS
    if matcher.strip() in ("", "*") or TOKENS.match(matcher):
        return None
    if regex_cost(matcher) > COST_LIMIT:
        return "its matcher can take too long: use fewer *, + and ?, and no repeated group that repeats inside"
    # What Python reads and JavaScript does not, and the other way round.
    if re.search(r"\(\?(?:P|#|\(|[aiLmsux-]+\))", matcher):
        return "its matcher is no regular expression of JavaScript"
    try:
        re.compile(re.sub(r"\(\?<(?![=!])", "(?P<", matcher))
    except (re.error, OverflowError):
        return "its matcher is no regular expression of JavaScript"
    return None


def milliseconds(seconds):
    """A timeout as a whole number, so that 30 and 30.0 are the same in every language."""
    return "null" if seconds is None else str(int(math.floor(seconds * 1000 + 0.5)))


def hook_fault(hook):
    """Why Pi cannot run this hook, or None. The other hooks of the list are not touched by it."""
    if not isinstance(hook, dict):
        return "it is no hook entry"
    if not isinstance(hook.get("event"), str) or not hook["event"].strip():
        return "it names no event"
    matcher = hook.get("matcher")
    fault = matcher_fault("" if matcher is None else matcher)
    if fault:
        return fault
    if not isinstance(hook.get("command"), str) or not hook["command"].strip():
        return "it has no command"
    args = hook.get("args")
    if args is not None and not (isinstance(args, list) and all(isinstance(arg, str) for arg in args)):
        return "its args are no list of texts"
    env = hook.get("env")
    if env is not None and not (isinstance(env, dict) and all(isinstance(value, str) for value in env.values())):
        return "its env is no table of texts"
    if len(hook["command"]) + sum(len(arg) + 1 for arg in args or []) + sum(
            len(key) + len(value) + 2 for key, value in (env or {}).items()) > MAX_COMMAND_CHARS:
        return "its command is longer than %d characters: put it into a script" % MAX_COMMAND_CHARS
    timeout = hook.get("timeoutSec")
    if timeout is not None and (isinstance(timeout, bool) or not isinstance(timeout, (int, float))
                                or not 0 < timeout < float("inf")):
        return "its timeout is no positive number"
    if not isinstance(hook.get("async", False), bool):
        return "its async is not true or false"
    if hook.get("onFailure") not in (None, "block", "report"):
        return "its onFailure is not block or report"
    scope = hook.get("scope")
    if scope is not None and (not isinstance(scope, dict) or scope.get("kind") not in ("project", "skill", "agent")
                              or (scope["kind"] != "project" and not scope.get("name"))):
        return "its scope cannot be read"
    return None


def pattern_fault(pattern):
    """Why a deny rule's pattern cannot be read, or None."""
    if len(pattern) > MAX_PATTERN_CHARS:
        return "deny rule is longer than %d characters" % MAX_PATTERN_CHARS
    for body in re.findall(r"\[([!^]?\]?[^\]]*)\]", pattern):
        try:
            re.compile("[%s]" % re.sub(r"[\\\]\[]", r"\\\g<0>", re.sub(r"^!", "^", body)))
        except re.error:
            return "deny rule has a character class that cannot be read"
    return None
