# Paper Forge proxy

One small function that holds a single Gemini key, so a student never sees or needs one.

Paper Forge is a static app: [shivangandhi777-source.github.io/paper-forge](https://shivangandhi777-source.github.io/paper-forge/). Without this, every student would have to make a Google AI Studio key and paste it in, which is where a real student stops.

## Four fixed operations

`POST /api/mark` — mark one page of answers.

```json
{ "image": "data:image/jpeg;base64,...",
  "questions": [ { "number": "Q1", "text": "...", "marks": 2, "scheme": "..." } ],
  "subject": "Physics", "chapter": "Current Electricity",
  "pageNote": "page 1 of 3", "fixNote": "optional, what was wrong last time" }
```

`POST /api/scheme` — read a question paper and its marking scheme into questions.

`POST /api/review` — read a page a teacher has already marked, and explain each deduction.

```json
{ "image": "data:image/jpeg;base64,...",
  "subject": "Physics", "chapter": "Current Electricity",
  "pageNote": "page 1 of 3", "fixNote": "optional, what was wrong last time" }
```

No questions and no scheme: the teacher's marks on the page are the scheme. It returns, per
question, the teacher's own marks, a box around the answer, and one entry per deduction with
what the student wrote, why it is wrong and how to do it correctly. It is told not to mark the
page again and not to invent a fault the teacher did not mark.

`POST /api/practice` — write one new question on a named sub-topic, with its scheme, for the practice tab.

`GET /api/health` — the model name, the limits, and how many calls the service has used today.

There is no parameter for the model, the endpoint, the prompt or the provider, and practice takes no image at all. The server owns all four, so this cannot be used as an open relay to anyone's API.

## Limits

Every one of these is enforced here, in the function, not in the browser:

| Cap | Value |
| --- | --- |
| Whole request | 4 MB |
| Image | 3 M base64 characters, JPEG or PNG only |
| Questions per call | 30 |
| Calls per IP | 30 an hour, 100 a day |
| Calls for everyone | 600 a day |

## Capacity note

These caps are sized for a person, not a script. Thirty marks an hour from one connection is far more than anyone reaches by hand; its only job is to stop a loop. Six hundred marks a day for everyone is about five days of remote judging spread across many judges. The counters live in the function's memory, so on a serverless host they are per instance rather than global: treat them as a strong speed bump, not a hard wall. The hard ceiling on spend is the Google Cloud project itself, which has no billing attached, so it cannot spend anything.

When the service is busy the app says so in plain words, offers the one-click sample sheet so the app can still be seen working, and offers the visitor's own key. It never says "rate limited".

A browser origin check is not access control, so the origin allow-list only decides who can read the reply. The counters decide who can call.

The key lives in a Google Cloud project with no billing attached, so the spend ceiling is zero by construction. When the daily cap is reached the function answers `429` and the app falls back: the sample paper still marks itself, and anyone with their own key can still paste it in.

## Run it

```bash
GEMINI_API_KEY=... PORT=8080 npm start
curl localhost:8080/health
```

Deployed on Vercel from this repo (`vercel.json` and the routes in `api/`), at `paper-forge-proxy.vercel.app`. `GEMINI_API_KEY` is set as an environment variable there and nowhere else. The key is a separate Google Cloud project from the one on the owner's account, so nothing here can spend his own quota.

Deployed from this repository on every push to main.
