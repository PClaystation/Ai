# General-Purpose AI Server

This project runs an Express API in front of Ollama and provides:

- Backward-compatible single-turn endpoint (`/ask`)
- Multi-turn chat sessions (`/chat`)
- Streaming responses via SSE (`/chat/stream`)
- Optional caller-provided context per request
- Response caching with TTL
- Per-IP rate limiting
- Session inspection and cleanup endpoints
- Model listing, health checks, and runtime stats

## Endpoints

- `POST /ask`: single-turn answer, backward compatible response shape.
- `POST /chat`: session-based chat with memory and model/style controls.
- `POST /chat/stream`: SSE streaming chat response.
- `GET /session/:sessionId`: read one session.
- `DELETE /session/:sessionId`: delete one session.
- `GET /sessions`: list recent sessions.
- `GET /models`: list Ollama models.
- `GET /stats`: request/cache/session counters.
- `GET /health`: API and Ollama connectivity status.

## Quick Start

1. Start Ollama and ensure a model is available (default: `mistral`).
2. Run this server.
3. Send requests to `http://localhost:3001`.

## Example Requests

Single turn:

```bash
curl -s http://localhost:3001/ask \
  -H 'Content-Type: application/json' \
  -d '{"question":"Summarize how TCP handshake works"}'
```

Session chat:

```bash
curl -s http://localhost:3001/chat \
  -H 'Content-Type: application/json' \
  -d '{
    "message":"Help me plan a study schedule for 2 weeks",
    "style":"detailed",
    "historyMessages":12,
    "options":{"temperature":0.6,"num_predict":500}
  }'
```

Streaming chat (SSE):

```bash
curl -N http://localhost:3001/chat/stream \
  -H 'Content-Type: application/json' \
  -d '{"message":"Explain recursion with a small JS example"}'
```

## Request Options (`/chat` and `/chat/stream`)

- `sessionId` (string): continue an existing conversation.
- `reset` (boolean): clear prior session history before answering.
- `style` (`concise` | `balanced` | `detailed`): response depth control.
- `model` (string): override the default model.
- `historyMessages` (number): how many prior messages to include.
- `context` (string or string[]): optional caller-provided context for this request only.
- `useContext` (boolean): use the provided `context` field if present (default `true`).
- `useCache` (boolean): enable response cache (default `true`).
- `includeDebug` (boolean, `/chat` only): include debug metadata in response.
- `options` object:
  - `temperature` (`0..2`)
  - `top_p` (`0..1`)
  - `num_predict` (`1..4096`)
  - `repeat_penalty` (`0.8..2`)

## Environment Variables

- `PORT` (default `3001`)
- `OLLAMA_BASE_URL` (default `http://localhost:11434`)
- `MODEL_NAME` (default `mistral`)
- `REQUEST_TIMEOUT_MS` (default `120000`)
- `CHAT_BACKEND_TIMEOUT_MS` (default `8000`, capped by `REQUEST_TIMEOUT_MS`)
- `MAX_MESSAGE_CHARS` (default `4000`)
- `MAX_HISTORY_MESSAGES` (default `24`)
- `MAX_SESSION_MESSAGES` (default `80`)
- `SESSION_TTL_MS` (default `43200000`)
- `MAX_SESSIONS` (default `1000`)
- `CACHE_TTL_MS` (default `60000`)
- `MAX_CACHE_ITEMS` (default `500`)
- `RATE_LIMIT_WINDOW_MS` (default `60000`)
- `RATE_LIMIT_MAX_REQUESTS` (default `80`)
