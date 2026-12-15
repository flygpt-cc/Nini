"""Built-in tools and the default registry."""

from __future__ import annotations

from .base import (
    DEFAULT_BASH_TIMEOUT,
    DEFAULT_MAX_OUTPUT,
    Tool,
    ToolContext,
    ToolError,
    ToolRegistry,
    ToolResult,
    relative,
    require_str,
    safe_path,
    truncate,
)
from .bash import BashTool
from .edit import EditTool
from .glob import GlobTool
from .grep import GrepTool
from .history_search import HistorySearchTool
from .note import NoteTool
from .question import QuestionTool
from .read import ReadTool
from .skill import SkillTool
from .task import TaskTool
from .write import WriteTool

__all__ = [
    "BashTool",
    "EditTool",
    "GlobTool",
    "GrepTool",
    "HistorySearchTool",
    "NoteTool",
    "QuestionTool",
    "ReadTool",
    "SkillTool",
    "TaskTool",
    "Tool",
    "ToolContext",
    "ToolError",
    "ToolRegistry",
    "ToolResult",
    "WriteTool",
    "default_registry",
    "default_tools",
    "relative",
    "require_str",
    "safe_path",
    "truncate",
    "DEFAULT_BASH_TIMEOUT",
    "DEFAULT_MAX_OUTPUT",
]


def default_tools() -> list[Tool]:
    return [
        ReadTool(),
        WriteTool(),
        EditTool(),
        BashTool(),
        GrepTool(),
        GlobTool(),
        QuestionTool(),
        TaskTool(),
        NoteTool(),
        HistorySearchTool(),
        SkillTool(),
    ]


def default_registry() -> ToolRegistry:
    return ToolRegistry(default_tools())
