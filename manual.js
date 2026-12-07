/**
 * User Manual, Interactive Guided Tour, Themes, Confetti & Sound FX for Termux Drop.
 */

(() => {
    const ACCENTS = {
        sky:     { label: 'Sky',     p: '#38bdf8', h: '#0ea5e9', ink: '#082f49' },
        emerald: { label: 'Emerald', p: '#10b981', h: '#059669', ink: '#022c22' },
        purple:  { label: 'Purple',  p: '#a855f7', h: '#9333ea', ink: '#2e1065' },
        amber:   { label: 'Amber',   p: '#f59e0b', h: '#d97706', ink: '#451a03' },
        rose:    { label: 'Rose',    p: '#fb7185', h: '#f43f5e', ink: '#4c0519' },
    };

    function getFunEnabled() {
        return localStorage.getItem('td_fun_fx') !== '0';
    }

    function setFunEnabled(val) {
        localStorage.setItem('td_fun_fx', val ? '1' : '0');
    }

    function applyAccent(name) {
        const key = ACCENTS[name] ? name : 'sky';
        const c = ACCENTS[key];
        document.documentElement.style.setProperty('--primary', c.p);
        document.documentElement.style.setProperty('--primary-hover', c.h);
        document.documentElement.style.setProperty('--primary-ink', c.ink);
        localStorage.setItem('td_accent', key);
    }

    // Apply saved accent right away on load
    applyAccent(localStorage.getItem('td_accent') || 'sky');

    function playTone(kind = 'success') {
        if (!getFunEnabled()) return;
        try {
            const Ctx = window.AudioContext || window.webkitAudioContext;
            if (!Ctx) return;
            const ctx = new Ctx();
            const now = ctx.currentTime;
            const notes = kind === 'unlock'
                ? [523.25, 659.25, 783.99, 1046.5]
                : [587.33, 880.0];
            notes.forEach((freq, i) => {
                const osc = ctx.createOscillator();
                const gain = ctx.createGain();
                osc.type = 'sine';
                osc.frequency.setValueAtTime(freq, now + i * 0.065);
                gain.gain.setValueAtTime(0.06, now + i * 0.065);
                gain.gain.exponentialRampToValueAtTime(0.001, now + i * 0.065 + 0.16);
                osc.connect(gain);
                gain.connect(ctx.destination);
                osc.start(now + i * 0.065);
                osc.stop(now + i * 0.065 + 0.17);
            });
            setTimeout(() => ctx.close().catch(() => {}), 500);
        } catch {}
    }

    function celebrate() {
        if (!getFunEnabled()) return;
        const canvas = document.createElement('canvas');
        canvas.className = 'confetti-canvas';
        canvas.width = window.innerWidth;
        canvas.height = window.innerHeight;
        document.body.appendChild(canvas);
        const ctx = canvas.getContext('2d');
        const colors = ['#38bdf8', '#10b981', '#a855f7', '#f59e0b', '#fb7185', '#fde047'];
        const pieces = Array.from({ length: 48 }, () => ({
            x: canvas.width * (0.2 + Math.random() * 0.6),
            y: canvas.height * 0.32,
            vx: (Math.random() - 0.5) * 10,
            vy: -4 - Math.random() * 7,
            size: 5 + Math.random() * 5,
            rot: Math.random() * Math.PI * 2,
            vr: (Math.random() - 0.5) * 0.25,
            color: colors[Math.floor(Math.random() * colors.length)],
        }));

        let frame = 0;
        function tick() {
            frame++;
            ctx.clearRect(0, 0, canvas.width, canvas.height);
            pieces.forEach((p) => {
                p.x += p.vx;
                p.y += p.vy;
                p.vy += 0.28;
                p.rot += p.vr;
                ctx.save();
                ctx.translate(p.x, p.y);
                ctx.rotate(p.rot);
                ctx.fillStyle = p.color;
                ctx.globalAlpha = Math.max(0, 1 - frame / 65);
                ctx.fillRect(-p.size / 2, -p.size / 4, p.size, p.size * 0.55);
                ctx.restore();
            });
            if (frame < 65) {
                requestAnimationFrame(tick);
            } else {
                canvas.remove();
            }
        }
        requestAnimationFrame(tick);
    }

    const MANUAL_SECTIONS = [
        {
            id: 'start',
            title: '🚀 Quick Start',
            keywords: 'upload drop folder download preview search start newbie beginner',
            html: `
                <h4>Welcome to Termux Drop!</h4>
                <p>Your free, private vault and Swiss-Army document studio that works over Wi-Fi, Hotspot, or anywhere in the cloud.</p>
                <ol class="manual-list">
                    <li><strong>Upload Anything:</strong> Drag & drop files (or whole folders) onto the upload box, or tap <em>Select Files / Folder</em>.</li>
                    <li><strong>Quick Tools Bar:</strong> Instantly record a <em>Voice Note</em>, scan documents with <em>Scan → PDF</em>, create Markdown notes, or launch <em>P2P Beam</em>.</li>
                    <li><strong>Smart Search:</strong> Use the search bar to search filenames — or tick <em>Search inside files</em> to find words inside <code>.txt</code>, <code>.md</code>, <code>.pdf</code>, and code!</li>
                    <li><strong>Click to Preview:</strong> Click images, videos, audio, PDFs, Office docs, or code to preview them cleanly without downloading.</li>
                </ol>
            `,
        },
        {
            id: 'meta',
            title: '🕵️ Privacy & Metadata',
            keywords: 'exif gps location author software metadata clean strip scrub camera hidden privacy',
            html: `
                <h4>See & Scrub Hidden Metadata (EXIF, GPS, Author)</h4>
                <p>Photos and documents often carry invisible tracking data: exact GPS coordinates, phone model, author names, editing software, and timestamps.</p>
                <ol class="manual-list">
                    <li>Click the <strong>🕵️</strong> button next to any JPEG, PNG, PDF, or Word/PowerPoint/Excel file (or inside the Preview window).</li>
                    <li>Sensitive privacy fields are highlighted with <strong>⚠️</strong>.</li>
                    <li>Tap <strong>🧹 Strip All Metadata</strong> to erase all hidden tags cleanly while keeping the photo or document visually intact!</li>
                    <li>For maximum security before sharing sensitive files, you can also wrap files with <strong>🔐 Lock (.tdenc)</strong> zero-knowledge AES-256 encryption.</li>
                </ol>
            `,
        },
        {
            id: 'pdfdoc',
            title: '📄 PDF & Word Studio',
            keywords: 'pdf edit rotate reorder delete merge watermark docx word convert composer',
            html: `
                <h4>Edit PDFs & Convert PDF ↔ Word (.docx) Free</h4>
                <ul class="manual-list">
                    <li><strong>Edit PDF (📄 button):</strong> Remove unwanted pages, reorder pages up/down, rotate pages by 90°, or stamp a diagonal watermark (e.g. <code>CONFIDENTIAL</code>).</li>
                    <li><strong>Merge PDFs (🔗 Merge PDFs):</strong> Select 2+ PDFs or tap <em>🔗 Merge PDFs</em> to combine them in any order.</li>
                    <li><strong>PDF ↔ Word (🔄 button):</strong> Convert PDFs into editable <code>.docx</code> Word files, or turn <code>.docx</code> back into PDF — zero limits or fees!</li>
                    <li><strong>Doc Composer:</strong> Open <em>🔄 PDF / Doc Studio</em> from the quick bar to type or paste formatted notes and save straight to <code>.pdf</code> or <code>.docx</code>.</li>
                </ul>
            `,
        },
        {
            id: 'locks',
            title: '🔒 Locked Folders & PIN Recovery',
            keywords: 'lock folder password pin forgot misplaced recovery key reset guest unlock',
            html: `
                <h4>Folder Passwords & What To Do If You Misplace a PIN</h4>
                <ul class="manual-list">
                    <li><strong>Lock Any Folder:</strong> Click <strong>🔒</strong> on a folder to protect it with a folder passcode + optional memory hint.</li>
                    <li><strong>Unlock Temporarily:</strong> Tap a locked folder and enter its password to browse it for your session.</li>
                    <li><strong>Misplaced Folder Password?</strong> Click <strong>🗝️ Recover / Forgot Folder PIN</strong> on the unlock prompt and enter your <strong>Owner PIN</strong> or <strong>Emergency Recovery Key</strong> to unlock, remove, or set a new folder password!</li>
                    <li><strong>Protect Against Misplaced Owner PIN:</strong> Generate an <strong>🆘 Emergency Recovery Key</strong> (<code>DROP-XXXX-XXXX-XXXX</code>) in Settings (⚙️) right now and store it safely. On the login screen, click <em>Forgot PIN? Recover</em> to reset your PIN anytime!</li>
                    <li><strong>Guest Forgot Passcode?</strong> As Owner, go to the <em>Guest Spaces</em> tab and click <strong>🔑 Reset PIN</strong> beside their space.</li>
                </ul>
            `,
        },
        {
            id: 'share',
            title: '⚡ P2P, Sharing & Fun',
            keywords: 'share link qr burn after reading expiry p2p webrtc watch party draw theme confetti',
            html: `
                <h4>Sharing, Live Collab & Customization</h4>
                <ul class="manual-list">
                    <li><strong>Smart Share Links (🔗):</strong> Set expiration hours, password lock, custom link alias, download limit, or 💣 <em>Burn After Reading</em>. Includes instant QR posters!</li>
                    <li><strong>P2P Beam (⚡):</strong> Send files directly device-to-device using a 6-digit code — doesn't even use storage!</li>
                    <li><strong>Co-Draw & Watch Party:</strong> Sketch together on a shared canvas or watch videos/listen to music in sync.</li>
                    <li><strong>Make It Yours:</strong> Pick your favorite accent color in the top bar (<em>Sky, Emerald, Purple, Amber, Rose</em>) and toggle celebratory 🎉 confetti & sounds!</li>
                </ul>
            `,
        },
    ];

    function startGuidedTour() {
        const steps = [
            { sel: '#openGuideBtn', text: 'Tap 📖 Help anytime for plain-English guides or to replay this tour.' },
            { sel: '#uiModeBtn', text: 'Stay in ✨ Easy View for a calm, simple layout — or tap here anytime to show ⚡ Full Tools.' },
            { sel: '#dropzone', text: 'Tap here (or drag files in) to save your photos, PDFs, or documents.' },
            { sel: '#simpleToolsBtn', text: 'Tap 🛠️ Helpful Tools for 1-click privacy cleaning, PDF editing, PDF ↔ Word conversion, or voice notes.' },
            { sel: '#docStudioQuickBtn', text: 'Open 🔄 PDF / Doc Studio to create Word (.docx) or PDF docs, edit pages, merge, or scrub hidden metadata.' },
            { sel: '[data-tab="settings"]', text: 'Visit ⚙️ Settings to pick your favorite colors and save an 🆘 Emergency Recovery Key in case you ever forget a PIN.' },
        ].filter((s) => {
            const el = document.querySelector(s.sel);
            return el && el.offsetParent !== null;
        });

        if (!steps.length) {
            (window.DropBridge?.showToast || (() => {}))('Sign in first to tour all workspace controls!');
            return;
        }

        let idx = 0;
        const overlay = document.createElement('div');
        overlay.className = 'tour-overlay';
        const tip = document.createElement('div');
        tip.className = 'tour-card';
        document.body.appendChild(overlay);
        document.body.appendChild(tip);

        const cleanup = () => {
            document.querySelectorAll('.tour-highlight').forEach((el) => el.classList.remove('tour-highlight'));
            overlay.remove();
            tip.remove();
        };

        const showStep = () => {
            document.querySelectorAll('.tour-highlight').forEach((el) => el.classList.remove('tour-highlight'));
            const st = steps[idx];
            const target = document.querySelector(st.sel);
            if (!target) {
                cleanup();
                return;
            }
            target.classList.add('tour-highlight');
            target.scrollIntoView({ behavior: 'smooth', block: 'center' });
            const rect = target.getBoundingClientRect();
            tip.innerHTML = `
                <div class="tour-step-badge">Step ${idx + 1} of ${steps.length}</div>
                <p style="margin:6px 0 12px;font-size:0.9rem;line-height:1.4">${st.text}</p>
                <div class="row" style="justify-content:space-between">
                    <button type="button" class="btn btn-sm" id="tourSkipBtn">Skip</button>
                    <button type="button" class="btn btn-primary btn-sm" id="tourNextBtn">
                        ${idx === steps.length - 1 ? '🎉 Finish' : 'Next →'}
                    </button>
                </div>
            `;
            const topPos = Math.min(window.innerHeight - 170, Math.max(12, rect.bottom + 12));
            const leftPos = Math.min(window.innerWidth - 310, Math.max(12, rect.left));
            tip.style.top = `${topPos}px`;
            tip.style.left = `${leftPos}px`;

            document.getElementById('tourSkipBtn').onclick = cleanup;
            document.getElementById('tourNextBtn').onclick = () => {
                if (idx >= steps.length - 1) {
                    cleanup();
                    celebrate();
                    playTone('unlock');
                } else {
                    idx++;
                    showStep();
                }
            };
        };

        overlay.onclick = cleanup;
        showStep();
    }

    function openManual() {
        const B = window.DropBridge || {};
        if (!B.openDialog) return;
        let activeTab = 'start';
        let query = '';

        B.openDialog(
            '📖 Termux Drop — Interactive User Manual',
            `<div class="stack">
                <div class="row wrap" style="gap:8px">
                    <input id="manualSearchInp" class="input" placeholder="Search guide (e.g. metadata, pdf, word, forgot password, lock)..." style="flex:1;min-width:210px" />
                    <button type="button" class="btn btn-primary btn-sm" id="startTourFromManualBtn">✨ Guided Tour</button>
                </div>
                <div id="manualTabsBar" class="tabs" style="margin-bottom:0"></div>
                <div id="manualContentBox" class="manual-box"></div>
            </div>`,
            [{ label: 'Got It!', className: 'btn btn-primary', onClick: (c) => c() }],
            true
        );

        const render = () => {
            const tabsBar = document.getElementById('manualTabsBar');
            const contentBox = document.getElementById('manualContentBox');
            if (!tabsBar || !contentBox) return;

            const q = query.trim().toLowerCase();
            if (q) {
                tabsBar.innerHTML = `<span class="badge">Search results for "${(B.escapeHtml || String)(q)}"</span>`;
                const hits = MANUAL_SECTIONS.filter(
                    (s) => s.title.toLowerCase().includes(q) || s.keywords.includes(q) || s.html.toLowerCase().includes(q)
                );
                contentBox.innerHTML = hits.length
                    ? hits.map((h) => `<div class="manual-card">${h.html}</div>`).join('')
                    : `<p class="subtitle">No matching sections. Try: metadata, pdf, word, lock, recovery, or share.</p>`;
                return;
            }

            tabsBar.innerHTML = MANUAL_SECTIONS.map((s) =>
                `<button type="button" class="tab ${s.id === activeTab ? 'active' : ''}" data-sec="${s.id}">${s.title}</button>`
            ).join('');
            tabsBar.querySelectorAll('.tab').forEach((btn) => {
                btn.onclick = () => {
                    activeTab = btn.dataset.sec;
                    render();
                };
            });
            const cur = MANUAL_SECTIONS.find((s) => s.id === activeTab) || MANUAL_SECTIONS[0];
            contentBox.innerHTML = `<div class="manual-card">${cur.html}</div>`;
        };

        render();
        document.getElementById('manualSearchInp').oninput = (e) => {
            query = e.target.value;
            render();
        };
        document.getElementById('startTourFromManualBtn').onclick = () => {
            B.closeDialog && B.closeDialog();
            startGuidedTour();
        };
    }

    window.DropManual = {
        ACCENTS,
        applyAccent,
        getFunEnabled,
        setFunEnabled,
        celebrate,
        playTone,
        openManual,
        startGuidedTour,
    };
})();
