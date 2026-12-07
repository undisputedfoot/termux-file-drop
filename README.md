# ⚡ Termux Drop (Wi-Fi, Hotspot & Cloud File Share)

A zero-dependency file-sharing server in pure Python supporting local offline Wi-Fi/Hotspot sharing, Cloudflare Tunnel, and free 24/7 cloud hosting (Render / Hugging Face Spaces + Supabase Storage).

## ✨ Features
- **Metadata Inspector & 1-Click Scrubber (`🕵️`):** Inspect hidden EXIF, GPS location, camera, author, and Office XML tags inside JPEGs, PNGs, PDFs, `.docx`, `.pptx`, and `.xlsx`, and strip all tracking metadata in one click.
- **Visual PDF Studio (`📄`) & Merge (`🔗`):** Delete or keep pages, reorder pages, rotate pages, add custom watermark stamps, and merge multiple PDFs — 100% pure Python stdlib.
- **PDF ↔ Word (`.docx`) Converter & Composer (`🔄`):** Convert PDFs to `.docx`, `.docx` back to PDF, extract Word text, or compose formatted text/Markdown directly into `.pdf` or `.docx`.
- **Locked Folders + PIN Recovery (`🔒` / `🗝️`):** Password-protect individual folders with optional hints, recover misplaced folder locks via Owner PIN or an **Emergency Recovery Key (`DROP-XXXX-XXXX-XXXX`)**, reset misplaced Owner PINs, and reset Guest Space passcodes.
- **Interactive User Manual & Fun Personalization (`📖` / `🎉`):** Searchable built-in User Manual, step-by-step Interactive Guided Tour, 5 accent color themes, and celebratory confetti + optional WebAudio sound FX.
- **Biometric Passkeys (Fingerprint / FaceID):** Zero-dependency WebAuthn (ES256 P-256) login in **⚙️ Settings** so you can unlock your Owner Vault with 1 tap without typing your PIN.
- **File Time Machine (Version History):** Automatic snapshots whenever files are overwritten, with 1-click **Restore** or download of older versions (`🕰️ Versions`).
- **Full-Text Search + Free Gemini AI Q&A:** Search *inside* text, Markdown, code, and PDFs (`🔎 Inside Files`), plus optional browser-side Gemini API Q&A (`✨ Ask AI`) using your own free key.
- **Live Watch Party & Co-Draw Room:** Synced audio/video playback (`🎉 Watch Party`) and real-time collaborative drawing/image annotation (`🎨 Co-Draw` / `🎨 Annotate`) with snapshot PNG export.
- **Instant Webhook Alerts:** Free Discord, Telegram, and custom JSON notifications (`🔔`) on uploads, share downloads, and new Guest Spaces.
- **Folders, Global Search & File Management:** Create folders, browse breadcrumbs, search across all nested folders (`🌐 All Folders`), rename and move files or folders.
- **In-Browser Previews & Media Players:** Rich Markdown viewer, inline Text/Code editor, PDFs, images, videos (with HTTP Range seeking), **Audio Playlist**, **Photo Slideshow**, and **Thumbnail Grid / List** toggle.
- **Zero-Knowledge Encryption & Media Tools:** Optional browser-side AES-256-GCM encryption (`.tdenc`), photo compression before upload, **Voice Note** recorder, and **Camera Scan-to-PDF**.
- **Isolated Friend / Guest Spaces + Quotas:** Passcode-protected isolated spaces (`GUEST_QUOTA_MB`) + expiring/password-locked/burn-after-reading **Share Links** with custom short aliases (`/?s=alias`), **QR Codes**, and downloadable **QR Poster PNG** cards.
- **Live Sync, P2P & Collaboration:** Real-time SSE updates, direct WebRTC **P2P Beam** for unlimited file sizes, stars/pins, download counters, emoji reactions, comments, **Clipboard Drop**, **Trash & Undo**, **Analytics**, and **Full Vault Backup (.zip)**.
- **Direct-to-Supabase Uploads + Smart Wake UI:** Browser uploads 1-hop straight to Supabase via signed URLs (falling back to server proxy automatically) and auto-retries gracefully during Render cold starts.

---

## ⏰ Keep Render Free Tier Awake 24/7 (Optional, Free)
Render's free web service sleeps after 15 minutes of inactivity. To keep it instant:
1. Sign up free at **[cron-job.org](https://cron-job.org)** or **[uptimerobot.com](https://uptimerobot.com)**.
2. Create a job / monitor that sends a `GET` request every **10 minutes** to:
   `https://your-app.onrender.com/health`

---

## 📱 Termux CLI, Sync & Android "Share → Termux"

Install the Android Share hooks (`~/bin/termux-file-editor` and `~/bin/termux-url-opener`):
```bash
bash install_termux_share.sh
python3 drop_cli.py config --url https://your-app.onrender.com --pin YOUR_PIN
```

Useful CLI commands:
```bash
# Upload a file
python3 drop_cli.py upload photo.jpg --dest Photos

# Sync your entire local shared/ folder up to the cloud
python3 drop_cli.py sync-up

# Download a full vault backup ZIP
python3 drop_cli.py backup --out my-backup.zip

# Push a link or note to Clipboard Drop
python3 drop_cli.py note "https://example.com"
```

---

## ⚙️ Environment Variables
| Variable | Default | Description |
| :--- | :--- | :--- |
| `PORT` | `8080` (`7860` on HF Spaces) | HTTP server port |
| `SHARED_DIR` | `./shared` | Local folder when not using Supabase |
| `ENABLE_TUNNEL` | `1` locally, `0` in cloud | Enable Cloudflare Tunnel |
| `ACCESS_PIN` | *(empty)* | Optional Owner PIN lock |
| `ALLOW_GUEST_SPACES` | `1` | Allow friends to create/open isolated guest spaces |
| `CLOUD_QUOTA_MB` | `1024` | Cloud bucket quota shown in storage bar (MB) |
| `GUEST_QUOTA_MB` | `100` | Max upload quota per guest space in MB (`0` = unlimited) |
| `SUPABASE_URL` | *(empty)* | Supabase Project URL |
| `SUPABASE_KEY` | *(empty)* | Supabase Secret / `service_role` key |
| `SUPABASE_BUCKET` | `files` | Supabase Storage bucket name |
