"""Stream-upload all pre-extracted raw 3.5 costume files directly from aacm-viewer-win-complete.zip to Cloudflare R2.

Pre-configured for bucket 'aa-costumes' (Account 2f174866bbff9f88e19f619a586e6371).
Resumable: skips objects already present in R2.

Usage:
    R2_ACCESS_KEY_ID=... R2_SECRET_ACCESS_KEY=... \
    /home/milanvl/Documents/AAEmu/costume-maker/.venv/bin/python \
    /home/milanvl/Documents/AAEmu/aa-costume-web-viewer/scripts/upload_zip_to_r2.py
"""

from __future__ import annotations

import concurrent.futures
import os
import sys
import threading
import zipfile
from pathlib import Path

import boto3
from botocore.config import Config

ACCOUNT_ID = os.environ.get("R2_ACCOUNT_ID", "2f174866bbff9f88e19f619a586e6371")
BUCKET = os.environ.get("R2_BUCKET", "aa-costumes")
DEFAULT_ZIP = Path("/home/milanvl/Documents/AAEmu/costume-maker/dist/releases/aacm-viewer-win-complete.zip")
PREFIX = "aacm-viewer-win-complete/refs/aac35/"

CONTENT_TYPES = {
    ".mtl": "application/xml",
    ".chr": "application/octet-stream",
    ".dds": "application/octet-stream",
    ".json": "application/json",
}


def main() -> int:
    zip_path = Path(sys.argv[1]) if len(sys.argv) > 1 else DEFAULT_ZIP
    if not zip_path.is_file():
        print(f"Zip not found: {zip_path}")
        return 1

    access_key = os.environ.get("R2_ACCESS_KEY_ID", "").strip()
    secret_key = os.environ.get("R2_SECRET_ACCESS_KEY", "").strip()
    if not access_key or not secret_key:
        print("Set R2_ACCESS_KEY_ID and R2_SECRET_ACCESS_KEY environment variables first.")
        return 1

    s3 = boto3.client(
        "s3",
        endpoint_url=f"https://{ACCOUNT_ID}.r2.cloudflarestorage.com",
        aws_access_key_id=access_key,
        aws_secret_access_key=secret_key,
        region_name="auto",
        config=Config(max_pool_connections=32, retries={"max_attempts": 5, "mode": "standard"}),
    )

    print(f"Checking existing objects in r2://{BUCKET}/game/ ...")
    existing: set[str] = set()
    paginator = s3.get_paginator("list_objects_v2")
    for page in paginator.paginate(Bucket=BUCKET, Prefix="game/"):
        for obj in page.get("Contents", []):
            existing.add(obj["Key"])
    print(f"Already uploaded: {len(existing)} files.")

    with zipfile.ZipFile(zip_path, "r") as zf:
        entries = [
            info.filename
            for info in zf.infolist()
            if not info.is_dir() and info.filename.startswith(PREFIX + "game/")
        ]

    todo = []
    for name in entries:
        key = name[len(PREFIX) :].lower()
        if key not in existing:
            todo.append((name, key))

    print(f"Uploading {len(todo)} remaining files (of {len(entries)} total) to r2://{BUCKET}/ ...")
    if not todo:
        print("Everything is already uploaded!")
        return 0

    zip_lock = threading.Lock()
    zf_shared = zipfile.ZipFile(zip_path, "r")

    def upload_one(item: tuple[str, str]) -> str:
        arcname, key = item
        with zip_lock:
            data = zf_shared.read(arcname)
        ext = Path(key).suffix.lower()
        s3.put_object(
            Bucket=BUCKET,
            Key=key,
            Body=data,
            ContentType=CONTENT_TYPES.get(ext, "application/octet-stream"),
            CacheControl="public, max-age=31536000, immutable",
        )
        return key

    done = 0
    try:
        with concurrent.futures.ThreadPoolExecutor(max_workers=24) as ex:
            for _ in ex.map(upload_one, todo):
                done += 1
                if done % 250 == 0 or done == len(todo):
                    print(f"  {done}/{len(todo)} uploaded...")
    finally:
        zf_shared.close()

    print(f"DONE! All {len(entries)} costume files are live at https://pub-831eafc411f241b4a723d70b9d0565c4.r2.dev/game/...")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
