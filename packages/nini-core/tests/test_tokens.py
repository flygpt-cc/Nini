"""Tests for the two-sided token estimator and its calibration (W1.1)."""

from __future__ import annotations

import json
import stat

import pytest
from nini_core.tokens import (
    K_MAX,
    K_MIN,
    Calibration,
    calibrate_k,
    clamp_k,
    is_cjk,
    load_calibration,
    save_calibration,
    tokens_est_cal,
    tokens_est_hi,
)


class TestEstimator:
    def test_empty_is_zero(self):
        assert tokens_est_hi("") == 0.0

    def test_ascii_uses_3_5_chars_per_token(self):
        # 35 ASCII chars -> 10 tokens
        assert tokens_est_hi("a" * 35) == pytest.approx(10.0)

    def test_cjk_costs_one_token_per_char(self):
        # 11 CJK chars -> 11 tokens, not ~3
        assert tokens_est_hi("上下文压缩策略说明文档") == pytest.approx(11.0)

    def test_mixed_text_adds_both_sides(self):
        # 5 CJK + 7 ASCII
        assert tokens_est_hi("上下文压缩 hello!") == pytest.approx(5 + 7 / 3.5)

    @pytest.mark.parametrize(
        "char",
        ["上", "あ", "ア", "한", "、", "。", "　", "Ａ", "ｱ"],
        ids=[
            "han",
            "hiragana",
            "katakana",
            "hangul",
            "cjk-punct",
            "ideographic-stop",
            "fw-space",
            "fw-latin",
            "fw-katakana",
        ],
    )
    def test_cjk_ranges_cover_the_scripts_we_care_about(self, char):
        assert is_cjk(char)

    @pytest.mark.parametrize("char", ["a", "Z", "0", " ", "\n", "{", "é"])
    def test_ascii_and_latin_are_not_cjk(self, char):
        assert not is_cjk(char)

    def test_estimate_never_underestimates_known_text(self):
        """The property that makes this safe as a *budget* bound.

        Calibrated against a rough ground truth: English prose is ~4 chars/token
        and CJK is ~1 char/token, so ``est_hi`` must be >= both counts.
        """
        text = "def f():\n    return 1\n" * 100
        assert tokens_est_hi(text) >= len(text) / 4

    def test_matches_replay_script_scaling(self):
        """Same ranges/constants as ``scripts/eval/replay_context.py``."""
        assert tokens_est_hi("上下文") == pytest.approx(3.0)
        assert tokens_est_hi("abcd") == pytest.approx(4 / 3.5)


class TestCalibrationMath:
    def test_clamp_band(self):
        assert clamp_k(0.1) == K_MIN
        assert clamp_k(5.0) == K_MAX
        assert clamp_k(0.8) == pytest.approx(0.8)

    def test_calibrated_estimate_multiplies_and_clamps(self):
        assert tokens_est_cal(100.0, 0.8) == pytest.approx(80.0)
        assert tokens_est_cal(100.0, 0.1) == pytest.approx(100.0 * K_MIN)
        assert tokens_est_cal(100.0) == pytest.approx(100.0)

    def test_ewma_moves_toward_sample(self):
        # raw = 0.9, current = 1.0 -> 0.1*0.9 + 0.9*1.0 = 0.99
        assert calibrate_k(1.0, actual=90, est_hi=100) == pytest.approx(0.99)

    def test_tighten_only_ignores_samples_that_would_loosen(self):
        # raw = 1.0 (or more) cannot raise an already-tightened k
        assert calibrate_k(0.7, actual=100, est_hi=100) == pytest.approx(0.7)
        assert calibrate_k(0.7, actual=200, est_hi=100) == pytest.approx(0.7)

    def test_ratio_below_k_min_is_an_anomaly_not_calibration(self, caplog):
        # actual is half the estimate: wrong model / partial usage record
        assert calibrate_k(1.0, actual=40, est_hi=100) == pytest.approx(1.0)
        assert "anomaly" in caplog.text

    def test_never_returns_below_k_min(self):
        k = 1.0
        for _ in range(500):
            k = calibrate_k(k, actual=56, est_hi=100)  # raw 0.56, just above K_MIN
        assert K_MIN <= k <= K_MAX
        # The EWMA converges onto the sample ratio, not onto the clamp floor.
        assert k == pytest.approx(0.56, abs=1e-3)

    def test_zero_inputs_are_no_ops(self):
        assert calibrate_k(0.8, actual=0, est_hi=100) == pytest.approx(0.8)
        assert calibrate_k(0.8, actual=100, est_hi=0) == pytest.approx(0.8)


class TestPersistence:
    def test_missing_file_means_no_calibration(self, tmp_path):
        cal = load_calibration("deepseek", "chat", home=tmp_path)
        assert cal.k == K_MAX
        assert cal.samples == 0

    def test_round_trip(self, tmp_path):
        save_calibration("deepseek", "chat", Calibration(k=0.87, samples=12), home=tmp_path)
        cal = load_calibration("deepseek", "chat", home=tmp_path)
        assert cal.k == pytest.approx(0.87)
        assert cal.samples == 12

    def test_file_is_0600(self, tmp_path):
        save_calibration("p", "m", Calibration(k=0.9, samples=1), home=tmp_path)
        mode = stat.S_IMODE((tmp_path / "token-calibration.json").stat().st_mode)
        assert mode == 0o600

    def test_keys_are_per_provider_and_model(self, tmp_path):
        save_calibration("a", "one", Calibration(k=0.9, samples=1), home=tmp_path)
        save_calibration("a", "two", Calibration(k=0.7, samples=2), home=tmp_path)
        assert load_calibration("a", "one", home=tmp_path).k == pytest.approx(0.9)
        assert load_calibration("a", "two", home=tmp_path).k == pytest.approx(0.7)
        assert load_calibration("b", "one", home=tmp_path).k == K_MAX

    def test_corrupt_file_falls_back_to_default(self, tmp_path):
        (tmp_path / "token-calibration.json").write_text("{not json", encoding="utf-8")
        assert load_calibration("a", "b", home=tmp_path).k == K_MAX

    def test_out_of_band_persisted_k_is_clamped_on_read(self, tmp_path):
        (tmp_path / "token-calibration.json").write_text(
            json.dumps({"a/b": {"k": 0.01, "samples": 3}}), encoding="utf-8"
        )
        assert load_calibration("a", "b", home=tmp_path).k == K_MIN

    def test_non_dict_entry_is_ignored(self, tmp_path):
        (tmp_path / "token-calibration.json").write_text(
            json.dumps({"a/b": "nope"}), encoding="utf-8"
        )
        assert load_calibration("a", "b", home=tmp_path).k == K_MAX
