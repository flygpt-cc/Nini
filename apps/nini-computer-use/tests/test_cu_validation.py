"""Argument validation: reject wrong types and out-of-range values deterministically."""

from __future__ import annotations

import pytest
from nini_computer_use import validate
from nini_computer_use.errors import BadArguments


def test_as_int_accepts_integers_and_defaults() -> None:
    assert validate.as_int({"x": 12}, "x") == 12
    assert validate.as_int({}, "x", default=3) == 3
    assert validate.as_int({"x": -500}, "x") == -500


@pytest.mark.parametrize("value", [True, False, "12", 1.5, [1], {"x": 1}, None])
def test_as_int_rejects_non_integers(value) -> None:
    with pytest.raises(BadArguments):
        validate.as_int({"x": value}, "x")


def test_as_int_rejects_missing_required() -> None:
    with pytest.raises(BadArguments, match="missing required argument 'x'"):
        validate.as_int({}, "x")


@pytest.mark.parametrize(
    "value",
    [validate.MAX_COORD + 1, validate.MIN_COORD - 1, 10**9],
)
def test_as_int_enforces_coordinate_bounds(value) -> None:
    with pytest.raises(BadArguments) as excinfo:
        validate.as_int({"x": value}, "x")
    assert excinfo.value.payload()["data"]["value"] == value


def test_as_float_rejects_nan_and_infinity() -> None:
    for value in (float("nan"), float("inf"), float("-inf")):
        with pytest.raises(BadArguments):
            validate.as_float({"v": value}, "v", default=None)


def test_region_requires_positive_extent_and_integer_fields() -> None:
    assert validate.region_of({}) is None
    assert validate.region_of({"region": {"x": 0, "y": 0, "w": 10, "h": 20}}) == (0, 0, 10, 20)
    for region in (
        {"x": 0, "y": 0, "w": 0, "h": 20},
        {"x": 0, "y": 0, "w": 10},
        {"x": "0", "y": 0, "w": 10, "h": 10},
        "0,0,10,10",
    ):
        with pytest.raises(BadArguments):
            validate.region_of({"region": region})


def test_display_index_is_bounded() -> None:
    assert validate.display_of({}) == 0
    assert validate.display_of({"display": 2}) == 2
    with pytest.raises(BadArguments):
        validate.display_of({"display": validate.MAX_DISPLAYS})


def test_scroll_needs_a_non_zero_delta_and_bounded_values() -> None:
    assert validate.scroll_of({"dx": 0, "dy": -120}) == (0, -120)
    with pytest.raises(BadArguments, match="non-zero"):
        validate.scroll_of({})
    with pytest.raises(BadArguments):
        validate.scroll_of({"dy": validate.MAX_SCROLL + 1})


@pytest.mark.parametrize(
    ("combo", "modifiers", "key"),
    [
        ("cmd+shift+4", ("cmd", "shift"), "4"),
        ("CMD+V", ("cmd",), "v"),
        ("enter", (), "enter"),
        ("esc", (), "esc"),
        ("cmd + alt + left", ("cmd", "alt"), "left"),
        ("option+f1", ("option",), "f1"),
    ],
)
def test_key_combo_parsing(combo, modifiers, key) -> None:
    parsed_modifiers, parsed_key = validate.parse_key_combo(combo)
    assert parsed_modifiers == modifiers
    assert parsed_key == key


@pytest.mark.parametrize(
    "combo",
    ["", "   ", "+", "cmd+", "+a", "hyper+a", "cmd+nosuchkey", "cmd+shift", "a+b+c+d+e"],
)
def test_key_combo_rejections(combo) -> None:
    with pytest.raises(BadArguments):
        validate.parse_key_combo(combo)


def test_key_combo_length_limit() -> None:
    with pytest.raises(BadArguments, match="too long"):
        validate.parse_key_combo("cmd+" + "a" * validate.MAX_COMBO_LEN)


def test_text_validation() -> None:
    assert validate.text_of({"text": "hello 世界"}) == "hello 世界"
    for bad in ("", 42, None):
        with pytest.raises(BadArguments):
            validate.text_of({"text": bad})
    with pytest.raises(BadArguments, match="too long"):
        validate.text_of({"text": "a" * (validate.MAX_TEXT_CHARS + 1)})
    with pytest.raises(BadArguments, match="control characters"):
        validate.text_of({"text": "a\x00b"})


def test_ascii_detection_decides_between_keyevents_and_paste() -> None:
    assert validate.is_ascii("hello world\n")
    assert not validate.is_ascii("hello 世界")
    assert not validate.is_ascii("emoji 🙂")


def test_point_of_accepts_object_and_rejects_bad_shape() -> None:
    assert validate.point_of({"from": {"x": 3, "y": 4}}, "from") == (3, 4)
    with pytest.raises(BadArguments):
        validate.point_of({"from": "3,4"}, "from")
    with pytest.raises(BadArguments):
        validate.point_of({"from": {"x": 3}}, "from")


def test_button_only_left_or_right() -> None:
    assert validate.button_of({}) == "left"
    assert validate.button_of({"button": "right"}) == "right"
    with pytest.raises(BadArguments):
        validate.button_of({"button": "middle"})
