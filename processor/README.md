# Genspark processor

GitHub Actions is the heavy worker. The website only inserts a job into MongoDB.

If this workflow is already running, leave it. A new job stays `queued` until `claim_next` takes the oldest document. The workflow uses `cancel-in-progress: false` so a wake never stops the current runner.

## Secrets

| Secret | Used for |
| --- | --- |
| `MONGODB_URI` | Same URL as the website |
| `MONGODB_DB` | Optional, default `genspark` |
| `GEMINI_API_KEY` | Gemini CLI harness for agent jobs |

Dispatch `Genspark Processor` once. It loops for about 5.5 hours and claims whatever arrives.
