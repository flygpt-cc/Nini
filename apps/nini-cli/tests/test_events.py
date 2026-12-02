"""FenceStream: prose streams through, fenced code is buffered and highlighted once."""

from __future__ import annotations

from nini_cli.events import FenceStream


class Recorder:
    def __init__(self) -> None:
        self.text: list[str] = []
        self.code: list[tuple[str, str]] = []

    def write(self, chunk: str) -> None:
        if chunk:
            self.text.append(chunk)

    def render(self, code: str, lang: str) -> None:
        self.code.append((code, lang))

    def flat(self) -> str:
        return "".join(self.text)


def stream() -> tuple[FenceStream, Recorder]:
    recorder = Recorder()
    return FenceStream(recorder.write, recorder.render), recorder


def test_plain_text_streams_immediately() -> None:
    fence, recorder = stream()
    fence.feed("hello ")
    assert recorder.flat() == "hello "
    fence.feed("world")
    assert recorder.flat() == "hello world"
    assert recorder.code == []


def test_code_block_is_buffered_then_rendered() -> None:
    fence, recorder = stream()
    fence.feed("before ```py\n")
    assert recorder.flat() == "before "
    fence.feed("print(1)\n")
    assert recorder.code == []  # still inside the fence
    fence.feed("```")
    assert recorder.code == [("print(1)\n", "py")]
    fence.feed(" after")
    assert recorder.flat() == "before  after"


def test_fence_split_across_deltas() -> None:
    fence, recorder = stream()
    for chunk in ["intro ", "``", "`js", "\nconsole", ".log(1)\n", "``", "`", " done"]:
        fence.feed(chunk)
    assert recorder.flat() == "intro  done"
    assert recorder.code == [("console.log(1)\n", "js")]


def test_lone_backtick_is_not_swallowed() -> None:
    fence, recorder = stream()
    fence.feed("use `x` here")
    fence.finish()
    assert recorder.flat() == "use `x` here"
    assert recorder.code == []


def test_unclosed_fence_renders_on_finish() -> None:
    fence, recorder = stream()
    fence.feed("text\n```sh\nls -la\n")
    fence.finish()
    assert recorder.code == [("ls -la\n", "sh")]


def test_pending_backticks_flush_on_finish() -> None:
    fence, recorder = stream()
    fence.feed("a ``")
    fence.finish()
    assert recorder.flat() == "a ``"
