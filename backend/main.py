"""EmoGo backend: FastAPI + MongoDB (Atlas).

Data types collected by the EmoGo app:
  - sentiments : mood score 1-5            -> collection "sentiments"
  - gps        : latitude / longitude      -> collection "gps"
  - vlogs      : short video clips         -> GridFS bucket "vlogs" + collection "vlogs" (metadata)

Videos are stored in MongoDB GridFS (not on local disk) because the free Render
instance has an ephemeral filesystem.
"""
import csv
import html
import io
import json
import os
import zipfile
from datetime import datetime, timedelta, timezone

import gridfs
from bson import ObjectId
from bson.errors import InvalidId
from fastapi import FastAPI, File, Form, HTTPException, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import HTMLResponse, RedirectResponse, StreamingResponse
from pydantic import BaseModel, Field
from pymongo import MongoClient

MONGODB_URI = os.environ.get("MONGODB_URI", "mongodb://localhost:27017")
DB_NAME = os.environ.get("MONGODB_DB", "emogo")
MAX_VIDEO_BYTES = 50 * 1024 * 1024
TAIPEI = timezone(timedelta(hours=8))

if MONGODB_URI.startswith("mongomock://"):  # local testing only
    import mongomock
    import mongomock.gridfs

    mongomock.gridfs.enable_gridfs_integration()
    client = mongomock.MongoClient()
else:
    client = MongoClient(MONGODB_URI, serverSelectionTimeoutMS=10000)

db = client[DB_NAME]
fs = gridfs.GridFS(db, collection="vlogs_fs")

app = FastAPI(title="EmoGo Backend", version="1.0.0")
app.add_middleware(CORSMiddleware, allow_origins=["*"], allow_methods=["*"], allow_headers=["*"])


# ---------------------------------------------------------------- helpers
def now_utc() -> datetime:
    return datetime.now(timezone.utc)


def parse_ts(ts: str | None) -> datetime:
    """Parse the client timestamp (ISO 8601); fall back to server time."""
    if not ts:
        return now_utc()
    try:
        dt = datetime.fromisoformat(ts.replace("Z", "+00:00"))
    except ValueError:
        raise HTTPException(422, f"bad timestamp: {ts}")
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc)


def as_utc(dt: datetime) -> datetime:
    # MongoDB returns naive datetimes that are actually UTC
    return dt.replace(tzinfo=timezone.utc) if dt.tzinfo is None else dt


def fmt_local(dt: datetime) -> str:
    return as_utc(dt).astimezone(TAIPEI).strftime("%Y-%m-%d %H:%M:%S")


def fetch(coll: str) -> list[dict]:
    return list(db[coll].find().sort("ts", 1))


def span_hours(docs: list[dict]) -> float:
    if len(docs) < 2:
        return 0.0
    return (as_utc(docs[-1]["ts"]) - as_utc(docs[0]["ts"])).total_seconds() / 3600


# ---------------------------------------------------------------- models
class SentimentIn(BaseModel):
    mood: int = Field(ge=1, le=5)
    ts: str | None = None
    device_id: str = "unknown"
    session_id: str | None = None


class GpsIn(BaseModel):
    latitude: float = Field(ge=-90, le=90)
    longitude: float = Field(ge=-180, le=180)
    accuracy: float | None = None
    ts: str | None = None
    device_id: str = "unknown"
    session_id: str | None = None


# ---------------------------------------------------------------- write API
@app.post("/api/sentiments", status_code=201)
def add_sentiment(item: SentimentIn):
    doc = item.model_dump()
    doc["ts"] = parse_ts(item.ts)
    doc["received_at"] = now_utc()
    res = db.sentiments.insert_one(doc)
    return {"id": str(res.inserted_id)}


@app.post("/api/gps", status_code=201)
def add_gps(item: GpsIn):
    doc = item.model_dump()
    doc["ts"] = parse_ts(item.ts)
    doc["received_at"] = now_utc()
    res = db.gps.insert_one(doc)
    return {"id": str(res.inserted_id)}


@app.post("/api/vlogs", status_code=201)
def add_vlog(
    file: UploadFile = File(...),
    ts: str | None = Form(None),
    device_id: str = Form("unknown"),
    session_id: str | None = Form(None),
):
    data = file.file.read(MAX_VIDEO_BYTES + 1)
    if len(data) > MAX_VIDEO_BYTES:
        raise HTTPException(413, "video too large (max 50 MB)")
    if not data:
        raise HTTPException(422, "empty file")
    t = parse_ts(ts)
    ext = os.path.splitext(file.filename or "")[1] or ".mp4"
    filename = f"vlog_{t.astimezone(TAIPEI).strftime('%Y%m%d_%H%M%S')}{ext}"
    content_type = file.content_type or "video/mp4"
    file_id = fs.put(data, filename=filename, content_type=content_type)
    res = db.vlogs.insert_one({
        "file_id": file_id,
        "filename": filename,
        "content_type": content_type,
        "size": len(data),
        "ts": t,
        "received_at": now_utc(),
        "device_id": device_id,
        "session_id": session_id,
    })
    return {"id": str(res.inserted_id), "filename": filename}


# ---------------------------------------------------------------- read API
@app.get("/health")
def health():
    client.admin.command("ping")
    return {"status": "ok"}


@app.get("/api/summary")
def summary():
    out = {}
    for coll in ("sentiments", "gps", "vlogs"):
        docs = fetch(coll)
        out[coll] = {
            "count": len(docs),
            "first": fmt_local(docs[0]["ts"]) if docs else None,
            "last": fmt_local(docs[-1]["ts"]) if docs else None,
            "span_hours": round(span_hours(docs), 2),
        }
    return out


@app.get("/vlogs/{vlog_id}")
def get_vlog(vlog_id: str, download: bool = False):
    try:
        meta = db.vlogs.find_one({"_id": ObjectId(vlog_id)})
    except InvalidId:
        meta = None
    if not meta:
        raise HTTPException(404, "vlog not found")
    data = fs.get(meta["file_id"]).read()
    disp = "attachment" if download else "inline"
    return StreamingResponse(
        io.BytesIO(data),
        media_type=meta.get("content_type", "video/mp4"),
        headers={"Content-Disposition": f'{disp}; filename="{meta["filename"]}"'},
    )


# ---------------------------------------------------------------- export
SENT_COLS = ["id", "time_taipei", "mood", "device_id", "session_id"]
GPS_COLS = ["id", "time_taipei", "latitude", "longitude", "accuracy", "device_id", "session_id"]
VLOG_COLS = ["id", "time_taipei", "filename", "size_bytes", "device_id", "session_id"]


def rows(coll: str) -> list[list]:
    docs = fetch(coll)
    if coll == "sentiments":
        return [[str(d["_id"]), fmt_local(d["ts"]), d["mood"], d.get("device_id"), d.get("session_id")] for d in docs]
    if coll == "gps":
        return [[str(d["_id"]), fmt_local(d["ts"]), d["latitude"], d["longitude"], d.get("accuracy"),
                 d.get("device_id"), d.get("session_id")] for d in docs]
    return [[str(d["_id"]), fmt_local(d["ts"]), d["filename"], d["size"], d.get("device_id"),
             d.get("session_id")] for d in docs]


def to_csv(cols: list[str], data: list[list]) -> str:
    buf = io.StringIO()
    w = csv.writer(buf)
    w.writerow(cols)
    w.writerows(data)
    return buf.getvalue()


@app.get("/export/{name}.csv")
def export_csv(name: str):
    cols = {"sentiments": SENT_COLS, "gps": GPS_COLS, "vlogs": VLOG_COLS}.get(name)
    if not cols:
        raise HTTPException(404)
    return StreamingResponse(
        io.BytesIO(to_csv(cols, rows(name)).encode("utf-8-sig")),
        media_type="text/csv",
        headers={"Content-Disposition": f'attachment; filename="{name}.csv"'},
    )


@app.get("/export/all.zip")
def export_zip():
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as z:
        z.writestr("sentiments.csv", to_csv(SENT_COLS, rows("sentiments")))
        z.writestr("gps.csv", to_csv(GPS_COLS, rows("gps")))
        z.writestr("vlogs.csv", to_csv(VLOG_COLS, rows("vlogs")))
        z.writestr("summary.json", json.dumps(summary(), ensure_ascii=False, indent=2))
        for d in fetch("vlogs"):
            z.writestr(f"vlogs/{d['filename']}", fs.get(d["file_id"]).read())
    buf.seek(0)
    stamp = datetime.now(TAIPEI).strftime("%Y%m%d_%H%M")
    return StreamingResponse(
        buf,
        media_type="application/zip",
        headers={"Content-Disposition": f'attachment; filename="emogo_export_{stamp}.zip"'},
    )


def html_table(cols: list[str], data: list[list], link_col: int | None = None) -> str:
    if not data:
        return "<p class='empty'>No records yet.</p>"
    head = "".join(f"<th>{html.escape(c)}</th>" for c in cols)
    body = []
    for r in data:
        cells = []
        for i, v in enumerate(r):
            text = html.escape("" if v is None else str(v))
            if link_col is not None and i == link_col:
                vid = html.escape(r[0])
                text = (f"<a href='/vlogs/{vid}' target='_blank'>{text}</a> "
                        f"(<a href='/vlogs/{vid}?download=true'>download</a>)")
            cells.append(f"<td>{text}</td>")
        body.append("<tr>" + "".join(cells) + "</tr>")
    return f"<table><thead><tr>{head}</tr></thead><tbody>{''.join(body)}</tbody></table>"


@app.get("/", include_in_schema=False)
def root():
    return RedirectResponse("/export")


@app.get("/export", response_class=HTMLResponse)
def export_page():
    s = summary()
    cards = "".join(
        f"<div class='card'><h3>{name}</h3><p><b>{v['count']}</b> records</p>"
        f"<p>first: {v['first'] or '-'}<br>last: {v['last'] or '-'}</p>"
        f"<p>span: {v['span_hours']} h</p></div>"
        for name, v in s.items()
    )
    return f"""<!doctype html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>EmoGo Data Export</title>
<style>
 body {{ font-family: system-ui, sans-serif; margin: 2rem auto; max-width: 1000px; padding: 0 1rem; color: #222; }}
 h1 {{ margin-bottom: .2rem; }} .sub {{ color: #666; margin-top: 0; }}
 .cards {{ display: flex; gap: 1rem; flex-wrap: wrap; }}
 .card {{ border: 1px solid #ddd; border-radius: 8px; padding: .5rem 1rem; min-width: 200px; }}
 .btn {{ display: inline-block; padding: .5rem 1rem; margin: .3rem .3rem .3rem 0; background: #2563eb; color: #fff;
        border-radius: 6px; text-decoration: none; }}
 .btn.alt {{ background: #64748b; }}
 table {{ border-collapse: collapse; width: 100%; font-size: .9rem; margin-bottom: 1.5rem; }}
 th, td {{ border: 1px solid #ddd; padding: .35rem .5rem; text-align: left; }}
 th {{ background: #f3f4f6; }} .empty {{ color: #888; }}
</style></head><body>
<h1>EmoGo Data Export</h1>
<p class="sub">All times are Asia/Taipei (UTC+8).</p>
<div class="cards">{cards}</div>
<p>
 <a class="btn" href="/export/all.zip">Download everything (.zip, incl. videos)</a>
 <a class="btn alt" href="/export/sentiments.csv">sentiments.csv</a>
 <a class="btn alt" href="/export/gps.csv">gps.csv</a>
 <a class="btn alt" href="/export/vlogs.csv">vlogs.csv</a>
</p>
<h2>Sentiments (mood 1-5)</h2>{html_table(SENT_COLS, rows("sentiments"))}
<h2>GPS coordinates</h2>{html_table(GPS_COLS, rows("gps"))}
<h2>Vlogs</h2>{html_table(VLOG_COLS, rows("vlogs"), link_col=2)}
<p class="sub">API docs: <a href="/docs">/docs</a> · <a href="/redoc">/redoc</a></p>
</body></html>"""
