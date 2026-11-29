# ⚡ Termux Drop (Wi-Fi & Worldwide File Share)

A fast, lightweight file-sharing server for Termux / Android with integrated **Cloudflare Tunnel** support and Android background wake-lock.

Allows wireless file transfers between your phone, PC, laptop, tablet, or any device in the world without port forwarding or complex network setups.

## ✨ Features
- **Worldwide Access**: Integrated Cloudflare Tunnel gives you a secure `https://*.trycloudflare.com` link. Works from any PC, laptop, or other phone across different cities, even over mobile data.
- **Local Network Support**: Also works directly over local Wi-Fi.
- **Background Wake-Lock**: Automatically activates `termux-wake-lock` so your phone doesn't put Termux to sleep when the screen turns off.
- **Drag & Drop Web UI**: Clean dark-mode interface with upload progress bar, search filter, and instant file management.
- **Zero Configuration**: No account or setup required.

## 🚀 How to Run

Run the start script:
```bash
bash /data/user/0/ai.antigem/files/home/.gemini/antigravity-cli/scratch/wifi-share/start.sh
```

When started, it outputs your public URL:
```text
🌐 WORLDWIDE PUBLIC ACCESS (PC, Laptop, Any Phone, Anywhere):
👉 https://your-unique-link.trycloudflare.com
```

Just open that link on your PC, laptop, or other phone!

## ⚙️ Options & Customization

### Share Phone Storage (e.g., Downloads or DCIM)
```bash
SHARED_DIR=/sdcard/Download bash start.sh
```

### Local Wi-Fi Only (Disable Tunnel)
```bash
ENABLE_TUNNEL=0 bash start.sh
```

### Custom Port
```bash
PORT=9000 bash start.sh
```
