"""生成插件图标 media/icon.png（VS Code 市场要求至少 128x128 PNG）。

用法：python scripts/make-icon.py
"""
from __future__ import annotations

import os

import numpy as np
from PIL import Image, ImageDraw, ImageFilter, ImageFont

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(ROOT, "media", "icon.png")
SIZE = 512


def gradient(size: int) -> Image.Image:
    yy, xx = np.mgrid[0:size, 0:size]
    t = (xx.astype(np.float32) + yy.astype(np.float32)) / (2 * size - 2)
    c1 = np.array([56, 114, 255], dtype=np.float32)
    c2 = np.array([150, 84, 255], dtype=np.float32)
    rgb = c1[None, None, :] * (1 - t[..., None]) + c2[None, None, :] * t[..., None]
    return Image.fromarray(rgb.astype(np.uint8), "RGB").convert("RGBA")


def find_font(size: int) -> ImageFont.FreeTypeFont:
    candidates = [
        r"C:\Windows\Fonts\consolab.ttf",
        r"C:\Windows\Fonts\consola.ttf",
        r"C:\Windows\Fonts\msyhbd.ttc",
        r"C:\Windows\Fonts\segoeuib.ttf",
        "/usr/share/fonts/truetype/dejavu/DejaVuSansMono-Bold.ttf",
    ]
    for candidate in candidates:
        if os.path.exists(candidate):
            try:
                return ImageFont.truetype(candidate, size)
            except OSError:
                continue
    return ImageFont.load_default()


def main() -> None:
    os.makedirs(os.path.dirname(OUT), exist_ok=True)
    img = Image.new("RGBA", (SIZE, SIZE), (0, 0, 0, 0))

    # 圆角渐变底
    mask = Image.new("L", (SIZE, SIZE), 0)
    ImageDraw.Draw(mask).rounded_rectangle([0, 0, SIZE - 1, SIZE - 1], radius=int(SIZE * 0.23), fill=255)
    img.paste(gradient(SIZE), (0, 0), mask)

    # 顶部柔光
    glow = Image.new("RGBA", (SIZE, SIZE), (0, 0, 0, 0))
    ImageDraw.Draw(glow).ellipse(
        [-int(SIZE * 0.35), -int(SIZE * 0.55), int(SIZE * 1.15), int(SIZE * 0.55)],
        fill=(255, 255, 255, 26),
    )
    glow = glow.filter(ImageFilter.GaussianBlur(int(SIZE * 0.06)))
    img = Image.alpha_composite(img, Image.composite(glow, Image.new("RGBA", (SIZE, SIZE), (0, 0, 0, 0)), mask))

    draw = ImageDraw.Draw(img)

    # 相机取景框四角
    ink = (255, 255, 255, 238)
    stroke = max(2, int(SIZE * 0.032))
    margin = int(SIZE * 0.185)
    arm = int(SIZE * 0.115)
    l, t, r, b = margin, margin, SIZE - margin, SIZE - margin
    for (x0, y0), (x1, y1), (x2, y2) in (
        ((l, t + arm), (l, t), (l + arm, t)),
        ((r - arm, t), (r, t), (r, t + arm)),
        ((l, b - arm), (l, b), (l + arm, b)),
        ((r - arm, b), (r, b), (r, b - arm)),
    ):
        draw.line([(x0, y0), (x1, y1), (x2, y2)], fill=ink, width=stroke, joint="curve")

    # 中央尖括号
    font = find_font(int(SIZE * 0.30))
    draw.text((SIZE / 2, SIZE / 2 - int(SIZE * 0.01)), "</>", font=font, fill=(255, 255, 255, 255), anchor="mm")

    # 底部三个小圆点（终端窗口）
    dot_r = int(SIZE * 0.022)
    dot_y = int(SIZE * 0.80)
    for index, color in enumerate([(255, 95, 86, 255), (255, 189, 46, 255), (39, 201, 63, 255)]):
        cx = int(SIZE / 2 - SIZE * 0.075 + index * SIZE * 0.075)
        draw.ellipse([cx - dot_r, dot_y - dot_r, cx + dot_r, dot_y + dot_r], fill=color)

    # 导出 128x128
    img.resize((128, 128), Image.LANCZOS).save(OUT, "PNG", optimize=True)
    print(f"已生成 {OUT}（128x128）")


if __name__ == "__main__":
    main()
