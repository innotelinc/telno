"""Script splitting for long text, with sentence-safe chunk boundaries."""

from __future__ import annotations

import re
from typing import Any

TAG_RE = re.compile(r"\[[^\[\]\n]{1,40}\]")
_NBSP = "\u00a0"
_SENTINEL = "\ue000"
_CJK_RE = re.compile(r"[\u3040-\u30ff\u3400-\u9fff]")
_ABBREV_RE = re.compile(
    r"(?i)\b(mr|mrs|ms|dr|prof|sr|jr|st|vs|etc|fig|no|e\.g|i\.e|a\.m|p\.m|u\.s|u\.k)\."
)


def _protect_tags(text: str) -> str:
    return TAG_RE.sub(lambda match: match.group(0).replace(" ", _NBSP), text)


def _restore(text: str) -> str:
    return text.replace(_NBSP, " ").replace(_SENTINEL, ".")


def strip_event_tags(text: str) -> str:
    """Remove bracketed sound tags for engines that do not support them."""
    cleaned = TAG_RE.sub(" ", text)
    cleaned = re.sub(r"[ \t]{2,}", " ", cleaned)
    cleaned = re.sub(r" +([,.!?;:])", r"\1", cleaned)
    return cleaned.strip()


def _split_sentences(paragraph: str) -> list[str]:
    masked = _ABBREV_RE.sub(lambda m: m.group(0)[:-1] + _SENTINEL, paragraph)
    # Split after CJK sentence marks without needing a space, and after
    # Latin sentence marks before whitespace. Decimals (3.14) stay intact.
    pieces = re.split(r"(?<=[。！？])|(?<=[.!?])(?=\s)", masked)
    return [piece.strip() for piece in pieces if piece and piece.strip()]


def _hard_split(text: str, max_chars: int) -> list[str]:
    return [text[i : i + max_chars].strip() for i in range(0, len(text), max_chars) if text[i : i + max_chars].strip()]


def _pack_words(text: str, max_chars: int, *, joiner: str) -> list[str]:
    units = text.split(" ")
    packed: list[str] = []
    current = ""
    for unit in units:
        if not unit:
            continue
        if len(unit) > max_chars:
            if current:
                packed.append(current)
                current = ""
            packed.extend(_hard_split(unit, max_chars))
            continue
        candidate = f"{current}{joiner}{unit}" if current else unit
        if len(candidate) <= max_chars:
            current = candidate
        else:
            if current:
                packed.append(current)
            current = unit
    if current:
        packed.append(current)
    return packed


def _split_long(text: str, max_chars: int) -> list[str]:
    """Break an overlong sentence at clause marks, then at word boundaries."""
    pieces = [
        piece.strip()
        for piece in re.split(r"(?<=[，、；：])|(?<=[,;:])(?=\s)", text)
        if piece and piece.strip()
    ]
    joiner = "" if _CJK_RE.search(text) else " "
    result: list[str] = []
    current = ""
    for clause in pieces:
        if len(clause) > max_chars:
            if current:
                result.append(current)
                current = ""
            result.extend(_pack_words(clause, max_chars, joiner=joiner))
            continue
        candidate = f"{current}{joiner}{clause}" if current else clause
        if len(candidate) <= max_chars:
            current = candidate
        else:
            if current:
                result.append(current)
            current = clause
    if current:
        result.append(current)
    return result


def split_text(text: str, max_chars: int = 200) -> list[dict[str, Any]]:
    """Split text into chunks no longer than max_chars.

    Paragraph breaks become larger pauses. Short sentences are packed
    together so the engine does not receive many tiny fragments.
    """
    if max_chars < 40:
        raise ValueError("max_chars must be at least 40")

    normalized = text.replace("\r\n", "\n").replace("\r", "\n").strip()
    if not normalized:
        return []

    protected = _protect_tags(normalized)
    paragraphs = [p.strip() for p in re.split(r"\n+", protected) if p.strip()]
    chunks: list[dict[str, Any]] = []

    for paragraph in paragraphs:
        units: list[str] = []
        for sentence in _split_sentences(paragraph):
            if len(sentence) > max_chars:
                units.extend(_split_long(sentence, max_chars))
            else:
                units.append(sentence)

        current = ""
        for unit in units:
            if not current:
                current = unit
            elif len(current) + 1 + len(unit) <= max_chars:
                current = f"{current} {unit}"
            else:
                chunks.append({"text": _restore(current), "paragraph_end": False})
                current = unit
        if current:
            chunks.append({"text": _restore(current), "paragraph_end": True})

    for index, chunk in enumerate(chunks):
        chunk["index"] = index
        chunk["char_count"] = len(chunk["text"])
    return chunks
