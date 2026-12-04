# Does it sound human? — team chat test

A chat page for the team to talk to our assistant and rate every reply:
**Sounds human / Not sure / Doesn't sound human**, with an optional note, plus an overall rating per chat.

- **Page:** GitHub Pages (`index.html`), shareable link, protected by the team passcode.
- **Backend:** Cloudflare Worker (`worker/worker.js`) on Workers AI with the human-feel prompt v2. Default model Qwen 3.8 27B; if it fails, the Worker falls back through Gemma 4, GLM 4.7 Flash, gpt-oss-20b and Llama 3.3 70B. Each reply logs which model wrote it.
- **Logs:** every message, rating and note is stored in Cloudflare D1 (`worker/schema.sql`) for review.

Testers are told on the sign-in screen that their chats are recorded. The passcode and admin key are stored only as SHA-256 hashes in the Worker code.

To review: open `https://<worker-url>/api/export?key=<admin key>&format=csv` (admin key held by Sam).
