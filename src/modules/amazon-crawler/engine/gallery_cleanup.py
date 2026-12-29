"""Remove seller overlays located by the SEO worker, before applying store branding."""

from __future__ import annotations

import threading

import cv2
import numpy as np
from PIL import Image, ImageChops


# Bound working memory even when several product downloads finish together.
_cleanup_slot = threading.Lock()
_MAX_SIDE = 2048


def _region_mask(width: int, height: int, regions: list[object]) -> np.ndarray:
    mask = np.zeros((height, width), dtype=np.uint8)
    for region in regions:
        if not isinstance(region, dict) or region.get("shape") not in ("ellipse", "rectangle"):
            raise ValueError("INVALID_OVERLAY_SHAPE")
        bounds = [region.get(name) for name in ("left", "top", "right", "bottom")]
        if not all(type(value) is int and 0 <= value <= 1000 for value in bounds):
            raise ValueError("INVALID_OVERLAY_COORDINATES")
        left, top, right, bottom = bounds
        if left >= right or top >= bottom:
            raise ValueError("INVALID_OVERLAY_BOUNDS")
        x, y = left * width // 1000, top * height // 1000
        end_x, end_y = (right * width + 999) // 1000, (bottom * height + 999) // 1000
        if region["shape"] == "ellipse":
            center = ((x + end_x) // 2, (y + end_y) // 2)
            axes = ((end_x - x + 1) // 2, (end_y - y + 1) // 2)
            cv2.ellipse(mask, center, axes, 0, 0, 360, 255, -1)
        else:
            mask[y:end_y, x:end_x] = 255
    # Cover antialiasing and small rounding differences between the preview and source.
    margin = max(2, round(min(width, height) * 0.006))
    mask = cv2.dilate(mask, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (margin * 2 + 1,) * 2))
    if np.count_nonzero(mask) > mask.size * 0.25:
        raise ValueError("OVERLAY_MASK_TOO_LARGE")
    return mask


def _repeat_offsets(detail: np.ndarray) -> list[tuple[float, float]]:
    # Peaks in autocorrelation give translation vectors, including diagonal grids.
    spectrum = cv2.dft(detail, flags=cv2.DFT_COMPLEX_OUTPUT)
    power = cv2.mulSpectrums(spectrum, spectrum, 0, conjB=True)
    scores = cv2.idft(power, flags=cv2.DFT_REAL_OUTPUT | cv2.DFT_SCALE)
    if scores[0, 0] <= 0:
        return []
    scores /= scores[0, 0]
    # A size chart, shelf or zipper can dominate a whole row of the correlation
    # map. Keep peaks with contrast along both axes.
    scores = scores - cv2.blur(scores, (17, 1)) - cv2.blur(scores, (1, 17)) + cv2.blur(scores, (17, 17))
    height, width = scores.shape
    peaks = (cv2.dilate(scores, np.ones((11, 11), np.uint8)) == scores) & (scores > 0.01)
    ys, xs = np.nonzero(peaks)
    offsets = []
    for i in np.argsort(scores[ys, xs])[::-1]:
        y, x = int(ys[i]), int(xs[i])
        dx = x if x < width / 2 else x - width
        dy = y if y < height / 2 else y - height
        if abs(dx) > width * 0.48 or abs(dy) > height * 0.48 or np.hypot(dx, dy) < 20:
            continue

        def refine(a: float, b: float, c: float) -> float:
            return float(0.5 * (c - a) / max(2 * b - a - c, 1e-6))

        dx += refine(scores[y, x - 1], scores[y, x], scores[y, (x + 1) % width])
        dy += refine(scores[y - 1, x], scores[y, x], scores[(y + 1) % height, x])
        offsets.append((dx, dy))
        if len(offsets) == 40:
            break
    return offsets


def _tile_basis(offsets: np.ndarray, area: int) -> np.ndarray:
    # Fit all repeat distances together. Even a half-pixel error in one step
    # would otherwise move the mask several pixels by the last repetition.
    for first in offsets[:8]:
        for second in offsets[:12]:
            basis = np.array([first, second])
            if abs(np.linalg.det(basis)) < 0.0005 * area:
                continue
            multiples = np.rint(offsets @ np.linalg.inv(basis))
            matches = np.linalg.norm(multiples @ basis - offsets, axis=1) < 2.5
            if matches.sum() >= max(6, len(offsets) * 0.6):
                fitted, _, rank, _ = np.linalg.lstsq(multiples[matches], offsets[matches], rcond=None)
                if rank == 2 and abs(np.linalg.det(fitted)) > 1:
                    return fitted
    raise ValueError("OVERLAY_PATTERN_UNRESOLVED")


def _tile_template(rgb: np.ndarray, mask: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    gray = cv2.cvtColor(rgb, cv2.COLOR_RGB2GRAY).astype(np.float32)
    height, width = gray.shape
    detail = gray - cv2.GaussianBlur(gray, (0, 0), max(1, min(height, width) / 350))
    detail[mask > 0] = 0
    contrast = np.sqrt(cv2.GaussianBlur(detail * detail, (0, 0), 6) + 16)
    basis = _tile_basis(np.asarray(_repeat_offsets(detail / contrast)), gray.size)
    tile_width, tile_height = np.ceil(np.linalg.norm(basis, axis=1) * 1.1).astype(int)
    transform = np.linalg.inv(basis) * [tile_width, tile_height]

    def phase(dx: float, dy: float, period: int) -> np.ndarray:
        positions = np.arange(height, dtype=np.float32)[:, None] * float(dy)
        positions = positions + np.arange(width, dtype=np.float32) * float(dx)
        return np.rint(positions).astype(np.int32) % period

    indices = phase(*transform[:, 0], tile_width) + tile_width * phase(*transform[:, 1], tile_height)

    def fold(values: np.ndarray) -> np.ndarray:
        sums = np.bincount(indices.ravel(), values.ravel(), minlength=tile_width * tile_height)
        tile = sums.reshape(tile_height, tile_width).astype(np.float32)
        return cv2.GaussianBlur(np.pad(tile, 2, mode="wrap"), (5, 5), 0.65)[2:-2, 2:-2]

    # Estimate the common light/dark imprint from other tiles. Downweight edges
    # of the actual product and never replace the artwork with a generated tile.
    weights = 1 / np.maximum(contrast, 12) ** 2
    weights[mask > 0] = 0
    signed = fold(detail * weights)
    estimate = signed / np.maximum(fold(weights), 1e-7)
    agreement = np.abs(signed) / np.maximum(fold(np.abs(detail) * weights), 1e-7)
    pattern = (agreement > 0.57) & (np.abs(estimate) > 2.8)
    repeated = pattern.ravel()[indices].astype(np.uint8) * 255
    repeated = cv2.dilate(repeated, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (5, 5)))
    if not 0.001 <= np.count_nonzero(repeated) / gray.size <= 0.42:
        raise ValueError("OVERLAY_PATTERN_UNRESOLVED")
    return repeated, estimate.ravel()[indices]


def _remove_tiles(rgb: np.ndarray, mask: np.ndarray) -> np.ndarray:
    repeated, imprint = _tile_template(rgb, mask)
    filled = cv2.inpaint(rgb, repeated, 2, cv2.INPAINT_NS)
    # Near edges, recovering the underlying signal keeps fine lettering and
    # boundaries sharper than interpolating the entire watermark footprint.
    base = cv2.cvtColor(filled, cv2.COLOR_RGB2GRAY).astype(np.float32)
    gradient = cv2.magnitude(cv2.Sobel(base, -1, 1, 0), cv2.Sobel(base, -1, 0, 1))
    texture = np.clip((cv2.GaussianBlur(gradient, (0, 0), 5) - 30) / 55, 0, 1)
    delta = cv2.absdiff(rgb, filled).max(axis=2).astype(np.float32)
    preserve = np.maximum(texture, np.clip((delta - 60) / 35, 0, 1)) * 0.86
    preserve[(np.abs(imprint) > 40) | (repeated == 0)] = 0
    for channel in range(3):
        corrected = rgb[:, :, channel] - np.clip(imprint, -20, 20)
        blended = corrected * preserve + filled[:, :, channel] * (1 - preserve)
        filled[:, :, channel] = np.clip(np.rint(blended), 0, 255)
    return filled


def _fill_badges(rgb: np.ndarray, mask: np.ndarray) -> np.ndarray:
    filled = cv2.inpaint(rgb, mask, 4, cv2.INPAINT_NS)
    # Smooth the seams inside broad opaque badges without blurring adjacent art.
    distance = cv2.distanceTransform(mask, cv2.DIST_L2, 3)
    for radius in (5, 15, 40):
        interior = distance > radius
        if not interior.any():
            break
        blurred = cv2.blur(filled, (radius * 2 + 1,) * 2)
        filled[interior] = blurred[interior]
    return filled


def remove_overlays(image: Image.Image, plan: object) -> Image.Image:
    if not isinstance(plan, dict) or not isinstance(plan.get("tiled"), bool):
        raise ValueError("INVALID_OVERLAY_PLAN")
    regions = plan.get("regions")
    if not isinstance(regions, list) or len(regions) > 16:
        raise ValueError("INVALID_OVERLAY_REGIONS")
    if not regions and not plan["tiled"]:
        return image
    with _cleanup_slot:
        working = image
        if max(image.size) > _MAX_SIDE:
            working = image.copy()
            working.thumbnail((_MAX_SIDE, _MAX_SIDE), Image.Resampling.LANCZOS)
        mask = _region_mask(*working.size, regions)
        rgb = np.asarray(working)
        if regions:
            rgb = _fill_badges(rgb, mask)
        if plan["tiled"]:
            rgb = _remove_tiles(rgb, mask)
        cleaned = Image.fromarray(rgb)
        if working.size == image.size:
            return cleaned
        # Limit FFT memory without downsampling clean areas of large originals.
        changed = ImageChops.difference(cleaned, working).convert("L").point(lambda value: 255 if value else 0)
        return Image.composite(cleaned.resize(image.size), image, changed.resize(image.size, Image.Resampling.NEAREST))
