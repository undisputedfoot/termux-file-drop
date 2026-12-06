# ⚡ Termux Drop (Local Wi-Fi, Hotspot & Free Cloud File Share)

A zero-dependency file-sharing server in pure Python. Works in three ways:
1. **Offline / Mobile Hotspot (Termux):** Share files directly with nearby phones/PCs with **zero internet**.
2. **Remote Tunnel (Termux + Cloudflare):** Share from your phone over mobile data or Wi-Fi anywhere in the world.
3. **Always-Online Free Cloud (No Phone / No Termux Needed):** Deploy directly to **Render** or **Hugging Face Spaces** with **Supabase Storage** so your files stay online 24/7 even when your phone is off.

---

## ☁️ Free Cloud Setup (No Credit Card Required)

### Step 1: Create Free Persistent Cloud Storage (Supabase)
Free cloud servers wipe local files when they restart, so store files in a free **Supabase** bucket (1 GB free, no card required):
1. Sign up free at [supabase.com](https://supabase.com) and create a new project.
2. Go to **Storage** → **New bucket** → name it `files` (keep it private).
3. Go to **Project Settings** → **API** and copy:
   - **Project URL** (`SUPABASE_URL`)
   - **`service_role` secret key** (`SUPABASE_KEY`)

### Step 2: Deploy Free Server (Pick Either One)

#### Option A: Render (Easiest from GitHub)
1. Sign up free at [render.com](https://render.com) with your GitHub account.
2. Click **New +** → **Web Service** → select your `termux-file-drop` repository.
3. Choose **Runtime: Python 3**, **Start Command:** `python3 server.py`, **Plan: Free**.
4. Under **Environment Variables**, add:
   - `SUPABASE_URL` = your Supabase Project URL
   - `SUPABASE_KEY` = your Supabase `service_role` key
   - `SUPABASE_BUCKET` = `files`
   - `ACCESS_PIN` = *(optional)* a password/PIN to lock your dashboard
5. Click **Create Web Service**. You get a permanent `https://...onrender.com` URL!

#### Option B: Hugging Face Spaces (Docker)
1. Sign up free at [huggingface.co](https://huggingface.co) → **New Space** → **Docker (Blank)**.
2. Push or connect this repo (`Dockerfile` is included).
3. In **Settings → Variables and secrets**, add `SUPABASE_URL`, `SUPABASE_KEY`, `SUPABASE_BUCKET=files`, and optional `ACCESS_PIN`.

---

## 📱 Running on Termux (Phone)

### Start locally + Cloudflare Tunnel
```bash
bash start.sh
```

### Offline / Mobile Hotspot Only
1. Turn on **Mobile Hotspot** (internet can be off) and connect your friend's phone to your hotspot.
2. Open `http://localhost:8080` on your phone to see your active Hotspot IP, or open `http://<your-ip>:8080` on your friend's phone.

### Environment Variables
| Variable | Default | Description |
| :--- | :--- | :--- |
| `PORT` | `8080` (`7860` on HF Spaces) | HTTP server port |
| `SHARED_DIR` | `./shared` | Local folder when not using Supabase |
| `ENABLE_TUNNEL` | `1` locally, `0` in cloud | Enable Cloudflare Tunnel |
| `ACCESS_PIN` | *(empty)* | Optional PIN lock for web dashboard |
| `SUPABASE_URL` | *(empty)* | Supabase project URL for cloud storage |
| `SUPABASE_KEY` | *(empty)* | Supabase service_role key |
| `SUPABASE_BUCKET` | `files` | Supabase Storage bucket name |
