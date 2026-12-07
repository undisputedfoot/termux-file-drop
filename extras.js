/**
 * Advanced free features for Termux Drop:
 *  - WebAuthn Passkeys (Fingerprint / FaceID / Windows Hello)
 *  - File Time Machine (Version History & Rollback)
 *  - Live Co-Drawing & Image Annotation Room
 *  - Live Watch Party Sync
 *  - Optional Free Gemini AI Q&A (browser-side key)
 *  - Webhook Alerts Config & QR Camera Scanner
 */

(() => {
    const MY_CLIENT_ID = Math.random().toString(36).slice(2, 10);

    function b64uToBuf(b64u) {
        const pad = '='.repeat((4 - (b64u.length % 4)) % 4);
        const bin = atob(b64u.replace(/-/g, '+').replace(/_/g, '/') + pad);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        return bytes.buffer;
    }

    function bufToB64u(buf) {
        const bytes = new Uint8Array(buf);
        let bin = '';
        for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
        return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    }

    // --- 1. WebAuthn Passkeys ---
    window.DropPasskeys = {
        supported: () => Boolean(window.PublicKeyCredential && navigator.credentials),

        async register(label, authHeaders) {
            const optRes = await fetch('/api/webauthn/register-options', {
                method: 'POST',
                headers: authHeaders({ 'Content-Type': 'application/json' }),
                body: '{}',
            });
            const opts = await optRes.json();
            if (!optRes.ok) throw new Error(opts.error || 'Could not start registration');

            opts.challenge = b64uToBuf(opts.challenge);
            opts.user.id = b64uToBuf(opts.user.id);
            opts.excludeCredentials = (opts.excludeCredentials || []).map((c) => ({ ...c, id: b64uToBuf(c.id) }));

            const cred = await navigator.credentials.create({ publicKey: opts });
            const payload = {
                id: cred.id,
                label: label || 'Device Passkey',
                clientDataJSON: bufToB64u(cred.response.clientDataJSON),
                attestationObject: bufToB64u(cred.response.attestationObject),
            };
            const verRes = await fetch('/api/webauthn/register-verify', {
                method: 'POST',
                headers: authHeaders({ 'Content-Type': 'application/json' }),
                body: JSON.stringify(payload),
            });
            const verData = await verRes.json();
            if (!verRes.ok) throw new Error(verData.error || 'Passkey registration failed');
            return verData.passkey;
        },

        async login() {
            const optRes = await fetch('/api/webauthn/login-options', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: '{}',
            });
            const opts = await optRes.json();
            if (!optRes.ok) throw new Error(opts.error || 'No passkeys available');

            opts.challenge = b64uToBuf(opts.challenge);
            opts.allowCredentials = (opts.allowCredentials || []).map((c) => ({ ...c, id: b64uToBuf(c.id) }));

            const cred = await navigator.credentials.get({ publicKey: opts });
            const payload = {
                id: cred.id,
                clientDataJSON: bufToB64u(cred.response.clientDataJSON),
                authenticatorData: bufToB64u(cred.response.authenticatorData),
                signature: bufToB64u(cred.response.signature),
            };
            const verRes = await fetch('/api/webauthn/login-verify', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(payload),
            });
            const verData = await verRes.json();
            if (!verRes.ok) throw new Error(verData.error || 'Passkey verification failed');
            return verData.token;
        },
    };

    // --- 2. Live Co-Draw & Annotation Canvas ---
    let activeDrawHandler = null;
    window.DropRooms = {
        clientId: MY_CLIENT_ID,

        onDrawEvent(evData) {
            if (activeDrawHandler) activeDrawHandler(evData);
        },

        async sendPartySync(path, action, timeSec, authHeaders) {
            await fetch('/api/room/party', {
                method: 'POST',
                headers: authHeaders({ 'Content-Type': 'application/json' }),
                body: JSON.stringify({ path, action, time: timeSec, sender: MY_CLIENT_ID }),
            }).catch(() => {});
        },

        openCoDraw({ room, title, bgImageUrl, currentDir, view, authHeaders, openDialog, showToast, onSaved }) {
            openDialog(
                title || '🎨 Live Co-Draw & Annotation Room',
                `<div class="stack">
                    <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
                        <label style="font-size:0.82rem;color:var(--dim)">Color:</label>
                        <input type="color" id="drawColor" value="#ef4444" style="width:36px;height:30px;border:none;background:none;cursor:pointer">
                        <label style="font-size:0.82rem;color:var(--dim)">Size:</label>
                        <input type="range" id="drawSize" min="2" max="18" value="4" style="width:90px">
                        <button class="btn btn-sm" id="drawClearBtn">🧹 Clear</button>
                    </div>
                    <canvas id="coDrawCanvas" width="700" height="460" class="draw-canvas"></canvas>
                    <div style="font-size:0.78rem;color:var(--dim)">Anyone open in this workspace sees strokes live in real time!</div>
                </div>`,
                [
                    {
                        label: 'Close',
                        onClick: (close) => {
                            activeDrawHandler = null;
                            close();
                        },
                    },
                    {
                        label: '💾 Save Snapshot PNG',
                        className: 'btn btn-primary',
                        onClick: async (close) => {
                            const canvas = document.getElementById('coDrawCanvas');
                            if (!canvas) return;
                            canvas.toBlob(async (blob) => {
                                const fname = `sketch-${Date.now().toString().slice(-6)}.png`;
                                const target = currentDir ? `${currentDir}/${fname}` : fname;
                                const params = new URLSearchParams({ path: target, view });
                                const res = await fetch(`/api/upload-raw?${params}`, {
                                    method: 'PUT',
                                    headers: authHeaders({ 'Content-Type': 'application/octet-stream' }),
                                    body: blob,
                                });
                                if (res.ok) {
                                    showToast(`Saved "${fname}"!`);
                                    activeDrawHandler = null;
                                    close();
                                    if (onSaved) onSaved();
                                } else {
                                    showToast('Failed to save snapshot');
                                }
                            }, 'image/png');
                        },
                    },
                ],
                true
            );

            const canvas = document.getElementById('coDrawCanvas');
            const ctx = canvas.getContext('2d');
            let bgImg = null;

            function fillBackground() {
                ctx.fillStyle = '#ffffff';
                ctx.fillRect(0, 0, canvas.width, canvas.height);
                if (bgImg) {
                    const ratio = Math.min(canvas.width / bgImg.width, canvas.height / bgImg.height);
                    const w = bgImg.width * ratio;
                    const h = bgImg.height * ratio;
                    ctx.drawImage(bgImg, (canvas.width - w) / 2, (canvas.height - h) / 2, w, h);
                }
            }
            fillBackground();

            if (bgImageUrl) {
                const img = new Image();
                img.onload = () => {
                    bgImg = img;
                    fillBackground();
                };
                img.src = bgImageUrl;
            }

            function drawSeg(s) {
                ctx.strokeStyle = s.color || '#ef4444';
                ctx.lineWidth = s.width || 4;
                ctx.lineCap = 'round';
                ctx.lineJoin = 'round';
                ctx.beginPath();
                ctx.moveTo(s.x1 * canvas.width, s.y1 * canvas.height);
                ctx.lineTo(s.x2 * canvas.width, s.y2 * canvas.height);
                ctx.stroke();
            }

            let pending = [];
            let flushTimer = null;
            function queueStroke(seg) {
                pending.push(seg);
                if (!flushTimer) {
                    flushTimer = setTimeout(() => {
                        const batch = pending.splice(0, pending.length);
                        flushTimer = null;
                        if (!batch.length) return;
                        fetch('/api/room/draw', {
                            method: 'POST',
                            headers: authHeaders({ 'Content-Type': 'application/json' }),
                            body: JSON.stringify({ room, strokes: batch, sender: MY_CLIENT_ID }),
                        }).catch(() => {});
                    }, 70);
                }
            }

            activeDrawHandler = (ev) => {
                if (ev.sender === MY_CLIENT_ID || ev.room !== room) return;
                if (ev.clear) fillBackground();
                (ev.strokes || []).forEach(drawSeg);
            };

            let drawing = false;
            let lastPt = null;
            const normPt = (e) => {
                const rect = canvas.getBoundingClientRect();
                return {
                    x: Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width)),
                    y: Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height)),
                };
            };

            canvas.addEventListener('pointerdown', (e) => {
                drawing = true;
                canvas.setPointerCapture(e.pointerId);
                lastPt = normPt(e);
            });
            canvas.addEventListener('pointermove', (e) => {
                if (!drawing || !lastPt) return;
                const pt = normPt(e);
                const seg = {
                    x1: lastPt.x,
                    y1: lastPt.y,
                    x2: pt.x,
                    y2: pt.y,
                    color: document.getElementById('drawColor').value,
                    width: Number(document.getElementById('drawSize').value),
                };
                drawSeg(seg);
                queueStroke(seg);
                lastPt = pt;
            });
            const endDraw = () => { drawing = false; lastPt = null; };
            canvas.addEventListener('pointerup', endDraw);
            canvas.addEventListener('pointercancel', endDraw);

            document.getElementById('drawClearBtn').onclick = () => {
                fillBackground();
                fetch('/api/room/draw', {
                    method: 'POST',
                    headers: authHeaders({ 'Content-Type': 'application/json' }),
                    body: JSON.stringify({ room, clear: true, sender: MY_CLIENT_ID }),
                }).catch(() => {});
            };
        },
    };

    // --- 3. File Time Machine ---
    window.DropTimeMachine = {
        async open({ item, view, authHeaders, authQueryParams, openDialog, showToast, onRestored }) {
            const params = new URLSearchParams({ path: item.path, view });
            const res = await fetch(`/api/versions?${params}`, { headers: authHeaders() });
            const data = await res.json();
            const versions = data.versions || [];

            openDialog(
                `🕰️ Version History: ${item.name}`,
                `<div id="versionsBox">${versions.length ? '' : '<div class="empty-state">No previous versions saved yet. Versions are created automatically when a file is overwritten.</div>'}</div>`,
                [{ label: 'Close', onClick: (close) => close() }],
                true
            );

            if (!versions.length) return;
            const box = document.getElementById('versionsBox');
            versions.forEach((v, idx) => {
                const row = document.createElement('div');
                row.className = 'file-item';
                const dt = new Date(v.created_at * 1000).toLocaleString();
                const q = authQueryParams();
                const dlUrl = `/api/versions/download?path=${encodeURIComponent(item.path)}&id=${encodeURIComponent(v.id)}&${q}`;
                row.innerHTML = `
                    <span class="file-icon">🕰️</span>
                    <div class="file-details">
                        <div class="file-name">Snapshot #${versions.length - idx} (${v.size})</div>
                        <div class="file-meta">${dt}</div>
                    </div>
                `;
                const acts = document.createElement('div');
                acts.className = 'actions';
                const dl = document.createElement('a');
                dl.className = 'btn btn-sm';
                dl.textContent = 'Download';
                dl.href = dlUrl;
                const rest = document.createElement('button');
                rest.className = 'btn btn-sm btn-primary';
                rest.textContent = 'Restore';
                rest.onclick = async () => {
                    const r = await fetch('/api/versions/restore', {
                        method: 'POST',
                        headers: authHeaders({ 'Content-Type': 'application/json' }),
                        body: JSON.stringify({ path: item.path, id: v.id, view }),
                    });
                    if (r.ok) {
                        showToast(`Restored "${item.name}" to snapshot!`);
                        document.getElementById('closeDialogBtn').click();
                        if (onRestored) onRestored();
                    } else {
                        showToast('Restore failed');
                    }
                };
                acts.appendChild(dl);
                acts.appendChild(rest);
                row.appendChild(acts);
                box.appendChild(row);
            });
        },
    };

    // --- 4. Optional Free Gemini AI Q&A (Client-Side API Key) ---
    window.DropAI = {
        open({ item, previewUrl, isImage, isText, openDialog, showToast }) {
            const savedKey = localStorage.getItem('drop_gemini_key') || '';
            openDialog(
                `✨ Ask AI about "${item.name}"`,
                `<div class="stack">
                    <div style="font-size:0.78rem;color:var(--dim)">
                        Uses your free Google AI Studio key (saved only in your browser—never sent to this server).
                    </div>
                    <input type="password" id="aiKeyInput" class="input" value="${savedKey.replace(/"/g, '&quot;')}" placeholder="Paste Gemini API key (AIza...)">
                    <div style="display:flex;gap:6px;flex-wrap:wrap">
                        <button class="btn btn-sm ai-preset" data-q="Summarize this clearly in bullet points.">📝 Summarize</button>
                        <button class="btn btn-sm ai-preset" data-q="Explain the key concepts simply.">💡 Explain</button>
                        <button class="btn btn-sm ai-preset" data-q="Create 5 practice quiz questions with answers from this.">🎓 Make Quiz</button>
                    </div>
                    <input type="text" id="aiPromptInput" class="input" placeholder="Or ask any question about this file...">
                    <div id="aiOutputBox" class="ai-answer hidden"></div>
                </div>`,
                [
                    { label: 'Close', onClick: (close) => close() },
                    {
                        label: '✨ Ask Gemini',
                        className: 'btn btn-primary',
                        onClick: async () => {
                            const key = document.getElementById('aiKeyInput').value.trim();
                            const prompt = document.getElementById('aiPromptInput').value.trim() || 'Summarize this clearly.';
                            if (!key) return showToast('Paste your free Gemini API key first');
                            localStorage.setItem('drop_gemini_key', key);

                            const out = document.getElementById('aiOutputBox');
                            out.classList.remove('hidden');
                            out.textContent = 'Thinking...';

                            try {
                                const parts = [];
                                if (isText) {
                                    const txt = await (await fetch(previewUrl)).text();
                                    parts.push({ text: `File: ${item.name}\n\n${txt.slice(0, 60000)}\n\nQuestion: ${prompt}` });
                                } else if (isImage) {
                                    const blob = await (await fetch(previewUrl)).blob();
                                    const b64 = await new Promise((resolve) => {
                                        const r = new FileReader();
                                        r.onload = () => resolve(String(r.result).split(',')[1]);
                                        r.readAsDataURL(blob);
                                    });
                                    parts.push({ inline_data: { mime_type: blob.type || 'image/jpeg', data: b64 } });
                                    parts.push({ text: prompt });
                                } else {
                                    out.textContent = 'AI preview currently supports text, Markdown, code, and image files.';
                                    return;
                                }

                                const apiUrl = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${encodeURIComponent(key)}`;
                                const res = await fetch(apiUrl, {
                                    method: 'POST',
                                    headers: { 'Content-Type': 'application/json' },
                                    body: JSON.stringify({ contents: [{ parts }] }),
                                });
                                const json = await res.json();
                                if (!res.ok) {
                                    out.textContent = json.error?.message || 'Gemini API error';
                                    return;
                                }
                                const ans = json.candidates?.[0]?.content?.parts?.[0]?.text || 'No response';
                                out.innerHTML = window.renderMarkdownSafe ? window.renderMarkdownSafe(ans) : ans;
                            } catch (err) {
                                out.textContent = 'Request failed: ' + err.message;
                            }
                        },
                    },
                ],
                true
            );

            document.querySelectorAll('.ai-preset').forEach((b) => {
                b.onclick = () => { document.getElementById('aiPromptInput').value = b.dataset.q; };
            });
        },
    };

    // --- 5. QR Camera Scanner ---
    window.DropScanner = {
        open(openDialog, showToast) {
            let stream = null;
            let timer = null;
            const hasNative = 'BarcodeDetector' in window;

            openDialog(
                '📷 Scan QR Link',
                `<div class="stack">
                    ${hasNative
                        ? '<video id="qrScanVideo" autoplay playsinline style="width:100%;border-radius:10px;background:#000"></video>'
                        : '<p style="font-size:0.84rem;color:var(--dim)">Live camera QR detection is not supported in this browser—use your phone camera app or paste a link below.</p>'}
                    <input type="text" id="qrPasteUrl" class="input" placeholder="Or paste scanned link here...">
                </div>`,
                [
                    {
                        label: 'Close',
                        onClick: (close) => {
                            clearInterval(timer);
                            stream?.getTracks().forEach((t) => t.stop());
                            close();
                        },
                    },
                    {
                        label: 'Open Link',
                        className: 'btn btn-primary',
                        onClick: (close) => {
                            const url = document.getElementById('qrPasteUrl').value.trim();
                            if (!url) return showToast('Scan or paste a link');
                            clearInterval(timer);
                            stream?.getTracks().forEach((t) => t.stop());
                            close();
                            window.location.href = url;
                        },
                    },
                ]
            );

            if (hasNative) {
                (async () => {
                    try {
                        stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } });
                        const video = document.getElementById('qrScanVideo');
                        if (!video) return;
                        video.srcObject = stream;
                        const detector = new window.BarcodeDetector({ formats: ['qr_code'] });
                        timer = setInterval(async () => {
                            if (video.readyState < 2) return;
                            try {
                                const codes = await detector.detect(video);
                                if (codes.length && codes[0].rawValue) {
                                    const found = codes[0].rawValue;
                                    clearInterval(timer);
                                    stream?.getTracks().forEach((t) => t.stop());
                                    showToast('QR detected!');
                                    window.location.href = found;
                                }
                            } catch {}
                        }, 450);
                    } catch {
                        showToast('Camera permission denied');
                    }
                })();
            }
        },
    };
})();
