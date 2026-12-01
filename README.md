# EmoGo (HW12) — R15H41002

Experience-sampling app that collects three data types 3× a day:

| Type | How | Storage |
|---|---|---|
| Sentiment (mood 1–5) | active, foreground, structured | MongoDB `sentiments` |
| Vlog (≤5 s video) | active, foreground, unstructured | MongoDB GridFS `vlogs_fs` + `vlogs` metadata |
| GPS (lat/lon) | passive, attached to each check-in | MongoDB `gps` |

## Frontend (`frontend/`, Expo SDK 58)
- `expo-notifications`: daily reminders at 09:00 / 14:00 / 21:00
- `expo-camera`: front camera vlog recording
- `expo-location`: GPS coordinates
- Backend URL is set in `frontend/config.js`

```
cd frontend
npm install
npx expo start --tunnel                                  # dev with Expo Go
npx eas-cli@latest build -p android --profile preview    # .apk
```

## Backend (`backend/`, FastAPI + MongoDB Atlas, deployed on Render)
Env var: `MONGODB_URI` (Atlas connection string).

| Route | Purpose |
|---|---|
| `POST /api/sentiments` | `{mood, ts, device_id, session_id}` |
| `POST /api/gps` | `{latitude, longitude, accuracy, ts, ...}` |
| `POST /api/vlogs` | multipart: `file`, `ts`, `device_id`, `session_id` |
| `GET /export` | data viewing / downloading page |
| `GET /export/all.zip` | all CSVs + all videos |
| `GET /export/{sentiments,gps,vlogs}.csv` | single CSV |
| `GET /vlogs/{id}` | stream one video |
| `GET /docs`, `/redoc` | API docs |

```
cd backend
pip install -r requirements.txt
MONGODB_URI="mongodb+srv://..." uvicorn main:app --reload
```
