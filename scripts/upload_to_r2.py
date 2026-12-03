"""Upload pre-extracted raw ArcheAge 3.5 costume files (.chr, .mtl, .dds) to Cloudflare R2.

Prerequisites:
    pip install boto3
    Set environment variables:
      R2_ACCOUNT_ID        = your Cloudflare Account ID
      R2_ACCESS_KEY_ID     = R2 API Token Access Key ID
      R2_SECRET_ACCESS_KEY = R2 API Token Secret Access Key
      R2_BUCKET            = your R2 bucket name (e.g. aa-costumes)

Usage:
    python scripts/upload_to_r2.py /path/to/refs/aac35/game
"""

from __future__ import annotations

import concurrent.futures
import os
import sys
from pathlib import Path


def main() -> int:
    if len(sys.argv) < 2:
        print("Usage: python scripts/upload_to_r2.py /path/to/refs/aac35/game")
        return 1

    game_dir = Path(sys.argv[1]).resolve()
    if not game_dir.is_dir():
        print(f"Directory not found: {game_dir}")
        return 1

    try:
        import boto3
    except ImportError:
        print("Install boto3 first: pip install boto3")
        return 1

    account_id = os.environ["R2_ACCOUNT_ID"]
    bucket = os.environ["R2_BUCKET"]
    s3 = boto3.client(
        "s3",
        endpoint_url=f"https://{account_id}.r2.cloudflarestorage.com",
        aws_access_key_id=os.environ["R2_ACCESS_KEY_ID"],
        aws_secret_access_key=os.environ["R2_SECRET_ACCESS_KEY"],
        region_name="auto",
    )

    files = [p for p in sorted(game_dir.rglob("*")) if p.is_file()]
    print(f"Uploading {len(files)} raw files to r2://{bucket}/game/ ...")

    content_types = {
        ".mtl": "application/xml",
        ".chr": "application/octet-stream",
        ".dds": "application/octet-stream",
        ".json": "application/json",
    }

    def upload_one(p: Path) -> str:
        rel = "game/" + p.relative_to(game_dir).as_posix().lower()
        ct = content_types.get(p.suffix.lower(), "application/octet-stream")
        s3.upload_file(
            str(p),
            bucket,
            rel,
            ExtraArgs={
                "ContentType": ct,
                "CacheControl": "public, max-age=31536000, immutable",
            },
        )
        return rel

    done = 0
    with concurrent.futures.ThreadPoolExecutor(max_workers=16) as ex:
        for _ in ex.map(upload_one, files):
            done += 1
            if done % 250 == 0 or done == len(files):
                print(f"  {done}/{len(files)} uploaded...")

    print("Upload complete! Make sure your R2 bucket has Public Access enabled + CORS allowing GET from your GitHub/Cloudflare Pages origin.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
