"""Text normalization shared by public submissions and moderation."""

import re

LEGACY_ID = re.compile(r"^[A-Za-z0-9_-]{1,64}$")
_CONTROL_CHARS = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]")
_SPACE_RUNS = re.compile(r"[ \t\u3000]{2,}")


def sanitize_text(value: str) -> str:
    """去除控制字符与重复空白，保留原文语义与标点。"""
    value = value.replace("\r\n", "\n").replace("\r", "\n")
    return _SPACE_RUNS.sub(" ", _CONTROL_CHARS.sub("", value)).strip()
