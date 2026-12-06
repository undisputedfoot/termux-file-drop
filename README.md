# ⚡ Termux Drop (Wi-Fi, Hotspot & Cloud File Share)

A zero-dependency file-sharing server in pure Python supporting local offline Wi-Fi/Hotspot sharing, Cloudflare Tunnel, and free 24/7 cloud hosting (Render / Hugging Face Spaces + Supabase Storage).

## ✨ Features
- **Folders & Organization:** Create folders, browse breadcrumbs, rename and move files or folders.
- **In-Browser Previews:** Preview PDFs, images, videos (with HTTP Range seeking), audio, and text/code directly in the browser.
- **Isolated Friend / Guest Spaces:** Friends can create or open their own passcode-protected space (or use an Invite Link) to upload and manage their own files without seeing or interfering with yours.
- **Shareable Links:** Generate expiring read-only links for specific files or folders without sharing your Owner PIN, and revoke them anytime.
- **Batch Actions & Streaming Uploads:** Multi-file/folder drag-and-drop upload queue, multi-select ZIP downloads, bulk move, and bulk delete.
- **Polished UI:** Dark/light theme toggle, sorting by name/date/size, instant search, and mobile-responsive layout.

---

## ☁️ Free Cloud Setup (Render + Supabase Storage)

### 1. Create Persistent Storage on Supabase (1 GB Free)
1. Sign up free at [supabase.com](https://supabase.com) and create a project.
2. Go to **Storage** → **New bucket** → create a private bucket named **`files`**.
3. Go to **Project Settings → API Keys** and copy **Project URL** (`SUPABASE_URL`) and the **Secret key** (`SUPABASE_KEY`).

### 2. Deploy on Render (Free Plan)
1. Connect this GitHub repo to a **Web Service** on [render.com](https://render.com).
2. **Build Command:** `python3 -m py_compile server.py storage.py auth.py`
3. **Start Command:** `python3 server.py`
4. **Environment Variables:**
   - `ENABLE_TUNNEL` = `0`
   - `ALLOW_GUEST_SPACES` = `1`
   - `SUPABASE_URL` = your Supabase Project URL
   - `SUPABASE_KEY` = your Supabase Secret key (`sb_secret_...`)
   - `SUPABASE_BUCKET` = `files`
   - `ACCESS_PIN` = your private Owner PIN

---

## 📱 Running on Termux (Phone)
```bash
bash start.sh
```

| Variable | Default | Description |
| :--- | :--- | :--- |
| `PORT` | `8080` (`7860` on HF Spaces) | HTTP server port |
| `SHARED_DIR` | `./shared` | Local folder when not using Supabase |
| `ENABLE_TUNNEL` | `1` locally, `0` in cloud | Enable Cloudflare Tunnel |
| `ACCESS_PIN` | *(empty)* | Optional Owner PIN lock |
| `ALLOW_GUEST_SPACES` | `1` | Allow friends to create/open isolated guest spaces |
| `SUPABASE_URL` | *(empty)* | Supabase Project URL |
| `SUPABASE_KEY` | *(empty)* | Supabase Secret / `service_role` key |
| `SUPABASE_BUCKET` | `files` | Supabase Storage bucket name |
