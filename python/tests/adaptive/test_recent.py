from __future__ import annotations

from tokedex.adaptive.classifier import HeuristicClassifier
from tokedex.adaptive.domain import TaskClass, TurnContext
from tokedex.adaptive.ports import JsonObject
from tokedex.adaptive.recent import scan_messages, severity_of, tool_kind
from tokedex.adaptive.turns import last_tool_action, turn_context


def test_tool_kind_covers_harness_names_and_shell_lines() -> None:
    assert tool_kind("Read") == "read"
    assert tool_kind("view") == "read"
    assert tool_kind("search_files") == "read"
    assert tool_kind("str_replace") == "edit"
    assert tool_kind("TodoWrite") == "plan"
    assert tool_kind("create_file") == "write"
    assert tool_kind("Bash", "pytest -q") == "other"
    assert tool_kind("Bash", "ls -la") == "read"
    assert tool_kind("shell", "sed -i s/a/b/ file.py") == "edit"
    assert tool_kind("terminal", "cat > /tmp/out") == "write"


def test_window_keeps_traceback_across_a_later_clean_edit() -> None:
    messages: list[JsonObject] = [
        {"role": "user", "content": "fix tests"},
        {
            "role": "assistant",
            "content": None,
            "tool_calls": [
                {
                    "id": "1",
                    "function": {"name": "Bash", "arguments": '{"command":"pytest -q"}'},
                }
            ],
        },
        {
            "role": "tool",
            "tool_call_id": "1",
            "content": "Traceback (most recent call last):\nAssertionError",
        },
        {
            "role": "assistant",
            "content": None,
            "tool_calls": [
                {
                    "id": "2",
                    "function": {
                        "name": "str_replace",
                        "arguments": '{"path":"app.py"}',
                    },
                }
            ],
        },
        {"role": "tool", "tool_call_id": "2", "content": "updated app.py"},
    ]
    window = scan_messages(messages, window=3)
    assert window.severity == 0.7
    assert window.recent_edit_count == 1
    traceback = messages[2]["content"]
    assert isinstance(traceback, str)
    assert severity_of(traceback) == 0.7


def test_anthropic_parallel_tool_use_blocks_are_extracted() -> None:
    messages: list[JsonObject] = [
        {"role": "user", "content": "inspect"},
        {
            "role": "assistant",
            "content": [
                {"type": "text", "text": "Looking."},
                {"type": "tool_use", "id": "a", "name": "Read", "input": {"file_path": "a.py"}},
                {
                    "type": "tool_use",
                    "id": "b",
                    "name": "Bash",
                    "input": {"command": "ls src"},
                },
            ],
        },
        {
            "role": "user",
            "content": [
                {"type": "tool_result", "tool_use_id": "a", "content": "print(1)"},
                {"type": "tool_result", "tool_use_id": "b", "content": "src/"},
            ],
        },
    ]
    window = scan_messages(messages)
    assert window.recent_read_count == 2
    action = last_tool_action(messages)
    assert action is not None
    assert action[0] == "run_command"
    assert action[1] == "ls src"
    context = turn_context(messages, turn=1, current_endpoint_id="cheap", elapsed_seconds=1.0)
    assert context.tool_name == "run_command"
    assert context.text_is_tool_result is True
    assert context.text is not None
    assert "print(1)" in context.text
    assert context.recent_read_count == 2


def test_later_test_failure_vetoes_an_earlier_pass() -> None:
    messages: list[JsonObject] = [
        {
            "role": "assistant",
            "tool_calls": [
                {"id": "1", "function": {"name": "str_replace", "arguments": '{"path":"a.py"}'}}
            ],
        },
        {"role": "tool", "tool_call_id": "1", "content": "===== 5 passed in 0.12s ====="},
        {
            "role": "assistant",
            "tool_calls": [
                {"id": "2", "function": {"name": "Bash", "arguments": '{"command":"pytest -q"}'}}
            ],
        },
        {"role": "tool", "tool_call_id": "2", "content": "1 failed, 1 passed in 0.40s"},
    ]
    window = scan_messages(messages)
    assert window.tests_passed is False
    assert window.recent_edit_count == 1
    classifier = HeuristicClassifier()
    task_class, reason = classifier.classify_with_reason(
        TurnContext(
            tool_name="run_command",
            last_command="pytest -q",
            tests_passed=False,
            recent_write_count=0,
            recent_edit_count=1,
            recent_severity=0.0,
            input_tokens=100,
        )
    )
    assert (task_class, reason) != (TaskClass.SIMPLE_EDIT, "trajectory:settled")


def test_soft_severity_blocks_size_fallback() -> None:
    classifier = HeuristicClassifier()
    task_class, reason = classifier.classify_with_reason(
        TurnContext(
            tool_name="run_command",
            last_command="ls src",
            recent_severity=0.3,
            input_tokens=80,
        )
    )
    assert task_class is TaskClass.DEBUG
    assert reason == "trajectory:windowed_error"
