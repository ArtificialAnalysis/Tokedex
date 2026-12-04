"""Map a single agent turn to a `TaskClass`.

v1 is a cheap, deterministic heuristic over the tool the agent invoked, the shell
command it just ran, and keywords in the instruction text - good enough to
demonstrate routing and fast enough to run inline on every turn. With the
`TaskClassifier` protocol, you can use a trained classifier or one that calls
a language model without changing the router.
"""

from __future__ import annotations

import re
from collections.abc import Sequence
from typing import Protocol, runtime_checkable

from tokedex.adaptive.domain import TaskClass, TurnContext

# Coding-agent tool name (normalised, lowercased) -> task class.
_TOOL_CLASS: dict[str, TaskClass] = {
    "ls": TaskClass.FILE_NAV,
    "list_dir": TaskClass.FILE_NAV,
    "glob": TaskClass.FILE_NAV,
    "find": TaskClass.FILE_NAV,
    "tree": TaskClass.FILE_NAV,
    "read_file": TaskClass.FILE_NAV,
    "read": TaskClass.FILE_NAV,
    "view": TaskClass.FILE_NAV,
    "cat": TaskClass.FILE_NAV,
    "grep": TaskClass.CODE_SEARCH,
    "search": TaskClass.CODE_SEARCH,
    "search_files": TaskClass.CODE_SEARCH,
    "ripgrep": TaskClass.CODE_SEARCH,
    "rg": TaskClass.CODE_SEARCH,
    "edit": TaskClass.SIMPLE_EDIT,
    "str_replace": TaskClass.SIMPLE_EDIT,
    "str_replace_based_edit_tool": TaskClass.SIMPLE_EDIT,
    "text_editor": TaskClass.SIMPLE_EDIT,
    "notebookedit": TaskClass.SIMPLE_EDIT,
    # harbor names its coding tool "write_file", but routing_client normalizes it to
    # "write" before classify (routing_client._NORMALIZE) - both keys must map identically.
    "write": TaskClass.MULTI_FILE_EDIT,
    "write_file": TaskClass.MULTI_FILE_EDIT,
    "create_file": TaskClass.MULTI_FILE_EDIT,
    "new_file": TaskClass.MULTI_FILE_EDIT,
    "apply_patch": TaskClass.MULTI_FILE_EDIT,
    "multi_edit": TaskClass.MULTI_FILE_EDIT,
    "multiedit": TaskClass.MULTI_FILE_EDIT,
    "patch": TaskClass.MULTI_FILE_EDIT,
    "web_search": TaskClass.RETRIEVAL,
    "fetch_web_page": TaskClass.RETRIEVAL,
    "todowrite": TaskClass.PLANNING,
    "todo_write": TaskClass.PLANNING,
    "todo": TaskClass.PLANNING,
    "update_plan": TaskClass.PLANNING,
}

# Recent-window scores from ``recent.severity_of``. Soft is a non-zero exit
# without a traceback; hard is a recognisable exception; critical is OOM / refuse.
_SOFT_ERROR = 0.3
_HARD_ERROR = 0.7
_CRITICAL_ERROR = 1.0
# Early no-write turns are normal exploration, not a stall.
_SPIN_AFTER_TURNS = 10

# Cheap classes that a still-hot error window should not be allowed to keep.
_CHEAP_CLASSES = frozenset(
    {
        TaskClass.FILE_NAV,
        TaskClass.CODE_SEARCH,
        TaskClass.RETRIEVAL,
        TaskClass.SIMPLE_EDIT,
        TaskClass.OTHER,
    }
)

# --- tool-name morphology pass (unmapped, non-run_command tools) ---------------------
# tau-style harnesses auto-generate tool names (get_all_user_accounts_by_user_id_3847),
# so the exact tool map misses them; the verb prefix still tells read from write. A
# mutating verb must never classify here - it falls through to the keyword/size passes
# instead of being pinned to a (cheap-assigned) read class.
_TRAILING_ID_RE = re.compile(r"_\d+$")

_MUTATING_TOOL_PREFIXES: tuple[str, ...] = (
    "call_", "unlock_", "give_", "transfer_", "open_", "change_", "create_", "delete_",
    "update_", "set_", "send_", "post_", "add_", "cancel_", "close_", "log_",
)  # fmt: skip

_RETRIEVAL_TOOL_PREFIXES: tuple[str, ...] = (
    "get_", "list_", "read_", "view_", "lookup_", "query_", "find_", "kb_", "check_",
    "search", "fetch",
)  # fmt: skip


def _tool_morphology(tool: str) -> TaskClass | None:
    """Class from an unmapped tool name's shape (already lowercased), or None to fall through."""
    name = _TRAILING_ID_RE.sub("", tool)
    if name.startswith(_MUTATING_TOOL_PREFIXES):
        return None
    if name.startswith(_RETRIEVAL_TOOL_PREFIXES) or "_search" in name or "search_" in name:
        return TaskClass.RETRIEVAL
    return None


# Result-text markers that a `run_command` actually executed/tested/built code, rather
# than inspecting the filesystem. The router only sees the PREVIOUS tool's result (a
# lagged proxy), so it can never read the command it is about to route; the next best
# signal that an important command just ran is its output. When these appear, the
# follow-up turn interprets the result and decides the next move - the crux of a coding
# task - so it routes to the frontier. `ls`/`cat`-style inspection produces none of
# these and stays cheap. Applied only to `run_command`, so office `code_exec` is
# unaffected. First cut - tune against measured routing traces.
_EXEC_RESULT_MARKERS: tuple[str, ...] = (
    "traceback",
    "exception",
    "error:",
    "assertionerror",
    "syntaxerror",
    "importerror",
    "modulenotfounderror",
    "failed",
    "passed",
    "pytest",
    "collected",
    "exit code",
    "exit status",
    "non-zero",
    "segmentation fault",
    "core dumped",
    "command not found",
    "no such file",
    "permission denied",
    "undefined reference",
    "make:",
    "npm err",
    "panicked",
)


# --- shell-intent pass (run_command only) --------------------------------------------
# The lagged proxy also carries the COMMAND the agent just ran (ctx.last_command), a far
# stronger signal than its output: measured routed traces showed the cheap rung executing
# state-mutating shell commands under OTHER/FILE_NAV, inflating trajectories the frontier
# then pays to unwind. Policy: authoring (writes a file) routes up as an edit; anything
# not on the read-only allowlist is consequential and routes up as DEBUG; only commands
# we can vouch read-only fall through to the keyword/size passes (cheap-eligible).

# Crude compound split: `&&`, `;`, `|` (also splits `||`; empty segments are skipped),
# and newlines. Quoting/subshells are deliberately not parsed - a mis-split segment just
# fails the allowlist and routes up, which errs consequential (safe).
_SEGMENT_SPLIT_RE = re.compile(r"&&|\|\||[;|\n]")

# A `>`/`>>` redirect with an optional fd/& prefix and its target. Targets starting with
# `&` are fd dups (`2>&1`), not file writes.
_REDIRECT_RE = re.compile(r"(?:\d+|&)?>>?\s*(\S+)")

# Heredoc `<<` but not herestring `<<<` (a herestring feeds stdin, it writes nothing).
_HEREDOC_RE = re.compile(r"<<(?!<)")

_ENV_ASSIGNMENT_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*=")

_ENV_OPTIONS_WITH_VALUE = {"-u", "--unset", "-C", "--chdir", "-S", "--split-string"}

_SUDO_OPTIONS_WITH_VALUE = {
    "-C",
    "--close-from",
    "-g",
    "--group",
    "-h",
    "--host",
    "-p",
    "--prompt",
    "-r",
    "--role",
    "-t",
    "--type",
    "-u",
    "--user",
}

_TIMEOUT_OPTIONS_WITH_VALUE = {"-k", "--kill-after", "-s", "--signal"}

_GIT_ALWAYS_READONLY = frozenset({"status", "log", "diff", "show", "ls-files", "blame"})
_GIT_BRANCH_MUTATING = frozenset(
    {
        "-c",
        "-C",
        "-d",
        "-D",
        "-m",
        "-M",
        "--copy",
        "--delete",
        "--edit-description",
        "--move",
        "--set-upstream-to",
        "--track",
        "--unset-upstream",
    }
)
_GIT_REMOTE_READONLY = frozenset({"show", "get-url"})

# First tokens we can vouch read-only; everything else is consequential by our trace
# evidence. `echo`/`sed` are only safe without a file redirect / `-i`, but the authoring
# check runs first at the compound level, so those variants never reach this set.
_READONLY_COMMANDS: frozenset[str] = frozenset(
    {
        "ls", "cat", "head", "tail", "less", "more", "grep", "rg", "egrep", "fgrep",
        "find", "fd", "pwd", "cd", "which", "whereis", "type", "file", "stat", "wc",
        "du", "df", "tree", "env", "printenv", "ps", "echo", "sleep", "true", "date",
        "whoami", "uname", "md5sum", "sha256sum", "hexdump", "xxd", "strings", "diff",
        "awk", "sed", "sort", "uniq", "cut", "tr", "basename", "dirname", "realpath",
        "readlink",
    }
)  # fmt: skip


def _strip_sudo(tokens: list[str]) -> list[str]:
    tokens = tokens[1:]
    while tokens:
        option = tokens[0]
        if option == "--":
            return tokens[1:]
        if option in _SUDO_OPTIONS_WITH_VALUE:
            tokens = tokens[2:]
            continue
        if option.startswith(
            ("--close-from=", "--group=", "--host=", "--prompt=", "--role=", "--type=", "--user=")
        ):
            tokens = tokens[1:]
            continue
        if option.startswith("-"):
            tokens = tokens[1:]
            continue
        return tokens
    return tokens


def _strip_timeout(tokens: list[str]) -> list[str]:
    tokens = tokens[1:]
    while tokens:
        option = tokens[0]
        if option == "--":
            tokens = tokens[1:]
            break
        if option in _TIMEOUT_OPTIONS_WITH_VALUE:
            tokens = tokens[2:]
            continue
        if option.startswith(("--kill-after=", "--signal=")):
            tokens = tokens[1:]
            continue
        if option.startswith("-"):
            tokens = tokens[1:]
            continue
        break
    # The first non-option is timeout's duration; the next token is the command.
    return tokens[1:] if tokens else tokens


def _strip_wrappers(tokens: list[str]) -> list[str]:
    """Drop supported assignments/env/sudo/timeout wrappers to expose the command."""
    while tokens:
        head = tokens[0]
        if _ENV_ASSIGNMENT_RE.match(head):
            tokens = tokens[1:]
        elif head == "sudo":
            tokens = _strip_sudo(tokens)
        elif head == "timeout":
            tokens = _strip_timeout(tokens)
        elif head == "env":
            tokens = tokens[1:]
            while tokens:
                option = tokens[0]
                if option == "--":
                    tokens = tokens[1:]
                    break
                if _ENV_ASSIGNMENT_RE.match(option):
                    tokens = tokens[1:]
                    continue
                if option in _ENV_OPTIONS_WITH_VALUE:
                    tokens = tokens[2:]
                    continue
                if option.startswith(("--unset=", "--chdir=", "--split-string=")):
                    tokens = tokens[1:]
                    continue
                if option.startswith("-"):
                    tokens = tokens[1:]
                    continue
                break
        else:
            break
    return tokens


def _is_authoring(segment: str, heredoc_only: bool) -> bool:
    """A segment that writes a file: redirect to a non-/dev/null target, heredoc,
    `tee`, `sed -i`, `dd of=`. With ``heredoc_only`` only heredocs count; the other
    write forms fall through to the consequential/read-only checks instead."""
    if _HEREDOC_RE.search(segment):
        return True
    if heredoc_only:
        return False
    for target in _REDIRECT_RE.findall(segment):
        if not target.startswith("&") and target != "/dev/null":
            return True
    tokens = _strip_wrappers(segment.split())
    if not tokens:
        return False
    if tokens[0] == "tee":
        return True
    if tokens[0] == "sed" and any(
        token == "--in-place"
        or token.startswith("--in-place=")
        or token == "-i"
        or (token.startswith("-i") and len(token) > 2)
        for token in tokens[1:]
    ):
        return True
    if tokens[0] == "sort" and any(
        token == "-o" or token == "--output" or token.startswith("--output=")
        for token in tokens[1:]
    ):
        return True
    return tokens[0] == "dd" and any(t.startswith("of=") for t in tokens[1:])


def _is_readonly(segment: str) -> bool:
    tokens = _strip_wrappers(segment.split())
    if not tokens:
        return True  # an empty segment vouches for nothing and forbids nothing
    if tokens[0] == "git":
        if len(tokens) <= 1:
            return False
        subcommand = tokens[1]
        arguments = tokens[2:]
        if subcommand in _GIT_ALWAYS_READONLY:
            return True
        if subcommand == "branch":
            return not any(
                argument in _GIT_BRANCH_MUTATING
                or argument.startswith(
                    ("--set-upstream-to=", "--track=", "--delete=", "--move=", "--copy=")
                )
                for argument in arguments
            )
        if subcommand == "remote":
            return not arguments or arguments == ["-v"] or arguments[0] in _GIT_REMOTE_READONLY
        return False
    if tokens[0] == "find" and any(
        token in {"-delete", "-exec", "-execdir", "-ok", "-okdir"} for token in tokens[1:]
    ):
        return False
    return tokens[0] in _READONLY_COMMANDS


def _shell_intent(
    last_command: str | None, authoring_heredoc_only: bool = False
) -> TaskClass | None:
    """Class for the command the agent is reacting to, or None to fall through.

    Authoring anywhere in a compound wins (MULTI_FILE_EDIT); else any segment not on
    the read-only allowlist is consequential (DEBUG); an all-read-only command falls
    through to the keyword/size passes and stays cheap-eligible."""
    if not last_command:
        return None
    segments = [s for s in _SEGMENT_SPLIT_RE.split(last_command) if s.strip()]
    if any(_is_authoring(s, authoring_heredoc_only) for s in segments):
        return TaskClass.MULTI_FILE_EDIT
    if any(not _is_readonly(s) for s in segments):
        return TaskClass.DEBUG
    return None


# --- write-intent pass (code payloads) -----------------------------------------------
# Deliverables written INSIDE code (python open(...,'w'), .to_excel(), Presentation()
# saves) look consequential/read-only to the shell-intent pass, so measured GDPval
# traces show the cheap rung authoring the actual deliverable under DEBUG/RETRIEVAL.
# When the opt-in knob is set, any of these patterns in the previous turn's command or
# code payloads classifies MULTI_FILE_EDIT (decided_by "write_intent") - checked across
# ALL of that turn's tool calls, so authoring emitted alongside a trailing retrieval
# call never inherits the retrieval class.
_WRITE_INTENT_RE = re.compile(
    r"""open\s*\([^()]*,\s*(?:mode\s*=\s*)?['"][^'"]*[wax+][^'"]*['"]"""
    r"""|open\s*\([^()]*\bmode\s*=\s*['"][^'"]*[wax+][^'"]*['"]"""
    r"""|\.(?:write|writelines)\s*\("""
    r"""|\.to_excel\("""
    r"""|\.to_csv\("""
    r"""|\.savefig\("""
    r"""|\.save\("""
    r"""|\bPresentation\("""
    r"""|pd\.ExcelWriter"""
    r"""|json\.dump\("""  # json.dumps( does not match - it writes nothing
)


def _has_write_intent(code: str) -> bool:
    return bool(_WRITE_INTENT_RE.search(code))


def _payload_write_intent(ctx: TurnContext) -> bool:
    payloads = ctx.peer_commands or ((ctx.last_command,) if ctx.last_command else ())
    return any(_has_write_intent(p) for p in payloads)


# Size-fallback thresholds when no tool/keyword signal decided (see
# `HeuristicClassifier._fallback_by_size`); the input-token cuts are
# constructor-overridable for sensitivity screens.
_SIZE_AGENTIC_INPUT_TOKENS = 20_000
_SIZE_DEBUG_INPUT_TOKENS = 8_000
_SIZE_AGENTIC_OUTPUT_TOKENS = 4_000


# Keyword in instruction text -> task class (checked in order).
_KEYWORD_CLASS: list[tuple[tuple[str, ...], TaskClass]] = [
    (
        ("traceback", "stack trace", "exception", "failing test", "debug", "bug", "crash"),
        TaskClass.DEBUG,
    ),
    (
        ("design", "plan", "architecture", "approach", "strategy", "break this down"),
        TaskClass.PLANNING,
    ),
    (
        ("refactor", "implement", "build", "migrate", "rewrite", "across the codebase"),
        TaskClass.AGENTIC_MULTISTEP,
    ),
    (("rename", "fix typo", "update import", "tweak", "adjust"), TaskClass.SIMPLE_EDIT),
    (("where is", "find the", "locate", "which file", "search for"), TaskClass.CODE_SEARCH),
    (("list", "show files", "what files", "directory"), TaskClass.FILE_NAV),
]


@runtime_checkable
class TaskClassifier(Protocol):
    def classify(self, ctx: TurnContext) -> TaskClass: ...


class HeuristicClassifier:
    """Tool-first, then shell intent, then keyword, then a size-based fallback.

    The constructor knobs exist for sensitivity screens; every default reproduces
    the shipped behaviour, so a bare ``HeuristicClassifier()`` is unchanged.
    """

    def __init__(
        self,
        exec_result_markers: Sequence[str] | None = None,
        authoring_heredoc_only: bool = False,
        size_agentic_input_tokens: int | None = None,
        size_debug_input_tokens: int | None = None,
        demote_wait_turns: bool = False,
        write_intent: bool = False,
    ) -> None:
        self._exec_result_markers = (
            tuple(exec_result_markers) if exec_result_markers is not None else _EXEC_RESULT_MARKERS
        )
        self._authoring_heredoc_only = authoring_heredoc_only
        self._size_agentic_input_tokens = (
            size_agentic_input_tokens
            if size_agentic_input_tokens is not None
            else _SIZE_AGENTIC_INPUT_TOKENS
        )
        self._size_debug_input_tokens = (
            size_debug_input_tokens
            if size_debug_input_tokens is not None
            else _SIZE_DEBUG_INPUT_TOKENS
        )
        self._demote_wait_turns = demote_wait_turns
        self._write_intent = write_intent

    def classify(self, ctx: TurnContext) -> TaskClass:
        return self.classify_with_reason(ctx)[0]

    def classify_with_reason(self, ctx: TurnContext) -> tuple[TaskClass, str]:
        """Classify plus a compact provenance string for the trace: which pass decided.

        Reasons: "explicit", "wait_turn",
        "trajectory:critical", "trajectory:windowed_error", "trajectory:settled",
        "trajectory:spinning", "tool_map", "tool_morph", "exec_marker",
        "write_intent", "shell_intent:authoring", "shell_intent:consequential",
        "keyword", "size:agentic"/"size:debug"/"size:other".
        A read-only command falls through WITHOUT a shell_intent tag - the downstream
        pass that then decides keeps its own reason."""
        if ctx.task_class is not None:
            return ctx.task_class, "explicit"

        if (
            self._demote_wait_turns
            and ctx.wait_signal
            and not (ctx.text and self._looks_like_execution(ctx.text))
        ):
            # A wait poll is a no-op the cheap rung handles, so it routes by cost
            # instead of inheriting the previous command's authoring/exec pin - unless
            # the output shows a failure signature: a just-failed command deserves it.
            return TaskClass.OTHER, "wait_turn"

        trajectory = self._trajectory_override(ctx)
        if trajectory is not None:
            return trajectory

        if ctx.tool_name:
            tool = ctx.tool_name.strip().lower()
            write_intent = self._write_intent and _payload_write_intent(ctx)
            hit = _TOOL_CLASS.get(tool)
            if hit is not None:
                if write_intent and hit is TaskClass.RETRIEVAL:
                    return TaskClass.MULTI_FILE_EDIT, "write_intent"
                return self._maybe_escalate_cheap(ctx, hit, "tool_map")
            if tool in {"run_command", "exec_command"}:
                settled = _is_settled(ctx)
                if ctx.text and self._looks_like_execution(ctx.text) and not settled:
                    return TaskClass.DEBUG, "exec_marker"
                if write_intent:
                    return TaskClass.MULTI_FILE_EDIT, "write_intent"
                intent = _shell_intent(ctx.last_command, self._authoring_heredoc_only)
                if intent is TaskClass.MULTI_FILE_EDIT:
                    return intent, "shell_intent:authoring"
                if intent is TaskClass.DEBUG:
                    return intent, "shell_intent:consequential"
            else:
                morph = _tool_morphology(tool)
                if morph is not None:
                    if write_intent:  # morphology only ever yields RETRIEVAL
                        return TaskClass.MULTI_FILE_EDIT, "write_intent"
                    return self._maybe_escalate_cheap(ctx, morph, "tool_morph")

        # Do not re-read the opening task statement every turn. Keywords are for
        # the current instruction only, and only when no tool/command signal exists.
        if ctx.text and not ctx.text_is_tool_result and not ctx.tool_name and not ctx.last_command:
            text = ctx.text.lower()
            for keywords, task_class in _KEYWORD_CLASS:
                if any(kw in text for kw in keywords):
                    return task_class, "keyword"

        return self._maybe_escalate_cheap(ctx, *self._fallback_by_size(ctx))

    def _trajectory_override(self, ctx: TurnContext) -> tuple[TaskClass, str] | None:
        """Hard pins from the recent tool-result window."""
        if ctx.recent_severity >= _CRITICAL_ERROR:
            return TaskClass.DEBUG, "trajectory:critical"
        if _is_settled(ctx):
            return TaskClass.SIMPLE_EDIT, "trajectory:settled"
        if ctx.recent_severity >= _HARD_ERROR:
            return TaskClass.DEBUG, "trajectory:windowed_error"
        if _is_spinning(ctx):
            return TaskClass.DEBUG, "trajectory:spinning"
        return None

    def _maybe_escalate_cheap(
        self, ctx: TurnContext, task_class: TaskClass, reason: str
    ) -> tuple[TaskClass, str]:
        """A soft error is not enough to pin DEBUG, but it should block a cheap class."""
        if task_class in _CHEAP_CLASSES and ctx.recent_severity >= _SOFT_ERROR:
            return TaskClass.DEBUG, "trajectory:windowed_error"
        return task_class, reason

    def _looks_like_execution(self, text: str) -> bool:
        low = text.lower()
        return any(m in low for m in self._exec_result_markers)

    def _fallback_by_size(self, ctx: TurnContext) -> tuple[TaskClass, str]:
        # No tool/keyword signal: infer effort from the prompt size.
        if ctx.input_tokens >= self._size_agentic_input_tokens or (
            ctx.expected_output_tokens >= _SIZE_AGENTIC_OUTPUT_TOKENS
        ):
            return TaskClass.AGENTIC_MULTISTEP, "size:agentic"
        if ctx.input_tokens >= self._size_debug_input_tokens:
            return TaskClass.DEBUG, "size:debug"
        return TaskClass.OTHER, "size:other"


def _is_settled(ctx: TurnContext) -> bool:
    return (
        ctx.tests_passed
        and (ctx.recent_write_count + ctx.recent_edit_count) >= 1
        and ctx.recent_severity <= 0.0
    )


def _is_spinning(ctx: TurnContext) -> bool:
    return (
        ctx.turn_index >= _SPIN_AFTER_TURNS
        and (ctx.recent_write_count + ctx.recent_edit_count) == 0
        and ctx.recent_read_count == 0
        and ctx.recent_plan_count == 0
        and (ctx.tool_name is not None or ctx.last_command is not None)
    )
