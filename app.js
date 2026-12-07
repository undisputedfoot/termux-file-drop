(() => {
    const qsParams = new URLSearchParams(window.location.search);
    const urlShareToken = qsParams.get('share') || qsParams.get('s') || qsParams.get('guest') || '';

    const state = {
        accessPin: localStorage.getItem('drop_owner_pin') || '',
        ownerSessionToken: localStorage.getItem('drop_owner_session') || '',
        guestSpace: localStorage.getItem('drop_guest_space') || '',
        guestPin: localStorage.getItem('drop_guest_pin') || '',
        shareToken: urlShareToken,
        sharePassword: '',
        folderTokens: JSON.parse(sessionStorage.getItem('drop_folder_tokens') || '{}'),
        hasRecoveryCode: false,
        role: 'owner',
        readOnly: false,
        spaceName: 'My Files',
        view: 'files', // 'files' | 'notes' | 'p2p' | 'analytics' | 'trash' | 'guests' | 'shares' | 'settings'
        uiMode: localStorage.getItem('td_ui_mode') || 'simple',
        viewMode: localStorage.getItem('drop_view_mode') || 'list',
        currentDir: '',
        items: [],
        selected: new Set(),
        sortBy: 'name-asc',
        search: '',
        queue: [],
        uploading: false,
        previewFiles: [],
        previewIndex: -1,
        encryptPassphrase: '',
        sse: null,
        watchParty: false,
        activeMediaPath: '',
        activeMediaEl: null,
        suppressPartyEcho: false,
    };

    const $ = (id) => document.getElementById(id);

    // --- PWA Service Worker & Install Prompt ---
    if ('serviceWorker' in navigator) {
        navigator.serviceWorker.register('/sw.js').catch(() => {});
    }
    let deferredInstallPrompt = null;
    window.addEventListener('beforeinstallprompt', (e) => {
        e.preventDefault();
        deferredInstallPrompt = e;
        $('installAppBtn').classList.remove('hidden');
    });
    $('installAppBtn').onclick = async () => {
        if (!deferredInstallPrompt) return;
        deferredInstallPrompt.prompt();
        await deferredInstallPrompt.userChoice;
        deferredInstallPrompt = null;
        $('installAppBtn').classList.add('hidden');
    };

    // --- Theme & View Mode ---
    const savedTheme = localStorage.getItem('drop_theme') || 'dark';
    document.documentElement.setAttribute('data-theme', savedTheme);
    function updateThemeBtn() {
        const cur = document.documentElement.getAttribute('data-theme');
        $('themeBtn').textContent = cur === 'light' ? '🌙 Dark' : '☀️ Light';
    }
    updateThemeBtn();
    $('themeBtn').addEventListener('click', () => {
        const next = document.documentElement.getAttribute('data-theme') === 'light' ? 'dark' : 'light';
        document.documentElement.setAttribute('data-theme', next);
        localStorage.setItem('drop_theme', next);
        updateThemeBtn();
    });

    function updateViewModeBtn() {
        $('viewModeBtn').textContent = state.viewMode === 'grid' ? '☰ List' : '⊞ Grid';
    }
    updateViewModeBtn();
    $('viewModeBtn').onclick = () => {
        state.viewMode = state.viewMode === 'grid' ? 'list' : 'grid';
        localStorage.setItem('drop_view_mode', state.viewMode);
        updateViewModeBtn();
        renderItems();
    };

    // --- Helpers ---
    function showToast(msg, actionLabel = '', onAction = null) {
        const el = $('toast');
        el.innerHTML = '';
        const txt = document.createElement('span');
        txt.textContent = msg;
        el.appendChild(txt);
        if (actionLabel && onAction) {
            const btn = document.createElement('button');
            btn.className = 'btn btn-sm btn-primary';
            btn.textContent = actionLabel;
            btn.onclick = () => {
                el.classList.add('hidden');
                onAction();
            };
            el.appendChild(btn);
        }
        el.classList.remove('hidden');
        clearTimeout(el._timer);
        el._timer = setTimeout(() => el.classList.add('hidden'), actionLabel ? 6500 : 3200);
    }

    function escapeHtml(str) {
        return String(str)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }

    function authHeaders(extra = {}) {
        const h = { ...extra };
        if (state.shareToken) {
            h['X-Share-Token'] = state.shareToken;
            if (state.sharePassword) h['X-Share-Password'] = state.sharePassword;
        } else if (state.guestSpace && state.guestPin) {
            h['X-Guest-Space'] = state.guestSpace;
            h['X-Guest-Pin'] = state.guestPin;
        } else if (state.ownerSessionToken) {
            h['X-Owner-Session'] = state.ownerSessionToken;
        } else if (state.accessPin) {
            h['X-Access-Pin'] = state.accessPin;
        }
        const ftoks = Object.values(state.folderTokens || {}).filter(Boolean);
        if (ftoks.length) h['X-Folder-Tokens'] = ftoks.join(',');
        return h;
    }

    function authQueryParams() {
        const p = new URLSearchParams();
        if (state.view === 'guests' && state.role === 'owner') p.set('view', 'guests');
        if (state.shareToken) {
            p.set('share', state.shareToken);
            if (state.sharePassword) p.set('spw', state.sharePassword);
        } else if (state.guestSpace && state.guestPin) {
            p.set('guest_space', state.guestSpace);
            p.set('guest_pin', state.guestPin);
        } else if (state.ownerSessionToken) {
            p.set('osess', state.ownerSessionToken);
        } else if (state.accessPin) {
            p.set('pin', state.accessPin);
        }
        const ftoks = Object.values(state.folderTokens || {}).filter(Boolean);
        if (ftoks.length) p.set('ftok', ftoks.join(','));
        return p.toString();
    }

    function fileUrl(kind, relPath) {
        const encoded = relPath.split('/').map(encodeURIComponent).join('/');
        const q = authQueryParams();
        return `/${kind}/${encoded}${q ? '?' + q : ''}`;
    }

    function copyText(text) {
        if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(text).then(() => showToast('Copied to clipboard!'));
        } else {
            const ta = document.createElement('textarea');
            ta.value = text;
            document.body.appendChild(ta);
            ta.select();
            document.execCommand('copy');
            document.body.removeChild(ta);
            showToast('Copied to clipboard!');
        }
    }

    function getExt(name) {
        return name.split('.').pop().toLowerCase();
    }

    function isImageFile(item) {
        return !item.is_dir && ['jpg', 'jpeg', 'png', 'gif', 'webp', 'svg'].includes(getExt(item.name));
    }

    function isAudioFile(item) {
        return !item.is_dir && ['mp3', 'wav', 'ogg', 'm4a', 'flac'].includes(getExt(item.name));
    }

    function isEditableText(name) {
        return ['txt', 'md', 'py', 'js', 'html', 'css', 'json', 'sh', 'csv', 'log', 'xml', 'yml', 'yaml'].includes(getExt(name));
    }

    function getIcon(item) {
        if (item.is_dir) return '📁';
        const ext = getExt(item.name);
        if (ext === 'tdenc') return '🔐';
        if (['jpg', 'jpeg', 'png', 'gif', 'webp', 'svg'].includes(ext)) return '🖼️';
        if (['mp4', 'mkv', 'webm', 'mov', 'm4v', 'avi'].includes(ext)) return '🎬';
        if (['mp3', 'wav', 'ogg', 'm4a', 'flac'].includes(ext)) return '🎵';
        if (ext === 'pdf') return '📕';
        if (['zip', 'tar', 'gz', '7z', 'rar'].includes(ext)) return '📦';
        if (ext === 'apk') return '📱';
        if (['js', 'py', 'html', 'css', 'json', 'sh', 'c', 'cpp', 'yml', 'yaml'].includes(ext)) return '💻';
        if (['txt', 'md', 'doc', 'docx', 'ppt', 'pptx', 'csv'].includes(ext)) return '📄';
        return '📃';
    }

    function formatBytes(bytes) {
        if (bytes < 1024) return `${bytes} B`;
        if (bytes < 1048576) return `${(bytes / 1024).toFixed(1)} KB`;
        if (bytes < 1073741824) return `${(bytes / 1048576).toFixed(1)} MB`;
        return `${(bytes / 1073741824).toFixed(2)} GB`;
    }

    function stampName(prefix, ext) {
        const d = new Date();
        const pad = (n) => String(n).padStart(2, '0');
        return `${prefix}-${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}.${ext}`;
    }

    // --- Dialog & QR Helper ---
    function openDialog(title, bodyHtml, buttons, wide = false) {
        $('dialogCard').classList.toggle('modal-sm', !wide);
        $('dialogTitle').textContent = title;
        $('dialogBody').innerHTML = bodyHtml;
        const footer = $('dialogFooter');
        footer.innerHTML = '';
        buttons.forEach((b) => {
            const btn = document.createElement('button');
            btn.className = b.className || 'btn';
            btn.textContent = b.label;
            btn.onclick = () => b.onClick && b.onClick(closeDialog);
            footer.appendChild(btn);
        });
        $('dialogModal').classList.remove('hidden');
    }

    function closeDialog() {
        $('dialogModal').classList.add('hidden');
    }
    $('closeDialogBtn').onclick = closeDialog;
    $('dialogModal').addEventListener('click', (e) => {
        if (e.target === $('dialogModal')) closeDialog();
    });

    function showQrDialog(url, label = 'Scan with Phone Camera') {
        const svg = window.makeQrSvg ? window.makeQrSvg(url, 210) : '';
        openDialog(
            label,
            `<div class="stack" style="align-items:center;text-align:center">
                ${svg}
                <div class="mono" style="max-width:100%;font-size:0.8rem;color:var(--dim)">${escapeHtml(url)}</div>
            </div>`,
            [
                {
                    label: '🖼️ Save Poster PNG',
                    onClick: () => {
                        const dataUrl = window.makeQrPosterDataUrl(url, label);
                        if (!dataUrl) return;
                        const a = document.createElement('a');
                        a.href = dataUrl;
                        a.download = 'termux-drop-qr-card.png';
                        a.click();
                    },
                },
                { label: 'Copy Link', className: 'btn btn-primary', onClick: () => copyText(url) },
                { label: 'Close', onClick: (close) => close() },
            ]
        );
    }

    // --- Storage Pill ---
    function updateStoragePill(storage) {
        if (!storage) return;
        const wrap = $('storageBarWrap');
        const fill = $('storageBarFill');
        if (storage.quota_bytes && storage.quota_bytes > 0) {
            $('storageInfo').textContent = `${storage.used} / ${storage.total}`;
            wrap.classList.remove('hidden');
            const pct = Math.min(100, Number(storage.percent_used || 0));
            fill.style.width = `${pct}%`;
            fill.className = 'pill-bar-fill' + (pct >= 90 ? ' crit' : (pct >= 75 ? ' warn' : ''));
        } else if (storage.free && storage.total) {
            $('storageInfo').textContent = `Free: ${storage.free} / ${storage.total}`;
            wrap.classList.add('hidden');
        } else {
            $('storageInfo').textContent = storage.mode || 'Storage';
            wrap.classList.add('hidden');
        }
    }

    // --- Live SSE Sync ---
    function connectLiveSync() {
        if (state.sse) {
            state.sse.close();
            state.sse = null;
        }
        const q = authQueryParams();
        const es = new EventSource(`/api/events${q ? '?' + q : ''}`);
        state.sse = es;
        es.addEventListener('connected', () => {
            $('liveSyncBadge').classList.remove('hidden');
        });
        es.addEventListener('files_updated', () => {
            if (state.view === 'files' || state.view === 'guests') fetchFiles();
        });
        es.addEventListener('notes_updated', () => {
            if (state.view === 'notes') loadNotes();
        });
        es.addEventListener('trash_updated', () => {
            if (state.view === 'trash') loadTrash();
        });
        es.addEventListener('activity_updated', () => {
            if (state.view === 'analytics') loadAnalytics();
        });
        es.addEventListener('draw_stroke', (e) => {
            try {
                const ev = JSON.parse(e.data);
                if (window.DropRooms) window.DropRooms.onDrawEvent(ev.data || {});
            } catch {}
        });
        es.addEventListener('party_sync', (e) => {
            try {
                const ev = JSON.parse(e.data).data || {};
                if (!state.watchParty || !state.activeMediaEl || ev.sender === window.DropRooms?.clientId) return;
                if (ev.path !== state.activeMediaPath) return;
                state.suppressPartyEcho = true;
                if (Math.abs(state.activeMediaEl.currentTime - ev.time) > 1.2) {
                    state.activeMediaEl.currentTime = ev.time;
                }
                if (ev.action === 'play') state.activeMediaEl.play().catch(() => {});
                else if (ev.action === 'pause') state.activeMediaEl.pause();
                setTimeout(() => { state.suppressPartyEcho = false; }, 250);
            } catch {}
        });
        es.onerror = () => {
            $('liveSyncBadge').classList.add('hidden');
        };
    }

    // --- Session & Auth (with Smart Cold-Start Wake Banner) ---
    let wakeAttempt = 0;
    let wakeTimer = null;

    $('retryWakeBtn').onclick = () => {
        clearTimeout(wakeTimer);
        initSession();
    };

    async function initSession() {
        clearTimeout(wakeTimer);
        const ctrl = new AbortController();
        const tid = setTimeout(() => ctrl.abort(), 10000);
        try {
            const res = await fetch('/api/session', { headers: authHeaders(), signal: ctrl.signal });
            clearTimeout(tid);
            wakeAttempt = 0;
            $('wakeBanner').classList.add('hidden');
            const sess = await res.json();
            updateStoragePill(sess.storage);

            if (!sess.authorized) {
                if (state.shareToken && !sess.share_password_required) {
                    showToast('This share link is invalid, expired, or burned.');
                    state.shareToken = '';
                }
                showAuthGate(sess);
                return;
            }

            state.role = sess.role;
            state.readOnly = Boolean(sess.read_only);
            state.spaceName = sess.space_name || 'My Files';
            state.hasRecoveryCode = Boolean(sess.has_recovery_code);

            $('authGate').classList.add('hidden');
            $('appMain').classList.remove('hidden');
            $('switchSpaceBtn').classList.toggle('hidden', Boolean(state.shareToken));
            $('readonlyBadge').classList.toggle('hidden', !state.readOnly);
            $('workspaceBadge').textContent = state.role === 'owner'
                ? 'Owner'
                : (state.role === 'guest' ? `Guest: ${state.spaceName}` : `Shared: ${state.spaceName}`);

            $('mainTabs').classList.toggle('hidden', state.readOnly);
            document.querySelectorAll('.owner-only').forEach((el) => {
                el.classList.toggle('hidden', state.role !== 'owner');
            });
            $('inviteGuestBtn').classList.toggle('hidden', state.role !== 'owner');
            $('dropzone').classList.toggle('hidden', state.readOnly);
            $('simpleActionBar')?.classList.toggle('hidden', state.readOnly);
            $('quickBar').classList.toggle('hidden', state.readOnly);
            $('newFolderBtn').classList.toggle('hidden', state.readOnly);

            if (state.readOnly) state.view = 'files';
            else if (state.role !== 'owner' && (state.view === 'guests' || state.view === 'shares')) state.view = 'files';

            syncTabsUI();
            connectLiveSync();
            await loadCurrentView();
        } catch (err) {
            clearTimeout(tid);
            wakeAttempt += 1;
            $('wakeBanner').classList.remove('hidden');
            $('wakeStatusText').textContent = `Waking up cloud server (attempt ${wakeAttempt})... Render free tier sleeps after inactivity and usually responds within 30–50 seconds.`;
            wakeTimer = setTimeout(initSession, 3500);
        }
    }

    function showAuthGate(sess) {
        if (state.sse) { state.sse.close(); state.sse = null; }
        $('liveSyncBadge').classList.add('hidden');
        $('appMain').classList.add('hidden');
        $('authGate').classList.remove('hidden');
        const pwLocked = Boolean(sess.share_password_required);
        $('sharePasswordPanel').classList.toggle('hidden', !pwLocked);
        $('ownerLoginPanel').classList.toggle('hidden', pwLocked || !sess.pin_required);
        $('passkeyLoginBtn').classList.toggle('hidden', pwLocked || !sess.has_passkeys || !window.DropPasskeys?.supported());
        $('guestLoginPanel').classList.toggle('hidden', pwLocked || !sess.allow_guest_spaces);
        $('workspaceBadge').textContent = 'Locked';
        $('switchSpaceBtn').classList.add('hidden');
    }

    $('sharePwUnlockBtn').onclick = () => {
        state.sharePassword = $('sharePwInput').value.trim();
        if (!state.sharePassword) return showToast('Enter share password');
        initSession();
    };
    $('sharePwInput').addEventListener('keydown', (e) => {
        if (e.key === 'Enter') $('sharePwUnlockBtn').click();
    });

    $('ownerUnlockBtn').onclick = async () => {
        const pin = $('ownerPinInput').value.trim();
        if (!pin) return showToast('Enter your Owner PIN');
        state.accessPin = pin;
        state.guestSpace = '';
        state.guestPin = '';
        state.shareToken = '';
        localStorage.setItem('drop_owner_pin', pin);
        localStorage.removeItem('drop_guest_space');
        localStorage.removeItem('drop_guest_pin');
        const res = await fetch('/api/session', { headers: authHeaders() });
        const sess = await res.json();
        if (!sess.authorized) {
            showToast('Wrong Owner PIN');
            state.accessPin = '';
            localStorage.removeItem('drop_owner_pin');
            return;
        }
        initSession();
    };
    $('ownerPinInput').addEventListener('keydown', (e) => {
        if (e.key === 'Enter') $('ownerUnlockBtn').click();
    });

    $('passkeyLoginBtn').onclick = async () => {
        try {
            const tok = await window.DropPasskeys.login();
            state.ownerSessionToken = tok;
            state.accessPin = '';
            state.guestSpace = '';
            state.guestPin = '';
            localStorage.setItem('drop_owner_session', tok);
            localStorage.removeItem('drop_owner_pin');
            localStorage.removeItem('drop_guest_space');
            localStorage.removeItem('drop_guest_pin');
            showToast('Unlocked with Passkey!');
            initSession();
        } catch (err) {
            showToast(err.message || 'Passkey unlock failed');
        }
    };

    $('forgotOwnerPinBtn').onclick = () => {
        openDialog(
            '🗝️ Recover Misplaced Owner PIN',
            `<div class="stack">
                <p style="font-size:0.86rem;color:var(--dim)">
                    Enter the <strong>Emergency Recovery Key</strong> (<code>DROP-XXXX-XXXX-XXXX</code>) you saved from Settings, then choose a new Owner PIN.
                </p>
                <input id="recCodeInput" class="input" placeholder="DROP-XXXX-XXXX-XXXX" />
                <input id="recNewPinInput" type="password" class="input" placeholder="Choose new Owner PIN (min 4 chars)" />
                <div class="banner info-banner" style="font-size:0.8rem">
                    <strong>Haven't generated a Recovery Key yet?</strong><br>
                    • <strong>On Render Cloud:</strong> Open Render Dashboard → Environment → update <code>ACCESS_PIN</code>.<br>
                    • <strong>On Termux / Local:</strong> Restart <code>python3 server.py</code> or set your <code>ACCESS_PIN</code> environment variable.
                </div>
            </div>`,
            [
                { label: 'Cancel', onClick: (c) => c() },
                {
                    label: '🔓 Reset PIN & Sign In',
                    className: 'btn btn-primary',
                    onClick: async (close) => {
                        const recovery_code = ($('recCodeInput')?.value || '').trim();
                        const new_pin = ($('recNewPinInput')?.value || '').trim();
                        if (!recovery_code || new_pin.length < 4) {
                            return showToast('Enter recovery key and a new PIN (min 4 chars)');
                        }
                        const res = await fetch('/api/auth/recover', {
                            method: 'POST',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({ recovery_code, new_pin }),
                        });
                        const data = await res.json();
                        if (!res.ok) return showToast(data.error || 'Recovery failed');
                        close();
                        state.accessPin = new_pin;
                        state.ownerSessionToken = '';
                        localStorage.setItem('drop_owner_pin', new_pin);
                        window.DropManual?.celebrate();
                        window.DropManual?.playTone('unlock');
                        showToast('Owner PIN reset! Unlocking vault...');
                        initSession();
                    },
                },
            ]
        );
    };

    $('scanQrBtn').onclick = () => window.DropScanner?.open(openDialog, showToast);
    $('coDrawBtn').onclick = () => {
        window.DropRooms?.openCoDraw({
            room: `whiteboard:${state.currentDir || 'root'}`,
            title: '🎨 Live Co-Draw Whiteboard',
            bgImageUrl: null,
            currentDir: state.currentDir,
            view: state.view,
            authHeaders,
            openDialog,
            showToast,
            onSaved: fetchFiles,
        });
    };

    $('guestEnterBtn').onclick = async () => {
        const space = $('guestSpaceInput').value.trim();
        const pin = $('guestPinInput').value.trim();
        if (!space || !pin) return showToast('Enter both space name and passcode');
        try {
            const res = await fetch('/api/guest/auth', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ space, pin }),
            });
            const data = await res.json();
            if (!res.ok) return showToast(data.error || 'Could not open space');
            state.guestSpace = data.space;
            state.guestPin = pin;
            state.accessPin = '';
            state.shareToken = '';
            state.currentDir = '';
            localStorage.setItem('drop_guest_space', data.space);
            localStorage.setItem('drop_guest_pin', pin);
            showToast(data.created ? `Created isolated space "${data.space}"!` : `Welcome back to "${data.space}"!`);
            initSession();
        } catch (err) {
            showToast('Connection error');
        }
    };

    $('switchSpaceBtn').onclick = () => {
        state.guestSpace = '';
        state.guestPin = '';
        state.accessPin = '';
        state.ownerSessionToken = '';
        state.currentDir = '';
        localStorage.removeItem('drop_owner_pin');
        localStorage.removeItem('drop_owner_session');
        localStorage.removeItem('drop_guest_space');
        localStorage.removeItem('drop_guest_pin');
        fetch('/api/session').then((r) => r.json()).then((sess) => {
            showAuthGate({ ...sess, pin_required: true, allow_guest_spaces: sess.allow_guest_spaces });
        });
    };

    // --- Tabs ---
    function syncTabsUI() {
        document.querySelectorAll('.tab-btn').forEach((btn) => {
            btn.classList.toggle('active', btn.dataset.tab === state.view);
        });
        $('browserSection').classList.toggle('hidden', state.view !== 'files' && state.view !== 'guests');
        $('notesSection').classList.toggle('hidden', state.view !== 'notes');
        $('p2pSection').classList.toggle('hidden', state.view !== 'p2p');
        $('analyticsSection').classList.toggle('hidden', state.view !== 'analytics');
        $('trashSection').classList.toggle('hidden', state.view !== 'trash');
        $('sharesSection').classList.toggle('hidden', state.view !== 'shares');
        $('settingsSection').classList.toggle('hidden', state.view !== 'settings');
    }

    document.querySelectorAll('.tab-btn').forEach((btn) => {
        btn.addEventListener('click', () => {
            state.view = btn.dataset.tab;
            state.currentDir = '';
            state.selected.clear();
            syncTabsUI();
            loadCurrentView();
        });
    });

    async function loadCurrentView() {
        if (state.view === 'shares') return loadShares();
        if (state.view === 'notes') return loadNotes();
        if (state.view === 'trash') return loadTrash();
        if (state.view === 'analytics') return loadAnalytics();
        if (state.view === 'settings') return loadSettings();
        if (state.view === 'p2p') return;
        return fetchFiles();
    }

    // --- Local Hotspot URLs ---
    function renderLocalUrls(urls) {
        if (!urls || urls.length === 0) {
            $('localCard').classList.add('hidden');
            return;
        }
        $('localCard').classList.remove('hidden');
        const list = $('localUrlsList');
        list.innerHTML = '';
        urls.forEach((item) => {
            const row = document.createElement('div');
            row.className = 'local-url-row';
            const span = document.createElement('span');
            span.className = 'mono';
            span.textContent = `${item.url} (${item.iface})`;
            const right = document.createElement('div');
            right.style.display = 'flex';
            right.style.gap = '6px';
            const qrBtn = document.createElement('button');
            qrBtn.className = 'btn btn-sm';
            qrBtn.textContent = 'QR';
            qrBtn.onclick = () => showQrDialog(item.url, '📶 Scan to Open on Friend Phone');
            const copyBtn = document.createElement('button');
            copyBtn.className = 'btn btn-sm btn-primary';
            copyBtn.textContent = 'Copy';
            copyBtn.onclick = () => copyText(item.url);
            right.appendChild(qrBtn);
            right.appendChild(copyBtn);
            row.appendChild(span);
            row.appendChild(right);
            list.appendChild(row);
        });
    }
    $('refreshIpBtn').onclick = fetchFiles;

    // --- Files & Folders + Global Search ---
    let searchTimer = null;

    async function fetchFiles() {
        try {
            const isContent = Boolean($('contentSearchChk')?.checked);
            const isGlobal = ($('globalSearchChk')?.checked || isContent || state.uiMode === 'simple') && state.search.trim().length > 0;
            const params = isGlobal
                ? new URLSearchParams({ q: state.search.trim(), view: state.view, content: isContent ? '1' : '0' })
                : new URLSearchParams({ dir: state.currentDir, view: state.view });
            const endpoint = isGlobal ? '/api/search' : '/api/files';
            const res = await fetch(`${endpoint}?${params}`, { headers: authHeaders() });
            if (res.status === 401) {
                initSession();
                return;
            }
            const data = await res.json();
            if (res.status === 423) {
                openUnlockFolderDialog(data.locked_folder || state.currentDir, data.hint || '', () => fetchFiles());
                return;
            }
            if (!res.ok) return showToast(data.error || 'Error loading files');
            state.items = data.files || [];
            state.selected.clear();
            if (data.storage) updateStoragePill(data.storage);
            if (data.local_urls) renderLocalUrls(data.local_urls);
            renderBreadcrumbs();
            renderItems();
        } catch (err) {
            showToast('Failed to load files');
        }
    }

    function renderBreadcrumbs() {
        const container = $('breadcrumbs');
        container.innerHTML = '';
        const rootLabel = state.view === 'guests' ? '👥 Guest Spaces' : `🏠 ${state.spaceName}`;

        const addCrumb = (label, dirPath) => {
            const btn = document.createElement('button');
            btn.className = 'crumb';
            btn.textContent = label;
            btn.onclick = () => {
                state.currentDir = dirPath;
                fetchFiles();
            };
            container.appendChild(btn);
        };

        addCrumb(rootLabel, '');
        if (state.currentDir) {
            const parts = state.currentDir.split('/').filter(Boolean);
            let acc = '';
            parts.forEach((p) => {
                acc = acc ? `${acc}/${p}` : p;
                const sep = document.createElement('span');
                sep.textContent = '/';
                sep.style.color = 'var(--dim)';
                container.appendChild(sep);
                addCrumb(p, acc);
            });
        }
    }

    function getFilteredSortedItems() {
        const q = state.search.trim().toLowerCase();
        const list = state.items.filter((it) => it.name.toLowerCase().includes(q));
        list.sort((a, b) => {
            if (Boolean(a.starred) !== Boolean(b.starred)) return a.starred ? -1 : 1;
            if (a.is_dir !== b.is_dir) return a.is_dir ? -1 : 1;
            switch (state.sortBy) {
                case 'name-desc':
                    return b.name.localeCompare(a.name);
                case 'date-desc':
                    return (b.mtime_ts || 0) - (a.mtime_ts || 0);
                case 'date-asc':
                    return (a.mtime_ts || 0) - (b.mtime_ts || 0);
                case 'size-desc':
                    return (b.bytes || 0) - (a.bytes || 0);
                case 'size-asc':
                    return (a.bytes || 0) - (b.bytes || 0);
                default:
                    return a.name.localeCompare(b.name);
            }
        });
        return list;
    }

    function updateBatchBar() {
        const count = state.selected.size;
        $('batchBar').classList.toggle('hidden', count === 0);
        $('batchCountLabel').textContent = `${count} selected`;
        $('batchMoveBtn').classList.toggle('hidden', state.readOnly);
        $('batchDeleteBtn').classList.toggle('hidden', state.readOnly);
        const visible = getFilteredSortedItems();
        $('selectAllChk').checked = visible.length > 0 && visible.every((i) => state.selected.has(i.path));
    }

    function renderItems() {
        const list = getFilteredSortedItems();
        state.previewFiles = list.filter((i) => !i.is_dir);
        $('playlistBtn').classList.toggle('hidden', !list.some(isAudioFile));
        $('slideshowBtn').classList.toggle('hidden', !list.some(isImageFile));

        $('listSummary').textContent = `${list.length} item${list.length === 1 ? '' : 's'}`;
        const container = $('fileList');
        container.innerHTML = '';

        if (list.length === 0) {
            container.innerHTML = '<div class="empty-state">No files or folders here yet.</div>';
            updateBatchBar();
            return;
        }

        if (state.viewMode === 'grid') {
            const grid = document.createElement('div');
            grid.className = 'file-grid';
            list.forEach((item) => grid.appendChild(buildGridCard(item)));
            container.appendChild(grid);
        } else {
            list.forEach((item) => container.appendChild(buildListRow(item)));
        }
        updateBatchBar();
    }

    function makeCheckbox(item) {
        const chk = document.createElement('input');
        chk.type = 'checkbox';
        chk.className = 'chk';
        chk.checked = state.selected.has(item.path);
        chk.onchange = () => {
            if (chk.checked) state.selected.add(item.path);
            else state.selected.delete(item.path);
            updateBatchBar();
        };
        return chk;
    }

    function makeStarButton(item) {
        const btn = document.createElement('button');
        btn.className = 'star-btn';
        btn.textContent = item.starred ? '⭐' : '☆';
        btn.title = item.starred ? 'Unpin / Unstar' : 'Pin to top';
        btn.onclick = async () => {
            const res = await fetch('/api/meta/star', {
                method: 'POST',
                headers: authHeaders({ 'Content-Type': 'application/json' }),
                body: JSON.stringify({ path: item.path, view: state.view }),
            });
            if (res.ok) fetchFiles();
        };
        return btn;
    }

    function buildMetaBadges(item) {
        const wrap = document.createElement('div');
        wrap.className = 'meta-badges';
        if (item.is_dir && item.locked) {
            const b = document.createElement('span');
            b.className = `mini-badge ${item.unlocked ? 'badge-unlock' : 'badge-lock'}`;
            b.textContent = item.unlocked ? '🔓 Unlocked' : '🔒 Locked';
            wrap.appendChild(b);
        }
        if (item.downloads > 0) {
            const b = document.createElement('span');
            b.className = 'mini-badge';
            b.textContent = `⬇ ${item.downloads}`;
            wrap.appendChild(b);
        }
        const reacts = item.reactions || {};
        Object.entries(reacts).forEach(([em, cnt]) => {
            if (cnt > 0) {
                const b = document.createElement('span');
                b.className = 'mini-badge';
                b.textContent = `${em} ${cnt}`;
                wrap.appendChild(b);
            }
        });
        if (item.comments && item.comments.length > 0) {
            const b = document.createElement('span');
            b.className = 'mini-badge';
            b.textContent = `💬 ${item.comments.length}`;
            wrap.appendChild(b);
        }
        return wrap;
    }

    function saveFolderToken(folderPath, token) {
        if (!token) {
            delete state.folderTokens[folderPath];
        } else {
            state.folderTokens[folderPath] = token;
        }
        sessionStorage.setItem('drop_folder_tokens', JSON.stringify(state.folderTokens));
    }

    function openLockFolderDialog(item) {
        openDialog(
            `🔒 Lock Folder — ${item.name}`,
            `<div class="stack">
                <p style="font-size:0.85rem;color:var(--dim)">
                    Protect <strong>${escapeHtml(item.name)}</strong> with a folder password or PIN. Even if you misplace it later, you can recover it using your Owner PIN or Emergency Recovery Key!
                </p>
                <input id="flPinInput" type="password" class="input" placeholder="Set folder password / PIN (min 3 chars)" />
                <input id="flHintInput" class="input" placeholder="Optional memory hint (e.g. Anniversary year)" />
            </div>`,
            [
                { label: 'Cancel', onClick: (c) => c() },
                {
                    label: '🔒 Lock Folder',
                    className: 'btn btn-primary',
                    onClick: async (close) => {
                        const pin = ($('flPinInput')?.value || '').trim();
                        const hint = ($('flHintInput')?.value || '').trim();
                        if (pin.length < 3) return showToast('Passcode must be at least 3 characters');
                        const res = await fetch('/api/folder/lock', {
                            method: 'POST',
                            headers: authHeaders({ 'Content-Type': 'application/json' }),
                            body: JSON.stringify({ path: item.path, pin, hint }),
                        });
                        const data = await res.json();
                        if (!res.ok) return showToast(data.error || 'Could not lock folder');
                        saveFolderToken(item.path, '');
                        close();
                        window.DropManual?.playTone('success');
                        showToast(`Locked "${item.name}"!`);
                        fetchFiles();
                    },
                },
            ]
        );
    }

    function openUnlockFolderDialog(folderPath, hint = '', onUnlocked = null) {
        const fname = folderPath.split('/').pop() || folderPath;
        openDialog(
            `🔒 Folder Locked — ${fname}`,
            `<div class="stack">
                ${hint ? `<div class="banner info-banner">💡 Hint: <strong>${escapeHtml(hint)}</strong></div>` : ''}
                <input id="ulFolderPinInp" type="password" class="input" placeholder="Enter folder password or PIN..." />
                <div style="display:flex;justify-content:space-between;align-items:center">
                    <button type="button" class="btn btn-sm" id="ulForgotBtn">🗝️ Misplaced folder password?</button>
                </div>
                <div id="ulRecoverBox" class="stack hidden" style="padding-top:8px;border-top:1px solid var(--border)">
                    <p style="font-size:0.82rem;color:var(--dim)">Unlock, reset, or remove the lock using your <strong>Owner PIN</strong> or <strong>Emergency Recovery Key</strong>:</p>
                    <input id="ulOwnerSecretInp" type="password" class="input" placeholder="Owner PIN or DROP-XXXX-XXXX-XXXX (blank if no Owner PIN set)" />
                    <select id="ulRecoverActionSel" class="select">
                        <option value="unlock">Unlock for this session</option>
                        <option value="reset">Set a new folder password & unlock</option>
                        <option value="remove">Remove folder lock permanently</option>
                    </select>
                    <input id="ulNewFolderPinInp" type="password" class="input hidden" placeholder="New folder password (min 3 chars)" />
                    <button type="button" class="btn btn-primary" id="ulRecoverRunBtn">🗝️ Recover & Unlock Folder</button>
                </div>
            </div>`,
            [
                { label: 'Cancel', onClick: (c) => c() },
                {
                    label: '🔓 Unlock',
                    className: 'btn btn-primary',
                    onClick: async (close) => {
                        const pin = ($('ulFolderPinInp')?.value || '').trim();
                        if (!pin) return showToast('Enter folder password');
                        const res = await fetch('/api/folder/unlock', {
                            method: 'POST',
                            headers: authHeaders({ 'Content-Type': 'application/json' }),
                            body: JSON.stringify({ path: folderPath, pin }),
                        });
                        const data = await res.json();
                        if (!res.ok) return showToast(data.error || 'Incorrect password');
                        saveFolderToken(folderPath, data.token);
                        close();
                        window.DropManual?.playTone('unlock');
                        showToast(`Unlocked "${fname}"!`);
                        if (onUnlocked) onUnlocked();
                    },
                },
            ]
        );

        $('ulForgotBtn').onclick = () => $('ulRecoverBox').classList.toggle('hidden');
        $('ulRecoverActionSel').onchange = (e) => {
            $('ulNewFolderPinInp').classList.toggle('hidden', e.target.value !== 'reset');
        };
        $('ulRecoverRunBtn').onclick = async () => {
            const secret = ($('ulOwnerSecretInp')?.value || '').trim();
            const act = $('ulRecoverActionSel').value;
            const newPin = ($('ulNewFolderPinInp')?.value || '').trim();
            const isRecoveryKey = /^DROP-/i.test(secret);
            const payload = {
                path: folderPath,
                owner_pin: isRecoveryKey ? '' : secret,
                recovery_code: isRecoveryKey ? secret : '',
                remove_lock: act === 'remove',
                new_pin: act === 'reset' ? newPin : '',
            };
            const res = await fetch('/api/folder/recover-lock', {
                method: 'POST',
                headers: authHeaders({ 'Content-Type': 'application/json' }),
                body: JSON.stringify(payload),
            });
            const data = await res.json();
            if (!res.ok) return showToast(data.error || 'Recovery failed');
            if (data.removed) {
                saveFolderToken(folderPath, '');
                showToast(`Folder lock removed from "${fname}"!`);
            } else {
                saveFolderToken(folderPath, data.token);
                showToast(`Recovered & unlocked "${fname}"!`);
            }
            closeDialog();
            window.DropManual?.celebrate();
            window.DropManual?.playTone('unlock');
            if (onUnlocked) onUnlocked();
            else fetchFiles();
        };
    }

    function openItem(item) {
        if (item.is_dir) {
            if (item.locked && !item.unlocked) {
                openUnlockFolderDialog(item.path, item.lock_hint || '', () => {
                    state.currentDir = item.path;
                    fetchFiles();
                });
                return;
            }
            state.currentDir = item.path;
            fetchFiles();
        } else if (getExt(item.name) === 'tdenc') {
            openEncryptedDecryptDialog(item);
        } else {
            openPreview(item);
        }
    }

    function buildListRow(item) {
        const row = document.createElement('div');
        row.className = 'file-item';

        const icon = document.createElement('span');
        icon.className = 'file-icon';
        icon.textContent = getIcon(item);

        const details = document.createElement('div');
        details.className = 'file-details';

        const nameBtn = document.createElement('button');
        nameBtn.className = 'file-name';
        const isGlobal = ($('globalSearchChk')?.checked || $('contentSearchChk')?.checked) && state.search.trim().length > 0;
        nameBtn.textContent = isGlobal ? item.path : item.name;
        nameBtn.title = item.path;
        nameBtn.onclick = () => openItem(item);

        const meta = document.createElement('div');
        meta.className = 'file-meta';
        meta.textContent = item.mtime ? `${item.size} • ${item.mtime}` : item.size;

        details.appendChild(nameBtn);
        details.appendChild(meta);
        if (item.snippet) {
            const sn = document.createElement('div');
            sn.className = 'snippet-line';
            sn.textContent = item.snippet;
            details.appendChild(sn);
        }
        const badges = buildMetaBadges(item);
        if (badges.childElementCount > 0) details.appendChild(badges);

        row.appendChild(makeCheckbox(item));
        if (!state.readOnly) row.appendChild(makeStarButton(item));
        row.appendChild(icon);
        row.appendChild(details);
        row.appendChild(buildItemActions(item, false));
        return row;
    }

    function buildGridCard(item) {
        const card = document.createElement('div');
        card.className = 'grid-card';

        const top = document.createElement('div');
        top.className = 'grid-top';
        const left = document.createElement('div');
        left.style.display = 'flex';
        left.style.alignItems = 'center';
        left.style.gap = '4px';
        left.appendChild(makeCheckbox(item));
        if (!state.readOnly) left.appendChild(makeStarButton(item));
        const sizeSpan = document.createElement('span');
        sizeSpan.className = 'file-meta';
        sizeSpan.textContent = item.size;
        top.appendChild(left);
        top.appendChild(sizeSpan);

        const thumb = document.createElement('div');
        thumb.className = 'grid-thumb';
        thumb.onclick = () => openItem(item);
        if (isImageFile(item)) {
            const img = document.createElement('img');
            img.loading = 'lazy';
            img.src = fileUrl('preview', item.path);
            img.alt = item.name;
            thumb.appendChild(img);
        } else {
            thumb.textContent = getIcon(item);
        }

        const nameBtn = document.createElement('button');
        nameBtn.className = 'file-name';
        const isGlobal = $('globalSearchChk')?.checked && state.search.trim().length > 0;
        nameBtn.textContent = isGlobal ? item.path : item.name;
        nameBtn.title = item.path;
        nameBtn.onclick = () => openItem(item);

        card.appendChild(top);
        card.appendChild(thumb);
        card.appendChild(nameBtn);
        card.appendChild(buildItemActions(item, true));
        return card;
    }

    function openItemActionsSheet(item) {
        const ext = getExt(item.name);
        const options = [];
        if (item.is_dir) {
            options.push({
                icon: (item.locked && !item.unlocked) ? '🔓' : '📂',
                title: (item.locked && !item.unlocked) ? 'Unlock & Open Folder' : 'Open Folder',
                desc: 'Look inside this folder',
                onClick: () => openItem(item),
            });
            if (!state.readOnly && state.view === 'files') {
                options.push({
                    icon: item.locked ? '🗝️' : '🔒',
                    title: item.locked ? 'Unlock / Forgot Folder Password?' : 'Put a Password on This Folder',
                    desc: item.locked ? 'Enter password or recover access with your PIN / Recovery Key' : 'Keep this folder private with a passcode',
                    onClick: () => item.locked
                        ? openUnlockFolderDialog(item.path, item.lock_hint || '', () => fetchFiles())
                        : openLockFolderDialog(item),
                });
            }
            if (state.role === 'owner' && state.view === 'guests' && !state.currentDir) {
                options.push({
                    icon: '🔑',
                    title: 'Reset Friend’s Passcode',
                    desc: 'Set a new password if they misplaced theirs',
                    onClick: () => openDialog(
                        `🔑 Reset Passcode — ${item.name}`,
                        `<div class="stack"><input id="rstGuestPinInp" type="password" class="input" placeholder="New friend passcode (3+ chars)" /></div>`,
                        [
                            { label: 'Cancel', onClick: (c) => c() },
                            {
                                label: 'Save',
                                className: 'btn btn-primary',
                                onClick: async (close) => {
                                    const new_pin = ($('rstGuestPinInp')?.value || '').trim();
                                    if (new_pin.length < 3) return showToast('Min 3 characters');
                                    const res = await fetch('/api/guests/reset-pin', {
                                        method: 'POST',
                                        headers: authHeaders({ 'Content-Type': 'application/json' }),
                                        body: JSON.stringify({ slug: item.name, new_pin }),
                                    });
                                    if (!res.ok) return showToast('Could not reset passcode');
                                    close();
                                    showToast(`Updated passcode for ${item.name}`);
                                },
                            },
                        ]
                    ),
                });
            }
        } else if (ext === 'tdenc') {
            options.push({
                icon: '🔓',
                title: 'Decrypt & Open File',
                desc: 'Enter the secret passphrase to unlock this encrypted file',
                onClick: () => openEncryptedDecryptDialog(item),
            });
        } else {
            options.push({
                icon: '👀',
                title: 'View File',
                desc: 'Look at this photo, video, PDF, or text right on screen',
                onClick: () => openPreview(item),
            });
            options.push({
                icon: '⬇️',
                title: 'Save to This Device',
                desc: 'Download a copy onto your phone or computer',
                onClick: () => {
                    const a = document.createElement('a');
                    a.href = fileUrl('download', item.path);
                    a.download = item.name;
                    a.click();
                },
            });
            if (!state.readOnly && ['jpg', 'jpeg', 'png', 'pdf', 'docx', 'pptx', 'xlsx'].includes(ext)) {
                options.push({
                    icon: '🕵️',
                    title: 'Check & Remove Hidden Info (Metadata)',
                    desc: 'See GPS location, camera, or author info and erase it in one tap',
                    onClick: () => window.DropDocStudio?.openMetadataModal(item),
                });
            }
            if (!state.readOnly && ext === 'pdf') {
                options.push({
                    icon: '📄',
                    title: 'Edit This PDF',
                    desc: 'Remove pages, change page order, rotate pages, or add a stamp',
                    onClick: () => window.DropDocStudio?.openPdfEditorModal(item),
                });
            }
            if (!state.readOnly && (ext === 'pdf' || ext === 'docx')) {
                options.push({
                    icon: '🔄',
                    title: ext === 'pdf' ? 'Turn PDF into Word (.docx)' : 'Turn Word (.docx) into PDF',
                    desc: 'Convert cleanly between PDF and Microsoft Word',
                    onClick: () => window.DropDocStudio?.openConverterModal(item),
                });
            }
        }

        if (state.role === 'owner' && state.view === 'files') {
            options.push({
                icon: '🔗',
                title: 'Send to Someone (Share Link & QR)',
                desc: 'Create an easy link or QR code to share with family or friends',
                onClick: () => openShareDialog(item.path, item.is_dir ? 'folder' : 'file', item.name),
            });
        }
        if (!state.readOnly) {
            options.push({
                icon: '✏️',
                title: 'Rename or Move',
                desc: 'Give this item a clearer name or move it to another folder',
                onClick: () => openRenameMoveDialog(item),
            });
            options.push({
                icon: '🗑️',
                title: 'Move to Trash',
                desc: 'Safely remove it (you can bring it back from Trash anytime)',
                onClick: () => executeDelete([item.path], item.name),
            });
        }

        openDialog(
            `What would you like to do with "${item.name}"?`,
            `<div class="tool-choice-grid">
                ${options.map((o, i) => `
                    <button type="button" class="tool-choice-btn" data-opt="${i}">
                        <span class="tool-choice-icon">${o.icon}</span>
                        <div>
                            <div class="tool-choice-title">${escapeHtml(o.title)}</div>
                            <div class="tool-choice-desc">${escapeHtml(o.desc)}</div>
                        </div>
                    </button>
                `).join('')}
            </div>`,
            [{ label: 'Close', onClick: (c) => c() }]
        );
        document.querySelectorAll('#dialogBody [data-opt]').forEach((btn) => {
            btn.onclick = () => {
                const idx = Number(btn.dataset.opt);
                closeDialog();
                options[idx]?.onClick();
            };
        });
    }

    function openHelpfulToolsMenu() {
        const metaItems = state.items.filter((it) => !it.is_dir && ['jpg', 'jpeg', 'png', 'pdf', 'docx', 'pptx', 'xlsx'].includes(getExt(it.name)));
        const pdfItems = state.items.filter((it) => !it.is_dir && getExt(it.name) === 'pdf');
        const tools = [
            {
                icon: '🕵️',
                title: 'Clean Hidden Photo / File Info (Metadata)',
                desc: 'Remove GPS location, camera model, or author name before sharing',
                onClick: () => {
                    if (!metaItems.length) return showToast('Open a folder with photos, PDFs, or Word files first');
                    if (metaItems.length === 1) return window.DropDocStudio?.openMetadataModal(metaItems[0]);
                    openDialog(
                        '🕵️ Pick a file to inspect & clean',
                        `<div class="tool-choice-grid">${metaItems.map((it, i) => `<button type="button" class="tool-choice-btn" data-mi="${i}"><span class="tool-choice-icon">${getIcon(it)}</span><div><div class="tool-choice-title">${escapeHtml(it.name)}</div><div class="tool-choice-desc">${escapeHtml(it.size)}</div></div></button>`).join('')}</div>`,
                        [{ label: 'Cancel', onClick: (c) => c() }]
                    );
                    document.querySelectorAll('[data-mi]').forEach((b) => {
                        b.onclick = () => { closeDialog(); window.DropDocStudio?.openMetadataModal(metaItems[Number(b.dataset.mi)]); };
                    });
                },
            },
            {
                icon: '📄',
                title: 'Edit a PDF (Delete, Rotate, Reorder or Stamp)',
                desc: 'Clean up PDF pages or add a stamp without any extra software',
                onClick: () => {
                    if (!pdfItems.length) return showToast('Add or open a PDF file in this folder first');
                    if (pdfItems.length === 1) return window.DropDocStudio?.openPdfEditorModal(pdfItems[0]);
                    openDialog(
                        '📄 Pick a PDF to edit',
                        `<div class="tool-choice-grid">${pdfItems.map((it, i) => `<button type="button" class="tool-choice-btn" data-pi="${i}"><span class="tool-choice-icon">📕</span><div><div class="tool-choice-title">${escapeHtml(it.name)}</div></div></button>`).join('')}</div>`,
                        [{ label: 'Cancel', onClick: (c) => c() }]
                    );
                    document.querySelectorAll('[data-pi]').forEach((b) => {
                        b.onclick = () => { closeDialog(); window.DropDocStudio?.openPdfEditorModal(pdfItems[Number(b.dataset.pi)]); };
                    });
                },
            },
            {
                icon: '🔗',
                title: 'Combine Multiple PDFs Into One',
                desc: 'Put 2 or more PDF files together in order',
                onClick: () => window.DropDocStudio?.openPdfMergeModal(state.items),
            },
            {
                icon: '🔄',
                title: 'Convert PDF ↔ Word (.docx) or Write Document',
                desc: 'Turn PDFs into Word files, Word into PDF, or write a brand-new document',
                onClick: () => window.DropDocStudio?.openConverterModal(null),
            },
            {
                icon: '📷',
                title: 'Scan Paper With Camera → Save as PDF',
                desc: 'Take photos of letters or receipts and save them cleanly as a PDF',
                onClick: () => $('scanPdfBtn').click(),
            },
            {
                icon: '🎙️',
                title: 'Record a Voice Note',
                desc: 'Save a quick spoken reminder or message',
                onClick: () => $('voiceNoteBtn').click(),
            },
            {
                icon: '📝',
                title: 'Write a Simple Text Note',
                desc: 'Create a plain text or recipe/note file right here',
                onClick: () => $('newTextFileBtn').click(),
            },
            {
                icon: '⚡',
                title: 'Show All Advanced Tools',
                desc: 'Switch to Full Power mode (Share Links, P2P Beam, Clipboard, Analytics, Grid View)',
                onClick: () => applyUiMode('pro'),
            },
        ];

        openDialog(
            '🛠️ Helpful Tools — Easy & Free',
            `<div class="tool-choice-grid">
                ${tools.map((t, i) => `
                    <button type="button" class="tool-choice-btn" data-tl="${i}">
                        <span class="tool-choice-icon">${t.icon}</span>
                        <div>
                            <div class="tool-choice-title">${escapeHtml(t.title)}</div>
                            <div class="tool-choice-desc">${escapeHtml(t.desc)}</div>
                        </div>
                    </button>
                `).join('')}
            </div>`,
            [{ label: 'Close', onClick: (c) => c() }]
        );
        document.querySelectorAll('[data-tl]').forEach((b) => {
            b.onclick = () => {
                const idx = Number(b.dataset.tl);
                closeDialog();
                tools[idx]?.onClick();
            };
        });
    }

    function buildItemActions(item, compact) {
        const actions = document.createElement('div');
        actions.className = compact ? 'grid-actions' : 'actions';

        if (state.uiMode === 'simple' && !compact) {
            if (item.is_dir) {
                const openBtn = document.createElement('button');
                openBtn.className = 'btn btn-sm btn-primary';
                openBtn.textContent = (item.locked && !item.unlocked) ? '🔓 Unlock' : 'Open';
                openBtn.onclick = () => openItem(item);
                actions.appendChild(openBtn);
            } else if (getExt(item.name) === 'tdenc') {
                const decBtn = document.createElement('button');
                decBtn.className = 'btn btn-sm btn-primary';
                decBtn.textContent = '🔓 Open';
                decBtn.onclick = () => openEncryptedDecryptDialog(item);
                actions.appendChild(decBtn);
            } else {
                const viewBtn = document.createElement('button');
                viewBtn.className = 'btn btn-sm';
                viewBtn.textContent = 'View';
                viewBtn.onclick = () => openPreview(item);
                actions.appendChild(viewBtn);

                const saveLink = document.createElement('a');
                saveLink.className = 'btn btn-sm btn-primary';
                saveLink.textContent = 'Save';
                saveLink.href = fileUrl('download', item.path);
                saveLink.setAttribute('download', item.name);
                actions.appendChild(saveLink);
            }
            const moreBtn = document.createElement('button');
            moreBtn.className = 'btn btn-sm';
            moreBtn.textContent = 'More ▾';
            moreBtn.title = 'See all easy actions for this item';
            moreBtn.onclick = () => openItemActionsSheet(item);
            actions.appendChild(moreBtn);
            return actions;
        }

        if (!item.is_dir) {
            if (getExt(item.name) === 'tdenc') {
                const decBtn = document.createElement('button');
                decBtn.className = 'btn btn-sm btn-primary';
                decBtn.textContent = compact ? '🔓' : '🔓 Decrypt';
                decBtn.onclick = () => openEncryptedDecryptDialog(item);
                actions.appendChild(decBtn);
            } else {
                if (!compact) {
                    const prevBtn = document.createElement('button');
                    prevBtn.className = 'btn btn-sm';
                    prevBtn.textContent = 'Preview';
                    prevBtn.onclick = () => openPreview(item);
                    actions.appendChild(prevBtn);
                }
                const dlLink = document.createElement('a');
                dlLink.className = 'btn btn-sm btn-primary';
                dlLink.textContent = compact ? '⬇' : 'Download';
                dlLink.title = 'Download';
                dlLink.href = fileUrl('download', item.path);
                dlLink.setAttribute('download', item.name);
                actions.appendChild(dlLink);

                const ext = getExt(item.name);
                if (!state.readOnly && ['jpg', 'jpeg', 'png', 'pdf', 'docx', 'pptx', 'xlsx'].includes(ext)) {
                    const metaBtn = document.createElement('button');
                    metaBtn.className = 'btn btn-sm';
                    metaBtn.textContent = '🕵️';
                    metaBtn.title = 'Inspect & Strip Hidden Metadata';
                    metaBtn.onclick = () => window.DropDocStudio?.openMetadataModal(item);
                    actions.appendChild(metaBtn);
                }
                if (!state.readOnly && ext === 'pdf') {
                    const pdfBtn = document.createElement('button');
                    pdfBtn.className = 'btn btn-sm';
                    pdfBtn.textContent = '📄';
                    pdfBtn.title = 'Edit PDF (Reorder / Rotate / Watermark / Delete Pages)';
                    pdfBtn.onclick = () => window.DropDocStudio?.openPdfEditorModal(item);
                    actions.appendChild(pdfBtn);
                }
                if (!state.readOnly && (ext === 'pdf' || ext === 'docx')) {
                    const convBtn = document.createElement('button');
                    convBtn.className = 'btn btn-sm';
                    convBtn.textContent = '🔄';
                    convBtn.title = ext === 'pdf' ? 'Convert PDF -> Word (.docx)' : 'Convert Word (.docx) -> PDF';
                    convBtn.onclick = () => window.DropDocStudio?.openConverterModal(item);
                    actions.appendChild(convBtn);
                }
            }
        } else {
            const openBtn = document.createElement('button');
            openBtn.className = 'btn btn-sm btn-primary';
            openBtn.textContent = (item.locked && !item.unlocked) ? '🔓 Unlock' : 'Open';
            openBtn.onclick = () => openItem(item);
            actions.appendChild(openBtn);

            if (!state.readOnly && state.view === 'files') {
                const flBtn = document.createElement('button');
                flBtn.className = 'btn btn-sm';
                flBtn.textContent = item.locked ? '🗝️ Lock' : '🔒';
                flBtn.title = item.locked ? 'Unlock / Manage / Recover Folder Password' : 'Lock Folder with Password';
                flBtn.onclick = () => {
                    if (item.locked) {
                        openUnlockFolderDialog(item.path, item.lock_hint || '', () => fetchFiles());
                    } else {
                        openLockFolderDialog(item);
                    }
                };
                actions.appendChild(flBtn);
            }

            if (state.role === 'owner' && state.view === 'guests' && !state.currentDir) {
                const rstBtn = document.createElement('button');
                rstBtn.className = 'btn btn-sm';
                rstBtn.textContent = '🔑 PIN';
                rstBtn.title = 'Reset Guest Space Passcode';
                rstBtn.onclick = () => {
                    openDialog(
                        `🔑 Reset Passcode — ${item.name}`,
                        `<div class="stack">
                            <p style="font-size:0.85rem;color:var(--dim)">Set a new personal passcode if your friend misplaced theirs.</p>
                            <input id="rstGuestPinInp" type="password" class="input" placeholder="New guest passcode (min 3 chars)" />
                        </div>`,
                        [
                            { label: 'Cancel', onClick: (c) => c() },
                            {
                                label: 'Save New Passcode',
                                className: 'btn btn-primary',
                                onClick: async (close) => {
                                    const new_pin = ($('rstGuestPinInp')?.value || '').trim();
                                    if (new_pin.length < 3) return showToast('Min 3 characters');
                                    const res = await fetch('/api/guests/reset-pin', {
                                        method: 'POST',
                                        headers: authHeaders({ 'Content-Type': 'application/json' }),
                                        body: JSON.stringify({ slug: item.name, new_pin }),
                                    });
                                    const data = await res.json();
                                    if (!res.ok) return showToast(data.error || 'Failed to reset passcode');
                                    close();
                                    showToast(`Updated passcode for ${item.name}!`);
                                },
                            },
                        ]
                    );
                };
                actions.appendChild(rstBtn);
            }
        }

        if (state.role === 'owner' && state.view === 'files') {
            const shareBtn = document.createElement('button');
            shareBtn.className = 'btn btn-sm';
            shareBtn.textContent = compact ? '🔗' : 'Share';
            shareBtn.title = 'Share link & QR';
            shareBtn.onclick = () => openShareDialog(item.path, item.is_dir ? 'folder' : 'file', item.name);
            actions.appendChild(shareBtn);
        }

        if (!state.readOnly) {
            const moveBtn = document.createElement('button');
            moveBtn.className = 'btn btn-sm';
            moveBtn.textContent = compact ? '✏️' : 'Rename / Move';
            moveBtn.title = 'Rename / Move';
            moveBtn.onclick = () => openRenameMoveDialog(item);
            actions.appendChild(moveBtn);

            const delBtn = document.createElement('button');
            delBtn.className = 'btn btn-sm btn-danger';
            delBtn.textContent = compact ? '🗑️' : 'Delete';
            delBtn.title = 'Delete';
            delBtn.onclick = () => executeDelete([item.path], item.name);
            actions.appendChild(delBtn);
        }
        return actions;
    }

    $('searchInput').addEventListener('input', (e) => {
        state.search = e.target.value;
        if ($('globalSearchChk').checked || $('contentSearchChk').checked || state.uiMode === 'simple') {
            clearTimeout(searchTimer);
            searchTimer = setTimeout(fetchFiles, 260);
        } else {
            renderItems();
        }
    });
    $('globalSearchChk').addEventListener('change', () => fetchFiles());
    $('contentSearchChk').addEventListener('change', () => {
        if ($('contentSearchChk').checked) $('globalSearchChk').checked = true;
        fetchFiles();
    });
    $('sortSelect').addEventListener('change', (e) => {
        state.sortBy = e.target.value;
        renderItems();
    });
    $('selectAllChk').addEventListener('change', (e) => {
        const visible = getFilteredSortedItems();
        if (e.target.checked) visible.forEach((i) => state.selected.add(i.path));
        else visible.forEach((i) => state.selected.delete(i.path));
        renderItems();
    });
    $('batchClearBtn').onclick = () => {
        state.selected.clear();
        renderItems();
    };

    // --- Decrypt .tdenc Dialog ---
    function openEncryptedDecryptDialog(item) {
        openDialog(
            `🔓 Decrypt "${item.name}"`,
            `<div class="stack">
                <p style="font-size:0.84rem;color:var(--dim)">This file is end-to-end encrypted (AES-256-GCM). Decryption happens locally in your browser.</p>
                <input type="password" id="decryptPassInput" class="input" placeholder="Enter decryption passphrase...">
            </div>`,
            [
                { label: 'Cancel', onClick: (close) => close() },
                {
                    label: 'Decrypt & Download',
                    className: 'btn btn-primary',
                    onClick: async (close) => {
                        const pw = $('decryptPassInput').value;
                        if (!pw) return showToast('Enter passphrase');
                        try {
                            showToast('Decrypting...');
                            const res = await fetch(fileUrl('download', item.path));
                            const buf = await res.arrayBuffer();
                            const plain = await window.decryptBytesWithPassphrase(buf, pw);
                            const origName = item.name.replace(/\.tdenc$/i, '') || 'decrypted.bin';
                            const blob = new Blob([plain]);
                            const u = URL.createObjectURL(blob);
                            const a = document.createElement('a');
                            a.href = u;
                            a.download = origName;
                            document.body.appendChild(a);
                            a.click();
                            a.remove();
                            URL.revokeObjectURL(u);
                            close();
                            showToast(`Decrypted "${origName}"!`);
                        } catch (err) {
                            showToast('Wrong passphrase or corrupted file');
                        }
                    },
                },
            ]
        );
        setTimeout(() => $('decryptPassInput')?.focus(), 50);
    }

    // --- Preview Modal with Markdown Render, Live Editor, Reactions & Comments ---
    async function openPreview(item) {
        state.previewIndex = state.previewFiles.findIndex((f) => f.path === item.path);
        $('prevPreviewBtn').disabled = state.previewIndex <= 0;
        $('nextPreviewBtn').disabled = state.previewIndex < 0 || state.previewIndex >= state.previewFiles.length - 1;

        const ext = getExt(item.name);
        const previewUrl = fileUrl('preview', item.path);
        const dlUrl = fileUrl('download', item.path);
        $('previewTitle').textContent = item.name;
        $('previewDownloadBtn').href = dlUrl;
        $('previewDownloadBtn').setAttribute('download', item.name);
        $('editFileBtn').classList.add('hidden');
        $('watchPartyBtn').classList.add('hidden');
        $('annotateBtn').classList.add('hidden');
        $('metaFileBtn').classList.add('hidden');
        $('pdfEditBtn').classList.add('hidden');
        $('convertDocBtn').classList.add('hidden');
        $('versionsBtn').classList.add('hidden');
        $('askAiBtn').classList.add('hidden');
        state.activeMediaEl = null;
        state.activeMediaPath = item.path;

        if (!state.readOnly && !item.is_dir) {
            if (['jpg', 'jpeg', 'png', 'pdf', 'docx', 'pptx', 'xlsx'].includes(ext)) {
                $('metaFileBtn').classList.remove('hidden');
                $('metaFileBtn').onclick = () => window.DropDocStudio?.openMetadataModal(item);
            }
            if (ext === 'pdf') {
                $('pdfEditBtn').classList.remove('hidden');
                $('pdfEditBtn').onclick = () => window.DropDocStudio?.openPdfEditorModal(item);
            }
            if (ext === 'pdf' || ext === 'docx') {
                $('convertDocBtn').classList.remove('hidden');
                $('convertDocBtn').onclick = () => window.DropDocStudio?.openConverterModal(item);
            }
            $('versionsBtn').classList.remove('hidden');
            $('versionsBtn').onclick = () => window.DropTimeMachine?.open({
                item,
                view: state.view,
                authHeaders,
                authQueryParams,
                openDialog,
                showToast,
                onRestored: () => { fetchFiles(); openPreview(item); },
            });
        }

        const isImg = isImageFile(item);
        const isTxt = isEditableText(item.name);
        if (isImg || isTxt) {
            $('askAiBtn').classList.remove('hidden');
            $('askAiBtn').onclick = () => window.DropAI?.open({
                item,
                previewUrl,
                isImage: isImg,
                isText: isTxt,
                openDialog,
                showToast,
            });
        }

        const body = $('previewBody');
        body.innerHTML = '';

        const attachWatchParty = (mediaEl) => {
            state.activeMediaEl = mediaEl;
            $('watchPartyBtn').classList.remove('hidden');
            const syncBtnLabel = () => {
                $('watchPartyBtn').textContent = state.watchParty ? '🎉 Party: ON' : '🎉 Watch Party';
            };
            syncBtnLabel();
            $('watchPartyBtn').onclick = () => {
                state.watchParty = !state.watchParty;
                syncBtnLabel();
                showToast(state.watchParty ? 'Watch Party sync enabled! Play/pause/seek syncs with others.' : 'Watch Party disabled');
            };
            ['play', 'pause', 'seeked'].forEach((evName) => {
                mediaEl.addEventListener(evName, () => {
                    if (!state.watchParty || state.suppressPartyEcho) return;
                    const act = evName === 'seeked' ? (mediaEl.paused ? 'pause' : 'play') : evName;
                    window.DropRooms?.sendPartySync(item.path, act, mediaEl.currentTime, authHeaders);
                });
            });
        };

        if (['jpg', 'jpeg', 'png', 'gif', 'webp', 'svg'].includes(ext)) {
            const img = document.createElement('img');
            img.className = 'preview-media';
            img.src = previewUrl;
            img.alt = item.name;
            body.appendChild(img);
            if (!state.readOnly) {
                $('annotateBtn').classList.remove('hidden');
                $('annotateBtn').onclick = () => window.DropRooms?.openCoDraw({
                    room: `img:${item.path}`,
                    title: `🎨 Annotate ${item.name}`,
                    bgImageUrl: previewUrl,
                    currentDir: state.currentDir,
                    view: state.view,
                    authHeaders,
                    openDialog,
                    showToast,
                    onSaved: fetchFiles,
                });
            }
        } else if (['mp4', 'webm', 'mov', 'm4v', 'mkv'].includes(ext)) {
            const vid = document.createElement('video');
            vid.className = 'preview-media';
            vid.controls = true;
            vid.autoplay = true;
            vid.src = previewUrl;
            body.appendChild(vid);
            attachWatchParty(vid);
        } else if (['mp3', 'wav', 'ogg', 'm4a', 'flac'].includes(ext)) {
            const aud = document.createElement('audio');
            aud.controls = true;
            aud.autoplay = true;
            aud.style.width = '100%';
            aud.src = previewUrl;
            body.appendChild(aud);
            attachWatchParty(aud);
        } else if (ext === 'pdf') {
            const frame = document.createElement('iframe');
            frame.className = 'preview-frame';
            frame.src = previewUrl;
            body.appendChild(frame);
        } else if (isEditableText(item.name)) {
            const viewer = document.createElement('div');
            viewer.innerHTML = '<div class="empty-state">Loading...</div>';
            body.appendChild(viewer);
            try {
                const res = await fetch(previewUrl);
                const text = await res.text();
                if (ext === 'md' && window.renderMarkdownSafe) {
                    viewer.className = 'md-body';
                    viewer.innerHTML = window.renderMarkdownSafe(text.slice(0, 200000));
                } else {
                    const pre = document.createElement('pre');
                    pre.className = 'preview-code';
                    pre.textContent = text.slice(0, 200000);
                    viewer.innerHTML = '';
                    viewer.appendChild(pre);
                }
                if (!state.readOnly) {
                    $('editFileBtn').classList.remove('hidden');
                    $('editFileBtn').onclick = () => openTextEditor(item.path, text, () => openPreview(item));
                }
            } catch {
                viewer.textContent = 'Unable to load text preview.';
            }
        } else {
            body.innerHTML = `<div class="empty-state">Preview is not supported for <b>.${escapeHtml(ext)}</b> files. Use Download below!</div>`;
        }

        renderPreviewCollab(item);
        $('previewModal').classList.remove('hidden');
    }

    function renderPreviewCollab(item) {
        const extra = $('previewExtra');
        extra.innerHTML = '';

        const reactBar = document.createElement('div');
        reactBar.className = 'react-bar';
        const reacts = item.reactions || {};
        ['🔥', '✅', '❤️', '👍', '🎉'].forEach((em) => {
            const btn = document.createElement('button');
            btn.className = 'btn btn-sm';
            const cnt = reacts[em] || 0;
            btn.textContent = cnt > 0 ? `${em} ${cnt}` : em;
            btn.onclick = async () => {
                const res = await fetch('/api/meta/react', {
                    method: 'POST',
                    headers: authHeaders({ 'Content-Type': 'application/json' }),
                    body: JSON.stringify({ path: item.path, emoji: em, view: state.view }),
                });
                if (res.ok) {
                    const data = await res.json();
                    item.reactions = data.reactions;
                    renderPreviewCollab(item);
                    fetchFiles();
                }
            };
            reactBar.appendChild(btn);
        });
        extra.appendChild(reactBar);

        const cBox = document.createElement('div');
        cBox.className = 'comments-box';
        const cList = document.createElement('div');
        const comments = item.comments || [];
        if (comments.length === 0) {
            cList.innerHTML = '<div style="font-size:0.8rem;color:var(--dim)">No comments yet.</div>';
        } else {
            comments.forEach((c) => {
                const row = document.createElement('div');
                row.className = 'comment-item';
                row.innerHTML = `<b>${escapeHtml(c.author)}:</b> ${escapeHtml(c.text)}`;
                cList.appendChild(row);
            });
        }
        const form = document.createElement('div');
        form.style.display = 'flex';
        form.style.gap = '6px';
        form.style.marginTop = '8px';
        form.innerHTML = `
            <input type="text" id="commentTextIn" class="input" style="flex:1" placeholder="Add a comment...">
            <button class="btn btn-sm btn-primary" id="commentSendBtn">Post</button>
        `;
        cBox.appendChild(cList);
        cBox.appendChild(form);
        extra.appendChild(cBox);

        $('commentSendBtn').onclick = async () => {
            const text = $('commentTextIn').value.trim();
            if (!text) return;
            const res = await fetch('/api/meta/comment', {
                method: 'POST',
                headers: authHeaders({ 'Content-Type': 'application/json' }),
                body: JSON.stringify({ path: item.path, text, view: state.view }),
            });
            if (res.ok) {
                const data = await res.json();
                item.comments = item.comments || [];
                item.comments.push(data.comment);
                renderPreviewCollab(item);
                fetchFiles();
            }
        };
    }

    function openTextEditor(targetPath, initialContent, onSaved) {
        openDialog(
            `✏️ Edit ${targetPath}`,
            `<textarea id="editorArea" class="input mono" rows="14" style="width:100%;white-space:pre">${escapeHtml(initialContent)}</textarea>`,
            [
                { label: 'Cancel', onClick: (close) => close() },
                {
                    label: '💾 Save File',
                    className: 'btn btn-primary',
                    onClick: async (close) => {
                        const text = $('editorArea').value;
                        const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
                        const params = new URLSearchParams({ path: targetPath, view: state.view });
                        const res = await fetch(`/api/upload-raw?${params}`, {
                            method: 'PUT',
                            headers: authHeaders({ 'Content-Type': 'application/octet-stream' }),
                            body: blob,
                        });
                        if (!res.ok) return showToast('Save failed');
                        close();
                        showToast('File saved!');
                        await fetchFiles();
                        if (onSaved) onSaved();
                    },
                },
            ],
            true
        );
    }

    $('newTextFileBtn').onclick = () => {
        openDialog(
            '📝 Create New Text / Markdown File',
            `<div class="stack">
                <input type="text" id="newTextName" class="input" value="note.md" placeholder="Filename (e.g. readme.md, todo.txt)">
                <textarea id="newTextBody" class="input mono" rows="8" placeholder="# Heading&#10;Write your text or Markdown here..."></textarea>
            </div>`,
            [
                { label: 'Cancel', onClick: (close) => close() },
                {
                    label: 'Create & Save',
                    className: 'btn btn-primary',
                    onClick: async (close) => {
                        const fname = $('newTextName').value.trim();
                        if (!fname) return showToast('Enter filename');
                        const targetPath = state.currentDir ? `${state.currentDir}/${fname}` : fname;
                        const blob = new Blob([$('newTextBody').value], { type: 'text/plain;charset=utf-8' });
                        const params = new URLSearchParams({ path: targetPath, view: state.view });
                        const res = await fetch(`/api/upload-raw?${params}`, {
                            method: 'PUT',
                            headers: authHeaders({ 'Content-Type': 'application/octet-stream' }),
                            body: blob,
                        });
                        if (!res.ok) return showToast('Could not save file');
                        close();
                        showToast(`Saved "${fname}"!`);
                        fetchFiles();
                    },
                },
            ],
            true
        );
    };

    $('prevPreviewBtn').onclick = () => {
        if (state.previewIndex > 0) openPreview(state.previewFiles[state.previewIndex - 1]);
    };
    $('nextPreviewBtn').onclick = () => {
        if (state.previewIndex >= 0 && state.previewIndex < state.previewFiles.length - 1) {
            openPreview(state.previewFiles[state.previewIndex + 1]);
        }
    };
    function closePreview() {
        state.activeMediaEl = null;
        $('previewBody').innerHTML = '';
        $('previewExtra').innerHTML = '';
        $('previewModal').classList.add('hidden');
    }
    $('closePreviewBtn').onclick = closePreview;
    $('previewModal').addEventListener('click', (e) => {
        if (e.target === $('previewModal')) closePreview();
    });
    document.addEventListener('keydown', (e) => {
        if (e.target && ['INPUT', 'TEXTAREA', 'SELECT'].includes(e.target.tagName)) return;
        if (!$('previewModal').classList.contains('hidden')) {
            if (e.key === 'ArrowLeft') $('prevPreviewBtn').click();
            if (e.key === 'ArrowRight') $('nextPreviewBtn').click();
            if (e.key === 'Escape') closePreview();
            return;
        }
        if ($('dialogModal').classList.contains('hidden') && !$('appMain').classList.contains('hidden')) {
            if (e.key === '/') { e.preventDefault(); $('searchInput').focus(); }
            else if (e.key === 'n' && !state.readOnly) $('newFolderBtn').click();
            else if (e.key === 'u' && !state.readOnly) $('fileInput').click();
        }
    });

    // --- Audio Playlist & Photo Slideshow ---
    $('playlistBtn').onclick = () => {
        const tracks = getFilteredSortedItems().filter(isAudioFile);
        if (!tracks.length) return;
        let idx = 0;
        let shuffle = false;
        openDialog(
            '🎵 Folder Audio Playlist',
            `<div class="stack">
                <div id="plTrackTitle" style="font-weight:600"></div>
                <audio id="plAudio" controls autoplay style="width:100%"></audio>
                <div style="display:flex;gap:8px;flex-wrap:wrap">
                    <button class="btn btn-sm" id="plPrev">◀ Prev</button>
                    <button class="btn btn-sm" id="plNext">Next ▶</button>
                    <button class="btn btn-sm" id="plShuffle">🔀 Shuffle: Off</button>
                </div>
                <div id="plList" style="max-height:180px;overflow:auto"></div>
            </div>`,
            [{ label: 'Close', onClick: (close) => { $('plAudio')?.pause(); close(); } }],
            true
        );

        const playAt = (i) => {
            idx = (i + tracks.length) % tracks.length;
            const tr = tracks[idx];
            $('plTrackTitle').textContent = `${idx + 1}/${tracks.length}: ${tr.name}`;
            $('plAudio').src = fileUrl('preview', tr.path);
            $('plAudio').play().catch(() => {});
        };
        $('plPrev').onclick = () => playAt(idx - 1);
        $('plNext').onclick = () => playAt(shuffle ? Math.floor(Math.random() * tracks.length) : idx + 1);
        $('plShuffle').onclick = () => {
            shuffle = !shuffle;
            $('plShuffle').textContent = `🔀 Shuffle: ${shuffle ? 'On' : 'Off'}`;
        };
        $('plAudio').onended = () => $('plNext').click();
        const plList = $('plList');
        tracks.forEach((tr, i) => {
            const b = document.createElement('button');
            b.className = 'file-name';
            b.style.padding = '5px 0';
            b.textContent = `${i + 1}. ${tr.name}`;
            b.onclick = () => playAt(i);
            plList.appendChild(b);
        });
        playAt(0);
    };

    $('slideshowBtn').onclick = () => {
        const pics = getFilteredSortedItems().filter(isImageFile);
        if (!pics.length) return;
        let idx = 0;
        let timer = null;
        openDialog(
            '🖼️ Photo Slideshow',
            `<div class="stack" style="align-items:center">
                <div id="ssCaption" style="font-size:0.9rem;font-weight:600"></div>
                <img id="ssImg" class="preview-media" style="max-height:55vh">
                <div style="display:flex;gap:8px">
                    <button class="btn btn-sm" id="ssPrev">◀ Prev</button>
                    <button class="btn btn-sm btn-primary" id="ssPlay">⏸ Pause</button>
                    <button class="btn btn-sm" id="ssNext">Next ▶</button>
                </div>
            </div>`,
            [{ label: 'Close', onClick: (close) => { clearInterval(timer); close(); } }],
            true
        );
        const showAt = (i) => {
            idx = (i + pics.length) % pics.length;
            $('ssCaption').textContent = `${idx + 1}/${pics.length}: ${pics[idx].name}`;
            $('ssImg').src = fileUrl('preview', pics[idx].path);
        };
        const togglePlay = () => {
            if (timer) {
                clearInterval(timer);
                timer = null;
                $('ssPlay').textContent = '▶ Play';
            } else {
                timer = setInterval(() => showAt(idx + 1), 3500);
                $('ssPlay').textContent = '⏸ Pause';
            }
        };
        $('ssPrev').onclick = () => showAt(idx - 1);
        $('ssNext').onclick = () => showAt(idx + 1);
        $('ssPlay').onclick = togglePlay;
        showAt(0);
        timer = setInterval(() => showAt(idx + 1), 3500);
    };

    // --- Voice Note Recorder & Scan to PDF ---
    $('voiceNoteBtn').onclick = async () => {
        if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
            return showToast('Microphone recording requires HTTPS or localhost');
        }
        let stream = null;
        let recorder = null;
        let chunks = [];
        let blob = null;
        let sec = 0;
        let tick = null;

        openDialog(
            '🎙️ Record Voice Note',
            `<div class="stack" style="text-align:center">
                <div id="vnStatus" style="font-size:1.1rem;font-weight:700">Ready (00:00)</div>
                <audio id="vnPlayback" controls class="hidden" style="width:100%"></audio>
                <div style="display:flex;gap:8px;justify-content:center">
                    <button class="btn btn-primary" id="vnStartBtn">● Start Recording</button>
                    <button class="btn btn-danger hidden" id="vnStopBtn">■ Stop</button>
                </div>
            </div>`,
            [
                {
                    label: 'Cancel',
                    onClick: (close) => {
                        clearInterval(tick);
                        stream?.getTracks().forEach((t) => t.stop());
                        close();
                    },
                },
                {
                    label: '⬆️ Upload Voice Note',
                    className: 'btn btn-primary',
                    onClick: (close) => {
                        if (!blob) return showToast('Record a voice note first');
                        const ext = blob.type.includes('mp4') ? 'm4a' : 'webm';
                        const f = new File([blob], stampName('voice', ext), { type: blob.type });
                        enqueueFiles([{ file: f, relPath: f.name }]);
                        stream?.getTracks().forEach((t) => t.stop());
                        close();
                    },
                },
            ]
        );

        $('vnStartBtn').onclick = async () => {
            try {
                stream = await navigator.mediaDevices.getUserMedia({ audio: true });
                chunks = [];
                blob = null;
                sec = 0;
                recorder = new MediaRecorder(stream);
                recorder.ondataavailable = (e) => { if (e.data.size > 0) chunks.push(e.data); };
                recorder.onstop = () => {
                    blob = new Blob(chunks, { type: recorder.mimeType || 'audio/webm' });
                    $('vnPlayback').src = URL.createObjectURL(blob);
                    $('vnPlayback').classList.remove('hidden');
                    $('vnStatus').textContent = `Recorded (${formatBytes(blob.size)})`;
                };
                recorder.start();
                $('vnStartBtn').classList.add('hidden');
                $('vnStopBtn').classList.remove('hidden');
                tick = setInterval(() => {
                    sec++;
                    const m = String(Math.floor(sec / 60)).padStart(2, '0');
                    const s = String(sec % 60).padStart(2, '0');
                    $('vnStatus').textContent = `🔴 Recording ${m}:${s}`;
                }, 1000);
            } catch {
                showToast('Microphone permission denied');
            }
        };
        $('vnStopBtn').onclick = () => {
            clearInterval(tick);
            recorder?.stop();
            stream?.getTracks().forEach((t) => t.stop());
            $('vnStopBtn').classList.add('hidden');
            $('vnStartBtn').classList.remove('hidden');
            $('vnStartBtn').textContent = '↻ Re-record';
        };
    };

    $('scanPdfBtn').onclick = () => $('scanPdfInput').click();
    $('scanPdfInput').onchange = async () => {
        const files = Array.from($('scanPdfInput').files || []);
        $('scanPdfInput').value = '';
        if (!files.length) return;
        try {
            showToast(`Converting ${files.length} image(s) to PDF...`);
            const pdfBlob = await window.imagesToPdfBlob(files);
            const pdfFile = new File([pdfBlob], stampName('scan', 'pdf'), { type: 'application/pdf' });
            enqueueFiles([{ file: pdfFile, relPath: pdfFile.name }]);
        } catch (err) {
            showToast(err.message || 'Scan to PDF failed');
        }
    };

    $('encryptUploadChk').onchange = (e) => {
        if (!e.target.checked) {
            state.encryptPassphrase = '';
            return;
        }
        openDialog(
            '🔒 Set Upload Encryption Passphrase',
            `<div class="stack">
                <p style="font-size:0.84rem;color:var(--dim)">Files will be AES-256-GCM encrypted in your browser before uploading. Keep this passphrase safe—it cannot be recovered!</p>
                <input type="password" id="encPassInput" class="input" placeholder="Passphrase (4+ chars)...">
            </div>`,
            [
                { label: 'Cancel', onClick: (close) => { e.target.checked = false; close(); } },
                {
                    label: 'Enable Encryption',
                    className: 'btn btn-primary',
                    onClick: (close) => {
                        const pw = $('encPassInput').value;
                        if (pw.length < 4) return showToast('Use at least 4 characters');
                        state.encryptPassphrase = pw;
                        close();
                        showToast('Zero-knowledge encryption enabled for uploads');
                    },
                },
            ]
        );
    };

    // --- Folder / Rename / Move / Trash Delete + Undo ---
    $('newFolderBtn').onclick = () => {
        openDialog(
            '📁 Create New Folder',
            '<input type="text" id="newFolderName" class="input" style="width:100%" placeholder="Folder name (e.g. Semester 2)">',
            [
                { label: 'Cancel', onClick: (close) => close() },
                {
                    label: 'Create',
                    className: 'btn btn-primary',
                    onClick: async (close) => {
                        const name = $('newFolderName').value.trim();
                        if (!name) return showToast('Enter a folder name');
                        const fullPath = state.currentDir ? `${state.currentDir}/${name}` : name;
                        const res = await fetch('/api/mkdir', {
                            method: 'POST',
                            headers: authHeaders({ 'Content-Type': 'application/json' }),
                            body: JSON.stringify({ path: fullPath, view: state.view }),
                        });
                        const data = await res.json();
                        if (!res.ok) return showToast(data.error || 'Failed to create folder');
                        close();
                        showToast(`Created folder "${name}"`);
                        fetchFiles();
                    },
                },
            ]
        );
        setTimeout(() => $('newFolderName')?.focus(), 50);
    };

    function openRenameMoveDialog(item) {
        openDialog(
            `Rename or Move "${item.name}"`,
            `<div class="stack">
                <label style="font-size:0.82rem;color:var(--dim)">New relative path (e.g. Folder/newname.ext):</label>
                <input type="text" id="moveDestInput" class="input" value="${escapeHtml(item.path)}">
            </div>`,
            [
                { label: 'Cancel', onClick: (close) => close() },
                {
                    label: 'Save',
                    className: 'btn btn-primary',
                    onClick: async (close) => {
                        const dst = $('moveDestInput').value.trim();
                        if (!dst || dst === item.path) return close();
                        const res = await fetch('/api/move', {
                            method: 'POST',
                            headers: authHeaders({ 'Content-Type': 'application/json' }),
                            body: JSON.stringify({ src: item.path, dst, view: state.view }),
                        });
                        const data = await res.json();
                        if (!res.ok) return showToast(data.error || 'Move failed');
                        close();
                        showToast('Updated!');
                        fetchFiles();
                    },
                },
            ]
        );
        setTimeout(() => $('moveDestInput')?.focus(), 50);
    }

    $('batchMoveBtn').onclick = () => {
        const paths = Array.from(state.selected);
        if (!paths.length) return;
        openDialog(
            `Move ${paths.length} item(s)`,
            `<div class="stack">
                <label style="font-size:0.82rem;color:var(--dim)">Destination folder (leave empty for root):</label>
                <input type="text" id="batchMoveDir" class="input" value="${escapeHtml(state.currentDir)}" placeholder="e.g. Notes/Chem">
            </div>`,
            [
                { label: 'Cancel', onClick: (close) => close() },
                {
                    label: 'Move Here',
                    className: 'btn btn-primary',
                    onClick: async (close) => {
                        const destDir = $('batchMoveDir').value.trim().replace(/^\/+|\/+$/g, '');
                        for (const src of paths) {
                            const name = src.split('/').pop();
                            const dst = destDir ? `${destDir}/${name}` : name;
                            if (src === dst) continue;
                            const res = await fetch('/api/move', {
                                method: 'POST',
                                headers: authHeaders({ 'Content-Type': 'application/json' }),
                                body: JSON.stringify({ src, dst, view: state.view }),
                            });
                            if (!res.ok) {
                                const err = await res.json();
                                showToast(`Failed moving ${name}: ${err.error}`);
                            }
                        }
                        close();
                        fetchFiles();
                    },
                },
            ]
        );
    };

    async function executeDelete(paths, labelText) {
        if (state.view === 'guests' && !state.currentDir) {
            openDialog(
                '🗑️ Delete Guest Space',
                `<p style="font-size:0.9rem;line-height:1.5">Permanently delete guest space <b>${escapeHtml(labelText)}</b> and all its files?</p>`,
                [
                    { label: 'Cancel', onClick: (close) => close() },
                    {
                        label: 'Delete Forever',
                        className: 'btn btn-danger',
                        onClick: async (close) => {
                            await runDeleteBatch(paths, labelText);
                            close();
                        },
                    },
                ]
            );
            return;
        }
        await runDeleteBatch(paths, labelText);
    }

    async function runDeleteBatch(paths, labelText) {
        const res = await fetch('/api/delete-batch', {
            method: 'POST',
            headers: authHeaders({ 'Content-Type': 'application/json' }),
            body: JSON.stringify({ paths, view: state.view }),
        });
        const data = await res.json();
        if (!res.ok) return showToast(data.error || 'Delete failed');
        fetchFiles();
        const trashed = data.trashed || [];
        if (trashed.length > 0) {
            showToast(`Moved ${labelText} to Trash`, 'Undo', async () => {
                for (const t of trashed) {
                    await fetch('/api/trash/restore', {
                        method: 'POST',
                        headers: authHeaders({ 'Content-Type': 'application/json' }),
                        body: JSON.stringify({ id: t.id }),
                    });
                }
                showToast('Restored!');
                fetchFiles();
            });
        } else {
            showToast(`Deleted ${labelText}`);
        }
    }

    $('batchDeleteBtn').onclick = () => {
        const paths = Array.from(state.selected);
        if (paths.length) executeDelete(paths, `${paths.length} item(s)`);
    };

    $('batchZipBtn').onclick = async () => {
        const paths = Array.from(state.selected);
        if (!paths.length) return;
        showToast('Preparing ZIP archive...');
        try {
            const res = await fetch('/api/zip', {
                method: 'POST',
                headers: authHeaders({ 'Content-Type': 'application/json' }),
                body: JSON.stringify({ paths, view: state.view }),
            });
            if (!res.ok) {
                const err = await res.json();
                return showToast(err.error || 'ZIP failed');
            }
            const blob = await res.blob();
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url;
            a.download = 'termux-drop-files.zip';
            document.body.appendChild(a);
            a.click();
            a.remove();
            URL.revokeObjectURL(url);
        } catch {
            showToast('Error creating ZIP');
        }
    };

    // --- Clipboard Notes ---
    async function loadNotes() {
        const res = await fetch('/api/notes', { headers: authHeaders() });
        const data = await res.json();
        const notes = data.notes || [];
        const container = $('notesList');
        if (!notes.length) {
            container.innerHTML = '<div class="empty-state">No clipboard notes yet. Paste a link or text above!</div>';
            return;
        }
        container.innerHTML = '';
        notes.forEach((n) => {
            const card = document.createElement('div');
            card.className = 'note-card';
            const txt = document.createElement('div');
            txt.className = 'note-text';
            txt.textContent = n.text;
            const foot = document.createElement('div');
            foot.className = 'note-foot';
            const ts = document.createElement('span');
            ts.textContent = new Date(n.created_at * 1000).toLocaleString();
            const acts = document.createElement('div');
            acts.style.display = 'flex';
            acts.style.gap = '6px';
            const cp = document.createElement('button');
            cp.className = 'btn btn-sm btn-primary';
            cp.textContent = 'Copy';
            cp.onclick = () => copyText(n.text);
            const del = document.createElement('button');
            del.className = 'btn btn-sm btn-danger';
            del.textContent = 'Delete';
            del.onclick = async () => {
                await fetch(`/api/notes/${encodeURIComponent(n.id)}`, { method: 'DELETE', headers: authHeaders() });
                loadNotes();
            };
            acts.appendChild(cp);
            acts.appendChild(del);
            foot.appendChild(ts);
            foot.appendChild(acts);
            card.appendChild(txt);
            card.appendChild(foot);
            container.appendChild(card);
        });
    }

    $('saveNoteBtn').onclick = async () => {
        const text = $('noteInput').value.trim();
        if (!text) return showToast('Type or paste something first');
        const res = await fetch('/api/notes', {
            method: 'POST',
            headers: authHeaders({ 'Content-Type': 'application/json' }),
            body: JSON.stringify({ text }),
        });
        const data = await res.json();
        if (!res.ok) return showToast(data.error || 'Failed to save note');
        $('noteInput').value = '';
        showToast('Saved to Clipboard Drop!');
        loadNotes();
    };

    // --- Direct P2P WebRTC ---
    $('p2pSendBtn').onclick = async () => {
        const file = $('p2pFileInput').files[0];
        if (!file) return showToast('Select a file to beam');
        $('p2pSendBarWrap').classList.remove('hidden');
        $('p2pSendBar').style.width = '0%';
        try {
            await window.P2PTransfer.sendFile(
                file,
                (msg, code) => {
                    $('p2pSendStatus').textContent = msg;
                    if (code) {
                        $('p2pSendCodeBox').textContent = code;
                        $('p2pSendCodeBox').classList.remove('hidden');
                    }
                },
                (pct) => { $('p2pSendBar').style.width = `${pct}%`; }
            );
        } catch (err) {
            $('p2pSendStatus').textContent = 'P2P error: ' + err.message;
        }
    };

    $('p2pReceiveBtn').onclick = async () => {
        const code = $('p2pJoinInput').value.trim();
        if (!code) return showToast('Enter room code');
        $('p2pRecvBarWrap').classList.remove('hidden');
        $('p2pRecvBar').style.width = '0%';
        try {
            await window.P2PTransfer.receiveFile(
                code,
                (msg) => { $('p2pRecvStatus').textContent = msg; },
                (pct) => { $('p2pRecvBar').style.width = `${pct}%`; },
                (blob, filename) => {
                    const u = URL.createObjectURL(blob);
                    const a = document.createElement('a');
                    a.href = u;
                    a.download = filename;
                    document.body.appendChild(a);
                    a.click();
                    a.remove();
                    URL.revokeObjectURL(u);
                    showToast(`Received "${filename}" via P2P!`);
                }
            );
        } catch (err) {
            $('p2pRecvStatus').textContent = 'P2P error: ' + err.message;
        }
    };

    // --- Analytics & Activity ---
    async function loadAnalytics() {
        const res = await fetch('/api/analytics', { headers: authHeaders() });
        const data = await res.json();
        const bd = data.breakdown;
        const box = $('breakdownBox');
        if (!bd || bd.total_files === 0) {
            box.innerHTML = '<div class="empty-state">Upload files to see storage analytics.</div>';
        } else {
            box.innerHTML = `<div style="font-size:0.85rem;color:var(--dim);margin-bottom:10px">${bd.total_files} files • ${bd.total_size} total</div>`;
            bd.categories.forEach((c) => {
                const row = document.createElement('div');
                row.className = 'stat-row';
                row.innerHTML = `
                    <span class="stat-label">${escapeHtml(c.category)}</span>
                    <div class="stat-bar-bg"><div class="stat-bar-fill" style="width:${c.percent}%"></div></div>
                    <span class="stat-val">${escapeHtml(c.size)} (${c.count})</span>
                `;
                box.appendChild(row);
            });
        }
        const actBox = $('activityBox');
        const acts = data.activity || [];
        if (!acts.length) {
            actBox.innerHTML = '<div class="empty-state">No activity recorded yet.</div>';
        } else {
            actBox.innerHTML = '';
            acts.forEach((a) => {
                const r = document.createElement('div');
                r.className = 'comment-item';
                const dt = new Date(a.ts * 1000).toLocaleTimeString();
                r.innerHTML = `<b>${escapeHtml(a.actor)}</b> ${escapeHtml(a.action)} <span class="mono">${escapeHtml(a.target)}</span> <span style="color:var(--dim);float:right">${escapeHtml(dt)}</span>`;
                actBox.appendChild(r);
            });
        }
    }
    $('refreshAnalyticsBtn').onclick = loadAnalytics;
    $('backupZipBtn').onclick = async () => {
        showToast('Building full vault backup ZIP...');
        try {
            const res = await fetch('/api/backup', { headers: authHeaders() });
            if (!res.ok) {
                const err = await res.json().catch(() => ({}));
                return showToast(err.error || 'Backup failed');
            }
            const blob = await res.blob();
            const u = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = u;
            a.download = stampName('termux-drop-backup', 'zip');
            document.body.appendChild(a);
            a.click();
            a.remove();
            URL.revokeObjectURL(u);
            showToast('Backup downloaded!');
        } catch {
            showToast('Error downloading backup');
        }
    };

    // --- Trash Bin ---
    async function loadTrash() {
        const res = await fetch('/api/trash', { headers: authHeaders() });
        const data = await res.json();
        const items = data.items || [];
        const container = $('trashList');
        if (!items.length) {
            container.innerHTML = '<div class="empty-state">Trash is empty.</div>';
            return;
        }
        container.innerHTML = '';
        items.forEach((it) => {
            const row = document.createElement('div');
            row.className = 'file-item';
            const icon = document.createElement('span');
            icon.className = 'file-icon';
            icon.textContent = it.is_dir ? '📁' : '📄';
            const det = document.createElement('div');
            det.className = 'file-details';
            const nm = document.createElement('div');
            nm.className = 'file-name';
            nm.textContent = it.original_path || it.name;
            const mt = document.createElement('div');
            mt.className = 'file-meta';
            mt.textContent = `Deleted ${new Date(it.deleted_at * 1000).toLocaleString()}`;
            det.appendChild(nm);
            det.appendChild(mt);

            const acts = document.createElement('div');
            acts.className = 'actions';
            const rest = document.createElement('button');
            rest.className = 'btn btn-sm btn-primary';
            rest.textContent = 'Restore';
            rest.onclick = async () => {
                await fetch('/api/trash/restore', {
                    method: 'POST',
                    headers: authHeaders({ 'Content-Type': 'application/json' }),
                    body: JSON.stringify({ id: it.id }),
                });
                showToast(`Restored ${it.name}`);
                loadTrash();
            };
            const perm = document.createElement('button');
            perm.className = 'btn btn-sm btn-danger';
            perm.textContent = 'Delete Forever';
            perm.onclick = async () => {
                await fetch(`/api/trash/${encodeURIComponent(it.id)}`, { method: 'DELETE', headers: authHeaders() });
                showToast('Permanently deleted');
                loadTrash();
            };
            acts.appendChild(rest);
            acts.appendChild(perm);
            row.appendChild(icon);
            row.appendChild(det);
            row.appendChild(acts);
            container.appendChild(row);
        });
    }

    $('emptyTrashBtn').onclick = () => {
        openDialog(
            '🗑️ Empty Trash',
            '<p style="font-size:0.9rem">Permanently delete everything in Trash? This frees up storage and cannot be undone.</p>',
            [
                { label: 'Cancel', onClick: (close) => close() },
                {
                    label: 'Empty Trash',
                    className: 'btn btn-danger',
                    onClick: async (close) => {
                        await fetch('/api/trash/empty', { method: 'POST', headers: authHeaders() });
                        close();
                        showToast('Trash emptied');
                        loadTrash();
                    },
                },
            ]
        );
    };

    // --- Share Links & Burn-After-Reading + Poster QR ---
    function openShareDialog(targetPath, type, defaultLabel) {
        const title = type === 'guest' ? '👥 Create Friend Upload Space Link' : `🔗 Share "${defaultLabel}"`;
        const burnHtml = type === 'file'
            ? `<label class="toggle-label"><input type="checkbox" id="shareBurnFileChk"> 💣 Self-destruct file itself after max downloads</label>`
            : '';
        openDialog(
            title,
            `<div class="stack">
                <label style="font-size:0.82rem;color:var(--dim)">${type === 'guest' ? 'Friend / Space Name:' : 'Label:'}</label>
                <input type="text" id="shareLabelInput" class="input" value="${escapeHtml(defaultLabel || '')}" placeholder="e.g. john-uploads">
                <label style="font-size:0.82rem;color:var(--dim)">Custom Short Link Alias (optional):</label>
                <input type="text" id="shareAliasInput" class="input" placeholder="e.g. exam-notes (creates /?s=exam-notes)">
                <label style="font-size:0.82rem;color:var(--dim)">Link Password (optional):</label>
                <input type="password" id="sharePasswordInput" class="input" placeholder="Leave blank for open link">
                <div style="display:flex;gap:8px">
                    <div class="stack" style="flex:1">
                        <label style="font-size:0.82rem;color:var(--dim)">Expires after:</label>
                        <select id="shareTtlSelect" class="select">
                            <option value="24">24 hours</option>
                            <option value="168">7 days</option>
                            <option value="0">Never</option>
                        </select>
                    </div>
                    <div class="stack" style="flex:1">
                        <label style="font-size:0.82rem;color:var(--dim)">Max Downloads:</label>
                        <select id="shareMaxDlSelect" class="select">
                            <option value="0">Unlimited</option>
                            <option value="1">1 (Burn After Reading)</option>
                            <option value="5">5 downloads</option>
                            <option value="10">10 downloads</option>
                        </select>
                    </div>
                </div>
                ${burnHtml}
                <div id="shareResultBox" class="hidden"></div>
            </div>`,
            [
                { label: 'Close', onClick: (close) => close() },
                {
                    label: 'Generate Link & QR',
                    className: 'btn btn-primary',
                    onClick: async () => {
                        const label = $('shareLabelInput').value.trim();
                        const alias = $('shareAliasInput').value.trim();
                        const password = $('sharePasswordInput').value.trim();
                        const ttl_hours = Number($('shareTtlSelect').value);
                        const max_downloads = Number($('shareMaxDlSelect').value);
                        const burn_file = Boolean($('shareBurnFileChk')?.checked);
                        const res = await fetch('/api/shares', {
                            method: 'POST',
                            headers: authHeaders({ 'Content-Type': 'application/json' }),
                            body: JSON.stringify({ path: targetPath, type, ttl_hours, label, alias, password, max_downloads, burn_file }),
                        });
                        const data = await res.json();
                        if (!res.ok) return showToast(data.error || 'Could not create link');
                        const paramKey = alias ? 's' : 'share';
                        const link = `${window.location.origin}/?${paramKey}=${encodeURIComponent(data.share.token)}`;
                        const box = $('shareResultBox');
                        box.classList.remove('hidden');
                        const qrSvg = window.makeQrSvg ? window.makeQrSvg(link, 168) : '';
                        box.innerHTML = `
                            <div style="margin:8px 0">${qrSvg}</div>
                            <div class="local-url-row">
                                <span class="mono">${escapeHtml(link)}</span>
                                <div style="display:flex;gap:4px">
                                    <button class="btn btn-sm" id="posterShareBtn">🖼️ Poster</button>
                                    <button class="btn btn-sm btn-primary" id="copyShareBtn">Copy</button>
                                </div>
                            </div>
                        `;
                        $('copyShareBtn').onclick = () => copyText(link);
                        $('posterShareBtn').onclick = () => {
                            const urlPng = window.makeQrPosterDataUrl(link, label || defaultLabel || 'Shared Link', max_downloads === 1 ? 'One-Time Burn Link' : 'Scan with Phone Camera');
                            if (!urlPng) return;
                            const a = document.createElement('a');
                            a.href = urlPng;
                            a.download = 'share-qr-poster.png';
                            a.click();
                        };
                        copyText(link);
                    },
                },
            ]
        );
    }

    $('inviteGuestBtn').onclick = () => openShareDialog('', 'guest', 'friend-drop');
    $('createGuestLinkBtn').onclick = () => openShareDialog('', 'guest', 'friend-drop');

    async function loadShares() {
        const res = await fetch('/api/shares', { headers: authHeaders() });
        const data = await res.json();
        const shares = data.shares || [];
        const container = $('sharesList');
        if (!shares.length) {
            container.innerHTML = '<div class="empty-state">No active share links yet.</div>';
            return;
        }
        container.innerHTML = '';
        shares.forEach((s) => {
            const link = `${window.location.origin}/?s=${encodeURIComponent(s.token)}`;
            const expText = s.expires_at ? `Expires: ${new Date(s.expires_at * 1000).toLocaleString()}` : 'Never expires';
            const dlText = s.max_downloads ? `${s.downloads || 0}/${s.max_downloads} downloads` : `${s.downloads || 0} downloads`;
            const pwTag = s.has_password ? ' 🔐' : '';
            const row = document.createElement('div');
            row.className = 'file-item';
            row.innerHTML = `
                <span class="file-icon">${s.type === 'guest' ? '👥' : (s.type === 'folder' ? '📁' : '📄')}</span>
                <div class="file-details">
                    <div class="file-name">${escapeHtml(s.label)} (${escapeHtml(s.type)})${pwTag}</div>
                    <div class="file-meta">${escapeHtml(s.path)} • ${escapeHtml(dlText)} • ${escapeHtml(expText)}</div>
                </div>
            `;
            const acts = document.createElement('div');
            acts.className = 'actions';
            const qrBtn = document.createElement('button');
            qrBtn.className = 'btn btn-sm';
            qrBtn.textContent = 'QR';
            qrBtn.onclick = () => showQrDialog(link, s.label);
            const cp = document.createElement('button');
            cp.className = 'btn btn-sm btn-primary';
            cp.textContent = 'Copy Link';
            cp.onclick = () => copyText(link);
            const rev = document.createElement('button');
            rev.className = 'btn btn-sm btn-danger';
            rev.textContent = 'Revoke';
            rev.onclick = async () => {
                await fetch(`/api/shares/${encodeURIComponent(s.token)}`, { method: 'DELETE', headers: authHeaders() });
                showToast('Link revoked');
                loadShares();
            };
            acts.appendChild(qrBtn);
            acts.appendChild(cp);
            acts.appendChild(rev);
            row.appendChild(acts);
            container.appendChild(row);
        });
    }

    // --- Owner Settings: Passkeys & Webhooks ---
    async function loadSettings() {
        $('recoveryKeyStatus').textContent = state.hasRecoveryCode
            ? '✅ An Emergency Recovery Key is active. Generating a new one will replace the previous key.'
            : '⚠️ No Recovery Key generated yet. Tap "Generate / Rotate Key" now and save it somewhere safe.';
        const [pkRes, whRes] = await Promise.all([
            fetch('/api/webauthn/passkeys', { headers: authHeaders() }),
            fetch('/api/webhooks', { headers: authHeaders() }),
        ]);
        if (pkRes.ok) {
            const pkData = await pkRes.json();
            const keys = pkData.passkeys || [];
            const box = $('passkeysList');
            if (!keys.length) {
                box.innerHTML = '<div class="empty-state">No passkeys registered yet.</div>';
            } else {
                box.innerHTML = '';
                keys.forEach((k) => {
                    const r = document.createElement('div');
                    r.className = 'file-item';
                    r.innerHTML = `
                        <span class="file-icon">👆</span>
                        <div class="file-details">
                            <div class="file-name">${escapeHtml(k.label)}</div>
                            <div class="file-meta">Added ${new Date(k.created_at * 1000).toLocaleDateString()}</div>
                        </div>
                    `;
                    const del = document.createElement('button');
                    del.className = 'btn btn-sm btn-danger';
                    del.textContent = 'Remove';
                    del.onclick = async () => {
                        await fetch(`/api/webauthn/passkeys/${encodeURIComponent(k.id)}`, { method: 'DELETE', headers: authHeaders() });
                        showToast('Passkey removed');
                        loadSettings();
                    };
                    r.appendChild(del);
                    box.appendChild(r);
                });
            }
        }
        if (whRes.ok) {
            const cfg = (await whRes.json()).config || {};
            $('whDiscordInput').value = cfg.discord_url || '';
            $('whTgTokenInput').value = cfg.telegram_token || '';
            $('whTgChatInput').value = cfg.telegram_chat_id || '';
            $('whCustomInput').value = cfg.custom_url || '';
            $('whOnUploadChk').checked = cfg.on_upload !== false;
            $('whOnDownloadChk').checked = cfg.on_download !== false;
            $('whOnGuestChk').checked = cfg.on_guest !== false;
        }
    }

    $('addPasskeyBtn').onclick = () => {
        if (!window.DropPasskeys?.supported()) {
            return showToast('WebAuthn passkeys require HTTPS or localhost');
        }
        openDialog(
            '👆 Register Device Passkey',
            `<input type="text" id="pkLabelInput" class="input" style="width:100%" value="My Device" placeholder="Device label (e.g. Pixel Fingerprint)">`,
            [
                { label: 'Cancel', onClick: (close) => close() },
                {
                    label: 'Register Fingerprint / FaceID',
                    className: 'btn btn-primary',
                    onClick: async (close) => {
                        try {
                            const label = $('pkLabelInput').value.trim() || 'My Device';
                            await window.DropPasskeys.register(label, authHeaders);
                            close();
                            showToast('Passkey registered!');
                            loadSettings();
                        } catch (err) {
                            showToast(err.message || 'Passkey registration failed');
                        }
                    },
                },
            ]
        );
    };

    $('saveWebhookBtn').onclick = async () => {
        const res = await fetch('/api/webhooks', {
            method: 'POST',
            headers: authHeaders({ 'Content-Type': 'application/json' }),
            body: JSON.stringify({
                discord_url: $('whDiscordInput').value.trim(),
                telegram_token: $('whTgTokenInput').value.trim(),
                telegram_chat_id: $('whTgChatInput').value.trim(),
                custom_url: $('whCustomInput').value.trim(),
                on_upload: $('whOnUploadChk').checked,
                on_download: $('whOnDownloadChk').checked,
                on_guest: $('whOnGuestChk').checked,
            }),
        });
        if (res.ok) showToast('Webhook alerts saved!');
        else showToast('Failed to save webhooks');
    };

    $('testWebhookBtn').onclick = async () => {
        const res = await fetch('/api/webhooks/test', {
            method: 'POST',
            headers: authHeaders({ 'Content-Type': 'application/json' }),
            body: '{}',
        });
        if (res.ok) showToast('Test alert sent!');
        else showToast('Failed to send test alert');
    };

    // --- Streaming Upload Queue + Compression + Encryption + Duplicate Detector ---
    const dropzone = $('dropzone');
    dropzone.addEventListener('click', () => $('fileInput').click());
    dropzone.addEventListener('dragover', (e) => {
        e.preventDefault();
        dropzone.classList.add('dragover');
    });
    dropzone.addEventListener('dragleave', () => dropzone.classList.remove('dragover'));
    dropzone.addEventListener('drop', async (e) => {
        e.preventDefault();
        dropzone.classList.remove('dragover');
        const entries = [];
        if (e.dataTransfer.items) {
            for (const item of e.dataTransfer.items) {
                const entry = item.webkitGetAsEntry ? item.webkitGetAsEntry() : null;
                if (entry) entries.push(entry);
            }
        }
        if (entries.length > 0) {
            const collected = [];
            for (const entry of entries) await traverseEntry(entry, '', collected);
            enqueueFiles(collected);
        } else if (e.dataTransfer.files.length > 0) {
            enqueueFiles(Array.from(e.dataTransfer.files).map((f) => ({ file: f, relPath: f.name })));
        }
    });

    $('fileInput').addEventListener('change', () => {
        if ($('fileInput').files.length > 0) {
            enqueueFiles(Array.from($('fileInput').files).map((f) => ({ file: f, relPath: f.name })));
            $('fileInput').value = '';
        }
    });

    function traverseEntry(entry, prefix, out) {
        return new Promise((resolve) => {
            if (entry.isFile) {
                entry.file((file) => {
                    out.push({ file, relPath: prefix ? `${prefix}/${file.name}` : file.name });
                    resolve();
                });
            } else if (entry.isDirectory) {
                const reader = entry.createReader();
                const nextPrefix = prefix ? `${prefix}/${entry.name}` : entry.name;
                const readAll = () => {
                    reader.readEntries(async (batch) => {
                        if (!batch.length) return resolve();
                        for (const child of batch) await traverseEntry(child, nextPrefix, out);
                        readAll();
                    });
                };
                readAll();
            } else {
                resolve();
            }
        });
    }

    async function enqueueFiles(list) {
        if (!list.length) return;
        const existingNames = new Set(state.items.map((it) => it.name.toLowerCase()));
        const dups = list.filter(({ relPath }) => !relPath.includes('/') && existingNames.has(relPath.toLowerCase()));

        let dupMode = 'overwrite';
        if (dups.length > 0) {
            dupMode = await new Promise((resolve) => {
                openDialog(
                    '⚠️ Duplicate File Detected',
                    `<p style="font-size:0.9rem;line-height:1.5"><b>${escapeHtml(dups.map((d) => d.relPath).join(', '))}</b> already exists in this folder. What would you like to do?</p>`,
                    [
                        { label: 'Skip Duplicates', onClick: (close) => { close(); resolve('skip'); } },
                        { label: 'Keep Both (Rename)', onClick: (close) => { close(); resolve('rename'); } },
                        { label: 'Overwrite', className: 'btn btn-primary', onClick: (close) => { close(); resolve('overwrite'); } },
                    ]
                );
            });
        }

        const compress = $('compressImgChk').checked;
        const encrypt = $('encryptUploadChk').checked && state.encryptPassphrase;

        for (const entry of list) {
            let file = entry.file;
            let relPath = entry.relPath;
            if (!relPath.includes('/') && existingNames.has(relPath.toLowerCase())) {
                if (dupMode === 'skip') continue;
                if (dupMode === 'rename') {
                    const dot = relPath.lastIndexOf('.');
                    const tag = Math.random().toString(36).slice(2, 6);
                    relPath = dot > 0 ? `${relPath.slice(0, dot)}_${tag}${relPath.slice(dot)}` : `${relPath}_${tag}`;
                }
            }
            if (compress && window.compressImageFile) {
                const compressed = await window.compressImageFile(file);
                if (compressed !== file) {
                    relPath = relPath.replace(/[^/]+$/, compressed.name);
                    file = compressed;
                }
            }
            if (encrypt && window.encryptFileWithPassphrase) {
                const encBlob = await window.encryptFileWithPassphrase(file, state.encryptPassphrase);
                file = new File([encBlob], file.name + '.tdenc', { type: 'application/octet-stream' });
                relPath = relPath + '.tdenc';
            }
            const targetPath = state.currentDir ? `${state.currentDir}/${relPath}` : relPath;
            state.queue.push({
                id: `${Date.now()}-${Math.random()}`,
                file,
                targetPath,
                percent: 0,
                status: 'queued',
                msg: 'Queued',
            });
        }
        renderQueue();
        processQueue();
    }

    function renderQueue() {
        $('queueCard').classList.toggle('hidden', state.queue.length === 0);
        $('queueCount').textContent = state.queue.length;
        const list = $('queueList');
        list.innerHTML = '';
        state.queue.forEach((q) => {
            const div = document.createElement('div');
            div.className = 'queue-item';
            const fillCls = q.status === 'done' ? 'done' : (q.status === 'error' ? 'err' : '');
            div.innerHTML = `
                <div class="queue-top">
                    <span class="mono">${escapeHtml(q.targetPath)} (${formatBytes(q.file.size)})</span>
                    <span>${escapeHtml(q.msg)}</span>
                </div>
                <div class="progress-bg"><div class="progress-fill ${fillCls}" style="width:${q.percent}%"></div></div>
            `;
            list.appendChild(div);
        });
    }

    $('clearQueueBtn').onclick = () => {
        state.queue = state.queue.filter((q) => q.status === 'uploading' || q.status === 'queued');
        renderQueue();
    };

    async function processQueue() {
        if (state.uploading) return;
        state.uploading = true;
        while (true) {
            const next = state.queue.find((q) => q.status === 'queued');
            if (!next) break;
            next.status = 'uploading';
            next.msg = '0%';
            renderQueue();
            await uploadRawItem(next);
            renderQueue();
        }
        state.uploading = false;
        if (state.queue.some((q) => q.status === 'done')) {
            window.DropManual?.celebrate();
            window.DropManual?.playTone('success');
        }
        fetchFiles();
    }

    async function uploadRawItem(item) {
        // Attempt direct-to-Supabase 1-hop upload when available; fall back to /api/upload-raw.
        try {
            const signRes = await fetch('/api/upload-sign', {
                method: 'POST',
                headers: authHeaders({ 'Content-Type': 'application/json' }),
                body: JSON.stringify({ path: item.targetPath, size: item.file.size, view: state.view }),
            });
            if (signRes.status === 413) {
                const err = await signRes.json();
                item.status = 'error';
                item.msg = err.error || 'Quota exceeded';
                return;
            }
            if (signRes.ok) {
                const signData = await signRes.json();
                if (signData.direct && signData.url) {
                    const directOk = await xhrPut(
                        signData.url,
                        item.file,
                        { 'Content-Type': item.file.type || 'application/octet-stream', 'x-upsert': 'true' },
                        item
                    );
                    if (directOk) {
                        await fetch('/api/upload-complete', {
                            method: 'POST',
                            headers: authHeaders({ 'Content-Type': 'application/json' }),
                            body: JSON.stringify({ path: item.targetPath, view: state.view }),
                        });
                        item.status = 'done';
                        item.percent = 100;
                        item.msg = 'Done (Direct)';
                        return;
                    }
                    // Reset progress & fall back to server proxy upload if direct CORS fails
                    item.percent = 0;
                    item.msg = 'Retrying...';
                }
            }
        } catch {}

        const params = new URLSearchParams({ path: item.targetPath, view: state.view });
        const ok = await xhrPut(
            `/api/upload-raw?${params}`,
            item.file,
            authHeaders({ 'Content-Type': 'application/octet-stream' }),
            item
        );
        if (ok) {
            item.status = 'done';
            item.percent = 100;
            item.msg = 'Done';
        }
    }

    function xhrPut(url, file, headers, item) {
        return new Promise((resolve) => {
            const xhr = new XMLHttpRequest();
            xhr.upload.onprogress = (e) => {
                if (e.lengthComputable) {
                    item.percent = Math.round((e.loaded / e.total) * 100);
                    item.msg = `${item.percent}%`;
                    renderQueue();
                }
            };
            xhr.onload = () => {
                if (xhr.status >= 200 && xhr.status < 300) {
                    resolve(true);
                } else {
                    item.status = 'error';
                    try {
                        const err = JSON.parse(xhr.responseText);
                        item.msg = err.error || `Error ${xhr.status}`;
                    } catch {
                        item.msg = `Error ${xhr.status}`;
                    }
                    resolve(false);
                }
            };
            xhr.onerror = () => {
                item.status = 'error';
                item.msg = 'Network error';
                resolve(false);
            };
            xhr.open('PUT', url);
            Object.entries(headers).forEach(([k, v]) => xhr.setRequestHeader(k, v));
            xhr.send(file);
        });
    }

    $('genRecoveryKeyBtn').onclick = async () => {
        const res = await fetch('/api/recovery/generate', {
            method: 'POST',
            headers: authHeaders({ 'Content-Type': 'application/json' }),
            body: '{}',
        });
        const data = await res.json();
        if (!res.ok) return showToast(data.error || 'Could not generate recovery key');
        state.hasRecoveryCode = true;
        loadSettings();
        window.DropManual?.celebrate();
        window.DropManual?.playTone('unlock');
        openDialog(
            '🆘 Save Your Emergency Recovery Key',
            `<div class="stack">
                <div class="banner warn-banner">Write this key down or save it in a password manager. It will NOT be shown again!</div>
                <div class="p2p-code" style="font-size:1.25rem;letter-spacing:2px">${escapeHtml(data.recovery_code)}</div>
                <p style="font-size:0.83rem;color:var(--dim)">
                    Use it if you ever misplace your Owner PIN or forget a Locked Folder password.
                </p>
            </div>`,
            [
                { label: '📋 Copy Key', className: 'btn btn-primary', onClick: () => copyText(data.recovery_code) },
                { label: 'Done', onClick: (c) => c() },
            ]
        );
    };

    $('docStudioQuickBtn').onclick = () => window.DropDocStudio?.openConverterModal(null);
    $('mergePdfQuickBtn').onclick = () => {
        const selectedPdfs = state.items.filter((it) => state.selected.has(it.path) && it.name.toLowerCase().endsWith('.pdf'));
        window.DropDocStudio?.openPdfMergeModal(selectedPdfs.length >= 2 ? selectedPdfs : state.items);
    };
    $('openGuideBtn').onclick = () => window.DropManual?.openManual();

    // Simple vs All Tools Mode + Quick Simple Buttons
    function applyUiMode(mode) {
        state.uiMode = mode === 'pro' ? 'pro' : 'simple';
        localStorage.setItem('td_ui_mode', state.uiMode);
        document.body.dataset.ui = state.uiMode;
        const isSimple = state.uiMode === 'simple';
        if ($('uiModeBtn')) {
            $('uiModeBtn').textContent = isSimple ? '⚡ Full Tools' : '✨ Easy View';
            $('uiModeBtn').title = isSimple ? 'Show all advanced power tools' : 'Switch back to calm Easy View';
        }
        if ($('settingsModeToggleBtn')) {
            $('settingsModeToggleBtn').textContent = isSimple ? 'Switch to Full Tools Mode' : 'Switch to Easy Simple Mode';
        }
        if ($('dropTitle')) {
            $('dropTitle').textContent = isSimple ? 'Tap here to add photos or files' : 'Drop files or folders here to upload';
        }
        if ($('dropSubtitle')) {
            $('dropSubtitle').textContent = isSimple
                ? 'Or drag and drop files anywhere inside this box'
                : 'or tap to select files (streaming queue + optional compression & AES-GCM encryption)';
        }
        if (isSimple && state.viewMode === 'grid') {
            state.viewMode = 'list';
        }
        if (isSimple && ['notes', 'p2p', 'analytics', 'guests', 'shares'].includes(state.view)) {
            state.view = 'files';
            if (typeof syncTabsUI === 'function') syncTabsUI();
        }
        if (typeof renderItems === 'function') renderItems();
    }

    $('uiModeBtn')?.addEventListener('click', () => {
        applyUiMode(state.uiMode === 'simple' ? 'pro' : 'simple');
        showToast(state.uiMode === 'simple' ? '✨ Easy View enabled' : '⚡ Full Tools View enabled');
    });
    $('settingsModeToggleBtn')?.addEventListener('click', () => $('uiModeBtn')?.click());
    $('simpleUploadBtn')?.addEventListener('click', () => $('fileInput').click());
    $('simpleNewFolderBtn')?.addEventListener('click', () => $('newFolderBtn').click());
    $('simpleToolsBtn')?.addEventListener('click', openHelpfulToolsMenu);

    // Accent Dots & Celebration FX Toggle (topbar + settings)
    const syncAccentDots = () => {
        const cur = localStorage.getItem('td_accent') || 'sky';
        document.querySelectorAll('.accent-dot').forEach((d) => {
            d.classList.toggle('active', d.dataset.accent === cur);
            d.onclick = () => {
                window.DropManual?.applyAccent(d.dataset.accent);
                syncAccentDots();
            };
        });
        [$('funFxBtn'), $('settingsFunFxBtn')].forEach((fxBtn) => {
            if (!fxBtn) return;
            const on = window.DropManual ? window.DropManual.getFunEnabled() : true;
            fxBtn.style.opacity = on ? '1' : '0.45';
            if (fxBtn.id === 'settingsFunFxBtn') {
                fxBtn.textContent = on ? '🎉 Celebration FX: ON' : '🎉 Celebration FX: OFF';
            }
            fxBtn.title = on ? 'Celebration Confetti & Sounds: ON' : 'Celebration Confetti & Sounds: OFF';
            fxBtn.onclick = () => {
                if (!window.DropManual) return;
                const nxt = !window.DropManual.getFunEnabled();
                window.DropManual.setFunEnabled(nxt);
                if (nxt) {
                    window.DropManual.celebrate();
                    window.DropManual.playTone('unlock');
                }
                syncAccentDots();
            };
        });
    };
    syncAccentDots();
    applyUiMode(state.uiMode);

    window.DropBridge = {
        authHeaders,
        authQueryParams,
        openDialog,
        closeDialog,
        showToast,
        escapeHtml,
        getView: () => state.view,
        getDir: () => state.currentDir,
        refresh: () => fetchFiles(),
        celebrate: () => window.DropManual?.celebrate(),
        playTone: (k) => window.DropManual?.playTone(k),
    };

    initSession();
})();
