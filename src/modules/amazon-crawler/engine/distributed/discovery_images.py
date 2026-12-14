"""Build a labelled sheet of marketplace thumbnails only for ambiguous search results."""
from concurrent.futures import ThreadPoolExecutor
from io import BytesIO
from urllib.parse import urlsplit

from PIL import Image, ImageDraw, UnidentifiedImageError
import requests


def thumbnail(row):
    url = row.get("image", "")
    parts = urlsplit(url)
    if parts.scheme != "https" or parts.netloc not in ("m.media-amazon.com", "images-na.ssl-images-amazon.com", "i.etsystatic.com"):
        return None
    try:
        with requests.get(url, timeout=(4, 8), stream=True, allow_redirects=False) as response:
            if response.status_code != 200:
                return None
            raw = BytesIO()
            for chunk in response.iter_content(65536):
                raw.write(chunk)
                if raw.tell() > 4_000_000:
                    return None
            raw.seek(0)
            with Image.open(raw) as image:
                if image.width * image.height > 12_000_000:
                    return None
                image.thumbnail((280, 260))
                return image.convert("RGB")
    except (requests.RequestException, OSError, ValueError, UnidentifiedImageError, Image.DecompressionBombError):
        return None


def evidence_sheet(rows):
    with ThreadPoolExecutor(max_workers=4) as workers:
        photos = [(r["asin"], im) for r, im in zip(rows, workers.map(thumbnail, rows)) if im is not None]
    if not photos:
        return None, []
    cols = min(3, len(photos))
    sheet = Image.new("RGB", (cols * 300, ((len(photos) + cols - 1) // cols) * 300), "white")
    draw = ImageDraw.Draw(sheet)
    for index, (asin, image) in enumerate(photos):
        x, y = index % cols * 300, index // cols * 300
        sheet.paste(image, (x + (300 - image.width) // 2, y))
        draw.text((x + 10, y + 265), asin, fill="black", font_size=22)
    output = BytesIO()
    sheet.save(output, format="JPEG", quality=85)
    return output.getvalue(), [asin for asin, _ in photos]
