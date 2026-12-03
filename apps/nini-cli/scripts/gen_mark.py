"""Generate the terminal mark art from the brand PNGs.

The TUI cannot depend on Pillow (it ships as a single small wheel), so the
half-block mark is **baked at build time**: this script reads
``docs/brand/png/mark-{dark,light}-512.png`` with a tiny stdlib PNG decoder,
box-filters the mark down to the terminal grid, composites the alpha over the
palette's ink (a terminal has no alpha), and writes
``nini_cli/tui/mark_art.py``.

    uv run python apps/nini-cli/scripts/gen_mark.py

Re-run it whenever the brand assets change: ``mark_art.SOURCES`` records each
source file's sha256 and ``tests/test_tui_splash.py`` fails when they drift, so
a stale mark cannot ship silently.

The output is pure data — no imports, no logic — so importing the splash module
stays free of file IO.
"""

from __future__ import annotations

import hashlib
import struct
import sys
import zlib
from pathlib import Path

REPO = Path(__file__).resolve().parents[3]
OUT = REPO / "apps" / "nini-cli" / "nini_cli" / "tui" / "mark_art.py"

#: Splash mark: 28 cells wide × 28 sampled rows = 14 half-block rows (1:1, like
#: the 512×512 source crop).  At 80×24: 14 (mark) + 1 (gap) + 1 (text) = 16.
SPLASH_COLS = 28
SPLASH_ROWS = 28
#: Loading mark: small enough to sit beside a label in the transcript.
LOADING_COLS = 12
LOADING_ROWS = 8

#: (mark source, lockup source, background the art is composited over).
VARIANTS = {
    "DARK": (
        "docs/brand/png/mark-dark-512.png",
        "docs/brand/png/lockup-dark-1200.png",
        "#000000",
    ),
    "LIGHT": (
        "docs/brand/png/mark-light-512.png",
        "docs/brand/png/lockup-light-1200.png",
        "#F4F4F0",
    ),
}


# --------------------------------------------------------------------- PNG IO
def read_png(path: Path) -> tuple[int, int, int, bytes]:
    """Decode a non-interlaced 8-bit PNG (RGB / RGBA) without external deps."""

    data = path.read_bytes()
    if data[:8] != b"\x89PNG\r\n\x1a\n":
        raise SystemExit(f"not a PNG: {path}")
    pos = 8
    width = height = channels = 0
    idat = bytearray()
    while pos < len(data):
        length = struct.unpack(">I", data[pos : pos + 4])[0]
        kind = data[pos + 4 : pos + 8]
        payload = data[pos + 8 : pos + 8 + length]
        if kind == b"IHDR":
            width, height, depth, color, _, _, interlace = struct.unpack(
                ">IIBBBBB", payload
            )
            if depth != 8 or interlace != 0:
                raise SystemExit(f"{path}: only 8-bit non-interlaced PNGs")
            channels = {0: 1, 2: 3, 4: 2, 6: 4}[color]
        elif kind == b"IDAT":
            idat.extend(payload)
        elif kind == b"IEND":
            break
        pos += 12 + length
    raw = zlib.decompress(bytes(idat))
    stride = width * channels
    out = bytearray()
    previous = bytearray(stride)
    index = 0
    for _ in range(height):
        filt = raw[index]
        index += 1
        line = bytearray(raw[index : index + stride])
        index += stride
        if filt == 1:
            for x in range(channels, stride):
                line[x] = (line[x] + line[x - channels]) & 0xFF
        elif filt == 2:
            for x in range(stride):
                line[x] = (line[x] + previous[x]) & 0xFF
        elif filt == 3:
            for x in range(stride):
                left = line[x - channels] if x >= channels else 0
                line[x] = (line[x] + ((left + previous[x]) >> 1)) & 0xFF
        elif filt == 4:
            for x in range(stride):
                left = line[x - channels] if x >= channels else 0
                up = previous[x]
                upleft = previous[x - channels] if x >= channels else 0
                pa, pb, pc = abs(up - upleft), abs(left - upleft), abs(left + up - 2 * upleft)
                predictor = left if pa <= pb and pa <= pc else (up if pb <= pc else upleft)
                line[x] = (line[x] + predictor) & 0xFF
        out.extend(line)
        previous = line
    return width, height, channels, bytes(out)


def parse_hex(value: str) -> tuple[int, int, int]:
    return (int(value[1:3], 16), int(value[3:5], 16), int(value[5:7], 16))


def half_block_rows(cols: int, crop_w: int, crop_h: int) -> int:
    """Rows of ``▀`` for ``cols`` cells so the rendered pixels keep the crop ratio.

    One half-block row is 2 pixels tall, so the rendered pixel aspect is
    ``cols : rows * 2``; solve for ``rows``.
    """

    if crop_w <= 0:
        raise SystemExit("empty crop")
    return max(1, round(cols * crop_h / crop_w / 2))


def _distance(a: tuple[int, int, int], b: tuple[int, int, int]) -> int:
    return abs(a[0] - b[0]) + abs(a[1] - b[1]) + abs(a[2] - b[2])


def wordmark_box(
    width: int, height: int, channels: int, pixels: bytes
) -> tuple[int, int, int, int]:
    """Bounding box of the lockup wordmark (right of the mark, above the tagline).

    The lockup PNGs are transparent RGBA, so coverage is the alpha channel:
    this works for the light lockup's near-black letters on paper too.
    """

    if channels != 4:
        raise SystemExit("the lockup wordmark needs an RGBA source")
    left = top = 1 << 30
    right = bottom = -1
    # Stop above the tagline (its caps start around y≈230) so the crop is the
    # wordmark only.
    for y in range(20, min(height, 215)):
        # The lockup's mark ring can reach x≈300; the lettering starts just
        # after it, so scanning from 300 keeps the crop to the wordmark only.
        for x in range(300, min(width, 800)):
            if pixels[(y * width + x) * channels + 3] > 40:
                left, right = min(left, x), max(right, x)
                top, bottom = min(top, y), max(bottom, y)
    if right < 0:
        raise SystemExit("lockup wordmark not found")
    # Trim leading/trailing columns that only catch a stray anti-aliased halo
    # (the mark's ring sits close to the wordmark): a real letter stem covers
    # many rows of the crop, a halo covers a handful.
    threshold = max(2, (bottom - top + 1) // 20)
    while left < right:
        hits = sum(
            1
            for y in range(top, bottom + 1)
            if pixels[(y * width + left) * channels + 3] > 40
        )
        if hits >= threshold:
            break
        left += 1
    while right > left:
        hits = sum(
            1
            for y in range(top, bottom + 1)
            if pixels[(y * width + right) * channels + 3] > 40
        )
        if hits >= threshold:
            break
        right -= 1
    return left, top, right, bottom


def sample_wordmark(
    width: int,
    height: int,
    channels: int,
    pixels: bytes,
    box: tuple[int, int, int, int],
    cols: int,
    rows: int,
    ink: tuple[int, int, int],
) -> list[list[tuple[str, str]]]:
    """Crop the lockup wordmark and composite its alpha over the ink.

    Each cell's coverage is the fraction of covered pixels; the letter colour
    is mixed into the ink by that coverage, so the wordmark floats on the
    terminal background with no plate around it.
    """

    left, top, right, bottom = box
    box_w = max(1, right - left + 1)
    box_h = max(1, bottom - top + 1)
    grid: list[list[tuple[int, int, int]]] = []
    for y in range(rows):
        row: list[tuple[int, int, int]] = []
        y0 = top + (y * box_h) // rows
        y1 = top + ((y + 1) * box_h) // rows
        for x in range(cols):
            x0 = left + (x * box_w) // cols
            x1 = left + ((x + 1) * box_w) // cols
            covered = 0
            total = 0
            sr = sg = sb = 0
            for yy in range(y0, max(y0 + 1, y1), max(1, (y1 - y0) // 3)):
                for xx in range(x0, max(x0 + 1, x1), max(1, (x1 - x0) // 3)):
                    offset = (yy * width + xx) * channels
                    alpha = pixels[offset + 3] if channels == 4 else 255
                    total += 1
                    if alpha > 40:
                        covered += alpha / 255
                        sr += pixels[offset] * alpha / 255
                        sg += pixels[offset + 1] * alpha / 255
                        sb += pixels[offset + 2] * alpha / 255
            coverage = covered / total if total else 0.0
            if coverage < 0.04:
                row.append(ink)
                continue
            fg = (sr / covered, sg / covered, sb / covered)
            row.append(
                (
                    round(fg[0] * coverage + ink[0] * (1 - coverage)),
                    round(fg[1] * coverage + ink[1] * (1 - coverage)),
                    round(fg[2] * coverage + ink[2] * (1 - coverage)),
                )
            )
        grid.append(row)
    lines: list[list[tuple[str, str]]] = []
    for y in range(0, rows, 2):
        top_row = grid[y]
        bottom_row = grid[y + 1] if y + 1 < rows else grid[y]
        lines.append(
            [
                (
                    "#{:02x}{:02x}{:02x}".format(*top_row[x]),
                    "#{:02x}{:02x}{:02x}".format(*bottom_row[x]),
                )
                for x in range(cols)
            ]
        )
    return lines


def alpha_box(width: int, height: int, channels: int, pixels: bytes) -> tuple[int, int, int, int]:
    """Tight bounding box of the mark's opaque pixels (crop away empty padding)."""

    if channels != 4:
        return (0, 0, width - 1, height - 1)
    left = top = 1 << 30
    right = bottom = -1
    for y in range(height):
        for x in range(width):
            if pixels[(y * width + x) * channels + 3] > 8:
                left, right = min(left, x), max(right, x)
                top, bottom = min(top, y), max(bottom, y)
    if right < 0:
        return (0, 0, width - 1, height - 1)
    return left, top, right, bottom


def sample(
    width: int,
    height: int,
    channels: int,
    pixels: bytes,
    cols: int,
    rows: int,
    background: tuple[int, int, int],
    box: tuple[int, int, int, int] | None = None,
) -> list[list[tuple[str, str]]]:
    """Box-filter into ``rows/2`` half-block lines of ``(fg, bg)`` hex pairs."""

    left, top, right, bottom = box or (0, 0, width - 1, height - 1)
    box_w = max(1, right - left + 1)
    box_h = max(1, bottom - top + 1)
    grid: list[list[tuple[int, int, int]]] = []
    for y in range(rows):
        row: list[tuple[int, int, int]] = []
        y0 = top + (y * box_h) // rows
        y1 = top + ((y + 1) * box_h) // rows
        for x in range(cols):
            x0 = left + (x * box_w) // cols
            x1 = left + ((x + 1) * box_w) // cols
            r = g = b = a_sum = 0.0
            count = 0
            for yy in range(y0, y1, max(1, (y1 - y0) // 4)):
                for xx in range(x0, x1, max(1, (x1 - x0) // 4)):
                    offset = (yy * width + xx) * channels
                    alpha = pixels[offset + 3] / 255 if channels == 4 else 1.0
                    r += pixels[offset] * alpha
                    g += pixels[offset + 1] * alpha
                    b += pixels[offset + 2] * alpha
                    a_sum += alpha
                    count += 1
            alpha = a_sum / count if count else 0.0
            if alpha < 0.02:
                row.append(background)
                continue
            fr, fg, fb = r / a_sum, g / a_sum, b / a_sum
            row.append(
                (
                    round(fr * alpha + background[0] * (1 - alpha)),
                    round(fg * alpha + background[1] * (1 - alpha)),
                    round(fb * alpha + background[2] * (1 - alpha)),
                )
            )
        grid.append(row)

    lines: list[list[tuple[str, str]]] = []
    for y in range(0, rows, 2):
        top = grid[y]
        bottom = grid[y + 1] if y + 1 < rows else grid[y]
        lines.append(
            [
                (
                    "#{:02x}{:02x}{:02x}".format(*top[x]),
                    "#{:02x}{:02x}{:02x}".format(*bottom[x]),
                )
                for x in range(cols)
            ]
        )
    return lines


# ------------------------------------------------------------------- emission
def format_rows(name: str, rows: list[list[tuple[str, str]]]) -> str:
    body = ",\n".join(
        "    (" + ", ".join(f"({fg!r}, {bg!r})" for fg, bg in row) + ")" for row in rows
    )
    return f"{name}: tuple[tuple[tuple[str, str], ...], ...] = (\n{body},\n)\n"


def main() -> int:
    sources: list[str] = []
    blocks: list[str] = []
    mark_sizes: dict[str, tuple[int, int]] = {}
    wordmark_sizes: dict[str, tuple[int, int]] = {}
    for name, (mark_rel, lockup_rel, background_hex) in VARIANTS.items():
        mark_path = REPO / mark_rel
        lockup_path = REPO / lockup_rel
        mark_digest = hashlib.sha256(mark_path.read_bytes()).hexdigest()
        lockup_digest = hashlib.sha256(lockup_path.read_bytes()).hexdigest()
        sources.append(
            f'    "{name}": ({mark_rel!r}, "{mark_digest}", {lockup_rel!r}, "{lockup_digest}"),'
        )
        width, height, channels, pixels = read_png(mark_path)
        background = parse_hex(background_hex)
        mark_box = alpha_box(width, height, channels, pixels)
        mark_w = mark_box[2] - mark_box[0] + 1
        mark_h = mark_box[3] - mark_box[1] + 1
        if abs(SPLASH_COLS / SPLASH_ROWS - mark_w / mark_h) > 0.02:
            raise SystemExit(
                f"mark crop {mark_w}×{mark_h} is not square enough for "
                f"{SPLASH_COLS}×{SPLASH_ROWS}"
            )
        mark_sizes[name] = (mark_w, mark_h)
        splash = sample(
            width, height, channels, pixels, SPLASH_COLS, SPLASH_ROWS, background, mark_box
        )
        loading = sample(
            width, height, channels, pixels, LOADING_COLS, LOADING_ROWS, background, mark_box
        )
        blocks.append(format_rows(f"SPLASH_MARK_{name}", splash))
        blocks.append(format_rows(f"LOADING_MARK_{name}", loading))

        lw, lh, lc, lp = read_png(lockup_path)
        box = wordmark_box(lw, lh, lc, lp)
        crop_w = box[2] - box[0] + 1
        crop_h = box[3] - box[1] + 1
        print(
            f"{name}: wordmark crop {crop_w}×{crop_h} (ratio {crop_w / crop_h:.3f}); "
            "drawn with the terminal font (no raster scaling)"
        )
        wordmark_sizes[name] = (crop_w, crop_h)

    header = (
        "# ruff: noqa: E501 — one literal line per art row keeps diffs readable.\n"
        '"""Terminal mark art for the Nini splash and loading rows.\n'
        "\n"
        "GENERATED by ``apps/nini-cli/scripts/gen_mark.py`` from the brand PNGs —\n"
        "do not edit by hand.  Each cell is ``(foreground, background)`` for the\n"
        "half-block glyph ``▀``; the colours are already composited over the\n"
        "palette ink because a terminal has no alpha channel.\n"
        '"""\n'
        "\n"
        "from __future__ import annotations\n"
        "\n"
        "# The cells are wide literals on purpose: one line per row keeps the diff\n"
        "# against a regenerated asset readable.\n"
        "# ruff: noqa: E501\n"
        "\n"
        "#: (mark source, sha256, lockup source, sha256) — a test fails when a\n"
        "#: brand asset changes without regenerating this module.\n"
        "SOURCES: dict[str, tuple[str, str, str, str]] = {\n"
        + "\n".join(sources)
        + "\n}\n"
        "\n"
        f"SPLASH_WIDTH = {SPLASH_COLS}\n"
        f"SPLASH_HEIGHT = {SPLASH_ROWS // 2}\n"
        f"LOADING_WIDTH = {LOADING_COLS}\n"
        f"LOADING_HEIGHT = {LOADING_ROWS // 2}\n"
        f"SPLASH_SOURCE_SIZE = {mark_sizes['DARK']!r}\n"
        f"WORDMARK_SOURCE_SIZE = {wordmark_sizes['DARK']!r}\n"
        "\n"
    )
    OUT.write_text(header + "\n".join(blocks), encoding="utf-8")
    print(f"wrote {OUT.relative_to(REPO)}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
