# Paper Forge proxy

One small function that holds a single Gemini key, so a student never sees or needs one.

Paper Forge is a static app: [shivangandhi777-source.github.io/paper-forge](https://shivangandhi777-source.github.io/paper-forge/). Without this, every student would have to make a Google AI Studio key and paste it in, which is where a real student stops.

## Two fixed operations

`POST /api/mark` — mark one page of answers.

```json
{ "image": "data:image/jpeg;base64,...",
  "questions": [ { "number": "Q1", "text": "...", "marks": 2, "scheme": "..." } ],
  "subject": "Physics", "chapter": "Current Electricity",
  "pageNote": "page 1 of 3", "fixNote": "optional, what was wrong last time" }
```

`POST /api/scheme` — read a question paper and its marking scheme into questions.

`GET /health` — the model name, the limits, and how many calls the service has used today.

There is no parameter for the model, the endpoint, the prompt or the provider. The server owns all four, so this cannot be used as an open relay to anyone's API.

## Limits

Every one of these is enforced here, in the function, not in the browser:

| Cap | Value |
| --- | --- |
| Whole request | 6 MB |
| Image | 4.5 M base64 characters, JPEG or PNG only |
| Questions per call | 30 |
| Calls per IP | 25 an hour, 60 a day |
| Calls for everyone | 250 a day |

A browser origin check is not access control, so the origin allow-list only decides who can read the reply. The counters decide who can call.

The key lives in a Google Cloud project with no billing attached, so the spend ceiling is zero by construction. When the daily cap is reached the function answers `429` and the app falls back: the sample paper still marks itself, and anyone with their own key can still paste it in.

## Run it

```bash
GEMINI_API_KEY=... PORT=8080 npm start
curl localhost:8080/health
```

Deployed on Deployxa from this repo. `GEMINI_API_KEY` is set as an environment variable there and nowhere else. The key is a separate Google Cloud project from the one on the owner's account, so nothing here can spend his own quota.
