FROM python:3.12-slim

WORKDIR /app
COPY server.py storage.py auth.py workspace.py webauthn.py doc_tools.py index.html styles.css app.js qr.js crypto.js p2p.js extras.js docstudio.js manual.js manifest.webmanifest icon.svg sw.js ./

ENV PYTHONUNBUFFERED=1

EXPOSE 7860 8080

CMD ["python3", "server.py"]
