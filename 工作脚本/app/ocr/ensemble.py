"""
ensemble.py —— 自适应缩放 + 分条识别 + 多遍结果合并

为什么需要这一层
----------------
WinRT OCR 对两点极其敏感，而且失败是**静默**的（不报错，那一格凭空消失）：

1. 字号太小。同一张 1280px 宽的页面，14px 正文：
     · 放大 2.0 倍（字高 28px）→「待处理」5 处只认出 1 处
     · 放大 3.0 倍（字高 42px）→ 5 处全部认出
2. 页面太高。整页识别时，引擎会把一整行十几个词拼成一条长文本，
   中间的短词（状态）被"吞"掉。同一页切成 4 行一条的横条后，全部认出。

对核对类应用，静默丢格 = 凭空多出一条"漏录"差异，比识别不出更危险。
所以这里做三件事：
    A. 自适应缩放：先 1x 探字高，按目标字高 34px 反推倍数再识别
    B. 分条识别：页面高于阈值时按横条（带重叠）分别识别，避免长行吞词
    C. 结果合并：多遍结果取并集 + 同位置文本择优（部首碎片判为劣质）

代价是每次识别多花 1s 左右，对人工触发的核对动作完全可以接受。
"""

from __future__ import annotations

import os
import statistics
import tempfile
from typing import Optional, Sequence

from .. import config
from ..contracts import OcrLine, OcrResult, Word

__all__ = [
    "recognize_adaptive", "recognize_tiled", "recognize_smart",
    "merge_results", "merge_many", "median_word_height", "text_quality",
]

# 参数从 config 读，方便在 config/user_config.json 里微调（改完需重启程序）。
_OCR_CFG = config.DEFAULTS["ocr"]

# 目标字高：Windows OCR 在 34px 左右对汉字最稳（28px 勉强、42px 稳定）
TARGET_TEXT_PX = float(_OCR_CFG.get("target_text_px", 34.0))

# 分条阈值：页面高于这个高度就分条识别
BAND_TRIGGER_PX = int(_OCR_CFG.get("band_trigger_px", 700))
# 每条的高度（原图像素）与相邻条的重叠比例
BAND_HEIGHT_PX = int(_OCR_CFG.get("band_height_px", 420))
BAND_OVERLAP = float(_OCR_CFG.get("band_overlap", 0.18))

# OCR 常把汉字拆成部首碎片（"孙德海"→"了刂德海"）。这些字符单独成块即为劣质。
_RADICAL_FRAGMENTS = set("亻氵刂扌讠忄辶亠冫灬纟阝卩卪丬礻衤牜牜")


def text_quality(text: str) -> float:
    """
    给一段 OCR 文本打质量分（-1~1）。用于两遍结果同位置冲突时择优。
    判据：汉字/字母数字算好，部首碎片算坏，其它符号轻微扣分。
    """
    t = (text or "").strip()
    if not t:
        return -1.0
    good = bad = odd = 0
    for ch in t:
        if ch in _RADICAL_FRAGMENTS:
            bad += 1
        elif ch.isalnum() or "\u4e00" <= ch <= "\u9fff":
            good += 1
        else:
            odd += 1
    return (good - 2.5 * bad - 0.5 * odd) / len(t)


def median_word_height(result: OcrResult) -> float:
    """所有词块高度的中位数；没有词块返回 0。"""
    hs = [w.h for line in result.lines for w in line.words if w.h > 0]
    return statistics.median(hs) if hs else 0.0


def _overlaps(a: Word, b: Word, iou_thresh: float = 0.25) -> bool:
    """两个词块是否占据同一位置（用于去重）。"""
    ix1, iy1 = max(a.x, b.x), max(a.y, b.y)
    ix2, iy2 = min(a.x2, b.x2), min(a.y2, b.y2)
    iw, ih = ix2 - ix1, iy2 - iy1
    if iw <= 0 or ih <= 0:
        # 退化为中心距离判定：字号差一个量级时包围盒未必相交
        h = max(a.h, b.h, 1.0)
        return abs(a.cx - b.cx) < h and abs(a.cy - b.cy) < h * 0.6
    inter = iw * ih
    union = a.w * a.h + b.w * b.h - inter
    return union > 0 and (inter / union) >= iou_thresh


def _rebuild_lines(words: Sequence[Word], row_ratio: float = 0.55) -> list[OcrLine]:
    """把散落的词按 y 聚成行，供 OcrResult.flat_text() 与调试使用。"""
    if not words:
        return []
    ordered = sorted(words, key=lambda w: (w.cy, w.x))
    groups: list[list[Word]] = []
    for w in ordered:
        if groups:
            last = groups[-1]
            cy = statistics.median([x.cy for x in last])
            hh = max(w.h, statistics.median([x.h for x in last]), 1.0)
            if abs(w.cy - cy) <= hh * row_ratio:
                last.append(w)
                continue
        groups.append([w])

    lines: list[OcrLine] = []
    for g in groups:
        g.sort(key=lambda w: w.x)
        lines.append(OcrLine(text="".join(w.text for w in g), words=list(g)))
    return lines


def merge_many(results: Sequence[OcrResult]) -> OcrResult:
    """
    多遍结果按"同位置投票"合并（比两两合并更稳）。

    每个位置上的候选文本按三条规则排序：
        1. 票数多者胜（同一位置被多遍认成同一个词，可信度高）
        2. 是其它候选的真前缀且更短的，判为"截断残片"，先剔除
           （分条边界会把"13633334444"截成"1363333"）
        3. 票数相同 → 文本质量高者胜（部首碎片"了刂德海"劣于"孙德海"）
    """
    if not results:
        return OcrResult()
    if len(results) == 1:
        return results[0]

    clusters: list[list[Word]] = []
    for r in results:
        for line in r.lines:
            for w in line.words:
                placed = False
                for cl in clusters:
                    if _overlaps(w, cl[0]):
                        cl.append(w)
                        placed = True
                        break
                if not placed:
                    clusters.append([w])

    out_words: list[Word] = []
    fixed = 0
    for cl in clusters:
        counts: dict[str, int] = {}
        for w in cl:
            t = w.text.strip()
            if t:
                counts[t] = counts.get(t, 0) + 1
        if not counts:
            continue

        cands = list(counts)
        frags = {
            t for t in cands
            if any(t != o and t in o and len(t) < len(o) for o in cands)
        }
        pool = [t for t in cands if t not in frags] or cands
        best_text = max(pool, key=lambda t: (counts[t], text_quality(t), len(t)))

        rep = next((w for w in cl if w.text.strip() == best_text), cl[0])
        if best_text != rep.text.strip():
            fixed += 1
        out_words.append(Word(best_text, rep.x, rep.y, rep.w, rep.h))

    first = results[0]
    warnings: list[str] = []
    for r in results:
        warnings.extend(w for w in r.warnings if w not in warnings)
    if fixed:
        warnings.append(f"多遍投票：修正 {fixed} 处识别差异")

    return OcrResult(
        lines=_rebuild_lines(out_words),
        image_width=first.image_width,
        image_height=first.image_height,
        elapsed_ms=sum(r.elapsed_ms for r in results),
        source=first.source,
        engine=first.engine,
        warnings=warnings,
    )


def merge_results(primary: OcrResult, secondary: OcrResult,
                  prefer_quality: bool = True) -> OcrResult:
    """
    合并两遍识别结果（两者坐标必须已在同一坐标系）。

    primary   —— 基准（通常是高倍识别，更准）
    secondary —— 补漏（低倍 / 相邻分条）

    规则：
      · secondary 的词若落在 primary 完全没覆盖的位置 → 采纳（补漏）
      · 若与 primary 的词位置重合但文本不同 → 按 text_quality 择优
      · 文本相同 → 忽略
    """
    base: list[Word] = [Word(w.text, w.x, w.y, w.w, w.h)
                        for line in primary.lines for w in line.words]
    added = 0
    replaced = 0

    for line in secondary.lines:
        for w in line.words:
            hit: Optional[Word] = None
            for b in base:
                if _overlaps(w, b):
                    hit = b
                    break
            if hit is None:
                base.append(Word(w.text, w.x, w.y, w.w, w.h))
                added += 1
                continue

            ta, tb = w.text.strip(), hit.text.strip()
            if not prefer_quality or ta == tb:
                continue

            # 规则1：分条边界会把词截断（"13633334444"→"1363333"）。
            # 一个文本是另一个的前缀/子串时，长的是完整词，短的必是残片。
            if len(ta) > len(tb) and (ta.startswith(tb) or tb in ta):
                hit.text = w.text
                replaced += 1
                continue
            if len(tb) > len(ta) and (tb.startswith(ta) or ta in tb):
                continue

            # 规则2：位置重合但内容不同 → 按文本质量择优（部首碎片判劣）
            if text_quality(w.text) > text_quality(hit.text) + 0.05:
                hit.text = w.text
                replaced += 1

    warnings = list(primary.warnings)
    if added:
        warnings.append(f"多遍互补：补回 {added} 个漏掉的文字块")
    if replaced:
        warnings.append(f"文本择优：修正 {replaced} 个形近字碎片")

    return OcrResult(
        lines=_rebuild_lines(base),
        image_width=primary.image_width or secondary.image_width,
        image_height=primary.image_height or secondary.image_height,
        elapsed_ms=primary.elapsed_ms + secondary.elapsed_ms,
        source=primary.source or secondary.source,
        engine=primary.engine or secondary.engine,
        warnings=warnings,
    )


def _image_size(path: str) -> tuple[int, int]:
    try:
        from PIL import Image
        with Image.open(path) as im:
            return int(im.width), int(im.height)
    except Exception:                        # noqa: BLE001
        return (0, 0)


def _estimate_scale(bridge, image_path: str, target_px: float,
                    max_scale: float) -> tuple[float, OcrResult]:
    """1x 探字高 → 反推需要的放大倍数。返回 (倍数, 1x 结果)。"""
    probe = bridge.recognize(image_path, scale=1.0)
    h = median_word_height(probe)

    need = 2.0 if h <= 0 else target_px / h

    iw, _ih = _image_size(image_path)
    max_side = float(config.DEFAULTS["ocr"].get("max_side", 4000))
    if iw > 0:
        need = min(need, max_side / float(iw))

    need = max(1.0, min(float(max_scale), round(need, 2)))
    return need, probe


def recognize_adaptive(bridge, image_path: str,
                       target_px: float = TARGET_TEXT_PX,
                       max_scale: float = 4.0,
                       do_merge: bool = True) -> OcrResult:
    """整页自适应放大识别（适合不太高的截图）。"""
    need, probe = _estimate_scale(bridge, image_path, target_px, max_scale)
    h = median_word_height(probe)

    if need <= 1.2:
        if h > 0:
            probe.warnings.append(f"字高 {h:.0f}px，无需放大识别")
        return probe

    hi = bridge.recognize(image_path, scale=need)
    hi.warnings.append(
        f"自适应放大 {need:g} 倍（原文 {h:.0f}px → 约 {h * need:.0f}px）"
        if h > 0 else f"自适应放大 {need:g} 倍"
    )
    if not do_merge:
        return hi
    if not any(line.words for line in hi.lines):
        return probe
    return merge_results(hi, probe)


def recognize_tiled(bridge, image_path: str,
                    target_px: float = TARGET_TEXT_PX,
                    max_scale: float = 4.0,
                    band_height: int = BAND_HEIGHT_PX,
                    overlap: float = BAND_OVERLAP) -> OcrResult:
    """
    分条识别：把页面按横条（带重叠）切开分别识别，再合并。

    专治"整页识别时长行吞词"：一页 20 行时，同一行的短词（状态列）
    很容易被拼进长文本里丢掉；切成 4~5 行一条后基本不再丢。
    """
    from PIL import Image

    need, probe = _estimate_scale(bridge, image_path, target_px, max_scale)
    W, H = _image_size(image_path)
    if W <= 0 or H <= 0:
        return recognize_adaptive(bridge, image_path, target_px, max_scale)

    if H < BAND_TRIGGER_PX:
        return recognize_adaptive(bridge, image_path, target_px, max_scale)

    step = max(1, int(band_height * (1.0 - overlap)))
    tops = list(range(0, max(1, H - band_height + step), step))
    if not tops:
        tops = [0]

    parts: list[OcrResult] = []
    tmp_paths: list[str] = []
    try:
        with Image.open(image_path) as im:
            im = im.convert("RGB")
            for top in tops:
                bottom = min(H, top + band_height)
                if bottom - top < 40:
                    continue
                crop = im.crop((0, top, W, bottom))
                fd, tmp = tempfile.mkstemp(prefix="dsh_band_", suffix=".png")
                os.close(fd)
                crop.save(tmp, "PNG")
                tmp_paths.append(tmp)

                part = bridge.recognize(tmp, scale=need)
                # 坐标搬回整页坐标系
                for line in part.lines:
                    for w in line.words:
                        w.y += top
                part.source = image_path
                parts.append(part)
    except Exception as exc:                 # noqa: BLE001
        probe.warnings.append(f"分条识别失败，退回整页识别：{exc}")
        return recognize_adaptive(bridge, image_path, target_px, max_scale)
    finally:
        for p in tmp_paths:
            try:
                os.unlink(p)
            except Exception:                # noqa: BLE001
                pass

    if not parts:
        return recognize_adaptive(bridge, image_path, target_px, max_scale)

    # 所有分条 + 整页 1x 一起投票（同一格被多遍看到，票数高者胜）
    merged = merge_many(list(parts) + [probe])

    merged.image_width = W
    merged.image_height = H
    merged.warnings.append(
        f"分条识别：{len(parts)} 条 × 放大 {need:g} 倍（每条约 {band_height}px，重叠 {overlap:.0%}）"
    )
    return merged


def recognize_smart(bridge, image_path: str,
                    prefer_tiled: bool = True) -> OcrResult:
    """
    生产入口：高页面走分条，矮页面走整页自适应。
    UI 只需要调这一个函数。
    """
    _w, h = _image_size(image_path)
    if prefer_tiled and h >= BAND_TRIGGER_PX:
        return recognize_tiled(bridge, image_path)
    return recognize_adaptive(bridge, image_path)
