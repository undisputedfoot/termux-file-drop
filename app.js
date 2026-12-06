(() => {
    const qsParams = new URLSearchParams(window.location.search);
    const urlShareToken = qsParams.get('share') || qsParams.get('guest') || '';

    const state = {
        accessPin: localStorage.getItem('drop_owner_pin') || '',
        guestSpace: localStorage.getItem('drop_guest_space') || '',
        guestPin: localStorage.getItem('drop_guest_pin') || '',
        shareToken: urlShareToken,
        role: 'owner',
        readOnly: false,
        spaceName: 'My Files',
        view: 'files', // 'files' | 'notes' | 'trash' | 'guests' | 'shares'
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

    // --- Theme ---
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

    // --- View Mode (List / Grid) ---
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

    // --- Toast (with optional Undo button) ---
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
        } else if (state.guestSpace && state.guestPin) {
            h['X-Guest-Space'] = state.guestSpace;
            h['X-Guest-Pin'] = state.guestPin;
        } else if (state.accessPin) {
            h['X-Access-Pin'] = state.accessPin;
        }
        return h;
    }

    function authQueryParams() {
        const p = new URLSearchParams();
        if (state.view === 'guests' && state.role === 'owner') p.set('view', 'guests');
        if (state.shareToken) {
            p.set('share', state.shareToken);
        } else if (state.guestSpace && state.guestPin) {
            p.set('guest_space', state.guestSpace);
            p.set('guest_pin', state.guestPin);
        } else if (state.accessPin) {
            p.set('pin', state.accessPin);
        }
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

    function getIcon(item) {
        if (item.is_dir) return '📁';
        const ext = getExt(item.name);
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

    // --- Dialog & QR Helper ---
    function openDialog(title, bodyHtml, buttons) {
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
                { label: 'Copy Link', className: 'btn btn-primary', onClick: () => copyText(url) },
                { label: 'Close', onClick: (close) => close() },
            ]
        );
    }

    // --- Storage Usage Pill ---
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

    // --- Session & Auth ---
    async function initSession() {
        try {
            const res = await fetch('/api/session', { headers: authHeaders() });
            const sess = await res.json();
            updateStoragePill(sess.storage);

            if (!sess.authorized) {
                if (state.shareToken) {
                    showToast('This share link is invalid or expired.');
                    state.shareToken = '';
                }
                showAuthGate(sess);
                return;
            }

            state.role = sess.role;
            state.readOnly = Boolean(sess.read_only);
            state.spaceName = sess.space_name || 'My Files';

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
            $('newFolderBtn').classList.toggle('hidden', state.readOnly);

            if (state.readOnly) state.view = 'files';
            else if (state.role !== 'owner' && (state.view === 'guests' || state.view === 'shares')) state.view = 'files';

            syncTabsUI();
            await loadCurrentView();
        } catch (err) {
            showToast('Unable to reach server');
        }
    }

    function showAuthGate(sess) {
        $('appMain').classList.add('hidden');
        $('authGate').classList.remove('hidden');
        $('ownerLoginPanel').classList.toggle('hidden', !sess.pin_required);
        $('guestLoginPanel').classList.toggle('hidden', !sess.allow_guest_spaces);
        $('workspaceBadge').textContent = 'Locked';
        $('switchSpaceBtn').classList.add('hidden');
    }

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
        state.currentDir = '';
        localStorage.removeItem('drop_owner_pin');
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
        $('trashSection').classList.toggle('hidden', state.view !== 'trash');
        $('sharesSection').classList.toggle('hidden', state.view !== 'shares');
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

    // --- Files & Folders ---
    async function fetchFiles() {
        try {
            const params = new URLSearchParams({ dir: state.currentDir, view: state.view });
            const res = await fetch(`/api/files?${params}`, { headers: authHeaders() });
            if (res.status === 401) {
                initSession();
                return;
            }
            const data = await res.json();
            if (!res.ok) return showToast(data.error || 'Error loading files');
            state.items = data.files || [];
            state.selected.clear();
            updateStoragePill(data.storage);
            renderLocalUrls(data.local_urls || []);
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

    function openItem(item) {
        if (item.is_dir) {
            state.currentDir = item.path;
            fetchFiles();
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
        nameBtn.textContent = item.name;
        nameBtn.title = item.name;
        nameBtn.onclick = () => openItem(item);

        const meta = document.createElement('div');
        meta.className = 'file-meta';
        meta.textContent = item.mtime ? `${item.size} • ${item.mtime}` : item.size;

        details.appendChild(nameBtn);
        details.appendChild(meta);

        const actions = buildItemActions(item, false);
        row.appendChild(makeCheckbox(item));
        row.appendChild(icon);
        row.appendChild(details);
        row.appendChild(actions);
        return row;
    }

    function buildGridCard(item) {
        const card = document.createElement('div');
        card.className = 'grid-card';

        const top = document.createElement('div');
        top.className = 'grid-top';
        const sizeSpan = document.createElement('span');
        sizeSpan.className = 'file-meta';
        sizeSpan.textContent = item.size;
        top.appendChild(makeCheckbox(item));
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
        nameBtn.textContent = item.name;
        nameBtn.title = item.name;
        nameBtn.onclick = () => openItem(item);

        card.appendChild(top);
        card.appendChild(thumb);
        card.appendChild(nameBtn);
        card.appendChild(buildItemActions(item, true));
        return card;
    }

    function buildItemActions(item, compact) {
        const actions = document.createElement('div');
        actions.className = compact ? 'grid-actions' : 'actions';

        if (!item.is_dir) {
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
        } else {
            const openBtn = document.createElement('button');
            openBtn.className = 'btn btn-sm btn-primary';
            openBtn.textContent = 'Open';
            openBtn.onclick = () => openItem(item);
            actions.appendChild(openBtn);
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
        renderItems();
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

    // --- Preview Modal with Next/Prev ---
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

        const body = $('previewBody');
        body.innerHTML = '';

        if (['jpg', 'jpeg', 'png', 'gif', 'webp', 'svg'].includes(ext)) {
            const img = document.createElement('img');
            img.className = 'preview-media';
            img.src = previewUrl;
            img.alt = item.name;
            body.appendChild(img);
        } else if (['mp4', 'webm', 'mov', 'm4v', 'mkv'].includes(ext)) {
            const vid = document.createElement('video');
            vid.className = 'preview-media';
            vid.controls = true;
            vid.autoplay = true;
            vid.src = previewUrl;
            body.appendChild(vid);
        } else if (['mp3', 'wav', 'ogg', 'm4a', 'flac'].includes(ext)) {
            const aud = document.createElement('audio');
            aud.controls = true;
            aud.autoplay = true;
            aud.style.width = '100%';
            aud.src = previewUrl;
            body.appendChild(aud);
        } else if (ext === 'pdf') {
            const frame = document.createElement('iframe');
            frame.className = 'preview-frame';
            frame.src = previewUrl;
            body.appendChild(frame);
        } else if (['txt', 'md', 'py', 'js', 'html', 'css', 'json', 'sh', 'csv', 'log', 'xml', 'yml', 'yaml'].includes(ext)) {
            const pre = document.createElement('pre');
            pre.className = 'preview-code';
            pre.textContent = 'Loading preview...';
            body.appendChild(pre);
            try {
                const res = await fetch(previewUrl);
                const text = await res.text();
                pre.textContent = text.slice(0, 200000);
            } catch (err) {
                pre.textContent = 'Unable to load text preview.';
            }
        } else {
            body.innerHTML = `<div class="empty-state">Preview is not supported for <b>.${escapeHtml(ext)}</b> files. Use Download below!</div>`;
        }

        $('previewModal').classList.remove('hidden');
    }

    $('prevPreviewBtn').onclick = () => {
        if (state.previewIndex > 0) openPreview(state.previewFiles[state.previewIndex - 1]);
    };
    $('nextPreviewBtn').onclick = () => {
        if (state.previewIndex >= 0 && state.previewIndex < state.previewFiles.length - 1) {
            openPreview(state.previewFiles[state.previewIndex + 1]);
        }
    };

    function closePreview() {
        $('previewBody').innerHTML = '';
        $('previewModal').classList.add('hidden');
    }
    $('closePreviewBtn').onclick = closePreview;
    $('previewModal').addEventListener('click', (e) => {
        if (e.target === $('previewModal')) closePreview();
    });
    document.addEventListener('keydown', (e) => {
        if ($('previewModal').classList.contains('hidden')) return;
        if (e.key === 'ArrowLeft') $('prevPreviewBtn').click();
        if (e.key === 'ArrowRight') $('nextPreviewBtn').click();
        if (e.key === 'Escape') closePreview();
    });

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
            // Deleting an entire guest space is permanent — ask confirmation first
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
        } catch (err) {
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

    // --- Share Links & Friend Invites (with QR!) ---
    function openShareDialog(targetPath, type, defaultLabel) {
        const title = type === 'guest' ? '👥 Create Friend Upload Space Link' : `🔗 Share "${defaultLabel}"`;
        openDialog(
            title,
            `<div class="stack">
                <label style="font-size:0.82rem;color:var(--dim)">${type === 'guest' ? 'Friend / Space Name:' : 'Label:'}</label>
                <input type="text" id="shareLabelInput" class="input" value="${escapeHtml(defaultLabel || '')}" placeholder="e.g. john-uploads">
                <label style="font-size:0.82rem;color:var(--dim)">Expires after:</label>
                <select id="shareTtlSelect" class="select">
                    <option value="24">24 hours</option>
                    <option value="168">7 days</option>
                    <option value="0">Never</option>
                </select>
                <div id="shareResultBox" class="hidden"></div>
            </div>`,
            [
                { label: 'Close', onClick: (close) => close() },
                {
                    label: 'Generate Link & QR',
                    className: 'btn btn-primary',
                    onClick: async () => {
                        const label = $('shareLabelInput').value.trim();
                        const ttl_hours = Number($('shareTtlSelect').value);
                        const res = await fetch('/api/shares', {
                            method: 'POST',
                            headers: authHeaders({ 'Content-Type': 'application/json' }),
                            body: JSON.stringify({ path: targetPath, type, ttl_hours, label }),
                        });
                        const data = await res.json();
                        if (!res.ok) return showToast(data.error || 'Could not create link');
                        const link = `${window.location.origin}/?share=${encodeURIComponent(data.share.token)}`;
                        const box = $('shareResultBox');
                        box.classList.remove('hidden');
                        const qrSvg = window.makeQrSvg ? window.makeQrSvg(link, 168) : '';
                        box.innerHTML = `
                            <div style="margin:8px 0">${qrSvg}</div>
                            <div class="local-url-row"><span class="mono">${escapeHtml(link)}</span><button class="btn btn-sm btn-primary" id="copyShareBtn">Copy</button></div>
                        `;
                        $('copyShareBtn').onclick = () => copyText(link);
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
            const link = `${window.location.origin}/?share=${encodeURIComponent(s.token)}`;
            const expText = s.expires_at ? `Expires: ${new Date(s.expires_at * 1000).toLocaleString()}` : 'Never expires';
            const row = document.createElement('div');
            row.className = 'file-item';
            row.innerHTML = `
                <span class="file-icon">${s.type === 'guest' ? '👥' : (s.type === 'folder' ? '📁' : '📄')}</span>
                <div class="file-details">
                    <div class="file-name">${escapeHtml(s.label)} (${escapeHtml(s.type)})</div>
                    <div class="file-meta">${escapeHtml(s.path)} • ${escapeHtml(expText)}</div>
                </div>
            `;
            const acts = document.createElement('div');
            acts.className = 'actions';
            const qrBtn = document.createElement('button');
            qrBtn.className = 'btn btn-sm';
            qrBtn.textContent = 'QR';
            qrBtn.onclick = () => showQrDialog(link, `QR: ${s.label}`);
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

    // --- Streaming Upload Queue ---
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

    function enqueueFiles(list) {
        if (!list.length) return;
        list.forEach(({ file, relPath }) => {
            const targetPath = state.currentDir ? `${state.currentDir}/${relPath}` : relPath;
            state.queue.push({
                id: `${Date.now()}-${Math.random()}`,
                file,
                targetPath,
                percent: 0,
                status: 'queued',
                msg: 'Queued',
            });
        });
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
        fetchFiles();
    }

    function uploadRawItem(item) {
        return new Promise((resolve) => {
            const xhr = new XMLHttpRequest();
            const params = new URLSearchParams({ path: item.targetPath, view: state.view });
            xhr.upload.onprogress = (e) => {
                if (e.lengthComputable) {
                    item.percent = Math.round((e.loaded / e.total) * 100);
                    item.msg = `${item.percent}%`;
                    renderQueue();
                }
            };
            xhr.onload = () => {
                if (xhr.status >= 200 && xhr.status < 300) {
                    item.status = 'done';
                    item.percent = 100;
                    item.msg = 'Done';
                } else {
                    item.status = 'error';
                    try {
                        const err = JSON.parse(xhr.responseText);
                        item.msg = err.error || `Error ${xhr.status}`;
                    } catch {
                        item.msg = `Error ${xhr.status}`;
                    }
                }
                resolve();
            };
            xhr.onerror = () => {
                item.status = 'error';
                item.msg = 'Network error';
                resolve();
            };
            xhr.open('PUT', `/api/upload-raw?${params}`);
            const hdrs = authHeaders({ 'Content-Type': 'application/octet-stream' });
            Object.entries(hdrs).forEach(([k, v]) => xhr.setRequestHeader(k, v));
            xhr.send(item.file);
        });
    }

    initSession();
})();
