# ⚡ Termux Drop (Wi-Fi, Hotspot & Cloud File Share)

A zero-dependency file-sharing server in pure Python supporting local offline Wi-Fi/Hotspot sharing, Cloudflare Tunnel, and free 24/7 cloud hosting (Render / Hugging Face Spaces + Supabase Storage).

## ✨ Features
- **Folders & Organization:** Create folders, browse breadcrumbs, rename and move files or folders.
- **In-Browser Previews & Gallery:** Preview PDFs, images, videos (with HTTP Range seeking), audio, and text/code with **Prev / Next** navigation and a **Thumbnail Grid / List** toggle.
- **Isolated Friend / Guest Spaces + Quotas:** Friends can open their own passcode-protected space (or use an Invite Link) with configurable size limits (`GUEST_QUOTA_MB`, default `100 MB`) so their uploads never mix with yours or fill up your cloud bucket.
- **Real Cloud Storage Meter:** Live used/total storage progress bar for Supabase Cloud (`CLOUD_QUOTA_MB`, default `1024 MB`) and Guest Spaces.
- **Built-in QR Codes (100% Offline SVG):** Instant scannable QR codes for Share Links, Friend Invite Links, and local Hotspot URLs.
- **Clipboard Drop:** Sync links, text snippets, and notes per workspace with 1-click Copy.
- **Trash & Undo Delete:** Deleted files move to a recoverable Trash bin per workspace with a 1-tap **Undo** toast, Restore, and Empty Trash.
- **Installable PWA:** Install directly to your phone's home screen (`manifest.webmanifest` + service worker).
- **Shareable Links & Batch Actions:** Expiring read-only links, multi-select ZIP download, bulk move, and streaming upload queue.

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
| `CLOUD_QUOTA_MB` | `1024` | Cloud bucket quota shown in storage bar (MB) |
| `GUEST_QUOTA_MB` | `100` | Max upload quota per guest space in MB (`0` = unlimited) |
| `SUPABASE_URL` | *(empty)* | Supabase Project URL |
| `SUPABASE_KEY` | *(empty)* | Supabase Secret / `service_role` key |
| `SUPABASE_BUCKET` | `files` | Supabase Storage bucket name |
