"""SAM 3.1 tiled vehicle segmentation and temporal clean-plate compositing."""

from __future__ import annotations

import importlib
import math
from collections.abc import Sequence
from typing import Protocol

from PIL import Image

DEFAULT_DILATE_PX = 12
DEFAULT_ALIGN_MAX_SHIFT = 16
REFERENCE_LONG_EDGE = 6000
MIN_MASK_COMPONENTS = 2
MIN_GAIN = 0.65
MAX_GAIN = 1.55
MIN_BORDER_PIXELS = 24
INPAINT_RADIUS = 7
MIN_CORRELATION_RESPONSE = 0.05
MIN_ALIGN_SHIFT_PX = 1e-3
BINARY_MASK_MIDPOINT = 127
MAX_SAM3_POST_EDGE = 1008.0


class VehicleMaskerFn(Protocol):
    """Callable producing an ``L``-mode binary vehicle mask for an image."""

    def __call__(self, image: Image.Image, /) -> Image.Image:
        """Return an ``L``-mode mask (255 = vehicle, 0 = background)."""


class CleanPlateFn(Protocol):
    """Callable removing masked vehicles from a target RGB image."""

    def __call__(
        self,
        target_image: Image.Image,
        target_mask: Image.Image,
        neighbors: Sequence[tuple[Image.Image, Image.Image]],
        dilate_px: int,
        /,
    ) -> Image.Image:
        """Return a vehicle-free RGB copy of ``target_image``."""


class _SliceableArray(Protocol):
    """Minimal protocol for slicing lazy NumPy arrays without stubs."""

    def __getitem__(self, key: object) -> object:
        """Return a sliced array view."""


class Sam3Options(Protocol):
    """Configuration subset needed to construct a tiled SAM 3.1 masker."""

    @property
    def model_id(self) -> str:
        """Hugging Face SAM 3 model identifier."""
        ...

    @property
    def prompts(self) -> tuple[str, ...]:
        """Vehicle text concept prompts."""
        ...

    @property
    def threshold(self) -> float:
        """Detection score threshold."""
        ...

    @property
    def mask_threshold(self) -> float:
        """Binary mask logit threshold."""
        ...

    @property
    def tile_cols(self) -> int:
        """Horizontal tile count."""
        ...

    @property
    def tile_rows(self) -> int:
        """Vertical tile count."""
        ...

    @property
    def tile_overlap(self) -> float:
        """Fractional overlap between adjacent tiles."""
        ...


def compute_tile_boxes(
    width: int,
    height: int,
    cols: int,
    rows: int,
    overlap: float,
) -> list[tuple[int, int, int, int]]:
    """Compute overlapping tile crop boxes covering the full image."""
    if cols <= 1 and rows <= 1:
        return [(0, 0, width, height)]
    boxes: list[tuple[int, int, int, int]] = [(0, 0, width, height)]
    step_x = width / cols
    step_y = height / rows
    pad_x = round(step_x * overlap)
    pad_y = round(step_y * overlap)
    for row in range(rows):
        y0 = max(0, round(row * step_y) - pad_y)
        y1 = min(height, round((row + 1) * step_y) + pad_y)
        for col in range(cols):
            x0 = max(0, round(col * step_x) - pad_x)
            x1 = min(width, round((col + 1) * step_x) + pad_x)
            boxes.append((x0, y0, x1, y1))
    return boxes


def build_sam3_masker(config: Sam3Options) -> VehicleMaskerFn:
    """Load SAM 3.1 lazily via Hugging Face Transformers on MPS or CPU."""
    torch = importlib.import_module("torch")
    numpy = importlib.import_module("numpy")
    transformers = importlib.import_module("transformers")

    mps_backend = getattr(torch.backends, "mps", None)
    use_mps = bool(mps_backend is not None and mps_backend.is_available())
    device = torch.device("mps" if use_mps else "cpu")
    dtype = torch.float16 if use_mps else torch.float32

    processor = transformers.Sam3Processor.from_pretrained(config.model_id)
    model = (
        transformers.Sam3Model.from_pretrained(
            config.model_id, torch_dtype=dtype
        )
        .to(device)
        .eval()
    )

    def infer_mask(image: Image.Image) -> Image.Image:
        rgb = image.convert("RGB")
        width, height = rgb.size
        combined = numpy.zeros((height, width), dtype=numpy.uint8)
        boxes = compute_tile_boxes(
            width,
            height,
            config.tile_cols,
            config.tile_rows,
            config.tile_overlap,
        )
        for x0, y0, x1, y1 in boxes:
            crop = rgb.crop((x0, y0, x1, y1))
            crop_h, crop_w = y1 - y0, x1 - x0
            for prompt in config.prompts:
                inputs = processor(
                    images=crop, text=prompt, return_tensors="pt"
                ).to(device)
                if use_mps and "pixel_values" in inputs:
                    inputs["pixel_values"] = inputs["pixel_values"].to(dtype)
                with torch.inference_mode():
                    outputs = model(**inputs)
                scale = min(1.0, MAX_SAM3_POST_EDGE / max(crop_h, crop_w))
                post_h = max(1, round(crop_h * scale))
                post_w = max(1, round(crop_w * scale))
                results = processor.post_process_instance_segmentation(
                    outputs,
                    threshold=config.threshold,
                    mask_threshold=config.mask_threshold,
                    target_sizes=[(post_h, post_w)],
                )
                del inputs, outputs
                if not results:
                    continue
                masks = results[0].get("masks")
                if masks is None or len(masks) == 0:
                    continue
                union_small = (
                    masks.any(dim=0).detach().cpu().numpy().astype(numpy.uint8)
                    * 255
                )
                del masks, results
                if (post_w, post_h) != (crop_w, crop_h):
                    union_img = Image.fromarray(union_small, mode="L").resize(
                        (crop_w, crop_h), Image.Resampling.NEAREST
                    )
                    union = numpy.asarray(union_img, dtype=numpy.uint8)
                else:
                    union = union_small
                combined[y0:y1, x0:x1] = numpy.maximum(
                    combined[y0:y1, x0:x1], union
                )
        if use_mps and hasattr(torch, "mps"):
            torch.mps.empty_cache()
        return Image.fromarray(combined, mode="L")

    return infer_mask


def _scaled_dilate_radius(width: int, height: int, dilate_px: int) -> int:
    """Scale dilation radius proportionally to the image's longest edge."""
    if dilate_px <= 0:
        return 0
    scale = max(width, height) / REFERENCE_LONG_EDGE
    return max(2, round(dilate_px * scale))


def _estimate_patch_shift(
    target_gray: object,
    neighbor_gray: object,
    static_mask: object,
    max_shift: int,
) -> tuple[float, float]:
    """Estimate sub-pixel ``(dx, dy)`` aligning neighbor patch onto target."""
    cv2 = importlib.import_module("cv2")
    numpy = importlib.import_module("numpy")

    t_arr = numpy.asarray(target_gray, dtype=numpy.float32)
    n_arr = numpy.asarray(neighbor_gray, dtype=numpy.float32)
    valid = numpy.asarray(static_mask, dtype=bool)
    if int(valid.sum()) < MIN_BORDER_PIXELS:
        return (0.0, 0.0)
    t_mean = float(t_arr[valid].mean())
    n_mean = float(n_arr[valid].mean())
    t_norm = numpy.where(valid, t_arr - t_mean, 0.0)
    n_norm = numpy.where(valid, n_arr - n_mean, 0.0)
    (dx, dy), response = cv2.phaseCorrelate(n_norm, t_norm)
    if (
        not math.isfinite(dx)
        or not math.isfinite(dy)
        or response < MIN_CORRELATION_RESPONSE
        or abs(dx) > max_shift
        or abs(dy) > max_shift
    ):
        return (0.0, 0.0)
    return (float(dx), float(dy))


def _match_patch_color(
    neighbor_rgb: object,
    target_rgb: object,
    border_mask: object,
) -> object:
    """Match neighbor illumination to target using static border pixels."""
    numpy = importlib.import_module("numpy")
    n_f = numpy.asarray(neighbor_rgb, dtype=numpy.float32)
    t_f = numpy.asarray(target_rgb, dtype=numpy.float32)
    border = numpy.asarray(border_mask, dtype=bool)
    if int(border.sum()) < MIN_BORDER_PIXELS:
        return n_f
    out = n_f.copy()
    for ch in range(3):
        t_vals = t_f[:, :, ch][border]
        n_vals = n_f[:, :, ch][border]
        t_mean = float(t_vals.mean())
        n_mean = float(n_vals.mean())
        t_std = float(t_vals.std())
        n_std = float(n_vals.std())
        gain = (
            max(MIN_GAIN, min(MAX_GAIN, t_std / n_std)) if n_std > 1.0 else 1.0
        )
        out[:, :, ch] = numpy.clip(
            (n_f[:, :, ch] - n_mean) * gain + t_mean, 0.0, 255.0
        )
    return out


def _align_neighbor_patch(
    target_gray: object,
    n_arr: object,
    n_mask_u8: object,
    static_target: object,
) -> tuple[object, object]:
    """Align one neighbor patch onto the target patch via phase correlation."""
    cv2 = importlib.import_module("cv2")
    numpy = importlib.import_module("numpy")

    n_rgb = numpy.asarray(n_arr, dtype=numpy.uint8)
    n_mask = numpy.asarray(n_mask_u8, dtype=numpy.uint8)
    patch_h, patch_w = n_mask.shape
    n_gray = cv2.cvtColor(n_rgb, cv2.COLOR_RGB2GRAY)
    static_both = numpy.asarray(static_target, dtype=bool) & (n_mask == 0)
    dx, dy = _estimate_patch_shift(
        target_gray, n_gray, static_both, DEFAULT_ALIGN_MAX_SHIFT
    )
    if abs(dx) <= MIN_ALIGN_SHIFT_PX and abs(dy) <= MIN_ALIGN_SHIFT_PX:
        return (n_rgb, n_mask)
    matrix = numpy.array([[1.0, 0.0, dx], [0.0, 1.0, dy]], dtype=numpy.float32)
    aligned_rgb = cv2.warpAffine(
        n_rgb,
        matrix,
        (patch_w, patch_h),
        flags=cv2.INTER_LINEAR,
        borderMode=cv2.BORDER_REPLICATE,
    )
    aligned_mask = cv2.warpAffine(
        n_mask,
        matrix,
        (patch_w, patch_h),
        flags=cv2.INTER_NEAREST,
        borderMode=cv2.BORDER_CONSTANT,
        borderValue=255,
    )
    return (aligned_rgb, aligned_mask)


def _compose_clean_blob(
    target_crop: object,
    blob_mask: object,
    neighbor_crops: Sequence[tuple[object, object]],
    dilate_radius: int,
) -> object:
    """Reconstruct one vehicle blob from aligned neighbors or inpainting."""
    cv2 = importlib.import_module("cv2")
    numpy = importlib.import_module("numpy")

    target_arr = numpy.asarray(target_crop, dtype=numpy.uint8)
    mask_u8 = numpy.asarray(blob_mask, dtype=numpy.uint8)
    blob_bool = mask_u8 > 0
    patch_h, patch_w = mask_u8.shape
    target_gray = cv2.cvtColor(target_arr, cv2.COLOR_RGB2GRAY)

    ring_k = max(5, dilate_radius * 2 + 1)
    ring_kernel = cv2.getStructuringElement(
        cv2.MORPH_ELLIPSE, (ring_k, ring_k)
    )
    ring_mask = (cv2.dilate(mask_u8, ring_kernel) > 0) & (~blob_bool)
    static_target = ~blob_bool

    candidates: list[object] = []
    valid_masks: list[object] = []
    for n_crop, n_mask in neighbor_crops:
        n_arr = numpy.asarray(n_crop, dtype=numpy.uint8)
        if n_arr.shape != target_arr.shape:
            continue
        aligned_rgb, aligned_mask = _align_neighbor_patch(
            target_gray, n_arr, n_mask, static_target
        )
        aligned_u8 = numpy.asarray(aligned_mask, dtype=numpy.uint8)
        if not bool((blob_bool & (aligned_u8 == 0)).any()):
            continue
        matched = _match_patch_color(
            aligned_rgb, target_arr, ring_mask & (aligned_u8 == 0)
        )
        candidates.append(matched)
        valid_masks.append(aligned_u8 == 0)

    filled = target_arr.astype(numpy.float32)
    covered = numpy.zeros((patch_h, patch_w), dtype=bool)
    if candidates:
        stack = numpy.stack(candidates, axis=0)
        valid_stack = numpy.stack(valid_masks, axis=0)
        masked_stack = numpy.where(
            valid_stack[:, :, :, None], stack, numpy.nan
        )
        covered = valid_stack.any(axis=0) & blob_bool
        if bool(covered.any()):
            covered_vals = masked_stack[:, covered, :]
            filled[covered] = numpy.nanmedian(covered_vals, axis=0)

    result_u8 = numpy.clip(numpy.round(filled), 0, 255).astype(numpy.uint8)
    uncovered = blob_bool & (~covered)
    if bool(uncovered.any()):
        bgr = cv2.cvtColor(result_u8, cv2.COLOR_RGB2BGR)
        inpainted = cv2.inpaint(
            bgr,
            (uncovered.astype(numpy.uint8)) * 255,
            INPAINT_RADIUS,
            cv2.INPAINT_TELEA,
        )
        result_u8 = cv2.cvtColor(inpainted, cv2.COLOR_BGR2RGB)

    feather_sigma = max(1.0, dilate_radius / 3.0)
    alpha = cv2.GaussianBlur(
        mask_u8.astype(numpy.float32) / 255.0, (0, 0), feather_sigma
    )
    alpha = numpy.where(blob_bool, numpy.maximum(alpha, 0.85), alpha)
    blended = result_u8.astype(numpy.float32) * alpha[
        :, :, None
    ] + target_arr.astype(numpy.float32) * (1.0 - alpha[:, :, None])
    return numpy.clip(numpy.round(blended), 0, 255).astype(numpy.uint8)


def remove_masked_vehicles(
    target_image: Image.Image,
    target_mask: Image.Image,
    neighbors: Sequence[tuple[Image.Image, Image.Image]],
    *,
    dilate_px: int = DEFAULT_DILATE_PX,
) -> Image.Image:
    """Replace masked vehicle regions using aligned temporal clean plates.

    Non-vehicle pixels outside the dilated mask stay identical to
    ``target_image``. Masked pixels are filled from the median of locally
    aligned, illumination-matched unmasked pixels across ``neighbors``, with
    OpenCV Telea inpainting as fallback for any pixel occluded in all frames.

    Args:
        target_image: EXIF-oriented RGB target photograph.
        target_mask: Binary ``L``-mode vehicle mask matching ``target_image``.
        neighbors: Sequence of ``(neighbor_rgb, neighbor_mask)`` pairs ordered
            from closest to farthest in capture time.
        dilate_px: Mask dilation radius in pixels at 6000 px long edge.

    Returns:
        Cleaned RGB photograph matching ``target_image.size``.
    """
    cv2 = importlib.import_module("cv2")
    numpy = importlib.import_module("numpy")

    rgb = target_image.convert("RGB")
    width, height = rgb.size
    mask_img = (
        target_mask.convert("L")
        if target_mask.size == (width, height)
        else target_mask.convert("L").resize(
            (width, height), Image.Resampling.NEAREST
        )
    )
    mask_arr = (
        numpy.asarray(mask_img, dtype=numpy.uint8) > BINARY_MASK_MIDPOINT
    ).astype(numpy.uint8) * 255
    if not bool(mask_arr.any()):
        return rgb.copy()

    dilate_radius = _scaled_dilate_radius(width, height, dilate_px)
    if dilate_radius > 0:
        k_size = dilate_radius * 2 + 1
        kernel = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (k_size, k_size))
        dilated = cv2.dilate(mask_arr, kernel)
    else:
        dilated = mask_arr

    num_labels, labels, stats, _ = cv2.connectedComponentsWithStats(
        dilated, connectivity=8
    )
    if num_labels < MIN_MASK_COMPONENTS:
        return rgb.copy()

    output = numpy.asarray(rgb, dtype=numpy.uint8).copy()
    neighbor_arrays: list[tuple[_SliceableArray, _SliceableArray]] = []
    for n_img, n_mask in neighbors:
        n_rgb = n_img.convert("RGB")
        if n_rgb.size != (width, height):
            continue
        n_m = (
            n_mask.convert("L")
            if n_mask.size == (width, height)
            else n_mask.convert("L").resize(
                (width, height), Image.Resampling.NEAREST
            )
        )
        n_mask_arr = (
            numpy.asarray(n_m, dtype=numpy.uint8) > BINARY_MASK_MIDPOINT
        ).astype(numpy.uint8) * 255
        if dilate_radius > 0:
            k_size = dilate_radius * 2 + 1
            kernel = cv2.getStructuringElement(
                cv2.MORPH_ELLIPSE, (k_size, k_size)
            )
            n_mask_arr = cv2.dilate(n_mask_arr, kernel)
        neighbor_arrays.append(
            (numpy.asarray(n_rgb, dtype=numpy.uint8), n_mask_arr)
        )

    for label_id in range(1, num_labels):
        left = int(stats[label_id, cv2.CC_STAT_LEFT])
        top = int(stats[label_id, cv2.CC_STAT_TOP])
        blob_w = int(stats[label_id, cv2.CC_STAT_WIDTH])
        blob_h = int(stats[label_id, cv2.CC_STAT_HEIGHT])
        pad = max(32, min(128, max(blob_w, blob_h)))
        x0 = max(0, left - pad)
        y0 = max(0, top - pad)
        x1 = min(width, left + blob_w + pad)
        y1 = min(height, top + blob_h + pad)
        blob_mask = (labels[y0:y1, x0:x1] == label_id).astype(
            numpy.uint8
        ) * 255
        target_crop = output[y0:y1, x0:x1]
        n_crops = [
            (n_rgb[y0:y1, x0:x1], n_m[y0:y1, x0:x1])
            for n_rgb, n_m in neighbor_arrays
        ]
        output[y0:y1, x0:x1] = _compose_clean_blob(
            target_crop, blob_mask, n_crops, dilate_radius
        )

    return Image.fromarray(output, mode="RGB")
