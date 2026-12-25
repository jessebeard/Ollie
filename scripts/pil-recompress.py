#!/usr/bin/env python3
"""
Recompress a JPEG with Pillow's bundled libjpeg (independent third-party
encoder ground truth for the Aegis-DCT cross-encoder acceptance suite).

Usage:
    python scripts/pil-recompress.py <in.jpg> <out.jpg> <quality> <subsampling> [qtables_json]

- <subsampling>: '4:4:4' (0), '4:2:2' (1), '4:2:0' (2), '4:1:1' (3).
- <qtables_json>: optional JSON array of 64 quantization entries in
  zigzag order (Pillow's convention); when present, these tables are
  used verbatim and <quality> is ignored.
"""
import json
import sys

from PIL import Image

def main():
    if len(sys.argv) < 5:
        raise SystemExit(__doc__)
    inp, outp = sys.argv[1], sys.argv[2]
    quality = int(sys.argv[3])
    sub_map = {'4:4:4': 0, '4:2:2': 1, '4:2:0': 2, '2x2': 2, '4:1:1': 3}
    subsampling = sub_map[sys.argv[4]] if sys.argv[4] in sub_map else int(sys.argv[4])
    rest = sys.argv[5:]
    kwargs = {}
    if rest and rest[0].startswith('['):
        tables = json.loads(rest[0])
        # Pillow expects a list of per-table lists; a flat list is one
        # (luma) table.
        kwargs['qtables'] = tables if tables and isinstance(tables[0], list) else [tables]
        rest = rest[1:]
    if '--progressive' in rest:
        kwargs['progressive'] = True
    with Image.open(inp) as im:
        im = im.convert('RGB')
        im.save(outp, 'JPEG', quality=quality, subsampling=subsampling, **kwargs)

if __name__ == '__main__':
    main()
