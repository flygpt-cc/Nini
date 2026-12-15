"""Nini core engine: event bus, storage, providers, tools, permissions, agent.

Public entry points
-------------------
``from nini_core.api import Runtime``      — the frozen seam service depends on
``from nini_core import SqliteRuntime``    — production runtime
``from nini_core import MemoryRuntime``    — no-sqlite / no-model test double
``from nini_core import settle_conditionally`` — shared conditional-write settle seam (T930)
"""

from __future__ import annotations

from ._compat import RESERVED_NAMES, is_reserved_name
from ._settle import Settled, WriteVerdict, settle_conditionally
from ._version import __version__
from .api import PROTOCOL_VERSION, Runtime
from .bus import EventBus, Subscription
from .context import ContextBudget
from .errors import (
    AgentFailure,
    CompactFailed,
    CompactRunning,
    MessageNotFound,
    NiniError,
    NothingToCompact,
    PathEscape,
    PermissionNotFound,
    ProviderFailure,
    SessionBusy,
    SessionNotFound,
    SkillDenied,
    SkillNotFound,
    ToolFailure,
)
from .identity import (
    Identity,
    compute_user_id,
    default_identity_path,
    load_identity,
    os_username,
    platform_id,
)
from .loop import LoopController
from .mcp import McpConfigError, McpManager, load_mcp_config
from .memory import MemoryRuntime
from .permission import (
    DEFAULT_SCOPE,
    SCOPES,
    PermissionManager,
    PermissionOutcome,
    normalize_decision,
    normalize_scope,
)
from .provider import (
    Done,
    EchoProvider,
    ErrorEvent,
    OpenAICompatProvider,
    Provider,
    ReasoningDelta,
    Retried,
    TextDelta,
    ToolCall,
    ToolCallDelta,
    Usage,
    call,
    provider_from_env,
    reasoning_turn,
    text_turn,
    tool_turn,
)
from .question import (
    QuestionManager,
    QuestionOutcome,
    QuestionValidationError,
    normalize_questions,
)
from .roots import RootNotAllowed, RootSet, project_id, project_name
from .runtime import RuntimeBase, SqliteRuntime
from .skills import Skill, expand_skills, load_skills, parse_frontmatter
from .store import MemoryStore, SqliteStore, Store
from .tools import (
    Tool,
    ToolContext,
    ToolError,
    ToolRegistry,
    ToolResult,
    default_registry,
    default_tools,
)

__all__ = [
    "__version__",
    "AgentFailure",
    "CompactFailed",
    "CompactRunning",
    "ContextBudget",
    "DEFAULT_SCOPE",
    "Done",
    "EchoProvider",
    "ErrorEvent",
    "EventBus",
    "Identity",
    "LoopController",
    "MemoryRuntime",
    "MemoryStore",
    "McpConfigError",
    "McpManager",
    "MessageNotFound",
    "NiniError",
    "NothingToCompact",
    "OpenAICompatProvider",
    "PROTOCOL_VERSION",
    "RESERVED_NAMES",
    "PathEscape",
    "PermissionManager",
    "PermissionNotFound",
    "PermissionOutcome",
    "Provider",
    "QuestionManager",
    "QuestionOutcome",
    "QuestionValidationError",
    "normalize_questions",
    "ProviderFailure",
    "ReasoningDelta",
    "Retried",
    "RootNotAllowed",
    "RootSet",
    "Runtime",
    "RuntimeBase",
    "SCOPES",
    "SessionBusy",
    "SessionNotFound",
    "Settled",
    "Skill",
    "SkillDenied",
    "SkillNotFound",
    "SqliteRuntime",
    "SqliteStore",
    "Store",
    "Subscription",
    "TextDelta",
    "Tool",
    "ToolCall",
    "ToolCallDelta",
    "ToolContext",
    "ToolError",
    "ToolFailure",
    "ToolRegistry",
    "ToolResult",
    "Usage",
    "WriteVerdict",
    "call",
    "compute_user_id",
    "default_identity_path",
    "default_registry",
    "default_tools",
    "expand_skills",
    "load_identity",
    "is_reserved_name",
    "load_skills",
    "os_username",
    "parse_frontmatter",
    "platform_id",
    "project_id",
    "project_name",
    "load_mcp_config",
    "normalize_decision",
    "normalize_scope",
    "provider_from_env",
    "reasoning_turn",
    "settle_conditionally",
    "text_turn",
    "tool_turn",
]
